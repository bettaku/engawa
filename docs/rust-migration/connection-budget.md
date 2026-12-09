# Node 版と Rust 版の DB・Redis 接続数の合計

作成日: 2026-12-06

状態: 初版。Node 版と Rust 版を同じ PostgreSQL・Redis に繋いで、アイドル時と負荷時の接続数を測った（§3）。設定値から接続数を出す式（§2）と、上限の決め方（§4）を書いた。本番の値（`max_connections`、プロセス数、Redis の上限）は未確認で、§4.3 の表を埋めるのは運用側。

関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §6（「DB・Redis接続プールは新旧プロセスの合計で上限を管理する」）、[fault-injection.md](fault-injection.md) #10〜#12、[request-splitting.md](request-splitting.md)、[ADR-0003](../adr/0003-postgresql-access.md)、[ADR-0005](../adr/0005-redis-client.md)

## 1. 結論

- **PostgreSQL**: 接続数の上限は「プール数 × `db.extra.max`」で決まる。Node 版も Rust 版も既定は 10。Node 版は Nest のアプリ（`server()`・`jobQueue()`）ごとに別のプールを持ち、既定の起動（クラスタ有効）では **1 + min(`clusterLimit`, CPU 数)** 個になる（`disableClustering` では 1 プロセスに 2 個。§2.1）。Rust 版はプロセスに 1 個。
- **Redis**: Node 版は Nest のアプリ 1 つあたり **9 本（`server()`）または 18 本（`jobQueue()`）**、Rust 版は **1 本**。負荷では増えない（実測）。Redis の `maxclients`（既定 10000）に届くことはまずないが、マネージド Redis の上限が小さいときは数える。
- **アイドル時の振る舞いが違う**: Node 版（node-postgres）は使っていない接続を 10 秒で閉じる。Rust 版（SQLx）は 10 分以上アイドルの接続を **10 分ごとの掃除**で閉じるので、負荷の後 **10〜20 分**は `db.extra.max` 本を持ち続ける（§3.3）。合計の見積もりはアイドル時の値でなく、**両方が上限まで使った値**で行う。
- 同じ設定ファイルを両方に読ませると、`db.extra.max` は**両方に同じ値**で効く。Rust 版だけ小さくしたいときは、Rust 版に別の設定ファイル（`CHERRYPICK_CONFIG_YML`）を渡す。

## 2. 設定値と接続数の関係（コードから）

### 2.1 PostgreSQL

| 実装 | プール | 上限 | アイドル時に閉じるまで | 根拠 |
| --- | --- | --- | --- | --- |
| Node 版 | TypeORM → node-postgres（pg-pool 3.14）。**Nest のアプリ1つにつき1つ** | `db.extra.max`。未設定なら 10（pg-pool の既定） | 10 秒（`idleTimeoutMillis` の既定）。最小数の指定はない | [postgres.ts](../../packages/backend/src/postgres.ts) の `extra` |
| Node 版（`dbReplications: true`） | 上に加え、`dbSlaves` の1台ごとに1つ | 各 `db.extra.max` | 同上 | 同上。レプリカの接続はレプリカのサーバーに数える |
| Rust 版 | SQLx `PgPool`（sqlx 0.9）。プロセスに1つ | `db.extra.max`。未設定なら 10（`DEFAULT_MAX_CONNECTIONS`） | **10〜20 分**（SQLx の `idle_timeout` 既定 10 分。掃除は `min(idle_timeout, max_lifetime)` = 10 分ごと）。`min_connections(0)`、`max_lifetime` 30 分 | [db.rs](../../packages/backend-rs/src/db.rs) |
| Rust 版（`dbReplications: true`） | レプリカには繋がない（未対応として起動時に報告） | — | — | `config/mod.rs` |

Node 版の Nest のアプリの数は起動のしかたで変わる（[boot/master.ts](../../packages/backend/src/boot/master.ts)、[boot/worker.ts](../../packages/backend/src/boot/worker.ts)、[boot/common.ts](../../packages/backend/src/boot/common.ts)）。`server()` と `jobQueue()` はそれぞれ別のアプリを作るので、1つのプロセスで両方動かすとプールも2つになる。ワーカー数は `min(clusterLimit, os.cpus().length)`（`os.cpus()` はコンテナの CPU 制限ではなくホスト・VM の CPU 数）。

