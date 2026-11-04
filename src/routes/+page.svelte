<script lang="ts">
  import Main from "$lib/components/+main.svelte";
  import Login from "$lib/components/+login.svelte";
  import Toast from "$lib/components/+toast.svelte";
  import Viewer from "$lib/components/viewer.svelte";
  import { status } from "$lib/services/global.svelte";
  import { initAuth, recordVisit } from "$lib/services/server.svelte";
  import { onMount } from "svelte";
  import { fade } from "svelte/transition";

  const media = window.matchMedia("(prefers-color-scheme: dark)");

  document.documentElement.dataset.theme = window.matchMedia(
    "(prefers-color-scheme: dark)",
  ).matches
    ? "dark"
    : "light";
  media.addEventListener("change", (e) => {
    document.documentElement.dataset.theme = e.matches ? "dark" : "light";
  });

  onMount(() => {
    // 🌟 저장된 JWT 토큰 검증 및 유저 상태 복원
    initAuth();
    recordVisit("http://localhost:3000");
    status.value = "main";
  });
</script>

<div style="height: 100%;">
  <Viewer />
</div>

{#if status.value === "main"}
  <div transition:fade>
    <Main />
  </div>
{:else if status.value === "login"}
  <div transition:fade class="login-overlay">
    <div class="login-card-wrapper">
      <button class="back-to-store-btn" onclick={() => (status.value = "main")}>
        ← 스토어로 돌아가기
      </button>
      <Login />
    </div>
  </div>
{/if}

<Toast />

<style lang="scss">
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }

  .login-overlay {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.6);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 50;
    padding: 20px;
  }

  .login-card-wrapper {
    position: relative;
    width: 100%;
    max-width: 440px;
    background: var(--bg-card, #ffffff);
    color: var(--text-primary, #1e293b);
    border-radius: 16px;
    box-shadow: 0 20px 40px rgba(0, 0, 0, 0.2);
    overflow: hidden;
  }

  .back-to-store-btn {
    position: absolute;
    top: 14px;
    left: 14px;
    background: none;
    border: none;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-muted, #64748b);
    cursor: pointer;
    z-index: 10;
    padding: 6px 10px;
    border-radius: 6px;
    transition: background-color 0.15s, color 0.15s;

    &:hover {
      background-color: rgba(0, 0, 0, 0.05);
      color: var(--text-primary, #0f172a);
    }
  }
</style>
