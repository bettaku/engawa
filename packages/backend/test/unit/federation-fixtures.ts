/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * RUST-08: 連合のfixture（test/fixtures/federation）を、いまのNode.js版に当てる。
 * 期待値（node-results.json）は、あるべき姿ではなくNode.js版の結果の記録。Rust版は、これと同じ結果になることを確かめる。
 * 記録し直すとき: FEDERATION_FIXTURES_UPDATE=1 pnpm --filter backend vitest test/unit/federation-fixtures.ts
 * 形式: docs/rust-migration/federation-fixtures.md。DB・Redisは使わない。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import httpSignature from '@peertube/http-signature';
import Fastify from 'fastify';
import fastifyRawBody from 'fastify-raw-body';
import * as mfm from 'mfc-js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/_.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import type { IActivity, IObject } from '@/core/activitypub/type.js';
import { ApMfmService } from '@/core/activitypub/ApMfmService.js';
import { ApRequestCreator } from '@/core/activitypub/ApRequestService.js';
import { JsonLdService } from '@/core/activitypub/JsonLdService.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import { MfmService } from '@/core/MfmService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { buildInboxJobDataV2, toParsedSignature } from '@/queue/inbox-job-data.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';
import type { FastifyInstance } from 'fastify';

type FixtureRequest = { id: string; method: 'GET' | 'POST'; url: string; headers: [string, string][]; body: string | null };
type Fixture = { now: string; key: string; requests: FixtureRequest[] };
type Note = { content: string; tag?: IObject[]; _misskey_content?: string };

const dir = new URL('../fixtures/federation/', import.meta.url);
const read = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, dir), 'utf8'));
const { keys } = read<{ keys: Record<string, { privateKeyPem: string; publicKeyPem: string }> }>('keys.json');
const UPDATE = process.env.FEDERATION_FIXTURES_UPDATE === '1';
const expected: Record<string, Record<string, unknown>> = UPDATE ? {} : read('node-results.json');
const actual: Record<string, Record<string, unknown>> = {};

/** 1つの要求の結果を、記録と比べる（記録し直すときは、ためておいて最後に書く） */
function check(group: string, id: string, result: unknown) {
	const normalized = JSON.parse(JSON.stringify(result));
	(actual[group] ??= {})[id] = normalized;
	if (!UPDATE) expect(normalized).toEqual(expected[group]?.[id]);
}

const config = { url: 'https://engawa.example', host: 'engawa.example', hostname: 'engawa.example' } as Config;
const header = (request: FixtureRequest, name: string) => request.headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? '';
const bodyOf = (request: FixtureRequest) => JSON.parse(request.body ?? 'null');

/** 要求の本文（Create・Update の object）にあるノート */
function notesOf(fixture: Fixture): { id: string; note: Note }[] {
	return fixture.requests.flatMap(request => {
		const note = bodyOf(request)?.object;
		return ['Note', 'Question'].includes(note?.type) ? [{ id: request.id, note }] : [];
	});
}