| 起動のしかた | master | ワーカー（W = `min(clusterLimit, CPU数)`） | Node 版のプールの数 |
| --- | --- | --- | --- |
| 既定（クラスタ有効） | `server()` | 各 `jobQueue()` | 1 + W |
| `onlyServer`（クラスタ有効） | なし（fork だけ） | 各 `server()` | W |
| `onlyQueue`（クラスタ有効） | `jobQueue()` | 各 `jobQueue()` | 1 + W |
| `disableClustering` | `server()` と `jobQueue()` | — | 2 |
| `disableClustering` + `onlyServer` または `onlyQueue` | どちらか一方 | — | 1 |

実測したのは「既定」だけ（W = 1 と 2）。ほかの行はコードから出した値で、未実行。

### 2.2 Redis

| 実装 | 接続 | 本数 | 接続先の設定 |
| --- | --- | --- | --- |
| Node 版（どのアプリでも） | `redis`（汎用）、`redisForPub`、`redisForSub`（`SUBSCRIBE`）、`redisForTimelines`、`redisForReactions`、`redisForJobQueue`（BullMQ の Queue で共有） | 6 | それぞれの `redisFor*`（省略時は `redis`） |
| Node 版（どのアプリでも） | TypeORM のクエリキャッシュ（ioredis） | 1（`db.disableCache: true` なら 0） | `redis` |
| Node 版 `server()` | `QueueStatsService` の `QueueEvents`（deliver・inbox、`XREAD`） | 2 | `redisForJobQueue` |
| Node 版 `jobQueue()` | BullMQ の Worker 11 個の待ち受け用（`BZPOPMIN`）。並列数（`deliverJobConcurrency` など）を上げても増えない | 11 | `redisForJobQueue` |
| Rust 版 | `redis`（汎用）の `ConnectionManager` | 1 | `redis`。`redisForJobQueue` などには繋がない |

まとめると、Node 版は `server()` のアプリ1つで **9 本**、`jobQueue()` のアプリ1つで **18 本**（どちらもキャッシュ有効のとき）。`redisFor*` を別のサーバーに分けているときは、上の表の「接続先の設定」で振り分けて数える。

## 3. 実測

### 3.1 環境

| 項目 | 値 |
| --- | --- |
| 日付 | 2026-12-06（UTC 16:57〜17:43）、2026-12-07（UTC 06:35〜06:58。§3.3 と #9。環境は同じで、間で 13 時間ほどコンテナを一時停止したので、停止をまたいだ値は捨てて測り直した） |
| ホスト | macOS 27.2.1、Apple Silicon（arm64）。Docker は colima の VM（4 CPU、8GB）。**同じ VM で他の検証のコンテナも動いていて、CPU が混んでいた** |
| 構成 | [test-baseline](../../packages/backend/test-baseline/) の `compose.yml` + `compose.split.yml`（web = Node 版、rust = Rust 版、edge = nginx）。compose の project 名を `c21` にして、他の検証の DB・Redis を数えないようにした |
| Node 版 | イメージ `engawa-baseline:local`（9695934b3e から作成。`packages/backend/src` は測定時の develop feb306c151 と同じ）。`NODE_ENV=production`、[config/default.yml](../../packages/backend/test-baseline/config/default.yml)（`clusterLimit: 1`、`db.extra` なし） |
| Rust 版 | develop feb306c151 の `packages/backend-rs` を `compose.split.yml` でビルド（rustc 1.100.1）。設定は [contrib/request-splitting/demo/rust.yml](../../contrib/request-splitting/demo/rust.yml)（`db.extra` なし） |
| PostgreSQL | 15.20（alpine）、`max_connections=200`、`superuser_reserved_connections=3` |
| Redis | 7.4.12（alpine）、`maxclients` 10000 |
| データ | small のスナップショット（`./run.sh restore small`） |
| 負荷 | test-baseline の k6（`k6/baseline.js`）を同じネットワークから。Node 版は `mix`、Rust 版は `emojis_anon`（1要求ごとに DB を引く） |
| 数え方 | PostgreSQL は `pg_stat_activity`（`backend_type = 'client backend'`、自分の psql を除く）を接続元の IP で分けた。Redis は `CLIENT LIST`（自分の redis-cli を除く）。Node 版のプロセス別は、コンテナ内の `/proc/<pid>/fd` と `/proc/net/tcp` で :5432・:6379 への接続を数えた。負荷中は 2 秒ごとに数えて最大を取った |

