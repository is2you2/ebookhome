// server/index.js
require('dotenv').config({ path: require('node:path').join(__dirname, '.env') });
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const multer = require('multer');
const JSZip = require('jszip');

const buildRoot = path.resolve(__dirname, '../build');
if (process.env.NODE_ENV === 'production') {
    require('./release').checkServer(process.env);
    if (!fs.existsSync(path.join(buildRoot, 'index.html'))) throw new Error('Run npm run build:release first.');
    require('./release').checkDocuments(buildRoot);
    const marker = path.join(buildRoot, '.release.json');
    if (!fs.existsSync(marker)) throw Error('Run npm run build:release first.');
    const config = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (config.storeId !== process.env.PORTONE_STORE_ID || config.origin !== process.env.PUBLIC_ORIGIN) {
        throw Error('운영 도메인 또는 결제 상점이 빌드 설정과 다릅니다.');
    }
}
const { db, restoreOrphanedBooks } = require('./db');
const {
    hashPassword,
    verifyPassword,
    generateToken,
    verifyToken,
    authenticateToken,
    optionalAuthenticateToken,
    getRequestToken
} = require('./auth');

if (process.env.NODE_ENV === 'production' && !db.prepare('SELECT 1 FROM admins LIMIT 1').get() && !process.env.ADMIN_LOGIN_ID) {
    throw Error('최초 관리자 계정 설정이 필요합니다.');
}
const app = express();
const USER_COOKIE = 'ebook_session';
const ADMIN_COOKIE = 'ebook_admin';
const PORT = process.env.PORT || 3000;
const PORTONE_API_SECRET = process.env.PORTONE_API_SECRET;
const PORTONE_STORE_ID = process.env.PORTONE_STORE_ID || '';
const isProduction = process.env.NODE_ENV === 'production';
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || '';
let validPublicOrigin = false;
try {
    const parsedPublicOrigin = new URL(PUBLIC_ORIGIN);
    validPublicOrigin = parsedPublicOrigin.protocol === 'https:' && parsedPublicOrigin.origin === PUBLIC_ORIGIN;
} catch {}
if (isProduction && (!PORTONE_API_SECRET || PORTONE_API_SECRET === 'your_portone_v2_api_secret_here' || !PORTONE_STORE_ID)) {
    throw new Error('PORTONE_API_SECRET and PORTONE_STORE_ID are required in production.');
}
if (isProduction && (!validPublicOrigin || !process.env.TRUST_PROXY_HOPS)) {
    throw new Error('Production requires an HTTPS PUBLIC_ORIGIN and TRUST_PROXY_HOPS for the TLS reverse proxy.');
}
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
const trustedProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(trustedProxyHops) || trustedProxyHops < 0 || trustedProxyHops > 5) {
    throw new Error('TRUST_PROXY_HOPS must be an integer between 0 and 5.');
}
if (isProduction && trustedProxyHops < 1) throw new Error('Production must trust at least one configured TLS reverse proxy hop.');
if (trustedProxyHops > 0) app.set('trust proxy', trustedProxyHops);

app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if (isProduction) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});
app.use(express.json({ limit: '256kb' }));
app.use((req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next();
    let sameHost = false;
    try { sameHost = new URL(origin).host === req.get('host'); } catch {}
    if (allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    } else if (!sameHost) {
        return res.status(403).json({ error: '요청 출처가 허용되지 않았습니다.' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

function isTrustedOrigin(req) {
    const origin = req.get('origin');
    if (!origin) return false;
    if (origin === PUBLIC_ORIGIN || allowedOrigins.includes(origin)) return true;
    if (isProduction) return false;
    try { return new URL(origin).host === req.get('host'); } catch { return false; }
}

function setSessionCookie(res, name, token, maxAgeSeconds) {
    const flags = [`${name}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
    if (isProduction) flags.push('Secure');
    res.setHeader('Set-Cookie', flags.join('; '));
}

function clearSessionCookie(res, name) {
    const flags = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
    if (isProduction) flags.push('Secure');
    res.setHeader('Set-Cookie', flags.join('; '));
}

// Cookie 인증을 사용하는 브라우저 요청은 CSRF 방어를 위해 Origin을 확인한다.
app.use((req, res, next) => {
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const hasSessionCookie = /(?:^|;\s*)(?:ebook_session|ebook_admin)=/.test(req.headers.cookie || '');
    if (isMutation && hasSessionCookie && !isTrustedOrigin(req)) {
        return res.status(403).json({ error: '요청 출처를 확인할 수 없습니다.' });
    }
    next();
});

// -------------------------------------------------------------
// [미들웨어] 프로세스 내 요청 빈도 제한
// -------------------------------------------------------------
function rateLimitTracker(req, res, next) {
    if (req.method === 'OPTIONS') {
        return next();
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const authRoute = ['/api/login', '/api/signup', '/api/admin/login', '/api/auth/social'].includes(req.path);
    const uploadRoute = req.path === '/api/admin/books' && req.method === 'POST';
    const now = Date.now();
    const windowMs = 60 * 1000;             // 1분
    const blockDurationMs = 10 * 60 * 1000; // 10분 차단
    const assetRoute = req.path.startsWith('/assets');
    const routeKey = authRoute ? req.path : uploadRoute ? 'admin-upload' : assetRoute ? 'assets' : 'general';
    const rateKey = crypto.createHash('sha256').update(`${ip}:${routeKey}`).digest('hex');
    const limit = authRoute ? 15 : uploadRoute ? 5 : assetRoute ? 1200 : 300;
    try {
        const record = db.prepare('SELECT count, window_start, blocked_until FROM auth_rate_limits WHERE rate_key = ?').get(rateKey);
        if (record?.blocked_until > now) return res.status(429).json({ error: '요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.' });
        if (!record && db.prepare('SELECT COUNT(*) AS count FROM auth_rate_limits').get().count >= 50000) {
            return res.status(429).json({ error: '요청 제한 용량이 가득 찼습니다. 잠시 후 다시 시도해 주세요.' });
        }
        const count = !record || now - record.window_start > windowMs ? 1 : record.count + 1;
        const windowStart = count === 1 ? now : record.window_start;
        const blockedUntil = count > limit ? now + blockDurationMs : 0;
        db.prepare(`INSERT INTO auth_rate_limits (rate_key, count, window_start, blocked_until) VALUES (?, ?, ?, ?)
            ON CONFLICT(rate_key) DO UPDATE SET count=excluded.count, window_start=excluded.window_start, blocked_until=excluded.blocked_until`)
            .run(rateKey, count, windowStart, blockedUntil);
        if (blockedUntil) return res.status(429).json({ error: '단시간 내 과도한 요청이 감지되어 잠시 요청이 제한되었습니다.' });
        next();
    } catch (err) {
        console.error('Rate limit storage error:', err.message);
        return res.status(503).json({ error: '요청 제한 상태를 확인할 수 없습니다.' });
    }
}
app.use(rateLimitTracker);

function accountLoginKey(route, identifier) {
    return crypto.createHash('sha256').update(`account:${route}:${String(identifier).trim().toLowerCase()}`).digest('hex');
}

function isAccountLoginBlocked(key, now = Date.now()) {
    const attempt = db.prepare('SELECT blocked_until FROM auth_rate_limits WHERE rate_key = ?').get(key);
    return !!attempt && attempt.blocked_until > now;
}

function recordFailedAccountLogin(key, now = Date.now()) {
    const windowMs = 15 * 60 * 1000;
    const record = db.prepare('SELECT count, window_start FROM auth_rate_limits WHERE rate_key = ?').get(key);
    if (!record && db.prepare('SELECT COUNT(*) AS count FROM auth_rate_limits').get().count >= 50000) return;
    const count = !record || now - record.window_start > windowMs ? 1 : record.count + 1;
    const windowStart = count === 1 ? now : record.window_start;
    db.prepare(`INSERT INTO auth_rate_limits (rate_key, count, window_start, blocked_until) VALUES (?, ?, ?, ?)
        ON CONFLICT(rate_key) DO UPDATE SET count=excluded.count, window_start=excluded.window_start, blocked_until=excluded.blocked_until`)
        .run(key, count, windowStart, count >= 10 ? now + windowMs : 0);
}

function clearAccountLoginFailures(key) {
    db.prepare('DELETE FROM auth_rate_limits WHERE rate_key = ?').run(key);
}

// 주기적으로 만료된 요청 제한 기록 정리
setInterval(() => {
    const now = Date.now();
    try { db.prepare('DELETE FROM auth_rate_limits WHERE blocked_until < ? AND window_start < ?').run(now, now - 10 * 60 * 1000); } catch (err) {
        console.error('Rate limit cleanup failed:', err.message);
    }
}, 5 * 60 * 1000);

// -------------------------------------------------------------
// 정적 자산 서빙 및 원본 EPUB 보호 미들웨어
// 표지 및 맛보기는 공개 서빙, 원본 book.epub는 직접 정적 접근 차단
// -------------------------------------------------------------
const UPLOAD_ROOT = path.join(__dirname, 'public', 'assets', 'books');
const PUBLIC_ROOT = path.join(__dirname, 'public');
const UPLOAD_STAGING_ROOT = path.join(__dirname, '.upload-staging');
function createBlankPreviewPng() {
    const crc32 = (buffer) => {
        let crc = 0xffffffff;
        for (const byte of buffer) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
        return (crc ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
        const typeBuffer = Buffer.from(type, 'ascii');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const checksum = Buffer.alloc(4);
        checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
        return Buffer.concat([length, typeBuffer, data, checksum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 6; // RGBA
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const pixels = zlib.deflateSync(Buffer.from([0, 255, 255, 255, 255]));
    return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}
const BLANK_PREVIEW_IMAGE = createBlankPreviewPng();

function ensurePrivateDirectory(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dirPath, 0o700);
}

function cleanupUploadStage(req) {
    const stageDir = req.uploadStageDir;
    if (typeof stageDir !== 'string' || !stageDir.startsWith(UPLOAD_STAGING_ROOT + path.sep)) return;
    try { fs.rmSync(stageDir, { recursive: true, force: true }); }
    catch (err) { console.warn('Upload staging cleanup failed:', err.message); }
    try {
        if (fs.existsSync(UPLOAD_STAGING_ROOT) && fs.readdirSync(UPLOAD_STAGING_ROOT).length === 0) fs.rmdirSync(UPLOAD_STAGING_ROOT);
    } catch {}
}

function cleanupEmptyBookDirectory(bookId) {
    if (typeof bookId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) return;
    const dirPath = path.join(UPLOAD_ROOT, bookId);
    try {
        if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory() && fs.readdirSync(dirPath).length === 0) {
            fs.rmdirSync(dirPath);
        }
    } catch (err) { console.warn('Empty book directory cleanup failed:', err.message); }
}

function cleanupEmptyBookDirectories() {
    if (!fs.existsSync(UPLOAD_ROOT)) return;
    let removed = 0;
    for (const entry of fs.readdirSync(UPLOAD_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.name)) continue;
        const dirPath = path.join(UPLOAD_ROOT, entry.name);
        try {
            if (fs.readdirSync(dirPath).length === 0) {
                fs.rmdirSync(dirPath);
                removed += 1;
            }
        } catch (err) { console.warn('Empty book directory cleanup failed:', err.message); }
    }
    if (removed) console.info(`Removed ${removed} empty book upload ${removed === 1 ? 'directory' : 'directories'}.`);
}

async function createImagePreviewEpub(sourceZip, imagePaths, title, author) {
    if (imagePaths.length === 0) throw new Error('미리보기용 이미지 페이지를 찾을 수 없습니다.');

    const previewZip = new JSZip();
    const xmlEscape = (value) => String(value || '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
    })[character]);
    const pageItems = [];
    let expandedBytes = 0;

    previewZip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    previewZip.file('META-INF/container.xml', '<?xml version="1.0" encoding="UTF-8"?>' +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');

    for (let index = 0; index < imagePaths.length; index += 1) {
        const pageNumber = String(index + 1).padStart(3, '0');
        const originalPath = imagePaths[index];
        const isVisiblePreviewPage = index < 5 || index === imagePaths.length - 1;
        const sourceEntry = isVisiblePreviewPage ? sourceZip.file(originalPath) : null;
        if (isVisiblePreviewPage && !sourceEntry) throw new Error(`미리보기 페이지 파일을 읽을 수 없습니다: ${originalPath}`);
        const extension = isVisiblePreviewPage ? path.extname(originalPath).toLowerCase() : '.png';
        const mediaType = isVisiblePreviewPage
            ? ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' })[extension]
            : 'image/png';
        if (!mediaType) throw new Error(`지원하지 않는 미리보기 이미지 형식입니다: ${extension || '(확장자 없음)'}`);
        const imageHref = `Images/page-${pageNumber}${extension}`;
        const pageHref = `Text/page-${pageNumber}.xhtml`;
        let imageBuffer = BLANK_PREVIEW_IMAGE;
        if (isVisiblePreviewPage) {
            const imageBytes = sourceEntry._data?.uncompressedSize || 0;
            if (imageBytes <= 0 || imageBytes > 20 * 1024 * 1024) throw new Error('미리보기 페이지 이미지가 20MB 제한을 초과했거나 비어 있습니다.');
            expandedBytes += imageBytes;
            if (expandedBytes > 50 * 1024 * 1024) throw new Error('첫 5개 이미지와 뒷표지 미리보기의 총 크기가 50MB 제한을 초과했습니다.');
            imageBuffer = await sourceEntry.async('nodebuffer');
        }

        previewZip.file(`OEBPS/${imageHref}`, imageBuffer);
        previewZip.file(`OEBPS/${pageHref}`, `<?xml version="1.0" encoding="UTF-8"?>` +
            `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ko" lang="ko"><head>` +
            `<title>미리보기 ${index + 1}페이지</title><meta charset="UTF-8"/></head><body>` +
            `<img src="../${imageHref}" alt="${index + 1}페이지" style="max-width:100%;height:auto"/>` +
            `</body></html>`);
        pageItems.push({ pageNumber, imageHref, pageHref, mediaType });
    }

    const manifest = [
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        ...pageItems.flatMap((page) => [
            `<item id="page-${page.pageNumber}" href="${page.pageHref}" media-type="application/xhtml+xml"/>`,
            `<item id="image-${page.pageNumber}" href="${page.imageHref}" media-type="${page.mediaType}"/>`
        ])
    ].join('');
    const spine = pageItems.map((page) => `<itemref idref="page-${page.pageNumber}"/>`).join('');
    const toc = pageItems.map((page, index) => `<li><a href="${page.pageHref}">페이지 ${index + 1}</a></li>`).join('');
    const identifier = crypto.randomUUID();

    previewZip.file('OEBPS/nav.xhtml', `<?xml version="1.0" encoding="UTF-8"?>` +
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ko" lang="ko">` +
        `<head><title>목차</title></head><body><nav epub:type="toc"><h1>목차</h1><ol>${toc}</ol></nav></body></html>`);
    previewZip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>` +
        `<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
        `unique-identifier="book-id" version="3.0" xml:lang="ko"><metadata>` +
        `<dc:identifier id="book-id">urn:uuid:${identifier}</dc:identifier>` +
        `<dc:title>${xmlEscape(title)}</dc:title><dc:creator>${xmlEscape(author)}</dc:creator>` +
        `<dc:language>ko</dc:language><meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>` +
        `</metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`);

    const buffer = await previewZip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 }
    });
    if (buffer.length > 50 * 1024 * 1024) throw new Error('생성된 미리보기 EPUB이 50MB 제한을 초과했습니다.');
    const visiblePages = imagePaths.length > 5 ? Math.min(6, imagePaths.length) : imagePaths.length;
    return { buffer, pages: imagePaths.length, visiblePages, expandedBytes };
}