describe('連合のfixture', () => {
	const meta = { enableAuthorizedFetch: false, federation: 'all', blockedHosts: [], federationHosts: [] } as unknown as MiMeta;
	const inbox = vi.fn();
	let publicKeyPem = '';
	let fastify: FastifyInstance;

	beforeAll(async () => {
		// 署名の鍵の取得（DBと連合先への問い合わせ）だけを置き換え、解析・検証・応答は本物を通す
		const authUser = () => ({ user: { host: 'mastodon.example', isSuspended: false, isBot: false }, key: { keyPem: publicKeyPem } });
		const apDbResolverService = {
			getAuthUserFromKeyId: async (keyId: string) => ({ ...authUser(), user: { ...authUser().user, host: new URL(keyId).hostname } }),
			refetchPublicKeyForApId: async () => null,
		};
		const service: ActivityPubServerService = Object.assign(Object.create(ActivityPubServerService.prototype), {
			config, meta, apDbResolverService,
			utilityService: new UtilityService(config, meta),
			queueService: { inbox },
			notesRepository: { findOneBy: async () => null },
		});
		fastify = Fastify();
		await fastify.register(fastifyRawBody, { global: false, encoding: null, runFirst: true });	// ServerService と同じ設定
		fastify.register(service.createServer);
		await fastify.ready();
	});

	afterAll(async () => {
		vi.useRealTimers();
		await fastify.close();
		if (UPDATE) writeFileSync(new URL('node-results.json', dir), `${JSON.stringify(actual, null, '\t')}\n`);
	});

	describe.each(['mastodon', 'misskey', 'synthetic'])('受信: %s', name => {
		const fixture = read<Fixture>(`${name}/requests.json`);

		beforeAll(() => {
			publicKeyPem = keys[fixture.key].publicKeyPem;
			vi.useFakeTimers({ toFake: ['Date'], now: new Date(fixture.now) });
		});

		test.each(fixture.requests.map(r => [r.id, r] as const))('%s', async (id, request) => {
			inbox.mockReset();
			// GETは、署名を要求する設定のときだけ検証する。403なら署名を受け入れず、404なら受け入れたうえでノートがない
			meta.enableAuthorizedFetch = request.method === 'GET';
			const response = await fastify.inject({
				method: request.method, url: request.url, payload: request.body ?? undefined,
				headers: Object.fromEntries(request.headers.filter(([k]) => !['connection', 'content-length'].includes(k.toLowerCase()))),
			});

			const result: Record<string, unknown> = { status: response.statusCode };
			if (inbox.mock.calls.length > 0) {
				const [activity, parsed, raw] = inbox.mock.calls[0] as Parameters<typeof buildInboxJobDataV2>;
				const job = buildInboxJobDataV2(activity, parsed, raw);
				result.signature = job.signature;
				// 応答は署名の検証より前に返る。検証はinboxのジョブ（InboxProcessorService）が行う
				result.keyIdAccepted = !job.signature.keyId.toLowerCase().startsWith('acct:');
				result.signatureVerified = httpSignature.verifySignature(toParsedSignature(job), publicKeyPem);
				expect(activity).toEqual(bodyOf(request));
			}
			check(`receive/${name}`, id, result);
		});
	});

	describe('受信: LD-Signature', () => {
		const fixture = read<Fixture>('mastodon/requests.json');
		const signed = fixture.requests.filter(r => bodyOf(r)?.signature != null);

		test.each(signed.map(r => [r.id, r] as const))('mastodon %s', async (id, request) => {
			const fetched: string[] = [];
			const http = { send: async (url: string) => { fetched.push(url); throw new Error('no network'); } } as unknown as HttpRequestService;
			const jsonLd = new JsonLdService(http).use();
			// InboxProcessorService と同じ順に処理する
			const activity = bodyOf(request) as IActivity;
			const ldSignature = activity.signature;
			delete activity.signature;
			let result: Record<string, unknown>;
			try {
				const compacted = await jsonLd.compact(activity) as IActivity;
				jsonLd.checkForForbiddenDirectives(compacted);
				compacted.signature = ldSignature;
				jsonLd.freeze();
				result = { verified: await jsonLd.verifyRsaSignature2017(compacted, keys.mastodon.publicKeyPem) };
			} catch (e) {
				result = { error: (e as Error).name };
			}
			check('ld-signature/mastodon', id, { ...result, fetched });
		});
	});

	describe.each(['mastodon', 'misskey', 'engawa'])('受信したHTMLからMFMへ: %s', name => {
		const notes = notesOf(read<Fixture>(`${name}/requests.json`));

		test.each(notes)('$id', ({ id, note }) => {
			const service = new ApMfmService(new MfmService(config));
			check(`html-to-mfm/${name}`, id, service.htmlToMfm(note.content, note.tag));
		});
	});

	describe('送信: engawa', () => {
		const fixture = read<Fixture>('engawa/requests.json');

		beforeAll(() => {
			vi.useFakeTimers({ toFake: ['Date'], now: new Date(fixture.now) });
		});

		test.each(fixture.requests.map(r => [r.id, r] as const))('%s: 同じ鍵・時刻・本文から、同じ署名を作る', (id, request) => {
			const key = { keyId: /keyId="([^"]+)"/.exec(header(request, 'signature'))?.[1] ?? '', privateKeyPem: keys.engawa.privateKeyPem };
			const url = `https://${header(request, 'host')}${request.url}`;
			const created = request.method === 'POST'
				? ApRequestCreator.createSignedPost({ key, url, body: request.body ?? '', additionalHeaders: {} })
				: ApRequestCreator.createSignedGet({ key, url, additionalHeaders: {} });
			for (const [k, v] of Object.entries(created.request.headers)) expect([k, header(request, k.toLowerCase())]).toEqual([k, v]);

			// 受け取った側が、届いた要求から組み立て直して検証した結果
			const headers = Object.fromEntries(request.headers.map(([k, v]) => [k.toLowerCase(), v]));
			const parsed = httpSignature.parseRequest({ method: request.method, url: request.url, headers } as never, { authorizationHeaderName: 'signature' });
			check('send/engawa', id, { signingString: created.signingString, verifiedByReceiver: httpSignature.verifySignature(parsed, keys.engawa.publicKeyPem) });
		});

		test.each(fixture.requests.filter(r => r.body != null).map(r => [r.id, r] as const))('%s: @context は contexts.ts と同じ', (_id, request) => {
			expect(bodyOf(request)['@context']).toEqual(CONTEXT);
		});

		// 引用は、HTMLの末尾に引用元へのリンク（RE: …）が足されるので除く
		const withSource = notesOf(fixture).filter(({ id, note }) => note._misskey_content != null && id !== 'create-note-quote');
		test.each(withSource)('$id: MFMから同じHTMLを作る', ({ note }) => {
			expect(new MfmService(config).toHtml(mfm.parse(note._misskey_content ?? ''), [])).toBe(note.content);
		});
	});

	test('記録にあるものは、すべて確かめた', () => {
		if (UPDATE) return;
		const ids = (x: typeof actual) => Object.entries(x).flatMap(([group, results]) => Object.keys(results).map(id => `${group} ${id}`)).sort();
		expect(ids(actual)).toEqual(ids(expected));
	});
});