### 3.2 結果

| # | 状態 | Node 版 PG | Rust 版 PG | PG 合計 | Node 版 Redis | Rust 版 Redis | Redis 合計 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Node 版だけ、アイドル（`clusterLimit: 1`） | 1〜2（master 1、worker 0〜1） | — | 1〜2 | 27（master 9、worker 18） | — | 27 |
| 2 | Node 版だけ、アイドル（`clusterLimit: 2`） | 1（master 1、worker 0・0） | — | 1 | 45（master 9、worker 18・18） | — | 45 |
| 3 | Node 版だけ、`mix` 100 rps 60 秒（飽和） | 最大 10 | — | 10 | 27 | — | 27 |
| 4 | Node 版だけ、`mix` 20 rps 60 秒（飽和） | 最大 11 | — | 11 | 27 | — | 27 |
| 5 | 両方、アイドル（`clusterLimit: 1`） | 1 | 1 | 2 | 27 | 1 | 28 |
| 6 | 両方、Node 版 `mix` 20 rps + Rust 版 `emojis_anon` 200 rps、60 秒 | 最大 10 | 最大 10 | **最大 20** | 27 | 1 | 28 |
| 7 | #6 の 30 秒後 | 1 | **10** | 11 | 27 | 1 | 28 |
| 8 | Rust 版だけ `db.extra.max: 4`、`emojis_anon` 500 rps 45 秒 | 2 | **最大 4** | 6 | 27 | 1 | 28 |
| 9 | Rust 版を作り直し、`emojis_anon` 500 rps 30 秒（既定 10）。終了直後 → 12 分後 → 21.5 分後 | 1〜2 | 10 → 10 → **0** | 11〜12 → 11〜12 → 1〜2 | 27 | 1 | 28 |

- Redis の数は負荷で変わらなかった（#3〜#8）。PostgreSQL だけが負荷で増える。
- #3・#4 は CPU の混雑で Node 版が飽和した（#3 は p95 60 秒・全件失敗、#4 は p95 28 秒・取りこぼし 460）。#6 のときは混雑が引いていて、Node 版 `mix` は p95 27ms・失敗 0、Rust 版は p95 4ms・失敗 0 だった。飽和した #3 でも Node 版 master のプールは 10 で止まり、それ以上は増えなかった。
- #4 の Node 版 11 は、master のプールが上限の 10、worker が 1（チャートの保存などのジョブ）。
- #8 で Rust 版の上限は `db.extra.max` のとおり 4 で止まった。既定（#6）は 10。
- Node 版の接続は `application_name` が空なので、`pg_stat_activity` では区別できない（IP で分けた）。本番で分けて見たいときは §4.4。
- ジョブが詰まったときの Node 版 worker のプール（最大 `db.extra.max` 本）は、ジョブを大量に積む負荷を作れず**未実行**。式（§2.1）では worker も 10 本まで使う。

### 3.3 Rust 版のアイドル接続

#7・#9 のとおり、Rust 版は負荷が終わっても 10 本を持ち続けた。SQLx（sqlx-core 0.9.1 の `spawn_maintenance_tasks`）は、プールを作った時刻から `min(idle_timeout, max_lifetime)` = 10 分ごとに掃除を走らせ、その時点で 10 分以上アイドルの接続を閉じて `min_connections`（0）まで減らす。そのため、負荷の終わりと掃除の時刻の関係で、閉じるまで 10〜20 分かかる。

| 時刻（UTC、2026-12-07） | 経過 | Rust 版の PG 接続（アイドル） | メモ |
| --- | ---: | ---: | --- |
| 06:35:53 | — | 1 | コンテナを作り直して起動（プール作成） |
| 06:36:33 | 0 | 10 | 負荷（#9）が終わった直後 |
| 06:41:35〜06:48:33 | 5〜12 分 | 10 | 06:45:53 の掃除ではアイドル 9.5 分未満なので閉じない。各接続の最終使用は 06:36:22 ごろのまま |
| 06:58:04 | 21.5 分 | **0** | 06:55:53 の掃除で全部閉じた |