function securePrivateTree(dirPath) {
    ensurePrivateDirectory(dirPath);
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const entryPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            securePrivateTree(entryPath);
        } else if (entry.isFile()) {
            if (process.platform !== 'win32') fs.chmodSync(entryPath, 0o600);
        }
    }
}

// The Node process can still serve these files, while other OS users cannot read them.
securePrivateTree(PUBLIC_ROOT);
cleanupEmptyBookDirectories();

// Only the public catalog assets are directly accessible.
app.get('/assets/books/:id/:filename', (req, res) => {
    const { id, filename } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
        !/^(?:thumbnail\.(?:jpe?g|png|webp)|(?:cover|video_thumbnail|preview)\.(?:mp4|webm)|(?:desc|description)\.txt)$/i.test(filename)) {
        return res.sendStatus(404);
    }
    const file = resolveBookFile(`assets/books/${id}/${filename}`);
    if (!file || file !== path.join(UPLOAD_ROOT, id, filename)) return res.sendStatus(404);
    res.sendFile(file);
});
app.use('/assets/books', (req, res) => res.sendStatus(404));

// -------------------------------------------------------------
// 관리자 인가 미들웨어
// -------------------------------------------------------------
function authenticateAdmin(req, res, next) {
    const token = getRequestToken(req, ADMIN_COOKIE);
    if (!token) return res.status(401).json({ error: '관리자 권한이 필요합니다.' });

    const decoded = verifyToken(token);
    if (!decoded || decoded.role !== 'admin') {
        return res.status(403).json({ error: '관리자 세션이 만료되었거나 접근 권한이 없습니다.' });
    }
    const admin = db.prepare('SELECT auth_version FROM admins WHERE id = ?').get(decoded.id);
    if (!admin || admin.auth_version !== decoded.authVersion) {
        return res.status(403).json({ error: '관리자 세션이 만료되었거나 접근 권한이 없습니다.' });
    }
    req.admin = decoded;
    next();
}

// -------------------------------------------------------------
// Multer 도서 파일 업로드 스토리지 설정
// -------------------------------------------------------------
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        if (typeof req.uploadRequestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(req.uploadRequestId)) {
            return cb(new Error('Invalid upload request id'));
        }
        const stageDir = path.join(UPLOAD_STAGING_ROOT, req.uploadRequestId);
        try {
            req.uploadStageDir = stageDir;
            ensurePrivateDirectory(stageDir);
            cb(null, stageDir);
        } catch (err) {
            cb(err);
        }
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        let fileName = file.fieldname;
        if (file.fieldname === 'thumbnail') fileName = `thumbnail${ext}`;
        else if (file.fieldname === 'video_thumbnail') fileName = `cover${ext}`;
        else if (file.fieldname === 'desc_file') fileName = `desc.txt`;
        else if (file.fieldname === 'epub_file') fileName = `book.epub`;
        else if (file.fieldname === 'preview_epub_file') fileName = `public_preview.epub`;
        else fileName = `${file.fieldname}_${Date.now()}${ext}`;
        cb(null, fileName);
    }
});

const uploadBookFiles = multer({
    storage,
    // The original EPUB processing limit is 250 MB; field-specific caps are checked after upload.
    limits: { fileSize: 250 * 1024 * 1024, files: 4, fields: 20 },
    fileFilter(req, file, cb) {
        const allowed = file.fieldname === 'epub_file' ? /\.epub$/i.test(file.originalname)
            : file.fieldname === 'preview_epub_file' ? /\.epub$/i.test(file.originalname)
            : file.fieldname === 'video_thumbnail' ? /\.(mp4|webm)$/i.test(file.originalname)
            : file.fieldname === 'desc_file' ? /\.txt$/i.test(file.originalname) : false;
        cb(allowed ? null : new Error('Unsupported upload type'), allowed);
    }
}).fields([
    { name: 'epub_file', maxCount: 1 },
    { name: 'preview_epub_file', maxCount: 1 },
    { name: 'video_thumbnail', maxCount: 1 },
    { name: 'desc_file', maxCount: 1 }
]);

