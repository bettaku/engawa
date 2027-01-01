// SPDX-License-Identifier: AGPL-3.0-only
// 本物の実装は送らない境界・不正な要求を組み立て、../synthetic/requests.json に書く。
// 鍵は mastodon のもの。使い方: node synthetic.mjs（Docker は要らない）
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const { keys } = JSON.parse(readFileSync(new URL('../keys.json', import.meta.url), 'utf8'));
const mastodon = JSON.parse(readFileSync(new URL('../mastodon/requests.json', import.meta.url), 'utf8'));
const follow = mastodon.requests.find(r => r.id === 'follow');
const keyId = /keyId="([^"]+)"/.exec(follow.headers.find(([k]) => k === 'Signature')[1])[1];
const privateKey = createPrivateKey(keys.mastodon.privateKeyPem);
const now = Date.parse(mastodon.now);
const NOW_SEC = now / 1000;
const digestOf = (body, algo = 'sha256') => createHash(algo).update(body).digest('base64');

/**
 * 既定は、そのまま受け入れられる Follow の要求。変えたいところだけを渡す。
 * params: Signature に足す項目（created など） / algorithm: null なら項目を書かない / mutate: 署名した後の変更
 */
function build(id, { url = '/inbox', body = follow.body, headers = {}, signed = ['(request-target)', 'host', 'date', 'digest'], algorithm = 'rsa-sha256', hash = 'sha256', params = {}, key = keyId, authorization = false, mutate } = {}) {
	const h = { host: 'engawa.example', date: new Date(now).toUTCString(), 'content-type': 'application/activity+json', digest: `SHA-256=${digestOf(body)}`, ...headers };
	for (const k of Object.keys(h)) if (h[k] == null) delete h[k];
	const pseudo = { '(request-target)': `post ${url}`, '(created)': params.created, '(expires)': params.expires };
	const signingString = signed.map(k => `${k}: ${pseudo[k] ?? h[k]}`).join('\n');
	const value = [
		`keyId="${key}"`, ...(algorithm ? [`algorithm="${algorithm}"`] : []),
		...Object.entries(params).map(([k, v]) => `${k}=${v}`),
		`headers="${signed.join(' ')}"`, `signature="${sign(hash, Buffer.from(signingString), privateKey).toString('base64')}"`,
	].join(',');
	if (authorization) h.authorization = `Signature ${value}`; else h.signature = value;
	const request = { id, method: 'POST', url, headers: Object.entries(h), body };
	mutate?.(request);
	return request;
}
const setHeader = (name, value) => r => { r.headers = r.headers.map(([k, v]) => [k, k === name ? value : v]); };
const date = offsetSec => ({ date: new Date(now + offsetSec * 1000).toUTCString() });

const requests = [
	build('valid'),
	build('valid-authorization-header', { authorization: true }),
	build('valid-digest-lowercase-name', { headers: { digest: `sha-256=${digestOf(follow.body)}` } }),
	build('algorithm-hs2019', { algorithm: 'hs2019' }),
	build('algorithm-hs2019-sha512', { algorithm: 'hs2019', hash: 'sha512' }),
	build('algorithm-rsa-sha512', { algorithm: 'rsa-sha512', hash: 'sha512' }),
	build('algorithm-missing', { algorithm: null }),
	build('algorithm-unknown', { algorithm: 'rsa-md5' }),
	build('date-300s-old', { headers: date(-300) }),
	build('date-301s-old', { headers: date(-301) }),
	build('date-300s-future', { headers: date(300) }),
	build('date-301s-future', { headers: date(301) }),
	build('date-invalid', { headers: { date: 'not a date' } }),
	build('created-without-date', { algorithm: 'hs2019', params: { created: NOW_SEC }, headers: { date: null }, signed: ['(request-target)', '(created)', 'host', 'digest'] }),
	build('created-with-date', { algorithm: 'hs2019', params: { created: NOW_SEC }, signed: ['(request-target)', '(created)', 'host', 'date', 'digest'] }),
	build('created-301s-future', { algorithm: 'hs2019', params: { created: NOW_SEC + 301 }, signed: ['(request-target)', '(created)', 'host', 'date', 'digest'] }),
	build('expires-301s-ago', { algorithm: 'hs2019', params: { expires: NOW_SEC - 301 }, signed: ['(request-target)', '(expires)', 'host', 'date', 'digest'] }),
	build('not-signed-request-target', { signed: ['host', 'date', 'digest'] }),
	build('not-signed-host', { signed: ['(request-target)', 'date', 'digest'] }),
	build('not-signed-digest', { signed: ['(request-target)', 'host', 'date'] }),
	build('host-mismatch', { headers: { host: 'other.example' } }),
	build('digest-missing', { headers: { digest: null }, signed: ['(request-target)', 'host', 'date'] }),
	build('digest-sha512', { headers: { digest: `SHA-512=${digestOf(follow.body, 'sha512')}` } }),
	build('digest-malformed', { headers: { digest: 'sha256' } }),
	build('digest-two-values', { headers: { digest: `SHA-256=${digestOf(follow.body)},SHA-512=${digestOf(follow.body, 'sha512')}` } }),
	build('body-tampered', { mutate: r => { r.body = r.body.replace('"Follow"', '"Block"'); } }),
	build('body-and-digest-tampered', { mutate: r => { r.body = r.body.replace('"Follow"', '"Block"'); setHeader('digest', `SHA-256=${digestOf(r.body)}`)(r); } }),
	build('url-tampered', { mutate: r => { r.url = '/users/fixturebob/inbox'; } }),
	build('signature-broken', { mutate: r => { setHeader('signature', r.headers.find(([k]) => k === 'signature')[1].replace(/signature="..../, 'signature="AAAA'))(r); } }),
	build('signature-missing', { mutate: r => { r.headers = r.headers.filter(([k]) => k !== 'signature'); } }),
	build('key-id-acct', { key: 'acct:alice@mastodon.example' }),
	build('body-empty', { body: '' }),
	build('body-not-json', { body: 'not json' }),
	build('body-without-type', { body: '{"id":"https://mastodon.example/x"}' }),
];
const out = new URL('../synthetic/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('requests.json', out), `${JSON.stringify({ source: { software: null, note: 'generate/synthetic.mjs が組み立てた、境界・不正な要求' }, now: mastodon.now, key: 'mastodon', requests }, null, '\t')}\n`);
console.log(`synthetic: ${requests.length} requests`);