Node 版は 10 秒で閉じるので、負荷の後の数を比べると Rust 版のほうが多く見える。上限の見積もりには関係しない（どちらも上限まで使いうる）が、監視で「アイドルなのに Rust 版の接続が多い」のは異常ではない。

## 4. 上限の決め方

### 4.1 PostgreSQL

主サーバー（`db`）について、次が `max_connections` から `superuser_reserved_connections`（既定 3）を引いた値に収まるようにする。

```
  P_node × max_node × (入れ替え中の重なり)      … Node 版
+ P_rust × max_rust × (入れ替え中の重なり)      … Rust 版
+ その他（migration 1、監視、psql・pg_dump などの手作業、他のアプリ）
```

- `P_node`: Node 版のプール数の合計。§2.1 の表で、起動しているすべてのコンテナ・ホストを足す（例: 既定の起動で `clusterLimit: 4`、CPU 4 以上なら 1 + 4 = 5。`onlyServer` と `onlyQueue` を別に動かしているなら、それぞれを足す）。
- `max_node` / `max_rust`: それぞれが読む設定ファイルの `db.extra.max`（未設定なら 10）。
- `P_rust`: Rust 版のプロセス（コンテナ）の数。
- 入れ替え中の重なり: 旧プロセスの drain 中に新プロセスが起動する入れ替え（ローリング）をするなら 2。止めてから起動するなら 1。Rust 版は SIGTERM で drain する（最大 `ENGAWA_SHUTDOWN_TIMEOUT_MS`）。Node 版は drain しない（[request-splitting.md](request-splitting.md)）が、新旧が重なる時間はある。
- 収まらないときは、まず Rust 版の `db.extra.max` を小さくする（Rust 版はまだ匿名の `GET /api/emojis` などしか処理しないので、少なくて足りる。#8 では 4 本で 500 rps を失敗なく返した）。Node 版の値は、移行前から本番で動いている値を変えない。
- `dbReplications: true` のときは、レプリカのサーバーごとに Node 版の分（`P_node × max_node`）だけを数える。Rust 版はレプリカに繋がない。

例: 1 台に Node 版（既定の起動、`clusterLimit: 2`、`max` 未設定）と Rust 版 1 つ（`max` 未設定）、ローリングなし → 3 × 10 + 1 × 10 + その他 = 40 + その他。Rust 版を `max: 4` にすれば 34 + その他。

### 4.2 Redis

サーバーごとに（`redisFor*` を分けていればそれぞれ）、§2.2 の表で数える。既定の起動・キャッシュ有効・全部同じサーバーなら:

```
  9 × (server() のアプリ数) + 18 × (jobQueue() のアプリ数)   … Node 版
+ 1 × P_rust                                                   … Rust 版
+ その他（監視、redis-cli など）
```

これに入れ替え中の重なりを掛ける。Redis 7 の `maxclients` 既定 10000 には遠いので、ふつうは問題にならない。マネージド Redis などで上限が小さいとき、または `redisForJobQueue` を別のサーバーに分けているときに確かめる。

### 4.3 本番で埋める値（未確認）

この表は本番の値が分からないため空けている。運用側が埋める。

| 項目 | 値 |
| --- | --- |
| PostgreSQL の `max_connections` / `superuser_reserved_connections` | 未確認 |
| 同じ PostgreSQL に繋ぐ他のアプリ・監視の接続数 | 未確認 |
| Node 版の起動のしかた（既定 / `onlyServer`・`onlyQueue` の分離）とプロセス・コンテナ数、`clusterLimit`、CPU 数 | 未確認 |
| Node 版の `db.extra.max` | 未確認 |
| `dbReplications` の有無 | 未確認 |
| Redis の上限（`maxclients` または契約の上限）と `redisFor*` の分け方 | 未確認 |
| 入れ替えのしかた（ローリングか、止めてから起動か） | 未確認 |

### 4.4 監視

