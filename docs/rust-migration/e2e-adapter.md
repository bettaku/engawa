# RUST-04 E2Eの起動・fixture依存の分離（adapter）

作成日: 2026-11-29

状態: 実装済み。契約試験（`test/e2e/contract-*.ts`）を、接続先URLだけを受け取る検証と、実装固有の準備処理（adapter）に分けた。同じ検証をNode.js版と、起動済みの外部サーバー（Rust版を含む）に向けられる。

関連: [Rust移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §8.1・§12（RUST-04）、[RUST-03 契約fixture](./contract/README.md)、[packages/backend-rs](../../packages/backend-rs/README.md)

## 1. どこが実装固有だったか（分離前の依存）

`test/e2e/contract-emojis.ts` と `test/misc/contract.ts` が、Node.js版の起動・TypeORM・環境制御に依存していた場所。分離後の扱いを併記する。

| 依存 | 場所 | 種別 | 分離後 |
| --- | --- | --- | --- |
| サーバー起動 | `vitest.config.e2e.ts` の `globalSetup: ./built-test/entry.js` → `test-server/entry.ts`（NestFactory + `ServerService.launch`、制御口は `port + 1000`） | Node.js固有 | node targetの前提。`CONTRACT_BASE_URL`指定時はglobalSetupごと切る |
| 接続先URL | `port`（`test/utils.ts` → `loadConfig()` の `config.port`） | Node.js設定 | `ContractPrepared.baseUrl` |
| スキーマ作成・DBリセット | `test/vitest.setup.ts` の `initTestDb(false)`（`dropSchema` + `synchronize`） | TypeORM | node targetの前提（vitestのsetupFiles）。外部実行では動かさない |
| 環境制御（runtime.testの切替） | `sendEnvResetRequest` / `setRuntimeTestOption` → `POST :port+1000/runtime(-reset)`（`test-server/entry.ts`） | Node.js固有 | 契約試験では使っていない。外部実行口では未対応（§6） |
| fixture（emoji行）の投入 | `db.getRepository(MiEmoji).insert(seed.emojis)`（`initTestDb(true)` で借りた接続） | TypeORM（DBレベル） | `ContractPrepareRequest.seed` → adapterが解釈。`sql` preparerは`CONTRACT_DATABASE_URL`へ同じ行を入れる |
| ユーザー・tokenの用意 | `signup`（`POST /api/signup`）×3、`admin/suspend-user`、`miauth/gen-token` | APIレベル（エンドポイントがあれば実装非依存。Rust版にはまだない） | `needed`として要求 → node adapterは`CONTRACT_USERS`（既定`api`＝従来どおり、`sql`＝行を直接入れる）、`sql` preparerは行を直接入れる（c24）、`api` preparerは対象サーバーのAPI、`module` preparerは任意処理 |
| `access_token.lastUsedAt` の検査 | `db.getRepository(MiAccessToken)` | TypeORM（DBレベル） | `ContractProbes.tokenLastUsedAt`（reset/read）。targetが提供しなければテストをskip |
| 要求の送信・記録の形 | `performContractCase`（`fetch`、fetchで送れない要求は`node:http`。+ `RECORDED_HEADERS`） | なし（公開HTTPのみ） | 変更なし（`test/misc/contract.ts`） |
| api.jsonとの照合 | `checkAgainstApiJson` / `checkSchema` | なし | 変更なし |
| 比較対象の応答 | `test/fixtures/contract/<name>/responses.json` | なし（Node.js版で記録した契約が正） | 変更なし |

## 2. 構成

検証側（実装に依存しない）と、実装固有のadapterに分かれる。

| ファイル | 役割 |
| --- | --- |
| `test/misc/contract.ts` | 要求の送り方（`performContractCase`）、記録ヘッダー、`checkAgainstApiJson`、`checkExpect`。実装に依存しない |
| `test/misc/contract-suite.ts` | `contractSuite()`。fixtureの読み込み結果（`cases`・`expected`・`seed`）を受け、prepare → 全caseを実行 → 比較・出力を行うdescribe。実装に依存しない |
| `test/misc/contract-target.ts` | `ContractTarget` / `ContractPrepared` / `ContractProbes` の型と、`resolveContractTarget()`（`CONTRACT_BASE_URL`でnode/externalを選択） |
| `test/misc/contract-node.ts` | node adapter。既存の準備処理（`initTestDb`で借りた接続へのseed、API経由のユーザー作成、`MiAccessToken` probe）を包む。`CONTRACT_USERS=sql`ならユーザー・tokenは`contract-sql.ts`で入れる |
| `test/misc/contract-sql.ts` | SQLだけで行う準備（c24）。seedの行、ユーザー・token・凍結の行、`tokenLastUsedAt` probe。node adapterと`sql` preparerが共有する。`src/`は読まない |
| `test/misc/contract-external.ts` | external adapter。起動済みサーバーへ向ける。準備は `CONTRACT_PREPARE` の preparer に委譲 |
| `test/e2e/contract-emojis.ts` | emojis fixtureの定義 + fixture固有の追加テスト（`lastUsedAt`） |
| `test/e2e/contract-ping.ts` | ping fixture（Rust版への実行口の確認用） |
| `test/fixtures/contract/<name>/` | `cases.json`（必須）、`seed.json`・`responses.json`（あれば） |

検証側が見るのは `ContractPrepared`（`baseUrl`・`tokens`・`probes`・`close`）だけ。起動方法・fixture投入・tokenの作り方は `prepare()` の中に閉じている。

### 2.1 cases.jsonの項目（RUST-04での追加分）

- `request.method`: `GET`/`POST`/`PUT`/`PATCH`/`DELETE`（Node版は`fastify.all`で複数メソッドを処理するため拡張）。c25で`HEAD`/`OPTIONS`/`TRACE`を追加
- `request.headers`（c25で追加）: 追加の要求ヘッダー（CORSの`Origin`・`Access-Control-Request-*`など）。指定した要求は生のHTTPで送る
- `request.rawBody`で`contentType`が無いとき（c25で変更）: Content-Typeを付けずに本文を送る（生のHTTP）。以前はfetchが`text/plain`を付けていた（そう書いた要求は無かった）
- `recorded: false`: responses.jsonへの記録・比較をしない。応答が実行ごとに変わる要求（`/api/ping`の`pong`など）に使う。`apiJson`と`expect`の検査は行う
- `expect: { status?, code? }`: 記録した応答がなくても行える最小限の検査。新しいtargetを試す段階（記録をまだ取っていない）や`recorded: false`の要求に使う。`code`は`error.code`を比較する。配列にするとどれか1つに合えばよい（実装間で応答が違う要求を1つのfixtureで試すとき用）
- `expect.headers`（c14で追加）: 記録対象ヘッダー（`RECORDED_HEADERS`）の期待値。応答にあった記録対象ヘッダー全体と完全一致で比べる。`recorded: false`でも CORS・Cache-Control・Content-Type を固定できる（pingのpongを返す要求で使用中）

### 2.2 環境変数

| 変数 | 意味 |
| --- | --- |
| `CONTRACT_BASE_URL` | あればexternal target。起動済みサーバーのURL（例: `http://127.0.0.1:61812/`）。このときvitestのglobalSetup・setupFilesは動かない（Node.js版テストサーバーもDBリセットもしない） |
| `CONTRACT_PREPARE` | 準備手段。カンマ区切りで順に適用。`none`（既定）・`sql`・`api`・`<path>.mjs`（module preparer）。先のpreparerが用意したtokenは、後のpreparerには頼まない |
| `CONTRACT_USERS` | node targetだけ。ユーザー・tokenの作り方。`api`（既定、signup・管理API）か`sql`（`contract-sql.ts`で行を直接入れる。external targetの`sql` preparerと同じ処理）（c24） |
| `CONTRACT_DATABASE_URL` | `sql` preparerの接続先（`postgres://...`）。seed・ユーザー・tokenの行を挿入し、DB検査probeを用意する。`dropSchema`/`synchronize`はしない |
| `CONTRACT_UPDATE=1` | 比較せず応答をresponses.jsonに書き直す。CIでは使えない。記録はNode.js版で行う（responses.jsonはNode版が記録した契約） |
| `CONTRACT_OUTPUT_DIR` | 比較結果にかかわらず実際の応答を `<name>.json` として書く（CI成果物） |
| `CONTRACT_CASES` | カンマ区切りのcase id。あれば、それ以外の要求は送らずにskipにし、準備で頼むtokenも送る要求が使う分だけにする。一部の要求だけを受け持つtarget（RUST-06のRust版は匿名GETだけ）に向けるときに使う。そのfixtureの名前で始まる知らないidがあれば打ち間違いとして失敗する |

## 3. 使い方

### 3.1 Node.js版（既存どおり）

```sh
pnpm --filter backend build && pnpm --filter backend build:test
pnpm --filter backend vitest:e2e test/e2e/contract-emojis.ts   # 29件（27要求+2テスト）
```

`CONTRACT_BASE_URL`を指定しなければ、これまでと同じ globalSetup（`built-test/entry.js`がテストサーバーを起動）とsetupFiles（`vitest.setup.ts`がスキーマ作成・環境リセット）で動く。node adapterは従来の準備処理をそのまま呼ぶ。

### 3.2 外部サーバー（Rust版）への実行口

`CONTRACT_BASE_URL`を指定すると、vitestはglobalSetup・setupFilesを動かさず、対象も`test/e2e/contract-*.ts`だけになる（他のE2Eはテストサーバー前提のため実行しない）。サーバーの起動・DB/Redisの用意は呼び出す側が行う。

```sh
# 前提: DB（postgres:15）とRedis（redis:7）を起動し、Rust版を動かす
docker compose -f packages/backend/test/compose.yml up -d
cp .github/cherrypick/test.yml .config/               # リポジトリには入っていないので先に用意する
cd packages/backend-rs && NODE_ENV=test cargo run --locked   # .config/test.yml を読み、その port（61812）で待つ

# 別ターミナルで実行口を向ける
CONTRACT_BASE_URL=http://127.0.0.1:61812/ \
  pnpm --filter backend vitest:e2e test/e2e/contract-ping.ts
```

Rust版が読む設定ファイルはNode版と同じ規則で決まる。`CHERRYPICK_CONFIG_YML`があればそのファイル（`.config/`からの相対パスか絶対パス）、なければ`NODE_ENV=test`のとき`.config/test.yml`、それ以外は`.config/default.yml`。`.config/`は作業ディレクトリから上へ探すので、`packages/backend-rs`で動かしてもリポジトリルートの`.config/`が使われる。選ばれたファイルがないと起動に失敗する。`CONTRACT_BASE_URL`のポートは、そのファイルの`port`に合わせる。

現状のRust版が返すのは`/api/ping`・`/healthz`・404と、**匿名の`GET /api/emojis`**（RUST-06）。emojis fixtureのうちRust版が受け持つのは`emojis/get/anonymous`と`emojis/get/unknown-param`だけで、token付き・GET以外の要求は入口（`contrib/request-splitting/anon-gate.conf`）がNode.js版へ回す。Rust版はそれらに 501 `NOT_HANDLED_BY_RUST` を返すので、`CONTRACT_CASES`で2件に絞って当てる。

```sh
# DBはmigration済み（または packages/backend/schema/schema.sql から作った）空のDB。
# seedの行は固定idなので、同じDBへ2回入れると主キー重複で失敗する
CONTRACT_BASE_URL=http://127.0.0.1:61812/ \
CONTRACT_PREPARE=sql \
CONTRACT_DATABASE_URL=postgres://postgres@127.0.0.1:54312/test-cherrypick \
CONTRACT_CASES=emojis/get/anonymous,emojis/get/unknown-param \
  pnpm --filter backend vitest:e2e test/e2e/contract-emojis.ts
```

CI（`.github/workflows/rust-backend.yml`の`contract`ジョブ）も同じ手順で、スキーマはmigrationを流す代わりに`schema/schema.sql`を`psql`で読み込む（`schema.sql`がmigrationと一致することは`test-backend.yml`の`migration`ジョブが確かめている）。

### 3.3 preparer（準備手段の差し込み口）

`CONTRACT_PREPARE`はカンマ区切りで順に適用する。

- `none`（既定）: 何もしない。`tokens`は空なので、tokenを使う要求は`skip`になる（理由を表示）
- `sql`: `CONTRACT_DATABASE_URL`のDBに`seed.emojis`と、要求で使うユーザー・tokenの行を挿入し、`tokenLastUsedAt` probeを用意する。`pg`ドライバで直接SQLを投げる（seed.jsonのキーはDBの列名そのまま）。スキーマ作成・削除はしない（マイグレーション済みDBを借りる）。ユーザー・tokenの行の形は§3.4
- `api`: 対象サーバー自身の`signup`・`admin/suspend-user`・`miauth/gen-token`でtokenを作る。`sql,api`のように後に置くと、`sql`が用意しなかったtokenだけを作る。先頭のsignupが`meta.rootUserId`になるため新しいDBが前提。Rust版にこれらのAPIが来ればそのまま使える
- `<path>.mjs`: 任意モジュール。`export async function prepare(req)` を実装する。`req`は `{ name, baseUrl, seed, tokens }`、戻り値は `{ tokens?, probes?, close? } | undefined`。解決は実行時のカレントディレクトリ基準（`pnpm --filter backend`なら`packages/backend`）

```js
// 例: contract-prepare.mjs
export async function prepare({ baseUrl, seed, tokens }) {
	// 独自のseed投入・token発行・プロセス起動など
	return { tokens: { native: '...' } };
}
```

### 3.4 ユーザー・tokenのSQL投入（c24）

signupや管理APIに頼らず、認証付きの要求を準備する。Rust版だけの環境（APIがまだない）でも、`CONTRACT_PREPARE=sql`でtoken付きの要求を当てられる。行の形は`src/core/SignupService.ts`と`src/server/api/endpoints/miauth/gen-token.ts`が入れるものに合わせた。

| token | 入れる行 |
| --- | --- |
| `native` | `user`（`token`は16字、`host`はNULL）・`user_keypair`（RSA 2048）・`user_profile`（`autoAcceptFollowed=true`、パスワードなし）・`used_username` |
| `app` | `native`と同じユーザーに`access_token`（`token`と`hash`に同じ32字、`session`はUUID、`permission`は空、`appId`なし、`lastUsedAt`は発行時刻） |
| `suspended` | 別のユーザーを`isSuspended=true`で入れる |

API経由との違い:

- `meta.rootUserId`は設定しない（凍結に管理者が要らないため）。`meta`には触らない
- ユーザー名に乱数の接尾辞を付けるので、同じDBに何度入れても衝突しない（seedの絵文字は固定idなので、こちらは2回目に失敗する）
- IDはaidx（`.github/cherrypick/test.yml`の`id: aidx`）の形で作る。他の方式の設定に向けると、IDから読む作成日時が正しくならない
- 文ごとに送るので、途中で失敗すると一部の行が残る（テスト用DBが前提）
- チャートの更新・システムWebhookなど、signupの付随処理は起きない

確かめたこと（2026-12-05、macOS・Node v26.12.1、`packages/backend/test/compose.yml`のDB/Redis）: emojis fixtureの29件が、node targetの`CONTRACT_USERS=api`・`CONTRACT_USERS=sql`、外部target（別に起動したNode.js版）の`CONTRACT_PREPARE=sql`・`sql,api`のどれでも通った。`sql,api`ではユーザーが2人しか増えず、`api`が二重に作っていないことを確かめた。`CONTRACT_CASES`で匿名の2件に絞るとユーザーは作られない。Rust版にtoken付きの要求を当てる確認は、Rust版がまだ受け持たないので未実行。

認証付きの契約fixture（フェーズ3）を足すときの手順:

1. `cases.json`に`auth`（`native`・`native-param`・`native-lowercase`・`app`・`suspended`）付きの要求を足す
2. Node.js版で記録する（`CONTRACT_UPDATE=1`。`CONTRACT_USERS=sql`でも`api`でも、応答にユーザーやtokenが出ない限り記録は同じになる）
3. Rust版へは`CONTRACT_PREPARE=sql`と`CONTRACT_DATABASE_URL`で当てる。ユーザーのIDやユーザー名が応答に出る要求は、乱数が入るので比べられない。そうした要求を足すときは、固定のIDを`seed.json`に持たせる仕組みを先に足す

## 4. 検証側に残ったNode.js固有のもの

external targetでも、vitest自体と`test/misc/`は`packages/backend`のリポジトリ内で動く前提（`api.json`を読むため）。ただし`src/`は読まない。`src/postgres.ts`の`entities`を読むと`@/config.js`を通して`loadConfig()`が要るので、`sql` preparerは`pg`ドライバで直接SQLを投げる（seed.jsonのキーがDBの列名と一致している前提。`Emoji.ts`の`@Entity('emoji')`参照）。server起動・`test/utils.ts`（`loadConfig`）はnode adapterだけが使う。

## 5. CIのpaths条件

- `.github/workflows/test-backend.yml`: `pull_request`/`push`の`paths`に`packages/backend-rs/**`を追加。Rustだけを変えたPRでも契約・互換チェック（Node.js版E2Eのcontract-*を含む）が起動する（移行計画§8.1）
- `.github/workflows/rust-backend.yml`: `detect-changes`に共通の契約・fixtureの配置先を追加した
  - `packages/backend/test/fixtures/contract`（cases/seed/responses）
  - `packages/backend/test/e2e/contract-*`（fixtureごとの試験）
  - `packages/backend/test/misc/contract*`（要求・照合・adapter・suite）
  - `packages/backend/vitest.config.e2e.ts`（実行口の設定）

## 6. 未対応

- **TOTP再利用・レート制限・private IP遮断の互換性**（移行計画§8.2）: 範囲外。このadapterでは検証しない
- **ユーザー・tokenのSQL投入**: c24で対応した（§3.4）。応答にユーザーのIDや名前が出る要求のための、固定IDのユーザーはまだない
- **環境制御の実行口**: `setRuntimeTestOption`/`sendEnvResetRequest`（`:port+1000/runtime`）はNode.js版テストサーバー固有。Rust版に相当する制御口はない
- **WebSocket・`/streaming`の契約**: この分離の対象にしていない。external targetから`/streaming`へ繋ぐ経路は今後の作業
- **外部実行の`CONTRACT_UPDATE`**: responses.jsonはNode.js版が記録した契約なので、外部targetで更新する用途はない（できなくはないが、契約の正を書き換えるので注意）
- **`HEAD`・`OPTIONS`・`TRACE`・Content-Typeなしの本文**: c25で表せるようにした（`node:http`で送る。[contract/README.md](./contract/README.md) §6.3）

## 7. CIでのRust版との比較（c14で追加）

`.github/workflows/rust-backend.yml` の `contract` ジョブが、Rust版（`engawa-backend`、debugビルド）を起動して ping fixture を当てる（`detect-changes`でゲート）。Node版側の比較は、これまでどおり `test-backend.yml` のE2Eジョブが `contract-*.ts` 全部をテストサーバーで回す。fixtureは `test/fixtures/contract/ping` を両方に向ける（§3.2の実行口と同じ）。Rust版の実応答は成果物 `contract-actual-rust` に上がる。
