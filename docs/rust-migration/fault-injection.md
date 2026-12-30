# Rust版 障害注入の検証（フェーズ1の進む条件）

作成日: 2026-11-29

状態: 初版。自動化した結合試験を `packages/backend-rs/tests/fault_injection.rs` に追加した。2026-11-29 に macOS（Apple Silicon）、Rust 1.100.0、PostgreSQL 15・Redis 7（`packages/backend/test/compose.yml`）で、自動化した10本がすべて通った。手動の項目（#3・#4・#9・#11・#12・#18）は未実行のまま。2026-12-06 に #11（PostgreSQL の `max_connections` 到達）を自動化し（`tests/pg_max_connections.rs`、§3-1）、Node版と比べた（§4-4）。

2026-12-06 追記（c20）: #3〜#6 のプロセス停止→再開と #9 の遅延注入を `packages/backend-rs/tests/dependency_chaos.rs` で自動化し、CI の `rust-backend` workflow に `chaos` ジョブを足した。macOS（Apple Silicon、Docker Desktop）、Rust 1.100.0、PostgreSQL 15・Redis 7・toxiproxy 2.12.0（`packages/backend-rs/tests/chaos/compose.yml`）で5本すべて通った。あわせて、Redis のコマンドは `HEALTH_CHECK_TIMEOUT`（2s）より先に redis-rs の既定の応答タイムアウト（500ms）で打ち切られることが分かった（#8）。

関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §7（フェーズ1の進む条件）・§8.2（障害試験）、[ADR-0003](../adr/0003-postgresql-access.md)、[ADR-0005](../adr/0005-redis-client.md)、[ADR-0009](../adr/0009-rust-05-library-selection.md)

## 1. 対象と前提

フェーズ1の進む条件は「依存停止・再接続・SIGTERM・接続上限を検証し、無変更の旧版へ戻せる」。

- 対象は `packages/backend-rs`（`engawa-backend`、RUST-05基盤）。この段階の依存は **PostgreSQL 1つとRedis 1接続**（`redis`汎用のみ。`redisForJobQueue`には接続しない）で、Node版の6 Redis+DBより少ない。
- Rust版はまだトラフィックを受けていないので「無変更の旧版へ戻せる」は、Rustプロセスを止めるだけで成立する。Node版は無変更で動き続ける。
- 検証は [ADR-0009](../adr/0009-rust-05-library-selection.md) のPoC実機確認（macOS arm64、Rust 1.100.0、PG15、Redis7）を引き継ぎ、このカードでは**再現可能な形に落とす**こと（自動化または手順書）を主眼にする。

## 2. 期待する挙動と検証状況

