<script lang="ts">
  import { onMount, onDestroy, untrack } from "svelte";
  import * as THREE from "three";
  import * as ThreeGLTFLoader from "three/examples/jsm/loaders/GLTFLoader.js";
  import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
  import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
  import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
  import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

  import JSZip from "jszip";
  import { cubicOut } from "svelte/easing";
  import { toastManager } from "./toast.svelte";
  import { fly, fade, scale } from "svelte/transition";
  import {
    currentBook,
    isReadingMode,
    isPreviewMode,
    TransferAct,
  } from "$lib/services/global.svelte";
  import { indexed } from "$lib/services/indexed.svelte";
  import { encryptBuffer, decryptBuffer } from "$lib/services/crypto";
  import { getAssetUrl } from "$lib/services/server.svelte";

  interface PageInfo {
    root: any;
    page: any;
    video?: boolean;
  }

  interface BookInfo {
    id: string;
    title: string;
    desc?: string;
    description_url?: string; // 🌟 상세 소개 텍스트 파일 경로 (desc.txt)
    thumbnail: string;
    video_thumbnail?: string; // 영상 표지 경로 (cover.mp4)
    epub_url: string; // 정식 원본 EPUB 경로 (book.epub)
    has_preview?: number | boolean;
    preview_version?: string | null;
    author: string;
    publisher?: string; // 🌟 출판사
    price?: number; // 판매가
    original_price?: number; // 🌟 정가 (할인율 표시용)
    purchase_time?: number; // 구매 일시 타임스탬프
    last_view?: number;
    user_read?: number; // 마지막 읽은 페이지 인덱스
    progress?: number; // 독서 진행률 (%)
    rating?: number; // 평점 (선택)
    rating_count?: number; // 리뷰 수 (선택)
  }

  let showBuyGuideModal = $state(false);

  // 🌟 오직 currentBook.value만 추적하여 원치 않는 재실행 방지
  $effect(() => {
    const book = currentBook.value;
    if (book) {
      untrack(() => {
        showBuyGuideModal = false;
        ClickBookListFromModal(book);
      });
    }
  });

  onMount(() => {
    TransferAct["OpenBookList"] = OpenBookList;
    TransferAct["InvalidateBookCache"] = InvalidateBookCache;
    requestAnimationFrame(() => {
      const targetDiv = document.getElementById("viewer");
      initThreeWithGLB(targetDiv as HTMLDivElement).then(() => {
        LoadUIButtons();
        OpenBookList();
      });
    });
  });

  let threeContext = null;
  let PagePaths: string[] = $state(undefined);
  let targetBloom: number;
  let controls: any;
  let isReadingBook = false;
  let ViewPageTarget = null;
  let boundingBox = {
    reinit: true,
    center: null,
    size: null,
  };
  let PageSize = {
    x: 0,
    y: 0,
  };
  let EmptyPageObj = null;
  let CurrentViewPage = 0;
  let UserViewPage = $state(0);
  let AllPages: PageInfo[] = [];
  let PAGE_THICKNESS = 0.001;
  let singlePageForm = false;
  let LookCoverStatus = $state("idle");
  let CurrentBookInfo = $state.raw<BookInfo>();

  // Viewer state and transient page data are kept in memory
  let inMemoryZip: JSZip | null = null;
  let inMemoryThumbnails: THREE.Texture[] = [];
  let highResTextures: Map<string, THREE.Texture> = new Map();

  async function OpenBookList() {
    showBuyGuideModal = false;
    await ChooseBtn();
    currentBook.value = null;
  }

  let LastViewedBookId = $state("");
  let LastLoadedAsPreview = false;
  let cacheInvalidatedBooks = new Set<string>();

  /** 구매 완료 등으로 도서 권한이 변경되었을 때 캐시 무효화 */
  async function InvalidateBookCache(bookId?: string) {
    if (!bookId) return;
    cacheInvalidatedBooks.add(bookId);
    try {
      await indexed.removeEncryptedBook(`${bookId}_preview`);
      await indexed.removeEncryptedBook(bookId);
    } catch (e) {
      console.warn("도서 캐시 삭제 실패:", e);
    }
  }

  // src/lib/components/viewer.svelte 내 수정

  /** 모달에서 책 정보를 클릭함 (비동기 순서 완벽 보장) */
  async function ClickBookListFromModal(info: BookInfo) {
    const currentPreviewState = Boolean(isPreviewMode.value);
    const isSameBook = LastViewedBookId == info.id;
    const isCacheInvalidated = cacheInvalidatedBooks.has(info.id);

    if (
      isSameBook &&
      !isCacheInvalidated &&
      LastLoadedAsPreview === currentPreviewState
    ) {
      return;
    }

    LastViewedBookId = info.id;
    LastLoadedAsPreview = currentPreviewState;
    cacheInvalidatedBooks.delete(info.id);
    CurrentBookInfo = info;

    // 🌟 같은 책을 미리보기 후 방금 구매하여 다시 여는 경우:
    // 3D 책 오브젝트(AllPages)를 닫거나 파괴하지 않고 정식 도서 데이터 및 5페이지 이후 텍스처만 즉시 재로드
    if (isSameBook && AllPages.length > 0) {
      await loadEpubWithCache(info, {
        reuseExistingPages: true,
        forceReloadCache: isCacheInvalidated,
      });
      return;
    }

    // 🌟 1. 기존에 열려 있는 책이 있을 때만 닫기 애니메이션을 수행하고, '반드시' 완료를 대기
    if (AllPages.length > 0) {
      await playAnimation(EmptyPageObj, "BookShow", {
        reverse: true,
        onFinished: () => {
          isCoverAnimPlaying = true;
          disposeObject3D(EmptyPageObj, { keepRoot: true });
          const willRemove = threeContext.scene?.getObjectByName("book_model");
          disposeObject3D(willRemove);
          const book_model = threeContext.book_model.scene.clone();
          book_model.name = "book_model";
          threeContext.scene.add(book_model);
        },
      });
    } else {
      // 🌟 최초 열람 시: 씬에 기본 book_model이 없다면 즉시 준비
      if (threeContext && !threeContext.scene?.getObjectByName("book_model")) {
        const book_model = threeContext.book_model.scene.clone();
        book_model.name = "book_model";
        threeContext.scene.add(book_model);
      }
    }

    // 🌟 2. 이전 책 정리가 완전히 끝난 후 안전하게 새 책 로드
    clearHighResCache([], true);
    await loadEpubWithCache(info, { forceReloadCache: isCacheInvalidated });
  }

  async function initThreeWithGLB(container: HTMLDivElement) {
    if (threeContext) return threeContext;

    const scene = new THREE.Scene();
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    container.appendChild(renderer.domElement);

    const loader = new ThreeGLTFLoader.GLTFLoader();
    const glbURL = "assets/model/env.glb";
    const book = "assets/model/book.glb";
    const env = await loader.loadAsync(glbURL);
    const book_model = await loader.loadAsync(book);

    scene.add(env.scene);

    let camera = null;
    if (env.cameras && env.cameras.length > 0) {
      camera = env.cameras[0];
    } else {
      camera = new THREE.PerspectiveCamera(
        75,
        container.clientWidth / container.clientHeight,
        0.1,
        1000,
      );
      camera.position.set(0, 1, 5);
      scene.add(camera);

      controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.1;
      controls.target.set(0, 0, 0);
      controls.update();

      const light = new THREE.PointLight(0xffffff, 1);
      light.position.set(1, 1, 1);
      scene.add(light);
    }

    // 🌟 초기 카메라 트랜스폼(위치, 회전 축) 저장 — 패닝 및 뷰 복구 기준점
    baseCameraPos.copy(camera.position);
    baseCameraQuat.copy(camera.quaternion);
    camRight.set(1, 0, 0).applyQuaternion(baseCameraQuat).normalize();
    camUp.set(0, 1, 0).applyQuaternion(baseCameraQuat).normalize();

    // 터치 브라우저 기본 제스처(스크롤/줌) 차단 후 커스텀 포인터 제스처 바인딩
    renderer.domElement.style.touchAction = "none";
    setupViewerGestures(renderer.domElement);

    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    const fitCameraToObject = (camera: any, object: any, offset = 1.1) => {
      if (boundingBox.reinit) {
        const box = new THREE.Box3().setFromObject(object);
        const size = new THREE.Vector3();
        box.getSize(size);
        const center = new THREE.Vector3();
        box.getCenter(center);

        boundingBox.center = { x: center.x, y: center.y };
        boundingBox.size = { x: size.x, y: size.y };
        boundingBox.reinit = false;
      }

      const aspect = camera.aspect;
      const vFov = THREE.MathUtils.degToRad(camera.fov);
      const distanceY = boundingBox.size.y / 2 / Math.tan(vFov / 2);
      const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
      const distanceX = boundingBox.size.x / 2 / Math.tan(hFov / 2);
      const distance = Math.max(distanceX, distanceY) * offset;

      camera.position.set(
        boundingBox.center.x,
        boundingBox.center.y,
        boundingBox.center.z + distance,
      );
      camera.lookAt(boundingBox.center);
      return boundingBox.center;
    };

    const composer = new EffectComposer(renderer);
    const renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);

    const bloomPass = new UnrealBloomPass(
      new THREE.Vector2(container.clientWidth / 2, container.clientHeight / 2),
      1.5,
      0.4,
      0.85,
    );
    composer.addPass(bloomPass);

    const resizeCameraAspect = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      const aspect = width / height;

      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(width, height);
      composer?.setSize(width, height);

      camera.aspect = aspect;
      camera.updateProjectionMatrix();

      if (zoomScale > 1.001) {
        applyCameraZoomAndPan();
      } else if (LookCoverStatus != "idle") {
        animateFOV(threeContext.camera, calcFitFOV());
      } else {
        animateFOV(threeContext?.camera, 22.89519);
      }

      if (isReadingBook && ViewPageTarget)
        fitCameraToObject(camera, ViewPageTarget, aspect);

      controls?.update();
      if (isDrawingMode) {
        requestAnimationFrame(() => redrawOverlayCanvas());
      }
    };
    window.onresize = resizeCameraAspect;
    resizeCameraAspect();
    setTimeout(() => resizeCameraAspect(), 1000);

    let page = null;
    let removeTargets = [];
    book_model.scene.traverse((obj) => {
      switch (obj.name) {
        case "PageRoot":
          page = obj.clone(true);
          removeTargets.push(obj);
          break;
        case "book_cover":
          removeTargets.push(obj);
          break;
      }
    });
    removeTargets.forEach((obj) => obj.removeFromParent?.());

    let updateParticles: Function;
    env.scene.traverse((obj) => {
      switch (obj.name) {
        case "main_spot":
          obj["intensity"] = 0;
          const animate = () => {
            const animId = requestAnimationFrame(animate);
            if (obj["intensity"] < 100) {
              obj["intensity"] += 2;
            } else {
              obj["intensity"] = 100;
              cancelAnimationFrame(animId);
            }
          };
          animate();
          obj.castShadow = true;
          obj.receiveShadow = false;
          break;
        case "bookPos":
          EmptyPageObj = obj;
          break;
        case "bottom":
          obj.receiveShadow = true;
          obj.matrixAutoUpdate = false;
          obj.castShadow = false;
          break;
        case "particlePos":
          const spawnPosition = new THREE.Vector3();
          obj.getWorldPosition(spawnPosition);

          const COUNT = 30;
          const geometry = new THREE.BufferGeometry();
          const positions = new Float32Array(COUNT * 3);
          const velocities = new Float32Array(COUNT);
          const life = new Float32Array(COUNT);
          const sizes = new Float32Array(COUNT);
          const SPAWN_RADIUS = 0.4;

          for (let i = 0; i < COUNT; i++) {
            positions[i * 3 + 0] =
              spawnPosition.x + (Math.random() - 0.5) * SPAWN_RADIUS;
            positions[i * 3 + 1] = spawnPosition.y;
            positions[i * 3 + 2] =
              spawnPosition.z + (Math.random() - 0.5) * SPAWN_RADIUS;
            velocities[i] = 0.001 + Math.random() * 0.002;
            life[i] = Math.random();
            const t = life[i];
            sizes[i] = 1.0 - t;
          }

          geometry.setAttribute(
            "position",
            new THREE.BufferAttribute(positions, 3),
          );
          geometry.setAttribute("size", new THREE.BufferAttribute(sizes, 1));

          const material = new THREE.PointsMaterial({
            size: 0.025,
            color: 0xffffff,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
          });

          const particles = new THREE.Points(geometry, material);
          scene.add(particles);

          updateParticles = () => {
            const pos = geometry.attributes["position"].array;
            for (let i = 0; i < COUNT; i++) {
              const i3 = i * 3;
              life[i] += 0.002;
              pos[i3 + 1] += velocities[i];
              const t = life[i];
              sizes[i] = 1.0 - t;

              if (life[i] >= 1.0) {
                life[i] = 0;
                pos[i3 + 0] = spawnPosition.x + (Math.random() - 0.5);
                pos[i3 + 1] = spawnPosition.y;
                pos[i3 + 2] = spawnPosition.z + (Math.random() - 0.5);
                velocities[i] = 0.001 + Math.random() * 0.002;
                sizes[i] = 1.0;
              }
            }
            geometry.attributes["position"].needsUpdate = true;
            geometry.attributes["size"].needsUpdate = true;
          };
          break;
      }
    });

    const clock = new THREE.Timer();
    targetBloom = 0.025;
    let bloomStrength = 0.05;

    const updateBloom = (delta: number) => {
      bloomStrength += (targetBloom - bloomStrength) * delta * 2;
      bloomPass.strength = bloomStrength;
    };

    const animate = () => {
      clock.update();
      const delta = Math.min(clock.getDelta(), 0.05);

      updateBloom(delta);
      updateParticles?.();
      controls?.update();
      mixers.forEach((mixer) => mixer.update(delta));
      updateMoveAnimation(delta);
      renderer.render(scene, camera);
      composer.render();
    };

    renderer.setAnimationLoop(animate);

    threeContext = {
      scene: scene,
      camera: camera,
      renderer: renderer,
      env: env,
      book_model: book_model,
      page: page,
      container: container,
    };

    return threeContext;
  }

  let VideoTexTag: HTMLVideoElement;
  let VideoTexture: any;
  async function CreateVideoTexTag(obj: any, path: string) {
    try {
      RemoveVideoElement();
      let VideoTexTag = document.createElement("video");

      // 🌟 필수 추가: WebGL 텍스처 변환을 위한 CORS 허용 요청 플래그
      VideoTexTag.crossOrigin = "anonymous";

      VideoTexTag.src = getAssetUrl(path);
      VideoTexTag.loop = true;
      VideoTexTag.muted = true;
      VideoTexTag.playsInline = true;

      await VideoTexTag.play();

      VideoTexture = new THREE.VideoTexture(VideoTexTag);
      VideoTexture.flipY = false;

      const targetObj = obj.getObjectByName("Plane");
      targetObj.material.map = VideoTexture;
    } catch (e) {
      console.log("비디오 생성 실패: ", e);
      throw e;
    }
  }

  function RemoveVideoElement() {
    if (VideoTexTag) {
      VideoTexTag.pause();
      VideoTexTag.src = "";
      VideoTexTag.load();
      VideoTexTag.remove();
    }
    VideoTexture?.dispose();
  }

  /** 애니메이션 재생 헬퍼 (클립 누락 시 무한 대기 방어) */
  async function playAnimation(
    target: THREE.Object3D,
    clipName: string,
    options?: {
      loop?: THREE.AnimationActionLoopStyles;
      repetitions?: number;
      reverse?: boolean;
      clampWhenFinished?: boolean;
      onFinished?: () => void;
    },
  ) {
    const ctx = threeContext;
    if (!ctx) return null;

    const clip = THREE.AnimationClip.findByName(ctx.env.animations, clipName);

    return await new Promise((done: any) => {
      // 클립이 없으면 즉시 종료하여 Promise 멈춤 방어
      if (!clip) {
        console.warn("애니메이션 클립 누락:", clipName);
        options?.onFinished?.();
        return done(null);
      }

      const mixer = new THREE.AnimationMixer(target);
      const action = mixer.clipAction(clip, target);

      const {
        loop = THREE.LoopOnce,
        repetitions = 1,
        clampWhenFinished = true,
        onFinished,
      } = options || {};

      action.reset();
      action.timeScale = options?.reverse ? -1 : 1;
      action.time = options?.reverse ? clip.duration : 0;
      action.setLoop(loop, repetitions);
      action.clampWhenFinished = clampWhenFinished;
      action.play();

      mixers.push(mixer);

      const finishedHandler = () => {
        mixers = mixers.filter((m) => m !== mixer);
        mixer.removeEventListener("finished", finishedHandler);
        onFinished?.();
        done({ mixer, action, clip });
      };

      mixer.addEventListener("finished", finishedHandler);
    });
  }

  let pageAnimationMap = new Map<
    THREE.Object3D,
    {
      mixer: THREE.AnimationMixer;
      rootAction: THREE.AnimationAction;
      pageAction: THREE.AnimationAction;
    }
  >();

  let mixers = [];
  function playPageAnimation(
    target: THREE.Object3D,
    key: string,
    reverse = false,
  ) {
    const ctx = threeContext;
    if (!ctx) return;

    const parent = target.parent;
    if (!parent) return;

    const rootClip = THREE.AnimationClip.findByName(
      ctx.book_model.animations,
      "PageRootAction",
    );
    const clip = THREE.AnimationClip.findByName(ctx.book_model.animations, key);

    if (!rootClip || !clip) return;

    let state = pageAnimationMap.get(target);

    if (!state) {
      const mixer = new THREE.AnimationMixer(parent);
      const rootAction = mixer.clipAction(rootClip, parent);
      const pageAction = mixer.clipAction(clip, target);

      rootAction.setLoop(THREE.LoopOnce, 1);
      pageAction.setLoop(THREE.LoopOnce, 1);

      rootAction.clampWhenFinished = true;
      pageAction.clampWhenFinished = true;

      mixers.push(mixer);

      state = { mixer, rootAction, pageAction };
      pageAnimationMap.set(target, state);
    }

    const { rootAction, pageAction } = state;
    const currentTime = pageAction.time;

    rootAction.paused = false;
    pageAction.paused = false;
    rootAction.timeScale = reverse ? -1 : 1;
    pageAction.timeScale = reverse ? -1 : 1;
    rootAction.time = currentTime;
    pageAction.time = currentTime;

    if (reverse && currentTime <= 0) {
      rootAction.time = clip.duration;
      pageAction.time = clip.duration;
    }

    if (!reverse && currentTime >= clip.duration) {
      rootAction.time = 0;
      pageAction.time = 0;
    }

    rootAction.play();
    pageAction.play();
  }

  function applyEmptyTransform(targetObject: any, emptyObject: any) {
    if (!targetObject || !emptyObject) return targetObject;
    targetObject.removeFromParent?.();
    emptyObject.add(targetObject);
    targetObject.position.set(0, 0, 0);
    targetObject.quaternion.identity();
    targetObject.scale.set(1, 1, 1);
    return targetObject;
  }

  function easeInOutSine(t: number) {
    return -(Math.cos(Math.PI * t) - 1) / 2;
  }

  function calcFitFOV() {
    const dist = 2.88446;
    const ratio = 3500;
    const vFOV = 2 * Math.atan(PageSize.y / ratio / (2 * dist));
    const hFOV = 2 * Math.atan(PageSize.x / ratio / (2 * dist));
    const hFOV_as_vFOV =
      2 * Math.atan(Math.tan(hFOV / 2) / threeContext.camera.aspect);
    const finalFOV = Math.max(vFOV, hFOV_as_vFOV);
    return THREE.MathUtils.radToDeg(finalFOV);
  }

  function animateFOV(camera: any, targetFov: number, duration = 1000) {
    if (!camera) return;
    cancelAnimationFrame(camera._fovRAF);
    cancelAnimationFrame(cameraResetRAF);

    zoomScale = 1.0;
    panOffset.x = 0;
    panOffset.y = 0;

    const startFov = camera.fov;
    const startPos = camera.position.clone();
    const startTime = performance.now();

    const update = (now: number) => {
      const t = Math.min((now - startTime) / duration, 1);
      const eased = easeInOutSine(t);
      camera.fov = startFov + (targetFov - startFov) * eased;
      camera.position.lerpVectors(startPos, baseCameraPos, eased);
      camera.updateProjectionMatrix();

      if (t < 1) {
        camera._fovRAF = requestAnimationFrame(update);
      } else {
        camera.fov = targetFov;
        camera.position.copy(baseCameraPos);
        camera.updateProjectionMatrix();
        camera._fovRAF = null;
      }
    };

    camera._fovRAF = requestAnimationFrame(update);
  }

  // --------------------------------------------------------------------------
  // 🌟 [3D 뷰어 카메라 스케일링(줌) / 패닝 / 스와이프 페이지 전환 / 뷰 초기화]
  // --------------------------------------------------------------------------
  let baseCameraPos = new THREE.Vector3();
  let baseCameraQuat = new THREE.Quaternion();
  let camRight = new THREE.Vector3(1, 0, 0);
  let camUp = new THREE.Vector3(0, 1, 0);

  const MIN_ZOOM = 1.0;
  const MAX_ZOOM = 4.0;
  const SWIPE_THRESHOLD = 50; // px
  const CAMERA_FOCAL_DIST = 2.88446;

  let zoomScale = 1.0;
  let panOffset = { x: 0, y: 0 };
  let isTurnCooldown = false;
  let turnCooldownTimer: any = null;
  let cameraResetRAF: any = null;

  /** 페이지 전환/표지 애니메이션 진행 중인지 여부 확인 (중복 스와이프 및 버튼 입력 방지) */
  function isPageTransitioning(): boolean {
    return (
      isCoverAnimPlaying ||
      isRunPageAnimating ||
      Boolean(moveAnimation) ||
      isTurnCooldown
    );
  }

  /** 페이지 넘김 쿨다운 잠금 설정 */
  function lockPageTurnCooldown(ms = 750) {
    isTurnCooldown = true;
    if (turnCooldownTimer) clearTimeout(turnCooldownTimer);
    turnCooldownTimer = setTimeout(() => {
      isTurnCooldown = false;
      turnCooldownTimer = null;
    }, ms);
  }

  /** 현재 책 상태에 따른 기본 시야각(Base FOV) 반환 */
  function getBaseFOV(): number {
    return LookCoverStatus !== "idle" ? calcFitFOV() : 22.89519;
  }

  /** 2D 이미지 확대와 동일한 체감을 주는 스케일 반영 시야각(Zoomed FOV) 계산 */
  function getZoomedFOV(scale = zoomScale): number {
    const baseFovRad = THREE.MathUtils.degToRad(getBaseFOV());
    const zoomedRad = 2 * Math.atan(Math.tan(baseFovRad / 2) / scale);
    return THREE.MathUtils.radToDeg(zoomedRad);
  }

  /** 확대 정도(zoomScale)에 따른 카메라 위치 이동 범위 클램핑 및 투영 행렬 갱신 */
  function applyCameraZoomAndPan() {
    const cam = threeContext?.camera;
    if (!cam) return;

    cancelAnimationFrame(cam._fovRAF);
    cancelAnimationFrame(cameraResetRAF);

    const baseFovRad = THREE.MathUtils.degToRad(getBaseFOV());
    const baseWorldHeight = 2 * CAMERA_FOCAL_DIST * Math.tan(baseFovRad / 2);
    const baseWorldWidth = baseWorldHeight * (cam.aspect || 1);

    if (zoomScale <= 1.001) {
      zoomScale = 1.0;
    }
    // 기본 배율(1x)에서도 우클릭 패닝 및 그리기 모드 화면 이동이 가능하도록 최소 패닝 범위 보장
    const panAllowance = Math.max(0.45, (1 - 1 / zoomScale) * 0.65);
    const maxPanX = baseWorldWidth * panAllowance;
    const maxPanY = baseWorldHeight * panAllowance;
    panOffset.x = THREE.MathUtils.clamp(panOffset.x, -maxPanX, maxPanX);
    panOffset.y = THREE.MathUtils.clamp(panOffset.y, -maxPanY, maxPanY);

    cam.fov = getZoomedFOV(zoomScale);
    cam.position
      .copy(baseCameraPos)
      .addScaledVector(camRight, panOffset.x)
      .addScaledVector(camUp, panOffset.y);
    cam.updateProjectionMatrix();

    if (isDrawingMode) {
      redrawOverlayCanvas();
    }
  }

  /** 화면 픽셀 이동량(dx, dy)을 현재 시야각 및 확대율에 비례한 3D 카메라 로컬 이동으로 변환 */
  function panCameraByPixels(dx: number, dy: number) {
    const cam = threeContext?.camera;
    const container = threeContext?.container;
    if (!cam || !container || LookCoverStatus === "idle") return;

    const baseFovRad = THREE.MathUtils.degToRad(getBaseFOV());
    const visibleWorldHeight =
      (2 * CAMERA_FOCAL_DIST * Math.tan(baseFovRad / 2)) / zoomScale;
    const worldPerPixel =
      visibleWorldHeight / Math.max(1, container.clientHeight);

    // 2D 이미지 드래그 방향과 동일하게 보이도록 카메라는 반대 방향으로 이동
    panOffset.x -= dx * worldPerPixel;
    panOffset.y += dy * worldPerPixel;
    applyCameraZoomAndPan();
  }

  /** 뷰 상태(카메라 위치 및 스케일) 초기 상태로 복구 (마우스 휠 클릭 또는 3터치 시 호출) */
  function resetCameraView(animate = true) {
    const cam = threeContext?.camera;
    if (!cam) return;

    zoomScale = 1.0;
    panOffset.x = 0;
    panOffset.y = 0;

    cancelAnimationFrame(cam._fovRAF);
    cancelAnimationFrame(cameraResetRAF);

    const targetFov = getBaseFOV();
    if (!animate) {
      cam.position.copy(baseCameraPos);
      cam.fov = targetFov;
      cam.updateProjectionMatrix();
      if (isDrawingMode) redrawOverlayCanvas();
      return;
    }

    const startPos = cam.position.clone();
    const startFov = cam.fov;
    const duration = 300;
    const startTime = performance.now();

    const step = (now: number) => {
      const t = Math.min((now - startTime) / duration, 1);
      const eased = easeInOutSine(t);
      cam.position.lerpVectors(startPos, baseCameraPos, eased);
      cam.fov = startFov + (targetFov - startFov) * eased;
      cam.updateProjectionMatrix();
      if (isDrawingMode) redrawOverlayCanvas();

      if (t < 1) {
        cameraResetRAF = requestAnimationFrame(step);
      } else {
        cam.position.copy(baseCameraPos);
        cam.fov = targetFov;
        cam.updateProjectionMatrix();
        if (isDrawingMode) redrawOverlayCanvas();
        cameraResetRAF = null;
      }
    };

    cameraResetRAF = requestAnimationFrame(step);
  }

  /** 캔버스 포인터/터치/휠 이벤트 바인딩 */
  function setupViewerGestures(domElement: HTMLElement) {
    const activePointers = new Map<
      number,
      { x: number; y: number; startX: number; startY: number; button: number }
    >();
    let multiTouchUsedInSession = false;
    let initialPinchDist = 0;
    let initialPinchZoom = 1.0;
    let lastPinchCenter = { x: 0, y: 0 };

    const getTwoPointerMetrics = () => {
      const pts = Array.from(activePointers.values());
      const dx = pts[0].x - pts[1].x;
      const dy = pts[0].y - pts[1].y;
      return {
        dist: Math.hypot(dx, dy),
        center: {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        },
      };
    };

    // 우클릭 패닝 시 브라우저 기본 컨텍스트 메뉴 표시 차단
    const onContextMenu = (e: MouseEvent) => {
      if (!isReadingMode.value || !isEPubLoaded) return;
      e.preventDefault();
    };

    // 마우스 휠 버튼(가운데 버튼) 기본 자동 스크롤 방지 및 즉시 뷰 복구
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1) {
        e.preventDefault();
        if (!isReadingMode.value || !isEPubLoaded) return;
        resetCameraView(true);
      } else if (e.button === 2 && isReadingMode.value && isEPubLoaded) {
        e.preventDefault();
      }
    };

    // 3터치 시 즉시 뷰 상태(위치 및 스케일) 복구
    const onTouchStart = (e: TouchEvent) => {
      if (!isReadingMode.value || !isEPubLoaded) return;
      if (e.touches.length >= 3) {
        multiTouchUsedInSession = true;
        activePointers.clear();
        resetCameraView(true);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!isReadingMode.value || !isEPubLoaded || showBuyGuideModal) return;

      // 마우스 휠 버튼(button === 1) 클릭 시 뷰 복구
      if (e.pointerType === "mouse" && e.button === 1) {
        e.preventDefault();
        resetCameraView(true);
        return;
      }

      // 마우스는 좌클릭(button === 0) 및 우클릭 패닝(button === 2) 허용
      if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 2) return;
      if (e.pointerType === "mouse" && e.button === 2) {
        e.preventDefault();
      }

      const isRightClick = e.pointerType === "mouse" && e.button === 2;

      domElement.setPointerCapture?.(e.pointerId);
      activePointers.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        button: isRightClick ? 2 : 0,
      });

      if (activeDrawingSession) {
        commitActiveStroke(activeDrawingSession);
        activeDrawingSession = null;
      }

      if (activePointers.size >= 3) {
        multiTouchUsedInSession = true;
        activePointers.clear();
        resetCameraView(true);
        return;
      }

      if (activePointers.size === 2) {
        multiTouchUsedInSession = true;
        const metrics = getTwoPointerMetrics();
        initialPinchDist = Math.max(1, metrics.dist);
        initialPinchZoom = zoomScale;
        lastPinchCenter = metrics.center;
      } else if (activePointers.size === 1) {
        multiTouchUsedInSession = false;
        // 🌟 그리기 모드일 때: 좌클릭(또는 터치)만 선 그리기로 분기하고, 우클릭은 패닝 전용으로 유지
        if (
          !isRightClick &&
          isDrawingMode &&
          LookCoverStatus !== "idle" &&
          !isPageTransitioning()
        ) {
          const hit = hitTestVisiblePage2D(e.clientX, e.clientY);
          if (hit) {
            startDrawingStroke2D(hit.rect, hit.u, hit.v);
          }
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!activePointers.has(e.pointerId)) return;
      const prev = activePointers.get(e.pointerId)!;
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      prev.x = e.clientX;
      prev.y = e.clientY;

      if (!isReadingMode.value || !isEPubLoaded || showBuyGuideModal) return;

      if (activePointers.size === 2) {
        // 2터치 전환 시 방금 시작된 미세 점 스트로크가 있다면 취소
        if (activeDrawingSession) {
          cancelActiveStroke(activeDrawingSession);
          activeDrawingSession = null;
        }
        // 🌟 2터치 핀치 줌 & 동시 패닝
        if (LookCoverStatus === "idle" || isPageTransitioning()) return;
        const metrics = getTwoPointerMetrics();
        if (initialPinchDist > 0) {
          const ratio = metrics.dist / initialPinchDist;
          zoomScale = THREE.MathUtils.clamp(
            initialPinchZoom * ratio,
            MIN_ZOOM,
            MAX_ZOOM,
          );
          applyCameraZoomAndPan();
        }
        const centerDx = metrics.center.x - lastPinchCenter.x;
        const centerDy = metrics.center.y - lastPinchCenter.y;
        lastPinchCenter = metrics.center;
        if (zoomScale > 1.001) {
          panCameraByPixels(centerDx, centerDy);
        }
      } else if (activePointers.size === 1 && !multiTouchUsedInSession) {
        const isRightDragging =
          prev.button === 2 ||
          (e.pointerType === "mouse" && (e.buttons & 2) !== 0);

        if (isRightDragging) {
          // 🌟 PC 우클릭 드래그: 그리기 모드 여부나 배율과 무관하게 즉시 화면 패닝 수행
          prev.button = 2;
          if (activeDrawingSession) {
            commitActiveStroke(activeDrawingSession);
            activeDrawingSession = null;
          }
          panCameraByPixels(dx, dy);
        } else if (isDrawingMode && activeDrawingSession) {
          // 🌟 그리기 모드(좌클릭/터치): 3D 텍스처 업로드 없이 최상단 2D 그리기 레이어에만 즉시 커브 세그먼트 렌더링
          const uv = clientPointToPageUV(
            e.clientX,
            e.clientY,
            activeDrawingSession.rect,
          );
          if (uv) {
            appendDrawingStrokePoint2D(activeDrawingSession, uv.u, uv.v);
          }
        } else if (zoomScale > 1.001 || isDrawingMode) {
          // 🌟 스케일 조정 이후(zoomScale > 1) 또는 그리기 모드 배경 드래그 시 패닝 동작
          panCameraByPixels(dx, dy);
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const ptr = activePointers.get(e.pointerId);
      activePointers.delete(e.pointerId);
      domElement.releasePointerCapture?.(e.pointerId);

      if (activeDrawingSession && activePointers.size === 0) {
        commitActiveStroke(activeDrawingSession);
        activeDrawingSession = null;
        multiTouchUsedInSession = false;
        return;
      }

      if (!ptr) return;

      // 🌟 기본 스케일(1x) 상태에서 좌클릭(또는 1터치) pointerdown-up 쌍의 X축 이동량으로 스와이프 전환
      // (단, 우클릭 패닝이나 그리기 모드에서는 좌우 스와이프에 의한 페이지 전환이 일어나지 않음)
      if (
        ptr.button === 0 &&
        !isDrawingMode &&
        activePointers.size === 0 &&
        !multiTouchUsedInSession &&
        zoomScale <= 1.001 &&
        isReadingMode.value &&
        isEPubLoaded &&
        !showBuyGuideModal
      ) {
        const totalDx = e.clientX - ptr.startX;
        const totalDy = e.clientY - ptr.startY;

        if (
          Math.abs(totalDx) >= SWIPE_THRESHOLD &&
          Math.abs(totalDx) > Math.abs(totalDy) * 1.2
        ) {
          // 전환 애니메이션 중에는 중복 스와이프 입력 무시
          if (isPageTransitioning()) return;

          if (totalDx < 0) {
            // 왼쪽으로 스와이프 -> 다음 페이지
            NextPageBtn();
          } else {
            // 오른쪽으로 스와이프 -> 이전 페이지
            PrevPageBtn();
          }
        }
      }

      if (activePointers.size === 0) {
        multiTouchUsedInSession = false;
      } else if (activePointers.size === 1) {
        // 2터치에서 1터치로 줄어든 경우 남은 포인터 기준점 갱신
        const remaining = Array.from(activePointers.values())[0];
        remaining.startX = remaining.x;
        remaining.startY = remaining.y;
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      activePointers.delete(e.pointerId);
      domElement.releasePointerCapture?.(e.pointerId);
      if (activeDrawingSession && activePointers.size === 0) {
        commitActiveStroke(activeDrawingSession);
        activeDrawingSession = null;
      }
      if (activePointers.size === 0) {
        multiTouchUsedInSession = false;
      }
    };

    // 마우스 휠로 스케일(줌) 조정 -> 이후 패닝 모드로 동작
    const onWheel = (e: WheelEvent) => {
      if (!isReadingMode.value || !isEPubLoaded || showBuyGuideModal) return;
      e.preventDefault();
      if (LookCoverStatus === "idle" || isPageTransitioning()) return;

      const zoomFactor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomScale = THREE.MathUtils.clamp(
        zoomScale * zoomFactor,
        MIN_ZOOM,
        MAX_ZOOM,
      );
      applyCameraZoomAndPan();
    };

    domElement.addEventListener("contextmenu", onContextMenu);
    domElement.addEventListener("mousedown", onMouseDown);
    domElement.addEventListener("touchstart", onTouchStart, { passive: true });
    domElement.addEventListener("pointerdown", onPointerDown);
    domElement.addEventListener("pointermove", onPointerMove);
    domElement.addEventListener("pointerup", onPointerUp);
    domElement.addEventListener("pointercancel", onPointerCancel);
    domElement.addEventListener("wheel", onWheel, { passive: false });
  }

  let isCoverAnimPlaying = true;
  async function LoadUIButtons() {
    console.log("LoadUIButtons");
  }

  function idle_zoom_act() {
    animateFOV(threeContext.camera, calcFitFOV());
    if (AllPages[0].video) {
      const cover = AllPages[0].page.getObjectByName("Plane");
      cover.material.emissive = new THREE.Color(0xffffff);
      cover.material.emissiveMap = VideoTexture;
      cover.material.emissiveIntensity = 0;
      animateEmissive(cover, 1, 1500);
    } else {
      LoadCurrentThumbnail(AllPages[0].page, 0, {
        isEmission: true,
        isFront: true,
        isOriginal: true,
      });
    }
    playAnimation(EmptyPageObj, "zoomCover", {
      onFinished: () => {
        isCoverAnimPlaying = false;
      },
    });
    LookCoverStatus = "front";
  }

  function MakeThumbnailPageCurrent() {
    const viewPage = CurrentViewPage;
    const delayMs = Math.max(0, viewPage) * 70 + 1000;
    if (viewPage > 0) {
      setTimeout(() => {
        const useEmission = LookCoverStatus !== "idle";
        if (singlePageForm) {
          if (viewPage < AllPages.length) {
            LoadCurrentThumbnail(AllPages[viewPage]?.page, viewPage, {
              isEmission: useEmission,
              isFront: true,
              isOriginal: false,
            });
          } else {
            LoadCurrentThumbnail(
              AllPages[AllPages.length - 1]?.page,
              PagePaths.length - 1,
              {
                isEmission: useEmission,
                isFront: false,
                isOriginal: false,
              },
            );
          }
        } else {
          const current = viewPage - 1;
          if (viewPage === 1) {
            LoadCurrentThumbnail(AllPages[1]?.page, 1, {
              isEmission: useEmission,
              isFront: true,
              isOriginal: false,
            });
          } else if (viewPage < AllPages.length) {
            LoadCurrentThumbnail(AllPages[current]?.page, current * 2, {
              isEmission: useEmission,
              isFront: false,
              isOriginal: false,
            });
            if (viewPage < AllPages.length - 1) {
              LoadCurrentThumbnail(AllPages[viewPage]?.page, current * 2 + 1, {
                isEmission: useEmission,
                isFront: true,
                isOriginal: false,
              });
            }
          } else {
            LoadCurrentThumbnail(
              AllPages[AllPages.length - 1]?.page,
              PagePaths.length - 1,
              {
                isEmission: useEmission,
                isFront: false,
                isOriginal: false,
              },
            );
          }
        }
        clearHighResCache(getCurrentActiveHighResIndices());
      }, delayMs);
    } else {
      setTimeout(() => {
        clearHighResCache(getCurrentActiveHighResIndices());
      }, 1000);
    }
  }

  function back_cover_act() {
    animateFOV(threeContext.camera, calcFitFOV());
    playAnimation(EmptyPageObj, "lookCoverBack", {
      reverse: true,
      onFinished: () => {
        isCoverAnimPlaying = false;
      },
    });
    LookCoverStatus = "front";
  }

  function button_anim(node: any) {
    return {
      duration: 450,
      easing: cubicOut,
      css: (t: number) => {
        return `
          overflow: hidden;
          opacity: ${t};
          width: ${t * 74}px;
          height: ${t * 44}px;
          margin-left: ${t * 10}px;
          border-width: ${t * 1.5}px;
          font-size: ${t * 14}px;
        `;
      },
    };
  }

  function showFrontCover() {
    if (isPageTransitioning()) return;
    if (isDrawingMode) {
      exitDrawingModeAndSave();
    }
    targetBloom = 0;
    isCoverAnimPlaying = true;
    switch (LookCoverStatus) {
      case "idle":
        idle_zoom_act();
        break;
      case "front":
        {
          if (CurrentViewPage == 0) {
            animateFOV(threeContext.camera, calcFitFOV());
            const lastModelIndex = AllPages.length - 1;
            const lastImageIndex = PagePaths.length - 1;
            LoadCurrentThumbnail(
              AllPages[lastModelIndex].page,
              lastImageIndex,
              {
                isEmission: true,
                isFront: false,
                isOriginal: true,
              },
            );
            playAnimation(EmptyPageObj, "lookCoverBack", {
              onFinished: () => {
                isCoverAnimPlaying = false;
              },
            });
            LookCoverStatus = "back";
          } else {
            animateFOV(threeContext.camera, calcFitFOV());
            toggleMove(
              threeContext.scene?.getObjectByName("page_center"),
              false,
            );
            const BackToFrontCover = async () => {
              toggleMove(
                threeContext.scene?.getObjectByName("page_center"),
                false,
              );
              MakeThumbnailPageCurrent();
              for (let i = 0, j = CurrentViewPage; i < j; i++) {
                PrevPage(true);
                await new Promise((done) => setTimeout(done, 70));
              }
              UserViewPage = 0;
              await new Promise((done) => setTimeout(done, 1000));
              isCoverAnimPlaying = false;
            };
            BackToFrontCover();
          }
        }
        break;
      case "back": {
        back_cover_act();
        break;
      }
    }
  }

  // 🌟 이전 버튼 및 오른쪽 스와이프 전환 핸들러 (하단 메뉴 전환 시 그리기 즉시 저장 및 종료)
  function PrevPageBtn() {
    if (isPageTransitioning()) return;
    if (LookCoverStatus === "idle" || UserViewPage <= 0) return;

    if (isDrawingMode) {
      exitDrawingModeAndSave();
    }
    if (zoomScale > 1.001 || panOffset.x !== 0 || panOffset.y !== 0) {
      resetCameraView(true);
    }
    lockPageTurnCooldown(750);
    PrevPage();
  }

  // 🌟 다음 버튼 및 왼쪽 스와이프 전환 핸들러 (하단 메뉴 전환 시 그리기 즉시 저장 및 종료)
  function NextPageBtn() {
    if (isPageTransitioning()) return;

    if (isDrawingMode) {
      exitDrawingModeAndSave();
    }

    if (isPreviewMode.value && UserViewPage >= 4) {
      showBuyGuideModal = true;
      return;
    }

    switch (LookCoverStatus) {
      case "idle":
        if (CurrentViewPage == 0) {
          isCoverAnimPlaying = true;
          idle_zoom_act();
        }
        break;
      case "back":
        isCoverAnimPlaying = true;
        back_cover_act();
        break;
      default:
        if (zoomScale > 1.001 || panOffset.x !== 0 || panOffset.y !== 0) {
          resetCameraView(true);
        }
        break;
    }
    lockPageTurnCooldown(750);
    NextPage();
  }

  async function ChooseBtn() {
    if (isCoverAnimPlaying || isRunPageAnimating) return;
    if (isDrawingMode) {
      await exitDrawingModeAndSave();
    }
    isCoverAnimPlaying = true;
    if (LookCoverStatus == "back")
      await playAnimation(EmptyPageObj, "lookCoverBack", {
        onFinished: () => {
          isCoverAnimPlaying = false;
        },
        reverse: true,
      });

    if (LookCoverStatus != "idle") {
      animateFOV(threeContext.camera, 22.89);

      for (let i = 0, j = AllPages.length; i < j; i++) {
        const page = AllPages[i].page;
        const front = page.getObjectByName("Plane");
        const back = page.getObjectByName("Plane_1");
        animateEmissive(front, 0, 1500);
        animateEmissive(back, 0, 1500);
      }
      if (AllPages[0].video) {
      } else
        LoadCurrentThumbnail(AllPages[0].page, 0, {
          isEmission: true,
          isFront: true,
          isOriginal: true,
        });
      playAnimation(EmptyPageObj, "zoomCover", {
        onFinished: () => {
          isCoverAnimPlaying = false;
        },
        reverse: true,
      });
      LookCoverStatus = "idle";
    }
    const closeBook = async () => {
      for (let i = 0, j = CurrentViewPage; i < j; i++) {
        PrevPage(true);
        await new Promise((done) => setTimeout(done, 70));
      }
      UserViewPage = 0;
      await new Promise((done) => setTimeout(done, 1000));
      isCoverAnimPlaying = false;
    };
    MakeThumbnailPageCurrent();
    closeBook();
    toggleMove(threeContext.scene?.getObjectByName("page_center"), false);
  }

  // --------------------------------------------------------------------------
  // 🌟 [3D 아트북 따라그리기 — 2D 최상단 그리기 레이어 & 페이지 전환 직전 텍스처 베이킹]
  // --------------------------------------------------------------------------
  interface DrawStroke {
    mode: "brush" | "erase";
    color: string;
    size: number; // 2000px 폭 기준 브러시 굵기
    points: number[]; // 정규화 UV 평탄화 배열 [u0, v0, u1, v1, ...]
  }

  interface PageScreenRect {
    pageIdx: number;
    mesh: THREE.Mesh;
    x0: number; // UV(0,0)의 화면 X 좌표 (px)
    y0: number; // UV(0,0)의 화면 Y 좌표 (px)
    x1: number; // UV(1,1)의 화면 X 좌표 (px)
    y1: number; // UV(1,1)의 화면 Y 좌표 (px)
    w: number; // x1 - x0
    h: number; // y1 - y0
  }

  interface HighResDrawState {
    baseBitmap: ImageBitmap;
    baseTexture: THREE.Texture; // 그리기 모드에서 표시할 순수 원본 텍스처 (VRAM 업로드 1회)
    bakedCanvas: HTMLCanvasElement | null; // 합성 텍스처 재사용용 캔버스
    bakedTexture: THREE.Texture | null; // 페이지 전환 직전/평상시에만 합성된 텍스처
  }

  interface ActiveDrawingSession {
    pageIdx: number;
    mesh: THREE.Mesh;
    rect: PageScreenRect;
    stroke: DrawStroke;
  }

  let isDrawingMode = $state(false);
  let drawingOverlayCanvas = $state<HTMLCanvasElement | null>(null);
  let drawToolMode = $state<"brush" | "erase">("brush");
  let drawColor = $state("#ff3b30");
  let drawBrushSize = $state(12);
  let isColorPickerOpen = $state(false);
  let undoCount = $state(0);
  let redoCount = $state(0);

  const DRAW_COLOR_PRESETS = [
    "#ff3b30",
    "#ff9500",
    "#ffcc00",
    "#34c759",
    "#0a84ff",
    "#5856d6",
    "#ffffff",
    "#1c1c1e",
  ];

  let bookDrawingsMap = new Map<number, DrawStroke[]>();
  let redoStrokesMap = new Map<number, DrawStroke[]>();
  let undoPageHistory: number[] = [];
  let redoPageHistory: number[] = [];
  let dirtyDrawingPages = new Set<number>();
  let thumbBaseBitmaps: ImageBitmap[] = [];
  let highResPageDrawStates = new Map<number, HighResDrawState>();
  let activeDrawingSession: ActiveDrawingSession | null = null;

  const tempCornerTL = new THREE.Vector3();
  const tempCornerBR = new THREE.Vector3();

  function syncUndoRedoCounts() {
    undoCount = undoPageHistory.length;
    redoCount = redoPageHistory.length;
  }

  /** 서버에서 현재 도서의 페이지별 커브 스트로크 JSON 불러오기 */
  async function fetchBookDrawingsFromServer(bookId: string) {
    bookDrawingsMap.clear();
    redoStrokesMap.clear();
    undoPageHistory = [];
    redoPageHistory = [];
    dirtyDrawingPages.clear();
    syncUndoRedoCounts();

    try {
      const res = await fetch(
        `/api/books/${encodeURIComponent(bookId)}/drawings`,
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data?.pages && typeof data.pages === "object") {
        for (const [k, strokes] of Object.entries(data.pages)) {
          const idx = Number(k);
          if (!Number.isNaN(idx) && Array.isArray(strokes)) {
            bookDrawingsMap.set(idx, strokes as DrawStroke[]);
          }
        }
      }
    } catch (e) {
      console.warn("그리기 JSON 로드 생략:", e);
    }
  }

  /** 변경된 그리기 스트로크 JSON을 서버에 저장 */
  async function saveDrawingsToServer() {
    if (!CurrentBookInfo?.id || dirtyDrawingPages.size === 0) return;

    const pagesPayload: Record<string, DrawStroke[]> = {};
    for (const pageIdx of dirtyDrawingPages) {
      pagesPayload[String(pageIdx)] = bookDrawingsMap.get(pageIdx) || [];
    }
    dirtyDrawingPages.clear();

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const res = await fetch(
        `/api/books/${encodeURIComponent(CurrentBookInfo.id)}/drawings`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ pages: pagesPayload }),
        },
      );
      if (res.ok) {
        toastManager.upsertToast({
          id: "drawSave",
          message: "그리기 내역이 저장되었습니다.",
        });
      }
    } catch (e) {
      console.error("그리기 JSON 서버 게시 실패:", e);
    }
  }

  /**
   * 🌟 3D 페이지 메쉬의 UV(0,0) 자리와 UV(1,1) 자리가 화면(px)의 어디에 위치하는지 계산
   * (Raycaster 없이 4배 이상 가벼운 2D 화면 좌표 매핑 수행)
   */
  function getMeshScreenRect(mesh: THREE.Mesh): PageScreenRect | null {
    const cam = threeContext?.camera;
    const container = threeContext?.container;
    if (!cam || !container || !mesh?.geometry) return null;

    const geom = mesh.geometry as THREE.BufferGeometry;
    if (!geom.userData.uvCorners) {
      const uvAttr = geom.attributes.uv;
      if (!uvAttr) return null;

      let tlIdx = 0;
      let brIdx = 0;
      let minDistTL = Infinity;
      let minDistBR = Infinity;

      for (let i = 0; i < uvAttr.count; i++) {
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        const dTL = u * u + v * v;
        const dBR = (1 - u) * (1 - u) + (1 - v) * (1 - v);
        if (dTL < minDistTL) {
          minDistTL = dTL;
          tlIdx = i;
        }
        if (dBR < minDistBR) {
          minDistBR = dBR;
          brIdx = i;
        }
      }

      geom.userData.uvCorners = {
        tlIdx,
        brIdx,
        u0: uvAttr.getX(tlIdx),
        v0: uvAttr.getY(tlIdx),
        u1: uvAttr.getX(brIdx),
        v1: uvAttr.getY(brIdx),
      };
    }

    const { tlIdx, brIdx, u0, v0, u1, v1 } = geom.userData.uvCorners;
    const cw = Math.max(1, container.clientWidth);
    const ch = Math.max(1, container.clientHeight);

    mesh.updateWorldMatrix(true, false);
    cam.updateMatrixWorld();

    // 모프 타겟(페이지 플립 변형)까지 자동 반영된 정점 위치 추출 후 카메라 투영
    mesh.getVertexPosition(tlIdx, tempCornerTL);
    tempCornerTL.applyMatrix4(mesh.matrixWorld).project(cam);

    mesh.getVertexPosition(brIdx, tempCornerBR);
    tempCornerBR.applyMatrix4(mesh.matrixWorld).project(cam);

    const ax = (tempCornerTL.x * 0.5 + 0.5) * cw;
    const ay = (-tempCornerTL.y * 0.5 + 0.5) * ch;
    const bx = (tempCornerBR.x * 0.5 + 0.5) * cw;
    const by = (-tempCornerBR.y * 0.5 + 0.5) * ch;

    const du = Math.abs(u1 - u0) > 1e-4 ? u1 - u0 : 1;
    const dv = Math.abs(v1 - v0) > 1e-4 ? v1 - v0 : 1;

    const x0 = ax - (u0 * (bx - ax)) / du;
    const y0 = ay - (v0 * (by - ay)) / dv;
    const x1 = x0 + (bx - ax) / du;
    const y1 = y0 + (by - ay) / dv;

    return {
      pageIdx: mesh.userData.pageIndex as number,
      mesh,
      x0,
      y0,
      x1,
      y1,
      w: x1 - x0,
      h: y1 - y0,
    };
  }

  /** 현재 펼쳐진 페이지들의 화면 영역(PageScreenRect) 배열 반환 */
  function getVisiblePageScreenRects(): PageScreenRect[] {
    const meshes = getVisiblePageMeshes();
    const rects: PageScreenRect[] = [];
    for (const m of meshes) {
      const r = getMeshScreenRect(m as THREE.Mesh);
      if (r) rects.push(r);
    }
    return rects;
  }

  /** 화면 좌표(clientX, clientY)가 어느 페이지의 2D 투영 영역 내부인지 O(1) 판별 */
  function hitTestVisiblePage2D(clientX: number, clientY: number) {
    const dom = threeContext?.renderer?.domElement;
    if (!dom) return null;
    const bounds = dom.getBoundingClientRect();
    const px = clientX - bounds.left;
    const py = clientY - bounds.top;

    const rects = getVisiblePageScreenRects();
    for (const r of rects) {
      if (Math.abs(r.w) < 1 || Math.abs(r.h) < 1) continue;
      const u = (px - r.x0) / r.w;
      const v = (py - r.y0) / r.h;
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
        return { rect: r, u, v };
      }
    }
    return null;
  }

  /** 드래그 중인 포인터 좌표를 해당 페이지의 정규화 UV로 변환 */
  function clientPointToPageUV(
    clientX: number,
    clientY: number,
    rect: PageScreenRect,
  ) {
    const dom = threeContext?.renderer?.domElement;
    if (!dom || Math.abs(rect.w) < 1 || Math.abs(rect.h) < 1) return null;
    const bounds = dom.getBoundingClientRect();
    const px = clientX - bounds.left;
    const py = clientY - bounds.top;
    const u = (px - rect.x0) / rect.w;
    const v = (py - rect.y0) / rect.h;
    if (u < -0.02 || u > 1.02 || v < -0.02 || v > 1.02) return null;
    return {
      u: THREE.MathUtils.clamp(u, 0, 1),
      v: THREE.MathUtils.clamp(v, 0, 1),
    };
  }

  /** 단일 스트로크를 임의의 영역(x0, y0, width, height)에 이차 베지어 커브로 렌더링 */
  function drawStrokeCurveInRect(
    ctx: CanvasRenderingContext2D,
    stroke: DrawStroke,
    x0: number,
    y0: number,
    width: number,
    height: number,
  ) {
    const pts = stroke.points;
    if (!pts || pts.length < 2) return;

    ctx.save();
    ctx.globalCompositeOperation =
      stroke.mode === "erase" ? "destination-out" : "source-over";
    const styleColor = stroke.mode === "erase" ? "rgba(0,0,0,1)" : stroke.color;
    ctx.strokeStyle = styleColor;
    ctx.fillStyle = styleColor;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const lineWidth = Math.max(1.2, (stroke.size / 2000) * Math.abs(width));
    ctx.lineWidth = lineWidth;

    const numPts = Math.floor(pts.length / 2);
    const sx0 = x0 + pts[0] * width;
    const sy0 = y0 + pts[1] * height;

    if (numPts === 1) {
      ctx.beginPath();
      ctx.arc(sx0, sy0, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (numPts === 2) {
      ctx.beginPath();
      ctx.moveTo(sx0, sy0);
      ctx.lineTo(x0 + pts[2] * width, y0 + pts[3] * height);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(sx0, sy0);
      for (let i = 1; i < numPts - 1; i++) {
        const cx = x0 + pts[i * 2] * width;
        const cy = y0 + pts[i * 2 + 1] * height;
        const nx = x0 + pts[(i + 1) * 2] * width;
        const ny = y0 + pts[(i + 1) * 2 + 1] * height;
        ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
      }
      ctx.lineTo(
        x0 + pts[(numPts - 1) * 2] * width,
        y0 + pts[(numPts - 1) * 2 + 1] * height,
      );
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * 🌟 최상단 2D 그리기 레이어(drawingOverlayCanvas) 전체 갱신
   * (화면 해상도만 사용하므로 2000px+ 텍스처 업로드 대비 4배 이상 가볍고 줌/패닝 시에도 즉시 재투영)
   */
  function redrawOverlayCanvas() {
    if (!drawingOverlayCanvas || !threeContext?.container) return;
    const container = threeContext.container;
    const cw = Math.max(1, container.clientWidth);
    const ch = Math.max(1, container.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (
      drawingOverlayCanvas.width !== Math.floor(cw * dpr) ||
      drawingOverlayCanvas.height !== Math.floor(ch * dpr)
    ) {
      drawingOverlayCanvas.width = Math.floor(cw * dpr);
      drawingOverlayCanvas.height = Math.floor(ch * dpr);
    }

    const ctx = drawingOverlayCanvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    if (!isDrawingMode) return;

    const rects = getVisiblePageScreenRects();
    for (const r of rects) {
      const strokes = bookDrawingsMap.get(r.pageIdx) || [];
      const hasActive =
        activeDrawingSession && activeDrawingSession.pageIdx === r.pageIdx;
      if (strokes.length === 0 && !hasActive) continue;

      ctx.save();
      ctx.beginPath();
      ctx.rect(
        Math.min(r.x0, r.x1),
        Math.min(r.y0, r.y1),
        Math.abs(r.w),
        Math.abs(r.h),
      );
      ctx.clip();

      for (const s of strokes) {
        drawStrokeCurveInRect(ctx, s, r.x0, r.y0, r.w, r.h);
      }
      if (hasActive && activeDrawingSession) {
        drawStrokeCurveInRect(
          ctx,
          activeDrawingSession.stroke,
          r.x0,
          r.y0,
          r.w,
          r.h,
        );
      }
      ctx.restore();
    }
  }

  /**
   * 🌟 포인터 이동 시 최상단 2D 그리기 레이어에만 최신 커브 선분 1개를 즉시 렌더링 (WebGL 텍스처 업데이트 0회)
   */
  function drawIncrementalSegmentOnOverlay2D(session: ActiveDrawingSession) {
    if (!drawingOverlayCanvas || !threeContext?.container) return;
    const ctx = drawingOverlayCanvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { rect, stroke } = session;
    const pts = stroke.points;
    const numPts = Math.floor(pts.length / 2);
    const { x0, y0, w, h } = rect;
    const lineWidth = Math.max(1.2, (stroke.size / 2000) * Math.abs(w));

    ctx.save();
    ctx.beginPath();
    ctx.rect(
      Math.min(rect.x0, rect.x1),
      Math.min(rect.y0, rect.y1),
      Math.abs(w),
      Math.abs(h),
    );
    ctx.clip();

    ctx.globalCompositeOperation =
      stroke.mode === "erase" ? "destination-out" : "source-over";
    const styleColor = stroke.mode === "erase" ? "rgba(0,0,0,1)" : stroke.color;
    ctx.strokeStyle = styleColor;
    ctx.fillStyle = styleColor;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = lineWidth;

    if (numPts === 1) {
      const sx0 = x0 + pts[0] * w;
      const sy0 = y0 + pts[1] * h;
      ctx.beginPath();
      ctx.arc(sx0, sy0, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (numPts === 2) {
      const sx0 = x0 + pts[0] * w;
      const sy0 = y0 + pts[1] * h;
      const sx1 = x0 + pts[2] * w;
      const sy1 = y0 + pts[3] * h;
      ctx.beginPath();
      ctx.moveTo(sx0, sy0);
      ctx.lineTo((sx0 + sx1) / 2, (sy0 + sy1) / 2);
      ctx.stroke();
    } else {
      const i = numPts - 2;
      const prevX = x0 + pts[(i - 1) * 2] * w;
      const prevY = y0 + pts[(i - 1) * 2 + 1] * h;
      const currX = x0 + pts[i * 2] * w;
      const currY = y0 + pts[i * 2 + 1] * h;
      const nextX = x0 + pts[(i + 1) * 2] * w;
      const nextY = y0 + pts[(i + 1) * 2 + 1] * h;

      const startX = i === 1 ? prevX : (prevX + currX) / 2;
      const startY = i === 1 ? prevY : (prevY + currY) / 2;
      const endX = (currX + nextX) / 2;
      const endY = (currY + nextY) / 2;

      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.quadraticCurveTo(currX, currY, endX, endY);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * 🌟 현재 3D 씬의 어떤 페이지 메쉬에든 특정 텍스처가 바인딩되어 있는지 확인
   * (바인딩 중인 텍스처를 성급히 dispose하여 페이지가 검게 뜨는 현상을 원천 차단)
   */
  function isTextureBoundToAnyMesh(
    tex: THREE.Texture | null | undefined,
  ): boolean {
    if (!tex || !AllPages.length) return false;
    for (const p of AllPages) {
      if (!p?.page) continue;
      for (const name of ["Plane", "Plane_1"]) {
        const m = p.page.getObjectByName(name) as any;
        const mat = m?.material;
        if (mat && (mat.map === tex || mat.emissiveMap === tex)) {
          return true;
        }
      }
    }
    return false;
  }

  /** 현재 화면에 펼쳐져 있어 고해상도 텍스처를 유지해야 하는 페이지 인덱스 목록 반환 */
  function getCurrentActiveHighResIndices(): number[] {
    if (!PagePaths?.length) return [];
    if (LookCoverStatus === "idle") return [0];
    if (LookCoverStatus === "back") return [PagePaths.length - 1];
    if (singlePageForm) return [CurrentViewPage];
    if (CurrentViewPage === 0) return [0];
    if (CurrentViewPage >= AllPages.length) return [PagePaths.length - 1];
    const base = (CurrentViewPage - 1) * 2;
    return [base, base + 1];
  }

  /**
   * 🌟 페이지 넘김 애니메이션 직전 또는 그리기 종료 시점에만 1회 3D 페이지 텍스처로 베이킹
   */
  function bakePageStrokesToTexture(pageIdx: number): THREE.Texture | null {
    const state = highResPageDrawStates.get(pageIdx);
    if (!state) return null;

    const strokes = bookDrawingsMap.get(pageIdx) || [];
    const cacheKey = `p_${pageIdx}`;

    // 그리기가 없는 경우: 원본 페이지 텍스처(baseTexture)를 그대로 유지하여
    // 페이지 전환 후 일정 시간(1000ms) 뒤 썸네일로 자연스럽게 교체되도록 보장
    if (strokes.length === 0) {
      if (
        state.bakedTexture &&
        !isTextureBoundToAnyMesh(state.bakedTexture)
      ) {
        state.bakedTexture.dispose();
        state.bakedTexture = null;
        state.bakedCanvas = null;
      }
      highResTextures.set(cacheKey, state.baseTexture);
      return state.baseTexture;
    }

    const w = state.baseBitmap.width;
    const h = state.baseBitmap.height;

    const strokeCanvas = document.createElement("canvas");
    strokeCanvas.width = w;
    strokeCanvas.height = h;
    const sCtx = strokeCanvas.getContext("2d")!;
    for (const s of strokes) {
      drawStrokeCurveInRect(sCtx, s, 0, 0, w, h);
    }

    let displayCanvas = state.bakedCanvas;
    if (
      !displayCanvas ||
      displayCanvas.width !== w ||
      displayCanvas.height !== h
    ) {
      displayCanvas = document.createElement("canvas");
      displayCanvas.width = w;
      displayCanvas.height = h;
      state.bakedCanvas = displayCanvas;
    }

    const dCtx = displayCanvas.getContext("2d")!;
    dCtx.clearRect(0, 0, w, h);
    dCtx.drawImage(state.baseBitmap, 0, 0, w, h);
    dCtx.drawImage(strokeCanvas, 0, 0, w, h);

    if (
      state.bakedTexture &&
      (state.bakedTexture as THREE.CanvasTexture).image === displayCanvas
    ) {
      state.bakedTexture.needsUpdate = true;
      highResTextures.set(cacheKey, state.bakedTexture);
      return state.bakedTexture;
    }

    if (state.bakedTexture && !isTextureBoundToAnyMesh(state.bakedTexture)) {
      state.bakedTexture.dispose();
    }
    const bakedTex = new THREE.CanvasTexture(displayCanvas);
    bakedTex.flipY = false;
    bakedTex.colorSpace = THREE.SRGBColorSpace;
    // Mipmap 재생성 부하 제거로 2000px+ 텍스처 업로드 지연 최소화
    bakedTex.generateMipmaps = false;
    bakedTex.minFilter = THREE.LinearFilter;
    bakedTex.magFilter = THREE.LinearFilter;
    bakedTex.needsUpdate = true;

    state.bakedTexture = bakedTex;
    highResTextures.set(cacheKey, bakedTex);
    return bakedTex;
  }

  /**
   * 🌟 그리기 선이 완료된 이미지도 원본과 동일한 128px 썸네일 파이프라인(inMemoryThumbnails[pageIdx])을 타도록 갱신
   * (페이지 넘김 1000ms 후 썸네일 교체 및 "촤라락" 고속 플립 흐름도에 그대로 편승)
   */
  function updateThumbnailWithDrawings(pageIdx: number) {
    const baseThumb = thumbBaseBitmaps[pageIdx];
    if (!baseThumb) return;

    const strokes = bookDrawingsMap.get(pageIdx) || [];
    const w = baseThumb.width;
    const h = baseThumb.height;

    const existingTex = inMemoryThumbnails[pageIdx];
    const isExistingCanvas =
      existingTex &&
      (existingTex as any).isCanvasTexture &&
      existingTex.image instanceof HTMLCanvasElement &&
      existingTex.image.width === w &&
      existingTex.image.height === h;

    const thumbCanvas = isExistingCanvas
      ? (existingTex.image as HTMLCanvasElement)
      : document.createElement("canvas");
    if (!isExistingCanvas) {
      thumbCanvas.width = w;
      thumbCanvas.height = h;
    }

    const tCtx = thumbCanvas.getContext("2d")!;
    tCtx.clearRect(0, 0, w, h);
    tCtx.drawImage(baseThumb, 0, 0, w, h);

    if (strokes.length > 0) {
      const sCanvas = document.createElement("canvas");
      sCanvas.width = w;
      sCanvas.height = h;
      const sCtx = sCanvas.getContext("2d")!;
      for (const s of strokes) {
        drawStrokeCurveInRect(sCtx, s, 0, 0, w, h);
      }
      tCtx.drawImage(sCanvas, 0, 0, w, h);
    }

    if (isExistingCanvas) {
      existingTex.needsUpdate = true;
      return;
    }

    const newTex = new THREE.CanvasTexture(thumbCanvas);
    newTex.flipY = false;
    newTex.colorSpace = THREE.SRGBColorSpace;
    newTex.generateMipmaps = false;
    newTex.minFilter = THREE.LinearFilter;
    newTex.needsUpdate = true;
    inMemoryThumbnails[pageIdx] = newTex;

    if (existingTex && !isTextureBoundToAnyMesh(existingTex)) {
      existingTex.dispose();
    }
  }

  /**
   * 🌟 그리기 모드 진입:
   * 3D 페이지 메쉬에는 순수 원본 이미지(baseTexture)만 표시하고,
   * 모든 스트로크는 최상단 2D 그리기 레이어(drawingOverlayCanvas)에 분리 렌더링
   */
  async function enterDrawingMode() {
    isDrawingMode = true;
    isColorPickerOpen = false;

    const meshes = getVisiblePageMeshes();
    for (const m of meshes) {
      const pageIdx = m.userData.pageIndex;
      await loadHighResTexture(pageIdx);
      const state = highResPageDrawStates.get(pageIdx);
      if (state && (m as any).material) {
        (m as any).material.map = state.baseTexture;
        if ((m as any).material.emissiveMap) {
          (m as any).material.emissiveMap = state.baseTexture;
        }
        (m as any).material.needsUpdate = true;
      }
    }

    await new Promise(requestAnimationFrame);
    redrawOverlayCanvas();
  }

  /**
   * 🌟 그리기 모드 종료 및 페이지 전환 직전 텍스처 처리:
   * - 그리기가 있는 페이지: 커브가 합성된 이미지로 텍스처를 대체하고, 동일한 썸네일 경로(inMemoryThumbnails)도 함께 갱신
   * - 그리기가 없는 페이지: 원본 페이지 텍스처(baseTexture)를 날리지 않고 그대로 유지하여
   *   페이지가 완전히 넘어간 뒤(1000ms 후) 썸네일로 전환되게 함으로써 검은 페이지 현상 방지
   */
  async function exitDrawingModeAndSave() {
    if (activeDrawingSession) {
      commitActiveStroke(activeDrawingSession);
      activeDrawingSession = null;
    }

    const meshes = getVisiblePageMeshes();
    for (const m of meshes) {
      const pageIdx = m.userData.pageIndex;
      const strokes = bookDrawingsMap.get(pageIdx) || [];

      if (strokes.length > 0) {
        const baked = bakePageStrokesToTexture(pageIdx);
        if (baked && (m as any).material) {
          (m as any).material.map = baked;
          if ((m as any).material.emissiveMap) {
            (m as any).material.emissiveMap = baked;
          }
          (m as any).material.needsUpdate = true;
        }
        updateThumbnailWithDrawings(pageIdx);
      } else {
        // 그리기가 없으면 원본 고해상도 텍스처를 그대로 유지 (1000ms 뒤 썸네일 흐름도로 자연 전환)
        const state = highResPageDrawStates.get(pageIdx);
        if (state) {
          highResTextures.set(`p_${pageIdx}`, state.baseTexture);
          if (
            (m as any).material &&
            (m as any).material.map !== state.baseTexture
          ) {
            (m as any).material.map = state.baseTexture;
            if ((m as any).material.emissiveMap) {
              (m as any).material.emissiveMap = state.baseTexture;
            }
            (m as any).material.needsUpdate = true;
          }
        }
        // 이전에 그렸던 선을 모두 지웠거나 Undo한 경우 썸네일도 깨끗한 원본 썸네일로 복구
        if (dirtyDrawingPages.has(pageIdx)) {
          updateThumbnailWithDrawings(pageIdx);
        }
      }
    }

    isDrawingMode = false;
    isColorPickerOpen = false;
    await saveDrawingsToServer();
  }

  /** 그리기 모드 토글 버튼 핸들러 */
  async function toggleDrawingMode() {
    if (LookCoverStatus === "idle" || isPageTransitioning()) return;

    if (isDrawingMode) {
      await exitDrawingModeAndSave();
    } else {
      await enterDrawingMode();
    }
  }

  /** 2D 그리기 레이어에서 스트로크 시작 */
  function startDrawingStroke2D(rect: PageScreenRect, u: number, v: number) {
    const nu = Number(THREE.MathUtils.clamp(u, 0, 1).toFixed(4));
    const nv = Number(THREE.MathUtils.clamp(v, 0, 1).toFixed(4));
    const effectiveSize =
      drawToolMode === "erase" ? drawBrushSize * 2.4 : drawBrushSize;

    activeDrawingSession = {
      pageIdx: rect.pageIdx,
      mesh: rect.mesh,
      rect,
      stroke: {
        mode: drawToolMode,
        color: drawColor,
        size: effectiveSize,
        points: [nu, nv],
      },
    };
    drawIncrementalSegmentOnOverlay2D(activeDrawingSession);
  }

  /** 2D 그리기 레이어에 스트로크 포인트 추가 (60fps+ 무부하 렌더링) */
  function appendDrawingStrokePoint2D(
    session: ActiveDrawingSession,
    u: number,
    v: number,
  ) {
    const pts = session.stroke.points;
    const lastU = pts[pts.length - 2];
    const lastV = pts[pts.length - 1];
    if (Math.hypot(u - lastU, v - lastV) < 0.001) return;

    const nu = Number(THREE.MathUtils.clamp(u, 0, 1).toFixed(4));
    const nv = Number(THREE.MathUtils.clamp(v, 0, 1).toFixed(4));
    pts.push(nu, nv);
    drawIncrementalSegmentOnOverlay2D(session);
  }

  /** 스트로크 완료 확정 (3D 텍스처 베이킹은 페이지 전환/종료 시점까지 지연) */
  function commitActiveStroke(session: ActiveDrawingSession) {
    const { pageIdx, stroke } = session;
    if (stroke.points.length < 2) return;

    const list = bookDrawingsMap.get(pageIdx) || [];
    list.push(stroke);
    bookDrawingsMap.set(pageIdx, list);

    undoPageHistory.push(pageIdx);
    redoPageHistory = [];
    redoStrokesMap.set(pageIdx, []);
    dirtyDrawingPages.add(pageIdx);
    syncUndoRedoCounts();

    redrawOverlayCanvas();
  }

  /** 멀티터치 전환 등으로 취소된 미완성 스트로크 복구 */
  function cancelActiveStroke(_session: ActiveDrawingSession) {
    redrawOverlayCanvas();
  }

  /** Undo (실행 취소) — 2D 그리기 레이어만 즉시 갱신 */
  function undoDrawing() {
    if (undoPageHistory.length === 0) return;
    const pageIdx = undoPageHistory.pop()!;
    const strokes = bookDrawingsMap.get(pageIdx) || [];
    if (strokes.length === 0) {
      syncUndoRedoCounts();
      return;
    }

    const popped = strokes.pop()!;
    bookDrawingsMap.set(pageIdx, strokes);

    const redoList = redoStrokesMap.get(pageIdx) || [];
    redoList.push(popped);
    redoStrokesMap.set(pageIdx, redoList);
    redoPageHistory.push(pageIdx);

    dirtyDrawingPages.add(pageIdx);
    syncUndoRedoCounts();
    redrawOverlayCanvas();
  }

  /** Redo (다시 실행) — 2D 그리기 레이어만 즉시 갱신 */
  function redoDrawing() {
    if (redoPageHistory.length === 0) return;
    const pageIdx = redoPageHistory.pop()!;
    const redoList = redoStrokesMap.get(pageIdx) || [];
    if (redoList.length === 0) {
      syncUndoRedoCounts();
      return;
    }

    const restored = redoList.pop()!;
    redoStrokesMap.set(pageIdx, redoList);

    const strokes = bookDrawingsMap.get(pageIdx) || [];
    strokes.push(restored);
    bookDrawingsMap.set(pageIdx, strokes);
    undoPageHistory.push(pageIdx);

    dirtyDrawingPages.add(pageIdx);
    syncUndoRedoCounts();
    redrawOverlayCanvas();
  }

  /** 현재 화면에 펼쳐진 활성 페이지 메쉬 목록 수집 */
  function getVisiblePageMeshes(): THREE.Object3D[] {
    const meshes: THREE.Object3D[] = [];
    if (!AllPages.length || LookCoverStatus === "idle") return meshes;

    const addIfValid = (pageObj: THREE.Object3D | undefined, name: string) => {
      const m = pageObj?.getObjectByName(name);
      if (
        m &&
        typeof m.userData?.pageIndex === "number" &&
        m.userData.pageIndex >= 0 &&
        !m.userData.isBlank
      ) {
        meshes.push(m);
      }
    };

    if (LookCoverStatus === "back") {
      addIfValid(AllPages[AllPages.length - 1]?.page, "Plane_1");
    } else if (CurrentViewPage === 0) {
      addIfValid(AllPages[0]?.page, "Plane");
    } else if (CurrentViewPage < AllPages.length) {
      if (!singlePageForm) {
        addIfValid(AllPages[CurrentViewPage - 1]?.page, "Plane_1");
      }
      addIfValid(AllPages[CurrentViewPage]?.page, "Plane");
    } else {
      addIfValid(AllPages[AllPages.length - 1]?.page, "Plane_1");
    }
    return meshes;
  }

  /** 모프 타겟(페이지 넘김 변형) 적용 후에도 바운딩 영역이 정상 유지되도록 확장 */
  function expandGeometryBoundsForMorphs(geometry: THREE.BufferGeometry) {
    geometry.computeBoundingBox();
    if (geometry.morphAttributes?.position && geometry.boundingBox) {
      const tmp = new THREE.Vector3();
      for (const attr of geometry.morphAttributes.position) {
        for (let k = 0; k < attr.count; k++) {
          tmp.fromBufferAttribute(attr, k);
          geometry.boundingBox.expandByPoint(tmp);
        }
      }
      geometry.boundingBox.expandByScalar(2.0);
    }
    if (geometry.boundingBox) {
      geometry.boundingSphere = new THREE.Sphere();
      geometry.boundingBox.getBoundingSphere(geometry.boundingSphere);
    }
  }

  // --------------------------------------------------------------------------
  // Client-side EPUB loader and local cache pipeline
  // --------------------------------------------------------------------------

  /** IndexedDB 캐시 난독화 키 (복사 방지 DRM이 아님) */
  function getBookCacheObfuscationKey(bookId: string): string {
    return `ebook-cache-obfuscation:${bookId}`;
  }

  /**
   * 🌟 이미 생성된 동일 도서의 3D 페이지 메쉬(AllPages)에 새로 로드된 도서 텍스처를 재바인딩
   * (미리보기 후 구매 직후 열람 시 3D 책을 재생성하지 않고 5페이지 이후 텍스처를 즉시 활성화)
   */
  async function refreshExistingPageTextures() {
    if (!AllPages.length || !PagePaths?.length) return;

    if (!AllPages[0].video) {
      await LoadCurrentThumbnail(AllPages[0].page, 0, {
        isEmission: LookCoverStatus === "front" && CurrentViewPage === 0,
        isFront: true,
        isOriginal: true,
      });
    }

    const pageSet = singlePageForm ? 1 : 2;
    let meshIdx = 1;
    for (let i = 1, j = PagePaths.length - 2; i < j; i += pageSet) {
      const PageObj = AllPages[meshIdx]?.page;
      if (PageObj) {
        await LoadCurrentThumbnail(PageObj, i, { isFront: true });
        if (!singlePageForm) {
          await LoadCurrentThumbnail(PageObj, i + 1, { isFront: false });
        }
      }
      meshIdx++;
    }

    const lastMesh = AllPages[AllPages.length - 1]?.page;
    if (lastMesh) {
      await LoadCurrentThumbnail(lastMesh, PagePaths.length - 1, {
        isEmission: LookCoverStatus === "back",
        isFront: false,
        isOriginal: LookCoverStatus === "back",
      });
    }

    if (LookCoverStatus === "front" && CurrentViewPage > 0) {
      if (singlePageForm) {
        if (CurrentViewPage < AllPages.length) {
          await LoadCurrentThumbnail(
            AllPages[CurrentViewPage].page,
            CurrentViewPage,
            { isEmission: true, isFront: true, isOriginal: true },
          );
        }
      } else if (CurrentViewPage < AllPages.length) {
        const prev = CurrentViewPage - 1;
        if (prev > 0) {
          await LoadCurrentThumbnail(AllPages[prev].page, prev * 2, {
            isEmission: true,
            isFront: false,
            isOriginal: true,
          });
        }
        if (CurrentViewPage < AllPages.length - 1) {
          await LoadCurrentThumbnail(
            AllPages[CurrentViewPage].page,
            prev * 2 + 1,
            {
              isEmission: true,
              isFront: true,
              isOriginal: true,
            },
          );
        }
      }
    }
  }

  /**
   * IndexedDB에는 암호화 버퍼만 저장하고, 메모리에서 복호화 후 128px 썸네일을 즉시 추출
   */
  async function loadEpubWithCache(
    info: BookInfo,
    options?: { reuseExistingPages?: boolean; forceReloadCache?: boolean },
  ) {
    const actId = "loadEpub";
    toastManager.upsertToast({ id: actId, message: "전자책을 불러오는 중..." });

    const secretKey = getBookCacheObfuscationKey(info.id);

    try {
      // 🌟 맛보기 모드와 정식 구매본의 캐시 키 분리 (맛보기 파일이 정식본 캐시를 덮어쓰지 않도록 방어)
      const bookCacheKey = isPreviewMode.value
        ? `${info.id}_preview_${info.preview_version || "legacy"}`
        : info.id;
      if (options?.forceReloadCache) {
        await indexed.removeEncryptedBook(`${info.id}_preview`);
        await indexed.removeEncryptedBook(bookCacheKey);
        await indexed.removeEncryptedBook(info.id);
      }
      let encrypted = await indexed.loadEncryptedBook(bookCacheKey);

      if (!encrypted) {
        toastManager.upsertToast({
          id: actId,
          message: "도서 데이터 다운로드 중...",
        });

        let downloadUrl: string;
        if (isPreviewMode.value) {
          // 🌟 맛보기 전용 스트림 중계 API 호출 (실제 파일 경로 완전 은닉)
          downloadUrl = `/api/books/${info.id}/preview?v=${encodeURIComponent(info.preview_version || "legacy")}`;
        } else {
          // 🌟 정식 도서: 서버 소장 권한 검증 미들웨어를 거쳐 스트림 중계 다운로드
          downloadUrl = `/api/books/${info.id}/download`;
        }

        const res = await fetch(downloadUrl);
        if (!res.ok) {
          if (res.status === 403) {
            throw new Error("소장 권한이 없거나 구매가 필요한 도서입니다.");
          }
          throw new Error("도서 다운로드 실패");
        }
        const rawBuffer = await res.arrayBuffer();

        encrypted = await encryptBuffer(rawBuffer, secretKey);
        await indexed.saveEncryptedBook(bookCacheKey, encrypted);
      }

      // 2. RAM 메모리 상에서만 즉석 복호화
      toastManager.upsertToast({
        id: actId,
        message: "전자책 페이지를 준비 중...",
      });
      const decrypted = await decryptBuffer(encrypted, secretKey);
      inMemoryZip = await JSZip.loadAsync(decrypted);

      // 전체 원본 페이지 경로 수집 (물리적 양면 책자 보존)
      PagePaths = getSortedImagePaths(inMemoryZip);

      // 🌟 서버에 저장된 사용자의 페이지별 그리기(커브 스트로크) JSON 로드
      await fetchBookDrawingsFromServer(info.id);

      // 3. 🌟 128px 초경량 썸네일을 RAM에만 생성 (디스크 저장 X, 고속 넘김 100% 지원)
      const oldThumbnails = inMemoryThumbnails;
      const oldBitmaps = thumbBaseBitmaps;
      inMemoryThumbnails = new Array(PagePaths.length);
      thumbBaseBitmaps = new Array(PagePaths.length);

      for (let i = 0, len = PagePaths.length; i < len; i++) {
        // 맛보기 상태이고 5페이지 이후라면 생성 자체를 건너뜀 (완전 빈 페이지로 바인딩)
        if (isPreviewMode.value && i >= 5 && i !== PagePaths.length - 1) continue;

        const blob = await getImageBlob(inMemoryZip, PagePaths[i]);

        // 브라우저 하드웨어 가속 리사이징: 128px 초경량 비트맵 생성 (장당 10KB 미만)
        const thumbBitmap = await createImageBitmap(blob, {
          resizeWidth: 128,
          resizeQuality: "low",
        });
        thumbBaseBitmaps[i] = thumbBitmap;

        // 첫 페이지에서 종횡비 측정
        if (i === 0) {
          PageSize.x = thumbBitmap.width * (2000 / 128);
          PageSize.y = thumbBitmap.height * (2000 / 128);
        }

        if ((bookDrawingsMap.get(i)?.length || 0) > 0) {
          updateThumbnailWithDrawings(i);
        } else {
          const thumbTexture = new THREE.Texture(thumbBitmap);
          thumbTexture.flipY = false;
          thumbTexture.colorSpace = THREE.SRGBColorSpace;
          thumbTexture.needsUpdate = true;

          inMemoryThumbnails[i] = thumbTexture;
        }
      }

      // 4. 3D 페이지 오브젝트 생성 또는 기존 동일 도서 메쉬에 텍스처 재바인딩
      const prevHighResStates = new Map(highResPageDrawStates);
      const prevHighResTextures = new Map(highResTextures);
      highResPageDrawStates.clear();
      highResTextures.clear();

      if (options?.reuseExistingPages && AllPages.length > 0) {
        await refreshExistingPageTextures();
      } else {
        await CreatePageObject({ videoCover: info.video_thumbnail });
      }
      oldThumbnails.forEach((t) => {
        if (t && !isTextureBoundToAnyMesh(t)) t.dispose();
      });
      oldBitmaps.forEach((b) => b?.close?.());
      for (const state of prevHighResStates.values()) {
        if (state.baseTexture && !isTextureBoundToAnyMesh(state.baseTexture)) {
          state.baseTexture.dispose();
        }
        if (
          state.bakedTexture &&
          !isTextureBoundToAnyMesh(state.bakedTexture)
        ) {
          state.bakedTexture.dispose();
        }
        state.baseBitmap?.close?.();
      }
      for (const tex of prevHighResTextures.values()) {
        if (tex && !isTextureBoundToAnyMesh(tex)) {
          tex.dispose();
        }
      }
      isEPubLoaded = true;
    } catch (err) {
      console.error("전자책 로딩 실패:", err);
      toastManager.upsertToast({
        id: actId,
        message: "도서 열람 준비 중 오류 발생",
      });
    }
  }

  /**
   * 🌟 온디맨드 고해상도(2000px+) 스왑:
   * 순수 원본 텍스처(baseTexture)를 생성하고, 저장된 필기가 있고 비-그리기 상태일 때만 1회 합성(Bake)
   */
  async function loadHighResTexture(
    pageIdx: number,
  ): Promise<THREE.Texture | null> {
    if (!inMemoryZip || !PagePaths || !PagePaths[pageIdx]) return null;
    if (isPreviewMode.value && pageIdx >= 5 && pageIdx !== PagePaths.length - 1) return null; // 마지막 뒷표지는 공개

    const cacheKey = `p_${pageIdx}`;
    const existingState = highResPageDrawStates.get(pageIdx);
    if (existingState) {
      if (isDrawingMode) {
        return existingState.baseTexture;
      }
      const savedStrokes = bookDrawingsMap.get(pageIdx) || [];
      if (savedStrokes.length > 0) {
        return (
          existingState.bakedTexture ||
          bakePageStrokesToTexture(pageIdx) ||
          existingState.baseTexture
        );
      }
      highResTextures.set(cacheKey, existingState.baseTexture);
      return existingState.baseTexture;
    }

    try {
      const blob = await getImageBlob(inMemoryZip, PagePaths[pageIdx]);
      // 2000px+ 원본 크기 그대로 비트맵 생성
      const fullBitmap = await createImageBitmap(blob);

      const baseTexture = new THREE.Texture(fullBitmap);
      baseTexture.flipY = false;
      baseTexture.colorSpace = THREE.SRGBColorSpace;
      baseTexture.generateMipmaps = false;
      baseTexture.minFilter = THREE.LinearFilter;
      baseTexture.magFilter = THREE.LinearFilter;
      baseTexture.needsUpdate = true;

      highResPageDrawStates.set(pageIdx, {
        baseBitmap: fullBitmap,
        baseTexture,
        bakedCanvas: null,
        bakedTexture: null,
      });

      const savedStrokes = bookDrawingsMap.get(pageIdx) || [];
      if (!isDrawingMode && savedStrokes.length > 0) {
        const baked = bakePageStrokesToTexture(pageIdx);
        return baked || baseTexture;
      }

      highResTextures.set(cacheKey, baseTexture);
      return baseTexture;
    } catch {
      return null;
    }
  }

  /**
   * 🌟 지나간 페이지의 고해상도 텍스처 메모리 회수:
   * 페이지 넘김(1000ms) 완료 후 썸네일로 교체된 뒤에 호출되며,
   * 아직 3D 씬의 어떤 메쉬에라도 바인딩 중인 텍스처는 절대 dispose하지 않아 검은 페이지 현상을 방지
   */
  function clearHighResCache(keepIndices: number[] = [], forceAll = false) {
    if (forceAll) {
      for (const texture of highResTextures.values()) {
        texture.dispose();
      }
      highResTextures.clear();
      for (const state of highResPageDrawStates.values()) {
        state.baseTexture?.dispose();
        state.bakedTexture?.dispose();
        state.baseBitmap?.close?.();
      }
      highResPageDrawStates.clear();
      return;
    }

    const keepKeys = new Set(keepIndices.map((i) => `p_${i}`));

    for (const [pageIdx, state] of highResPageDrawStates.entries()) {
      if (keepIndices.includes(pageIdx)) continue;
      // 3D 페이지가 아직 넘어가는 중이거나 썸네일로 교체되기 전이어서 메쉬가 물고 있다면 보존
      if (
        isTextureBoundToAnyMesh(state.baseTexture) ||
        isTextureBoundToAnyMesh(state.bakedTexture)
      ) {
        continue;
      }
      state.baseTexture?.dispose();
      state.bakedTexture?.dispose();
      state.baseBitmap?.close?.();
      highResPageDrawStates.delete(pageIdx);
      highResTextures.delete(`p_${pageIdx}`);
    }

    for (const [key, texture] of highResTextures.entries()) {
      if (!keepKeys.has(key) && !isTextureBoundToAnyMesh(texture)) {
        texture.dispose();
        highResTextures.delete(key);
      }
    }
  }

  function getSortedImagePaths(zip: JSZip): string[] {
    return Object.keys(zip.files)
      .filter(
        (path) => !zip.files[path].dir && /\.(jpg|jpeg|png|webp)$/i.test(path),
      )
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  async function getImageBlob(zip: JSZip, path: string): Promise<Blob> {
    const file = zip.file(path);
    if (!file) throw new Error(`파일 누락: ${path}`);
    return await file.async("blob");
  }

  let isEPubLoaded = $state(false);
  function LoadEpubFromURL(info: BookInfo) {
    loadEpubWithCache(info);
  }

  // --------------------------------------------------------------------------
  // 3D 페이지 오브젝트 구성 및 텍스처 바인딩
  // --------------------------------------------------------------------------
  async function CreatePageObject(options?: { videoCover?: string }) {
    AllPages.length = 0;

    let pageCenter = threeContext.scene?.getObjectByName("page_center");
    if (!pageCenter) {
      const book_model = threeContext.book_model.scene.clone();
      book_model.name = "book_model";
      threeContext.scene.add(book_model);
      pageCenter = threeContext.scene?.getObjectByName("page_center");
    }

    applyEmptyTransform(pageCenter, EmptyPageObj);
    const cover_center = threeContext.scene?.getObjectByName("cover_center");
    const ratio = 7500;
    pageCenter.scale.set(PageSize.x / ratio, 1, PageSize.y / ratio);
    let childCache: any;
    pageCenter.children.forEach((child: any) => {
      child.position.multiply(pageCenter.scale);
      childCache = child;
    });
    pageCenter.scale.set(1, 1, 1);
    PageDistance = getObjectDistanceData(pageCenter, childCache).distance * 2;

    const PageRoot = threeContext.page?.getObjectByName("PageRoot");
    const scaleX = PageSize.x / ratio;
    const scaleZ = PageSize.y / ratio;

    // 앞표지 단면
    {
      const pageRoot = PageRoot.clone(true);
      const PageObj = pageRoot.getObjectByName("Page");
      PageObj.castShadow = true;
      PageObj.receiveShadow = false;
      PageObj.traverse((obj) => {
        if (obj.isMesh) {
          obj.material = obj.material.clone();
          if (obj.geometry.morphAttributes.position) {
            const morphPositions = obj.geometry.morphAttributes.position;
            morphPositions.forEach((attr) => {
              for (let i = 0; i < attr.count; i++) {
                attr.setY(i, attr.getY(i) * scaleZ);
              }
            });
            obj.geometry.attributes.position.needsUpdate = true;
          }
          expandGeometryBoundsForMorphs(obj.geometry);
        }
      });
      PageObj.scale.set(scaleX, 1, scaleZ);
      applyEmptyTransform(pageRoot, cover_center);
      try {
        if (!options?.videoCover) throw "비디오 없음";
        await CreateVideoTexTag(PageObj, options.videoCover);
      } catch (e) {
        await LoadCurrentThumbnail(PageObj, 0, { isOriginal: true });
      }

      const offset = (PagePaths.length - 1) / 2;
      pageRoot.position.set(0, offset * PAGE_THICKNESS, 0);
      PageObj.name = `Page_0`;
      pageRoot.userData.baseY = pageRoot.position.y;
      AllPages.push({
        root: pageRoot,
        page: PageObj,
        video: Boolean(options?.videoCover),
      });
    }

    const pageSet = singlePageForm ? 1 : 2;
    // 본문 양면 (모든 페이지에 128px 초경량 썸네일 기본 매핑)
    for (let i = 1, j = PagePaths.length - 2; i < j; i += pageSet) {
      const pageRoot = PageRoot.clone(true);
      const PageObj = pageRoot.getObjectByName("Page");
      PageObj.castShadow = true;
      PageObj.receiveShadow = false;
      PageObj.traverse((obj) => {
        if (obj.isMesh) {
          obj.material = obj.material.clone();
          if (obj.geometry.morphAttributes.position) {
            const morphPositions = obj.geometry.morphAttributes.position;
            morphPositions.forEach((attr) => {
              for (let i = 0; i < attr.count; i++) {
                attr.setY(i, attr.getY(i) * scaleZ);
              }
            });
            obj.geometry.attributes.position.needsUpdate = true;
          }
          expandGeometryBoundsForMorphs(obj.geometry);
        }
      });
      PageObj.scale.set(scaleX, 1, scaleZ);
      applyEmptyTransform(pageRoot, cover_center);
      await LoadCurrentThumbnail(PageObj, i);
      if (!singlePageForm) {
        await LoadCurrentThumbnail(PageObj, i + 1, { isFront: false });
      }

      const offset = (j - 1) / 2 - i;
      pageRoot.position.set(0, offset * PAGE_THICKNESS, 0);
      PageObj.name = `Page_${Math.round(i / 2)}`;
      pageRoot.userData.baseY = pageRoot.position.y;
      AllPages.push({ root: pageRoot, page: PageObj });
    }

    // 뒷표지 단면
    {
      const pageRoot = PageRoot.clone(true);
      const PageObj = pageRoot.getObjectByName("Page");
      PageObj.castShadow = true;
      PageObj.receiveShadow = false;
      PageObj.traverse((obj) => {
        if (obj.isMesh) {
          obj.material = obj.material.clone();
          if (obj.geometry.morphAttributes.position) {
            const morphPositions = obj.geometry.morphAttributes.position;
            morphPositions.forEach((attr) => {
              for (let i = 0; i < attr.count; i++) {
                attr.setY(i, attr.getY(i) * scaleZ);
              }
            });
            obj.geometry.attributes.position.needsUpdate = true;
          }
          expandGeometryBoundsForMorphs(obj.geometry);
        }
      });
      PageObj.scale.set(scaleX, 1, scaleZ);
      applyEmptyTransform(pageRoot, cover_center);
      await LoadCurrentThumbnail(PageObj, PagePaths.length - 1, {
        isFront: false,
      });

      const offset = -(PagePaths.length - 1) / 2;
      pageRoot.position.set(0, offset * PAGE_THICKNESS, 0);
      PageObj.name = `Page_${Math.round((PagePaths.length - 1) / 2)}`;
      pageRoot.userData.baseY = pageRoot.position.y;
      AllPages.push({ root: pageRoot, page: PageObj });
    }

    playAnimation(EmptyPageObj, "BookShow", {
      onFinished: () => {
        isCoverAnimPlaying = false;
      },
    });
    await new Promise(requestAnimationFrame);
  }

  function animateEmissive(obj: any, target: number, duration = 500) {
    cancelAnimationFrame(obj._raf);
    const start = obj.material.emissiveIntensity;
    const startTime = performance.now();

    const update = (now: number) => {
      const t = Math.min((now - startTime) / duration, 1);
      const eased = easeInOutSine(t);
      obj.material.emissiveIntensity = start + (target - start) * eased;
      if (t < 1) obj._raf = requestAnimationFrame(update);
    };

    obj._raf = requestAnimationFrame(update);
  }

  /**
   * 🌟 128px 초경량 썸네일 투사 및 현재 읽는 페이지 고화질 스왑 연동
   */
  async function LoadCurrentThumbnail(
    obj: any,
    i: number,
    {
      isEmission = false,
      isOriginal = false,
      isFront = true,
      isBlank = false,
    } = {},
  ) {
    if (!obj) return;
    const targetObj = obj.getObjectByName(isFront ? "Plane" : "Plane_1");

    // 맛보기 모드에서 5페이지 이후는 완전 백색 텍스처로 강제
    if (isPreviewMode.value && i >= 5 && i !== PagePaths.length - 1) {
      isBlank = true;
    }

    targetObj.userData.pageIndex = isBlank ? -1 : i;
    targetObj.userData.isBlank = Boolean(isBlank);
    const reqId = (targetObj.userData.texReqId || 0) + 1;
    targetObj.userData.texReqId = reqId;

    const applyTextureToMesh = (tex: THREE.Texture) => {
      if (!tex) return;
      targetObj.material.map = tex;

      if (isEmission) {
        targetObj.material.emissive = new THREE.Color(0xffffff);
        targetObj.material.emissiveMap = tex;
        if (targetObj.material.emissiveIntensity < 1) {
          animateEmissive(targetObj, 1);
        }
      } else if (targetObj.material.emissiveIntensity > 0) {
        animateEmissive(targetObj, 0);
      }
      targetObj.material.needsUpdate = true;
    };

    if (isBlank) {
      const data = new Uint8Array([255, 255, 255, 255]);
      const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
      texture.needsUpdate = true;
      applyTextureToMesh(texture);
    } else if (isOriginal) {
      // 🌟 고해상도 비트맵 비동기 디코딩 중 빈 프레임이 보이지 않도록 썸네일(그리기 반영본 포함)을 즉시 선적용
      if (!highResPageDrawStates.has(i) && inMemoryThumbnails[i]) {
        applyTextureToMesh(inMemoryThumbnails[i]);
      }
      // 🌟 현재 읽고 있는 페이지: 고해상도(2000px+) 텍스처 온디맨드 로드
      const highRes = await loadHighResTexture(i);
      if (targetObj.userData.texReqId !== reqId) return;
      const texture = highRes || inMemoryThumbnails[i];
      if (texture) applyTextureToMesh(texture);
    } else {
      // 🌟 넘김 연출("촤라락") 및 1000ms 후 배경 상태: RAM에 캐시된 128px 썸네일(그리기 완료본 포함) 사용
      const texture = inMemoryThumbnails[i];
      if (texture) applyTextureToMesh(texture);
    }
  }

  function disposeObject3D(
    root: any,
    options: {
      keepRoot?: boolean;
      excludeNames?: string[];
      skipDisposeNames?: string[];
    } = {},
  ) {
    if (!root) return;
    const keepRoot = options.keepRoot ?? false;
    const excludeNames = options.excludeNames ?? [];
    const skipDisposeNames = options.skipDisposeNames ?? [];
    const isExcluded = (obj: any) => excludeNames.includes(obj.name);
    const shouldSkipDispose = (obj: any) => skipDisposeNames.includes(obj.name);

    root.traverse((obj: any) => {
      if (keepRoot && obj === root) return;
      if (isExcluded(obj)) return;
      if (obj.geometry && !shouldSkipDispose(obj)) {
        obj.geometry.dispose();
      }
      if (obj.material && !shouldSkipDispose(obj)) {
        const disposeMaterial = (material: any) => {
          for (const key in material) {
            const value = material[key];
            if (value && value.isTexture) value.dispose();
          }
          material.dispose();
        };

        if (Array.isArray(obj.material)) {
          obj.material.forEach(disposeMaterial);
        } else {
          disposeMaterial(obj.material);
        }
      }
    });

    if (!keepRoot) {
      if (root.parent) root.parent.remove(root);
    } else {
      const childrenToRemove = root.children.filter((child: any) => {
        if (excludeNames.includes(child.name)) return false;
        return true;
      });
      childrenToRemove.forEach((child: any) => {
        root.remove(child);
      });
    }
  }

  async function ClearIndexedDB() {
    // 낱개 파일 제거 대신 세션 종료 시 암호화 캐시를 필요에 따라 정리
  }

  function WriteProgressBook() {
    if (isPreviewMode.value) return;

    if (CurrentBookInfo && LookCoverStatus != "idle") {
      CurrentBookInfo["user_read"] = UserViewPage;
      CurrentBookInfo["progress"] = Math.max(
        CurrentBookInfo["progress"] || 0,
        Math.floor(((UserViewPage + 1) / PagePaths.length) * 100),
      );
    }
  }

  /** 다음 페이지 보기 */
  function NextPage(force?: boolean) {
    // 🌟 맛보기 모드: 5페이지(인덱스 4) 도달 시 다음 장 진행 차단 및 모달 표출
    if (isPreviewMode.value && !force && UserViewPage >= 4) {
      showBuyGuideModal = true;
      return;
    }

    if (CurrentViewPage < AllPages.length) {
      if (
        !force &&
        LookCoverStatus === "front" &&
        (zoomScale > 1.001 || panOffset.x !== 0 || panOffset.y !== 0)
      ) {
        resetCameraView(true);
      }
      targetBloom = 0;
      if (singlePageForm || force) {
        const PageObj = AllPages[CurrentViewPage].page;
        playPageAnimation(PageObj, "PlaneAction");
        for (let i = 0, j = AllPages.length; i < j; i++) {
          if (i < CurrentViewPage) {
            const revPage = AllPages[CurrentViewPage - i];
            AllPages[i].root.position.y = revPage.root.userData.baseY;
          } else {
            const prevPage = AllPages[i - CurrentViewPage];
            AllPages[i].root.position.y = prevPage.root.userData.baseY;
          }
        }
        const current = CurrentViewPage;
        CurrentViewPage++;
        UserViewPage++;
        if (CurrentViewPage < AllPages.length) {
          LoadCurrentThumbnail(
            AllPages[CurrentViewPage].page,
            CurrentViewPage,
            {
              isEmission: true,
              isFront: true,
              isOriginal: true,
            },
          );
          LoadCurrentThumbnail(AllPages[current].page, current, {
            isEmission: true,
            isFront: false,
            isBlank: true,
          });
        } else {
          toggleMove(threeContext.scene?.getObjectByName("page_center"), true);
          LoadCurrentThumbnail(AllPages[current].page, CurrentViewPage, {
            isEmission: true,
            isFront: false,
            isOriginal: true,
          });
        }
        setTimeout(() => {
          if (!AllPages[current].video && current != CurrentViewPage)
            LoadCurrentThumbnail(AllPages[current].page, current, {
              isEmission: true,
              isFront: true,
              isOriginal: false,
            });
          clearHighResCache(getCurrentActiveHighResIndices());
        }, 1000);
      } else {
        if (CurrentViewPage == 0) isMoved = true;
        if (CurrentViewPage == AllPages.length - 1) isMoved = false;

        if (isMoved && CurrentViewPage != 0) {
          toggleMove(threeContext.scene?.getObjectByName("page_center"));
          UserViewPage++;
        } else {
          const PageObj = AllPages[CurrentViewPage].page;
          playPageAnimation(PageObj, "PlaneAction");
          toggleMove(threeContext.scene?.getObjectByName("page_center"));
          for (let i = 0, j = AllPages.length; i < j; i++) {
            if (i < CurrentViewPage) {
              const revPage = AllPages[CurrentViewPage - i];
              AllPages[i].root.position.y = revPage.root.userData.baseY;
            } else {
              const prevPage = AllPages[i - CurrentViewPage];
              AllPages[i].root.position.y = prevPage.root.userData.baseY;
            }
          }
          const prev = CurrentViewPage - 1;
          const current = CurrentViewPage;
          CurrentViewPage++;
          UserViewPage++;

          if (CurrentViewPage == 1) {
            LoadCurrentThumbnail(AllPages[current].page, current, {
              isEmission: true,
              isFront: false,
              isBlank: true,
            });
            LoadCurrentThumbnail(
              AllPages[CurrentViewPage].page,
              current * 2 + 1,
              {
                isEmission: true,
                isFront: true,
                isOriginal: true,
              },
            );
          } else if (CurrentViewPage < AllPages.length) {
            LoadCurrentThumbnail(AllPages[current].page, current * 2, {
              isEmission: true,
              isFront: false,
              isOriginal: true,
            });
            const checkLast = AllPages.length - 1 == CurrentViewPage;
            LoadCurrentThumbnail(
              AllPages[CurrentViewPage].page,
              current * 2 + 1,
              {
                isEmission: true,
                isFront: true,
                isOriginal: checkLast ? undefined : true,
                isBlank: checkLast ? true : undefined,
              },
            );
            if (checkLast) isMoved = false;
          } else {
            LoadCurrentThumbnail(AllPages[current].page, PagePaths.length - 1, {
              isEmission: true,
              isFront: false,
              isOriginal: true,
            });
          }

          // 🌟 3D 페이지가 완전히 넘어간 뒤(1000ms) 썸네일로 교체하고 나서 지나간 고해상도 텍스처를 회수
          setTimeout(() => {
            if (current == CurrentViewPage) return;
            if (current == 0) {
              if (!AllPages[current].video)
                LoadCurrentThumbnail(AllPages[current].page, current, {
                  isEmission: true,
                  isFront: true,
                  isOriginal: false,
                });
            } else if (current < AllPages.length - 1) {
              if (prev != 0)
                LoadCurrentThumbnail(AllPages[prev].page, prev * 2, {
                  isEmission: true,
                  isFront: false,
                  isOriginal: false,
                });
              const checkLast = AllPages.length - 1 == current;
              if (!checkLast)
                LoadCurrentThumbnail(AllPages[current].page, prev * 2 + 1, {
                  isEmission: true,
                  isFront: true,
                  isOriginal: false,
                });
            } else {
              LoadCurrentThumbnail(AllPages[prev].page, PagePaths.length - 2, {
                isEmission: true,
                isFront: false,
                isOriginal: false,
              });
            }
            clearHighResCache(getCurrentActiveHighResIndices());
          }, 1000);
        }
      }
      WriteProgressBook();
    }
  }

  /** 이전 페이지 보기 */
  function PrevPage(force?: boolean) {
    if (CurrentViewPage > 0) {
      if (
        !force &&
        LookCoverStatus === "front" &&
        (zoomScale > 1.001 || panOffset.x !== 0 || panOffset.y !== 0)
      ) {
        resetCameraView(true);
      }
      targetBloom = 0;
      if (singlePageForm || force) {
        const prev = CurrentViewPage - 1;
        const current = CurrentViewPage;
        if (!force) {
          if (!AllPages[prev].video)
            LoadCurrentThumbnail(AllPages[prev].page, prev, {
              isEmission: true,
              isFront: true,
              isOriginal: true,
            });
          if (current < AllPages.length) {
            setTimeout(() => {
              LoadCurrentThumbnail(AllPages[current].page, current, {
                isEmission: true,
                isFront: true,
                isOriginal: false,
              });
              clearHighResCache(getCurrentActiveHighResIndices());
            }, 1000);
          } else {
            toggleMove(
              threeContext.scene?.getObjectByName("page_center"),
              false,
            );
            setTimeout(() => {
              if (current == CurrentViewPage) return;
              LoadCurrentThumbnail(AllPages[prev].page, current, {
                isEmission: true,
                isFront: false,
                isOriginal: false,
              });
              clearHighResCache(getCurrentActiveHighResIndices());
            }, 1000);
          }
        }
        CurrentViewPage--;
        UserViewPage--;
        const PageObj = AllPages[CurrentViewPage].page;
        playPageAnimation(PageObj, "PlaneAction", true);
        for (let i = 0, j = AllPages.length; i < j; i++) {
          if (i < CurrentViewPage) {
            const revPage = AllPages[CurrentViewPage - i];
            AllPages[i].root.position.y = revPage.root.userData.baseY;
          } else {
            const prevPage = AllPages[i - CurrentViewPage];
            AllPages[i].root.position.y = prevPage.root.userData.baseY;
          }
        }
      } else {
        if (CurrentViewPage == 1 || UserViewPage == PagePaths.length - 2)
          isMoved = true;

        if (!isMoved && CurrentViewPage != AllPages.length - 1) {
          toggleMove(threeContext.scene?.getObjectByName("page_center"));
          UserViewPage--;
        } else {
          const prev = CurrentViewPage;
          CurrentViewPage--;
          UserViewPage--;
          const current = CurrentViewPage;
          const next = CurrentViewPage - 1;

          const PageObj = AllPages[CurrentViewPage].page;
          if (prev == AllPages.length) isMoved = false;
          playPageAnimation(PageObj, "PlaneAction", true);
          toggleMove(threeContext.scene?.getObjectByName("page_center"));
          for (let i = 0, j = AllPages.length; i < j; i++) {
            if (i < CurrentViewPage) {
              const revPage = AllPages[CurrentViewPage - i];
              AllPages[i].root.position.y = revPage.root.userData.baseY;
            } else {
              const prevPage = AllPages[i - CurrentViewPage];
              AllPages[i].root.position.y = prevPage.root.userData.baseY;
            }
          }

          if (CurrentViewPage == 0) {
            if (!AllPages[CurrentViewPage].video)
              LoadCurrentThumbnail(
                AllPages[CurrentViewPage].page,
                CurrentViewPage,
                {
                  isEmission: true,
                  isFront: true,
                  isOriginal: true,
                },
              );
          } else if (CurrentViewPage < AllPages.length) {
            if (next > 0)
              LoadCurrentThumbnail(AllPages[next].page, next * 2, {
                isEmission: true,
                isFront: false,
                isOriginal: true,
              });
            if (CurrentViewPage != AllPages.length - 1)
              LoadCurrentThumbnail(
                AllPages[CurrentViewPage].page,
                next * 2 + 1,
                {
                  isEmission: true,
                  isFront: true,
                  isOriginal: true,
                },
              );
          } else {
            LoadCurrentThumbnail(AllPages[next].page, PagePaths.length - 1, {
              isEmission: true,
              isFront: false,
              isOriginal: true,
            });
          }

          // 🌟 3D 페이지가 완전히 넘어간 뒤(1000ms) 썸네일로 교체하고 나서 지나간 고해상도 텍스처를 회수
          setTimeout(() => {
            if (prev == CurrentViewPage) return;
            if (current == 0) {
              LoadCurrentThumbnail(AllPages[prev].page, prev, {
                isEmission: true,
                isFront: true,
                isOriginal: false,
              });
            } else if (current < AllPages.length - 1) {
              if (next > 0)
                LoadCurrentThumbnail(AllPages[current].page, current * 2, {
                  isEmission: true,
                  isFront: false,
                  isOriginal: false,
                });
              if (prev != AllPages.length - 1)
                LoadCurrentThumbnail(AllPages[prev].page, current * 2 + 1, {
                  isEmission: true,
                  isFront: true,
                  isOriginal: false,
                });
            } else {
              LoadCurrentThumbnail(
                AllPages[current].page,
                PagePaths.length - 1,
                {
                  isEmission: true,
                  isFront: false,
                  isOriginal: false,
                },
              );
            }
            clearHighResCache(getCurrentActiveHighResIndices());
          }, 1000);
        }
      }
      WriteProgressBook();
    }
  }

  let isMoved = false;
  let moveAnimation = undefined as {
    object: THREE.Object3D;
    from: THREE.Vector3;
    to: THREE.Vector3;
    duration: number;
    elapsed: number;
  };
  let PageDistance = 0;
  function toggleMove(object: THREE.Object3D, force?: boolean) {
    isMoved = force ?? !isMoved;
    const duration: number = 1;
    const from = object.position.clone();
    const to = isMoved
      ? new THREE.Vector3(PageDistance, from.y, from.z)
      : new THREE.Vector3(0, from.y, from.z);

    moveAnimation = {
      object,
      from,
      to,
      duration,
      elapsed: 0,
    };
  }

  function easeInOutCubic(t: number): number {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function updateMoveAnimation(delta: number) {
    if (!moveAnimation) return;
    const anim = moveAnimation;
    anim.elapsed += delta;
    let t = anim.elapsed / anim.duration;
    if (t > 1) t = 1;
    const eased = easeInOutCubic(t);
    anim.object.position.lerpVectors(anim.from, anim.to, eased);
    if (t >= 1) {
      moveAnimation = undefined;
    }
  }

  let tempVecA = new THREE.Vector3();
  let tempVecB = new THREE.Vector3();
  let tempDir = new THREE.Vector3();

  function getObjectDistanceData(a: THREE.Object3D, b: THREE.Object3D) {
    a.getWorldPosition(tempVecA);
    b.getWorldPosition(tempVecB);
    const distance = tempVecA.distanceTo(tempVecB);
    const direction = tempDir.subVectors(tempVecB, tempVecA).normalize();
    return { distance, direction };
  }

  let isPageNumberClicked = $state(false);
  let isRunPageAnimating = false;

  async function UserWantInputPageNumber() {
    if (isRunPageAnimating) return;
    await new Promise(requestAnimationFrame);
    isPageNumberClicked = !isPageNumberClicked;
    if (isPageNumberClicked) {
      requestAnimationFrame(() => {
        document.getElementById("UserInputPage").focus();
      });
    } else {
      if (isDrawingMode) {
        exitDrawingModeAndSave();
      }
      isRunPageAnimating = true;
      const CurrentPage = UserViewPage || CurrentViewPage;
      const inputValue = document.getElementById("UserInputPage")["value"];
      let userInputPage = inputValue ? Number(inputValue) - 1 : CurrentPage;

      // 🌟 맛보기 모드: 5페이지(인덱스 4)를 초과하는 번호 입력 시 차단 및 구매 유도 모달 표출
      if (isPreviewMode.value && userInputPage >= 4) {
        showBuyGuideModal = true;
        userInputPage = Math.min(4, userInputPage);
      }

      const filtered = Math.min(
        PagePaths.length - 1,
        Math.max(0, userInputPage),
      );
      const diff = filtered - CurrentPage;
      const abs_diff = Math.abs(diff);
      const isPositive = diff > 0;

      // 🌟 촤라락 넘김 연출: 128px 초경량 썸네일로 가볍고 빠른 잔상 플립 보장
      const PageAnim = async () => {
        if (abs_diff) {
          if (LookCoverStatus == "idle") idle_zoom_act();
          else if (LookCoverStatus == "back") back_cover_act();
          else if (
            zoomScale > 1.001 ||
            panOffset.x !== 0 ||
            panOffset.y !== 0
          ) {
            resetCameraView(true);
          }
        }
        for (let i = 0; i < abs_diff; i++) {
          if (isPositive) {
            NextPage();
          } else {
            PrevPage();
          }
          await new Promise((done) => setTimeout(done, 70));
        }
        isRunPageAnimating = false;
      };
      PageAnim();
      document.getElementById("UserInputPage")["value"] = null;
    }
  }

  onDestroy(() => {
    if (turnCooldownTimer) clearTimeout(turnCooldownTimer);
    cancelAnimationFrame(cameraResetRAF);
    // RAM 상의 텍스처 및 비트맵 완전 회수
    inMemoryThumbnails.forEach((t) => t?.dispose());
    inMemoryThumbnails = [];
    thumbBaseBitmaps.forEach((b) => b?.close?.());
    thumbBaseBitmaps = [];
    for (const state of highResPageDrawStates.values()) {
      state.baseTexture?.dispose();
      state.bakedTexture?.dispose();
      state.baseBitmap?.close?.();
    }
    highResPageDrawStates.clear();
    highResTextures.forEach((t) => t.dispose());
    highResTextures.clear();
    inMemoryZip = null;

    const keys = Object.keys(threeContext || {});
    for (let key of keys) {
      switch (key) {
        case "container":
          threeContext[key].remove();
          break;
        case "renderer":
          threeContext[key].dispose();
          threeContext[key].forceContextLoss();
          threeContext[key].domElement.remove();
          break;
        case "env":
        case "book_model":
          disposeObject3D(threeContext[key].scene);
          break;
        default:
          disposeObject3D(threeContext[key]);
          break;
      }
      threeContext[key] = null;
    }
    threeContext = null;
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  id="viewer"
  oncontextmenu={(e) => {
    if (isReadingMode.value && isEPubLoaded) e.preventDefault();
  }}
  style="
        width: 100%;
        height: 100%;
        background-color: black;
        position: relative;
        overflow: hidden;
        pointer-events: {isReadingMode.value ? 'auto' : 'none'};
    "
>
  <!-- 🌟 최상단 2D 그리기 레이어 (그리기 모드에서만 활성화, 페이지 전환 직전에 3D 텍스처로 베이킹) -->
  {#if isReadingMode.value && isEPubLoaded && isDrawingMode && LookCoverStatus != "idle"}
    <canvas
      bind:this={drawingOverlayCanvas}
      class="drawing-overlay-canvas"
      style="
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
      "
    ></canvas>
  {/if}

  {#if isReadingMode.value && isEPubLoaded}
    <button
      onclick={UserWantInputPageNumber}
      class="element-button"
      style="
                position: absolute;
                right: 0;
                top: 0;
                margin: 16px;
                font-size: 32px;
                cursor: pointer;
                color: white;
                display: flex;
                align-items: center;
                gap: 8px;
            "
    >
      {#if isPreviewMode.value}
        <span
          style="
            font-size: 13px;
            font-weight: 700;
            background: #ff9f0a;
            color: black;
            padding: 4px 8px;
            border-radius: 6px;
          "
        >
          맛보기
        </span>
      {/if}

      {#if !isPageNumberClicked}
        <span>
          {(UserViewPage || 0) + 1}
        </span>
      {:else}
        <span>
          <input
            id="UserInputPage"
            type="number"
            placeholder={`${(UserViewPage || 0) + 1}`}
            style="
              width: 100px;
              height: 40px;
              text-align: right;
              font-size: 32px;
              margin: 0;
              padding: 0;
              border: none;
              outline: none;
              box-sizing: border-box;
              background-color: transparent;
              color: white;
            "
            onblur={UserWantInputPageNumber}
            onkeydown={(e) => {
              if (e.key === "Enter") {
                UserWantInputPageNumber();
              }
            }}
          />
        </span>
      {/if}

      <span
        style="
          pointer-events: none;
          user-select: none;
        "
      >
        | {PagePaths?.length || 0}
      </span>
    </button>
  {/if}

  <!-- 🌟 우측 세로형 그리기 UI 패널 (works/voidDraw_1793792129657.webp 레이아웃 참조) -->
  {#if isReadingMode.value && isEPubLoaded && isDrawingMode && LookCoverStatus != "idle"}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="draw-ui-wrapper"
      transition:fly={{ x: 40, duration: 220 }}
      onpointerdown={(e) => e.stopPropagation()}
      onpointermove={(e) => e.stopPropagation()}
      onpointerup={(e) => e.stopPropagation()}
      onwheel={(e) => e.stopPropagation()}
    >
      {#if isColorPickerOpen}
        <div
          class="draw-color-popover"
          transition:scale={{ start: 0.92, duration: 150 }}
        >
          <div class="draw-popover-title">색상 선택</div>
          <div class="draw-swatch-grid">
            {#each DRAW_COLOR_PRESETS as preset}
              <button
                type="button"
                class="draw-swatch-btn"
                class:active={drawColor.toLowerCase() === preset.toLowerCase()}
                style="background-color: {preset};"
                onclick={() => {
                  drawColor = preset;
                  drawToolMode = "brush";
                }}
                aria-label="색상 {preset}"
              ></button>
            {/each}
          </div>
          <label class="draw-custom-color-row">
            <span>직접 선택</span>
            <input
              type="color"
              bind:value={drawColor}
              oninput={() => (drawToolMode = "brush")}
            />
          </label>
          <label class="draw-size-row">
            <span>굵기 ({drawBrushSize}px)</span>
            <input
              type="range"
              min="4"
              max="48"
              step="2"
              bind:value={drawBrushSize}
            />
          </label>
        </div>
      {/if}

      <div class="draw-ui-panel">
        <!-- 1. 붓 (Brush) -->
        <button
          type="button"
          class="draw-tool-btn"
          class:active={drawToolMode === "brush"}
          onclick={() => (drawToolMode = "brush")}
          title="붓 (Brush)"
        >
          <span class="draw-tool-icon">🖌️</span>
          <span class="draw-tool-label">붓</span>
        </button>

        <!-- 2. 지우개 (Erase - destination-out 블렌드 모드) -->
        <button
          type="button"
          class="draw-tool-btn"
          class:active={drawToolMode === "erase"}
          onclick={() => (drawToolMode = "erase")}
          title="지우개 (Erase)"
        >
          <span class="draw-tool-icon">🧽</span>
          <span class="draw-tool-label">지우개</span>
        </button>

        <!-- 3. Undo -->
        <button
          type="button"
          class="draw-tool-btn"
          disabled={undoCount === 0}
          onclick={undoDrawing}
          title="실행 취소 (Undo)"
        >
          <span class="draw-tool-icon">↩️</span>
          <span class="draw-tool-label">Undo</span>
        </button>

        <!-- 4. Redo -->
        <button
          type="button"
          class="draw-tool-btn"
          disabled={redoCount === 0}
          onclick={redoDrawing}
          title="다시 실행 (Redo)"
        >
          <span class="draw-tool-icon">↪️</span>
          <span class="draw-tool-label">Redo</span>
        </button>

        <!-- 5. 색상 선택 -->
        <button
          type="button"
          class="draw-tool-btn"
          class:active={isColorPickerOpen}
          onclick={() => (isColorPickerOpen = !isColorPickerOpen)}
          title="색상 및 굵기 선택"
        >
          <span
            class="draw-color-indicator"
            style="background-color: {drawColor};"
          ></span>
          <span class="draw-tool-label">색상</span>
        </button>
      </div>
    </div>
  {/if}

  {#if isReadingMode.value && isEPubLoaded}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="center_contents button_panel"
      style="pointer-events: auto;"
      transition:fly={{ y: 50 }}
      onpointerdown={(e) => e.stopPropagation()}
      onpointermove={(e) => e.stopPropagation()}
      onpointerup={(e) => e.stopPropagation()}
      onwheel={(e) => e.stopPropagation()}
    >
      {#if isEPubLoaded && UserViewPage === 0}
        <button
          transition:button_anim
          class="button_style"
          onclick={showFrontCover}
        >
          {isPreviewMode.value
            ? LookCoverStatus === "idle"
              ? "책 열기"
              : LookCoverStatus === "back"
                ? "앞표지 보기"
                : "뒷표지 보기"
            : "표지"}
        </button>
      {/if}

      {#if isEPubLoaded && UserViewPage}
        <button
          transition:button_anim
          class="button_style"
          onclick={PrevPageBtn}>이전</button
        >
      {/if}

      {#if isEPubLoaded && LookCoverStatus != "idle"}
        <button
          transition:button_anim
          class="button_style"
          onclick={NextPageBtn}>다음</button
        >
        <button
          transition:button_anim
          class="button_style"
          class:draw_active_btn={isDrawingMode}
          onclick={toggleDrawingMode}
        >
          {isDrawingMode ? "완료" : "그리기"}
        </button>
      {/if}
    </div>
  {/if}

  <!-- 🌟 z-index 없는 자연스러운 DOM 순서 모달 팝업 -->
  {#if showBuyGuideModal}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="guide-modal-backdrop"
      in:fade={{ duration: 150 }}
      onclick={() => (showBuyGuideModal = false)}
    >
      <div
        class="guide-modal-card"
        in:scale={{ start: 0.95, duration: 180 }}
        onclick={(e) => e.stopPropagation()}
      >
        <div class="guide-icon">📖</div>
        <h3>5페이지 미리보기가 종료되었습니다</h3>
        <p>
          준비된 맛보기 페이지를 모두 감상하셨습니다.<br />
          전체 내용을 이어서 읽으시려면 도서를 구매해 주세요.
        </p>

        <div class="guide-btn-row">
          <button
            class="guide-btn-close"
            onclick={() => (showBuyGuideModal = false)}
          >
            닫기
          </button>
          <button
            class="guide-btn-buy"
            onclick={(e) => {
              e.stopPropagation();
              (e.currentTarget as HTMLElement)?.blur?.();
              const targetBook = CurrentBookInfo;
              showBuyGuideModal = false;
              if (targetBook) {
                TransferAct["BuyBook"]?.(targetBook);
              }
            }}
          >
            {CurrentBookInfo?.price
              ? `${CurrentBookInfo.price.toLocaleString()}원에 구매하기`
              : "전체 도서 구매하기"}
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  input[type="number"] {
    -moz-appearance: textfield;
    appearance: textfield;
  }

  input[type="number"]::-webkit-outer-spin-button,
  input[type="number"]::-webkit-inner-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }

  .center_contents {
    display: flex;
    justify-content: center;
    align-items: center;
    position: absolute;
    bottom: 28px;
    left: 50%;
    transform: translateX(-50%);
  }

  .button_panel {
    flex-direction: row;
    gap: 0px;
    background: rgba(24, 24, 28, 0.78);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    border-radius: 18px;
    padding: 10px 10px 10px 0px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }

  .button_style {
    display: flex;
    justify-content: center;
    align-items: center;
    width: 74px;
    height: 44px;
    user-select: none;
    white-space: nowrap;
    border-radius: 12px;
    border: 1.5px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
    margin-left: 10px;
    cursor: pointer;
    padding: 0px;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.2px;
    transition:
      background 0.16s ease,
      border-color 0.16s ease,
      transform 0.1s ease,
      box-shadow 0.16s ease;
  }

  .button_style:hover {
    background: rgba(255, 255, 255, 0.18);
    border-color: rgba(255, 255, 255, 0.32);
  }

  .button_style:active {
    transform: scale(0.95);
  }

  /* 🌟 z-index 없는 모달 레이어 */
  .guide-modal-backdrop {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.7);
    display: flex;
    justify-content: center;
    align-items: center;
    backdrop-filter: blur(6px);
  }

  .guide-modal-card {
    width: 90%;
    max-width: 400px;
    background: rgba(26, 26, 26, 0.95);
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 20px;
    padding: 30px 24px;
    text-align: center;
    color: #ffffff;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.6);
  }

  .guide-icon {
    font-size: 36px;
    margin-bottom: 12px;
  }

  .guide-modal-card h3 {
    margin: 0 0 10px 0;
    font-size: 17px;
    font-weight: 700;
  }

  .guide-modal-card p {
    margin: 0 0 24px 0;
    font-size: 14px;
    line-height: 1.6;
    color: rgba(255, 255, 255, 0.65);
  }

  .guide-btn-row {
    display: flex;
    gap: 10px;
  }

  .guide-btn-close {
    flex: 1;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.2);
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
    font-weight: 600;
    font-size: 14px;
    cursor: pointer;
  }

  .guide-btn-buy {
    flex: 1.5;
    padding: 12px;
    border-radius: 10px;
    border: none;
    background: #0a84ff;
    color: #ffffff;
    font-weight: 600;
    font-size: 14px;
    cursor: pointer;
  }

  .draw_active_btn {
    background: rgba(10, 132, 255, 0.35) !important;
    color: #ffffff !important;
    border-color: #0a84ff !important;
    box-shadow: 0 0 12px rgba(10, 132, 255, 0.45);
    font-weight: 700;
  }

  /* 🌟 우측 세로형 그리기 UI 패널 스타일 (works/voidDraw_1793792129657.webp) */
  .draw-ui-wrapper {
    position: absolute;
    right: 16px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    gap: 12px;
    pointer-events: auto;
    user-select: none;
  }

  .draw-ui-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    background: rgba(24, 24, 28, 0.78);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    border-radius: 18px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }

  .draw-tool-btn {
    width: 54px;
    height: 54px;
    border-radius: 12px;
    border: 1.5px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.08);
    color: #ffffff;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    cursor: pointer;
    padding: 4px;
    transition:
      background 0.15s ease,
      border-color 0.15s ease,
      transform 0.1s ease;
  }

  .draw-tool-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.16);
  }

  .draw-tool-btn:active:not(:disabled) {
    transform: scale(0.95);
  }

  .draw-tool-btn.active {
    background: rgba(10, 132, 255, 0.35);
    border-color: #0a84ff;
    box-shadow: 0 0 12px rgba(10, 132, 255, 0.45);
  }

  .draw-tool-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .draw-tool-icon {
    font-size: 18px;
    line-height: 1;
  }

  .draw-tool-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: -0.2px;
  }

  .draw-color-indicator {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 2px solid #ffffff;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
  }

  .draw-color-popover {
    background: rgba(24, 24, 28, 0.92);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-radius: 16px;
    padding: 14px;
    width: 176px;
    color: #ffffff;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  }

  .draw-popover-title {
    font-size: 12px;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.85);
  }

  .draw-swatch-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 8px;
  }

  .draw-swatch-btn {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 2px solid rgba(255, 255, 255, 0.25);
    cursor: pointer;
    padding: 0;
    transition: transform 0.12s ease;
  }

  .draw-swatch-btn.active {
    border-color: #ffffff;
    transform: scale(1.1);
    box-shadow: 0 0 8px rgba(255, 255, 255, 0.6);
  }

  .draw-custom-color-row,
  .draw-size-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    color: rgba(255, 255, 255, 0.8);
  }

  .draw-custom-color-row {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }

  .draw-custom-color-row input[type="color"] {
    width: 36px;
    height: 26px;
    border: none;
    border-radius: 6px;
    background: transparent;
    cursor: pointer;
    padding: 0;
  }

  .draw-size-row input[type="range"] {
    width: 100%;
    accent-color: #0a84ff;
    cursor: pointer;
  }
</style>
