<script lang="ts">
  import Main from "$lib/components/+main.svelte";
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
    // 서버의 HttpOnly 쿠키 세션을 확인하고 사용자 상태를 복원
    initAuth();
    recordVisit("");
    status.value = "main";
  });
</script>

<div style="position: fixed; inset: 0; width: 100%; height: 100%; z-index: 1;">
  <Viewer />
</div>

{#if status.value === "main"}
  <Main />
{/if}

<Toast />

<style lang="scss">
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }
</style>
