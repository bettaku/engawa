// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08 PoC: Node.jsのBullMQ Workerから内部RPC（Unix socket上のHTTP/JSON）で
// Rustのジョブ処理を呼ぶ方式の成立条件を、bullmq 5.61.0で実測する。
//
// 実行: node poc.mjs   （rust-worker起動・Redis起動後に）
// 結果: 標準出力と results.json
//
// シナリオは README.md を参照。Worker設定は本番既定（BullMQ 5系: lockDuration=30s,
// stalledInterval=30s, maxStalledCount=1）を短縮したもの。

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import BullMQ from 'bullmq';
import { rpcPostJob, rpcGetOperation, rpcHealth } from './rpc.mjs';

const { Queue, QueueEvents, Worker } = BullMQ;
const POC_DIR = fileURLToPath(new URL('.', import.meta.url));

const QUEUE = 'poc';
const PREFIX = 'queue:poc'; // 本番と同じ `queue:<name>` prefix（queue/const.ts）

const connection = {
	host: process.env.POC_REDIS_HOST ?? '127.0.0.1',
	port: Number(process.env.POC_REDIS_PORT ?? 56312),
};

const WORKER_DEFAULTS = {
	lockDuration: 5000,
	lockRenewTime: 2500,
	stalledInterval: 3000,
	maxStalledCount: 1,
	drainDelay: 1,
};

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function processor(job) {
	return rpcPostJob({
		operationId: job.data.operationId,
		workMs: job.data.workMs,
		dedup: job.data.dedup,
		timeoutMs: job.data.rpcTimeoutMs,
		traceId: job.id,
	}).then((res) => {
		if (res.status !== 200) {
			throw new Error(`rpc status=${res.status} body=${JSON.stringify(res.body)}`);
		}
		return res.body;
	});
}

function makeWorker(events, overrides = {}) {
	const worker = new Worker(QUEUE, processor, {
		connection,
		prefix: PREFIX,
		...WORKER_DEFAULTS,
		...overrides,
	});
	for (const name of ['active', 'completed', 'failed', 'stalled', 'error']) {
		worker.on(name, (job, err) => {
			const entry = { t: Date.now(), event: name, jobId: job?.id ?? job, err: err?.message };
			events.push(entry);
			console.log(`    [worker] ${name} ${job?.id ?? job ?? ''} ${err?.message ?? ''}`);
		});
	}
	return worker;
}

async function getOp(operationId) {
	const res = await rpcGetOperation(operationId);
	return res.status === 200 ? res.body : { status: `http-${res.status}` };
}

async function scenario(name, fn) {
	console.log(`\n=== ${name} ===`);
	const startedAt = Date.now();
	try {
		const out = await fn();
		out.ok = true;
		results.push({ name, elapsedMs: Date.now() - startedAt, ...out });
	} catch (e) {
		console.log(`    [scenario] ERROR ${e?.stack ?? e}`);
		results.push({ name, ok: false, error: String(e?.message ?? e), elapsedMs: Date.now() - startedAt });
	}
}

// S1: RPC往復の基本費用
async function s1() {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	const qe = new QueueEvents(QUEUE, { connection, prefix: PREFIX });
	const events = [];
	const worker = makeWorker(events);

	const job = await queue.add('s1', { operationId: 's1-op', workMs: 500, dedup: true, rpcTimeoutMs: 5000 });
	await job.waitUntilFinished(qe);
	const state = await job.getState();
	// waitUntilFinished は返り値をresolveするだけでこのインスタンスの
	// finishedOn/processedOn/attemptsMade は更新されない。必ず取り直す。
	const finishedJob = await queue.getJob(job.id);
	const op = await getOp('s1-op');

	await worker.close();
	await queue.close(); await qe.close();

	const processingMs = finishedJob?.finishedOn != null && finishedJob?.processedOn != null
		? finishedJob.finishedOn - finishedJob.processedOn : null;
	return {
		jobState: state,
		processingMs,
		workMs: 500,
		overheadMs: processingMs != null ? processingMs - 500 : null,
		executions: op.executions,
	};
}

