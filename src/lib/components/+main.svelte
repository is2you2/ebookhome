<!-- src/lib/components/+main.svelte -->
<script lang="ts">
    import {
        currentBook,
        isReadingMode,
        isPreviewMode,
        TransferAct,
        status,
        type BookInfo,
    } from "$lib/services/global.svelte";
    import { fade } from "svelte/transition";
    import * as PortOne from "@portone/browser-sdk/v2";
    import BookDetail from "./+BookDetail.svelte";
    import Login from "./+login.svelte";
    import {
        getAssetUrl,
        currentUser,
        authToken,
        clearToken,
        fetchMyBooks
    } from "$lib/services/server.svelte";
    import { indexed } from "$lib/services/indexed.svelte";

    type TabType = "store" | "myBooks" | "profile";
    let activeTab = $state<TabType>("store");

    type ModalType = "business" | "terms" | "privacy" | "license" | null;
    let openModal = $state<ModalType>(null);
    let documentText = $state("");
    let documentLoading = $state(false);
    let documentError = $state("");
    let documentRequestId = 0;

    const documentPaths: Record<Exclude<ModalType, null>, string> = {
        business: "/documents/business-info.txt",
        terms: "/documents/terms.txt",
        privacy: "/documents/privacy-policy.txt",
        license: "/documents/open-source-licenses.txt",
    };

    async function openDocument(type: Exclude<ModalType, null>) {
        const requestId = ++documentRequestId;
        openModal = type;
        documentText = "";
        documentError = "";
        documentLoading = true;
        try {
            const response = await fetch(documentPaths[type]);
            if (!response.ok) throw new Error("문서를 불러오지 못했습니다.");
            const text = await response.text();
            if (requestId === documentRequestId) documentText = text;
        } catch {
            if (requestId === documentRequestId) {
                documentError = "문서를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
            }
        } finally {
            if (requestId === documentRequestId) documentLoading = false;
        }
    }

    let selectedBook = $state<BookInfo | null>(null);
    let isProcessingPayment = $state<boolean>(false);
    let searchQuery = $state<string>("");

    // 소장 도서 목록
    let BookList = $state<BookInfo[]>([]);
    let StoreList = $state<BookInfo[]>([]);
    let seller = $state("");
    let pendingOrder = $state<{ paymentId: string; bookId: string } | null>(null);
    $effect(() => {
        const user = currentUser.value;
        pendingOrder = null;
        if (!user) return;
        try {
            const saved = localStorage.getItem("pending-order-" + user.id);
            if (saved) pendingOrder = JSON.parse(saved);
        } catch { /* 저장소를 사용할 수 없는 환경 */ }
    });
    const portOneStoreId = import.meta.env.VITE_PORTONE_STORE_ID || "";
    const portOneChannelKey = import.meta.env.VITE_PORTONE_CHANNEL_KEY || "";

    // 🌟 서버 DB에 등록된 도서 목록을 불러오는 함수
    async function loadStoreBooks() {
        try {
            const res = await fetch("/api/books");
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data)) {
                    StoreList = data;
                }
            }
        } catch (err) {
            console.warn("스토어 도서 목록 조회 실패:", err);
        }
    }

    // 🌟 로그인 유저의 내 서재 도서 목록 불러오기
    async function loadMyBooks() {
        if (!authToken.value) {
            BookList = [];
            return;
        }
        try {
            const data = await fetchMyBooks("");
            if (Array.isArray(data)) {
                BookList = data;
            }
        } catch (err) {
            console.warn("내 서재 도서 조회 실패:", err);
        }
    }

    $effect(() => {
        loadStoreBooks();
        fetch(documentPaths.business).then(r => r.ok ? r.text() : "")
            .then(t => seller = t.split("\n").filter(line => /^(상호|대표자|사업자등록번호|사업장 소재지|통신판매업|고객 문의)/.test(line)).join(" · "))
            .catch(() => {});
    });

    $effect(() => {
        // 로그인 토큰 상태 변화 시 내 서재 자동 갱신
        if (authToken.value) {
            loadMyBooks();
        } else {
            BookList = [];
        }
    });

    let filteredStoreList = $derived(
        StoreList.filter(
            (b) =>
                b.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
                b.author.toLowerCase().includes(searchQuery.toLowerCase()),
        ),
    );

    let filteredBookList = $derived(
        BookList.filter(
            (b) =>
                b.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
                b.author.toLowerCase().includes(searchQuery.toLowerCase()),
        ),
    );

    // 🌟 [← 내 서재로 돌아가기] 버튼 클릭 함수
    function backToLibrary() {
        isReadingMode.value = false;
        TransferAct["OpenBookList"]?.();
    }

    // 🌟 뷰어 내부의 구매 유도 팝업에서 [도서 구매하기] 클릭 시 별도 행동 라인 연계
    $effect(() => {
        TransferAct["BuyBook"] = (book: BookInfo) => {
            handleBuyFromViewer(book);
        };
    });

    const readBook = (book: BookInfo) => {
        selectedBook = null;
        isPreviewMode.value = false;
        currentBook.value = { ...book, is_read: 1 };
        isReadingMode.value = true;

        // 로컬 내 서재 리스트의 열람 상태 즉시 갱신
        BookList = BookList.map((b) =>
            b.id === book.id ? { ...b, is_read: 1 } : b,
        );

        // 서버 user_book_reads 테이블에 열람 이력 기록
        if (authToken.value) {
            fetch(`/api/books/${book.id}/read`, {
                method: "POST",
            }).catch((err) => console.warn("열람 이력 전송 실패:", err));
        }
    };

    /** 내 서재 도서 환불 요청 (서버 user_book_reads 테이블 검사 -> 미열람 시 즉시 환불) */
    async function handleRefundBook(book: BookInfo) {
        if (!authToken.value) return;

        if (!book.is_read) {
            if (
                !confirm(
                    `'${book.title}' 도서를 환불하시겠습니까?\n(열람 이력이 없는 도서는 즉시 환불 처리됩니다.)`,
                )
            ) {
                return;
            }
        }

        try {
            const res = await fetch(
                "/api/payments/refund",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ bookId: book.id }),
                },
            );
            const data = await res.json();

            if (!res.ok) {
                alert(data.error || "환불 처리에 실패했습니다.");
                await loadMyBooks();
                return;
            }

            try {
                await indexed.removeEncryptedBook(`${book.id}_preview`);
                await indexed.removeEncryptedBook(book.id);
                await TransferAct["InvalidateBookCache"]?.(book.id);
            } catch (cacheErr) {
                console.warn("환불 도서 캐시 정리 중 경고:", cacheErr);
            }

            alert(
                data.message ||
                    `'${book.title}' 도서가 즉시 환불 처리되었습니다.`,
            );
            await loadMyBooks();
        } catch (err: any) {
            console.error("도서 환불 요청 오류:", err);
            alert(`환불 요청 중 오류가 발생했습니다: ${err.message}`);
        }
    }

    const previewBook = (book: BookInfo) => {
        if (!book.has_preview) {
            alert("현재 이 도서의 공개 미리보기가 준비되지 않았습니다.");
            return;
        }
        selectedBook = null;
        isPreviewMode.value = true;
        currentBook.value = { ...book };
        isReadingMode.value = true;
    };

    function handleOpenDetail(book: BookInfo) {
        selectedBook = book;
    }

    let returnHandled = false;
    $effect(() => {
        const order = pendingOrder;
        const params = new URLSearchParams(location.search);
        if (!order || returnHandled || params.get("paymentId") !== order.paymentId) return;
        const book = StoreList.find(item => item.id === order.bookId);
        if (!book || isProcessingPayment) return;
        returnHandled = true;
        if (params.has("code")) {
            alert("결제가 완료되지 않았습니다. 결제 내역을 확인해 주세요.");
            return;
        }
        isProcessingPayment = true;
        void processBookPayment(book, order.paymentId).finally(() => isProcessingPayment = false);
    });

    /** 실제 결제 및 서재 지급 공통 로직 */
    async function processBookPayment(book: BookInfo, retryId?: string) {
        try {
            const bookPrice = Number(book.price) || 0;
            const user = currentUser.value;
            if (!user) return;
            if (!retryId && pendingOrder) {
                activeTab = "store";
                alert("전체 도서에서 이전 결제 결과를 먼저 확인해 주세요.");
                return;
            }
            if (!retryId && BookList.some(item => item.id === book.id)) {
                activeTab = "myBooks";
                return;
            }
            const storageKey = "pending-order-" + user.id;
            const paymentId = retryId || (bookPrice > 0 ? "" : "free_") + crypto.randomUUID();
            if (!retryId && bookPrice > 0) {
                if (!confirm(`「${book.title}」 ${bookPrice.toLocaleString()}원\n결제 후 내 서재에서 바로 열람할 수 있습니다. 열람을 시작하면 청약철회가 제한될 수 있습니다. 미열람 환불은 내 서재에서 신청할 수 있습니다.\n즉시 제공에 동의하고 결제하시겠습니까?`)) return;
                if (!portOneStoreId || !portOneChannelKey) {
                    throw new Error("결제 상점 설정이 완료되지 않았습니다.");
                }
                const order = { paymentId, bookId: book.id };
                localStorage.setItem(storageKey, JSON.stringify(order));
                pendingOrder = order;
                const response = await PortOne.requestPayment({
                    storeId: portOneStoreId,
                    channelKey: portOneChannelKey,
                    paymentId: paymentId,
                    redirectUrl: window.location.origin + "/",
                    orderName: book.title,
                    totalAmount: bookPrice,
                    currency: "CURRENCY_KRW",
                    payMethod: "CARD",
                    customer: {
                        email: user.email,
                        fullName: currentUser.value?.email ? currentUser.value.email.split("@")[0] : "구매자",
                    },
                    customData: { userId: currentUser.value?.id, bookId: book.id },
                });

                if (response?.code != null) {
                    localStorage.removeItem(storageKey);
                    pendingOrder = null;
                    alert(`결제가 취소되었습니다: ${response.message}`);
                    return;
                }
            }

            // 서버 결제 사후 검증 및 서재 지급 엔드포인트 호출
            const verifyRes = await fetch("/api/payments/complete", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    paymentId,
                    bookId: book.id
                })
            });

            const verifyData = await verifyRes.json();
            if (!verifyRes.ok) {
                throw new Error(verifyData.error || "서버 결제 검증에 실패했습니다.");
            }

            if (retryId || bookPrice > 0) {
                localStorage.removeItem(storageKey);
                pendingOrder = null;
                history.replaceState(history.state, "", location.pathname);
            }
            // 🌟 구매 정보 변경 시 해당 도서의 미리보기/암호화 캐시를 즉시 초기화하여 정식 열람 시 전체 페이지 로드 보장
            try {
                await indexed.removeEncryptedBook(`${book.id}_preview`);
                await indexed.removeEncryptedBook(book.id);
                await TransferAct["InvalidateBookCache"]?.(book.id);
            } catch (cacheErr) {
                console.warn("도서 캐시 초기화 중 경고:", cacheErr);
            }

            selectedBook = null;

            // 내 서재 목록 갱신 및 탭 전환을 먼저 완료한 뒤 알림 표시 (모달 전환 중 alert 블로킹으로 인한 레이어 먹통 방지)
            await loadMyBooks();
            activeTab = "myBooks";
            await new Promise((r) => setTimeout(r, 50));

            alert(
                bookPrice > 0
                    ? `'${book.title}' 도서 결제가 완료되었습니다!`
                    : `'${book.title}' 무료 도서가 내 서재에 추가되었습니다!`
            );
        } catch (err: any) {
            console.error("결제 처리 에러:", err);
            alert(`결제 처리 중 오류가 발생했습니다: ${err.message}`);
        }
    }

    /**
     * 🌟 뷰어에서 [구매하기] 클릭 시 실행되는 별도 행동 라인:
     * 알림(alert)을 먼저 띄우고 난 후 -> [내 서재로 돌아가기] 버튼 클릭 함수(backToLibrary) 실행 -> 탭 전환
     */
    async function handleBuyFromViewer(book: BookInfo) {
        if (isProcessingPayment) return;
        isProcessingPayment = true;

        if (typeof document !== "undefined") {
            (document.activeElement as HTMLElement | null)?.blur?.();
        }

        try {
            if (!authToken.value || !currentUser.value) {
                alert("도서를 구매하시려면 로그인이 필요합니다. 내 서재 로그인 화면으로 이동합니다.");
                selectedBook = null;
                backToLibrary();
                activeTab = "myBooks";
                return;
            }

            selectedBook = null;
            backToLibrary();
            await processBookPayment(book);
        } finally {
            setTimeout(() => {
                isProcessingPayment = false;
            }, 400);
        }
    }

    /** 스토어 및 도서 상세 모달에서 [바로 구매하기] 클릭 시 실행 */
    async function handleBuy(book: BookInfo) {
        if (isProcessingPayment) return;
        isProcessingPayment = true;

        if (typeof document !== "undefined") {
            (document.activeElement as HTMLElement | null)?.blur?.();
        }

        try {
            if (!authToken.value || !currentUser.value) {
                alert("도서를 구매하시려면 로그인이 필요합니다. 내 서재 로그인 화면으로 이동합니다.");
                selectedBook = null;
                activeTab = "myBooks";
                return;
            }

            selectedBook = null;
            await processBookPayment(book);
        } finally {
            setTimeout(() => {
                isProcessingPayment = false;
            }, 400);
        }
    }
