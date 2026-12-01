export interface AuthUser {
    id: number;
    email?: string;
}

// The browser talks to the same origin; route /api and /assets through the deployment proxy.
export const API_BASE_URL = "";
const SESSION_MARKER = "cookie-session";

// 🌟 { value: _val } Svelte 5 반응형 상태
export const authToken = $state<{ value: string }>({ value: "" });
export const currentUser = $state<{ value: AuthUser | null }>({ value: null });
export const isServerLoading = $state<{ value: boolean }>({ value: false });
export const currentSessionId = $state<{ value: string }>({ value: "" });

/**
 * DB에 저장된 상대 경로(assets/...)를 노드 서버의 절대 URL로 변환
 */
export function getAssetUrl(path?: string | null): string {
    if (!path) return "";
    // 이미 완전한 http/https 주소거나 data URL인 경우 그대로 반환
    if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("blob:") || path.startsWith("data:")) {
        return path;
    }
    const cleanPath = path.startsWith("/") ? path.slice(1) : path;
    return `${API_BASE_URL}/${cleanPath}`;
}

/**
 * HttpOnly 쿠키는 JS에서 읽을 수 없으므로 인증 완료 후 사용자 정보만 상태에 보관
 */
export function setSessionUser(user: AuthUser) {
    authToken.value = SESSION_MARKER;
    currentUser.value = user;
}

/**
 * 🌟 로그아웃 및 인증 상태 초기화
 */
export function clearToken() {
    authToken.value = "";
    currentUser.value = null;
    void fetch(`${API_BASE_URL}/api/logout`, { method: "POST", credentials: "same-origin" }).catch(() => {});
}

/**
 * 앱 시작 시 서버가 발급한 HttpOnly 쿠키 세션을 확인
 */
export async function initAuth() {
    try {
        if (typeof localStorage !== "undefined") localStorage.removeItem("auth_token");
    } catch { /* 이전 버전 토큰 삭제는 저장소가 사용 가능한 경우에만 수행 */ }
    try {
        const response = await fetch(`${API_BASE_URL}/api/users/me`, { credentials: "same-origin" });
        if (!response.ok) return;
        setSessionUser(await response.json());
    } catch {
        clearToken();
    }
}

/**
 * 일반 회원가입 요청 (성공 시 즉시 자동 로그인 처리)
 */
export async function registerUser(email: string, password: string, serverUrl: string = API_BASE_URL) {
    isServerLoading.value = true;
    try {
        const response = await fetch(`${serverUrl}/api/signup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "회원가입에 실패했습니다.");

        setSessionUser(data.user);

        return { success: true, data };
    } catch (error: any) {
        return { success: false, error: error.message };
    } finally {
        isServerLoading.value = false;
    }
}

/**
 * 일반 이메일 로그인 요청
 */
export async function loginUser(email: string, password: string, serverUrl: string = API_BASE_URL) {
    isServerLoading.value = true;
    try {
        const response = await fetch(`${serverUrl}/api/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "로그인에 실패했습니다.");

        setSessionUser(data.user);

        return { success: true, data };
    } catch (error: any) {
        return { success: false, error: error.message };
    } finally {
        isServerLoading.value = false;
    }
}

/**
 * 카카오 소셜 로그인 요청
 */
export async function socialLogin(provider: string, accessToken: string, serverUrl: string = API_BASE_URL) {
    isServerLoading.value = true;
    try {
        const response = await fetch(`${serverUrl}/api/auth/social`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider, accessToken }),
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "소셜 인증 처리에 실패했습니다.");

        setSessionUser(data.user);

        return { success: true, data };
    } catch (error: any) {
        return { success: false, error: error.message };
    } finally {
        isServerLoading.value = false;
    }
}

/**
 * 내 서재 구매 도서 목록 조회 (HttpOnly 세션 쿠키 검증)
 */
export async function fetchMyBooks(serverUrl: string = API_BASE_URL) {
    if (!authToken.value) return [];

    try {
        const res = await fetch(`${serverUrl}/api/users/me/books`, {
            method: "GET",
            credentials: "same-origin",
        });

        if (!res.ok) {
            if (res.status === 401 || res.status === 403) {
                clearToken();
            }
            return [];
        }

        return await res.json();
    } catch (err) {
        console.error("구매 도서 목록 로드 오류:", err);
        return [];
    }
}

/**
 * 세션 및 통계 관련 함수들 유지
 */
export function getSessionId(): string {
    if (typeof window === "undefined") return "";
    let sessionId = sessionStorage.getItem("visitor_session_id");
    if (!sessionId) {
        sessionId = window.crypto && crypto.randomUUID
            ? crypto.randomUUID()
            : Math.random().toString(36).substring(2, 15);
        sessionStorage.setItem("visitor_session_id", sessionId);
    }
    currentSessionId.value = sessionId;
    return sessionId;
}

export async function recordVisit(serverUrl: string = "") {
    const sessionId = getSessionId();
    if (!sessionId) return;
    try {
        await fetch(`${serverUrl}/api/analytics/visit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId, referrer: document.referrer, entryPage: window.location.pathname }),
        });
    } catch (error) {
        console.error("방문 기록 실패:", error);
    }
}

export function updateDuration(serverUrl: string = "") {
    const sessionId = getSessionId();
    if (!sessionId) return;
    const url = `${serverUrl}/api/analytics/duration`;
    const payload = JSON.stringify({ sessionId });
    if (navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }));
    } else {
        fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(console.error);
    }
}