let activeBookUploads = 0;
function validPrice(value) {
    return ['string', 'number'].includes(typeof value) && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value));
}
function limitConcurrentBookUploads(req, res, next) {
    if (activeBookUploads >= 2) return res.status(503).json({ error: '도서 업로드가 집중되어 있습니다. 잠시 후 다시 시도해 주세요.' });
    activeBookUploads += 1;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        activeBookUploads = Math.max(0, activeBookUploads - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    next();
}

// -------------------------------------------------------------
// [사용자 인증 API] (회원가입, 로그인, 소셜인증, 세션검증)
// -------------------------------------------------------------

// 1. 회원가입
app.post('/api/signup', async (req, res) => {
    const { email, password, name } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        return res.status(400).json({ error: '이메일과 비밀번호는 필수 입력 항목입니다.' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || password.length < 12 || password.length > 256) {
        return res.status(400).json({ error: '유효한 이메일과 12자 이상 비밀번호를 입력해 주세요.' });
    }

    try {
        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
        if (existing) {
            return res.status(409).json({ error: '이미 사용 중인 이메일 주소입니다.' });
        }

        const { salt, hash } = await hashPassword(password);
        const result = db.prepare(
            'INSERT INTO users (email, password_hash, salt, name, provider) VALUES (?, ?, ?, ?, ?)'
        ).run(normalizedEmail, hash, salt, typeof name === 'string' ? name.slice(0, 100) : normalizedEmail.split('@')[0], 'local');

        const userId = Number(result.lastInsertRowid);
        const token = generateToken({ id: userId, email: normalizedEmail, authVersion: 0 });
        setSessionCookie(res, USER_COOKIE, token, 7 * 24 * 60 * 60);
        res.status(201).json({
            success: true,
            message: '회원가입이 완료되었습니다.',
            user: { id: userId, email: normalizedEmail, name: typeof name === 'string' ? name.slice(0, 100) : normalizedEmail.split('@')[0] }
        });
    } catch (err) {
        console.error('회원가입 에러:', err);
        res.status(500).json({ error: '회원가입 처리 중 서버 오류가 발생했습니다.' });
    }
});

// 2. 이메일 로그인
app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' || email.length > 254 || password.length > 256 || !email || !password) {
        return res.status(400).json({ error: '이메일과 비밀번호를 입력해 주세요.' });
    }

    try {
        const normalizedEmail = email.trim().toLowerCase();
        const loginKey = accountLoginKey('user', normalizedEmail);
        if (isAccountLoginBlocked(loginKey)) return res.status(429).json({ error: '로그인 시도가 잠시 제한되었습니다. 잠시 후 다시 시도해 주세요.' });
        const user = db.prepare('SELECT * FROM users WHERE email = ? AND is_active = 1').get(normalizedEmail);
        if (!user || !user.password_hash || !user.salt) {
            recordFailedAccountLogin(loginKey);
            return res.status(401).json({ error: '이메일 또는 비밀번호가 일치하지 않습니다.' });
        }

        const isValid = await verifyPassword(password, user.salt, user.password_hash);
        if (!isValid) {
            recordFailedAccountLogin(loginKey);
            return res.status(401).json({ error: '이메일 또는 비밀번호가 일치하지 않습니다.' });
        }

        if (!user.is_active) return res.status(403).json({ error: '비활성화된 계정입니다.' });
        clearAccountLoginFailures(loginKey);
        const token = generateToken({ id: user.id, email: user.email, authVersion: user.auth_version });
        setSessionCookie(res, USER_COOKIE, token, 7 * 24 * 60 * 60);
        res.json({
            success: true,
            user: { id: user.id, email: user.email, name: user.name }
        });
    } catch (err) {
        console.error('로그인 에러:', err);
        res.status(500).json({ error: '로그인 처리 중 서버 오류가 발생했습니다.' });
    }
});

// 3. Social login: validate the provider access token server-side.
app.post('/api/auth/social', async (req, res) => {
    if (isProduction) return res.sendStatus(404);
    const { provider, accessToken } = req.body;
    if (provider !== 'kakao' || typeof accessToken !== 'string' || accessToken.length < 10 || accessToken.length > 4096) {
        return res.status(400).json({ error: '소셜 로그인 정보가 부족합니다.' });
    }

    try {
        const identityRes = await fetch('https://kapi.kakao.com/v2/user/me', {
            headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(5000)
        });
        if (!identityRes.ok) return res.status(401).json({ error: '소셜 인증을 확인할 수 없습니다.' });
        const identity = await identityRes.json();
        const providerId = String(identity.id || '');
        if (!/^\d{1,32}$/.test(providerId)) return res.status(401).json({ error: '유효하지 않은 소셜 계정입니다.' });
        const email = typeof identity.kakao_account?.email === 'string' ? identity.kakao_account.email.trim().toLowerCase() : null;
        const name = typeof identity.kakao_account?.profile?.nickname === 'string' ? identity.kakao_account.profile.nickname.slice(0, 100) : '카카오 사용자';
        let user = db.prepare('SELECT * FROM users WHERE provider = ? AND provider_id = ?').get(provider, providerId);
        if (!user) {
            const fallbackEmail = email || `${providerId}@kakao.ebookhome.invalid`;
            const result = db.prepare(
                'INSERT INTO users (email, provider, provider_id, name) VALUES (?, ?, ?, ?)'
            ).run(fallbackEmail, provider, providerId, name || `${provider} 사용자`);
            user = { id: Number(result.lastInsertRowid), email: fallbackEmail, name: name || `${provider} 사용자`, is_active: 1, auth_version: 0 };
        }

        if (!user.is_active) return res.status(403).json({ error: '비활성화된 계정입니다.' });
        const token = generateToken({ id: user.id, email: user.email, authVersion: user.auth_version });
        setSessionCookie(res, USER_COOKIE, token, 7 * 24 * 60 * 60);
        res.json({
            success: true,
            user: { id: user.id, email: user.email, name: user.name }
        });
    } catch (err) {
        console.error('소셜 로그인 에러:', err);
        res.status(500).json({ error: '소셜 인증 처리 실패' });
    }
});

app.post('/api/logout', (req, res) => {
    clearSessionCookie(res, USER_COOKIE);
    res.json({ success: true });
});

// 4. 내 정보 조회 (세션 확인)
app.get('/api/users/me', authenticateToken, (req, res) => {
    try {
        const user = db.prepare('SELECT id, email, name, created_at FROM users WHERE id = ?').get(req.user.id);
        if (!user) return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });
        res.json(user);
    } catch (err) {
        res.status(500).json({ error: '내 정보 조회 오류' });
    }
});

// -------------------------------------------------------------
// [미들웨어] 도서 소장(구매) 권한 필수 검증 미들웨어
// 원본 도서 요청 시 구매 여부를 검증하여 미구매자의 원본 접근을 즉시 차단
// -------------------------------------------------------------
function requireBookOwnership(req, res, next) {
    authenticateToken(req, res, () => {
        try {
            if (db.prepare('SELECT 1 FROM refund_locks WHERE user_id = ? AND book_id = ?').get(req.user.id, req.params.id)) {
                return res.status(409).json({ error: '환불 처리 중에는 도서를 열 수 없습니다.' });
            }
            const owned = db.prepare('SELECT id FROM user_books WHERE user_id = ? AND book_id = ?').get(req.user.id, req.params.id);
            if (!owned) return res.status(403).json({ error: '해당 도서를 소장하고 있지 않아 원본 도서를 다운로드할 수 없습니다.' });
            next();
        } catch {
            res.status(500).json({ error: '소장 권한 검증 중 데이터베이스 오류가 발생했습니다.' });
        }
    });
}

function resolveBookFile(relativePath) {
    if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) return null;
    const base = path.resolve(UPLOAD_ROOT);
    const resolved = path.resolve(__dirname, 'public', relativePath);
    if (!resolved.startsWith(base + path.sep)) return null;
    try {
        const real = fs.realpathSync(resolved);
        return real.startsWith(base + path.sep) ? real : null;
    } catch { return null; }
}

function getPublicPreviewVersion(bookId, previewPath) {
    const allowedPaths = [
        `assets/books/${bookId}/public_preview.epub`,
        `assets/books/${bookId}/preview.epub`
    ];
    if (!allowedPaths.includes(previewPath)) return null;
    const fullPath = resolveBookFile(previewPath);
    if (!fullPath) return null;
    try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) return null;
        return `${stat.size}-${stat.mtimeMs}-${stat.ino}`;
    } catch { return null; }
}

function serializePublicBook(book) {
    const { preview_epub_url: previewPath, ...publicBook } = book;
    const previewVersion = getPublicPreviewVersion(book.id, previewPath);
    return { ...publicBook, has_preview: previewVersion ? 1 : 0, preview_version: previewVersion };
}

// -------------------------------------------------------------
// [스토어 및 내 서재 도서 API]
// -------------------------------------------------------------

// 1. 스토어 공개용 도서 목록
app.get('/api/books', (req, res) => {
    try {
        const books = db.prepare(`
            SELECT id, title, author, publisher, price, original_price, desc,
                   description_url, thumbnail, video_thumbnail, preview_epub_url
            FROM books
            WHERE is_active = 1
            ORDER BY created_at DESC
        `).all();
        res.json(books.map(serializePublicBook));
    } catch (err) {
        console.error('스토어 도서 목록 조회 에러:', err);
        res.status(500).json({ error: '스토어 도서 목록 조회 실패' });
    }
});

// 2. 단건 도서 상세 정보
app.get('/api/books/:id', (req, res) => {
    try {
        const book = db.prepare(`SELECT id, title, author, publisher, price, original_price, desc, description_url, thumbnail, video_thumbnail, is_active, created_at, preview_epub_url
            FROM books WHERE id = ? AND is_active = 1`).get(req.params.id);
        if (!book) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });
        res.json(serializePublicBook(book));
    } catch (err) {
        res.status(500).json({ error: '도서 조회 오류' });
    }
});

// 3. 내 서재 소장 도서 목록 조회 (Bearer 토큰 필요, 도서 열람 여부 포함)
app.get('/api/users/me/books', authenticateToken, (req, res) => {
    try {
        const books = db.prepare(`
            SELECT b.id, b.title, b.author, b.publisher, b.price, b.desc,
                   b.description_url, b.thumbnail, b.video_thumbnail,
                   ub.purchased_at,
                   CASE WHEN ubr.id IS NOT NULL THEN 1 ELSE 0 END as is_read,
                   ubr.first_read_at, ubr.last_read_at, COALESCE(ubr.read_count, 0) as read_count
            FROM books b
            INNER JOIN user_books ub ON b.id = ub.book_id
            LEFT JOIN user_book_reads ubr ON ub.user_id = ubr.user_id AND ub.book_id = ubr.book_id
            WHERE ub.user_id = ?
            ORDER BY ub.purchased_at DESC
        `).all(req.user.id);
        res.json(books);
    } catch (err) {
        console.error('내 서재 도서 목록 조회 에러:', err);
        res.status(500).json({ error: '내 서재 도서 목록 조회 실패' });
    }
});

