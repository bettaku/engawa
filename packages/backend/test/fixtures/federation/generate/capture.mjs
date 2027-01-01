// SPDX-License-Identifier: AGPL-3.0-only
// 受け取る側のサーバーの代わり（Mastodon・Misskey からは engawa.example、Engawa からは peer.example）。届いた要求をそのまま記録する。
// PUT /__case?id=...&status=... で、次から記録する名前と、最初の1件に返す状態コードを決める。
import { createServer } from 'node:https';
import { appendFileSync, readFileSync } from 'node:fs';

const documentsFor = E => ({
	'/users/fixturebob': {
		'@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
		id: `${E}/users/fixturebob`, type: 'Person', preferredUsername: 'bob', name: 'Bob',
		inbox: `${E}/users/fixturebob/inbox`, outbox: `${E}/users/fixturebob/outbox`, followers: `${E}/users/fixturebob/followers`,
		endpoints: { sharedInbox: `${E}/inbox` },
		publicKey: { id: `${E}/users/fixturebob#main-key`, type: 'Key', owner: `${E}/users/fixturebob`, publicKeyPem: readFileSync('/keys/engawa.pub.pem', 'utf8') },
	},
	'/notes/fixturenote': {
		'@context': 'https://www.w3.org/ns/activitystreams',
		id: `${E}/notes/fixturenote`, type: 'Note', attributedTo: `${E}/users/fixturebob`, content: '<p>hello</p>',
		published: '2026-12-31T00:00:00.000Z', to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [`${E}/users/fixturebob/followers`],
	},
});

let current = { id: null, statuses: [] };
createServer({ key: readFileSync('/tls/key.pem'), cert: readFileSync('/tls/cert.pem') }, (req, res) => {
	const chunks = [];
	req.on('data', c => chunks.push(c));
	req.on('end', () => {
		const url = new URL(req.url, `https://${req.headers.host}`);
		const documents = documentsFor(url.origin);
		if (req.method === 'PUT' && url.pathname === '/__case') {
			current = { id: url.searchParams.get('id'), statuses: url.searchParams.getAll('status').map(Number) };
			return res.writeHead(204).end();
		}
		const body = Buffer.concat(chunks);
		const status = current.statuses.shift() ?? (req.method !== 'GET' ? 202 : documents[url.pathname] ? 200 : 404);
		appendFileSync(process.env.CAPTURE_OUT, `${JSON.stringify({
			id: current.id, method: req.method, url: req.url, rawHeaders: req.rawHeaders,
			body: body.length > 0 ? body.toString('utf8') : null, answered: status,
		})}\n`);
		res.writeHead(status, { 'Content-Type': 'application/activity+json' }).end(status === 200 ? JSON.stringify(documents[url.pathname] ?? {}) : '');
	});
}).listen(443, () => console.log('capture ready'));
