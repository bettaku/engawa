/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { api, makeStreamCatcher, post, signup, uploadFile } from '../utils.js';
import type * as misskey from 'cherrypick-js';

describe('Drive', () => {
	let alice: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;

	// URLからの取得元。外部のサイトに頼らないよう、test/resources/ のファイルをここから配る
	// （プライベートアドレスへの接続を拒むのはNODE_ENV=productionのときだけなので、テストサーバーからは届く）
	let fileServer: FastifyInstance;
	let fileServerUrl: string;

	beforeAll(async () => {
		alice = await signup({ username: 'alice' });
		bob = await signup({ username: 'bob' });

		const jpg = await readFile(new URL('../resources/192.jpg', import.meta.url));
		fileServer = Fastify();
		fileServer.get('/192.jpg', (_, reply) => reply.type('image/jpeg').send(jpg));
		fileServer.get('/unavailable.jpg', (_, reply) => reply.code(503).send('unavailable'));
		fileServerUrl = await fileServer.listen({ host: '127.0.0.1', port: 0 });
	}, 1000 * 60 * 2);

	afterAll(async () => {
		await fileServer.close();
	});

	/** URLからのアップロードを頼み、APIの応答と、完了の通知で届いたファイルを返す */
	async function uploadFromUrl(url: string) {
		const marker = Math.random().toString();

		const catcher = makeStreamCatcher(
			alice,
			'main',
			(msg) => msg.type === 'urlUploadFinished' && msg.body.marker === marker,
			(msg) => msg.body.file,
			10 * 1000);

		const res = await api('drive/files/upload-from-url', {
			url,
			marker,
			force: true,
		}, alice);

		return { res, file: await catcher };
	}

	test('ファイルURLからアップロードできる', async () => {
		const { res, file } = await uploadFromUrl(`${fileServerUrl}/192.jpg`);

		assert.strictEqual(res.status, 204);
		assert.strictEqual(file.name, '192.jpg');
		assert.strictEqual(file.type, 'image/jpeg');
	});

	test('ファイルURLの取得に失敗しても、サーバーは動き続ける', async () => {
		const failed = await api('drive/files/upload-from-url', {
			url: `${fileServerUrl}/unavailable.jpg`,
			force: true,
		}, alice);

		// 取得は応答のあとに進むので、失敗してもAPIは成功を返す
		assert.strictEqual(failed.status, 204);

		// 失敗が処理されないと、テストサーバーのプロセスごと落ちる
		const { file } = await uploadFromUrl(`${fileServerUrl}/192.jpg`);
		assert.strictEqual(file.name, '192.jpg');
	});

	test('ローカルからアップロードできる', async () => {
		// APIレスポンスを直接使用するので utils.js uploadFile が通過することで成功とする

		const res = await uploadFile(alice, { path: '192.jpg', name: 'テスト画像' });

		assert.strictEqual(res.body?.name, 'テスト画像.jpg');
		assert.strictEqual(res.body.type, 'image/jpeg');
	});

	test('添付ノート一覧を取得できる', async () => {
		const ids = (await Promise.all([uploadFile(alice), uploadFile(alice), uploadFile(alice)])).map(elm => elm.body!.id);

		const note0 = await post(alice, { fileIds: [ids[0]] });
		const note1 = await post(alice, { fileIds: [ids[0], ids[1]] });

		const attached0 = await api('drive/files/attached-notes', { fileId: ids[0] }, alice);
		assert.strictEqual(attached0.body.length, 2);
		assert.strictEqual(attached0.body[0].id, note1.id);
		assert.strictEqual(attached0.body[1].id, note0.id);

		const attached1 = await api('drive/files/attached-notes', { fileId: ids[1] }, alice);
		assert.strictEqual(attached1.body.length, 1);
		assert.strictEqual(attached1.body[0].id, note1.id);

		const attached2 = await api('drive/files/attached-notes', { fileId: ids[2] }, alice);
		assert.strictEqual(attached2.body.length, 0);
	});

	test('添付ノート一覧は他の人から見えない', async () => {
		const file = await uploadFile(alice);

		await post(alice, { fileIds: [file.body!.id] });

		const res = await api('drive/files/attached-notes', { fileId: file.body!.id }, bob);
		assert.strictEqual(res.status, 400);
		assert.strictEqual('error' in res.body, true);
	});
});
