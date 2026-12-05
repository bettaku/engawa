/*
 * SPDX-FileCopyrightText: cherrypick-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// RUST-04: 契約fixtureを回す共通ハーネス。実装には触れず、target（adapter）のprepare()が
// 返す接続先URL・token・probeだけで動く

import * as assert from 'assert';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import apiJson from '../../api.json' with { type: 'json' };
import { checkAgainstApiJson, checkExpect, performContractCase, requiredToken } from './contract.js';
import { resolveContractTarget } from './contract-target.js';
import type { ApiJson, ContractCase, ContractTokens, RecordedResponse } from './contract.js';
import type { ContractPrepared } from './contract-target.js';

export type ContractSuiteContext = {
	/** beforeAllの準備の結果。describe内のtestからだけ呼ぶ */
	prepared(): ContractPrepared;
};

export type ContractSuiteOptions = {
	/** test/fixtures/contract/<name>/ の名前（記録の読み書き・出力名に使う） */
	name: string;
	/** describeの見出し */
	title: string;
	cases: ContractCase[];
	/** responses.jsonの`responses`。fixtureに記録がなければnull（このとき全caseは recorded:false であること） */
	expected: Record<string, RecordedResponse> | null;
	/** CONTRACT_UPDATE=1で書き戻すときに引き継ぐ$comment */
	expectedComment?: unknown;
	/** seed.jsonの中身（行の解釈はadapterごと） */
	seed?: { emojis?: Record<string, unknown>[] } | null;
	/** fixture固有の追加テスト */
	extraTests?(ctx: ContractSuiteContext): void;
};

export function contractSuite(opts: ContractSuiteOptions): void {
	// CONTRACT_UPDATE=1 なら、比較せずに応答を responses.json に書き直す（差分はレビューで確かめる）。
	// CONTRACT_OUTPUT_DIR があれば、比較の結果にかかわらず実際の応答をそこに書く（CIの成果物にする）
	const update = process.env.CONTRACT_UPDATE === '1';
	// 更新モードは比較しないので、CIで誤って有効になっても通ってしまう。CIでは使わせない
	if (update && process.env.CI) {
		throw new Error('CONTRACT_UPDATE=1 is not allowed on CI. Record the responses locally and commit the diff');
	}
	const outputDir = process.env.CONTRACT_OUTPUT_DIR;
	// CONTRACT_CASES があれば、カンマ区切りで並べたidの要求だけを送り、他はskipにする。
	// 一部の要求だけを受け持つtarget（RUST-06のRust版は匿名GETだけ）に向けるときに使う
	const onlyCases = parseCaseFilter(process.env.CONTRACT_CASES);
	if (onlyCases != null) {
		const unknown = [...onlyCases].filter(id => !opts.cases.some(c => c.id === id));
		// 別fixtureのidを並べてもよい（同じ値を全fixtureに渡せるように）。ただしこのfixtureの名前で始まるidは打ち間違いなので止める
		const typo = unknown.filter(id => id.startsWith(`${opts.name}/`));
		if (typo.length > 0) throw new Error(`CONTRACT_CASES has unknown case ids for ${opts.name}: ${typo.join(', ')}`);
	}
	const responsesPath = fileURLToPath(new URL(`../fixtures/contract/${opts.name}/responses.json`, import.meta.url));

	const recordedCases = opts.cases.filter(c => c.recorded !== false);
	const expected = opts.expected ?? {};
	// CONTRACT_CASESで絞ったときは、送る要求が使うtokenだけを頼む（使わないユーザーを作らない）
	const neededTokens = [...new Set(
		opts.cases
			.filter(c => onlyCases == null || onlyCases.has(c.id))
			.map(c => requiredToken(c.request.auth))
			.filter((t): t is keyof ContractTokens => t != null),
	)];

	describe(opts.title, () => {
		let targetName = '';
		let prepared: ContractPrepared | undefined;
		const actual: Record<string, RecordedResponse> = {};

		const current = () => {
			if (prepared == null) throw new Error('contract target is not prepared yet');
			return prepared;
		};

		beforeAll(async () => {
			const target = await resolveContractTarget();
			targetName = target.name;
			prepared = await target.prepare({ name: opts.name, seed: opts.seed ?? null, tokens: neededTokens });
		}, 1000 * 60 * 2);

		afterAll(async () => {
			try {
				if (update) {
					// skipや例外で応答を取れなかった要求は、既存の記録を残す（準備が失敗しても記録が消えない）
					const missing = recordedCases.filter(c => !(c.id in actual)).map(c => c.id);
					if (missing.length > 0) {
						console.warn(`[contract] ${opts.name}: kept the existing records for requests without a response: ${missing.join(', ')}`);
					}
					const merged = Object.fromEntries(recordedCases
						.filter(c => c.id in actual || c.id in expected)
						.map(c => [c.id, actual[c.id] ?? expected[c.id]]));
					await writeFile(responsesPath, JSON.stringify({ $comment: opts.expectedComment, responses: merged }, null, '\t') + '\n');
				}
				if (outputDir) {
					// 成果物には記録しない要求（recorded: false）も含め、実際に取れた応答をすべて出す
					const all = Object.fromEntries(opts.cases.filter(c => c.id in actual).map(c => [c.id, actual[c.id]]));
					await mkdir(outputDir, { recursive: true });
					await writeFile(join(outputDir, `${opts.name}.json`), JSON.stringify({ responses: all }, null, '\t') + '\n');
				}
			} finally {
				await prepared?.close();
			}
		});

		// test.eachはケースの項目しか渡さない（contextはtest.for）。tokenが無い場合のskipにcontextが要る
		for (const c of opts.cases) {
			test(`${c.id}: ${c.name}`, async t => {
				if (onlyCases != null && !onlyCases.has(c.id)) {
					return t.skip('CONTRACT_CASES does not include this case');
				}
				const p = current();
				const needed = requiredToken(c.request.auth);
				if (needed != null && p.tokens[needed] == null) {
					return t.skip(`target '${targetName}' did not prepare a '${needed}' token`);
				}

				const res = await performContractCase(p.baseUrl, c, p.tokens);
				actual[c.id] = res;

				if (c.apiJson !== false) {
					assert.deepStrictEqual(checkAgainstApiJson(apiJson as unknown as ApiJson, c, res), [], JSON.stringify(res));
				}
				assert.deepStrictEqual(checkExpect(c, res), [], JSON.stringify(res));

				if (!update && c.recorded !== false) {
					assert.ok(c.id in expected, `${c.id} has no recorded response. Run with CONTRACT_UPDATE=1`);
					assert.deepStrictEqual(res, expected[c.id]);
				}
			});
		}

		test('保存した応答に、要求のないものが残っていない', () => {
			const ids = new Set(recordedCases.map(c => c.id));
			assert.deepStrictEqual(Object.keys(expected).filter(id => !ids.has(id)), []);
		});

		opts.extraTests?.({ prepared: current });
	});
}

function parseCaseFilter(value: string | undefined): Set<string> | null {
	if (value == null || value.trim() === '') return null;
	return new Set(value.split(',').map(s => s.trim()).filter(s => s !== ''));
}
