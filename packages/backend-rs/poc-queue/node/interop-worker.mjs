// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08（c18）: bullmq 5.61.0 の worker を子プロセスで動かす。interop-rust の `worker` と同じ
// 処理・同じイベントの出力（1行1件の JSON）にして、interop.mjs から入れ替えて使う。
// 標準入力が閉じたら close() して終わる。SIGKILL の試験では親が殺す。
//
// ジョブの data: sleepMs（処理時間）、failTimes（attemptsMade がこれより小さい間は失敗）、
// unrecoverable（true なら UnrecoverableError）。

import BullMQ from 'bullmq';
import { redisConnectionFromUrl } from './redis-url.mjs';

const { Worker, UnrecoverableError } = BullMQ;

const queueName = process.argv[2];
const lockMs = Number(process.env.INTEROP_LOCK_MS ?? 5000);

const emit = (obj) => process.stdout.write(`${JSON.stringify({ t: Date.now(), ...obj })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const worker = new Worker(queueName, async (job) => {
	emit({ event: 'active', jobId: job.id, attemptsMade: job.attemptsMade });
	const data = job.data ?? {};
	if (data.sleepMs) await sleep(data.sleepMs);
	if (data.unrecoverable === true) throw new UnrecoverableError('interop unrecoverable');
	if (job.attemptsMade < (data.failTimes ?? 0)) {
		throw new Error(`interop fail attempt=${job.attemptsMade}`);
	}
	return { by: 'node', attemptsMade: job.attemptsMade, attemptsStarted: job.attemptsStarted, echo: data.payload };
}, {
	connection: redisConnectionFromUrl(process.env.INTEROP_REDIS_URL ?? 'redis://127.0.0.1:56312'),
	prefix: process.env.INTEROP_PREFIX ?? 'engawapoc',
	concurrency: Number(process.env.INTEROP_CONCURRENCY ?? 1),
	lockDuration: lockMs,
	lockRenewTime: lockMs / 2,
	stalledInterval: Number(process.env.INTEROP_STALLED_MS ?? 3000),
	maxStalledCount: Number(process.env.INTEROP_MAX_STALLED ?? 1),
});

worker.on('completed', (job, result) => emit({ event: 'completed', jobId: job.id, result }));
worker.on('failed', (job, err) => emit({ event: 'failed', jobId: job?.id, err: err?.message }));
worker.on('stalled', (jobId) => emit({ event: 'stalled', jobId }));
worker.on('error', (err) => emit({ event: 'error', err: err?.message }));
worker.on('ready', () => emit({ event: 'ready' }));

process.stdin.resume();
process.stdin.on('end', async () => {
	const started = Date.now();
	await worker.close();
	emit({ event: 'exit', closeMs: Date.now() - started });
	process.exit(0);
});
