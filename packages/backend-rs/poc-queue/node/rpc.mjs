// SPDX-License-Identifier: AGPL-3.0-only
//
// Unix socket上のHTTP/JSONクライアント。Node.js標準の http.request のみを使い、
// 「内部RPCはUnix socketまたはアクセスを制限した内部ネットワーク」（計画§5.1）と
// 「呼び出し元認証、入力検証、期限、trace ID、operation ID」（同）をPoC規模で満たす。

import http from 'node:http';

const SOCK = process.env.POC_SOCK ?? '/tmp/engawa-poc-queue.sock';
const TOKEN = process.env.POC_TOKEN ?? 'dev-poc-token';

function request(path, { method = 'GET', body, timeoutMs = 0, traceId } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body == null ? null : JSON.stringify(body);
		const req = http.request({
			socketPath: SOCK,
			path,
			method,
			headers: {
				'content-type': 'application/json',
				'x-internal-auth': TOKEN,
				...(traceId ? { 'x-trace-id': traceId } : {}),
				...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
			},
		}, (res) => {
			let data = '';
			res.on('data', (c) => { data += c; });
			res.on('end', () => {
				let parsed = {};
				try { parsed = data ? JSON.parse(data) : {}; } catch { /* ignore */ }
				resolve({ status: res.statusCode, body: parsed });
			});
		});
		req.on('error', reject);
		if (timeoutMs > 0) {
			req.setTimeout(timeoutMs, () => {
				const err = new Error(`rpc timeout after ${timeoutMs}ms`);
				err.name = 'RpcTimeout';
				req.destroy(err);
			});
		}
		if (payload) req.write(payload);
		req.end();
	});
}

export function rpcPostJob({ operationId, workMs, dedup, timeoutMs, traceId }) {
	return request('/jobs', {
		method: 'POST',
		body: { operationId, workMs, dedup },
		timeoutMs,
		traceId,
	});
}

export function rpcGetOperation(operationId) {
	return request(`/operations/${operationId}`);
}

export function rpcListOperations() {
	return request('/operations');
}

export function rpcHealth() {
	return request('/healthz');
}
