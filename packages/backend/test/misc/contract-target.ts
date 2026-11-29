/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// RUST-04: 契約試験の実行対象（adapter）。検証側（contract-suite.ts）は prepare() の戻り値
// （接続先URL・token・検査probe）だけを見る。起動・seed投入・tokenの用意など実装固有の処理は
// target ごとの実装に閉じる

import { externalContractTarget } from './contract-external.js';
import type { ContractTokens } from './contract.js';

/** 契約試験の準備の結果。検証側はこれだけを使う */
export type ContractPrepared = {
	/** 要求の送り先（例: http://127.0.0.1:61812/） */
	baseUrl: string;
	/** 要求のauthに対応するtoken。targetが用意できない種類は省略され、そのtokenを使う要求はskipになる */
	tokens: Partial<ContractTokens>;
	/** 実装をまたいで使える任意の検査。targetが提供しない検査は、その検査を使うテストがskipになる */
	probes: ContractProbes;
	/** 準備で開いた資源を閉じる（DB接続など。サーバー自体は止めない） */
	close(): Promise<void>;
};

export type ContractProbes = {
	/** access_token.lastUsedAt の検査（認証に伴う書き込みの確認用。DB直下の検査なので両実装で使える） */
	tokenLastUsedAt?: {
		/** 再確認のために一度nullにする */
		reset(token: string): Promise<void>;
		read(token: string): Promise<Date | null>;
	};
};

/** fixtureの準備に渡す情報。seedの内容の解釈はtargetごと */
export type ContractPrepareRequest = {
	/** test/fixtures/contract/<name>/ の名前 */
	name: string;
	/** seed.jsonの中身（なければnull）。行として入れるfixture用のデータ */
	seed: { emojis?: Record<string, unknown>[] } | null;
	/** 要求で使うtokenの種類（重複なし） */
	tokens: (keyof ContractTokens)[];
};

/** 実行対象のadapter */
export type ContractTarget = {
	/** 結果の出力やskipの理由に使う名前（node / external） */
	name: string;
	prepare(req: ContractPrepareRequest): Promise<ContractPrepared>;
};

/**
 * 実行対象を環境変数で選ぶ。
 * CONTRACT_BASE_URLがあれば起動済みのサーバーに向ける（Rust版はここに繋ぐ。準備手段は
 * CONTRACT_PREPAREで差し替える）。
 * なければ既存のNode.js版（vitest.config.e2e.tsのglobalSetupが起動したテストサーバー）
 */
export async function resolveContractTarget(): Promise<ContractTarget> {
	const baseUrl = process.env.CONTRACT_BASE_URL;
	if (baseUrl != null) {
		if (baseUrl === '') throw new Error('CONTRACT_BASE_URL is empty');
		return externalContractTarget(baseUrl);
	}
	// Node.js版のadapterだけテストサーバー・utils・設定ファイルに依存するので、
	// 外部targetの実行では読み込まない（実行口はこれらなしで動くのが目的）
	const { nodeContractTarget } = await import('./contract-node.js');
	return nodeContractTarget();
}
