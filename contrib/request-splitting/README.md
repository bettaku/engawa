<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Node版とRust版の振り分け設定（フェーズ1）

[バックエンドのRust移行計画](../../docs/RUST_BACKEND_MIGRATION_PLAN.md) §3.1 の「既存の入口で機能別に振り分け」を、本番の Cloudflare → nginx → Engawa 構成の nginx で実現する設定例。方式の比較は [ADR-0012](../../docs/adr/0012-request-splitting.md)、切り戻し手順とローカル検証は [docs/rust-migration/request-splitting.md](../../docs/rust-migration/request-splitting.md) を参照する。

## 仕組み

- `engawa_node`: 既定の転送先。振り分け対象でない全経路は Node版が処理する（導入前と同じ）。
- `engawa_split`: 振り分け対象の経路の転送先。**Rust版が優先**で、接続エラー・タイムアウトで `backup` の Node版へ自動で戻る。nginx OSSの受動的health check（`max_fails`/`fail_timeout`）を使う。
- **readiness ゲート**: 振り分け経路は `auth_request /_engawa_ready_rust;` で、転送の前に Rust版の `/healthz` を照会する。200 以外（依存障害の503を含む）ならその要求を `@engawa_node` へ回す。照会は `engawa_ready` キャッシュで1秒キャッシュし、照会が失敗したら古い結果は使わない。費用と切り替わりの時間の実測、設定の理由は [request-splitting.md](../../docs/rust-migration/request-splitting.md) §4.1（測定の一式は `readiness-bench/`）。
- `routes-enabled/`: 有効な経路の一覧。ここにある `*.conf` だけが server ブロックに読み込まれる。空にすれば全経路が Node版へ戻る。
- `routes.d/`: 経路ごとの定義。`routes-enabled/` から `include` される。

```text
client --> nginx
             |-- location /api/ping ──> auth_request(/_engawa_ready_rust=Rustの/healthz)
             |       |                                         |
             |       |  200                                    |  503等・接続不可
             |       v                                         v
             |   engawa_split                              @engawa_node
             |     |-- Rust(3001) 優先                        └─> Node(3000)
             |     `-- Node(3000) backup（接続エラー・タイムアウト時）
             |
             `-- location / （その他全部） ──> engawa_node ──> Node(3000)
```

## ファイル

| ファイル | 置き場所（例） | 役割 |
| --- | --- | --- |
| `nginx-http.conf` | `conf.d/` など `http {}` 内 | upstream・`$engawa_impl` と匿名GETの判定（`$engawa_anon_get`）の map・`engawa_split` ログ形式 |
| `nginx-server.conf` | engawa の `server {}` 内 | `X-Engawa-Impl` 応答ヘッダーと `routes-enabled/` の include |
| `proxy-common.conf` | `/etc/nginx/engawa/` | 振り分け経路の共通proxy設定 |
| `anon-gate.conf` | `/etc/nginx/engawa/` | 匿名GETだけを Rust版へ送るゲート。認証情報のある要求・GET 以外を `@engawa_node_gate` へ回す。判定の map は `nginx-http.conf` |
| `routes.d/<経路>.conf` | `/etc/nginx/engawa/routes.d/` | 経路ごとの `location` 定義 |
| `routes.d/<経路>.baseline.conf` | 同上 | 切り替え前の基準を取る経路。Node版だけが処理し、匿名GETかどうかと応答時間をログに残す。`<経路>.conf` とはどちらか一方だけを有効にする |
| `routes-enabled/<経路>.conf` | `/etc/nginx/engawa/routes-enabled/` | 有効化したい経路だけ置く。中身は `routes.d` への `include` 1行 |
| `demo/` | — | `packages/backend/test-baseline/compose.split.yml` が使う検証用一式 |
| `readiness-bench/` | — | readiness ゲートの費用と切り替わりの時間を測る一式（orch c15） |

## 本番への適用（人が行う操作。手順の詳細は runbook）

1. engawa-backend を `127.0.0.1:3001`（ループバックのみ）で起動する。
2. `proxy-common.conf`、`anon-gate.conf`、`routes.d/`、`routes-enabled/` を `/etc/nginx/engawa/` に配置する。
3. `nginx-http.conf` を `http {}` に読み込ませる（サーバー名が `127.0.0.1` 以外なら直す）。
4. engawa の `server {}` に `include /etc/nginx/engawa/nginx-server.conf;` を足す。
5. `nginx -t` → `nginx -s reload`。`routes-enabled/` が空なら動作は導入前と同じ。

以後の経路ごとの有効・無効、全切り戻しは、`routes-enabled/` の中身の差し替えと reload だけで行う。

## 経路の有効化・無効化

```sh
# 有効化（routes.d/api-ping.conf を有効にする例）
printf 'include /etc/nginx/engawa/routes.d/api-ping.conf;\n' \
  > /etc/nginx/engawa/routes-enabled/api-ping.conf
nginx -t && nginx -s reload

# 無効化・切り戻し
rm /etc/nginx/engawa/routes-enabled/api-ping.conf
nginx -t && nginx -s reload
```

## 応答した実装の判別

- 応答ヘッダー `X-Engawa-Impl: node|rust|-`（server ブロックで常に付与）。
- 振り分け経路のアクセスログ `/var/log/nginx/engawa-split.log`（`engawa_split` 形式）の `impl=`、`via=`（通った道）、`anon=`（匿名GETか）、`upstream=`、`us=`、`urt=`、`rid=`。IPアドレスとクエリは記録しない。
- 件数・エラー率・応答時間の集計は `node scripts/rust-baseline/analyze-access-log.mjs --format engawa_split`（[request-splitting.md](../../docs/rust-migration/request-splitting.md) §6.1）。
- `X-Request-Id` を upstream へ転送する。Rust版は応答へ返し、構造化ログの `trace_id` に記録する。

## 制約

- readiness の検出は `auth_request` → `/healthz` で行い、`engawa_ready` キャッシュの粒度（1秒）まで切り替わりが遅れる。劣化中は503も1秒キャッシュする。期限が切れたときに照会し直すのは1件だけで、その間のほかの要求は前の結果を使う（runbook §4.1）。
- Rust版のプロセス自体が止まった場合は、照会エラー（→ Node版）と upstream backup の両方で Node版へ戻る。
- 送信済みの要求は別実装へ再送しない（計画 §9）。`non_idempotent` は付けない。auth_request の照会は転送前なので、要求が Rust版へ届く前に Node版へ回る分にはこの制約に反しない。
- アプリケーション由来の5xx（Rust版が応答したエラー）は backup へ回さず、そのまま返す。Node版でも同じエラーになる前提で、入口で隠さない。
- `GET /api/emojis` のような匿名GET限定の振り分け（RUST-07）は、経路ファイルの location で `anon-gate.conf` を `auth_request` より前に include する（`routes.d/api-emojis.conf`）。`Authorization` ヘッダーかクエリの `i` がある要求、GET 以外の要求は、readiness の照会もせずに Node版が処理する。`routes.d/api-emojis.conf` は、Rust版に `/api/emojis` が入るまで（RUST-06）`routes-enabled/` に置かない。

## 検証環境

`packages/backend/test-baseline/compose.split.yml` が `demo/` を使い、baseline の Node版・PostgreSQL・Redisに Rust版と前段nginxを足して動かす。手順と確認方法は [docs/rust-migration/request-splitting.md](../../docs/rust-migration/request-splitting.md)。
