// SPDX-License-Identifier: AGPL-3.0-only
// Misskey または Engawa のサーバーを起動し、APIを呼んで、連合先（RECEIVER）宛ての要求を実際に送らせる。
// 署名・本文・ヘッダーは、すべて起動したサーバー自身が作る。鍵だけを固定のものに差し替える。
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const { SOFTWARE, RECEIVER, ENTRY } = process.env;
const BACKEND = import.meta.dirname;
const host = new URL(RECEIVER).host;
const admin = new pg.Client({ host: 'db', user: 'postgres' });
await admin.connect();
await admin.query('CREATE DATABASE misskey');
await admin.end();
execFileSync('pnpm', ['migrate'], { stdio: ['ignore', 'ignore', 'inherit'], cwd: BACKEND });
const db = new pg.Client({ host: 'db', user: 'postgres', database: 'misskey' });
await db.connect();
// 作られるアカウントの鍵を、すべて固定のものにする（GETは利用者ではなく、サーバー自身のアカウントが署名する）
const quote = path => `'${readFileSync(path, 'utf8')}'`;
await db.query(`
	CREATE FUNCTION fixture_keypair() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		NEW."publicKey" := ${quote(`/keys/${SOFTWARE}.pub.pem`)}; NEW."privateKey" := ${quote(`/keys/${SOFTWARE}.pem`)}; RETURN NEW;
	END $$;
	CREATE TRIGGER fixture_keypair BEFORE INSERT ON user_keypair FOR EACH ROW EXECUTE FUNCTION fixture_keypair();
`);

const server = spawn('node', ['--import', '/generate/clock.mjs', ENTRY], { cwd: BACKEND, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production' } });
for (let i = 0; ; i++) {
	if (await fetch('http://127.0.0.1:3000/healthz').then(r => r.ok, () => false)) break;
	if (i > 120) throw new Error('Misskey did not start');
	await sleep(1000);
}

let token;
async function api(endpoint, body = {}) {
	const res = await fetch(`http://127.0.0.1:3000/api/${endpoint}`, {
		method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${endpoint}: ${res.status} ${text}`);
	return text === '' ? null : JSON.parse(text);
}

const captured = () => readFileSync('/out/captured.ndjson', 'utf8').split('\n').filter(x => x).map(x => JSON.parse(x));
// 次に届く要求に名前を付けて fn を実行し、署名つきの要求が届くまで待つ
async function capture(id, fn) {
	await fetch(`${RECEIVER}/__case?id=${id}`, { method: 'PUT' });
	const result = await fn();
	for (let i = 0; i < 100; i++) {
		if (captured().some(r => r.id === id && r.rawHeaders.some(h => h.toLowerCase() === 'signature'))) {
			await sleep(300);	// 続けて届くものを待つ
			return result;
		}
		await sleep(100);
	}
	throw new Error(`no request was captured: ${id}`);
}

const alice = await api('admin/accounts/create', { username: 'alice', password: 'fixture-password', setupPassword: 'fixture' });
token = alice.token;
await api('admin/update-meta', { federation: 'all' });
await sleep(1000);	// 設定がワーカーに伝わるのを待つ
await db.query(`INSERT INTO emoji (id, "updatedAt", name, host, "originalUrl", "publicUrl", type, aliases) VALUES ('fixtureemoji', '2027-01-01', 'fixture', NULL, 'https://${SOFTWARE}.example/files/fixture.png', 'https://${SOFTWARE}.example/files/fixture.png', 'image/png', '{}')`);

const bob = (await api('ap/show', { uri: `${RECEIVER}/users/fixturebob` })).object;
const bobNote = (await api('ap/show', { uri: `${RECEIVER}/notes/fixturenote` })).object;
await db.query(`INSERT INTO following (id, "followeeId", "followerId", "followerHost", "followerInbox", "followerSharedInbox") VALUES ('fixturefollow', $1, $2, '${host}', $3, $4)`,
	[alice.id, bob.id, `${RECEIVER}/users/fixturebob/inbox`, `${RECEIVER}/inbox`]);

const create = body => api('notes/create', body).then(r => r.createdNote);
const note = await capture('create-note-public', () => create({ text: `@bob@${host} こんにちは <b> & #fixture :fixture:\n改行\n\nhttps://example.com/path?a=1&b=2` }));
await capture('create-note-mfm', () => create({ text: '**太字** $[tada.speed=2s ぴかぴか] `code` <center>中央</center>\n> 引用' }));
await capture('create-note-mfm-more', () => create({ text: '*斜体* ~~打ち消し~~ <small>小</small> [リンク](https://example.com/) ?[静かなリンク](https://example.com/)\n```js\nconst a = 1 < 2;\n```\n$[ruby 漢字 かんじ] $[unixtime 1798761600] \\(x^2\\) <plain>**そのまま**</plain>\n検索語 検索' }));
await capture('create-note-cw', () => create({ text: '本文', cw: '注意', visibility: 'home' }));
await capture('create-note-followers', () => create({ text: 'followers only', visibility: 'followers' }));
await capture('create-note-specified', () => create({ text: 'direct', visibility: 'specified', visibleUserIds: [bob.id] }));
await capture('create-note-reply', () => create({ text: `@bob@${host} reply`, replyId: bobNote.id }));
await capture('create-note-quote', () => create({ text: 'quote', renoteId: bobNote.id }));
await capture('create-question', () => create({ text: 'どちら？', poll: { choices: ['a', 'b'], multiple: false, expiredAfter: 86400000 } }));
await capture('announce', () => create({ renoteId: bobNote.id }));
await capture('follow', () => api('following/create', { userId: bob.id }));
await capture('undo-follow', () => api('following/requests/cancel', { userId: bob.id }));
await capture('like-unicode', () => api('notes/reactions/create', { noteId: bobNote.id, reaction: '👍' }));
await capture('undo-like', () => api('notes/reactions/delete', { noteId: bobNote.id }));
await capture('like-custom-emoji', () => api('notes/reactions/create', { noteId: bobNote.id, reaction: ':fixture:' }));
await capture('update-person', () => api('i/update', { name: 'Alice (更新)', description: '自己紹介 **MFM** #fixture', isCat: true }));
// URLとidが違うのでAPIは失敗を返すが、署名つきの要求は届く（クエリが署名対象に入ることを見るため）
await capture('signed-get', () => api('ap/get', { uri: `${RECEIVER}/notes/fixturenote?a=1` }).catch(() => null));
await capture('delete-note', () => api('notes/delete', { noteId: note.id }));

writeFileSync('/out/actor.json', JSON.stringify(await fetch(`http://127.0.0.1:3000/users/${alice.id}`, { headers: { Accept: 'application/activity+json' } }).then(r => r.json()), null, 2));
server.kill();
await db.end();
console.log('done');
process.exit(0);
