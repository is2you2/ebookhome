<!-- src/lib/components/admin/TabSettings.svelte -->
<script lang="ts">
    let {
        adminToken,
        onLogout,
    }: { adminToken: string; onLogout?: () => void } = $props();

    interface StatsData {
        totalSales: number;
        totalUsers: number;
        totalBooks: number;
        recentPayments: number;
    }

    let stats = $state<StatsData>({
        totalSales: 0,
        totalUsers: 0,
        totalBooks: 0,
        recentPayments: 0,
    });
    let currentPw = $state("");
    let newPw = $state("");
    let message = $state("");
    let isError = $state(false);
    interface RefundLock { user_id: number; book_id: string; email?: string; title?: string; payment_id?: string; payment_status?: string; started_at: string }
    let refundLocks = $state<RefundLock[]>([]);
    let isLoadingLocks = $state(false);

    async function loadStats() {
        if (!adminToken) return;
        const res = await fetch("/api/admin/stats");
        stats = await res.json();
    }

    async function loadRefundLocks() {
        isLoadingLocks = true;
        try {
            const res = await fetch("/api/admin/refund-locks");
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            refundLocks = Array.isArray(data) ? data : [];
        } catch (err: any) {
            message = err.message || "환불 대기 상태를 확인하지 못했습니다.";
            isError = true;
        } finally { isLoadingLocks = false; }
    }

    async function reconcileRefundLock(lock: RefundLock) {
        if (!confirm(`${lock.email || lock.user_id} 회원의 ${lock.title || lock.book_id} 결제 상태를 포트원에서 다시 확인할까요?`)) return;
        try {
            const res = await fetch(`/api/admin/refund-locks/${lock.user_id}/${encodeURIComponent(lock.book_id)}/reconcile`, { method: "POST" });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            await loadRefundLocks();
        } catch (err: any) {
            message = err.message || "환불 상태 복구에 실패했습니다.";
            isError = true;
        }
    }

    $effect(() => {
        loadStats();
    });

    async function handlePasswordChange() {
        message = "";
        try {
            const res = await fetch(
                "/api/admin/change-password",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        currentPassword: currentPw,
                        newPassword: newPw,
                    }),
                },
            );
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);

            isError = false;
            message =
                "비밀번호가 성공적으로 변경되었습니다. 다시 로그인해 주세요.";
            currentPw = "";
            newPw = "";
            setTimeout(() => onLogout?.(), 1500);
        } catch (err: any) {
            isError = true;
            message = err.message;
        }
    }
</script>

<div class="tab-settings">
    <!-- 주요 통계 카드 -->
    <section class="stats-grid">
        <div class="stat-card">
            <span class="label">누적 결제 매출</span>
            <h2>{stats.totalSales.toLocaleString()}원</h2>
        </div>
        <div class="stat-card">
            <span class="label">등록 도서 총계</span>
            <h2>{stats.totalBooks}권</h2>
        </div>
        <div class="stat-card">
            <span class="label">가입 회원 총계</span>
            <h2>{stats.totalUsers}명</h2>
        </div>
        <div class="stat-card">
            <span class="label">최근 7일 거래 건수</span>
            <h2>{stats.recentPayments}건</h2>
        </div>
    </section>

    <!-- 관리자 비밀번호 변경 -->
    <section class="card password-card">
        <h3>관리자 계정 보안 설정</h3>
        {#if message}
            <div class="alert {isError ? 'err' : 'ok'}">{message}</div>
        {/if}
        <form
            onsubmit={(e) => {
                e.preventDefault();
                handlePasswordChange();
            }}
        >
            <label>
                <span>현재 비밀번호</span>
                <input type="password" bind:value={currentPw} required />
            </label>
            <label>
                <span>새 비밀번호 (12자 이상)</span>
                <input type="password" bind:value={newPw} minlength="12" required />
            </label>
            <button type="submit" class="btn-save">비밀번호 변경</button>
        </form>
    </section>

    <section class="card refund-lock-card">
        <h3>환불 상태 복구</h3>
        <p>포트원 응답이 불명확했던 환불을 조회하고 결제 상태를 재검증합니다.</p>
        <button class="btn-save" onclick={loadRefundLocks} disabled={isLoadingLocks}>
            {isLoadingLocks ? "확인 중…" : "환불 대기 조회"}
        </button>
        {#each refundLocks as lock (lock.user_id + ":" + lock.book_id)}
            <div class="refund-lock-row">
                <span>{lock.email || lock.user_id} · {lock.title || lock.book_id} · {lock.payment_status || "상태 확인 필요"}</span>
                <button class="btn-save" onclick={() => reconcileRefundLock(lock)}>포트원 상태 재확인</button>
            </div>
        {:else}
            {#if refundLocks.length === 0 && !isLoadingLocks}<small>조회된 대기 상태가 없습니다.</small>{/if}
        {/each}
    </section>
</div>

<style>
    .tab-settings {
        width: 100%;
        max-width: 1200px;
        margin: 0 auto;
    }

    .stats-grid {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 14px;
        margin-bottom: 24px;
    }
    .stat-card {
        background: #16161a;
        border: 1px solid #282834;
        border-radius: 12px;
        padding: 20px;
        box-sizing: border-box;
    }
    .stat-card .label {
        font-size: 13px;
        color: #888;
    }
    .stat-card h2 {
        margin: 8px 0 0 0;
        font-size: 22px;
        color: #30d158;
        word-break: break-all;
    }

    .card {
        background: #16161a;
        border: 1px solid #282834;
        border-radius: 12px;
        padding: 22px;
        max-width: 440px;
        box-sizing: border-box;
    }
    .refund-lock-card { margin-top: 18px; max-width: 760px; }
    .refund-lock-card p { color: #aaa; font-size: 13px; margin: 0 0 12px; }
    .refund-lock-row { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 0; border-top: 1px solid #343444; color: #ddd; font-size: 13px; }
    .refund-lock-row .btn-save { width: auto; white-space: nowrap; }
    h3 {
        margin: 0 0 16px 0;
        font-size: 15px;
    }
    label {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin-bottom: 12px;
        font-size: 13px;
        color: #aaa;
    }
    input[type="password"] {
        padding: 10px 12px;
        background: #22222a;
        border: 1px solid #343444;
        border-radius: 6px;
        color: #fff;
        font-size: 13px;
        outline: none;
        box-sizing: border-box;
    }
    .btn-save {
        width: 100%;
        padding: 11px;
        background: #0a84ff;
        border: none;
        border-radius: 6px;
        color: #fff;
        font-weight: 600;
        cursor: pointer;
        margin-top: 6px;
        font-size: 14px;
    }
    .alert {
        padding: 10px;
        border-radius: 6px;
        font-size: 13px;
        margin-bottom: 12px;
    }
    .alert.err {
        background: rgba(255, 69, 58, 0.15);
        color: #ff453a;
    }
    .alert.ok {
        background: rgba(48, 209, 88, 0.15);
        color: #30d158;
    }

    @media (max-width: 900px) {
        .stats-grid {
            grid-template-columns: repeat(2, 1fr);
        }
    }

    @media (max-width: 540px) {
        .stats-grid {
            grid-template-columns: 1fr;
        }
        .card {
            max-width: 100%;
        }
    }
</style>
