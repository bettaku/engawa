/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// RUST-04: 起動済みのサーバーに向ける実行口（Rust版を含む外部target）。
// サーバーは自分で起動する（このadapterは起動しない）。準備（seed・token）は
// CONTRACT_PREPAREで差し替える:
//   none（既定）  何もしない。tokenを使う要求はskipになる
//   sql           CONTRACT_DATABASE_URLのDBにseedの行を入れ、DB検査probeを用意する
//   api           対象サーバー自身のAPIでユーザーとtokenを作る（先頭のsignupがrootになるので新しいDBが前提）
//   <path>.mjs    任意の準備モジュール。export async function prepare(req) を実装する
// カンマ区切りで順に適用する（例: CONTRACT_PREPARE=sql,api）

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContractPrepareRequest, ContractProbes, ContractTarget } from './contract-target.js';
import type { ContractTokens } from './contract.js';

/** 準備手段の差し込み口。必要な分だけ返す（無ければ省略可） */
export type ContractPreparerResult = {
	tokens?: Partial<ContractTokens>;
	probes?: ContractProbes;
	close?(): Promise<void>;
};

export type ContractPreparer = (req: ContractPrepareRequest & { baseUrl: string }) => Promise<ContractPreparerResult | undefined>;

export function externalContractTarget(baseUrl: string): ContractTarget {
	return {
		name: 'external',
		prepare: async req => {
			const url = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
			const tokens: Partial<ContractTokens> = {};
			const probes: ContractProbes = {};
			const closers: (() => Promise<void>)[] = [];

			const closeAll = async () => {
				for (const close of closers) await close();
			};

			try {
				for (const preparer of await resolvePreparers()) {
					const result = await preparer({ ...req, baseUrl: url });
					if (result == null) continue;
					Object.assign(tokens, result.tokens);
					Object.assign(probes, result.probes);
					if (result.close != null) closers.push(result.close);
				}
			} catch (e) {
				// 後のpreparerが失敗すると prepare() は close() を返せないので、ここで先の分を閉じる
				await closeAll();
				throw e;
			}

			return {
				baseUrl: url,
				tokens,
				probes,
				close: closeAll,
			};
		},
	};
}

async function resolvePreparers(): Promise<ContractPreparer[]> {
	const spec = (process.env.CONTRACT_PREPARE ?? 'none')
		.split(',')
		.map(s => s.trim())
		.filter(s => s !== '' && s !== 'none');

	const preparers: ContractPreparer[] = [];
	for (const entry of spec) {
		if (entry === 'sql') {
			preparers.push(sqlPreparer());
		} else if (entry === 'api') {
			preparers.push(apiPreparer());
		} else {
			preparers.push(await modulePreparer(entry));
		}
	}
	return preparers;
}

/** CONTRACT_DATABASE_URLのDBにseedの行を入れ、DBレベルの検査probeを用意する */
function sqlPreparer(): ContractPreparer {
	// TypeORMのentities（src/postgres.ts）を読み込むとconfig.jsが必要になるので、
	// pgドライバで直接SQLを投げる。スキーマの作成・削除は絶対にしない
	// （マイグレーションで作った既存スキーマに行を挿すだけ）。
	// ユーザー・tokenのSQL投入は未対応。api preparerかmodule preparerを使う
	return async ({ seed }) => {
		const url = process.env.CONTRACT_DATABASE_URL;
		if (url == null) throw new Error('CONTRACT_PREPARE=sql requires CONTRACT_DATABASE_URL (postgres://...)');

		const { Client } = await import('pg');
		const db = new Client({ connectionString: url });
		await db.connect();

		try {
			// seed.json のキーはそのままDBの列名（引用付きのcamelCase）
			for (const row of seed?.emojis ?? []) {
				const keys = Object.keys(row);
				const columns = keys.map(k => `"${k}"`).join(', ');
				const params = keys.map((_, i) => `$${i + 1}`).join(', ');
				await db.query(`INSERT INTO "emoji" (${columns}) VALUES (${params})`, keys.map(k => row[k]));
			}
		} catch (e) {
			// 失敗すると close() を返せないので、接続はここで閉じる
			await db.end();
			throw e;
		}

		return {
			probes: {
				tokenLastUsedAt: {
					reset: async token => {
						await db.query('UPDATE "access_token" SET "lastUsedAt" = NULL WHERE "token" = $1', [token]);
					},
					read: async token => {
						const res = await db.query('SELECT "lastUsedAt" FROM "access_token" WHERE "token" = $1', [token]);
						if (res.rows.length === 0) throw new Error(`no access_token row for token ${token}`);
						return res.rows[0].lastUsedAt as Date | null;
					},
				},
			},
			close: async () => {
				await db.end();
			},
		};
	};
}

/** 対象サーバー自身のAPIでユーザーとtokenを作る（signup・admin/suspend-user・miauth/gen-token） */
function apiPreparer(): ContractPreparer {
	return async ({ baseUrl, tokens: needed }) => {
		if (needed.length === 0) return;

		const tokens: Partial<ContractTokens> = {};
		if (needed.includes('suspended')) {
			// 先頭のsignupがrootになる（meta.rootUserId）。新しいDBが前提
			const root = await signup(baseUrl, 'contract_root');
			const carol = await signup(baseUrl, 'contract_carol');
			await apiPost(baseUrl, 'admin/suspend-user', { userId: carol.id }, root.token);
			tokens.suspended = carol.token;
		}
		if (needed.includes('native') || needed.includes('app')) {
			const alice = await signup(baseUrl, 'contract_alice');
			if (needed.includes('native')) tokens.native = alice.token;
			if (needed.includes('app')) {
				const res = await apiPost(baseUrl, 'miauth/gen-token', { session: randomUUID(), permission: [] }, alice.token) as { token?: string };
				if (res.token == null) throw new Error('miauth/gen-token did not return a token');
				tokens.app = res.token;
			}
		}
		return { tokens };
	};
}

/** 任意の準備モジュールを読み込む。export async function prepare(req) があること */
async function modulePreparer(path: string): Promise<ContractPreparer> {
	const mod = await import(pathToFileURL(resolve(path)).href) as { prepare?: ContractPreparer };
	if (typeof mod.prepare !== 'function') {
		throw new Error(`contract preparer ${path} must export 'prepare(req)'`);
	}
	return mod.prepare;
}

async function signup(baseUrl: string, base: string): Promise<{ id: string; token: string }> {
	// ユーザー名は20字まで。再利用したDBで重複しないようランダムな接尾辞を付ける
	const username = `${base.slice(0, 10)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
	const body = await apiPost(baseUrl, 'signup', { username, password: 'test' }) as { id?: string; token?: string };
	if (body.id == null || body.token == null) {
		throw new Error(`signup failed: ${JSON.stringify(body)}`);
	}
	return body as { id: string; token: string };
}

/** test/utils.tsのapi相当。接続先がconfigではなく引数のbaseUrlになる分だけ外部targetでも使える */
async function apiPost(baseUrl: string, path: string, params: Record<string, unknown>, i?: string): Promise<unknown> {
	const res = await fetch(new URL(`api/${path}`, baseUrl), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(i != null ? { ...params, i } : params),
	});
	const text = await res.text();
	if (res.status >= 400) {
		throw new Error(`api preparer: POST ${path} -> ${res.status} ${text.slice(0, 300)}`);
	}
	return text === '' ? null : JSON.parse(text);
}