</script>

<!-- 🌟 기존 단일 돌아가기 버튼만 유지 -->
<div id="canvas-container">
    {#if isReadingMode.value}
        <button
            class="back-to-ui-btn"
            onclick={backToLibrary}
        >
            ← 내 서재로 돌아가기
        </button>
    {/if}
</div>

{#if !isReadingMode.value}
    <div class="ui-overlay" in:fade={{ duration: 150 }}>
        <main class="dashboard-box">
            <header class="tab-header">
                <button
                    class="tab-btn {activeTab === 'store' ? 'active' : ''}"
                    onclick={() => {
                        activeTab = "store";
                        searchQuery = "";
                    }}>전체 도서</button
                >
                <button
                    class="tab-btn {activeTab === 'myBooks' ? 'active' : ''}"
                    onclick={() => {
                        activeTab = "myBooks";
                        searchQuery = "";
                    }}>내 서재</button
                >
                <button
                    class="tab-btn {activeTab === 'profile' ? 'active' : ''}"
                    onclick={() => {
                        activeTab = "profile";
                        searchQuery = "";
                    }}>내 정보</button
                >
            </header>

            <section class="tab-content">
                <!-- 전체 도서 -->
                {#if activeTab === "store"}
                    <div class="content-header">
                        <h2>새로운 도서 탐색</h2>
                        <div class="search-bar">
                            <input
                                type="text"
                                placeholder="도서명 또는 저자 검색..."
                                bind:value={searchQuery}
                            />
                        </div>
                    </div>

                    {#if pendingOrder}
                        {@const order = pendingOrder}
                        <p>결제 확인 대기 중 · {order.paymentId}</p>
                        <button class="text-btn" disabled={isProcessingPayment} onclick={async () => {
                            const book = StoreList.find(b => b.id === order.bookId);
                            if (!book) return alert("도서 확인이 필요합니다. 주문번호로 고객센터에 문의해 주세요.");
                            isProcessingPayment = true;
                            try { await processBookPayment(book, order.paymentId); }
                            finally { isProcessingPayment = false; }
                        }}>결제 결과 확인 및 서재에 추가</button>
                        <button class="text-btn" onclick={() => {
                            if (confirm("실제 결제가 취소된 경우에만 대기 표시를 지우세요. 결제 취소나 환불은 진행되지 않습니다.")) {
                                localStorage.removeItem("pending-order-" + currentUser.value?.id);
                                pendingOrder = null;
                            }
                        }}>대기 표시 지우기</button>
                    {/if}
                    <div class="book-grid">
                        {#each filteredStoreList as book}
                            <!-- svelte-ignore a11y_click_events_have_key_events -->
                            <!-- svelte-ignore a11y_no_static_element_interactions -->
                            <div
                                class="book-card store-card"
                                onclick={() => handleOpenDetail(book)}
                            >
                                <div class="book-cover">
                                    {#if book.video_thumbnail}
                                        <video
                                            src={getAssetUrl(
                                                book.video_thumbnail,
                                            )}
                                            autoplay
                                            loop
                                            muted
                                            playsinline
                                            class="cover-media"
                                        ></video>
                                    {:else}
                                        <img
                                            src={getAssetUrl(book.thumbnail)}
                                            alt={book.title}
                                            class="cover-media"
                                        />
                                    {/if}
                                </div>
                                <div class="book-info">
                                    <h3>{book.title}</h3>
                                    <p class="author">{book.author}</p>
                                    <div class="price-row">
                                        {#if book.price}
                                            <span class="price-val"
                                                >{book.price.toLocaleString()}원</span
                                            >
                                            {#if book.original_price && book.original_price > book.price}
                                                <span class="discount-tag"
                                                    >{Math.round(
                                                        ((book.original_price -
                                                            book.price) /
                                                            book.original_price) *
                                                            100,
                                                    )}%</span
                                                >
                                            {/if}
                                        {:else}
                                            <span class="price-val free"
                                                >무료</span
                                            >
                                        {/if}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    class="buy-action-btn"
                                    onpointerdown={(e) => e.stopPropagation()}
                                    onmousedown={(e) => e.stopPropagation()}
                                    onclick={(e) => {
                                        e.stopPropagation();
                                        handleBuy(book);
                                    }}
                                >
                                    구매하기
                                </button>
                            </div>
                        {/each}
                    </div>

                    <footer class="seller">
                        <p>{seller}</p>
                        <button class="text-btn" onclick={() => openDocument("business")}>사업자 정보</button>
                        <button class="text-btn" onclick={() => openDocument("terms")}>이용약관</button>
                        <button class="text-btn" onclick={() => openDocument("privacy")}>개인정보 처리방침</button>
                        <button class="text-btn" onclick={() => openDocument("license")}>오픈소스 라이선스</button>
                    </footer>
                    <!-- 내 서재 -->
                {:else if activeTab === "myBooks"}
                    {#if !currentUser.value}
                        <div class="panel-login-card">
                            <Login
                                title="내 서재 로그인"
                                description="구매하신 도서를 열람하고 내 서재를 확인하시려면 로그인해 주세요."
                                onsuccess={() => loadMyBooks()}
                            />
                        </div>
                    {:else}
                        <div class="content-header">
                            <h2>보유 중인 도서</h2>
                            <div class="search-bar">
                                <input
                                    type="text"
                                    placeholder="내 서재 검색..."
                                    bind:value={searchQuery}
                                />
                            </div>
                        </div>

                        {#if filteredBookList.length === 0}
                            <div class="empty-state">
                                <p>보유 중인 도서가 없습니다.</p>
                                <button
                                    class="text-link-btn"
                                    onclick={() => (activeTab = "store")}
                                    >스토어에서 새로운 책 둘러보기 →</button
                                >
                            </div>
                        {:else}
                            <div class="book-grid">
                                {#each filteredBookList as book}
                                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                                    <div
                                        class="book-card"
                                        onclick={() => readBook(book)}
                                    >
                                        <div class="book-cover">
                                            {#if book.video_thumbnail}
                                                <video
                                                    src={getAssetUrl(
                                                        book.video_thumbnail,
                                                    )}
                                                    autoplay
                                                    loop
                                                    muted
                                                    playsinline
                                                    class="cover-media"
                                                ></video>
                                            {:else}
                                                <img
                                                    src={getAssetUrl(
                                                        book.thumbnail,
                                                    )}
                                                    alt={book.title}
                                                    class="cover-media"
                                                />
                                            {/if}
                                        </div>
                                        <div class="book-info">
                                            <h3>{book.title}</h3>
                                            <p class="author">{book.author}</p>
                                            <div class="read-status-row">
                                                {#if book.is_read}
                                                    <span
                                                        class="read-badge read"
                                                        >열람함</span
                                                    >
                                                {:else}
                                                    <span
                                                        class="read-badge unread"
                                                        >미열람 · 환불가능</span
                                                    >
                                                {/if}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            class="refund-action-btn {book.is_read
                                                ? 'is-read'
                                                : ''}"
                                            onpointerdown={(e) =>
                                                e.stopPropagation()}
                                            onmousedown={(e) =>
                                                e.stopPropagation()}
                                            onclick={(e) => {
                                                e.stopPropagation();
                                                handleRefundBook(book);
                                            }}
                                        >
                                            {book.is_read
                                                ? "환불 안내"
                                                : "즉시 환불"}
                                        </button>
                                    </div>
                                {/each}
                            </div>
                        {/if}
                    {/if}

                    <!-- 내 정보 -->
                {:else if activeTab === "profile"}
                    {#if !currentUser.value}
                        <div class="panel-login-card">
                            <Login
                                title="내 계정 로그인"
                                description="계정 관리 및 이용을 위해 로그인해 주세요."
                                onsuccess={() => loadMyBooks()}
                            />
                        </div>
                    {:else}
                        <div class="profile-container">
                            <div class="profile-header">
                                <div class="avatar"></div>
                                <div class="user-info">
                                    <h2>{currentUser.value.email || "회원"}</h2>
                                    <p>인증 회원</p>
                                    <button
                                        class="auth-action-btn logout-btn"
                                        onclick={() => {
                                            if (confirm("로그아웃 하시겠습니까?")) {
                                                clearToken();
                                                BookList = [];
                                                activeTab = "store";
                                            }
                                        }}
                                    >
                                        로그아웃
                                    </button>
                                </div>
                            </div>

                            <h3 class="section-title">서비스 정보</h3>
                            <ul class="settings-list legal-list">
                                <li>
                                    <span>사업자 정보 확인</span>
                                    <button
                                        class="text-btn"
                                        onclick={() => openDocument("business")}
                                        >보기</button
                                    >
                                </li>
                                <li>
                                    <span>이용약관 및 운영정책</span>
                                    <button
                                        class="text-btn"
                                        onclick={() => openDocument("terms")}
                                        >보기</button
                                    >
                                </li>
                                <li>
                                    <span>개인정보 처리방침</span>
                                    <button
                                        class="text-btn"
                                        onclick={() => openDocument("privacy")}
                                        >보기</button
                                    >
                                </li>
                                <li>
                                    <span>오픈소스 라이선스</span>
                                    <button
                                        class="text-btn"
                                        onclick={() => openDocument("license")}
                                        >보기</button
                                    >
                                </li>
                            </ul>
                        </div>
                    {/if}
                {/if}
            </section>

            {#if selectedBook !== null}
                <BookDetail
                    book={selectedBook}
                    isPurchased={BookList.some(
                        (b) => b.id === selectedBook?.id,
                    )}
                    onclose={() => (selectedBook = null)}
                    onbuy={handleBuy}
                    onread={readBook}
                    onpreview={previewBook}
                />
            {/if}

            {#if openModal !== null}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                    class="modal-backdrop"
                    in:fade={{ duration: 150 }}
                    onclick={(e) => { if (e.target === e.currentTarget) openModal = null; }}
                >
                    <article
                        class="modal-box"
                    >
                        <div class="modal-header">
                            <h3>
                                {#if openModal === "business"}사업자 정보
                                {:else if openModal === "terms"}이용약관
                                {:else if openModal === "privacy"}개인정보처리방침
                                {:else if openModal === "license"}오픈소스
                                    라이선스{/if}
                            </h3>
                            <button
                                class="close-btn"
                                onclick={() => (openModal = null)}>✕</button
                            >
                        </div>
                        <div class="modal-body">
                            {#if documentLoading}
                                <p>문서를 불러오는 중입니다.</p>
                            {:else if documentError}
                                <p role="alert">{documentError}</p>
                            {:else}
                                <pre class="document-text">{documentText}</pre>
                            {/if}
                        </div>
                    </article>
                </div>
            {/if}
        </main>
    </div>
{/if}

<style>
    :global(body),
    :global(html) {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        font-family:
            "Pretendard",
            -apple-system,
            BlinkMacSystemFont,
            system-ui,
            sans-serif;
        background-color: #000;
        color: #fff;
    }
    :global(*) {
        box-sizing: border-box;
    }

    #canvas-container {
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        z-index: 15;
        pointer-events: none;
    }

    .back-to-ui-btn {
        position: absolute;
        top: 20px;
        left: 20px;
        padding: 12px 20px;
        background: rgba(0, 0, 0, 0.65);
        color: white;
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 30px;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        cursor: pointer;
        font-weight: 600;
        pointer-events: all;
        transition: background 0.2s;
    }
    .back-to-ui-btn:hover {
        background: rgba(0, 0, 0, 0.85);
    }

    .ui-overlay {
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        z-index: 20;
        pointer-events: auto;
        display: flex;
        justify-content: center;
        align-items: center;
        padding: 20px;
    }

    .dashboard-box {
        width: 100%;
        max-width: 920px;
        height: 85vh;
        display: flex;
        flex-direction: column;
        background: rgba(22, 22, 22, 0.65);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 24px;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.5);
        overflow: hidden;
    }

    .tab-header {
        display: flex;
        background: rgba(0, 0, 0, 0.3);
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }
    .tab-btn {
        flex: 1;
        padding: 18px 0;
        background: none;
        border: none;
        color: rgba(255, 255, 255, 0.45);
        font-size: 15px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s;
    }
    .tab-btn:hover {
        color: rgba(255, 255, 255, 0.8);
        background: rgba(255, 255, 255, 0.02);
    }
    .tab-btn.active {
        color: #fff;
        border-bottom: 2px solid #fff;
        background: rgba(255, 255, 255, 0.05);
    }

    .tab-content {
        flex: 1;
        padding: 28px 32px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
    }

    .content-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 22px;
    }
    .content-header h2 {
        font-size: 20px;
        margin: 0;
        font-weight: 700;
    }
    .search-bar input {
        padding: 10px 18px;
        border-radius: 20px;
        border: 1px solid rgba(255, 255, 255, 0.15);
        background: rgba(255, 255, 255, 0.05);
        color: white;
        outline: none;
        font-size: 13px;
        width: 220px;
        transition: border-color 0.2s;
    }
    .search-bar input:focus {
        border-color: rgba(255, 255, 255, 0.5);
    }

    .seller { margin: 2rem 0; font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
    .book-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
        gap: 22px;
    }

    .book-card {
        position: relative;
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.06);
        border-radius: 14px;
        padding: 12px;
        cursor: pointer;
        display: flex;
        flex-direction: column;
        transition:
            background 0.2s,
            border-color 0.2s,
            box-shadow 0.2s;
    }
    .book-card:hover {
        background: rgba(255, 255, 255, 0.07);
        border-color: rgba(255, 255, 255, 0.22);
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    }

    .book-cover {
        width: 100%;
        aspect-ratio: 2/3;
        background: rgba(0, 0, 0, 0.4);
        border-radius: 8px;
        overflow: hidden;
        margin-bottom: 12px;
        pointer-events: none;
    }
    .cover-media {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
        pointer-events: none;
    }

    .book-info {
        flex: 1;
        display: flex;
        flex-direction: column;
    }
    .book-info h3 {
        font-size: 14px;
        font-weight: 600;
        margin: 0 0 4px 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .book-info .author {
        font-size: 12px;
        color: rgba(255, 255, 255, 0.5);
        margin: 0 0 6px 0;
    }

    .price-row {
        margin-top: auto;
        display: flex;
        align-items: center;
        gap: 6px;
    }
    .price-val {
        font-size: 14px;
        font-weight: 700;
    }
    .price-val.free {
        color: #30d158;
    }
    .discount-tag {
        font-size: 12px;
        font-weight: 700;
        color: #ff453a;
    }

    .buy-action-btn {
        position: relative;
        z-index: 2;
        pointer-events: auto;
        width: 100%;
        padding: 8px;
        margin-top: 10px;
        border-radius: 8px;
        border: none;
        background: #ffffff;
        color: #000;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.2s;
    }
    .buy-action-btn:hover {
        background: #e6e6e6;
    }

    .read-status-row {
        margin-top: auto;
        display: flex;
        align-items: center;
        gap: 6px;
        padding-top: 4px;
    }
    .read-badge {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 600;
    }
    .read-badge.unread {
        background: rgba(48, 209, 88, 0.16);
        color: #30d158;
        border: 1px solid rgba(48, 209, 88, 0.32);
    }
    .read-badge.read {
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.55);
        border: 1px solid rgba(255, 255, 255, 0.14);
    }

    .refund-action-btn {
        position: relative;
        z-index: 2;
        pointer-events: auto;
        width: 100%;
        padding: 7px 8px;
        margin-top: 8px;
        border-radius: 8px;
        border: 1px solid rgba(255, 69, 58, 0.45);
        background: rgba(255, 69, 58, 0.14);
        color: #ff6961;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s;
    }
    .refund-action-btn:hover {
        background: rgba(255, 69, 58, 0.28);
    }
    .refund-action-btn.is-read {
        border-color: rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.05);
        color: rgba(255, 255, 255, 0.5);
    }
    .refund-action-btn.is-read:hover {
        background: rgba(255, 255, 255, 0.1);
        color: rgba(255, 255, 255, 0.75);
    }

    .empty-state {
        margin: auto;
        text-align: center;
        color: rgba(255, 255, 255, 0.4);
        padding: 40px 0;
    }
    .text-link-btn {
        background: none;
        border: none;
        color: #4facfe;
        margin-top: 10px;
        cursor: pointer;
        font-size: 14px;
    }

    .profile-container {
        max-width: 580px;
        width: 100%;
        margin: 0 auto;
    }
    .profile-header {
        display: flex;
        align-items: center;
        gap: 18px;
        margin-bottom: 32px;
        padding-bottom: 24px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .avatar {
        width: 64px;
        height: 64px;
        border-radius: 50%;
        background: linear-gradient(135deg, #007aff 0%, #00f2fe 100%);
    }
    .user-info h2 {
        font-size: 18px;
        margin: 0 0 4px 0;
    }
    .user-info p {
        margin: 0;
        color: #007aff;
        font-weight: 600;
        font-size: 13px;
    }

    .section-title {
        font-size: 13px;
        color: rgba(255, 255, 255, 0.45);
        margin: 0 0 10px 8px;
        font-weight: 600;
    }
    .settings-list {
        list-style: none;
        padding: 0;
        margin: 0 0 32px 0;
    }
    .settings-list li {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 14px 8px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.05);
        font-size: 14px;
    }
    .text-btn {
        background: none;
        border: none;
        color: #007aff;
        font-size: 13px;
        cursor: pointer;
        padding: 4px 8px;
    }

    .modal-backdrop {
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        z-index: 200;
        background: rgba(0, 0, 0, 0.65);
        display: flex;
        justify-content: center;
        align-items: center;
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
    }
    .modal-box {
        width: 90%;
        max-width: 480px;
        max-height: 80vh;
        background: rgba(28, 28, 28, 0.95);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 18px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.6);
        display: flex;
        flex-direction: column;
        color: #fff;
    }
    .modal-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 18px 22px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .modal-header h3 {
        margin: 0;
        font-size: 17px;
    }
    .close-btn {
        background: none;
        border: none;
        color: white;
        font-size: 18px;
        cursor: pointer;
        opacity: 0.6;
    }
    .close-btn:hover {
        opacity: 1;
    }
    .panel-login-card {
        display: flex;
        justify-content: center;
        align-items: center;
        width: 100%;
        min-height: 440px;
        padding: 20px;
        margin: auto;
    }
    .modal-body {
        padding: 22px;
        overflow-y: auto;
        font-size: 14px;
        line-height: 1.6;
        color: rgba(255, 255, 255, 0.8);
    }

    .document-text {
        margin: 0;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        font: inherit;
        line-height: 1.7;
    }
    .auth-action-btn {
        margin-top: 10px;
        padding: 6px 16px;
        font-size: 13px;
        font-weight: 600;
        border-radius: 8px;
        border: none;
        cursor: pointer;
        transition: opacity 0.2s, transform 0.1s;
    }
    .auth-action-btn:hover {
        opacity: 0.88;
    }
    .auth-action-btn:active {
        transform: scale(0.98);
    }

    .logout-btn {
        background: rgba(239, 68, 68, 0.15);
        color: #ef4444;
        border: 1px solid rgba(239, 68, 68, 0.3);
    }
</style>
