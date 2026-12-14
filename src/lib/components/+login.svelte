<!-- src/lib/components/+login.svelte -->
<script lang="ts">
    import {
        registerUser,
        loginUser,
    } from "$lib/services/server.svelte";
    import { status } from "$lib/services/global.svelte";

    let {
        title = "로그인이 필요합니다",
        description = "서비스를 이용하시려면 먼저 로그인해 주세요.",
        onsuccess,
    }: {
        title?: string;
        description?: string;
        onsuccess?: () => void;
    } = $props();


    let email = $state<string>("");
    let password = $state<string>("");
    let isLoading = $state<boolean>(false);
    let isSignupMode = $state<boolean>(false);

    const SERVER_URL = "";

    async function handleEmailSubmit(e: Event) {
        e.preventDefault();
        isLoading = true;

        if (isSignupMode) {
            const result = await registerUser(email, password, SERVER_URL);
            if (result.success) {
                status.value = "main";
                onsuccess?.();
            } else {
                alert(result.error);
            }
        } else {
            const result = await loginUser(email, password, SERVER_URL);
            if (result.success) {
                status.value = "main";
                onsuccess?.();
            } else {
                alert(result.error);
            }
        }

        isLoading = false;
    }

    function toggleMode() {
        isSignupMode = !isSignupMode;
        password = "";
    }
</script>

<div class="login-wrapper">
    <header class="login-header">
        <h3>{title}</h3>
        <p>{description}</p>
    </header>

    <form onsubmit={handleEmailSubmit}>
        <div class="input-group">
            <label for="email">이메일</label>
            <input
                type="email"
                id="email"
                placeholder="example@email.com"
                bind:value={email}
                required
                disabled={isLoading}
            />
        </div>

        <div class="input-group">
            <label for="password">비밀번호</label>
            <input
                type="password"
                id="password"
                placeholder="12자 이상 입력하세요"
                bind:value={password}
                minlength={isSignupMode ? 12 : 1} maxlength="256"
                required
                disabled={isLoading}
            />
        </div>

        {#if isSignupMode}
            <label><input type="checkbox" required />
                <a href="/documents/terms.txt" target="_blank" rel="noopener">이용약관</a>에 동의하고
                <a href="/documents/privacy-policy.txt" target="_blank" rel="noopener">개인정보 처리방침</a>을 확인했습니다.
            </label>
        {/if}
        <button type="submit" class="submit-btn" disabled={isLoading}>
            {#if isLoading}
                처리 중...
            {:else}
                {isSignupMode ? "회원가입하기" : "이메일로 로그인"}
            {/if}
        </button>
    </form>

    <div class="login-footer">
        <!-- svelte-ignore a11y_invalid_attribute -->
        <a
            href="#"
            onclick={(e) => {
                e.preventDefault();
                toggleMode();
            }}
        >
            {isSignupMode
                ? "이미 계정이 있으신가요? 로그인"
                : "계정이 없으신가요? 회원가입"}
        </a>
    </div>
</div>

<style>
    /* 🌟 margin: auto를 주어 flex 부모 안에서 수직·수평 정중앙에 위치하도록 설정 */
    .login-wrapper {
        width: 100%;
        max-width: 360px;
        height: 100%;
        align-content: center;
        margin: auto;
        padding: 20px 0;
        background: transparent;
        border: none;
        box-shadow: none;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
    }

    .login-header {
        text-align: center;
        margin-bottom: 28px;
    }

    .login-header h3 {
        margin: 0 0 8px 0;
        font-size: 22px;
        font-weight: 600;
        color: #ffffff;
    }

    .login-header p {
        margin: 0;
        font-size: 14px;
        color: rgba(255, 255, 255, 0.45);
    }

    .input-group {
        margin-bottom: 16px;
    }

    .input-group label {
        display: block;
        margin-bottom: 6px;
        font-size: 13px;
        color: rgba(255, 255, 255, 0.7);
    }

    .input-group input {
        width: 100%;
        padding: 12px 14px;
        background: rgba(255, 255, 255, 0.05);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 10px;
        color: #ffffff;
        font-size: 14px;
        outline: none;
        transition:
            border-color 0.2s,
            background 0.2s;
    }

    .input-group input:focus {
        background: rgba(255, 255, 255, 0.08);
        border-color: rgba(255, 255, 255, 0.4);
    }

    .input-group input:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .submit-btn {
        width: 100%;
        padding: 13px;
        margin-top: 6px;
        background: #ffffff;
        color: #000000;
        border: none;
        border-radius: 10px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        transition:
            background 0.2s,
            opacity 0.2s;
    }

    .submit-btn:hover:not(:disabled) {
        background: #e6e6e6;
    }

    .submit-btn:disabled {
        opacity: 0.6;
        cursor: not-allowed;
    }

    .login-footer {
        margin-top: 22px;
        text-align: center;
        font-size: 13px;
    }

    .login-footer a {
        color: rgba(255, 255, 255, 0.5);
        text-decoration: none;
        transition: color 0.2s;
        cursor: pointer;
    }

    .login-footer a:hover {
        color: #ffffff;
        text-decoration: underline;
    }
</style>