- PostgreSQL: `SELECT application_name, state, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' GROUP BY 1, 2;`。Rust 版は `application_name` が `engawa-backend`（`db.extra.application_name` で変えられる）。Node 版は既定で空。Node 版の設定ファイルに `db.extra.application_name: engawa-node` を足せば分けられる（node-postgres の接続設定にそのまま渡る）。ただし Rust 版に**同じ設定ファイル**を読ませると、Rust 版もその名前になるので、名前で分けたいときは Rust 版に別の設定ファイルを渡す。
- Redis: `INFO clients` の `connected_clients`。接続元は `CLIENT LIST` の `addr`。Node 版の BullMQ の接続は `name` に `<host>:queue:<キュー名>:...` が付く。

## 5. 再現の手順

`packages/backend/test-baseline` で、Node 版のイメージ（`./run.sh build`）と small のスナップショットがある前提。他の検証と並べて動かすときは、project 名とホストのポートを変える。`run.sh` は `.env` を読んで環境変数を上書きするので、`.env`（`env.example` のコピー）があるときは、その `BASELINE_WEB_PORT`・`SPLIT_RUST_PORT`・`SPLIT_EDGE_PORT` も下の値にそろえる（`.env` がなければ下の `export` だけでよい）。

```sh
cd packages/backend/test-baseline
export COMPOSE_PROJECT_NAME=c21 BASELINE_WEB_PORT=61921 SPLIT_RUST_PORT=61922 SPLIT_EDGE_PORT=61923
./run.sh restore small                       # db・redis・web（Node 版）
docker compose -f compose.yml -f compose.split.yml up -d --build rust edge

# コンテナの IP（下の数の接続元を読むため）
docker inspect -f '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' c21-web-1 c21-rust-1

# 接続数を数える関数。PostgreSQL・Redis とも接続元の IP ごと
count_conns() {
  date -u +%T
  docker exec c21-db-1 psql -U engawa -d engawa -Atc \
    "select host(client_addr), application_name, state, count(*) from pg_stat_activity
     where backend_type = 'client backend' and pid <> pg_backend_pid() group by 1, 2, 3 order by 1"
  docker exec c21-redis-1 redis-cli client list | awk '{print $2}' | cut -d= -f2 | cut -d: -f1 | sort | uniq -c
}
count_conns                                  # アイドル時
```

負荷（Node 版と Rust 版を同時に 60 秒）をかけ、その間 2 秒おきに数える。両方の負荷が終わったら数えるのをやめる。

```sh
docker compose -f compose.yml -f compose.split.yml run --rm --no-deps -e SCENARIO=mix -e RATE=20 -e DURATION=60s -e WARMUP=0s -e RUN_NAME=c21-node k6 run --quiet /scripts/baseline.js &
node_load=$!
docker compose -f compose.yml -f compose.split.yml run --rm --no-deps -e SCENARIO=emojis_anon -e RATE=200 -e DURATION=60s -e WARMUP=0s -e TARGET=http://rust:3001 -e RUN_NAME=c21-rust k6 run --quiet /scripts/baseline.js &
rust_load=$!
while kill -0 $node_load 2>/dev/null || kill -0 $rust_load 2>/dev/null; do
  count_conns >> c21-during-load.txt
  sleep 2
done
wait $node_load $rust_load                   # k6 の終了コードを受け取る
```

負荷の後の数を数える。Rust 版は 10〜20 分残る（§3.3）ので、直後と 21 分後に数える。

```sh
count_conns                                  # 直後
sleep 1260; count_conns                      # 21 分後
```

数え終わってから片付ける。

```sh
./run.sh down                                # project c21 のコンテナとボリュームを消す
```

`compose.split.yml` の Rust 版のイメージ名（`engawa-backend-split:local`）は project 名で変わらないので、他の検証と同時にビルドするときは上書きファイルでタグを変える。設定（`clusterLimit`・`db.extra.max`）を変えるときは、`results/` などホームの下に設定ファイルを置いてマウントを差し替える（colima は既定で `/tmp` を VM に見せない）。

## 6. 未実行・残っていること

- Node 版の worker のプールが上限（10）まで使う状態（ジョブを大量に積む負荷）: 未実行。式では 10 本。
- `onlyServer`・`onlyQueue`・`disableClustering` の起動、`dbReplications`、`db.disableCache` の実測: 未実行。§2 の値はコードからの計算。
- PostgreSQL の `max_connections` に届いたときの振る舞い（fault-injection #11）: このカードの範囲外。
- 本番の値（§4.3）: 未確認。