| # | シナリオ | 期待する挙動（設計） | 検証方法 | 実測 |
| --- | --- | --- | --- | --- |
| 1 | 起動時にDBが到達不能 | `connect_lazy_with`で起動を継続。warnログ `postgresql not reachable at startup`。`/healthz`は503、`/api/ping`は200 | 自動: `binary_deps_down_serves_ping_then_sigterm_exits_clean` | 成功（自動、2026-11-29） |
| 2 | 起動時にRedisが到達不能 | 同上。`redis not reachable at startup` / `redis probe timed out`（プローブは最大5s） | 自動: 同上 | 成功（自動、2026-11-29） |
| 3 | 稼働中にDBが停止 | `/healthz`が2s以内に503へ。`db_ok=false`のwarnログ。`/api/ping`は200 | 自動: `postgres_stop_then_start_recovers_readiness`（`docker compose stop`） | 成功（自動、2026-12-06。停止後の最初の`/healthz`は約2.0sで503、`/api/ping`は約1.4ms） |
| 4 | 稼働中にRedisが停止 | `/healthz`が2s以内に503へ。`redis_ok=false`のwarnログ | 自動: `redis_stop_then_start_recovers_readiness`（`docker compose stop`） | 成功（自動、2026-12-06。停止後の最初の`/healthz`は約20〜40msで503） |
| 5 | DB停止→再開 | `PgPool`が自動再接続し、`/healthz`が200に戻る | 自動（接続kill相当）: `postgres_pool_recovers_after_terminate_backend`。プロセス停止→再開の往復も自動: `postgres_stop_then_start_recovers_readiness` | 成功（自動、2026-11-29。停止→再開は2026-12-06、`start`が返ってから約0.8〜1.2sで200） |
| 6 | Redis停止→再開 | `ConnectionManager`が自動再接続し、`/healthz`が200に戻る | 自動（CLIENT KILL相当）: `redis_reconnects_after_client_kill`。プロセス停止→再開も自動: `redis_stop_then_start_recovers_readiness` | 成功（自動、2026-11-29。停止→再開は2026-12-06、`start`が返ってから約1.5〜9.7sで200。再接続のbackoffで幅がある） |
| 7 | DBが接続を受けるが応答しない（遅延・ハング） | `acquire_timeout`（10s）ではなく、ヘルスチェック側の`HEALTH_CHECK_TIMEOUT`（2s）で503を返す | 自動: `healthz_503_within_timeout_when_deps_hang`（blackholeリスナー） | 成功（自動、2026-11-29） |
| 8 | Redisが同上（遅延・ハング） | `commandTimeout`未設定では、redis-rs 1.x の`ConnectionManager`の既定の応答タイムアウト（500ms）で先に打ち切られ、約0.5sで503。ハングする相手にはヘルスチェック2sで打ち切る | 自動: 同上 + `redis_latency_above_health_timeout_reports_503_then_recovers`（toxiproxy 3s） | 成功（自動、2026-11-29。遅延3sでは約0.52sで503、2026-12-06） |
| 9 | 依存の遅延（数十〜数百msの追加遅延） | readiness・応答が遅れるが誤判定しない。打ち切りの期限を超える遅延は503、外すと200 | 自動: `latency_below_health_timeout_keeps_ready`（DB・Redisとも下り300ms）、`postgres_latency_above_health_timeout_reports_503_then_recovers`（DB 3s） | 成功（自動、2026-12-06。300msで`/healthz`は約0.92〜1.37sの200、遅延なしは約30ms。DB 3sで約2.0sの503） |
| 10 | DBプール上限（`db.extra.max`）に到達 | 上限を超えたacquireは待機し、`acquire_timeout`（10s）で`PoolTimedOut`。解放後は即座に取れる | 自動: `postgres_pool_max_connections_is_enforced` | 成功（自動、2026-11-29） |
| 11 | PostgreSQLサーバー側の接続上限（`max_connections`）到達 | 新規接続が`FATAL: sorry, too many clients already`（53300）で失敗。プールに接続がなければ`/healthz`は2sで503、DBを読む要求は`acquire_timeout`（10s）で500。プールが接続を持っていれば使い回して200。空きが出ればプロセスを再起動せずに戻る | 自動: `tests/pg_max_connections.rs`（専用のPostgreSQLが要る。§3-1）。Node版との比較は §4-4 | 成功（自動、2026-12-06。CIには未組み込み） |
| 12 | Node版+Rust版の同時起動でPostgreSQL・Redisの接続数が上限内 | 両者の接続数の合計がサーバー上限内に収まる（計画§6「合計で管理」）。式は [connection-budget.md](connection-budget.md) §4 | 手動: `pg_stat_activity`・`CLIENT LIST` で計測（connection-budget.md §3） | 実測済み（手動、2026-12-06〜07、#430）。両方に負荷をかけてPostgreSQLは最大10+10、Redisは27+1（`clusterLimit: 1`）。**本番の上限・プロセス数は未確認**（connection-budget.md §4.3） |
| 13 | SIGTERM（依存正常、処理中要求あり） | readinessを先に落とす→新規受付停止→in-flight drain→DB close→Redis QUIT→`pidFile`/`socket`削除→期限内に終了 | 自動: `binary_healthz_200_with_live_deps_then_sigterm` + `binary_sigterm_drains_in_flight_then_exits` | 成功（自動、2026-11-29） |
| 14 | SIGTERM（依存停止中） | 同上。依存のcloseが期限を共有して打ち切られても終了する | 自動: `binary_deps_down_serves_ping_then_sigterm_exits_clean` | 成功（自動、2026-11-29） |
| 15 | SIGINT | SIGTERMと同じ終了処理 | 自動: `binary_sigint_exits_clean` | 成功（自動、2026-11-29） |
| 16 | drainが`ENGAWA_SHUTDOWN_TIMEOUT_MS`を超過 | 期限でserveタスクをabortし、後始末（DB close・QUIT・pidFile/socket削除）も同じ期限で打ち切って終了。ログ`drain timeout exceeded` | 自動: `binary_sigterm_drain_timeout_forces_exit` | 成功（自動、2026-11-29） |
| 17 | 終了時の`pidFile`・Unix `socket`削除 | 正常終了・初期化失敗のどちらでもpidFileを消す（`PidFileGuard`）。socketは起動時に古いファイルを消し、終了時に消す | 自動: `binary_unix_socket_cleanup_on_sigterm` | 成功（自動、2026-11-29） |
| 18 | SIGKILL・異常終了 | 後始末は走らない（OS管理）。pidFile/socketが残る→次回起動時にsocketは消される。pidFileは残る（Node版と同じ運用前提） | 手動。設計上の記載のみ | 未実行 |

