// SPDX-License-Identifier: AGPL-3.0-only
// RUST-02: soak の間に記録したイベントループ遅延（web-key.log の ELD 行）を集計し、
// 遅延が最初に大きくなった時刻と、その前後のログ・計測・プロファイルの対応を出す。
//
//   node eld-report.mjs results/soak-<時刻> [--stall 1000] [--markers 8]
//
// 入力（soak.sh が results/soak-<時刻>/ に残すもの）:
//   web-key.log   docker logs -f のうち ELD・遅いクエリ・chart の保存・Mark-Compact の行（起動から連続）
//   timeline.tsv  各計測の開始時刻（epoch秒, 表示時刻, cycle N, シナリオ, 到着率）
//   chunks.tsv    プロファイルの取得区間（chunk-N, 開始epoch, 終了epoch）。プロファイラなしの soak にはない
//   cgroup.tsv    1秒ごとの CPU 時間と抑制（sampler.sh の列）。2026-12-30 より前の soak にはない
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

// cgroup.tsv: 累積値の隣り合う2行の差を、その区間（epoch ms）の値にする。
// epoch は秒の精度なので、uptime（10ms の精度）との差の中央値で epoch ms に直す
const cg = await (async () => {
	const rows = (await readTsv('cgroup.tsv')).slice(1).map(l => {
		const [ts, , container, cpu, , nr, us, epoch] = l.split('\t');
		return { ts: Number(ts), container, cpu: Number(cpu), nr: Number(nr), us: Number(us), epoch: Number(epoch) };
	});
	// date は秒未満を切り捨てるので、差は平均 0.5 秒小さく出る
	const offs = rows.map(r => r.epoch + 0.5 - r.ts).sort((a, b) => a - b);
	const off = offs[Math.floor(offs.length / 2)];
	const byC = {};
	for (const name of new Set(rows.map(r => r.container))) {
		const rs = rows.filter(r => r.container === name);
		byC[name] = rs.slice(1).map((r, k) => ({
			s: (rs[k].ts + off) * 1000, e: (r.ts + off) * 1000,
			cores: (r.cpu - rs[k].cpu) / 1e6 / (r.ts - rs[k].ts), nr: r.nr - rs[k].nr, ms: (r.us - rs[k].us) / 1000,
		}));
	}
	return byC;
})();
const hasCg = (cg.web?.length ?? 0) > 0;
const cgIn = (name, s, e) => (cg[name] ?? []).filter(x => x.e > s && x.s < e);
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
// ELD の1行が表す区間（前の行から）に重なる web の抑制。区間の端は1秒の粒度でずれうる。
// cgroup の採取は soak の開始からなので、採取の範囲の外は 0 ではなく未計測（null）にする
const throttleOf = (e, prev) => {
	const s = prev?.t ?? e.t - 1000;
	const xs = cgIn('web', s, e.t);
	if (xs.length === 0) return null;
	// ms は行の区間と重なる割合で按分する（区間の全体を数えると、隣の行と重複する）。
	// nr は重なりの有無を見るための値なので、按分しない
	const share = (x) => (Math.min(x.e, e.t) - Math.max(x.s, s)) / (x.e - x.s);
	return { ms: sum(xs, x => x.ms * share(x)), nr: sum(xs, x => x.nr), cores: Math.max(0, ...xs.map(x => x.cores)), vm: Math.max(0, ...cgIn('vm', s, e.t).map(x => x.cores)) };
};
if (hasCg) for (const [k, e] of eld.entries()) e.th = throttleOf(e, eld[k - 1]);
const thText = (e) => (!hasCg ? '' : e.th == null ? '  web の抑制: 未計測' : `  web の抑制: ${Math.round(e.th.ms)}ms/${e.th.nr}回  web ${e.th.cores.toFixed(2)}コア  VM ${e.th.vm.toFixed(2)}コア`);

// ---- 集計 ----
const t0 = eld[0].t;
const stalls = eld.filter(e => (e.maxMs ?? 0) >= STALL);
console.log(`ELD: ${eld.length}行（${iso(t0)} 〜 ${iso(eld.at(-1).t)}）、maxMs >= ${STALL}ms の行: ${stalls.length}`);

// 最初に各閾値を超えた行
for (const th of [100, 500, STALL, 10000]) {
	const e = eld.find(e => (e.maxMs ?? 0) >= th);
	if (!e) continue;
	console.log(`\n=== 最初に ${th}ms を超えた行 ===`);
	console.log(`  ${iso(e.t)}  maxMs=${e.maxMs} p99Ms=${e.p99Ms} elu=${e.elu} rssMiB=${e.rssMiB}${thText(e)}`);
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
	console.log(`  ${iso(ev.start.t)} 〜 +${durS}s  maxMs=${Math.round(ev.max)}  計測: ${winOf(ev.start.t)}  プロファイル: ${chunkOf(ev.start.t)}${thText(ev.start)}`);
	for (const m of marksBefore(ev.start.i, 3)) console.log(m);
}

