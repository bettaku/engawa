// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08（c18）: bullmq 5.61.0（Node.js）と bullmq-official（Rust）の相互運用を、
// 投入側 × 処理側の組み合わせごとに確かめる。結果は interop-results.json と標準出力。
//
// 実行（Redis を起動し、../interop-rust を cargo build --release したあと）:
//   node interop.mjs
//
// worker の設定は poc.mjs と同じく本番の既定を縮めたもの（lockDuration 5000ms、
// stalledInterval 3000ms、maxStalledCount 1）。prefix は bullmq-official が `:` を
// 受け付けないので `engawapoc` にする（ADR-0010 参照）。

import { spawn, execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import BullMQ from 'bullmq';
import { redisConnectionFromUrl } from './redis-url.mjs';

const { Queue } = BullMQ;
const execFileP = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUST_BIN = process.env.INTEROP_RUST_BIN ?? `${HERE}../interop-rust/target/release/poc-queue-interop`;
const REDIS_URL = process.env.INTEROP_REDIS_URL ?? 'redis://127.0.0.1:56312';
const PREFIX = process.env.INTEROP_PREFIX ?? 'engawapoc';
// Rust 側と同じ Redis・同じ DB を見るように、URL のパス（DB 番号）と認証情報も渡す
const connection = redisConnectionFromUrl(REDIS_URL);
const env = { ...process.env, INTEROP_REDIS_URL: REDIS_URL, INTEROP_PREFIX: PREFIX };
// 観測用の Queue は meta に version を書かない（書くと、どちらの SDK が meta を作ったかが見えなくなる）
const OBSERVER = { connection, prefix: PREFIX, skipMetasUpdate: true };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 投入側 ----

async function rustCli(...args) {
	const { stdout } = await execFileP(RUST_BIN, args, { env });
	const out = JSON.parse(stdout.trim().split('\n').at(-1));
	if (out?.error) throw new Error(`rust ${args[0]}: ${out.error}`);
	return out;
}

function nodeOpts(opts = {}) {
	const o = {};
	if (opts.jobId != null) o.jobId = opts.jobId;
	if (opts.attempts != null) o.attempts = opts.attempts;
	if (opts.backoffFixed != null) o.backoff = { type: 'fixed', delay: opts.backoffFixed };
	if (opts.delay != null) o.delay = opts.delay;
	if (opts.removeOnComplete != null) o.removeOnComplete = opts.removeOnComplete;
	return o;
}

const producers = {
	node: {
		async add(queueName, spec) {
			const q = new Queue(queueName, { connection, prefix: PREFIX });
			const job = await q.add(spec.name ?? 'interop', spec.data, nodeOpts(spec.opts));
			await q.close();
			return job.id;
		},
		async get(queueName, id) {
			const q = new Queue(queueName, OBSERVER);
			const job = await q.getJob(id);
			const out = job == null ? null : {
				state: await job.getState(),
				attemptsMade: job.attemptsMade,
				returnvalue: job.returnvalue,
				failedReason: job.failedReason,
			};
			await q.close();
			return out;
		},
	},
	rust: {
		async add(queueName, spec) {
			return (await rustCli('add', queueName, JSON.stringify(spec))).id;
		},
		async get(queueName, id) {
			const out = await rustCli('get', queueName, id);
			if (out == null) return null;
			let returnvalue = out.returnvalue;
			try { returnvalue = returnvalue ? JSON.parse(returnvalue) : null; } catch { /* 文字列のまま */ }
			return { state: out.state, attemptsMade: out.attemptsMade, returnvalue, failedReason: out.failedReason };
		},
	},
};

// ---- 処理側（子プロセス） ----

function startWorker(kind, queueName, extraEnv = {}) {
	const [cmd, args] = kind === 'rust'
		? [RUST_BIN, ['worker', queueName]]
		: [process.execPath, [`${HERE}interop-worker.mjs`, queueName]];
	const child = spawn(cmd, args, { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
	const events = [];
	const waiters = [];
	createInterface({ input: child.stdout }).on('line', (line) => {
		let ev;
		try { ev = JSON.parse(line); } catch { return; }
		events.push(ev);
		for (const w of [...waiters]) {
			if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
		}
	});
	const exited = new Promise((resolve) => child.once('exit', resolve));
	return {
		kind,
		child,
		events,
		waitFor(pred, timeoutMs = 20000) {
			const hit = events.find(pred);
			if (hit) return Promise.resolve(hit);
			return new Promise((resolve, reject) => {
				const w = { pred, resolve };
				waiters.push(w);
				setTimeout(() => {
					const i = waiters.indexOf(w);
					if (i >= 0) { waiters.splice(i, 1); reject(new Error(`timeout waiting for event (${kind})`)); }
				}, timeoutMs);
			});
		},
		async stop() {
			child.stdin.end();
			await exited;
		},
		async kill() {
			child.kill('SIGKILL');
			await exited;
		},
	};
}

// ---- 観測（Node の Queue で読む。投入側が読めるかは producer.get で別に見る） ----

async function waitFinal(queueName, id, timeoutMs = 20000) {
	const q = new Queue(queueName, OBSERVER);
	const t0 = Date.now();
	try {
		for (;;) {
			// 状態を先に読み、終わっていればジョブを読み直す。ジョブを先に読むと、状態を読むまでの
			// 間に再試行が進み、途中の attemptsMade・returnvalue と最終の状態が混ざる
			const state = await q.getJobState(id);
			if (state === 'completed' || state === 'failed') {
				const job = await q.getJob(id);
				return {
					state,
					attemptsMade: job.attemptsMade,
					returnvalue: job.returnvalue,
					failedReason: job.failedReason,
					timestamp: job.timestamp,
					processedOn: job.processedOn,
					finishedOn: job.finishedOn,
				};
			}
			if (Date.now() - t0 > timeoutMs) return { state: `timeout(${state})` };
			await sleep(100);
		}
	} finally {
		await q.close();
	}
}

async function resetQueue(queueName) {
	const q = new Queue(queueName, OBSERVER);
	await q.obliterate({ force: true }).catch(() => {});
	await q.close();
	const c = await (new Queue(queueName, OBSERVER)).client;
	const keys = await c.keys(`${PREFIX}:${queueName}:*`);
	if (keys.length > 0) await c.del(...keys);
	await c.quit();
}

async function readMeta(queueName) {
	const q = new Queue(queueName, OBSERVER);
	const c = await q.client;
	const meta = await c.hgetall(`${PREFIX}:${queueName}:meta`);
	await q.close();
	return meta;
}

// 鍵の順序は比べない（serde_json は既定で鍵を並べ替えて書く。値が同じなら同じとみなす）
const canon = (v) => Array.isArray(v) ? v.map(canon)
	: v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const deepEqual = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const PAYLOAD = { text: '日本語と絵文字 🍒', nested: { list: [1, 2.5, null, true], empty: {} }, big: 2 ** 53 - 1 };

// ---- 組み合わせごとの試験 ----

async function runCombo(p, c) {
	const queueName = `interop-${p}-${c}`;
	const producer = producers[p];
	const checks = [];
	const check = async (id, ok, detail, jobId) => {
		if (!ok && process.env.INTEROP_DEBUG && jobId != null) {
			const qd = new Queue(queueName, OBSERVER);
			const cd = await qd.client;
			console.log('    hash', JSON.stringify(await cd.hgetall(`${PREFIX}:${queueName}:${jobId}`)));
			console.log('    events', JSON.stringify(worker.events.filter((e) => e.jobId === jobId)));
			await qd.close();
		}
		checks.push({ id, ok, ...detail });
		console.log(`  ${ok ? 'OK ' : 'NG '} ${id} ${JSON.stringify(detail)}`);
	};
	await resetQueue(queueName);

	// T6（前半）: worker を止めたまま同じ jobId を2回入れる → 1件にまとまる
	const dupId = `dup-${p}-${c}`;
	const d1 = await producer.add(queueName, { data: { payload: 'dup' }, opts: { jobId: dupId, removeOnComplete: true } });
	const d2 = await producer.add(queueName, { data: { payload: 'dup2' }, opts: { jobId: dupId, removeOnComplete: true } });
	const q = new Queue(queueName, OBSERVER);
	const waitingAfterDup = await q.getWaitingCount();
	await q.close();
	const meta = await readMeta(queueName);

	const worker = startWorker(c, queueName);
	await worker.waitFor((e) => e.event === 'ready');
	await sleep(300);

	try {
		// T6（後半）: removeOnComplete で消えたあとに同じ jobId を入れ直すと、もう一度処理される
		await worker.waitFor((e) => e.event === 'completed' && e.jobId === dupId);
		await sleep(200);
		const qq = new Queue(queueName, OBSERVER);
		const removed = (await qq.getJob(dupId)) == null;
		await qq.close();
		const d3 = await producer.add(queueName, { data: { payload: 'again' }, opts: { jobId: dupId, removeOnComplete: true } });
		await worker.waitFor((e) => e.event === 'completed' && e.jobId === dupId && e.result?.echo === 'again');
		const completions = worker.events.filter((e) => e.event === 'completed' && e.jobId === dupId).length;
		await check('T6 jobId dedup', d1 === dupId && d2 === dupId && d3 === dupId && waitingAfterDup === 1 && removed && completions === 2,
			{ waitingAfterDup, removedAfterComplete: removed, completions, firstEcho: worker.events.find((e) => e.event === 'completed' && e.jobId === dupId)?.result?.echo });

		// T1: 投入→処理→結果。data と返り値が崩れずに往復する
		const id1 = await producer.add(queueName, { name: 'basic', data: { payload: PAYLOAD } });
		const f1 = await waitFinal(queueName, id1);
		const back1 = await producer.get(queueName, id1);
		await check('T1 add/process/result', f1.state === 'completed' && f1.returnvalue?.by === c && deepEqual(f1.returnvalue?.echo, PAYLOAD) && deepEqual(back1?.returnvalue?.echo, PAYLOAD),
			{ state: f1.state, by: f1.returnvalue?.by, producerReadsResult: deepEqual(back1?.returnvalue?.echo, PAYLOAD), keyOrderKept: JSON.stringify(back1?.returnvalue?.echo) === JSON.stringify(PAYLOAD) });

		// T2: 失敗2回→3回目で完了（attempts 3、fixed backoff 300ms）
		const id2 = await producer.add(queueName, { data: { failTimes: 2 }, opts: { attempts: 3, backoffFixed: 300 } });
		const f2 = await waitFinal(queueName, id2);
		const t2Active = worker.events.filter((e) => e.event === 'active' && e.jobId === id2);
		const gaps = t2Active.slice(1).map((e, i) => e.t - t2Active[i].t);
		await check('T2 retry then complete', f2.state === 'completed' && f2.returnvalue?.attemptsMade === 2 && gaps.every((g) => g >= 300),
			{ state: f2.state, attemptsMadeInProcessor: f2.returnvalue?.attemptsMade, finalAttemptsMade: f2.attemptsMade, retryGapsMs: gaps }, id2);

		// T3: attempts を使い切って failed。failedReason が読める
		const id3 = await producer.add(queueName, { data: { failTimes: 9 }, opts: { attempts: 2, backoffFixed: 100 } });
		const f3 = await waitFinal(queueName, id3);
		const back3 = await producer.get(queueName, id3);
		await check('T3 retries exhausted', f3.state === 'failed' && f3.attemptsMade === 2 && /interop fail/.test(f3.failedReason ?? '') && back3?.state === 'failed',
			{ state: f3.state, attemptsMade: f3.attemptsMade, failedReason: f3.failedReason, producerSees: back3?.state }, id3);

		// T4: UnrecoverableError は attempts が残っていても再試行しない
		const id4 = await producer.add(queueName, { data: { unrecoverable: true }, opts: { attempts: 3, backoffFixed: 100 } });
		const f4 = await waitFinal(queueName, id4);
		await check('T4 unrecoverable', f4.state === 'failed' && f4.attemptsMade === 1 && f4.failedReason === 'interop unrecoverable',
			{ state: f4.state, attemptsMade: f4.attemptsMade, failedReason: f4.failedReason });

		// T5: delay 1500ms のジョブは 1500ms たってから処理される
		const id5 = await producer.add(queueName, { data: { payload: 'delayed' }, opts: { delay: 1500 } });
		const f5 = await waitFinal(queueName, id5);
		const waited = f5.processedOn - f5.timestamp;
		await check('T5 delayed', f5.state === 'completed' && waited >= 1500, { state: f5.state, processedAfterMs: waited });
	} finally {
		await worker.stop();
	}
	return { producer: p, consumer: c, queueName, meta, checks };
}

// S: 処理中の worker を SIGKILL → 別の worker が stalled として回収して完了させる
async function runStalled(victimKind, rescuerKind) {
	const queueName = `stalled-${victimKind}-${rescuerKind}`;
	await resetQueue(queueName);
	const victim = startWorker(victimKind, queueName);
	await victim.waitFor((e) => e.event === 'ready');
	await sleep(300);
	const id = await producers.node.add(queueName, { data: { sleepMs: 4000, payload: 'stalled' }, opts: { attempts: 3 } });
	await victim.waitFor((e) => e.event === 'active' && e.jobId === id);
	await sleep(1000);
	const killedAt = Date.now();
	await victim.kill();

	const rescuer = startWorker(rescuerKind, queueName);
	let final;
	try {
		await rescuer.waitFor((e) => e.event === 'ready');
		final = await waitFinal(queueName, id, 30000);
	} finally {
		await rescuer.stop();
	}
	// stalled の判定は Redis の events stream で行う。bullmq-official 1.5.4 は WorkerEvent::Stalled を
	// 出さない（moveStalledJobsToWait の戻り値を入れ子の配列として読むため。ADR-0010 参照）
	const q = new Queue(queueName, OBSERVER);
	const c = await q.client;
	const stream = await c.xrange(`${PREFIX}:${queueName}:events`, '-', '+');
	await q.close();
	const stalledEntry = stream.find(([, f]) => f[1] === 'stalled' && f[f.indexOf('jobId') + 1] === id);
	const stalledAt = stalledEntry ? Number(stalledEntry[0].split('-')[0]) : null;
	const workerEventEmitted = rescuer.events.some((e) => e.event === 'stalled' && e.jobId === id);
	const rescuerActive = rescuer.events.filter((e) => e.event === 'active' && e.jobId === id);
	const ok = final.state === 'completed' && final.returnvalue?.by === rescuerKind && stalledAt != null;
	const out = {
		victim: victimKind,
		rescuer: rescuerKind,
		ok,
		stalledInEventsStream: stalledAt != null,
		stalledWorkerEventEmitted: workerEventEmitted,
		recoveryLagMs: stalledAt != null ? stalledAt - killedAt : null,
		reprocessStartLagMs: rescuerActive[0] ? rescuerActive[0].t - killedAt : null,
		finalState: final.state,
		finishedBy: final.returnvalue?.by,
		attemptsMadeSeenByRescuer: rescuerActive[0]?.attemptsMade,
		finalAttemptsMade: final.attemptsMade,
		finalAttemptsStarted: final.returnvalue?.attemptsStarted,
	};
	console.log(`  ${ok ? 'OK ' : 'NG '} stalled ${victimKind}->${rescuerKind} ${JSON.stringify(out)}`);
	return out;
}

// Rust だけが作ったキュー（meta に version がなく library だけ）を Node 5.61.0 の worker が処理するか。
// Node の Queue を開くと meta に version を書くので、ここでは Node の Queue を開かずに確かめる
async function runRustOnlyQueue() {
	const queueName = 'rustonly';
	await resetQueue(queueName);
	const { id } = await rustCli('add', queueName, JSON.stringify({ data: { payload: 'rust-only' } }));
	const metaBefore = await readMeta(queueName);
	const worker = startWorker('node', queueName);
	let completed = null;
	try {
		completed = await worker.waitFor((e) => e.event === 'completed' && e.jobId === id, 15000).catch(() => null);
	} finally {
		await worker.stop();
	}
	const out = { ok: completed?.result?.echo === 'rust-only' && metaBefore.version == null, metaBefore, processedByNode: completed != null };
	console.log(`  ${out.ok ? 'OK ' : 'NG '} rust-only queue -> node worker ${JSON.stringify(out)}`);
	return out;
}

async function main() {
	const prefixCheck = {
		withColon: await rustCli('open', 'interop', 'queue:interop').catch((e) => ({ ok: false, error: String(e.message) })),
		hostStyle: await rustCli('open', 'interop', 'example.tld:queue:interop').catch((e) => ({ ok: false, error: String(e.message) })),
		noColon: await rustCli('open', 'interop', PREFIX),
	};
	console.log('prefix check', JSON.stringify(prefixCheck));

	// INTEROP_ONLY=rust-node のように絞れる。INTEROP_SKIP_STALLED=1 で stalled の試験を飛ばす
	const only = process.env.INTEROP_ONLY?.split(',');
	const combos = [];
	for (const p of ['node', 'rust']) {
		for (const c of ['node', 'rust']) {
			if (only && !only.includes(`${p}-${c}`)) continue;
			console.log(`\n=== producer=${p} consumer=${c} ===`);
			combos.push(await runCombo(p, c));
		}
	}
	console.log('\n=== rust-only queue ===');
	const rustOnlyQueue = await runRustOnlyQueue();
	console.log('\n=== stalled recovery ===');
	const stalled = [];
	for (const v of process.env.INTEROP_SKIP_STALLED ? [] : ['node', 'rust']) {
		for (const r of ['node', 'rust']) stalled.push(await runStalled(v, r));
	}

	const out = {
		ranAt: new Date().toISOString(),
		node: process.version,
		bullmqNode: JSON.parse(readFileSync(`${HERE}node_modules/bullmq/package.json`, 'utf8')).version,
		bullmqRust: '1.5.4',
		redis: REDIS_URL,
		prefixCheck,
		rustOnlyQueue,
		combos,
		stalled,
	};
	writeFileSync(`${HERE}interop-results.json`, JSON.stringify(out, null, 2));
	const ng = combos.flatMap((c) => c.checks.filter((x) => !x.ok)).length + stalled.filter((s) => !s.ok).length + (rustOnlyQueue.ok ? 0 : 1);
	console.log(`\nNG=${ng}  interop-results.json に書きました`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
