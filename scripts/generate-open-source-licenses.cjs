const fs = require('node:fs');
const path = require('node:path');

const repositoryRoot = path.resolve(__dirname, '..');
const lockfiles = ['package-lock.json', 'server/package-lock.json'];
const packages = new Map();
const notices = new Map();

for (const relativeLockfile of lockfiles) {
    const lockfilePath = path.join(repositoryRoot, relativeLockfile);
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    const packageRoot = path.dirname(lockfilePath);

    for (const [lockKey, lockEntry] of Object.entries(lockfile.packages || {})) {
        if (!lockKey.includes('node_modules/')) continue;

        const packagePath = path.join(packageRoot, lockKey);
        const packageJsonPath = path.join(packagePath, 'package.json');
        let metadata = lockEntry;
        if (fs.existsSync(packageJsonPath)) {
            try {
                metadata = { ...JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')), ...lockEntry };
            } catch {
                // Keep lockfile metadata if an installed package manifest is malformed.
            }
        }

        const name = metadata.name || lockKey.slice(lockKey.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const version = metadata.version || lockEntry.version || '버전 정보 없음';
        const legacyLicenses = Array.isArray(metadata.licenses)
            ? metadata.licenses.map((entry) => entry.type).filter(Boolean)
            : [];
        const licenseFile = fs.existsSync(packagePath)
            ? fs.readdirSync(packagePath).find((filename) => /^(license|copying)(\.|$)/i.test(filename))
            : null;
        const licenseText = licenseFile
            ? fs.readFileSync(path.join(packagePath, licenseFile), 'utf8').slice(0, 2000)
            : '';
        const inferredLicense = /^Apache License\s*\n\s*Version 2\.0/i.test(licenseText)
            ? 'Apache-2.0'
            : /Permission is hereby granted[\s\S]*?The above copyright notice and this permission notice/i.test(licenseText)
                ? 'MIT'
                : /The MIT License/i.test(licenseText)
                    ? 'MIT'
                    : '';
        // Older assert-plus releases omitted license metadata and did not ship a LICENSE file.
        // Its upstream repository identifies the project license as MIT.
        const reviewedLicense = name === 'assert-plus' ? 'MIT' : '';
        const license = typeof metadata.license === 'string'
            ? metadata.license
            : metadata.license?.type || [...new Set(legacyLicenses)].join(' OR ') || inferredLicense || reviewedLicense || '라이선스 확인 필요';
        const id = `${name}@${version} (${license})`;
        const sources = packages.get(id) || new Set();
        sources.add(relativeLockfile);
        packages.set(id, sources);
        if (fs.existsSync(packagePath)) {
            for (const entry of fs.readdirSync(packagePath, { withFileTypes: true })) {
                if (!entry.isFile() || !/^(license|copying|notice)(?:$|[.-](?:txt|md|apache|mit|bsd).*)/i.test(entry.name)) continue;
                const body = fs.readFileSync(path.join(packagePath, entry.name), 'utf8').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
                if (!body) continue;
                if (!notices.has(body)) notices.set(body, new Set());
                notices.get(body).add(id);
            }
        }
    }
}

const sortedPackages = [...packages.entries()].sort(([a], [b]) => a.localeCompare(b));
const lines = [
    '오픈소스 소프트웨어 라이선스 고지',
    `생성일: ${new Date().toISOString().slice(0, 10)}`,
    '',
    '이 서비스는 다음 npm 패키지를 사용합니다. package.json/package-lock.json과 설치된 패키지 메타데이터를 기준으로 생성했으며, 오래된 패키지는 함께 제공된 LICENSE 파일에서 식별자를 보완했습니다.',
    '직접 의존성, 전이 의존성, 개발 의존성을 포함합니다. 설치된 패키지에서 수집한 라이선스 및 고지문을 아래에 수록합니다.',
    '“라이선스 확인 필요”로 표시된 패키지는 해당 배포물의 라이선스 고지를 별도로 확인해야 합니다.',
    '',
    `패키지·버전·라이선스 항목: ${sortedPackages.length}개`,
    ''
];

for (const [id, sources] of sortedPackages) {
    lines.push(`- ${id} | ${[...sources].sort().join(', ')}`);
}

for (const [body, ids] of notices) lines.push('', [...ids].sort().join(', '), '', body);
const outputPath = path.join(repositoryRoot, 'static/documents/open-source-licenses.txt');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`Generated ${sortedPackages.length} license entries at ${path.relative(repositoryRoot, outputPath)}`);
