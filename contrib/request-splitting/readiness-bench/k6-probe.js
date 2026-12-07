// 切り戻し時間の測定用の probe（orch c15）。run.sh failover から呼ぶ。
// compose のネットワークの中から、edge へ一定間隔で POST /api/ping を送り（応答を待たずに次を送る）、
// 別に Rust版の /healthz を直接 20ms ごとに照会する。要求ごとに JSON 1行をログへ書く
// （--log-format raw で、probe.py analyze が読む）。ホストのポート転送を通さないため、
// Docker Desktop の転送が切った接続を障害と取り違えない。
import http from 'k6/http';

const duration = __ENV.DURATION || '60s';
const timeout = __ENV.TIMEOUT || '30s';

export const options = {
	discardResponseBodies: true,
	scenarios: {
		ping: {
			executor: 'constant-arrival-rate',
			exec: 'ping',
			rate: Number(__ENV.RATE || 50),
			timeUnit: '1s',
			duration,
			preAllocatedVUs: 100,
			maxVUs: 3000,
		},
		healthz: {
			executor: 'constant-arrival-rate',
			exec: 'healthz',
			rate: 50,
			timeUnit: '1s',
			duration,
			preAllocatedVUs: 20,
			maxVUs: 3000,
		},
	},
};

function record(kind, t0, res) {
	console.log(JSON.stringify({
		kind,
		t0: t0 / 1000,
		t1: Date.now() / 1000,
		status: res.status,
		impl: res.headers['X-Engawa-Impl'] || null,
		error: res.status === 0 ? (res.error_code ? `k6:${res.error_code}` : 'k6') : undefined,
	}));
}

export function ping() {
	const t0 = Date.now();
	const res = http.post(__ENV.TARGET || 'http://edge/api/ping', '{}', { headers: { 'Content-Type': 'application/json' }, timeout });
	record('ping', t0, res);
}

export function healthz() {
	const t0 = Date.now();
	const res = http.get(__ENV.HEALTHZ || 'http://rustnet:3001/healthz', { timeout: '3s' });
	record('healthz', t0, res);
}
