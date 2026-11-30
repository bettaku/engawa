// SPDX-License-Identifier: AGPL-3.0-only
// RUST-02: soak の間に記録したイベントループ遅延（web-key.log の ELD 行）を集計し、
// 遅延が最初に大きくなった時刻と、その前後のログ・計測・プロファイルの対応を出す。
//
//   node eld-report.mjs results/soak-<時刻> [--stall 1000] [--markers 8]
//
// 入力（soak.sh が results/soak-<時刻>/ に残すもの）:
//   web-key.log   docker logs -f のうち ELD・遅いクエリ・chart の保存の行（起動から連続）
//   timeline.tsv  各計測の開始時刻（epoch秒, 表示時刻, cycle N, シナリオ, 到着率）
//   chunks.tsv    プロファイルの取得区間（chunk-N, 開始epoch, 終了epoch）
//
// ELD の値は monitorEventLoopDelay の約1秒の区間。イベントループが止まると行が出ず、
// 再開後の行の maxMs に停止の長さが出るので、maxMs の大きい行が張り付きを示す。

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values: opts, positionals } = parseArgs({
	allowPositionals: true,
	options: { stall: { type: 'string', default: '1000' }, markers: { type: 'string', default: '8' } },
});
const STALL = Number(opts.stall);
const MARKERS = Number(opts.markers);
const dir = positionals[0]?.replace(/\/$/, '');
if (!dir) throw new Error('usage: node eld-report.mjs results/soak-<時刻> [--stall 1000]');

// ---- 入力 ----
const keyLines = (await readFile(`${dir}/web-key.log`, 'utf8')).split('\n').filter(Boolean);
const eld = [];   // { i: keyLinesのindex, t, maxMs, p99Ms, meanMs, elu, n, rssMiB }
const marks = []; // { i: keyLinesのindex, eldT: 直前のELDの時刻 or null, text }
for (const [i, line] of keyLines.entries()) {
	if (line.startsWith('ELD\t')) {
		const rec = JSON.parse(line.slice(4));
		if (rec.start) continue;
		eld.push({ i, ...rec });
	} else {
		marks.push({ i, text: line });
	}
}
if (eld.length === 0) throw new Error(`${dir}/web-key.log に ELD 行がない`);
const iso = (ms) => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z/, 'Z');
// 各 ELD 行の時刻を、行の順序でマーカーに対応付ける（マーカー自身には時刻がない）
for (const m of marks) m.eldT = eld.filter(e => e.i < m.i).at(-1)?.t ?? null;

const readTsv = async (name) => {
	try { return (await readFile(`${dir}/${name}`, 'utf8')).split('\n').filter(Boolean); }
	catch { return []; }
};

// timeline.tsv: epoch秒(先頭列が10桁なら新形式) hms? cycle N scenario rate
const windows = (await readTsv('timeline.tsv')).map(l => {
	const c = l.split('\t');
	const hasEpoch = /^\d{10}$/.test(c[0]);
	const [t, label, cyc, scenario, rate] = hasEpoch ? [Number(c[0]) * 1000, c[1], c[2], c[3], c[4]] : [null, c[0], c[1], c[2], c[3]];
	return { t, label, window: `${cyc} ${scenario} ${rate}rps` };
});
// 計測の区間は次の計測の開始まで（合間の待機・ウォームアップを含む）
const winOf = (t) => {
	let w = '(soak開始前)';
	for (const x of windows) if (x.t != null && x.t <= t) w = x.window;
	return w;
};

// chunks.tsv: chunk-N start_epoch end_epoch
const chunks = (await readTsv('chunks.tsv')).map(l => {
	const [name, s, e] = l.split('\t');
	return { name, s: Number(s) * 1000, e: Number(e) * 1000 };
});
const chunkOf = (t) => chunks.find(c => c.s <= t && t <= c.e)?.name ?? '-';
const marksBefore = (i, n = MARKERS) => marks.filter(m => m.i < i).slice(-n).map(m => `      ${m.eldT == null ? '-' : iso(m.eldT)}  ${m.text}`);

// ---- 集計 ----
const t0 = eld[0].t;
const stalls = eld.filter(e => (e.maxMs ?? 0) >= STALL);
console.log(`ELD: ${eld.length}行（${iso(t0)} 〜 ${iso(eld.at(-1).t)}）、maxMs >= ${STALL}ms の行: ${stalls.length}`);

// 最初に各閾値を超えた行
for (const th of [100, 500, STALL, 10000]) {
	const e = eld.find(e => (e.maxMs ?? 0) >= th);
	if (!e) continue;
	console.log(`\n=== 最初に ${th}ms を超えた行 ===`);
	console.log(`  ${iso(e.t)}  maxMs=${e.maxMs} p99Ms=${e.p99Ms} elu=${e.elu} rssMiB=${e.rssMiB}`);
	console.log(`  計測: ${winOf(e.t)}   プロファイル: ${chunkOf(e.t)}`);
	console.log(`  直前のログ:`);
	console.log(marksBefore(e.i).join('\n') || '      (なし)');
}

// 連続する張り付きを1つの出来事としてまとめる
const events = [];
for (const e of stalls) {
	const last = events[events.length - 1];
	if (last && e.i - last.end.i <= 3) { last.end = e; last.max = Math.max(last.max, e.maxMs); }
	else events.push({ start: e, end: e, max: e.maxMs });
}
console.log(`\n=== 張り付きの出来事（maxMs >= ${STALL}ms が続いた区間。全${events.length}件、最初の10件）===`);
for (const ev of events.slice(0, 10)) {
	const durS = ((ev.end.t - ev.start.t) / 1000).toFixed(0);
	console.log(`  ${iso(ev.start.t)} 〜 +${durS}s  maxMs=${Math.round(ev.max)}  計測: ${winOf(ev.start.t)}  プロファイル: ${chunkOf(ev.start.t)}`);
	for (const m of marksBefore(ev.start.i, 3)) console.log(m);
}

// 計測ごとの遅延の分布。周を重ねたときに増えるかを見る
console.log('\n=== 計測（合間の待機を含む）ごとの遅延 ===');
console.log('window                          seconds  meanMs  p99最大  maxMs   >=100ms  >=1s  meanElu');
const byWin = new Map();
for (const w of [...windows, { window: '(soak開始前)' }]) byWin.set(w.window, []);
for (const e of eld) byWin.get(winOf(e.t))?.push(e);
for (const w of ['(soak開始前)', ...windows.map(x => x.window)]) {
	const es = byWin.get(w) ?? [];
	if (es.length === 0) continue;
	const avg = (f) => es.reduce((a, e) => a + (f(e) ?? 0), 0) / es.length;
	const mx = (f) => Math.max(...es.map(f));
	console.log(`  ${w.padEnd(30)} ${String(es.length).padStart(7)} ${avg(e => e.meanMs).toFixed(1).padStart(8)} ${mx(e => e.p99Ms).toFixed(0).padStart(7)} ${mx(e => e.maxMs).toFixed(0).padStart(8)} ${es.filter(e => e.maxMs >= 100).length.toString().padStart(7)} ${es.filter(e => e.maxMs >= 1000).length.toString().padStart(6)} ${avg(e => e.elu).toFixed(2).padStart(8)}`);
}