## 3. 自動化した試験（`packages/backend-rs/tests/fault_injection.rs`）

外部サービス不要（依存は未接続ポートまたはblackholeリスナー。実バイナリは `env!("CARGO_BIN_EXE_engawa-backend")` で起動し、シグナルは `/bin/kill` で送る。unixのみ）:

- `binary_deps_down_serves_ping_then_sigterm_exits_clean` — #1・#2・#14。依存停止でも起動→`/api/ping` 200・`/healthz` 503→SIGTERM→exit 0→ログ `received shutdown signal`/`shutdown complete`→pidFile削除。
- `binary_sigint_exits_clean` — #15。SIGINTで同じ終了処理とログ。
- `binary_sigterm_drains_in_flight_then_exits` — #13。ボディ未完了の`/api/ping`を掴んでin-flightを作り、SIGTERM中にプロセスが残ること、新規接続が拒否されること（axumのgraceful shutdownはacceptをやめてlistenerをdropするので`ConnectionRefused`。acceptに間に合った接続がある場合は応答が来ないことも併せて確認）、ボディ完成で`pong`が返り`drained in-flight requests`→`shutdown complete`までを確認。
- `binary_sigterm_drain_timeout_forces_exit` — #16。in-flightを解放せず、`ENGAWA_SHUTDOWN_TIMEOUT_MS=1500`で強制終了と`drain timeout exceeded`ログを確認。
- `binary_unix_socket_cleanup_on_sigterm` — #17。古いsocketファイルの起動時削除、SIGTERMでsocket・pidFile削除、`chmodSocket`適用。
- `healthz_503_within_timeout_when_deps_hang` — #7・#8。TCPは繋がるが応答しない依存に対し、`/healthz`が`HEALTH_CHECK_TIMEOUT`の枠内（実測で2s超〜10s未満をassert）で503。

実PostgreSQL / Redisが要るもの（`ENGAWA_TEST_DATABASE_URL` / `ENGAWA_TEST_REDIS_URL`設定時のみ実行。CIの`rust-backend`ジョブがサービスを提供）:

- `postgres_pool_recovers_after_terminate_backend` — #5。`pg_terminate_backend`でプールの接続を殺し、次の`SELECT 1`が`test_before_acquire`経由で再接続して通る。
- `redis_reconnects_after_client_kill` — #6。別接続から`CLIENT KILL`し、その後の`PING`を期限付きで繰り返して再接続を確認する。**注意**: 自分の接続への`CLIENT KILL`は応答が返らずKILLしたかを確かめられないため、別接続から行う。RESP2では切断のpush通知がないので、kill直後のコマンドは死んだソケットに投げて`connection dropped`で失敗する。`ConnectionManager`は失敗したコマンドを**retryしない**（`number_of_retries`は再接続試行の回数）— 再接続は背景で行われ、次以降のコマンドが通るようになる。
- `postgres_pool_max_connections_is_enforced` — #10。`max_connections=2`で枯渇→3本目のacquireが`acquire_timeout`（10s）で`PoolTimedOut`→解放で即取得。
- `binary_healthz_200_with_live_deps_then_sigterm` — #13。実依存で`/healthz` 200を確認してからSIGTERM→exit 0→`shutdown complete`→pidFile削除。

実行:

```sh
cd packages/backend-rs
cargo test --locked --test fault_injection        # 外部サービス不要分のみ実行（env未設定の試験はskip）
ENGAWA_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54312/test-cherrypick \
ENGAWA_TEST_REDIS_URL=127.0.0.1:56312 \
  cargo test --locked --test fault_injection      # 全試験
```

### 3-1. サーバー側の接続上限（#11、`packages/backend-rs/tests/pg_max_connections.rs`）

接続を埋め尽くすので、共有の dbtest ではなく `max_connections=10`・`superuser_reserved_connections=0` の専用の PostgreSQL（`tests/compose.pg-max-connections.yml`）に向ける。`ENGAWA_TEST_PG_LIMITED_URL` と `ENGAWA_TEST_REDIS_URL` の両方があるときだけ実行する。誤って共有の DB を埋めないよう、`max_connections` が 50 を超える DB では失敗させる。