// 🌟 사용자별 특정 도서 열람 기록 헬퍼 함수
function recordBookRead(userId, bookId) {
    if (!userId || !bookId) return;
    try {
        db.prepare(`
            INSERT INTO user_book_reads (user_id, book_id, first_read_at, last_read_at, read_count)
            VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
            ON CONFLICT(user_id, book_id) DO UPDATE SET
                last_read_at = CURRENT_TIMESTAMP,
                read_count = read_count + 1
        `).run(userId, bookId);
    } catch (err) {
        console.error('도서 열람 이력 기록 오류:', err);
    }
}

// 3-1. 구매 도서 열람 시작 기록 API (클라이언트 캐시 열람 시에도 열람 이력 보장)
app.post('/api/books/:id/read', requireBookOwnership, (req, res) => {
    const bookId = req.params.id;
    try {
        recordBookRead(req.user.id, bookId);
        res.json({ success: true, is_read: 1 });
    } catch (err) {
        console.error('도서 열람 기록 실패:', err);
        res.status(500).json({ error: '도서 열람 상태 기록 실패' });
    }
});

// 4. 원본 EPUB 다운로드 스트림 중계 API (소장 권한 검증 미들웨어 필수 적용)
// CDN 또는 로컬 저장소의 실제 파일 주소를 보호하며, 미구매자의 원본 요청을 원천 차단
app.get('/api/books/:id/download', requireBookOwnership, (req, res) => {
    const bookId = req.params.id;
    try {
        const book = db.prepare('SELECT id, title, epub_url FROM books WHERE id = ?').get(bookId);
        if (!book) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });

        const fullPath = resolveBookFile(book.epub_url);
        if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
            return res.status(404).json({ error: '도서 원본 파일이 서버 스토리지에 존재하지 않습니다.' });
        }

        // 구매 도서 원본 다운로드 스트리밍 시 열람 이력 자동 기록
        recordBookRead(req.user.id, bookId);

        const stat = fs.statSync(fullPath);
        res.writeHead(200, {
            'Content-Type': 'application/epub+zip',
            'Content-Length': stat.size,
            'Content-Disposition': `inline; filename="${encodeURIComponent(book.title)}.epub"`,
            'Cache-Control': 'private, no-store, no-cache, must-revalidate',
            'Pragma': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'X-Stream-Source': 'protected-relay'
        });

        // 원본 주소를 은닉한 채 다운로드 스트림 중계
        const readStream = fs.createReadStream(fullPath);
        readStream.pipe(res);
    } catch (err) {
        console.error('원본 도서 다운로드 스트리밍 실패:', err);
        res.status(500).json({ error: '도서 스트리밍 전송 실패' });
    }
});

// Only an explicitly curated, separate excerpt EPUB is available to anonymous visitors.
app.get('/api/books/:id/preview', (req, res) => {
    const { id: bookId } = req.params;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) return res.status(404).json({ error: '미리보기를 찾을 수 없습니다.' });
    try {
        const book = db.prepare('SELECT title, preview_epub_url FROM books WHERE id = ? AND is_active = 1').get(bookId);
        const allowedPaths = [
            `assets/books/${bookId}/public_preview.epub`,
            `assets/books/${bookId}/preview.epub`
        ];
        if (!book || !allowedPaths.includes(book.preview_epub_url)) {
            return res.status(404).json({ error: '공개용으로 등록된 미리보기가 없습니다.' });
        }
        const fullPath = resolveBookFile(book.preview_epub_url);
        if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
            return res.status(404).json({ error: '미리보기 파일을 찾을 수 없습니다.' });
        }
        const stat = fs.statSync(fullPath);
        res.writeHead(200, {
            'Content-Type': 'application/epub+zip',
            'Content-Length': stat.size,
            'Content-Disposition': `inline; filename="preview_${bookId}.epub"`,
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff'
        });
        fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
        console.error('미리보기 스트리밍 실패:', err);
        res.status(500).json({ error: '미리보기 전송에 실패했습니다.' });
    }
});

// 6. 하위 호환용 스트리밍 라우트 (/api/books/:id/epub)
app.get('/api/books/:id/epub', optionalAuthenticateToken, (req, res) => {
    const bookId = req.params.id;
    let isPurchased = false;
    if (req.user && req.user.id) {
        const owned = db.prepare('SELECT id FROM user_books WHERE user_id = ? AND book_id = ?').get(req.user.id, bookId);
        if (owned) isPurchased = true;
    }

    if (isPurchased) {
        // 구매자는 download 핸들러로 전달
        return res.redirect(307, `/api/books/${bookId}/download`);
    } else {
        // 미구매자는 preview 핸들러로 전달
        return res.redirect(307, `/api/books/${bookId}/preview`);
    }
});

// 7. 도서 페이지별 따라그리기(커브 스트로크) JSON 조회 및 저장 API
function getDrawingFilePath(bookId, userId, create = false) {
    if (typeof bookId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) throw new Error('Invalid book id');
    const exists = db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId);
    if (!exists) return null;
    const dirPath = path.join(UPLOAD_ROOT, bookId, 'drawings');
    if (create) ensurePrivateDirectory(dirPath);
    return path.join(dirPath, `user_${Number(userId)}.json`);
}

app.get('/api/books/:id/drawings', authenticateToken, (req, res) => {
    const bookId = req.params.id;
    try {
        const filePath = getDrawingFilePath(bookId, req.user.id);
        if (!filePath) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });
        if (!fs.existsSync(filePath)) {
            return res.json({ bookId, pages: {} });
        }
        const raw = fs.readFileSync(filePath, 'utf-8');
        const data = JSON.parse(raw);
        res.json({
            bookId,
            pages: data.pages || {},
            updatedAt: data.updatedAt || null
        });
    } catch (err) {
        console.error('그리기 JSON 로드 실패:', err);
        res.status(500).json({ error: '그리기 데이터를 불러오지 못했습니다.' });
    }
});

app.post('/api/books/:id/drawings', authenticateToken, (req, res) => {
    const bookId = req.params.id;
    const { pageIndex, strokes, pages } = req.body || {};

    try {
        const filePath = getDrawingFilePath(bookId, req.user.id, true);
        if (!filePath) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });
        let existing = { bookId, pages: {}, updatedAt: null };
        if (fs.existsSync(filePath)) {
            try {
                existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                if (!existing.pages || typeof existing.pages !== 'object') {
                    existing.pages = {};
                }
            } catch {
                existing = { bookId, pages: {}, updatedAt: null };
            }
        }

        if (pages && typeof pages === 'object' && !Array.isArray(pages) && Object.keys(pages).length <= 500) {
            for (const [k, v] of Object.entries(pages)) {
                if (/^\d{1,4}$/.test(k) && Array.isArray(v) && v.length <= 2000) {
                    existing.pages[String(k)] = v;
                }
            }
        } else if (Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < 5000 && Array.isArray(strokes) && strokes.length <= 2000) {
            existing.pages[String(pageIndex)] = strokes;
        } else {
            return res.status(400).json({ error: '유효한 그리기 데이터(pageIndex/strokes 또는 pages)가 필요합니다.' });
        }

        existing.updatedAt = new Date().toISOString();
        const serialized = JSON.stringify(existing);
        if (Buffer.byteLength(serialized) > 256 * 1024) return res.status(413).json({ error: '그리기 데이터가 너무 큽니다.' });
        const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(tempPath, serialized, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
        if (process.platform !== 'win32') fs.chmodSync(tempPath, 0o600);
        fs.renameSync(tempPath, filePath);

        res.json({
            message: '그리기 데이터가 저장되었습니다.',
            bookId,
            pages: existing.pages,
            updatedAt: existing.updatedAt
        });
    } catch (err) {
        console.error('그리기 JSON 저장 실패:', err);
        res.status(500).json({ error: '그리기 데이터 저장에 실패했습니다.' });
    }
});

