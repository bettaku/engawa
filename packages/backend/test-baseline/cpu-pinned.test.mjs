// SPDX-License-Identifier: AGPL-3.0-only
// node --test packages/backend/test-baseline/cpu-pinned.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreSeries, judgeWebCpu, singleThreadedWeb } from './cpu-pinned.mjs';

// 1秒ごとのサンプルを、各秒の使用コア数の列から作る
const samplesFromCores = (cores) => {
	const out = [{ ts: 100, cpu: 0 }];
	for (const c of cores) {
		const last = out[out.length - 1];
		out.push({ ts: last.ts + 1, cpu: last.cpu + c * 1e6 });
	}
	return out;
};
const repeat = (v, n) => Array.from({ length: n }, () => v);

test('coreSeries は累積 CPU 時間を区間ごとのコア数にする', () => {
	const s = coreSeries([{ ts: 10, cpu: 0 }, { ts: 11, cpu: 500_000 }, { ts: 13, cpu: 2_500_000 }, { ts: 13, cpu: 2_600_000 }]);
	assert.deepEqual(s, [{ dt: 1, cores: 0.5 }, { dt: 2, cores: 1 }, { dt: 0, cores: 0 }]);
});

test('Node 版で 1コアに10秒以上張り付くと疑わしい', () => {
	const series = coreSeries(samplesFromCores([...repeat(0.3, 20), ...repeat(1.05, 12), ...repeat(0.3, 20)]));
	const r = judgeWebCpu(series, { target: 'node', webCpus: '2' });
	assert.equal(r.singleCorePinnedSec, 12);
	assert.equal(r.pinnedApplies, true);
	assert.equal(r.suspect, 'web pinned at 1 core for 12s');
	assert.equal(r.cpuLimitSec, 0);
});

test('target の無い古い結果は Node 版として判定する', () => {
	const series = coreSeries(samplesFromCores(repeat(1.2, 15)));
	assert.equal(singleThreadedWeb(undefined), true);
	assert.match(judgeWebCpu(series, {}).suspect ?? '', /pinned/);
});

test('Node 版でも 9秒の張り付きや 1.6 コアを超える秒は数えない', () => {
	const series = coreSeries(samplesFromCores([...repeat(1.0, 9), ...repeat(1.8, 30)]));
	const r = judgeWebCpu(series, { target: 'node', webCpus: '2' });
	assert.equal(r.singleCorePinnedSec, 9);
	assert.equal(r.suspect, null);
	assert.equal(r.cpuLimitSec, 30);
});

test('Rust 版が負荷に応じて 1〜1.6 コアを使い続けても、張り付きとしない', () => {
	// tokio のマルチスレッド（上限2コア）で、上限の手前で処理している状態
	const series = coreSeries(samplesFromCores(repeat(1.3, 60)));
	const r = judgeWebCpu(series, { target: 'rust', webCpus: '2' });
	assert.equal(r.singleCorePinnedSec, 60); // 値は残す（.json で見られる）
	assert.equal(r.pinnedApplies, false);
	assert.equal(r.suspect, null);
	assert.equal(r.cpuLimitSec, 0);
});

test('Rust 版が上限（2コア）まで飽和しても、張り付きとしない。上限に当たった秒は数える', () => {
	const series = coreSeries(samplesFromCores([...repeat(1.2, 5), ...repeat(1.95, 40)]));
	const r = judgeWebCpu(series, { target: 'rust', webCpus: '2' });
	assert.equal(r.suspect, null);
	assert.equal(r.cpuLimitSec, 40);
});

test('webCpus が無いときは上限に当たった秒を出さない', () => {
	const r = judgeWebCpu(coreSeries(samplesFromCores([2, 2])), { target: 'rust' });
	assert.equal(r.cpuLimitSec, null);
});
