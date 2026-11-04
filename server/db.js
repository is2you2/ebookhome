// server/db.js
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword } = require('./auth');

const DB_PATH = path.join(process.cwd(), 'shop.db');

// SQLite DB 인스턴스 초기화
const db = new DatabaseSync(DB_PATH);

// 보안 설정: 소유자만 읽기/쓰기 가능하도록 600 권한 적용 (리눅스/유닉스)
try {
    fs.chmodSync(DB_PATH, 0o600);
} catch (e) {
    // 권한 변경 실패 시 경고 로그 (윈도우 환경 등 호환)
    console.warn('DB 파일 권한 설정 건너뜀:', e.message);
}

// WAL 모드 활성화 및 외래키 제약조건 켜기
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
`);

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
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME
  );

  -- 도서 테이블 (정식 EPUB 및 5페이지 맛보기 파일 분리 지원)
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
`);

// 기본 관리자 계정 시딩 (admin / admin1234!)
(async () => {
    try {
        const adminCheck = db.prepare('SELECT id FROM admins LIMIT 1').get();
        if (!adminCheck) {
            const { salt, hash } = await hashPassword('admin1234!');
            db.prepare('INSERT INTO admins (login_id, password_hash, salt, name) VALUES (?, ?, ?, ?)')
                .run('admin', hash, salt, '최고관리자');
            console.log('초기 관리자 계정이 생성되었습니다: admin / admin1234!');
        }
    } catch (err) {
        console.error('관리자 계정 시딩 실패:', err);
    }
})();

module.exports = {
    db,
    DB_PATH
};
