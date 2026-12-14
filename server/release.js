const fs = require('node:fs');
const path = require('node:path');

function required(env, keys) {
    for (const key of keys) {
        const value = env[key]?.trim();
        if (!value || /^(replace-|your[-_])|\.example(?:$|\/)/i.test(value)) throw Error(`운영 설정 필요 — ${key}`);
    }
}

function checkServer(env) {
    required(env, ['JWT_SECRET', 'PUBLIC_ORIGIN', 'PORTONE_STORE_ID', 'PORTONE_API_SECRET', 'TRUST_PROXY_HOPS']);
    if (env.NODE_ENV !== 'production' || Buffer.byteLength(env.JWT_SECRET) < 32 ||
        !/^https:\/\//.test(env.PUBLIC_ORIGIN) || new URL(env.PUBLIC_ORIGIN).origin !== env.PUBLIC_ORIGIN ||
        !/^[1-5]$/.test(env.TRUST_PROXY_HOPS)) throw Error('서버 운영 환경 설정을 확인하세요.');
    if (env.ADMIN_LOGIN_ID || env.ADMIN_PASSWORD) {
        required(env, ['ADMIN_LOGIN_ID','ADMIN_PASSWORD']);
        if (env.ADMIN_PASSWORD.length < 16 || env.ADMIN_PASSWORD.length > 256) throw Error('관리자 비밀번호는 16~256자여야 합니다.');
    }
}

function checkDocuments(root) {
    for (const file of ['business-info', 'privacy-policy', 'terms', 'open-source-licenses']) {
        const body = fs.readFileSync(path.join(root, 'documents', file + '.txt'), 'utf8');
        if (!body.trim() || /\[입력[^\]]*\]/.test(body)) throw Error(`공개 문서 입력 필요 — ${file}.txt`);
    }
}
module.exports = { checkDocuments, checkServer, required };