// 計測ごとの遅延の分布。周を重ねたときに増えるかを見る
console.log('\n=== 計測（合間の待機を含む）ごとの遅延 ===');
console.log('window                          seconds  meanMs  p99最大  maxMs   >=100ms  >=1s  meanElu' + (hasCg ? '  抑制(回)  抑制(秒)  VM平均コア' : ''));
const byWin = new Map();
for (const w of [...windows, { window: '(soak開始前)' }]) byWin.set(w.window, []);
for (const e of eld) byWin.get(winOf(e.t))?.push(e);
// 計測の区間（次の計測の開始まで。最後は記録の終わりまで）の web の抑制と VM の CPU
const cgCols = (w) => {
	const k = windows.findIndex(x => x.window === w);
	if (!hasCg || k < 0 || windows[k].t == null) return '';
	const inWin = (x) => x.s >= windows[k].t && x.s < (windows[k + 1]?.t ?? Infinity);
	const web = cg.web.filter(inWin), vm = (cg.vm ?? []).filter(inWin);
	if (web.length === 0) return `${'-'.padStart(9)}${'-'.padStart(10)}${'-'.padStart(11)}`;
	// 採取の間隔は一定ではないので、VM の平均は区間の長さで重みを付ける
	const vmCores = sum(vm, x => x.cores * (x.e - x.s)) / sum(vm, x => x.e - x.s);
	return ` ${String(sum(web, x => x.nr)).padStart(8)} ${(sum(web, x => x.ms) / 1000).toFixed(1).padStart(9)} ${(vm.length ? vmCores.toFixed(2) : '-').padStart(10)}`;
};
for (const w of ['(soak開始前)', ...windows.map(x => x.window)]) {
	const es = byWin.get(w) ?? [];
	if (es.length === 0) continue;
	const avg = (f) => es.reduce((a, e) => a + (f(e) ?? 0), 0) / es.length;
	const mx = (f) => Math.max(...es.map(f));
	console.log(`  ${w.padEnd(30)} ${String(es.length).padStart(7)} ${avg(e => e.meanMs).toFixed(1).padStart(8)} ${mx(e => e.p99Ms).toFixed(0).padStart(7)} ${mx(e => e.maxMs).toFixed(0).padStart(8)} ${es.filter(e => e.maxMs >= 100).length.toString().padStart(7)} ${es.filter(e => e.maxMs >= 1000).length.toString().padStart(6)} ${avg(e => e.elu).toFixed(2).padStart(8)}${cgCols(w)}`);
}

// 遅延の大きさごとに、同じ区間に web の CPU の抑制があったかを数える。重なりは同時に起きたことだけを示し、
// 抑制が遅延の原因とは限らない（CPU を使い切るほど処理が溜まれば、抑制も遅延も増える）
if (hasCg) {
	const inSoak = eld.filter(e => e.t >= (windows[0]?.t ?? 0) && e.th != null);
	console.log('\n=== 遅延と web の CPU の抑制の重なり（計測の開始以降の ELD の行）===');
	console.log('maxMs          行数   抑制あり  割合   抑制の中央値(ms)  web コアの中央値');
	const med = (xs) => (xs.length ? xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
	for (const [lo, hi] of [[0, 50], [50, 100], [100, 200], [200, 500], [500, 1000], [1000, Infinity]]) {
		const es = inSoak.filter(e => e.maxMs >= lo && e.maxMs < hi);
		if (es.length === 0) continue;
		const th = es.filter(e => e.th.nr > 0);
		console.log(`  ${`${lo}〜${hi === Infinity ? '' : hi}`.padEnd(10)} ${String(es.length).padStart(6)} ${String(th.length).padStart(8)} ${(th.length / es.length * 100).toFixed(1).padStart(6)}% ${med(th.map(e => e.th.ms)).toFixed(0).padStart(12)} ${med(es.map(e => e.th.cores)).toFixed(2).padStart(16)}`);
	}
	for (const name of ['web', 'db', 'redis']) {
		const xs = cg[name] ?? [];
		console.log(`  ${name}: 抑制 ${sum(xs, x => x.nr)}回・${(sum(xs, x => x.ms) / 1000).toFixed(1)}秒（soak の間の合計）`);
	}
}