試験は実バイナリを起動し、試験側の接続（`application_name=engawa-maxconn-filler`）で空きを全部埋めてから、次を確かめる。

- 場面A（起動したときから上限に達している。プールは接続を持たない）: `POST /api/ping` は 200。`/healthz` は 503（`HEALTH_CHECK_TIMEOUT` の2sで打ち切る）。`GET /api/emojis` は 500（sqlx は 53300 を接続時の一時的な失敗として扱い、`acquire_timeout` の10sまで再試行してから `PoolTimedOut`）。空きを戻すと、再起動せずに `/healthz` が 200、`/api/emojis` が 200 に戻る。
- 場面B（動いている間に上限に達する。プールは接続を持っている）: 上限に達しても、既に持っている接続を使い回すので `/healthz`・`/api/emojis` は 200 のまま。その接続をサーバー側で切り（`pg_terminate_backend`）、空いた分を試験側が埋めると、`/healthz` は 503、`/api/emojis` は 500。空きを待っている要求は、空きが出た時点で接続を取って 200 を返す（`acquire_timeout` の枠内の再試行）。
- ログ: `healthz reports not ready`（`db_ok=false`）の warn が残る。最後に SIGTERM で exit 0。

```sh
cd packages/backend-rs
docker compose -f tests/compose.pg-max-connections.yml up -d --wait
ENGAWA_TEST_PG_LIMITED_URL=postgres://postgres@127.0.0.1:54313/engawa-maxconn \
ENGAWA_TEST_REDIS_URL=127.0.0.1:56313 \
  cargo test --locked --test pg_max_connections -- --nocapture
docker compose -f tests/compose.pg-max-connections.yml down
```

ほかの compose と同時に動かすときは、`-p` で project 名を、`ENGAWA_PG_LIMITED_PORT`・`ENGAWA_REDIS_LIMITED_PORT` でホストのポートを変える。

実測（2026-12-06、macOS 27.2 arm64・Docker 29.5.2、Rust 1.100.0、PostgreSQL 15.20・Redis 7、`max_connections=10`。`-p c19`、ポート 54919・56919 で実行。3回とも成功し、1回目の `--nocapture` の出力から）:

| 場面 | 要求 | 結果 |
| --- | --- | --- |
| A（試験側9本＋管理用1本で満杯） | `POST /api/ping` | 200、2ms |
| | `GET /healthz` | 503、2.0s |
| | `GET /api/emojis` | 500、10.0s |
| | 空きを戻した後の `/healthz` | 0.17s で 200 |
| | 同 `/api/emojis` | 200、52ms |
| B（バイナリが接続を2本持ったまま満杯） | `GET /healthz` | 200、15ms |
| | `GET /api/emojis` | 200、14ms |
| B（2本を切り、空きを埋め直した後） | `GET /healthz` | 503、2.0s |
| | `GET /api/emojis` | 500、10.0s |
| | 解放の2s前から待っていた `/api/emojis` | 200、2.9s |
| | 解放後の `/healthz` | 45ms で 200 |

### 3-2. 依存のプロセス停止→再開・遅延注入（#3〜#9、`packages/backend-rs/tests/dependency_chaos.rs`、c20）

`tests/chaos/compose.yml` の PostgreSQL・Redis・toxiproxy を使い、`ENGAWA_CHAOS_COMPOSE_PROJECT` を設定したときだけ実行する。CI は `rust-backend` workflow の `chaos` ジョブ。試験どうしは同じ依存を操作するので、ロックで1本ずつ流す。

- `postgres_stop_then_start_recovers_readiness` / `redis_stop_then_start_recovers_readiness` — #3〜#6。`docker compose stop`の直後の`/healthz`が503で1回あたり`2 × HEALTH_CHECK_TIMEOUT + 1s`以内に返る、warnログ`healthz reports not ready`で止めた依存だけが`false`、`/api/ping`は1s未満で200、停止中は503のまま、`docker compose start`の後に60s以内で200へ戻り続けて200、最後にSIGTERMでexit 0。
- `latency_below_health_timeout_keeps_ready` — #9。DB・Redisとも下り300msの遅延で、`/healthz`は200のまま（遅延が効いて300ms以上かかる）、`healthz reports not ready`が出ない、`/api/ping`は300ms未満。
- `postgres_latency_above_health_timeout_reports_503_then_recovers` — #7・#9。DBに3sの遅延で、`/healthz`が`HEALTH_CHECK_TIMEOUT`以上・上限以内で503（`db_ok=false`）、遅延を外すと200。
- `redis_latency_above_health_timeout_reports_503_then_recovers` — #8・#9。Redisに3sの遅延で、redis-rsの既定の応答タイムアウト（500ms）以上・`HEALTH_CHECK_TIMEOUT`未満で503（`redis_ok=false`）、遅延を外すと200。

