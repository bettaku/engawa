// SPDX-License-Identifier: AGPL-3.0-only
// .work/out（生成した要求の記録）を、fixture（../<software>/requests.json・actor.json）に変換する
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const SOURCES = {
	mastodon: { software: 'Mastodon', version: '5.0.4', image: 'ghcr.io/mastodon/mastodon:v5.0.4@sha256:43636fa58e4a441c44ad99aa2366de73f970b01517c69f1a32f8664d9067b526', receiver: 'engawa.example' },
	misskey: { software: 'Misskey', version: '2026.12.1', image: 'misskey/misskey:2026.12.1@sha256:298bf930aa2dda37a44f940adb991c605f13cfb3fc0dcd57933ad2182dd94409', receiver: 'engawa.example' },
	engawa: { software: 'Engawa', version: process.env.ENGAWA_COMMIT ?? '9695934b3e', image: null, receiver: 'peer.example' },
};
const name = process.argv[2];
const out = new URL(`../${name}/`, import.meta.url);
const work = new URL('.work/out/', import.meta.url);
const pairs = raw => Array.from({ length: raw.length / 2 }, (_, i) => [raw[i * 2], raw[i * 2 + 1]]);

const seen = new Map();
const requests = readFileSync(new URL('captured.ndjson', work), 'utf8').split('\n').filter(x => x).map(x => JSON.parse(x))
	// 名前を付ける前の準備の要求と、署名のない要求（favicon や nodeinfo の取得など）は入れない
	.filter(r => r.id != null && r.rawHeaders.some(h => h.toLowerCase() === 'signature'))
	.map(r => {
		const n = (seen.get(r.id) ?? 0) + 1;
		seen.set(r.id, n);
		return { id: n === 1 ? r.id : `${r.id}#${n}`, method: r.method, url: r.url, headers: pairs(r.rawHeaders), body: r.body, answered: r.answered };
	});

mkdirSync(out, { recursive: true });
const write = (file, data) => writeFileSync(new URL(file, out), `${JSON.stringify(data, null, '\t')}\n`);
write('requests.json', { source: SOURCES[name], now: '2027-01-01T00:00:00.000Z', key: name, requests });
write('actor.json', JSON.parse(readFileSync(new URL('actor.json', work), 'utf8')));
console.log(`${name}: ${requests.length} requests`);
