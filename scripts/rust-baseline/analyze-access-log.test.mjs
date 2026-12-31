// SPDX-License-Identifier: AGPL-3.0-only
// node --test scripts/rust-baseline/analyze-access-log.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./analyze-access-log.mjs', import.meta.url));
const NODE = '127.0.0.1:3000';
const RUST = '127.0.0.1:3001';

function analyze(t, lines, format) {
	const dir = mkdtempSync(join(tmpdir(), 'analyze-access-log-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, 'access.log');
	writeFileSync(log, `${lines.join('\n')}\n`);
	const stdout = execFileSync(process.execPath, [SCRIPT, '--format', format, '--out', join(dir, 'out'), log], { encoding: 'utf8' });
	return { stdout, read: (name) => readFileSync(join(dir, 'out', name), 'utf8') };
}

// contrib/request-splitting/nginx-http.conf の log_format engawa_split と同じ並び
const line = ({ request = 'GET /api/emojis', status = 200, impl = 'rust', via = 'split', anon = 1, upstream = RUST, us = '200', urt = '0.001', rt = '0.010' }) =>
	`- [31/Dec/2026:22:41:26 +0000] "${request}" ${status} 15 impl=${impl} via=${via} anon=${anon} upstream="${upstream}" us="${us}" urt=${urt} rt=${rt} rid=63d02b79377d82f0793d3f4a4cb7d4bd`;

const node = { impl: 'node', upstream: NODE };
const splitLines = [
	line({ ...node, via: 'baseline', rt: '0.020' }),
	line({ ...node, via: 'baseline', rt: '0.020' }),
	line({ ...node, via: 'baseline', anon: 0, rt: '5.000' }), // 認証つき。匿名の基準に混ぜない
	line({}),
	line({ status: 500, us: '500' }),
	line({ status: 502, us: '502' }), // Rust版だけを試して失敗した
	line({ status: 499, us: '-', urt: '-' }),
	line({ ...node, upstream: `${RUST}, ${NODE}`, us: '502, 200', urt: '0.000, 0.001' }),
	line({ ...node }),
	line({ ...node, via: 'ready' }),
	line({ ...node, via: 'gate', anon: 0 }),
	line({ request: 'POST /api/ping', anon: 0 }),
];

test('engawa_split は通った道ごとに件数を分ける', (t) => {
	const { stdout, read } = analyze(t, splitLines, 'engawa_split');
	assert.match(stdout, /lines=12 unparsed=0/);
	const counts = Object.fromEntries(read('split.csv').trim().split('\n').slice(1).map(l => l.split(',')).map(c => [c.slice(0, 4).join(' '), Number(c[4])]));
	assert.deepEqual(counts, {
		'GET /api/emojis 1 rust': 4,
		'GET /api/emojis 1 backup': 1,
		'GET /api/emojis 1 ejected': 1,
		'GET /api/emojis 1 not-ready': 1,
		'GET /api/emojis 1 baseline': 2,
		'GET /api/emojis 0 baseline': 1,
		'GET /api/emojis 0 gate': 1,
		'POST /api/ping 0 rust': 1,
	});
});

test('engawa_split の比較は、匿名GET同士で、Node版へ戻った分も切り替え後に含める', (t) => {
	const { read } = analyze(t, splitLines, 'engawa_split');
	const { comparison } = JSON.parse(read('split.json'));
	const anon = comparison.find(c => c.route === '/api/emojis' && c.anon);
	assert.equal(anon.baseline.count, 2);
	assert.ok(Math.abs(anon.baseline.p99 - 20) < 1, `baseline p99=${anon.baseline.p99}`);
	assert.equal(anon.switched.count, 7);
	assert.equal(anon.rust.count, 4);
	assert.equal(anon.rust.rate5xx, 2 / 4);
	assert.equal(anon.rust.rate499, 1 / 4);
	assert.equal(anon.rust.rate4xx, 0);
	assert.ok(Math.abs(anon.fallbackRate - 3 / 7) < 1e-9);
	// 基準のない経路も出す
	const ping = comparison.find(c => c.route === '/api/ping');
	assert.equal(ping.baseline, null);
	assert.equal(ping.rust.count, 1);
});

test('engawa_split は、ほかの形式の行を数えずに unparsed にする', (t) => {
	const { stdout } = analyze(t, [...splitLines, '- - - [31/Dec/2026:22:41:26 +0000] "GET / HTTP/2.0" 200 15 "-" "-" 0.010'], 'engawa_split');
	assert.match(stdout, /lines=12 unparsed=1/);
});

test('combined の集計は変わらない', (t) => {
	const { read } = analyze(t, [
		'- - - [31/Dec/2026:22:41:26 +0000] "GET /api/emojis HTTP/2.0" 200 15 "-" "-" 0.010',
		'- - - [31/Dec/2026:22:41:27 +0900] "GET /api/emojis?i=x HTTP/2.0" 500 15 "-" "-" 0.010',
	], 'combined');
	const rows = read('routes.csv').trim().split('\n').slice(1).map(l => l.split(','));
	assert.deepEqual(Object.fromEntries(rows.map(r => [r[1], [r[2], r[6]]])), { '/api/emojis': ['1', '0'], '/api/emojis (i=)': ['1', '1'] });
	assert.equal(JSON.parse(read('overview.json')).from, '2026-12-31T13:41:27.000Z');
});