```sh
cd packages/backend-rs
docker compose -p c20 -f tests/chaos/compose.yml up -d --wait   # ホストのポート 55420・55421・56320・56321・58474
ENGAWA_CHAOS_COMPOSE_PROJECT=c20 cargo test --locked --test dependency_chaos -- --nocapture
docker compose -p c20 -f tests/chaos/compose.yml down -v
```

### 検証で直したこと（2026-11-29）

初回の実行では `cargo test` が終わらなかった。原因は試験側の3点で、直してある。

- `binary_deps_down_serves_ping_then_sigterm_exits_clean` と `binary_sigterm_drains_in_flight_then_exits` は、HTTP/1.0 で送った要求の応答に `HTTP/1.1 200` を期待していた。サーバーは要求と同じ `HTTP/1.0 200 OK` を返すので、状態行のステータスコードだけを見るようにした。
- 試験が失敗すると、起動した `engawa-backend` が止められずに残り、次の試験やテスト全体が終わらなくなった。子プロセスを試験の終わりに必ず止める `KillOnDrop` を足した。
- `postgres_pool_max_connections_is_enforced` は、接続を1本借りたまま `PgPool::close` を呼んでいた。close は貸し出し中の接続が全部戻るまで待つので、永久に終わらなかった。close の前に接続を返すようにした。

## 4. 自動化しきれないものの手順（手動）

`packages/backend/test/compose.yml`のdbtest（PostgreSQL 15、`127.0.0.1:54312`）とredistest（Redis 7、`127.0.0.1:56312`）を使う前提。

### 4-1. 依存の停止→再開（#3〜#6）

Rust版は `dependency_chaos.rs` で自動化した（§3）。以下はNode版との比較など、手で確かめるときの手順。

```sh
docker compose -f packages/backend/test/compose.yml up -d
ENGAWA_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54312/test-cherrypick \
ENGAWA_TEST_REDIS_URL=127.0.0.1:56312 \
  cd packages/backend-rs && cargo run --locked &   # test.yml相当のconfigを用意する
curl -i localhost:61812/healthz                    # 200
docker stop <dbtestコンテナ>
curl -i localhost:61812/healthz                    # 2s以内に503、warnログ db_ok=false
curl -X POST -H 'Content-Type: application/json' -d '{}' localhost:61812/api/ping   # 200（依存不要）
docker start <dbtestコンテナ>
curl -i localhost:61812/healthz                    # 200に復帰（自動再接続）
# Redisも同様に stop → 503(redis_ok=false) → start → 200
```

記録するもの: 503遷移までの遅延、復帰までの時間、warnログの有無、`/api/ping`が止まらないこと。Node版でも同じ手順を踏み、挙動を比較する（§5）。

### 4-2. SIGTERM系の手動確認（#13〜#17）

`ENGAWA_SHUTDOWN_TIMEOUT_MS`を変えながら、処理中要求がある状態（長いボディ送信や、依存クエリを持つエンドポイント追加後）で`kill -TERM/-INT <pid>`。観察: `received shutdown signal`→`/healthz`が503→新規接続が拒否される（listenerが閉じられる）→`drained`→`shutdown complete`→pidFile/socket削除。

### 4-3. 遅延の注入（#9）

「応答しない」はblackholeリスナー（`healthz_503_within_timeout_when_deps_hang`）、「遅いが応答する」はtoxiproxyの`latency`（`dependency_chaos.rs`、§3）で自動化した。遅延量を変えた実測をするときは、`tests/chaos/compose.yml` を立て、toxiproxyのAPI（`127.0.0.1:58474`）で`latency` toxicを付け外しする。

### 4-4. サーバー側の接続上限（#11・#12）

