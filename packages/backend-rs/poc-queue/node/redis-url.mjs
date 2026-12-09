// SPDX-License-Identifier: AGPL-3.0-only
//
// INTEROP_REDIS_URL を、BullMQ（ioredis）の接続設定に直す。Rust 側（bullmq-official）は URL を
// そのまま使うので、Node 側もポート・DB 番号・認証情報・TLS を同じ値にして、同じ Redis の同じ DB を見る。

export function redisConnectionFromUrl(urlString) {
	const url = new URL(urlString);
	const db = url.pathname.replace(/^\//, '');
	return {
		host: url.hostname,
		port: url.port ? Number(url.port) : 6379,
		...(db ? { db: Number(db) } : {}),
		...(url.username ? { username: decodeURIComponent(url.username) } : {}),
		...(url.password ? { password: decodeURIComponent(url.password) } : {}),
		...(url.protocol === 'rediss:' ? { tls: {} } : {}),
	};
}
