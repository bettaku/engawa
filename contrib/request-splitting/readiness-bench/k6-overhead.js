// readiness ゲートの要求ごとの上乗せを測る（orch c15）。run.sh overhead から呼ぶ。
//   TARGET   : 要求先のURL（compose のネットワーク内の名前で書く。例 http://edge/api/ping）
//   MODE     : open（RATE 要求/秒を一定で送る。遅延の比較用）| closed（VUS 本を回し続ける。上限の比較用）
//   RATE / VUS / DURATION
// 結果は handleSummary で JSON 1行を標準出力へ書く。
import http from 'k6/http';
import { check } from 'k6';

const target = __ENV.TARGET;
const mode = __ENV.MODE || 'open';
const duration = __ENV.DURATION || '20s';

export const options = {
	discardResponseBodies: true,
	summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
	scenarios: mode === 'open'
		? {
			bench: {
				executor: 'constant-arrival-rate',
				rate: Number(__ENV.RATE || 200),
				timeUnit: '1s',
				duration,
				preAllocatedVUs: 50,
				maxVUs: 400,
			},
		}
		: {
			bench: {
				executor: 'constant-vus',
				vus: Number(__ENV.VUS || 32),
				duration,
			},
		},
};

const params = { headers: { 'Content-Type': 'application/json' } };

export default function () {
	const res = http.post(target, '{}', params);
	check(res, { 'status 200': (r) => r.status === 200 });
}

export function handleSummary(data) {
	const d = data.metrics.http_req_duration.values;
	const out = {
		target,
		mode,
		rate: mode === 'open' ? Number(__ENV.RATE || 200) : null,
		vus: mode === 'closed' ? Number(__ENV.VUS || 32) : null,
		reqs: data.metrics.http_reqs.values.count,
		rps: Math.round(data.metrics.http_reqs.values.rate * 10) / 10,
		failed: data.metrics.http_req_failed.values.rate,
		ms: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
	};
	return { stdout: `${JSON.stringify(out)}\n` };
}