- PostgreSQL（#11）: Rust版は §3-1 の自動試験で確かめる。Node版は自動化しておらず、次の手順で一度測った。
  1. `packages/backend/test-baseline` の web イメージ（Node版）を、`max_connections=30`・`superuser_reserved_connections=0` の `postgres:15-alpine` と Redis に向けて、別の compose project で起動する（設定の `db.extra.application_name` を `engawa-node` にして、Node版の接続を見分ける）。Node版はマイグレーションと primary・worker の起動に接続を使うので、Rust版の試験の 10 より大きくした。
  2. `/healthz` が 200 になったら、ホストから `pg`（`packages/backend` の依存）で接続を開き続けて空きを全部埋め、`/healthz`・`POST /api/ping`・`GET /api/emojis` を測る。埋めたまま 5s・15s 待って測り直す（pg-pool の `idleTimeoutMillis` の既定は 10s）。
  3. `pg_terminate_backend` で `application_name='engawa-node'` の接続を切り、空いた分を埋め直して測る。`GET /api/emojis` を1本投げた2s後に全部を解放し、その要求と解放後の応答を測る。

  実測（2026-12-06、macOS 27.2 arm64・colima の Docker 29.5.2、`engawa-baseline:9695934b3e`、`NODE_ENV=production`、`clusterLimit: 1`（primary + worker 1）、PostgreSQL 15-alpine、1回）:

  | 場面 | 結果 |
  | --- | --- |
  | 埋める前 | Node版の接続 2本（idle）。3つとも 200 |
  | 満杯（試験側 26本） | Node版の接続を使い回して、3つとも 200（直後・5s後・15s後）。15s後にはNode版の接続が 3本から1本に減っていた（pg-pool の idle 切断）が、残りの1本で通った |
  | Node版の接続を切って埋め直した後 | `/healthz` 503（0.19s）、`/api/ping` 200、`/api/emojis` 500 `INTERNAL_ERROR`（0.31s） |
  | 解放の2s前に投げた `/api/emojis` | 500、94ms（空きを待たずに失敗した） |
  | 解放後 | 0.3s 以内に3つとも 200（再起動なし） |

- **Rust版との違い**: 上限で断られたとき、Node版（pg-pool）は再試行せずに直ちに失敗する。Rust版（sqlx）は 53300 を一時的な失敗として `acquire_timeout`（10s）まで再試行する。そのため `/healthz` の 503 は Node版が約0.2s、Rust版が2s（`HEALTH_CHECK_TIMEOUT`）。DBを読む要求は Node版が直ちに 500、Rust版は最大10s待ってから 500 で、待っている間に空きが出れば 200 を返す。上限に近い状態が続くと、Rust版は要求を最大10s抱えるので、同時に処理中の要求が増える。どちらも、既に持っている接続を使い回せる間は影響を受けず、空きが出ればプロセスを再起動せずに戻る。Node版の pg-pool は idle の接続を 10s で手放すので、上限に達した状態では、アイドルな時間の後に影響を受けやすい（Rust版の sqlx は `idle_timeout` の既定 10分）。
- Redis: `CONFIG SET maxclients <小さい値>`。`CLIENT LIST`/`INFO clients`でNode版+Rust版の合計接続数を数える（#12。Rust側は現状1接続＋再接続中の増分）。

## 5. Node版との比較（コード確認。#11 は §4-4 で実測、ほかは未実行）

| 項目 | Node版（現行） | Rust版 |
| --- | --- | --- |
| readinessの判定 | `readyRef` + DB `SELECT 1` + **Redis 5接続の`PING`**（[HealthServerService.ts](../../packages/backend/src/server/HealthServerService.ts)） | `ready` + DB `SELECT 1` + Redis **1接続**の`PING` |
| ヘルスチェックのタイムアウト | 全体で2s（`HEALTH_CHECK_TIMEOUT`、2026-12-26 に追加。確認は同時に走る）。それより前は期限がなく、依存が無応答だと`/healthz`も応答しないことがあった（§6-2 で部品ごとに実測） | 依存ごとに2s（`HEALTH_CHECK_TIMEOUT`）。DB+Redisで最悪約4sで503 |
| SIGTERM時のreadiness | `readyRef`は落ちない。shutdown hooksでDB/Redisを切った後に503になるだけで、「先に落とす」順序はない | 先に`ready=false`→503にしてから受付停止・drain（[main.rs](../../packages/backend-rs/src/main.rs)） |
| drainの期限 | **なし**。Nest `enableShutdownHooks`→`dispose()`→`allSettled()`→DB/Redis切断→`CHERRYPICK_SHUTDOWN` warning→`process.exit()`（[GlobalModule.ts](../../packages/backend/src/GlobalModule.ts)、[entry.ts](../../packages/backend/src/boot/entry.ts)）。詰まった要求で止まりうる | `ENGAWA_SHUTDOWN_TIMEOUT_MS`（既定30000）で打ち切り。DB close・Redis QUITも同じ期限を共有 |
| `pidFile` | 起動時に書くが**終了時に消さない**（`unlink`なし。master.ts:76） | `PidFileGuard`で正常終了・初期化失敗のどちらでも削除 |
| Unix `socket` | 起動時に古いsocketを`unlinkSync`（ServerService.ts:269） | 起動時削除＋終了時削除＋`chmodSocket` |
| クラスタ | primaryはSIGTERMでworker再spawnを止めるだけ。workerは各々がshutdown hooks→warning→exit | シングルプロセス（`CP_DISABLE_CLUSTERING`no-op） |
| PostgreSQLの`max_connections`到達（#11） | 接続の確立が53300で断られると直ちに失敗（`/healthz` 503は約0.2s、DBを読む要求は直ちに500）。idleの接続は10sで手放す（pg-poolの既定）。実測は§4-4 | 53300を`acquire_timeout`（10s）まで再試行。`/healthz`は2sで503、DBを読む要求は最大10s待って500か、空きが出れば200（§3-1） |
| 停止中の`/api/ping`相当 | pingはDB/Redisに触れないので応答する（要実測） | 200を確認（自動テスト） |

