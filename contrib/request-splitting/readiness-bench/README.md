<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# readiness ゲートの費用と切り戻し時間の測定（orch c15）

振り分け経路の readiness ゲート（`auth_request /_engawa_ready_rust` + `engawa_ready` キャッシュ、[ADR-0012](../../../docs/adr/0012-request-splitting.md)）について、

- (a) 要求ごとにどれだけ遅延が増え、処理できる量が減るか
- (b) Rust版が止まって（劣化して）から Node版へ切り替わるまで、復帰してから Rust版へ戻るまでの時間

を、照会キャッシュの設定を変えて比べる。結果と推奨の設定は [docs/rust-migration/request-splitting.md](../../../docs/rust-migration/request-splitting.md) §4.1。

## 構成

`compose.yml`（project 名は `c15-bench`、変えるときは `BENCH_PROJECT`）:

| サービス | 中身 |
| --- | --- |
| `edge` | 公式 nginx。`../demo/` の nginx.conf とテンプレートを使う。`/etc/nginx/engawa` には **本番用の断片（`nginx-server.conf`・`routes.d/` など）の写し**を置く。写しで変えるのは `/_engawa_ready_rust` の設定と、比べるための経路（`zz-bench.conf`）だけ |
| `rustnet` | Rust版のネットワーク名前空間だけを持つ入れ物（下の注） |
| `rust` | `engawa-backend:local`（`packages/backend-rs/Dockerfile` で作ったイメージ。`BENCH_RUST_IMAGE` で変える）。設定は `../demo/rust.yml`。`rustnet` の名前空間で動く |
| `node` | **Node版の代わりの固定応答**（`node-stub.conf`）。戻り先の処理時間を測定から外すため |
| `db` / `redis` | Rust版の `/healthz`（`SELECT 1` + `PING`）のため |
| `k6` | 負荷（`k6-overhead.js`）と切り戻しの記録（`k6-probe.js`）。`load` profile |

ホストへは edge を `127.0.0.1:62580`、Rust版を `127.0.0.1:62501` で出す（`BENCH_EDGE_PORT`・`BENCH_RUST_PORT`）。

- **`rustnet` を挟む理由**: 本番の Rust版は `127.0.0.1:3001` で、プロセスが止まっても宛先は残り、接続はすぐ拒否される。Docker で `rust` を直接ネットワークにつなぐと、止めた時点で IP が消えて接続が timeout（照会は既定60秒）まで待たされ、起動し直すと IP が変わって nginx（起動時に名前を解決する）が追えなくなる。最初の測定でこの差が結果を壊したので、Rust版の宛先が残る形にした。
- **probe をコンテナに置く理由**: ホストからポート転送越しに送ると、多数の接続が待たされたときに Docker Desktop の転送が接続を切り、nginx の動作と区別できなかった。`k6-probe.js` は compose のネットワークの中から送る。事象の時刻はホストの `run.sh` が記録するので、ホストと Docker の VM の時計のずれ（通常は数ミリ秒）が `healthz_flip_s` などに乗る。比べるときは、両方を同じ probe で測る `switch_after_healthz_s` を主に使う。

## 使い方

```sh
cd contrib/request-splitting/readiness-bench
./run.sh all       # 下の6通りで (a)(b) を全部。50分ほど
./run.sh down
```

個別に流すとき:

```sh
./run.sh up 1x            # 照会の設定を 1x にして起動（edge を作り直す）
./run.sh overhead 1x      # (a)。1 のときだけ比較用の経路も測る
./run.sh failover 1x term # (b)。term | kill | redis | pause
```

`<cache>` の書き方（`/_engawa_ready_rust` に入れる設定。2026-12-26 からの `nginx-server.conf` は `1x` と同じ。それより前は `1`）:

