// SPDX-License-Identifier: AGPL-3.0-only
// RUST-02: 計測区間の web の CPU から、張り付き（1コアに張り付いて応答が止まる）の秒数を数える。
// summarize.mjs から使う。判定だけを切り出して、node --test で確かめられるようにしている（cpu-pinned.test.mjs）。

// 1スレッドを使い切った状態とみなす範囲（コア）。上限は Node 版の GC の補助スレッドの分。
// 2026-11-24 の i_auth 25rps で、web が約57秒 1 コアに張り付き、DB は暇なまま要求が詰まった
export const PINNED_MIN_CORES = 0.95;
export const PINNED_MAX_CORES = 1.6;
// この秒数以上張り付いた計測を疑わしいとする
export const PINNED_SUSPECT_SEC = 10;
// CPU の上限（webCpus）のこの割合以上を使った秒を、上限に当たった秒とみなす
export const LIMIT_RATIO = 0.9;

/**
 * cgroup の累積 CPU 時間のサンプルを、隣り合う2点の間の使用コア数の列にする。
 * @param {{ ts: number, cpu: number }[]} samples ts は秒、cpu は累積の usec。時刻順
 * @returns {{ dt: number, cores: number }[]}
 */
export function coreSeries(samples) {
	const out = [];
	for (let k = 1; k < samples.length; k++) {
		const dt = samples[k].ts - samples[k - 1].ts;
		out.push({ dt, cores: dt > 0 ? (samples[k].cpu - samples[k - 1].cpu) / 1e6 / dt : 0 });
	}
	return out;
}

const sumDt = (series, pred) => series.reduce((a, s) => (pred(s.cores) ? a + s.dt : a), 0);

/**
 * 張り付きの判定が当てはまる実装か。
 * 張り付きの印（1コア前後に長くとどまる）は、HTTP を1本のイベントループ（Node 版の master）で受ける実装の止まり方である。
 * Rust 版（tokio のマルチスレッド）は負荷に応じて上限（webCpus）までのコアを使うので、
 * 0.95〜1.6 コアは「1スレッドが使い切られた」ではなく、上限の手前で正しく処理している状態でありうる。
 * target が無い（2026-11-29 より前の）結果は Node 版。
 * @param {string | undefined} target .env の target
 */
export function singleThreadedWeb(target) {
	return target == null || target === '' || target === 'node';
}

/**
 * web の CPU の列から、張り付きの秒数・上限に当たった秒数と、疑わしい点を出す。
 * @param {{ dt: number, cores: number }[]} series
 * @param {{ target?: string, webCpus?: number }} env
 * @returns {{ singleCorePinnedSec: number, cpuLimitSec: number | null, pinnedApplies: boolean, suspect: string | null }}
 */
export function judgeWebCpu(series, { target, webCpus } = {}) {
	const singleCorePinnedSec = sumDt(series, c => c >= PINNED_MIN_CORES && c <= PINNED_MAX_CORES);
	const limit = Number(webCpus);
	const cpuLimitSec = Number.isFinite(limit) && limit > 0 ? sumDt(series, c => c >= limit * LIMIT_RATIO) : null;
	const pinnedApplies = singleThreadedWeb(target);
	const suspect = pinnedApplies && singleCorePinnedSec >= PINNED_SUSPECT_SEC
		? `web pinned at 1 core for ${Math.round(singleCorePinnedSec * 10) / 10}s`
		: null;
	return { singleCorePinnedSec, cpuLimitSec, pinnedApplies, suspect };
}