SIGTERM 時の受付停止・drain・終了までの時間は、2026-12-05 に Node版で実測した（[request-splitting.md](request-splitting.md) §5「Node版の停止・再起動を伴うときの注意」）。表のとおり readiness を先に落とす順序はなく、drain の期限もなかった。

**差分として残すもの**（2026-12-26 に決定、§6-2）: Node版のdrainに期限がない点、Node版の`pidFile`が消えない点。

## 6. フェーズ1の進む条件に対する評価

| 条件 | 状態 |
| --- | --- |
| 依存停止・再接続を検証 | **満たす**。接続の切断からの再接続（`pg_terminate_backend`/`CLIENT KILL`）、プロセスの停止→再開、遅延の注入を自動化し、CI（`cargo test`・`chaos`ジョブ）で成功（2026-12-24 の develop、`8a8ce5170a`） |
| SIGTERMを検証 | **満たす**。readiness先行→受付停止→drain→期限→後始末の一連を結合試験で固定し、CIで成功（同上） |
| 接続上限を検証 | **満たす（隔離環境）**。プール上限（#10）はCIで、サーバー側上限（#11）は専用のPostgreSQLを立ててローカルで成功（CIには未組み込み）。Node+Rust合計（#12）は手動で実測済み。本番の値に当てはめた確認は、適用のときに行う |
| 無変更の旧版へ戻せる | **成立**。Rust版は未配備で、Node版は無変更のまま動く。Rustプロセスを起動しない/止めるだけで旧版のみの状態に戻る |

**判定（2026-12-24 更新）**: 隔離環境で確かめられる範囲では、フェーズ1の進む条件を満たす。残るのは、本番の値での接続数の確認（[connection-budget.md](connection-budget.md) §4.3）、#11 のCIへの組み込み、#18（SIGKILL、手動・未実行）。§6-2 は 2026-12-26 に決めた。

### 6-1. 残課題（別カード向け）

- ~~CI上で依存の停止→再開・遅延注入を再現する仕組み~~ → c20 で `chaos` ジョブとして追加した（§3）。
- Redisの応答タイムアウト: `commandTimeout`未設定のとき、Rust版は redis-rs 既定の500msでコマンドを打ち切る（ioredis は既定で打ち切らない）。Node版と揃えるか（`response_timeout`を明示的に`None`にする）、500msを仕様とするか、`HEALTH_CHECK_TIMEOUT`に合わせるかは判断待ち。
- ~~Node版+Rust版の接続数の合計管理の測定式~~ → [connection-budget.md](connection-budget.md)（#430）。本番の上限値の記入（§4.3）は運用側に残る。

### 6-2. Node版との差分（2026-12-26 に決定）

2026-12-24 に選択肢と推奨をまとめ、2026-12-26 に**4つとも推奨のとおりに決めた**。

- 1の(b): 実装した（`HealthServerService`）。偽の依存を使った単体テストで、無応答なら2sで503、イベントループが期限より長く止まっても応答が届いていれば200になることを確かめた。本物のRedis・PostgreSQLを無応答にした確認は未実行。
- 2・3の(a): Node版は変えない。
- 4の(c): Rust版は、終了時に中身が自分のPIDのときだけ`pidFile`を消す（`PidFileGuard`、単体テストあり）。起動時の上書きは変わらないので、**パスを分けることは引き続き必要**。

