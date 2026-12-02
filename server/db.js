// server/db.js
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, verifyPassword } = require('./auth');

const DB_PATH = path.join(__dirname, 'shop.db');
process.umask(0o077);

function setOwnerOnly(filePath) {
    try {
        fs.chmodSync(filePath, 0o600);
    } catch (err) {
        if (process.platform === 'win32') {
            console.warn('SQLite file permissions are managed by the Windows ACL:', err.message);
            return;
        }
        throw new Error(`Unable to restrict SQLite file permissions for ${filePath}: ${err.message}`);
    }
}

// Protect the containing directory, database, and SQLite sidecar files.
try { fs.mkdirSync(path.dirname(DB_PATH), { recursive: true, mode: 0o700 }); } catch {}
const db = new DatabaseSync(DB_PATH);

// 보안 설정: 소유자만 읽기/쓰기 가능하도록 600 권한 적용 (리눅스/유닉스)
setOwnerOnly(DB_PATH);

// WAL 모드 활성화 및 외래키 제약조건 켜기
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA trusted_schema = OFF;
`);
for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(DB_PATH + suffix)) setOwnerOnly(DB_PATH + suffix);
}

// -------------------------------------------------------------
// 데이터베이스 스키마 정의
// -------------------------------------------------------------
db.exec(`
  -- 관리자 테이블
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    login_id TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 일반 회원 테이블
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    salt TEXT,
    name TEXT,
    provider TEXT DEFAULT 'local',
    provider_id TEXT,
    is_active INTEGER DEFAULT 1,
    auth_version INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME
  );

  -- 도서 테이블 (정식 EPUB 및 선택적 미리보기 경로)
  CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    publisher TEXT,
    price INTEGER NOT NULL DEFAULT 0,
    original_price INTEGER,
    desc TEXT,
    description_url TEXT,
    thumbnail TEXT NOT NULL,
    video_thumbnail TEXT,
    epub_url TEXT NOT NULL,
    preview_epub_url TEXT,
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 결제 내역 테이블
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payment_id TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    book_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT DEFAULT 'KRW',
    status TEXT NOT NULL,
    pay_method TEXT,
    receipt_url TEXT,
    raw_data TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (book_id) REFERENCES books (id),
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
  );

  -- 사용자 소장 도서 매핑 테이블
  CREATE TABLE IF NOT EXISTS user_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    book_id TEXT NOT NULL,
    payment_id TEXT,
    purchased_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    FOREIGN KEY (book_id) REFERENCES books (id) ON DELETE CASCADE,
    UNIQUE(user_id, book_id)
  );

  -- 사용자별 도서 열람 추적 테이블 (환불 가능 여부 판별용)
  CREATE TABLE IF NOT EXISTS user_book_reads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    book_id TEXT NOT NULL,
    first_read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    read_count INTEGER DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    FOREIGN KEY (book_id) REFERENCES books (id) ON DELETE CASCADE,
    UNIQUE(user_id, book_id)
  );

  CREATE TABLE IF NOT EXISTS auth_rate_limits (
    rate_key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    window_start INTEGER NOT NULL,
    blocked_until INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS refund_locks (
    user_id INTEGER NOT NULL,
    book_id TEXT NOT NULL,
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, book_id),
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    FOREIGN KEY (book_id) REFERENCES books (id) ON DELETE CASCADE
  );
