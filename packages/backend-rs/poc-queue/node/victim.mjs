// SPDX-License-Identifier: AGPL-3.0-only
//
// S5用: ジョブを処理するだけの犠牲worker。親がSIGKILLで殺す。
// ロックはジョブがactiveになった時点で張られ、lockRenewTimeごとに更新される。
// プロセスが死ぬと更新が止まり、lockDuration経過後にstalledとして検出される。

import BullMQ from 'bullmq';
import { rpcPostJob } from './rpc.mjs';

const { Worker } = BullMQ;

const QUEUE = 'poc';
const PREFIX = 'queue:poc';

const connection = {
	host: process.env.POC_REDIS_HOST ?? '127.0.0.1',
	port: Number(process.env.POC_REDIS_PORT ?? 56312),
};

const worker = new Worker(QUEUE, async (job) => {
	const res = await rpcPostJob({
		operationId: job.data.operationId,
		workMs: job.data.workMs,
		dedup: job.data.dedup,
		timeoutMs: job.data.rpcTimeoutMs,
		traceId: job.id,
	});
	if (res.status !== 200) {
		throw new Error(`rpc status=${res.status} body=${JSON.stringify(res.body)}`);
	}
	return res.body;
}, {
	connection,
	prefix: PREFIX,
	lockDuration: Number(process.env.POC_LOCK_DURATION ?? 5000),
	lockRenewTime: Number(process.env.POC_LOCK_RENEW_TIME ?? 2500),
	stalledInterval: Number(process.env.POC_STALLED_INTERVAL ?? 3000),
	maxStalledCount: 1,
	drainDelay: 1,
});

worker.on('active', (job) => console.log(`[victim] active id=${job.id}`));
worker.on('completed', (job) => console.log(`[victim] completed id=${job.id}`));
worker.on('failed', (job, err) => console.log(`[victim] failed id=${job?.id} ${err?.message}`));
worker.on('stalled', (jobId) => console.log(`[victim] stalled id=${jobId}`));

console.log('[victim] ready');
