/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { contractSuite } from '../misc/contract-suite.js';
import fixture from '../fixtures/contract/ping/cases.json' with { type: 'json' };
import type { ContractCase } from '../misc/contract.js';

// RUST-04: Rust版への実行口の確認用fixture。seedもtokenも要らない要求（/api/ping・未知
// エンドポイント）だけなので、CONTRACT_BASE_URLだけでRust版に向けられる。
// 応答の固定はしていない（pongは実行ごとに変わる）。api.jsonの照合とexpectで確かめる
contractSuite({
	name: 'ping',
	title: 'HTTPの契約: ping',
	cases: fixture.cases as ContractCase[],
	expected: null,
});
