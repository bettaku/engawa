/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import Fastify from 'fastify';
import type { DataSource } from 'typeorm';
import type * as Redis from 'ioredis';
import { readyRef } from '@/boot/ready.js';
import { HEALTH_CHECK_TIMEOUT, HealthServerService } from '@/server/HealthServerService.js';

const ok = () => Promise.resolve('PONG');
const hang = () => new Promise<never>(() => {});

/** 応答は届いているのに、イベントループが期限より長く止まっていて読めていない状態を作る */
const respondDuringStall = () => new Promise<string>(resolve => {
	// check phaseで止めるので、再開後はタイマーが受信の処理より先に動く
	setImmediate(() => {
		fs.stat('.', () => resolve('PONG'));
		const until = Date.now() + HEALTH_CHECK_TIMEOUT + 200;
		while (Date.now() < until) { /* イベントループを止める */ }
	});
});

async function check(deps: { ping?: () => Promise<unknown>; query?: () => Promise<unknown> }) {
	const redis = { ping: ok } as unknown as Redis.Redis;
	const service = new HealthServerService(
		{ ping: deps.ping ?? ok } as unknown as Redis.Redis,
		redis, redis, redis, redis,
		{ query: deps.query ?? ok } as unknown as DataSource,
	);
	const fastify = Fastify();
	fastify.register(service.createServer, { prefix: '/healthz' });
	const startedAt = Date.now();
	const res = await fastify.inject({ method: 'GET', url: '/healthz' });
	const elapsed = Date.now() - startedAt;
	await fastify.close();
	return { status: res.statusCode, cacheControl: res.headers['cache-control'], elapsed };
}

describe('HealthServerService', () => {
	beforeEach(() => {
		readyRef.value = true;
	});

	afterEach(() => {
		readyRef.value = false;
	});

	test('依存がすべて応答すれば200', async () => {
		expect(await check({})).toMatchObject({ status: 200, cacheControl: 'no-store' });
	});

	test('準備ができていなければ503', async () => {
		readyRef.value = false;
		expect((await check({})).status).toBe(503);
	});

	test('依存が失敗すれば、期限を待たずに503', async () => {
		const res = await check({ query: () => Promise.reject(new Error('down')) });
		expect(res.status).toBe(503);
		expect(res.elapsed).toBeLessThan(HEALTH_CHECK_TIMEOUT / 2);
	});

	test.each([
		['Redis', { ping: hang }],
		['PostgreSQL', { query: hang }],
	])('%sが応答しなければ、期限で503', async (_, deps) => {
		const res = await check(deps);
		expect(res).toMatchObject({ status: 503, cacheControl: 'no-store' });
		expect(res.elapsed).toBeGreaterThanOrEqual(HEALTH_CHECK_TIMEOUT - 50);
		expect(res.elapsed).toBeLessThan(HEALTH_CHECK_TIMEOUT + 1500);
	});

	test('イベントループが期限より長く止まっても、応答が届いていれば200', async () => {
		expect((await check({ ping: respondDuringStall })).status).toBe(200);
	});
});