// S2: RPCタイムアウト後もRust処理が続く → 再試行
async function s2(dedup) {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	const qe = new QueueEvents(QUEUE, { connection, prefix: PREFIX });
	const events = [];
	const worker = makeWorker(events);

	const operationId = dedup ? 's2b-op' : 's2a-op';
	const job = await queue.add('s2', {
		operationId, workMs: 3000, dedup, rpcTimeoutMs: 1000,
	}, {
		attempts: 3,
		backoff: { type: 'fixed', delay: 2000 },
	});
	const t0 = Date.now();
	let returnValue;
	try {
		returnValue = await job.waitUntilFinished(qe);
	} catch { /* 全試行失敗も結果として記録する */ }
	const finalState = await job.getState();
	const freshJob = await queue.getJob(job.id);
	const op = await getOp(operationId);
	if (returnValue == null) returnValue = job.returnvalue ?? freshJob?.returnvalue;

	await worker.close();
	await queue.close(); await qe.close();

	return {
		dedup,
		finalState,
		attemptsMade: freshJob?.attemptsMade ?? job.attemptsMade,
		executions: op.executions,
		attached: returnValue?.attached === true,
		alreadyDone: returnValue?.alreadyDone === true,
		jobElapsedMs: Date.now() - t0,
		events: events.map(e => `${e.event}@${e.t - t0}ms`),
	};
}

// S3: 処理時間 > lockDuration でもロック更新が続く（stalledにならない）
async function s3() {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	const qe = new QueueEvents(QUEUE, { connection, prefix: PREFIX });
	const events = [];
	const worker = makeWorker(events);

	const job = await queue.add('s3', { operationId: 's3-op', workMs: 12000, dedup: true, rpcTimeoutMs: 20000 });
	const t0 = Date.now();
	const lockKey = `${queue.qualifiedName}:${job.id}:lock`;
	const client = await queue.client;

	const ttlSamples = [];
	const poll = setInterval(async () => {
		try {
			const pttl = await client.pttl(lockKey);
			ttlSamples.push({ t: Date.now() - t0, pttl });
		} catch { /* job done */ }
	}, 1000);

	await job.waitUntilFinished(qe);
	clearInterval(poll);
	await sleep(200);
	const finishedJob = await queue.getJob(job.id);
	const op = await getOp('s3-op');
	const stalledEvents = events.filter(e => e.event === 'stalled');

	await worker.close();
	await queue.close(); await qe.close();

	return {
		processingMs: finishedJob?.finishedOn != null && finishedJob?.processedOn != null
			? finishedJob.finishedOn - finishedJob.processedOn : null,
		workMs: 12000,
		lockDurationMs: WORKER_DEFAULTS.lockDuration,
		stalledEventCount: stalledEvents.length,
		lockTtlSamples: ttlSamples,
		executions: op.executions,
	};
}

// S4: worker.close()は実行中のRPCを待つ
async function s4() {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	const qe = new QueueEvents(QUEUE, { connection, prefix: PREFIX });
	const events = [];
	const worker = makeWorker(events);

	const job = await queue.add('s4', { operationId: 's4-op', workMs: 8000, dedup: true, rpcTimeoutMs: 15000 });

	// activeになるまで待ってから2秒後にcloseを呼ぶ
	await new Promise((resolve) => qe.once('active', resolve));
	const t0 = Date.now();
	await sleep(2000);
	const closeStart = Date.now();
	await worker.close();
	const closeMs = Date.now() - closeStart;

	const state = await job.getState();
	const finishedJob = await queue.getJob(job.id);
	const op = await getOp('s4-op');
	await queue.close(); await qe.close();

	return {
		closeCalledAtMs: closeStart - t0,
		closeWaitMs: closeMs,
		jobState: state,
		processingMs: finishedJob?.finishedOn != null && finishedJob?.processedOn != null
			? finishedJob.finishedOn - finishedJob.processedOn : null,
		executions: op.executions,
		note: 'closeがRPCの完了を待つなら closeWaitMs は残りのworkMs(≈6s)に近い値になる',
	};
}

