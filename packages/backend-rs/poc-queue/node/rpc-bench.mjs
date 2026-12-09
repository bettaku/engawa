// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08（c18）: 内部RPC（Unix socket上のHTTP/JSON）の往復の費用を、deliver と同じ並列 128 で測る。
// 同じジョブを「Node の processor 内で待つだけ（local）」と「Rust に RPC で頼む（rpc）」で処理し、
// 差を RPC の上乗せとみなす。結果は rpc-bench-results.json と標準出力。
//
// 実行（Redis を起動し、../rust-worker を cargo build --release したあと）:
//   node rpc-bench.mjs
//
// 環境変数: BENCH_JOBS（1回のジョブ数、既定 3000）、BENCH_RUNS（各条件の回数、既定 5）、
// BENCH_CONCURRENCY（既定 128）、BENCH_WORK_MS（カンマ区切り、既定 0,50）。
// rust-worker は POC_QUIET=1 で起動し、要求ごとのログを出さない。

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import BullMQ from 'bullmq';

const { Queue, Worker } = BullMQ;
const HERE = fileURLToPath(new URL('.', import.meta.url));
const SOCK = process.env.POC_SOCK ?? '/tmp/engawa-poc-bench.sock';
process.env.POC_SOCK = SOCK; // rpc.mjs は読み込み時に POC_SOCK を見る
const { rpcPostJob, rpcHealth } = await import('./rpc.mjs');

const RUST_BIN = process.env.BENCH_RUST_BIN ?? `${HERE}../rust-worker/target/release/poc-queue-worker`;
const connection = {
	host: process.env.POC_REDIS_HOST ?? '127.0.0.1',
	port: Number(process.env.POC_REDIS_PORT ?? 56312),
};
const PREFIX = 'engawapoc';
const QUEUE = 'bench';
const JOBS = Number(process.env.BENCH_JOBS ?? 3000);
const RUNS = Number(process.env.BENCH_RUNS ?? 5);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 128);
const WORK_MS = (process.env.BENCH_WORK_MS ?? '0,50').split(',').map(Number);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stats(xs) {
	const s = [...xs].sort((a, b) => a - b);
	const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
	const mean = s.reduce((a, b) => a + b, 0) / s.length;
	const r = (v) => Math.round(v * 100) / 100;
	return { n: s.length, mean: r(mean), p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s.at(-1)) };
}

async function runOnce(mode, workMs, concurrency, jobs) {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	await queue.obliterate({ force: true }).catch(() => {});
	for (let i = 0; i < jobs; i += 1000) {
		const n = Math.min(1000, jobs - i);
		await queue.addBulk(Array.from({ length: n }, (_, k) => ({
			name: 'bench',
			data: { operationId: `${mode}-${workMs}-${Date.now()}-${i + k}`, workMs },
			opts: { removeOnComplete: true, removeOnFail: true },
		})));
	}

	const procMs = [];
	const rpcMs = [];
	let done = 0;
	let failed = 0;
	let resolveAll;
	const all = new Promise((r) => { resolveAll = r; });

	const processor = mode === 'local'
		? async (job) => {
			const t0 = performance.now();
			await sleep(job.data.workMs);
			procMs.push(performance.now() - t0);
		}
		: async (job) => {
			const t0 = performance.now();
			const res = await rpcPostJob({
				operationId: job.data.operationId,
				workMs: job.data.workMs,
				dedup: false,
				timeoutMs: 30000,
				traceId: job.id,
			});
			const t1 = performance.now();
			if (res.status !== 200) throw new Error(`rpc status=${res.status}`);
			rpcMs.push(t1 - t0);
			procMs.push(t1 - t0);
		};

	const t0 = performance.now();
	const worker = new Worker(QUEUE, processor, { connection, prefix: PREFIX, concurrency, autorun: false });
	worker.on('completed', () => { if (++done + failed === jobs) resolveAll(); });
	worker.on('failed', () => { if (done + ++failed === jobs) resolveAll(); });
	worker.run();
	await all;
	const wallMs = performance.now() - t0;
	await worker.close();
	await queue.close();

	return {
		mode,
		workMs,
		concurrency,
		jobs,
		failed,
		wallMs: Math.round(wallMs),
		jobsPerSec: Math.round((jobs / wallMs) * 1000),
		processor: stats(procMs),
		rpc: rpcMs.length > 0 ? stats(rpcMs) : null,
	};
}

async function main() {
	const rust = spawn(RUST_BIN, [], { env: { ...process.env, POC_SOCK: SOCK, POC_QUIET: '1' }, stdio: ['ignore', 'ignore', 'inherit'] });
	try {
		for (let i = 0; ; i++) {
			const h = await rpcHealth().catch(() => null);
			if (h?.status === 200) break;
			if (i > 50) throw new Error('rust-worker が起動しない');
			await sleep(100);
		}

		const results = [];
		const log = (r) => {
			results.push(r);
			console.log(`${r.mode.padEnd(5)} work=${r.workMs}ms c=${r.concurrency} jobs=${r.jobs} wall=${r.wallMs}ms ${r.jobsPerSec}/s proc p50=${r.processor.p50} p95=${r.processor.p95} p99=${r.processor.p99}${r.rpc ? ` rpc p50=${r.rpc.p50} p99=${r.rpc.p99}` : ''} failed=${r.failed}`);
		};

		// 暖機（結果に入れない）
		await runOnce('rpc', 0, CONCURRENCY, 500);
		await runOnce('local', 0, CONCURRENCY, 500);

		// 1件ずつ（concurrency 1）の往復。S1 と比べるための値
		for (let run = 0; run < RUNS; run++) log({ run, ...(await runOnce('rpc', 0, 1, 300)) });

		// 並列 128。local と rpc を交互に回して、時間によるぶれを両方に同じように載せる
		for (const workMs of WORK_MS) {
			for (let run = 0; run < RUNS; run++) {
				log({ run, ...(await runOnce('local', workMs, CONCURRENCY, JOBS)) });
				log({ run, ...(await runOnce('rpc', workMs, CONCURRENCY, JOBS)) });
			}
		}

		writeFileSync(`${HERE}rpc-bench-results.json`, JSON.stringify({
			ranAt: new Date().toISOString(),
			node: process.version,
			bullmq: JSON.parse(readFileSync(`${HERE}node_modules/bullmq/package.json`, 'utf8')).version,
			host: { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model },
			socket: SOCK,
			results,
		}, null, 2));
		console.log('rpc-bench-results.json に書きました');
	} finally {
		rust.kill('SIGTERM');
	}
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