`);

for (const [table, column] of [['users', 'auth_version'], ['admins', 'auth_version']]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((entry) => entry.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
}

// Seed the first administrator only from explicitly configured deployment secrets.
(async () => {
    try {
        const legacyAdmin = db.prepare("SELECT id, password_hash, salt FROM admins WHERE login_id = 'admin'").get();
        if (legacyAdmin && await verifyPassword('admin1234!', legacyAdmin.salt, legacyAdmin.password_hash)) {
            db.prepare('DELETE FROM admins WHERE id = ?').run(legacyAdmin.id);
            console.error('Removed the unchanged default administrator credential. Provision a new admin with environment secrets.');
        }
    } catch (err) {
        console.error('Legacy administrator credential check failed:', err.message);
    }
    const loginId = process.env.ADMIN_LOGIN_ID;
    const password = process.env.ADMIN_PASSWORD;
    if (!loginId && !password) return;
    if (!loginId || typeof password !== 'string' || password.length < 16) {
        console.error('ADMIN_LOGIN_ID and ADMIN_PASSWORD (at least 16 characters) must both be configured.');
        return;
    }
    try {
        if (db.prepare('SELECT id FROM admins LIMIT 1').get()) return;
        const { salt, hash } = await hashPassword(password);
        db.prepare('INSERT INTO admins (login_id, password_hash, salt, name) VALUES (?, ?, ?, ?)')
            .run(loginId.trim().toLowerCase().slice(0, 100), hash, salt, '최고관리자');
        console.log('Initial administrator provisioned from environment configuration.');
    } catch (err) {
        console.error('Administrator provisioning failed:', err.message);
    }
})();

/**
 * 🌟 [디스크 도서 자동 복구 엔진]
 * DB 초기화/기동 시 public/assets/books 폴더를 스캔하여
 * DB에 누락된 파일셋을 '손상된 책 정보' 임시 데이터로 자동 복구/링크 등록
 */
function restoreOrphanedBooks(database = db) {
    const booksDir = path.join(__dirname, 'public', 'assets', 'books');
    if (!fs.existsSync(booksDir)) return [];

    const recoveredList = [];
    try {
        const entries = fs.readdirSync(booksDir, { withFileTypes: true });
        const insertStmt = database.prepare(`
            INSERT INTO books (
                id, title, author, publisher, price, original_price,
                desc, description_url, thumbnail, video_thumbnail,
                epub_url, preview_epub_url, is_active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const bookId = entry.name;
            if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) continue;

            // 이미 DB에 존재하는지 확인
            const exists = database.prepare('SELECT id FROM books WHERE id = ?').get(bookId);
            if (exists) continue;

            const bookFolder = path.join(booksDir, bookId);
            const files = fs.readdirSync(bookFolder);

            // 파일 매핑 감지
            const thumbnailFile = files.find(f => /^thumbnail\.(jpe?g|png|webp)$/i.test(f)) ||
                                  files.find(f => /\.(jpe?g|png|webp)$/i.test(f)) ||
                                  'thumbnail.jpg';
            const videoFile = files.find(f => /^(cover|video_thumbnail|preview)\.(mp4|webm)$/i.test(f)) ||
                              files.find(f => /\.(mp4|webm)$/i.test(f)) ||
                              null;
            const descFile = files.find(f => /^(desc|description)\.txt$/i.test(f)) || null;
            const epubFile = files.find(f => f.toLowerCase() === 'book.epub') ||
                             files.find(f => f.toLowerCase().endsWith('.epub') && !f.toLowerCase().includes('preview')) ||
                             null;
            if (!epubFile || !fs.statSync(path.join(bookFolder, epubFile)).isFile()) continue;
            const previewFile = files.find(f => f.toLowerCase() === 'preview.epub') ||
                                files.find(f => f.toLowerCase().includes('preview') && f.toLowerCase().endsWith('.epub')) ||
                                null;

            const thumbnailRel = `assets/books/${bookId}/${thumbnailFile}`;
            const videoRel = videoFile ? `assets/books/${bookId}/${videoFile}` : null;
            const descRel = descFile ? `assets/books/${bookId}/${descFile}` : null;
            const epubRel = `assets/books/${bookId}/${epubFile}`;
            const previewRel = previewFile ? `assets/books/${bookId}/${previewFile}` : null;

            const title = `손상된 책 정보 (${bookId})`;
            const author = '미상 (복구됨)';
            const publisher = '미상';
            const price = 0;
            const originalPrice = 0;
            const desc = `[자동 복구] DB 초기화 후 기존 파일 스토리지(/assets/books/${bookId})로부터 복원된 도서 정보입니다. 관리자 센터에서 도서명과 정보를 수정해 주세요.`;

            insertStmt.run(
                bookId,
                title,
                author,
                publisher,
                price,
                originalPrice,
                desc,
                descRel,
                thumbnailRel,
                videoRel,
                epubRel,
                previewRel,
                0
            );

            recoveredList.push({ id: bookId, title });
        }

        if (recoveredList.length > 0) {
            console.log(`📦 [자동 복구] 스토리지에서 누락 도서 ${recoveredList.length}건을 복구하여 DB에 등록했습니다:`);
            recoveredList.forEach(b => console.log(`   - [ID: ${b.id}] ${b.title}`));
        }
    } catch (err) {
        console.error('스토리지 도서 자동 복구 중 오류 발생:', err);
    }
    return recoveredList;
}

// 최초 DB 로드 시 자동 복구 실행
restoreOrphanedBooks(db);

module.exports = {
    db,
    DB_PATH,
    restoreOrphanedBooks
};
