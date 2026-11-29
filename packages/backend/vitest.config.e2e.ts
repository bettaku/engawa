/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineConfig } from 'vitest/config';
import { baseConfig } from './vitest.config.base.js';

// RUST-04: CONTRACT_BASE_URLを指定した実行口モードでは、Node.js版テストサーバーの起動
// （globalSetup）もDBリセット・環境制御（setupFiles）もしない。このとき実行対象は
// 実装に依存しないtest/e2e/contract-*.tsだけ（他のE2Eはテストサーバーが無いと動かない）
const externalTarget = process.env.CONTRACT_BASE_URL != null;

export default defineConfig({
	...baseConfig,
	test: {
		...baseConfig.test,
		// built/ 以下は swc でビルド済みの JS なので、Vite の変換パイプラインを
		// 通さずに Node のネイティブ ESM として読み込ませる。
		// (変換を通すとモジュールの実体が二重になり、DI が壊れる)
		server: {
			deps: {
				external: [/\/built(-test)?\//],
			},
		},
		globalSetup: externalTarget ? [] : ['./built-test/entry.js'],
		setupFiles: externalTarget ? [] : ['./test/vitest.setup.ts'],
		include: externalTarget ? ['test/e2e/contract-*.ts'] : ['test/e2e/**/*.ts'],
	},
});
