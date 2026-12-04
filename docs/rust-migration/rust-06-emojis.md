<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# RUST-06: Rust版の `GET /api/emojis`（フェーズ2の最初のAPI）

[移行計画](../RUST_BACKEND_MIGRATION_PLAN.md)のフェーズ2で、Rust版に最初の実APIとして匿名の `GET /api/emojis` を入れた。この文書は、受け持つ範囲、Node.js版との一致の確かめ方、性能の比較をまとめる。本番での振り分け（RUST-07）は [request-splitting.md](request-splitting.md) を参照する。

## 1. 受け持つ範囲

| 要求 | Rust版の応答 | 本番での行き先 |
| --- | --- | --- |
| `GET /api/emojis`（`Authorization`なし、クエリに`i`なし） | 200 `{ emojis }`、`Cache-Control: public, max-age=3600` | Rust版（`routes.d/api-emojis.conf`を有効にしたとき） |
| 定義にないクエリ付きの匿名GET（`?foo=bar`） | 同上（無視する） | Rust版 |
| 空でない`Authorization`、クエリの`i`（%エンコードしたキーを含む） | 501 `NOT_HANDLED_BY_RUST` | Node.js版（`anon-gate.conf`） |
| GET以外（POST・HEADなど） | 501 `NOT_HANDLED_BY_RUST` | Node.js版（`anon-gate.conf`） |
| DBの障害 | 500 `INTERNAL_ERROR`（`info.e.id`だけ。内容はログ） | — |

- 処理は Node.js版の [`emojis.ts`](../../packages/backend/src/server/api/endpoints/emojis.ts) と `EmojiEntityService.packSimple` と同じ。`host IS NULL` の行を `category ASC, name ASC`（NULLは最後）で並べ、`url` は `publicUrl || originalUrl`、`localOnly`・`isSensitive` は真のときだけ、`roleIdsThatCanBeUsedThisEmojiAsReaction` は空でないときだけ出す。プロパティの順も同じ。
- 並びはSQLの `ORDER BY` に任せる。Node.js版と同じDBを読むので、照合順序の違いは出ない。
- 認証の境界は入口の `$engawa_anon_get`（`contrib/request-splitting/nginx-http.conf`）と同じにした。Node.js版は `bearer`（小文字）の `Authorization` を token と見なさず匿名として扱うが、Rust版はそれも処理しない。token を検証しないので、迷う要求は Node.js版へ回す。
- `NOT_HANDLED_BY_RUST` は Node.js版に無いエラー。入口が回すので本番では返らない前提で、入口の設定を誤ったときに気づけるよう 501 にした（nginx の `proxy_next_upstream` は 501 を対象にできないので、Node.js版への自動の再送はしない）。

実装: [`src/emoji.rs`](../../packages/backend-rs/src/emoji.rs)（SQLと`packSimple`）、[`src/http.rs`](../../packages/backend-rs/src/http.rs)（`api_emojis`）。

## 2. Node.js版との一致

| 確かめ方 | 内容 | 結果（2026-12-04） |
| --- | --- | --- |
| 契約fixture（CI） | `rust-backend.yml` の `contract` ジョブ。`schema/schema.sql` でスキーマを作り、`CONTRACT_PREPARE=sql` で `seed.json` を入れ、`CONTRACT_CASES=emojis/get/anonymous,emojis/get/unknown-param` で Node.js版が記録した `responses.json` と比べる | 手元で一致（2要求）。Rust版が受け持たない要求（`emojis/post/anonymous`）を当てると 501 で失敗することも確かめた |
| Rustの結合試験 | `tests/emojis.rs`。`seed.json` を一時テーブル（`pg_temp.emoji`）に入れ、`responses.json` と本文・ヘッダーを比べる。リモートの絵文字を除くこと、プロパティの順、CORS、token付き・GET以外の 501、DB障害の 500 | 通過 |
| 本文の突き合わせ | 下の性能比較のDB（ローカル1,000件・リモート2,000件、NULLのカテゴリ・空の`publicUrl`・別名・ロール・フラグを含む）で、両方の `GET /api/emojis` の本文を比べた | バイト単位で一致（112,057バイト、SHA-1が同じ） |

