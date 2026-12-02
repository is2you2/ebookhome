<!-- src/lib/components/admin/TabBooks.svelte -->
<script lang="ts">
    let { adminToken }: { adminToken: string } = $props();

    interface BookRecord {
        id: string;
        title: string;
        author: string;
        publisher?: string;
        price: number;
        original_price?: number;
        desc?: string;
        epub_url: string;
        preview_epub_url?: string;
        is_active: number;
        created_at: string;
    }

    let books = $state<BookRecord[]>([]);
    let isLoading = $state(false);
    let isSubmitting = $state(false);
    let isSyncing = $state(false);

    // 수정 모달 상태
    let editingBook = $state<BookRecord | null>(null);
    let editTitle = $state("");
    let editAuthor = $state("");
    let editPublisher = $state("");
    let editPrice = $state(0);
    let editOriginalPrice = $state(0);
    let editDesc = $state("");
    let isUpdating = $state(false);

    let id = $state("");
    let title = $state("");
    let author = $state("");
    let publisher = $state("");
    let price = $state<number>(10000);
    let originalPrice = $state<number>(13000);
    let desc = $state("");

    let videoFile: File | null = null;
    let descFile: File | null = null;
    let epubFile: File | null = null;
    let previewFile: File | null = null;

    // 🌟 안전한 도서 목록 수신 함수
    async function loadBooks() {
        if (!adminToken) return;
        isLoading = true;
        try {
            const res = await fetch("/api/admin/books");
            const data = await res.json();

            if (!res.ok) {
                console.error(
                    "도서 목록 로드 실패 (HTTP " + res.status + "):",
                    data,
                );
                books = [];
                return;
            }

            // 배열 형태 응답만 안전하게 바인딩
            books = Array.isArray(data) ? data : [];
        } catch (e) {
            console.error("도서 목록 통신 에러:", e);
            books = [];
        } finally {
            isLoading = false;
        }
    }

    $effect(() => {
        loadBooks();
    });

    async function handleSubmit() {
        if (!epubFile) {
            alert("정식 원본 EPUB 파일을 선택해 주세요.");
            return;
        }

        isSubmitting = true;
        const formData = new FormData();
        formData.append("id", id);
        formData.append("title", title);
        formData.append("author", author);
        formData.append("publisher", publisher);
        formData.append("price", String(price));
        formData.append("original_price", String(originalPrice));
        formData.append("desc", desc);

        formData.append("epub_file", epubFile);
        if (previewFile) formData.append("preview_epub_file", previewFile);
        if (videoFile) formData.append("video_thumbnail", videoFile);
        if (descFile) formData.append("desc_file", descFile);

        try {
            const res = await fetch("/api/admin/books", {
                method: "POST",
                body: formData,
            });
            const result = await res.json();
            if (!res.ok) {
                const requestRef = result.requestId
                    ? ` (요청 ID: ${result.requestId})`
                    : "";
                throw new Error(`${result.error || "업로드 요청 실패"}${requestRef}`);
            }

            alert(
                previewFile
                    ? "도서와 공개용 발췌 미리보기가 등록되었습니다."
                    : "도서가 등록되고 첫 5개와 마지막 이미지는 보존한 미리보기가 생성되었습니다.",
            );
            id = "";
            title = "";
            author = "";
            publisher = "";
            desc = "";
            videoFile = null;
            descFile = null;
            epubFile = null;
            previewFile = null;

            // 🌟 등록 즉시 목록 비동기 동기화
            await loadBooks();
        } catch (err: any) {
            alert(`등록 실패: ${err.message}`);
        } finally {
            isSubmitting = false;
        }
    }

    async function toggleActive(bookId: string) {
        await fetch(`/api/admin/books/${bookId}/toggle`, {
            method: "PATCH",
        });
        await loadBooks();
    }

    async function deleteBook(bookId: string) {
        if (!confirm("정말 이 도서와 모든 관련 파일을 삭제하시겠습니까?"))
            return;
        await fetch(`/api/admin/books/${bookId}`, {
            method: "DELETE",
        });
        await loadBooks();
    }

    async function handleSyncFs() {
        if (!adminToken) return;
        isSyncing = true;
        try {
            const res = await fetch("/api/admin/books/sync-fs", {
                method: "POST",
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            alert(data.message);
            await loadBooks();
        } catch (err: any) {
            alert(`스토리지 동기화 실패: ${err.message}`);
        } finally {
            isSyncing = false;
        }
    }

    function openEditModal(b: BookRecord) {
        editingBook = b;
        editTitle = b.title;
        editAuthor = b.author;
        editPublisher = b.publisher || "";
        editPrice = b.price || 0;
        editOriginalPrice = b.original_price || 0;
        editDesc = b.desc || "";
    }

    async function handleUpdateBook() {
        if (!editingBook || !adminToken) return;
        isUpdating = true;
        try {
            const res = await fetch(`/api/admin/books/${editingBook.id}`, {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    title: editTitle,
                    author: editAuthor,
                    publisher: editPublisher,
                    price: editPrice,
                    original_price: editOriginalPrice,
                    desc: editDesc
                })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            alert("도서 정보가 성공적으로 수정되었습니다.");
            editingBook = null;
            await loadBooks();
        } catch (err: any) {
            alert(`수정 실패: ${err.message}`);
        } finally {
            isUpdating = false;
        }
    }
</script>

<div class="tab-books">
    <section class="card upload-section">
        <h3>도서 등록 및 자동 미리보기 생성</h3>
        <p class="guide-desc">
            원본 EPUB은 구매자 전용입니다. 별도 파일을 올리지 않으면 첫 5개 이미지와 마지막 이미지는 공개하고, 중간 페이지는 흰 페이지로 바꾼 미리보기를 자동 생성해 책 두께를 유지합니다. 별도 발췌 EPUB을 올리면 자동 생성본 대신 업로드 파일 전체가 비회원에게 제공됩니다.
        </p>

        <form
            onsubmit={(e) => {
                e.preventDefault();
                handleSubmit();
            }}
        >
            <div class="form-grid">
                <input
                    type="text"
                    placeholder="도서 식별자 ID (예: book_01)"
                    bind:value={id}
                    required
                />
                <input
                    type="text"
                    placeholder="도서명"
                    bind:value={title}
                    required
                />
                <input
                    type="text"
                    placeholder="저자명"
                    bind:value={author}
                    required
                />
                <input
                    type="text"
                    placeholder="출판사"
                    bind:value={publisher}
                />
                <input
                    type="number"
                    placeholder="판매가 (원)"
                    bind:value={price}
                    required
                />
                <input
                    type="number"
                    placeholder="정가 (원)"
                    bind:value={originalPrice}
                />
                <input
                    type="text"
                    placeholder="한 줄 소개"
                    bind:value={desc}
                    class="span-full"
                />
            </div>

            <div class="file-uploads-grid">
                <label class="highlight">
                    <span>🌟 정식 원본 EPUB (.epub)* [필수]</span>
                    <input
                        type="file"
                        accept=".epub"
                        onchange={(e) =>
                            (epubFile = e.currentTarget.files?.[0] || null)}
                        required
                    />
                </label>
                <label class="highlight">
                    <span>🌐 공개용 발췌 EPUB (.epub) [선택·자동 생성본 대체]</span>
                    <input
                        type="file"
                        accept=".epub"
                        onchange={(e) => (previewFile = e.currentTarget.files?.[0] || null)}
                    />
                    <small>업로드 파일 전체가 공개됩니다. 공개 허가된 내용만 포함하세요. 최대 50MB. 미업로드 시 첫 5개와 마지막 이미지를 제외한 페이지는 흰 이미지로 생성합니다.</small>
                </label>
                <label>
                    <span>영상 표지 (.mp4, 선택 옵션)</span>
                    <input
                        type="file"
                        accept="video/mp4"
                        onchange={(e) =>
                            (videoFile = e.currentTarget.files?.[0] || null)}
                    />
                </label>
                <label>
                    <span>작품 상세 소개글 (.txt, 선택 옵션)</span>
                    <input
                        type="file"
                        accept=".txt"
                        onchange={(e) =>
                            (descFile = e.currentTarget.files?.[0] || null)}
                    />
                </label>
            </div>

            <button type="submit" class="btn-submit" disabled={isSubmitting}>
                {isSubmitting
                    ? "EPUB 처리 중..."
                    : "도서 등록"}
            </button>
        </form>
    </section>

    <section class="card list-section">
        <div class="list-header-row">
            <h3>등록된 도서 목록 ({books.length}권)</h3>
            <button class="btn-sync" onclick={handleSyncFs} disabled={isSyncing}>
                {isSyncing ? "스토리지 스캔 중..." : "📂 스토리지 파일 동기화/복구"}
            </button>
        </div>
        <div class="table-scroll-wrap">
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>ID</th>
                        <th>제목</th>
                        <th>저자</th>
                        <th>가격</th>
                        <th>맛보기 파일</th>
                        <th>노출 상태</th>
                        <th>관리</th>
                    </tr>
                </thead>
                <tbody>
                    {#if books.length === 0}
                        <tr>
                            <td colspan="7" class="empty">
                                {isLoading
                                    ? "도서 목록을 불러오는 중입니다..."
                                    : "등록된 도서가 없습니다."}
                            </td>
                        </tr>
                    {:else}
                        {#each books as b}
                            <tr>
                                <td><code>{b.id}</code></td>
                                <td>
                                    <strong>{b.title}</strong>
                                    {#if b.title.startsWith("손상된 책 정보") || b.author.includes("복구됨")}
                                        <span class="badge warning">복구됨: 정보 필요</span>
                                    {/if}
                                </td>
                                <td>{b.author}</td>
                                <td
                                    >{b.price
                                        ? b.price.toLocaleString()
                                        : "0"}원</td
                                >
                                <td>
                                    {#if b.preview_epub_url?.endsWith("/public_preview.epub") || b.preview_epub_url?.endsWith("/preview.epub")}
                                        <span class="badge green">공개 발췌본 등록</span>
                                    {:else}
                                        <span class="badge gray">미리보기 없음</span>
                                    {/if}
                                </td>
                                <td>
                                    <button
                                        class="status-badge {b.is_active
                                            ? 'active'
                                            : 'hidden'}"
                                        onclick={() => toggleActive(b.id)}
                                    >
                                        {b.is_active ? "판매 중" : "숨김"}
                                    </button>
                                </td>
                                <td class="action-cell">
                                    <button
                                        class="btn-edit"
                                        onclick={() => openEditModal(b)}
                                        >수정</button
                                    >
                                    <button
                                        class="btn-del"
                                        onclick={() => deleteBook(b.id)}
                                        >삭제</button
                                    >
                                </td>
                            </tr>
                        {/each}
                    {/if}
                </tbody>
            </table>
        </div>
    </section>

    {#if editingBook}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="modal-backdrop" onclick={() => (editingBook = null)}>
            <div class="modal-card" onclick={(e) => e.stopPropagation()}>
                <header class="modal-header">
                    <h4>도서 정보 수정 <code>({editingBook.id})</code></h4>
                    <button class="btn-close" onclick={() => (editingBook = null)}>✕</button>
                </header>
                <form
                    onsubmit={(e) => {
                        e.preventDefault();
                        handleUpdateBook();
                    }}
                >
                    <div class="edit-field">
                        <label for="edit-title">도서명 *</label>
                        <input id="edit-title" type="text" bind:value={editTitle} required />
                    </div>
                    <div class="edit-field">
                        <label for="edit-author">저자명 *</label>
                        <input id="edit-author" type="text" bind:value={editAuthor} required />
                    </div>
                    <div class="edit-field">
                        <label for="edit-publisher">출판사</label>
                        <input id="edit-publisher" type="text" bind:value={editPublisher} />
                    </div>
                    <div class="edit-row">
                        <div class="edit-field">
                            <label for="edit-price">판매가 (원)</label>
                            <input id="edit-price" type="number" bind:value={editPrice} required />
                        </div>
                        <div class="edit-field">
                            <label for="edit-orig-price">정가 (원)</label>
                            <input id="edit-orig-price" type="number" bind:value={editOriginalPrice} />
                        </div>
                    </div>
                    <div class="edit-field">
                        <label for="edit-desc">작품 소개</label>
                        <textarea id="edit-desc" rows="4" bind:value={editDesc}></textarea>
                    </div>
                    <div class="modal-actions">
                        <button type="button" class="btn-cancel" onclick={() => (editingBook = null)}>취소</button>
                        <button type="submit" class="btn-save" disabled={isUpdating}>
                            {isUpdating ? "저장 중..." : "수정 완료"}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    {/if}
</div>

<style>
    .tab-books {
        width: 100%;
        max-width: 1200px;
        margin: 0 auto;
    }
    .card {
        background: #16161a;
        border: 1px solid #282834;
        border-radius: 12px;
        padding: 20px;
        margin-bottom: 20px;
        box-sizing: border-box;
    }
    h3 {
        margin: 0 0 6px 0;
        font-size: 15px;
        color: #e1e1e8;
    }
    .guide-desc {
        margin: 0 0 16px 0;
        font-size: 13px;
        color: #8e8e9a;
        line-height: 1.5;
    }

    .form-grid {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 10px;
        margin-bottom: 14px;
    }
    .span-full {
        grid-column: span 4;
    }

    input[type="text"],
    input[type="number"] {
        width: 100%;
        padding: 10px 12px;
        background: #22222a;
        border: 1px solid #343444;
        border-radius: 6px;
        color: #fff;
        font-size: 13px;
        box-sizing: border-box;
    }

    .file-uploads-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
        gap: 10px;
        margin-bottom: 18px;
    }
    label {
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 12px;
        color: #aaa;
        background: #1e1e26;
        padding: 12px;
        border-radius: 8px;
        border: 1px dashed #3a3a4c;
        box-sizing: border-box;
    }
    label.highlight {
        border-color: #0a84ff;
        background: rgba(10, 132, 255, 0.08);
        color: #fff;
    }
    input[type="file"] {
        font-size: 11px;
        color: #888;
        width: 100%;
    }

    .btn-submit {
        width: 100%;
        padding: 13px;
        background: #0a84ff;
        color: #fff;
        border: none;
        border-radius: 8px;
        font-weight: 600;
        cursor: pointer;
        font-size: 14px;
    }
    .btn-submit:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .table-scroll-wrap {
        width: 100%;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
    }
    .admin-table {
        width: 100%;
        min-width: 640px;
        border-collapse: collapse;
        font-size: 13px;
        text-align: left;
    }
    .admin-table th,
    .admin-table td {
        padding: 12px 14px;
        border-bottom: 1px solid #242430;
        white-space: nowrap;
    }
    .admin-table th {
        color: #888;
        font-weight: 500;
    }
    .badge {
        padding: 3px 6px;
        border-radius: 4px;
        font-size: 11px;
    }
    .badge.green {
        background: rgba(48, 209, 88, 0.15);
        color: #30d158;
    }
    .badge.gray {
        background: #262630;
        color: #777;
    }
    .badge.warning {
        background: rgba(255, 159, 10, 0.18);
        color: #ff9f0a;
        border: 1px solid rgba(255, 159, 10, 0.35);
        margin-left: 6px;
    }
    .list-header-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 12px;
    }
    .btn-sync {
        padding: 6px 14px;
        background: rgba(10, 132, 255, 0.15);
        border: 1px solid rgba(10, 132, 255, 0.4);
        color: #0a84ff;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.2s;
    }
    .btn-sync:hover:not(:disabled) {
        background: rgba(10, 132, 255, 0.28);
    }
    .btn-sync:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
    .action-cell {
        display: flex;
        gap: 6px;
        align-items: center;
    }
    .btn-edit {
        padding: 5px 10px;
        background: rgba(10, 132, 255, 0.15);
        border: 1px solid rgba(10, 132, 255, 0.3);
        color: #0a84ff;
        border-radius: 4px;
        cursor: pointer;
        font-size: 12px;
    }
    .btn-edit:hover {
        background: rgba(10, 132, 255, 0.25);
    }
    .status-badge {
        padding: 4px 10px;
        border-radius: 12px;
        border: none;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
    }
    .status-badge.active {
        background: #30d158;
        color: #000;
    }
    .status-badge.hidden {
        background: #3a3a48;
        color: #aaa;
    }
    .btn-del {
        padding: 5px 10px;
        background: rgba(255, 59, 48, 0.15);
        border: none;
        color: #ff453a;
        border-radius: 4px;
        cursor: pointer;
        font-size: 12px;
    }
    .empty {
        text-align: center;
        color: #777;
        padding: 28px !important;
    }

    @media (max-width: 900px) {
        .form-grid {
            grid-template-columns: repeat(2, 1fr);
        }
        .span-full {
            grid-column: span 2;
        }
    }

    @media (max-width: 580px) {
        .card {
            padding: 14px;
        }
        .form-grid {
            grid-template-columns: 1fr;
        }
        .span-full {
            grid-column: span 1;
        }
        .file-uploads-grid {
            grid-template-columns: 1fr;
        }
    }

    /* 도서 수정 모달 스타일 */
    .modal-backdrop {
        position: fixed;
        top: 0;
        left: 0;
        width: 100vw;
        height: 100vh;
        background: rgba(0, 0, 0, 0.7);
        backdrop-filter: blur(4px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 1000;
        padding: 20px;
        box-sizing: border-box;
    }
    .modal-card {
        background: #1c1c24;
        border: 1px solid #323244;
        border-radius: 12px;
        width: 100%;
        max-width: 500px;
        box-shadow: 0 16px 36px rgba(0, 0, 0, 0.6);
        padding: 20px;
        box-sizing: border-box;
        color: #fff;
    }
    .modal-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 16px;
        border-bottom: 1px solid #2a2a38;
        padding-bottom: 10px;
    }
    .modal-header h4 {
        margin: 0;
        font-size: 16px;
        color: #fff;
    }
    .modal-header code {
        color: #0a84ff;
    }
    .btn-close {
        background: none;
        border: none;
        color: #888;
        font-size: 16px;
        cursor: pointer;
    }
    .btn-close:hover {
        color: #fff;
    }
    .edit-field {
        margin-bottom: 12px;
    }
    .edit-field label {
        display: block;
        font-size: 12px;
        color: #888;
        margin-bottom: 4px;
    }
    .edit-field input,
    .edit-field textarea {
        width: 100%;
        padding: 9px 12px;
        background: #242430;
        border: 1px solid #38384a;
        border-radius: 6px;
        color: #fff;
        font-size: 13px;
        box-sizing: border-box;
        font-family: inherit;
    }
    .edit-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
    }
    .modal-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 18px;
    }
    .btn-cancel {
        padding: 8px 14px;
        background: #2a2a36;
        border: 1px solid #3c3c4e;
        color: #aaa;
        border-radius: 6px;
        cursor: pointer;
        font-size: 13px;
    }
    .btn-save {
        padding: 8px 18px;
        background: #0a84ff;
        border: none;
        color: #fff;
        border-radius: 6px;
        font-weight: 600;
        cursor: pointer;
        font-size: 13px;
    }
    .btn-save:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
</style>