// S5: workerプロセス死亡 → 別workerがstalledとして回収 → 実行中opにattach
async function s5() {
	const queue = new Queue(QUEUE, { connection, prefix: PREFIX });
	const qe = new QueueEvents(QUEUE, { connection, prefix: PREFIX });
	const t0 = Date.now();

	const victim = spawn(process.execPath, ['victim.mjs'], {
		env: process.env,
		stdio: ['ignore', 'pipe', 'inherit'],
		cwd: POC_DIR,
	});
	victim.stdout.on('data', (d) => process.stdout.write(`    [victim] ${d}`));
	await sleep(1200); // victimの起動待ち

	const job = await queue.add('s5', {
		operationId: 's5-op', workMs: 15000, dedup: true, rpcTimeoutMs: 30000,
	}, {
		attempts: 5,
		removeOnFail: true,
	});

	// victimがジョブを取るまで待つ（activeイベント）
	await new Promise((resolve) => qe.once('active', resolve));
	const claimedAt = Date.now() - t0;
	await sleep(2000);
	const killedAt = Date.now() - t0;
	victim.kill('SIGKILL');
	await new Promise((resolve) => victim.once('exit', resolve));

	// 回収用workerをこのプロセスで起動
	const events = [];
	const worker = makeWorker(events);
	const stalledAt = await new Promise((resolve) => {
		worker.once('stalled', () => resolve(Date.now() - t0));
	});
	const returnValue = await job.waitUntilFinished(qe);

	const state = await job.getState();
	const finishedJob = await queue.getJob(job.id);
	const op = await getOp('s5-op');

	await worker.close();
	await queue.close(); await qe.close();

	return {
		claimedAtMs: claimedAt,
		killedAtMs: killedAt,
		stalledDetectedAtMs: stalledAt,
		recoveryLagMs: stalledAt - killedAt,
		finalState: state,
		attemptsMade: finishedJob?.attemptsMade ?? job.attemptsMade,
		executions: op.executions,
		attached: (returnValue ?? finishedJob?.returnvalue)?.attached === true,
		processingMs: finishedJob?.finishedOn != null && finishedJob?.processedOn != null
			? finishedJob.finishedOn - finishedJob.processedOn : null,
		note: 'SIGKILLでロック更新が止まる → lockDuration(5s)後にstalled → 再実行は実行中opにattach（executions=1）',
	};
}

async function main() {
	const health = await rpcHealth().catch((e) => ({ error: String(e) }));
	if (health.error || health.status !== 200) {
		console.error('rust-worker に接続できません。先に rust-worker を起動してください。', health);
		process.exit(1);
	}
	console.log(`rust-worker: ok (socket=${process.env.POC_SOCK ?? '/tmp/engawa-poc-queue.sock'})`);
	console.log(`redis: ${connection.host}:${connection.port}`);

	// pocキューを初期化
	const q0 = new Queue(QUEUE, { connection, prefix: PREFIX });
	await q0.obliterate({ force: true }).catch(() => {});
	await q0.close();

	await scenario('S1 basic round-trip', s1);
	await scenario('S2a timeout+retry (dedup=off)', () => s2(false));
	await scenario('S2b timeout+retry (dedup=on, attach)', () => s2(true));
	await scenario('S3 lock renewal during long job', s3);
	await scenario('S4 graceful worker.close() during RPC', s4);
	await scenario('S5 SIGKILL -> stalled recovery -> attach', s5);

	writeFileSync('results.json', JSON.stringify({ ranAt: new Date().toISOString(), env: process.env.POC_SOCK ?? 'default', results }, null, 2));
	console.log('\n=== summary ===');
	for (const r of results) {
		console.log(`${r.ok ? 'OK ' : 'ERR'} ${r.name} (${r.elapsedMs}ms)`);
	}
	console.log('results.json に詳細を書きました');
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
