import { build, loadEnv } from 'vite';
import release from '../server/release.js';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { parse } from 'dotenv';

const browser = loadEnv('production', process.cwd(), 'VITE_');
const server = { ...(existsSync('server/.env') ? parse(readFileSync('server/.env')) : {}), ...process.env };
release.checkDocuments('static');
release.checkServer(server);
release.required(browser, ['VITE_PORTONE_STORE_ID', 'VITE_PORTONE_CHANNEL_KEY']);
if (browser.VITE_PORTONE_STORE_ID !== server.PORTONE_STORE_ID) throw Error('PortOne 상점 ID가 서로 다릅니다.');
process.env.NODE_ENV = 'production';
await build({ mode: 'production' });
writeFileSync('build/.release.json', JSON.stringify({ storeId: browser.VITE_PORTONE_STORE_ID, origin: server.PUBLIC_ORIGIN }));