// -------------------------------------------------------------
// [결제 API - PortOne V2 연동 및 사후 검증]
// -------------------------------------------------------------
app.post('/api/payments/complete', authenticateToken, async (req, res) => {
    const { paymentId, bookId } = req.body;
    if (typeof paymentId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(paymentId) || typeof bookId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) {
        return res.status(400).json({ error: '결제 식별자(paymentId)와 도서 식별자(bookId)가 필요합니다.' });
    }

    try {
        // 도서 가격 정보 조회
        const book = db.prepare('SELECT id, title, price FROM books WHERE id = ? AND is_active = 1').get(bookId);
        if (!book) return res.status(404).json({ error: '결제 대상 도서를 찾을 수 없습니다.' });

        const bookPrice = Number(book.price);
        if (!Number.isSafeInteger(bookPrice) || bookPrice < 0) return res.status(400).json({ error: '도서 가격을 확인해 주세요.' });
        if (bookPrice > 0 && /^(free_|manual_grant_)/.test(paymentId)) return res.sendStatus(400);
        let verifiedPayment = null;

        if (bookPrice <= 0) {
            // 무료(0원) 도서는 포트원 결제 검증 없이 즉시 무료 지급 처리
            verifiedPayment = {
                id: paymentId,
                status: 'PAID',
                amount: { total: 0 },
                method: { type: 'FREE' }
            };
        } else if (PORTONE_API_SECRET && PORTONE_API_SECRET !== 'your_portone_v2_api_secret_here') {
            // PortOne V2 API Secret이 설정된 경우 REST API를 통해 결제 무결성 교차 검증
            const portOneRes = await fetch(`https://api.portone.io/payments/${encodeURIComponent(paymentId)}`, {
                method: 'GET',
                signal: AbortSignal.timeout(8000),
                headers: {
                    'Authorization': `PortOne ${PORTONE_API_SECRET}`,
                    'Content-Type': 'application/json'
                }
            });

            if (!portOneRes.ok) {
                console.error('포트원 결제 조회 실패 (HTTP %s)', portOneRes.status);
                return res.status(400).json({ error: '포트원 결제 내역 조회에 실패했습니다.' });
            }

            verifiedPayment = await portOneRes.json();

            // 1. 결제 상태 검증 (PAID 여부)
            if (verifiedPayment.id !== paymentId || verifiedPayment.status !== 'PAID') {
                return res.status(400).json({ error: `결제가 완료되지 않았습니다. 상태: ${verifiedPayment.status}` });
            }

            if (verifiedPayment.currency !== 'KRW') {
                return res.status(400).json({ error: 'KRW 결제만 처리할 수 있습니다.' });
            }
            if (!PORTONE_STORE_ID || verifiedPayment.storeId !== PORTONE_STORE_ID) {
                return res.status(400).json({ error: '결제 상점이 일치하지 않습니다.' });
            }

            // 2. 결제 금액 무결성 검증 (위변조 방어)
            const paidAmount = verifiedPayment.amount ? Number(verifiedPayment.amount.total) : null;
            if (paidAmount !== bookPrice) {
                console.error(`결제 금액 불일치 위변조 의심: 요청가격 ${bookPrice}, 실제결제 ${paidAmount}`);
                return res.status(400).json({ error: '결제 금액이 도서 정가와 일치하지 않습니다.' });
            }
        } else {
            return res.status(503).json({ error: '결제 검증을 사용할 수 없습니다.' });
        }

        // 트랜잭션 기록: 결제 내역 저장 및 내 서재 도서 소장 권한 지급
        const amount = verifiedPayment.amount?.total ?? bookPrice;
        const payMethod = verifiedPayment.method?.type || (bookPrice <= 0 ? 'FREE' : 'CARD');

        db.exec('BEGIN IMMEDIATE');
        try {
        const existingPayment = db.prepare('SELECT payment_id, user_id, book_id, amount, status FROM payments WHERE payment_id = ?').get(paymentId);
        if (existingPayment && (existingPayment.user_id !== req.user.id || existingPayment.book_id !== bookId || existingPayment.amount !== amount || existingPayment.status !== 'PAID')) {
            throw new Error('PAYMENT_ID_CONFLICT');
        }
        const ownership = db.prepare('SELECT payment_id FROM user_books WHERE user_id = ? AND book_id = ?').get(req.user.id, bookId);
        if (existingPayment || ownership) {
            db.exec('ROLLBACK');
            if (existingPayment && ownership?.payment_id === paymentId) return res.json({ success: true, paymentId, bookId });
            return res.status(409).json({ error: '이미 소장했거나 처리된 주문입니다. 중복 결제 시 고객센터에 문의해 주세요.' });
        }
        if (bookPrice > 0) {
            let customData;
            try { customData = typeof verifiedPayment.customData === 'string' ? JSON.parse(verifiedPayment.customData) : verifiedPayment.customData; } catch {}
            if (!customData || String(customData.userId) !== String(req.user.id) || String(customData.bookId) !== bookId) {
                throw new Error('PAYMENT_ORDER_MISMATCH');
            }
        }
        db.prepare(`
            INSERT INTO payments (payment_id, user_id, book_id, amount, currency, status, pay_method, raw_data)
            VALUES (?, ?, ?, ?, 'KRW', 'PAID', ?, ?)
            ON CONFLICT(payment_id) DO NOTHING
        `).run(paymentId, req.user.id, bookId, amount, payMethod, JSON.stringify({ id: paymentId, status: verifiedPayment.status, amount, payMethod }));

        db.prepare(`
            INSERT INTO user_books (user_id, book_id, payment_id, purchased_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id, book_id) DO UPDATE SET
                payment_id = excluded.payment_id,
                purchased_at = CURRENT_TIMESTAMP
        `).run(req.user.id, bookId, paymentId);

        // 재구매 시 이전 열람 기록 초기화하여 신규 미열람 상태로 시작
        db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?')
            .run(req.user.id, bookId);
        db.exec('COMMIT');
        } catch (txError) {
            db.exec('ROLLBACK');
            if (txError.message === 'PAYMENT_ID_CONFLICT') return res.status(409).json({ error: '이미 다른 거래에 사용된 결제 식별자입니다.' });
            if (txError.message === 'PAYMENT_ORDER_MISMATCH') return res.status(400).json({ error: '결제 주문 정보가 일치하지 않습니다.' });
            throw txError;
        }

        res.json({
            success: true,
            message: `'${book.title}' 결제 검증 완료 및 내 서재 지급이 완료되었습니다.`,
            paymentId,
            bookId
        });
    } catch (err) {
        console.error('결제 검증 오류:', err);
        res.status(500).json({ error: '결제 검증 처리 중 서버 오류가 발생했습니다.' });
    }
});

// 🌟 PortOne V2 결제 취소 연동 및 DB 환불 공통 헬퍼
async function cancelPortOnePaymentIfNeeded(paymentId, amount, reason) {
    if (Number(amount) > 0) {
        if (!paymentId || !PORTONE_API_SECRET) throw Error('결제 취소 설정을 확인해 주세요.');
        const cancelRes = await fetch(`https://api.portone.io/payments/${encodeURIComponent(paymentId)}/cancel`, {
            method: 'POST',
            signal: AbortSignal.timeout(8000),
            headers: {
                'Authorization': `PortOne ${PORTONE_API_SECRET}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ reason: reason || '도서 환불 요청' })
        });
        if (!cancelRes.ok) {
            const errText = await cancelRes.text();
            throw new Error(`포트원 결제 취소 API 실패: ${errText}`);
        }
        const verifyRes = await fetch(`https://api.portone.io/payments/${encodeURIComponent(paymentId)}`, {
            method: 'GET',
            signal: AbortSignal.timeout(8000),
            headers: { 'Authorization': `PortOne ${PORTONE_API_SECRET}` }
        });
        if (!verifyRes.ok) throw new Error('포트원 환불 상태를 다시 확인하지 못했습니다.');
        const cancelled = await verifyRes.json();
        if (cancelled.id !== paymentId || cancelled.storeId !== PORTONE_STORE_ID || cancelled.status !== 'CANCELLED') {
            throw new Error(`포트원 환불이 확인되지 않았습니다: ${cancelled.status}`);
        }
    }
}

// 🌟 사용자 직접 환불 API (user_book_reads 테이블 검사 -> 미열람 시 즉시 환불 처리)
app.post('/api/payments/refund', authenticateToken, async (req, res) => {
    const { bookId } = req.body;
    if (!bookId) {
        return res.status(400).json({ error: '환불할 도서 식별자(bookId)가 필요합니다.' });
    }

    try {
        const userBook = db.prepare(`
            SELECT ub.*, b.title, b.price
            FROM user_books ub
            LEFT JOIN books b ON ub.book_id = b.id
            WHERE ub.user_id = ? AND ub.book_id = ?
        `).get(req.user.id, bookId);

        if (!userBook) {
            return res.status(404).json({ error: '소장 중인 도서 내역을 찾을 수 없습니다.' });
        }

        // 열람 확인과 환불 잠금 등록을 한 DB 트랜잭션에서 수행한다.
        db.exec('BEGIN IMMEDIATE');
        try {
            const readRecord = db.prepare(`SELECT id, first_read_at FROM user_book_reads WHERE user_id = ? AND book_id = ?`)
                .get(req.user.id, bookId);
            if (readRecord) {
                db.exec('ROLLBACK');
                return res.status(400).json({
                    error: '이미 열람한 도서는 직접 환불할 수 없습니다. 기타 사유로 환불을 원하시는 경우 출판사(고객센터)로 전화 문의해 주세요.',
                    isRead: true,
                    firstReadAt: readRecord.first_read_at
                });
            }
            const locked = db.prepare('INSERT OR IGNORE INTO refund_locks (user_id, book_id) VALUES (?, ?)').run(req.user.id, bookId);
            if (locked.changes === 0) {
                db.exec('ROLLBACK');
                return res.status(409).json({ error: '이미 환불 처리가 진행 중입니다.' });
            }
            db.exec('COMMIT');
        } catch (lockError) {
            try { db.exec('ROLLBACK'); } catch {}
            throw lockError;
        }

        // 2. 미열람 상태 확인 완료 -> 결제 내역 조회 및 즉시 환불 처리
        const payment = userBook.payment_id
            ? db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(userBook.payment_id)
            : db.prepare("SELECT * FROM payments WHERE user_id = ? AND book_id = ? AND status = 'PAID' ORDER BY created_at DESC LIMIT 1").get(req.user.id, bookId);

        try {
            if (payment && payment.status === 'PAID') {
                await cancelPortOnePaymentIfNeeded(payment.payment_id, payment.amount, '구매자 미열람 직접 환불');
            }
            db.exec('BEGIN IMMEDIATE');
            if (payment && payment.status === 'PAID') {
                db.prepare("UPDATE payments SET status = 'CANCELLED' WHERE id = ? AND status = 'PAID'").run(payment.id);
            }
            db.prepare('DELETE FROM user_books WHERE user_id = ? AND book_id = ?').run(req.user.id, bookId);
            db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?').run(req.user.id, bookId);
            db.prepare('DELETE FROM refund_locks WHERE user_id = ? AND book_id = ?').run(req.user.id, bookId);
            db.exec('COMMIT');
        } catch (refundError) {
            try { db.exec('ROLLBACK'); } catch {}
            // 외부 취소 요청 결과가 불명확할 수 있어 권한을 잠근 상태로 남겨 수동 대사를 유도한다.
            throw refundError;
        }

        res.json({
            success: true,
            message: `'${userBook.title || bookId}' 도서가 미열람 확인되어 즉시 환불 처리되었습니다.`,
            bookId
        });
    } catch (err) {
        console.error('사용자 도서 환불 처리 에러:', err);
        console.error('환불 처리 실패:', err.message);
        res.status(500).json({ error: '환불 처리 중 서버 오류가 발생했습니다.' });
    }
});

// 내 결제 영수증/내역 조회
app.get('/api/payments/my', authenticateToken, (req, res) => {
    try {
        const payments = db.prepare(`
            SELECT p.*, b.title as book_title, b.thumbnail
            FROM payments p
            LEFT JOIN books b ON p.book_id = b.id
            WHERE p.user_id = ?
            ORDER BY p.created_at DESC
        `).all(req.user.id);
        res.json(payments);
    } catch (err) {
        res.status(500).json({ error: '결제 내역 조회 오류' });
    }
});

// -------------------------------------------------------------
// [통계 및 방문 분석 API]
// -------------------------------------------------------------
app.post('/api/analytics/visit', (req, res) => {
    res.json({ success: true });
});
app.post('/api/analytics/duration', (req, res) => {
    res.json({ success: true });
});

// -------------------------------------------------------------
// [관리자 API] 1. 인증 및 세션
// -------------------------------------------------------------
app.post('/api/admin/login', async (req, res) => {
    const { loginId, password } = req.body;
    if (typeof loginId !== 'string' || typeof password !== 'string' || loginId.length > 100 || password.length > 256 || !loginId || !password) return res.status(400).json({ error: '아이디와 비밀번호를 입력해 주세요.' });

    try {
        const normalizedLoginId = loginId.trim().toLowerCase();
        const loginKey = accountLoginKey('admin', normalizedLoginId);
        if (isAccountLoginBlocked(loginKey)) return res.status(429).json({ error: '관리자 로그인 시도가 잠시 제한되었습니다.' });
        const admin = db.prepare('SELECT * FROM admins WHERE login_id = ?').get(normalizedLoginId);
        if (!admin) {
            recordFailedAccountLogin(loginKey);
            return res.status(401).json({ error: '관리자 계정 정보가 일치하지 않습니다.' });
        }

        const isValid = await verifyPassword(password, admin.salt, admin.password_hash);
        if (!isValid) {
            recordFailedAccountLogin(loginKey);
            return res.status(401).json({ error: '관리자 계정 정보가 일치하지 않습니다.' });
        }

        clearAccountLoginFailures(loginKey);
        const token = generateToken({ id: admin.id, loginId: admin.login_id, name: admin.name, role: 'admin', authVersion: admin.auth_version }, 8 * 3600);
        setSessionCookie(res, ADMIN_COOKIE, token, 8 * 3600);
        res.json({ success: true, admin: { id: admin.id, loginId: admin.login_id, name: admin.name } });
    } catch (err) {
        res.status(500).json({ error: '관리자 로그인 처리 중 서버 오류' });
    }
});

app.get('/api/admin/me', authenticateAdmin, (req, res) => {
    res.json({ id: req.admin.id, loginId: req.admin.loginId, name: req.admin.name });
});

app.get('/api/admin/refund-locks', authenticateAdmin, (req, res) => {
    try {
        const locks = db.prepare(`
            SELECT rl.user_id, rl.book_id, rl.started_at, u.email,
                   b.title, p.payment_id, p.status AS payment_status
            FROM refund_locks rl
            LEFT JOIN users u ON u.id = rl.user_id
            LEFT JOIN books b ON b.id = rl.book_id
            LEFT JOIN user_books ub ON ub.user_id = rl.user_id AND ub.book_id = rl.book_id
            LEFT JOIN payments p ON p.payment_id = ub.payment_id
            ORDER BY rl.started_at ASC
        `).all();
        res.json(locks);
    } catch {
        res.status(500).json({ error: '환불 대기 상태 조회에 실패했습니다.' });
    }
});

app.post('/api/admin/refund-locks/:userId/:bookId/reconcile', authenticateAdmin, async (req, res) => {
    const { userId, bookId } = req.params;
    try {
        const lock = db.prepare('SELECT 1 FROM refund_locks WHERE user_id = ? AND book_id = ?').get(userId, bookId);
        if (!lock) return res.status(404).json({ error: '환불 대기 상태를 찾을 수 없습니다.' });
        const payment = db.prepare(`
            SELECT p.* FROM payments p JOIN user_books ub ON ub.payment_id = p.payment_id
            WHERE ub.user_id = ? AND ub.book_id = ?
        `).get(userId, bookId);
        const entitlement = db.prepare('SELECT payment_id FROM user_books WHERE user_id = ? AND book_id = ?').get(userId, bookId);
        const localOnlyPaymentId = payment?.payment_id || entitlement?.payment_id || '';
        if (payment?.amount === 0 || (!payment && localOnlyPaymentId.startsWith('manual_grant_'))) {
            db.prepare('DELETE FROM refund_locks WHERE user_id = ? AND book_id = ?').run(userId, bookId);
            return res.json({ success: true, paymentStatus: 'LOCAL_ONLY' });
        }
        if (!payment || !PORTONE_API_SECRET) {
            return res.status(409).json({ error: '결제 상태를 확인할 수 없어 자동 복구할 수 없습니다.' });
        }
        const verifyRes = await fetch(`https://api.portone.io/payments/${encodeURIComponent(payment.payment_id)}`, {
            method: 'GET',
            signal: AbortSignal.timeout(8000),
            headers: { 'Authorization': `PortOne ${PORTONE_API_SECRET}` }
        });
        if (!verifyRes.ok) return res.status(503).json({ error: '포트원 결제 상태를 확인할 수 없습니다.' });
        const verified = await verifyRes.json();
        if (verified.id !== payment.payment_id || verified.storeId !== PORTONE_STORE_ID || !['PAID', 'CANCELLED'].includes(verified.status)) {
            return res.status(409).json({ error: '결제 상태가 확정되지 않아 환불 잠금을 유지합니다.' });
        }

        db.exec('BEGIN IMMEDIATE');
        if (verified.status === 'CANCELLED') {
            db.prepare("UPDATE payments SET status = 'CANCELLED' WHERE payment_id = ?").run(payment.payment_id);
            db.prepare('DELETE FROM user_books WHERE user_id = ? AND book_id = ?').run(userId, bookId);
            db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?').run(userId, bookId);
        }
        db.prepare('DELETE FROM refund_locks WHERE user_id = ? AND book_id = ?').run(userId, bookId);
        db.exec('COMMIT');
        res.json({ success: true, paymentStatus: verified.status });
    } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        console.error('환불 대기 상태 복구 실패:', err.message);
        res.status(500).json({ error: '환불 대기 상태 복구에 실패했습니다.' });
    }
});

