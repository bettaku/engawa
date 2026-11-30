/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { contractSuite } from '../misc/contract-suite.js';
import fixture from '../fixtures/contract/ping/cases.json' with { type: 'json' };
import recorded from '../fixtures/contract/ping/responses.json' with { type: 'json' };
import type { ContractCase, RecordedResponse } from '../misc/contract.js';

// RUST-04+c14: /api/pingのHTTP契約。seedもtokenも要らない要求だけなので、
// CONTRACT_BASE_URLだけでRust版に向けられる。応答が固定される要求はresponses.jsonと、
// pongを返す要求（本文は実行ごとに変わる）はexpect（ステータス・ヘッダー）で確かめる
contractSuite({
	name: 'ping',
	title: 'HTTPの契約: ping',
	cases: fixture.cases as ContractCase[],
	expected: recorded.responses as Record<string, RecordedResponse>,
	expectedComment: recorded.$comment,
});