| # | 判断すること | 選択肢 | 推奨（＝決定） |
| --- | --- | --- | --- |
| 1 | Node版の`/healthz`のタイムアウト | (a) 現状のまま、呼ぶ側（監視・プロキシ）の timeout で補う (b) 依存ごとに打ち切って503を返す（Rust版と同じ2s） | **(b)**。Rust版の戻り先はNode版なので、依存が止まったときに「Node版も不健全」と短い時間で分かる必要がある。変更は`HealthServerService`だけで済む。下の注意の対策を入れる |
| 2 | Node版のdrain | (a) 現状のまま、運用で補う（[request-splitting.md](request-splitting.md) §5、systemdの`TimeoutStopSec`） (b) drainに期限を付ける (c) readinessを先に落としてから受付を止め、期限も付ける | **(a)**。Node版の停止は全経路が止まる保守作業として扱うことにしてあり、振り分けのゲートはNode版の`/healthz`を見ないので、(c)の効果は今の構成では出ない。Node版を複数並べて入れ替えるようになったら(c)を検討する |
| 3 | Node版の`pidFile` | (a) 現状のまま（終了時に消さない） (b) 終了時に、中身が自分のPIDのときだけ消す | **(a)**。上流のMisskeyも消さない（2026-12-24 に`develop`で確認）。古いファイルが残る点は手順書に書いてある |
| 4 | Rust版の`pidFile`・`socket` | (a) 手順書で「Node版と別のパスにする」と定める (b) Rust版が、中身が自分のPIDでない`pidFile`を消さないようにする (c) 両方 | **(c)**。下の「衝突」を参照。(a)は[request-splitting.md](request-splitting.md) §8 に書いた。(b)も実施した |

**`/healthz`が決着するまでの時間（2026-12-24、部品での実測）**: Node版が使う`ioredis` 5.8.1・`pg` 8.16.3を既定の設定（`pg`は`statement_timeout: 10000`だけ指定）で、手元の偽サーバーにつないで、`PING`と`SELECT 1`が決着するまでを1回ずつ測った（macOS arm64、Node.js 26.12.1）。Node版そのものの`/healthz`では測っていない。期限を入れる前の値で、いまは2sで打ち切る。

| 依存の状態 | 決着までの時間 |
| --- | --- |
| Redisが停止（接続拒否） | 約10.5s で失敗（`maxRetriesPerRequest`の既定20回の再接続を使い切る） |
| Redisが接続済みのまま無応答 | 25s 待っても決着しない |
| PostgreSQLが停止（接続拒否） | すぐ失敗 |
| PostgreSQLが新しい接続を受けるが無応答 | 45s 待っても決着しない（`statement_timeout`はサーバー側の期限なので、応答しないサーバーには効かない） |

- **1の(b)の注意**: Node版はイベントループが数秒以上止まることがある（[baseline](baseline/README.md) §4.6）。止まりが解けた直後はタイマーが先に動くので、依存が正常でもタイムアウトと判定しうる。タイムアウトしたら`setImmediate`を1回挟んで結果を見直すなど、止まりを依存の異常と取り違えない作りにする。Dockerイメージの`HEALTHCHECK`（5s間隔、20回失敗で unhealthy）は`/healthz`を使うので、この判定の影響を受ける。
- **2の補足**: `GlobalModule`の終了処理の`allSettled()`は、本番では何も待たない。`trackPromise`はテストのときだけPromiseを記録する（`config/environment.ts`の`trackPromises: isTest`）。後回しにした処理は、本番の終了時に待たれずに切れうる。
- **衝突（コード確認、未実行）**: Rust版はNode版と同じ設定ファイルを読める。`pidFile`が設定されていると、Rust版は起動時にNode版のファイルを自分のPIDで上書きし、終了時に消す。2026-12-26 からは、その後にNode版が書き直していれば消さない（`main.rs`の`PidFileGuard`）。`socket`が設定されていると、Rust版は起動時にNode版のsocketを消して同じパスでlistenし、終了時にも消すので、**Node版に新しい接続が届かなくなる**。

## 7. 検証環境

- 執筆・自動試験の追加: macOS aarch64（darwin）。**cargo/dockerの実行は環境制約で未実施**。
- 自動試験の実行先: `.github/workflows/rust-backend.yml`（ubuntu、Rust 1.100.0、PostgreSQL 15・Redis 7サービス）。
- 先行実測: ADR-0009記録（macOS arm64、Rust 1.100.0、PG15、Redis7。依存停止→再開→200、SIGTERM drainを確認済み）。