app.post('/api/admin/logout', (req, res) => {
    clearSessionCookie(res, ADMIN_COOKIE);
    res.json({ success: true });
});

app.post('/api/admin/change-password', authenticateAdmin, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || newPassword.length < 12 || newPassword.length > 256) {
        return res.status(400).json({ error: '새 비밀번호는 12자 이상이어야 합니다.' });
    }

    try {
        const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
        const isValid = await verifyPassword(currentPassword, admin.salt, admin.password_hash);
        if (!isValid) return res.status(400).json({ error: '현재 비밀번호가 일치하지 않습니다.' });

        const { salt, hash } = await hashPassword(newPassword);
        db.prepare('UPDATE admins SET password_hash = ?, salt = ?, auth_version = auth_version + 1 WHERE id = ?').run(hash, salt, req.admin.id);
        res.json({ success: true, message: '비밀번호가 성공적으로 변경되었습니다.' });
    } catch (err) {
        res.status(500).json({ error: '비밀번호 변경 처리 실패' });
    }
});

// -------------------------------------------------------------
// [관리자 API] 2. 도서 관리 (JSZip 자동 가공 파이프라인 단일 버전 유지)
// -------------------------------------------------------------
app.post('/api/admin/books', authenticateAdmin, limitConcurrentBookUploads, (req, res) => {
    const uploadRequestId = crypto.randomUUID();
    const uploadId = uploadRequestId.slice(0, 12);
    req.uploadRequestId = uploadRequestId;
    const uploadStartedAt = Date.now();
    let uploadStage = 'multipart';
    console.info(`[book-upload:${uploadId}] started`, JSON.stringify({
        contentLength: req.get('content-length') || null
    }));
    uploadBookFiles(req, res, async (err) => {
        let permissionFailure = false;
        if (req.files) {
            for (const uploaded of Object.values(req.files).flat()) {
                if (process.platform !== 'win32') {
                    try { fs.chmodSync(uploaded.path, 0o600); } catch (permissionError) {
                        permissionFailure = true;
                        console.error(`[book-upload:${uploadId}] failed`, JSON.stringify({
                            stage: 'file-permissions', code: permissionError.code || null,
                            message: permissionError.message, stack: permissionError.stack
                        }));
                    }
                }
            }
        }
        if (permissionFailure) {
            cleanupUploadStage(req);
            return res.status(500).json({ error: '업로드 파일 접근 권한을 안전하게 설정하지 못했습니다.', requestId: uploadId });
        }
        if (err) {
            console.error(`[book-upload:${uploadId}] failed`, JSON.stringify({
                stage: 'multipart', code: err.code || null, field: err.field || null,
                message: err.message, stack: err.stack
            }));
            cleanupUploadStage(req);
            cleanupEmptyBookDirectory(req.body?.id);
            return res.status(400).json({ error: '업로드 파일이 제한을 초과했거나 형식이 올바르지 않습니다.', requestId: uploadId });
        }

        const fieldSizeLimits = {
            epub_file: 250 * 1024 * 1024,
            preview_epub_file: 50 * 1024 * 1024,
            video_thumbnail: 50 * 1024 * 1024,
            desc_file: 2 * 1024 * 1024
        };
        const oversizedFile = Object.entries(req.files || {})
            .flatMap(([field, uploadedFiles]) => uploadedFiles.map((file) => ({ field, file })))
            .find(({ field, file }) => file.size > fieldSizeLimits[field]);
        if (oversizedFile) {
            console.warn(`[book-upload:${uploadId}] rejected`, JSON.stringify({
                stage: 'file-size-validation', field: oversizedFile.field,
                bytes: oversizedFile.file.size, maxBytes: fieldSizeLimits[oversizedFile.field]
            }));
            cleanupUploadStage(req);
            cleanupEmptyBookDirectory(req.body?.id);
            return res.status(413).json({ error: '첨부 파일이 허용된 크기를 초과했습니다.', requestId: uploadId });
        }

        const { id, title, author, publisher, price, original_price, desc } = req.body;
        const bookId = id || `book_${Date.now()}`;

        if (typeof bookId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(bookId) || !title || !author || !validPrice(price)) {
            console.warn(`[book-upload:${uploadId}] rejected`, JSON.stringify({
                stage: 'request-validation', hasId: !!bookId, hasTitle: !!title, hasAuthor: !!author
            }));
            cleanupUploadStage(req);
            cleanupEmptyBookDirectory(bookId);
            return res.status(400).json({ error: '도서 식별자, 제목, 저자와 판매가(0 이상의 정수)를 확인해 주세요.', requestId: uploadId });
        }

        const files = req.files || {};
        const epubFileObj = files['epub_file'] ? files['epub_file'][0] : null;
        const previewFileObj = files['preview_epub_file'] ? files['preview_epub_file'][0] : null;

        if (!epubFileObj) {
            console.warn(`[book-upload:${uploadId}] rejected`, JSON.stringify({
                stage: 'request-validation', bookId, reason: 'missing-original-epub'
            }));
            cleanupUploadStage(req);
            cleanupEmptyBookDirectory(bookId);
            return res.status(400).json({ error: '원본 EPUB 파일이 필요합니다.', requestId: uploadId });
        }

        const bookDir = path.join(UPLOAD_ROOT, bookId);
        const stagingDir = req.uploadStageDir;
        let thumbnailRel = `assets/books/${bookId}/thumbnail.jpg`;
        const videoRel = files['video_thumbnail'] ? `assets/books/${bookId}/${files['video_thumbnail'][0].filename}` : null;
        const descRel = files['desc_file'] ? `assets/books/${bookId}/${files['desc_file'][0].filename}` : null;
        let epubRel = `assets/books/${bookId}/book.epub`;
        let previewRel = previewFileObj || epubFileObj ? `assets/books/${bookId}/public_preview.epub` : null;
        let originalEpubBuffer = null;
        let createdBookDirectory = false;
        const processed = { originalBytes: 0, previewBytes: 0, epubEntries: 0, expandedBytes: 0 };

        try {
            if (previewFileObj) {
                uploadStage = 'preview-validation';
                const previewStat = fs.statSync(previewFileObj.path);
                processed.previewBytes = previewStat.size;
                if (previewStat.size > 50 * 1024 * 1024) throw new Error('공개 미리보기는 50MB 이하만 업로드할 수 있습니다.');
                const previewBuffer = fs.readFileSync(previewFileObj.path);
                if (epubFileObj) {
                    originalEpubBuffer = fs.readFileSync(epubFileObj.path);
                    const originalHash = crypto.createHash('sha256').update(originalEpubBuffer).digest('hex');
                    const previewHash = crypto.createHash('sha256').update(previewBuffer).digest('hex');
                    if (originalHash === previewHash) throw new Error('원본과 동일한 파일은 공개 미리보기로 등록할 수 없습니다.');
                }
                const previewZip = await JSZip.loadAsync(previewBuffer, { createFolders: false });
                const previewEntries = Object.values(previewZip.files).filter((entry) => !entry.dir);
                const previewExpandedSize = previewEntries.reduce((sum, entry) => sum + (entry._data?.uncompressedSize || 0), 0);
                processed.previewEntries = previewEntries.length;
                const unsafePreviewEntry = previewEntries.some((entry) => {
                    const uncompressedSize = entry._data?.uncompressedSize || 0;
                    const compressedSize = entry._data?.compressedSize || 0;
                    return uncompressedSize > 20 * 1024 * 1024 ||
                        (uncompressedSize > 1024 * 1024 && (!compressedSize || uncompressedSize / compressedSize > 200));
                });
                if (previewEntries.length > 1000 || previewExpandedSize > 50 * 1024 * 1024 || unsafePreviewEntry) {
                    throw new Error('공개 미리보기 EPUB의 내부 파일 크기 제한을 초과했습니다.');
                }
                const mimetypeFile = previewZip.file('mimetype');
                if (!mimetypeFile || await mimetypeFile.async('string') !== 'application/epub+zip' || !previewZip.file('META-INF/container.xml')) {
                    throw new Error('유효한 EPUB 형식의 공개 미리보기 파일을 선택해 주세요.');
                }
            }

            // 원본 EPUB 업로드 시 제한된 크기의 표지 이미지 추출
            if (epubFileObj) {
                uploadStage = 'original-epub-parse';
                const epubBuffer = originalEpubBuffer || fs.readFileSync(epubFileObj.path);
                processed.originalBytes = epubBuffer.length;
                if (epubBuffer.length > 250 * 1024 * 1024) throw new Error('업로드 파일 크기 제한을 초과했습니다.');
                const zip = await JSZip.loadAsync(epubBuffer, { createFolders: false });
                processed.epubEntries = Object.keys(zip.files).length;
                if (processed.epubEntries > 5000) throw new Error('EPUB 내부 파일 수 제한을 초과했습니다.');
                const expandedSize = Object.values(zip.files).reduce((sum, entry) => sum + (entry._data?.uncompressedSize || 0), 0);
                processed.expandedBytes = expandedSize;
                if (expandedSize > 150 * 1024 * 1024) throw new Error('EPUB 압축 해제 크기 제한을 초과했습니다.');

                const imagePaths = Object.keys(zip.files)
                    .filter((p) => !zip.files[p].dir && /\.(jpg|jpeg|png|webp)$/i.test(p))
                    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

                if (imagePaths.length === 0) {
                    throw new Error('EPUB 내부에 이미지 파일이 존재하지 않습니다.');
                }
                if ((zip.file(imagePaths[0])?._data?.uncompressedSize || 0) > 20 * 1024 * 1024) {
                    throw new Error('표지 이미지 크기 제한을 초과했습니다.');
                }

                // 1. 표지 자동 생성 (첫 장), private staging directory에 먼저 생성
                uploadStage = 'cover-extraction';
                const firstImageBuffer = await zip.file(imagePaths[0]).async('nodebuffer');
                fs.writeFileSync(path.join(stagingDir, 'thumbnail.jpg'), firstImageBuffer, { mode: 0o600 });

                // Preview contains only the first five page images, with no source EPUB documents.
                if (!previewFileObj) {
                    uploadStage = 'preview-generation';
                    const generatedPreview = await createImagePreviewEpub(zip, imagePaths, title, author);
                    const previewPath = path.join(stagingDir, 'public_preview.epub');
                    fs.writeFileSync(previewPath, generatedPreview.buffer, { mode: 0o600 });
                    if (process.platform !== 'win32') fs.chmodSync(previewPath, 0o600);
                    processed.previewBytes = generatedPreview.buffer.length;
                    processed.previewPages = generatedPreview.pages;
                    processed.previewVisiblePages = generatedPreview.visiblePages;
                    processed.previewExpandedBytes = generatedPreview.expandedBytes;
                }

            }

            uploadStage = 'asset-commit';
            if (stagingDir && fs.existsSync(stagingDir)) {
                const bookDirectoryExisted = fs.existsSync(bookDir);
                ensurePrivateDirectory(bookDir);
                createdBookDirectory = !bookDirectoryExisted;
                for (const filename of fs.readdirSync(stagingDir)) {
                    const sourcePath = path.join(stagingDir, filename);
                    const destinationPath = path.join(bookDir, filename);
                    if (!fs.statSync(sourcePath).isFile()) continue;
                    try {
                        fs.renameSync(sourcePath, destinationPath);
                    } catch (moveError) {
                        if (moveError.code !== 'EXDEV') throw moveError;
                        fs.copyFileSync(sourcePath, destinationPath);
                        if (process.platform !== 'win32') fs.chmodSync(destinationPath, 0o600);
                        fs.unlinkSync(sourcePath);
                    }
                    if (process.platform !== 'win32') fs.chmodSync(destinationPath, 0o600);
                }
            }

            uploadStage = 'database-save';
            db.prepare(`
                INSERT INTO books (id, title, author, publisher, price, original_price, desc, description_url, thumbnail, video_thumbnail, epub_url, preview_epub_url)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title=excluded.title, author=excluded.author, publisher=excluded.publisher,
                    price=excluded.price, original_price=excluded.original_price, desc=excluded.desc,
                    description_url=COALESCE(excluded.description_url, books.description_url),
                    thumbnail=excluded.thumbnail,
                    video_thumbnail=COALESCE(excluded.video_thumbnail, books.video_thumbnail),
                    epub_url=excluded.epub_url,
                    preview_epub_url=excluded.preview_epub_url
            `).run(
                bookId, title, author, publisher || '', Number(price) || 0,
                original_price ? Number(original_price) : null, desc || '', descRel,
                thumbnailRel, videoRel, epubRel, previewRel
            );

            cleanupUploadStage(req);

            console.info(`[book-upload:${uploadId}] completed`, JSON.stringify({
                bookId, ...processed, durationMs: Date.now() - uploadStartedAt
            }));

            res.json({
                success: true,
                message: previewFileObj
                    ? '도서 등록 및 공개용 별도 미리보기 파일 등록이 완료되었습니다.'
                    : epubFileObj
                        ? '첫 5개 이미지와 마지막 이미지를 공개하고 중간 페이지는 흰 페이지로 채운 미리보기를 생성했습니다.'
                        : '도서 정보가 업데이트되었습니다.',
                bookId,
                requestId: uploadId
            });
        } catch (processErr) {
            console.error(`[book-upload:${uploadId}] failed`, JSON.stringify({
                stage: uploadStage, bookId, code: processErr.code || null,
                message: processErr.message, stack: processErr.stack,
                ...processed, durationMs: Date.now() - uploadStartedAt
            }));
            cleanupUploadStage(req);
            if (createdBookDirectory) {
                try { fs.rmSync(bookDir, { recursive: true, force: true }); }
                catch (cleanupError) { console.warn('Failed upload directory cleanup failed:', cleanupError.message); }
            } else {
                cleanupEmptyBookDirectory(bookId);
            }
            res.status(500).json({ error: 'EPUB 가공 처리 중 서버 오류가 발생했습니다.', requestId: uploadId });
        }
    });
});