## 3. 性能の比較（2026-12-04、手元）

条件:

- Apple M2（8コア）・macOS。PostgreSQL 15・Redis 7 は `packages/backend/test/compose.yml` のコンテナ。k6 2.4.0 もコンテナで、`host.docker.internal` 経由で送る。
- 同じDB（`schema/schema.sql` から作成、ローカル1,000件・リモート2,000件）。応答は112KB。
- Node.js版: 同じコミットを `pnpm --filter backend build`、`NODE_ENV=production`、`CP_DISABLE_CLUSTERING=1`（1プロセス）。DBプールの上限10。
- Rust版: `cargo build --release`。DBプールの上限10。
- 1回20秒の `constant-vus`。キャッシュはどちらも使わない（Node.js版の`emojis`も毎回DBを読む）。

| 並列数 | 実装 | 要求/秒 | p50 (ms) | p95 (ms) | p99 (ms) | 最大 (ms) | 失敗 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Node.js | 150.3 | 6.30 | 8.55 | 10.89 | 63.57 | 0 |
| 1 | Rust | 189.4 | 5.25 | 6.44 | 7.40 | 25.80 | 0 |
| 10 | Node.js | 354.8 | 27.56 | 38.33 | 50.57 | 83.17 | 0 |
| 10 | Rust | 721.2 | 13.16 | 20.38 | 25.81 | 66.30 | 0 |
| 50 | Node.js | 332.8 | 139.61 | 196.14 | 254.49 | 414.16 | 0 |
| 50 | Rust | 716.4 | 68.66 | 81.72 | 89.15 | 108.50 | 0 |

計測後の常駐メモリ（RSS）: Node.js版 約132MB（キューのworkerを含む1プロセス）、Rust版 約24MB。

読み方:

- 並列10以上で、Rust版の処理量は Node.js版の約2倍、p99は半分以下。Node.js版は並列10で頭打ち（1プロセスのCPU）。
- Rust版も約720要求/秒で頭打ちになる。112KBの応答で約80MB/秒になり、Docker Desktop のネットワーク（k6→ホスト、ホスト→PostgreSQL）が先に上限になっている可能性が高い。Rust版の上限としては読まない。
- 本番の `/api/emojis` は6.5日で143要求（本番アクセスログの集計。PR #416 の baseline README §4.7）で、性能が問題になる経路ではない。この比較は「Rust版へ回して遅くならない」ことの確認にとどめる。フェーズ2の判定に使う数値は、RUST-02 の基準線を取り直したあと（orch c3）に、同じ構成（`test-baseline` の compose）で取る。
- Node.js版はクラスタを使えば処理量が増える。本番のプロセス数に合わせた比較は上と同じく基準線の取り直しで行う。

## 4. 本番で有効にする手順（RUST-07）

1. Rust版をこのコミット以降の版で `127.0.0.1:3001` に置く（[distribution.md](distribution.md)）。
2. 匿名GETのゲート（`anon-gate.conf`、`routes.d/api-emojis.conf`）が入っていることを確かめる（PR #419）。
3. `routes-enabled/` に `api-emojis.conf` を置き、`nginx -t` → reload。切り戻しは削除して reload（[request-splitting.md](request-splitting.md)）。

## 5. 残り

- 本番の照合順序と、大文字・記号を含む名前の並び（[contract/README.md](contract/README.md) §7）。Rust版はSQLに任せるので、Node.js版と同じDBを読む限り差は出ないが、fixtureには含めていない。
- `HEAD`・`OPTIONS`（preflight）の契約（orch c25）。入口は GET だけを Rust版へ回すので、今は Node.js版の挙動のまま。
- 基準線の構成での性能の取り直し（orch c3）。