| 値 | 設定 |
| --- | --- |
| `0` | `proxy_cache off`（要求ごとに `/healthz` を照会） |
| `N` | `proxy_cache_valid 200 503 Ns`（feb306c151 時点は `1`。`proxy_cache_use_stale error timeout`） |
| `Nu` | `N` に加えて `proxy_cache_use_stale error timeout updating` と `proxy_cache_background_update on` |
| `Nut` | `Nu` に加えて `proxy_connect_timeout 1s`・`proxy_read_timeout 3s`（既定はどちらも60秒） |
| `Nx` | `N` の `proxy_cache_use_stale` を `updating` だけにし（照会が失敗したら古い結果を使わない）、`proxy_connect_timeout 1s`・`proxy_read_timeout 3s` を足す。background_update は使わない |

`prepare` は元のファイルの行を `sed` で書き換え、書き換えられなかったら止まる。`nginx-server.conf` の該当行を変えたら、`run.sh` の `prepare()` も合わせる。

`BENCH_READY_DEBUG=1 ./run.sh up 1u` で、照会を全件 `$upstream_cache_status` つきで edge の `/var/log/nginx/bench-ready.log` に書く（`bench-http.conf`）。

## 測るもの

- **(a) overhead**: `k6-overhead.js` を compose のネットワークから流す。`open`（200要求/秒を一定に送る。遅延の比較）と `closed`（32並列で回し続ける。処理できる量の比較）。比べる経路は
  - `gated`: `/api/ping`（本番と同じ。ゲート + `engawa_split`）
  - `ungated`: `/bench/ungated/api/ping`（ゲートなしで `engawa_split`）
  - `nodestub`: `/bench/node/api/ping`（Node版の代わりへ直接）
  - `direct-rust`: nginx を通さず Rust版へ
  - `healthz_queries` はその間に `/healthz` へ実際に照会した数（`engawa-ready.log` の行数の差）。`Nu`・`Nut` では裏での更新がこのログに残らないので 0 になる（runbook §4.1）。
- **(b) failover**: `k6-probe.js` が 50要求/秒で `POST /api/ping` を送り続け（応答を待たずに次を送る。応答待ちは30秒で打ち切る）、別に Rust版の `/healthz` を 20ms ごとに直接照会する。10秒後に障害を起こし、15秒後に戻し、計65秒記録する。
  - `term`: `docker compose stop rust`（SIGTERM。Rust版は readiness を落として待受を閉じる）
  - `kill`: `docker compose kill rust`（SIGKILL）
  - `redis`: `docker compose stop redis`（Rust版は応答するが `/healthz` が 503。Redis の宛先が消えるので、`/healthz` は依存確認の timeout の2秒待ってから 503 を返す）
  - `pause`: `docker compose pause rust`（プロセスが応答しない。接続はできる）
  - 出力（`results/<名前>/failover-c<cache>-<scenario>.json`）は、`down`（障害を起こしてから）・`up`（戻してから）ごとに: `healthz_flip_s`（直接の `/healthz` が変わるまで）、`first_expected_impl_s`（期待する実装が初めて応答した要求の送信まで）、`switch_after_healthz_s`（直接の `/healthz` が変わってから入口の振り分けが変わるまで）、`last_other_impl_s`（もう一方の実装が最後に応答した要求の送信まで）、`failed`（200 以外・接続エラー）、`latency_ms_*`（その区間に送った要求と、事象をまたいだ要求の遅延）、`cmd_s`（compose のコマンドが戻るまで）。

## 注意

- 手元の Docker Desktop で、ほかの検証と CPU を取り合いながら測ることが多い。絶対値はぶれる。同じ時間帯の中での比較として読む（`results/2026-12-06-overhead-contended/` は混んでいた時間帯の記録で、同じ設定でも `results/2026-12-07-overhead/` の数分の1しか出ていない）。
- Node版は固定応答なので、Node版自身の遅延・停止はここでは測らない（Node版の停止は runbook §5）。
- `results/*/*.jsonl`（要求ごとの生の記録）は大きいので git に入れない（`.gitignore`）。事象の時刻（`*.events.jsonl`）は残す。
