/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { setTimeout } from 'node:timers/promises';
import { performContractCase } from '../misc/contract.js';
import { contractSuite } from '../misc/contract-suite.js';
import seed from '../fixtures/contract/emojis/seed.json' with { type: 'json' };
import fixture from '../fixtures/contract/emojis/cases.json' with { type: 'json' };
import recorded from '../fixtures/contract/emojis/responses.json' with { type: 'json' };
import type { ContractCase, RecordedResponse } from '../misc/contract.js';

const cases = fixture.cases as ContractCase[];

// RUST-03+RUST-04: 絵文字のHTTP契約（正常・異常・省略・認証あり/なし）を、保存した応答と比べる。
// 起動・seed投入・tokenの用意はtarget（adapter）側。ここでは接続先URLとtoken・probeだけを使う
contractSuite({
	name: 'emojis',
	title: 'HTTPの契約: 絵文字',
	cases,
	expected: recorded.responses as Record<string, RecordedResponse>,
	expectedComment: recorded.$comment,
	seed: seed as { emojis?: Record<string, unknown>[] },
	extraTests: ({ prepared }) => {
		// 認証に伴う書き込み。参照のエンドポイントでも、アプリのtokenは最終使用日時を更新する（移行計画 §4.1 の副作用）
		test('アプリのtokenで呼ぶと、tokenのlastUsedAtが記録される', async (t) => {
			const p = prepared();
			const probe = p.probes.tokenLastUsedAt;
			const token = p.tokens.app;
			if (probe == null || token == null) {
				return t.skip('このtargetはtokenLastUsedAtの検査probeまたはアプリのtokenを用意していない');
			}

			await probe.reset(token);

			await performContractCase(p.baseUrl, cases.find(c => c.id === 'emojis/get/app') as ContractCase, p.tokens);

			// 更新は応答を待たずに行われる
			let lastUsedAt: Date | null = null;
			for (let i = 0; i < 50 && lastUsedAt == null; i++) {
				lastUsedAt = await probe.read(token);
				if (lastUsedAt == null) await setTimeout(100);
			}
			assert.notStrictEqual(lastUsedAt, null);
		});
	},
});
