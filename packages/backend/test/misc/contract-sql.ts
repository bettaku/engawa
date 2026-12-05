/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// RUST-04（c24）: 契約試験の準備をSQLだけで行う部品。Node.js版のadapter（TypeORMの接続）と
// 外部target（pgドライバ）の両方から使う。signupなどのAPIに頼らないので、Rust版だけの環境でも
// 認証付きの要求を準備できる。
// src/ は読み込まない（@/config.js を通して loadConfig() が要るため）。行の形は src/core/SignupService.ts
// と src/server/api/endpoints/miauth/gen-token.ts が入れるものに合わせている。スキーマの作成・削除はしない

import { generateKeyPair, randomInt, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { ContractProbes } from './contract-target.js';
import type { ContractTokens } from './contract.js';

/** プレースホルダー（$1, $2, ...）付きのSQLを1文実行し、行を返す */
export type ContractSqlExec = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** seed.jsonの行を入れる。seed.jsonのキーはそのままDBの列名（引用付きのcamelCase） */
export async function insertContractSeed(exec: ContractSqlExec, seed: { emojis?: Record<string, unknown>[] } | null): Promise<void> {
	for (const row of seed?.emojis ?? []) {
		const keys = Object.keys(row);
		const columns = keys.map(k => `"${k}"`).join(', ');
		const params = keys.map((_, i) => `$${i + 1}`).join(', ');
		await exec(`INSERT INTO "emoji" (${columns}) VALUES (${params})`, keys.map(k => row[k]));
	}
}

/**
 * 要求で使うtokenのユーザーとtokenを、行として直接入れる。
 * - native: ローカルユーザー（user・user_profile・user_keypair・used_username）の user.token
 * - app: nativeと同じユーザーに、miauth/gen-token と同じ形の access_token（appIdなし・権限なし）
 * - suspended: 別のローカルユーザーを isSuspended=true で入れ、その user.token
 *
 * API経由と違い、meta.rootUserId は設定しない（凍結に管理者が要らないため。meta は触らない）。
 * ユーザー名には乱数の接尾辞を付けるので、同じDBに何度入れても衝突しない
 */
export async function insertContractUsers(exec: ContractSqlExec, needed: readonly (keyof ContractTokens)[]): Promise<Partial<ContractTokens>> {
	const tokens: Partial<ContractTokens> = {};

	if (needed.includes('native') || needed.includes('app')) {
		const alice = await insertLocalUser(exec, 'contract_alice', { isSuspended: false });
		if (needed.includes('native')) tokens.native = alice.token;
		if (needed.includes('app')) tokens.app = await insertMiauthToken(exec, alice.id);
	}
	if (needed.includes('suspended')) {
		const carol = await insertLocalUser(exec, 'contract_carol', { isSuspended: true });
		tokens.suspended = carol.token;
	}

	return tokens;
}

/** access_token.lastUsedAt の検査（DBレベルなので両実装で使える） */
export function contractTokenLastUsedAtProbe(exec: ContractSqlExec): NonNullable<ContractProbes['tokenLastUsedAt']> {
	return {
		reset: async token => {
			await exec('UPDATE "access_token" SET "lastUsedAt" = NULL WHERE "token" = $1', [token]);
		},
		read: async token => {
			const rows = await exec('SELECT "lastUsedAt" FROM "access_token" WHERE "token" = $1', [token]);
			if (rows.length === 0) throw new Error(`no access_token row for token ${token}`);
			return rows[0].lastUsedAt as Date | null;
		},
	};
}

async function insertLocalUser(exec: ContractSqlExec, base: string, opts: { isSuspended: boolean }): Promise<{ id: string; token: string }> {
	// ユーザー名は20字まで（validateLocalUsername）。再利用したDBで重複しないよう乱数の接尾辞を付ける
	const username = `${base.slice(0, 10)}_${rndstr(8, LOWER_DIGITS)}`;
	const id = genContractId();
	// ネイティブtokenは16字（src/misc/token.ts の isNativeUserToken は長さで見分ける）
	const token = rndstr(16, LU_CHARS);
	const { publicKey, privateKey } = await generateKeyPairAsync('rsa', {
		modulusLength: 2048,
		publicKeyEncoding: { type: 'spki', format: 'pem' },
		privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
	});

	// 1文ずつ送る（TypeORMの接続は文ごとにプールから借りるので、BEGIN/COMMITで囲めない）。
	// 途中で失敗した行は残るが、ユーザー名が毎回違うので次の準備は妨げない
	await exec(
		'INSERT INTO "user" ("id", "username", "usernameLower", "host", "token", "isSuspended") VALUES ($1, $2, $3, NULL, $4, $5)',
		[id, username, username.toLowerCase(), token, opts.isSuspended],
	);
	await exec('INSERT INTO "user_keypair" ("userId", "publicKey", "privateKey") VALUES ($1, $2, $3)', [id, publicKey, privateKey]);
	// signupと同じく autoAcceptFollowed=true。パスワードは入れない（契約試験はtokenだけで認証する）
	await exec('INSERT INTO "user_profile" ("userId", "autoAcceptFollowed") VALUES ($1, true)', [id]);
	await exec('INSERT INTO "used_username" ("username", "createdAt") VALUES ($1, $2)', [username.toLowerCase(), new Date()]);

	return { id, token };
}

async function insertMiauthToken(exec: ContractSqlExec, userId: string): Promise<string> {
	// miauth/gen-token と同じ形: tokenとhashに同じ32字、発行時点を lastUsedAt に入れる
	const token = rndstr(32, LU_CHARS);
	const now = new Date();
	await exec(
		'INSERT INTO "access_token" ("id", "lastUsedAt", "session", "userId", "token", "hash", "permission") VALUES ($1, $2, $3, $4, $5, $5, $6)',
		[genContractId(now.getTime()), now, randomUUID(), userId, token, []],
	);
	return token;
}

const generateKeyPairAsync = promisify(generateKeyPair);

const LOWER_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
const LU_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function rndstr(length: number, chars: string): string {
	let s = '';
	for (let i = 0; i < length; i++) s += chars[randomInt(chars.length)];
	return s;
}

const TIME2000 = 946684800000;

/**
 * aidx（.github/cherrypick/test.yml の id: aidx）と同じ形のID。時刻8字 + 乱数8字。
 * IDから作成日時を読む処理（idService.parse）があるので、時刻の部分はaidxの規則に合わせる。
 * aidx以外の方式（aid・meidなど）の設定に向けると、IDから読む日時が正しくならない
 */
function genContractId(time = Date.now()): string {
	return Math.max(time - TIME2000, 0).toString(36).padStart(8, '0').slice(-8) + rndstr(8, LOWER_DIGITS);
}