app.get('/api/admin/books', authenticateAdmin, (req, res) => {
    try {
        const books = db.prepare('SELECT * FROM books ORDER BY created_at DESC').all();
        res.json(books);
    } catch (err) {
        res.status(500).json({ error: '도서 목록 조회 중 데이터베이스 오류' });
    }
});

app.patch('/api/admin/books/:id/toggle', authenticateAdmin, (req, res) => {
    try {
        const book = db.prepare('SELECT is_active FROM books WHERE id = ?').get(req.params.id);
        if (!book) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });
        const nextState = book.is_active === 1 ? 0 : 1;
        db.prepare('UPDATE books SET is_active = ? WHERE id = ?').run(nextState, req.params.id);
        res.json({ success: true, is_active: nextState });
    } catch (err) {
        res.status(500).json({ error: '상태 변경 오류' });
    }
});

// 🌟 도서 메타데이터(제목, 저자, 출판사, 가격, 설명) 수정 API (손상/복구된 도서 정상화 지원)
app.put('/api/admin/books/:id', authenticateAdmin, (req, res) => {
    const { title, author, publisher, price, original_price, desc } = req.body;
    const bookId = req.params.id;

    if (!title || !author || !validPrice(price)) {
        return res.status(400).json({ error: '제목, 저자와 판매가(0 이상의 정수)를 확인해 주세요.' });
    }

    try {
        const book = db.prepare('SELECT id FROM books WHERE id = ?').get(bookId);
        if (!book) return res.status(404).json({ error: '도서를 찾을 수 없습니다.' });

        db.prepare(`
            UPDATE books
            SET title = ?, author = ?, publisher = ?, price = ?, original_price = ?, desc = ?
            WHERE id = ?
        `).run(
            title,
            author,
            publisher || '',
            Number(price) || 0,
            original_price ? Number(original_price) : null,
            desc || '',
            bookId
        );

        res.json({ success: true, message: '도서 정보가 성공적으로 수정되었습니다.', bookId });
    } catch (err) {
        console.error('도서 정보 수정 실패:', err.message);
        res.status(500).json({ error: '도서 정보 수정 중 서버 오류가 발생했습니다.' });
    }
});

