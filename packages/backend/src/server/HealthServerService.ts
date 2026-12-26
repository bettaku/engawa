/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { bindThis } from '@/decorators.js';
import { DI } from '@/di-symbols.js';
import { readyRef } from '@/boot/ready.js';
import type { FastifyInstance, FastifyPluginOptions } from 'fastify';

/**
 * 依存（Redis・PostgreSQL）の確認を打ち切る時間。Rust版の`HEALTH_CHECK_TIMEOUT`と同じ値にする。
 * ioredisとpgは、接続したまま応答しない相手を既定では待ち続ける。
 */
export const HEALTH_CHECK_TIMEOUT = 2000;

/**
 * `checks`が`ms`以内に終わらなければ失敗にする。
 *
 * イベントループが止まっていた直後は、届いている応答を読む前にタイマーが先に動く。
 * それを依存の異常と取り違えないよう、`setImmediate`を1回挟み、受信の処理を先に済ませてから失敗にする。
 */
async function withTimeout(checks: Promise<unknown>, ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			checks,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => setImmediate(() => reject(new Error('health check timed out'))), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

@Injectable()
export class HealthServerService {
	constructor(
		@Inject(DI.redis)
		private redis: Redis.Redis,

		@Inject(DI.redisForPub)
		private redisForPub: Redis.Redis,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.redisForTimelines)
		private redisForTimelines: Redis.Redis,

		@Inject(DI.redisForReactions)
		private redisForReactions: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,
	) {}

	@bindThis
	public createServer(fastify: FastifyInstance, options: FastifyPluginOptions, done: (err?: Error) => void) {
		fastify.get('/', async (request, reply) => {
			reply.code(await withTimeout(Promise.all([
				new Promise<void>((resolve, reject) => readyRef.value ? resolve() : reject()),
				this.redis.ping(),
				this.redisForPub.ping(),
				this.redisForSub.ping(),
				this.redisForTimelines.ping(),
				this.redisForReactions.ping(),
				this.db.query('SELECT 1'),
			]), HEALTH_CHECK_TIMEOUT).then(() => 200, () => 503));
			reply.header('Cache-Control', 'no-store');
		});

		done();
	}
}
