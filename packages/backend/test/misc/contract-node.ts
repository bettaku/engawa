/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// RUST-04: Node.js版のadapter。既存のE2Eが前提にするもの（テストサーバー・TypeORM・
// API経由のユーザー作成）を包む。サーバーの起動自体はvitestのglobalSetupが行う

import { MiAccessToken } from '@/models/AccessToken.js';
import { MiEmoji } from '@/models/Emoji.js';
import { api, createAppToken, initTestDb, port, signup } from '../utils.js';
import type { ContractProbes, ContractTarget } from './contract-target.js';
import type { ContractTokens } from './contract.js';
import type { DataSource } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';

export function nodeContractTarget(): ContractTarget {
	return {
		name: 'node',
		prepare: async ({ seed, tokens: needed }) => {
			// DBが要るのはseed投入・token作成・probe提供のときだけ
			const needsDb = (seed?.emojis?.length ?? 0) > 0 || needed.length > 0;
			let db: DataSource | undefined;
			const tokens: Partial<ContractTokens> = {};
			try {
				if (needsDb) {
					db = await initTestDb(true);
					if (seed?.emojis != null && seed.emojis.length > 0) {
						await db.getRepository(MiEmoji).insert(seed.emojis as QueryDeepPartialEntity<MiEmoji>[]);
					}
				}

				if (needed.includes('suspended')) {
					// 先頭のsignupがrootになる（meta.rootUserId）。凍結にrootが要るので最初に作る
					const root = await signup({ username: 'contract_root' });
					const carol = await signup({ username: 'contract_carol' });
					await api('admin/suspend-user', { userId: carol.id }, root);
					tokens.suspended = carol.token;
				}
				if (needed.includes('native') || needed.includes('app')) {
					const alice = await signup({ username: 'contract_alice' });
					if (needed.includes('native')) tokens.native = alice.token;
					if (needed.includes('app')) tokens.app = await createAppToken(alice, []);
				}
			} catch (e) {
				// 失敗すると prepare() は close() を返せないので、取得済みのDBはここで閉じる
				await db?.destroy();
				throw e;
			}

			let probes: ContractProbes = {};
			if (db != null) {
				const conn = db;
				probes = {
					tokenLastUsedAt: {
						reset: async token => {
							await conn.getRepository(MiAccessToken).update({ token }, { lastUsedAt: null });
						},
						read: async token => (await conn.getRepository(MiAccessToken).findOneByOrFail({ token })).lastUsedAt,
					},
				};
			}

			return {
				baseUrl: `http://127.0.0.1:${port}/`,
				tokens,
				probes,
				close: async () => {
					await db?.destroy();
				},
			};
		},
	};
}
