// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08: 定期ジョブの次回時刻を、Node の bullmq 5.61.0（cron-parser）と
// bullmq-official（croner）で比べる。Redis は使わない。
//
//   (cd ../interop-rust && cargo build --release) && node cron-compare.mjs
//
// pattern は packages/backend/src/core/QueueService.ts の REPEATABLE_SYSTEM_JOB_DEF から読む。
// どちらも、SDK がスケジューラーで使う関数（getNextMillis / next_cron_millis）をそのまま呼ぶ。
// 結果は cron-compare-results.json。
//
// 比べるもの（タイムゾーンごと）:
//   explicit  両方に同じ tz を渡す
//   implicit  どちらにも tz を渡さず、Node のプロセスの TZ だけを変える（いまの Engawa の呼び方）

import { execFile, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const ZONES = ['UTC', 'Asia/Tokyo', 'Europe/Berlin', 'America/New_York', 'America/Santiago', 'Australia/Lord_Howe'];
const YEAR = 2027;
const RUST_BIN = fileURLToPath(new URL('../interop-rust/target/release/poc-queue-interop', import.meta.url));
const MIN = 60_000;

function loadJobs() {
	const src = readFileSync(new URL('../../../backend/src/core/QueueService.ts', import.meta.url), 'utf8');
	const def = src.match(/REPEATABLE_SYSTEM_JOB_DEF[^=]*= \[([\s\S]*?)\n\}\];/)?.[1];
	const jobs = [...(def ?? '').matchAll(/name: '([^']+)',[\s\S]*?pattern: '([^']+)'/g)].map(m => ({ name: m[1], pattern: m[2] }));
	if (jobs.length === 0) throw new Error('REPEATABLE_SYSTEM_JOB_DEF not found');
	return jobs;
}

// その年に UTC との差が変わる時刻（1分単位）
function transitions(tz) {
	const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
	const offset = ms => fmt.formatToParts(ms).find(p => p.type === 'timeZoneName').value;
	const found = [];
	for (let t = Date.UTC(YEAR, 0, 1); t < Date.UTC(YEAR + 1, 0, 1); t += 60 * MIN) {
		if (offset(t) === offset(t + 60 * MIN)) continue;
		let [lo, hi] = [t, t + 60 * MIN];
		while (hi - lo > MIN) {
			const mid = lo + Math.floor((hi - lo) / MIN / 2) * MIN;
			if (offset(mid) === offset(lo)) lo = mid; else hi = mid;
		}
		found.push(hi);
	}
	return found;
}

// 基準時刻: 1年を約5時間おき（分・秒がずれていく間隔）、切り替えの前後26時間を10分おき、前後90分を1分おき
// （それぞれ、ちょうどと30.5秒）。cron-parser が1回0.1〜1.7msかかるので、全体が1分ほどで終わる数にしている
function references(tz) {
	const refs = new Set();
	for (let t = Date.UTC(YEAR, 0, 1); t < Date.UTC(YEAR + 1, 0, 1); t += 301 * MIN + 7_123) refs.add(t);
	for (const c of transitions(tz)) {
		for (const [range, step] of [[26 * 60, 10], [90, 1]]) {
			for (let t = c - range * MIN; t <= c + range * MIN; t += step * MIN) refs.add(t).add(t + 30_500);
		}
	}
	return [...refs].sort((a, b) => a - b);
}

function rust(lines) {
	return new Promise((resolve, reject) => {
		const p = spawn(RUST_BIN, ['cron'], { stdio: ['pipe', 'pipe', 'inherit'] });
		const out = [];
		p.stdout.on('data', d => out.push(d));
		p.on('error', reject);
		p.on('close', code => code === 0 ? resolve(Buffer.concat(out).toString().trimEnd().split('\n')) : reject(new Error(`exit ${code}`)));
		p.stdin.end(lines.join('\n') + '\n');
	});
}

// 1つのタイムゾーン × 呼び方を比べる（子プロセスで動く。implicit では TZ が変えてある）
async function compare(tz, mode) {
	const { getNextMillis } = await import('bullmq');
	const patterns = [...new Set(loadJobs().map(j => j.pattern))];
	const refs = references(tz);
	const rows = patterns.flatMap(pattern => refs.map(ref => ({ pattern, ref })));
	const theirs = await rust(rows.map(r => `${mode === 'explicit' ? tz : '-'}\t${r.pattern}\t${r.ref}`));
	if (theirs.length !== rows.length) throw new Error(`rust returned ${theirs.length} lines for ${rows.length}`);
	const result = Object.fromEntries(patterns.map(p => [p, { compared: 0, mismatched: 0, examples: [] }]));
	const lastPair = {};
	rows.forEach(({ pattern, ref }, i) => {
		const node = String(getNextMillis(ref, mode === 'explicit' ? { pattern, tz } : { pattern }) ?? 'undefined');
		const r = result[pattern];
		r.compared++;
		if (node === theirs[i]) return;
		r.mismatched++;
		// 同じ組の不一致は1つだけ例に残す
		const pair = `${node}/${theirs[i]}`;
		if (lastPair[pattern] === pair) return;
		lastPair[pattern] = pair;
		const iso = v => /^\d+$/.test(v) ? new Date(Number(v)).toISOString() : v;
		if (r.examples.length < 6) r.examples.push({ ref: iso(String(ref)), node: iso(node), rust: iso(theirs[i]) });
	});
	return { tz, mode, transitions: transitions(tz).map(t => new Date(t).toISOString()), result };
}

if (process.argv[2] === '--child') {
	process.stdout.write(JSON.stringify(await compare(process.argv[3], process.argv[4])));
} else {
	const tasks = ZONES.flatMap(tz => ['explicit', 'implicit'].map(mode => ({ tz, mode })));
	const results = [];
	const run = async () => {
		for (let t; (t = tasks.shift());) {
			const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--child', t.tz, t.mode], {
				env: { ...process.env, TZ: t.mode === 'implicit' ? t.tz : 'UTC' },
				maxBuffer: 1 << 26,
			});
			results.push(JSON.parse(stdout));
		}
	};
	await Promise.all(Array.from({ length: 4 }, run));
	results.sort((a, b) => a.mode.localeCompare(b.mode) || ZONES.indexOf(a.tz) - ZONES.indexOf(b.tz));
	writeFileSync('cron-compare-results.json', JSON.stringify({ date: new Date().toISOString(), node: process.version, year: YEAR, jobs: loadJobs(), results }, null, '\t'));
	for (const r of results) {
		console.log(`${r.mode} ${r.tz} (transitions: ${r.transitions.join(', ') || 'none'})`);
		for (const [p, v] of Object.entries(r.result)) {
			console.log(`  ${p.padEnd(13)} ${v.mismatched}/${v.compared} differ`);
			if (r.mode === 'explicit') for (const e of v.examples) console.log(`      ref ${e.ref}  node ${e.node}  rust ${e.rust}`);
		}
	}
}
