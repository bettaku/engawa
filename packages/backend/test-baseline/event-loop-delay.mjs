// SPDX-License-Identifier: AGPL-3.0-only
// RUST-02: master のイベントループ遅延を1秒ごとに標準出力へ1行書く（計測専用のプリロード）。
// 張り付きが「最初に」大きくなった時刻を特定するための記録（docs/rust-migration/baseline/README.md §4.6）。
// 製品コードの既定の挙動は変えない。compose.eld.yml の NODE_OPTIONS=--import でだけ読み込まれる。
//
// 行の形式: ELD\t{"t":<epoch ms>,"upMs":<プロセス起動から>,"n":<区間のループ回数>,
//   "meanMs":..,"p50Ms":..,"p95Ms":..,"p99Ms":..,"maxMs":..,"elu":<0-1>,"rssMiB":..}
// 値は monitorEventLoopDelay の直前の区間（約1秒）。イベントループが止まっている間は行が出ず、
// 再開した直後の行の maxMs に停止の長さが出る（行の時刻と前の行の時刻の差にも出る）。

import cluster from 'node:cluster';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// NODE_OPTIONS はコンテナ内のすべての node プロセス（pnpm、migrate、cluster の worker）で読み込まれる。
// 記録するのは HTTP を受ける master だけに絞る。worker の判定に NODE_UNIQUE_ID は使えない
// （Node は --import のモジュールを読む前に process.env から消す）ので、cluster.isPrimary で見る。
const isServer = /built[\\/]boot[\\/]entry\.js$/.test(process.argv[1] ?? '');

if (isServer && cluster.isPrimary) {
	const ms = (ns) => (Number.isFinite(ns) ? Math.round(ns / 1e5) / 10 : null);
	const hist = monitorEventLoopDelay({ resolution: 20 });
	hist.enable();
	const t0 = Date.now();
	let prevElu = performance.eventLoopUtilization();
	process.stdout.write(`ELD\t${JSON.stringify({ t: t0, start: true, pid: process.pid })}\n`);
	setInterval(() => {
		const elu = performance.eventLoopUtilization(prevElu);
		prevElu = performance.eventLoopUtilization();
		process.stdout.write(`ELD\t${JSON.stringify({
			t: Date.now(),
			upMs: Date.now() - t0,
			n: hist.count,
			meanMs: ms(hist.mean),
			p50Ms: ms(hist.percentile(50)),
			p95Ms: ms(hist.percentile(95)),
			p99Ms: ms(hist.percentile(99)),
			maxMs: ms(hist.max),
			elu: Math.round(elu.utilization * 1000) / 1000,
			rssMiB: Math.round(process.memoryUsage().rss / 1024 / 1024),
		})}\n`);
		hist.reset();
	}, 1000).unref();
}