// 🌟 디스크 스토리지 파일 동기화/복구 수동 트리거 API
app.post('/api/admin/books/sync-fs', authenticateAdmin, (req, res) => {
    try {
        const recovered = restoreOrphanedBooks(db);
        res.json({
            success: true,
            message: recovered.length > 0
                ? `${recovered.length}건의 도서가 스토리지(/assets/books)로부터 복구되었습니다.`
                : '스토리지에 추가로 복구할 누락 도서가 없습니다.',
            recovered
        });
    } catch (err) {
        console.error('스토리지 동기화 실패:', err.message);
        res.status(500).json({ error: '스토리지 도서 동기화에 실패했습니다.' });
    }
});

app.delete('/api/admin/books/:id', authenticateAdmin, (req, res) => {
    try {
        const bookId = req.params.id;
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(bookId)) return res.status(400).json({ error: '잘못된 도서 식별자입니다.' });
        const bookDir = path.resolve(UPLOAD_ROOT, bookId);
        if (!bookDir.startsWith(path.resolve(UPLOAD_ROOT) + path.sep)) return res.status(400).json({ error: '잘못된 도서 경로입니다.' });
        db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
        if (fs.existsSync(bookDir)) fs.rmSync(bookDir, { recursive: true, force: true });
        res.json({ success: true, message: '도서가 삭제되었습니다.' });
    } catch (err) {
        res.status(500).json({ error: '도서 삭제 처리 실패' });
    }
});

// -------------------------------------------------------------
// [관리자 API] 3. 결제 내역 조회
// -------------------------------------------------------------
app.get('/api/admin/payments', authenticateAdmin, (req, res) => {
    try {
        const payments = db.prepare(`
            SELECT p.*, u.email as user_email, b.title as book_title,
                   CASE WHEN ubr.id IS NOT NULL THEN 1 ELSE 0 END as is_read,
                   ubr.first_read_at, COALESCE(ubr.read_count, 0) as read_count,
                   CASE WHEN ub.id IS NOT NULL THEN 1 ELSE 0 END as is_owned
            FROM payments p
            LEFT JOIN users u ON p.user_id = u.id
            LEFT JOIN books b ON p.book_id = b.id
            LEFT JOIN user_book_reads ubr ON p.user_id = ubr.user_id AND p.book_id = ubr.book_id
            LEFT JOIN user_books ub ON p.user_id = ub.user_id AND p.book_id = ub.book_id
            ORDER BY p.created_at DESC
            LIMIT 200
        `).all();
        res.json(payments);
    } catch (err) {
        res.status(500).json({ error: '결제 내역 조회 오류' });
    }
});

// -------------------------------------------------------------
// [관리자 API] 4. 회원 관리 및 서재 수동 지급/회수/환불
// -------------------------------------------------------------
app.get('/api/admin/users', authenticateAdmin, (req, res) => {
    try {
        const users = db.prepare(`
            SELECT u.id, u.email, u.name, u.is_active, u.created_at,
                   COUNT(ub.id) as owned_book_count
            FROM users u
            LEFT JOIN user_books ub ON u.id = ub.user_id
            GROUP BY u.id
            ORDER BY u.created_at DESC
        `).all();
        res.json(users);
    } catch (err) {
        res.status(500).json({ error: '회원 목록 조회 오류' });
    }
});

app.get('/api/admin/users/:userId/books', authenticateAdmin, (req, res) => {
    try {
        const books = db.prepare(`
            SELECT b.id, b.title, b.author, b.price,
                   ub.purchased_at, ub.payment_id,
                   p.amount as paid_amount, p.pay_method, p.status as payment_status,
                   CASE WHEN ubr.id IS NOT NULL THEN 1 ELSE 0 END as is_read,
                   ubr.first_read_at, ubr.last_read_at, COALESCE(ubr.read_count, 0) as read_count
            FROM books b
            INNER JOIN user_books ub ON b.id = ub.book_id
            LEFT JOIN payments p ON ub.payment_id = p.payment_id
            LEFT JOIN user_book_reads ubr ON ub.user_id = ubr.user_id AND ub.book_id = ubr.book_id
            WHERE ub.user_id = ?
            ORDER BY ub.purchased_at DESC
        `).all(req.params.userId);
        res.json(books);
    } catch (err) {
        res.status(500).json({ error: '사용자 소장 도서 조회 오류' });
    }
});

app.post('/api/admin/users/:userId/books', authenticateAdmin, (req, res) => {
    const { bookId } = req.body;
    try {
        db.prepare('INSERT OR IGNORE INTO user_books (user_id, book_id, payment_id) VALUES (?, ?, ?)')
            .run(req.params.userId, bookId, `manual_grant_${Date.now()}`);
        db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?')
            .run(req.params.userId, bookId);
        res.json({ success: true, message: '도서가 수동 지급되었습니다.' });
    } catch (err) {
        res.status(500).json({ error: '도서 수동 지급 실패' });
    }
});

// 🌟 관리자 직권 도서 환불 처리 API (출판사/고객센터 유선 환불 요청 등 열람 여부 무관 환불 지원)
app.post('/api/admin/users/:userId/books/:bookId/refund', authenticateAdmin, async (req, res) => {
    const { userId, bookId } = req.params;
    const { reason } = req.body || {};

    try {
        const userBook = db.prepare(`
            SELECT ub.*, b.title
            FROM user_books ub
            LEFT JOIN books b ON ub.book_id = b.id
            WHERE ub.user_id = ? AND ub.book_id = ?
        `).get(userId, bookId);

        const payment = userBook?.payment_id
            ? db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(userBook.payment_id)
            : db.prepare("SELECT * FROM payments WHERE user_id = ? AND book_id = ? AND status = 'PAID' ORDER BY created_at DESC LIMIT 1").get(userId, bookId);

        if (!userBook && !payment) {
            return res.status(404).json({ error: '해당 사용자의 도서 구매/소장 내역을 찾을 수 없습니다.' });
        }

        const lock = db.prepare('INSERT OR IGNORE INTO refund_locks (user_id, book_id) VALUES (?, ?)').run(userId, bookId);
        if (lock.changes === 0) return res.status(409).json({ error: '이미 환불 처리가 진행 중입니다.' });

        if (payment && payment.status === 'PAID') {
            await cancelPortOnePaymentIfNeeded(
                payment.payment_id,
                payment.amount,
                reason || '관리자 직권 환불 처리 (고객센터/출판사 문의)'
            );
        }

        db.exec('BEGIN IMMEDIATE');
        if (payment && payment.status === 'PAID') {
            db.prepare("UPDATE payments SET status = 'CANCELLED' WHERE id = ? AND status = 'PAID'").run(payment.id);
        }
        db.prepare('DELETE FROM user_books WHERE user_id = ? AND book_id = ?').run(userId, bookId);
        db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?').run(userId, bookId);
        db.prepare('DELETE FROM refund_locks WHERE user_id = ? AND book_id = ?').run(userId, bookId);
        db.exec('COMMIT');

        res.json({
            success: true,
            message: `'${userBook?.title || bookId}' 도서의 환불 및 서재 회수 처리가 완료되었습니다.`
        });
    } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        console.error('관리자 도서 환불 처리 오류:', err);
        console.error('관리자 환불 처리 실패:', err.message);
        res.status(500).json({ error: '관리자 환불 처리 중 서버 오류가 발생했습니다.' });
    }
});

app.delete('/api/admin/users/:userId/books/:bookId', authenticateAdmin, (req, res) => {
    try {
        db.prepare('DELETE FROM user_books WHERE user_id = ? AND book_id = ?')
            .run(req.params.userId, req.params.bookId);
        db.prepare('DELETE FROM user_book_reads WHERE user_id = ? AND book_id = ?')
            .run(req.params.userId, req.params.bookId);
        res.json({ success: true, message: '도서가 회수되었습니다.' });
    } catch (err) {
        res.status(500).json({ error: '도서 회수 실패' });
    }
});

// -------------------------------------------------------------
// [관리자 API] 5. 통계 요약
// -------------------------------------------------------------
app.get('/api/admin/stats', authenticateAdmin, (req, res) => {
    try {
        const totalSales = db.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE status = 'PAID'").get().total;
        const totalUsers = db.prepare("SELECT COUNT(id) as count FROM users").get().count;
        const totalBooks = db.prepare("SELECT COUNT(id) as count FROM books").get().count;
        const recentPayments = db.prepare("SELECT COUNT(id) as count FROM payments WHERE created_at >= date('now', '-7 days')").get().count;
        res.json({ totalSales, totalUsers, totalBooks, recentPayments });
    } catch (err) {
        res.status(500).json({ error: '통계 집계 오류' });
    }
});

if (isProduction) {
    app.get('/admin', (req, res) => res.sendFile(path.join(buildRoot, 'admin.html')));
    app.use(express.static(buildRoot, { redirect: false }));
}

app.use((err, req, res, next) => {
    console.error('Unhandled request error:', err.message);
    if (res.headersSent) return next(err);
    res.status(err.status === 413 ? 413 : 400).json({ error: '요청을 처리할 수 없습니다.' });
});

const HOST = process.env.HOST || (isProduction ? '127.0.0.1' : '0.0.0.0');
app.listen(PORT, HOST, () => {
    console.log(`🚀 서버 구동 완료: ${HOST}:${PORT}`);
});
