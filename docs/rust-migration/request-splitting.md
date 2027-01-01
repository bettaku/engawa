# 振り分けと切り戻し（フェーズ1）

作成日: 2026-11-29

状態: 初版＋§9.1（2026-12-04、匿名GETのゲート）＋§5 の Node版の停止・再起動の注意（2026-12-05、実測あり）＋§6.1（2027-01-01、実装別のメトリクス）。方式の比較と決定は [ADR-0012](../adr/0012-request-splitting.md)。§7 のローカル検証は 2026-11-29 に実施し、1〜5 がすべて期待どおりだった（結果は §7）。検証で見つかった3点（デモのビルド、照会ログが空、照会ログで応答ヘッダーが変わる）は直してある。

関連: [Rust移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §3.1・§7（フェーズ1）・§9・§12（RUST-07）、[contrib/request-splitting/](../../contrib/request-splitting/)、[packages/backend/test-baseline/compose.split.yml](../../packages/backend/test-baseline/compose.split.yml)

## 1. 目的と範囲

移行計画のフェーズ1が求める「振り分け・切り戻し機構」の運用手順。条件は次の4つ。

- 経路ごとに有効・無効を切り替えられる
- Rust版の readiness が落ちたら Node版に戻る
- 切り戻しが設定の差し替えと再読み込みだけでできる
- 無変更の旧版へ戻せる

この文書が扱うのは **入口（nginx）での経路単位の振り分け** だけ。投稿・削除など書き込みの担当実装の切り替え（内部adapter・outbox）はフェーズ4以降の範囲で、ここでは扱わない。

本番構成は Cloudflare → nginx（Docker）→ Engawa（systemd）。**本番の設定ファイルはリポジトリに無く、この作業では本番を変更しない。** 本番への適用は人が行う（§8）。

## 2. 構成と用語

```text
client --> Cloudflare --> nginx（edge）
                            |-- routes-enabled/ にある経路 --> upstream engawa_split
                            |                                    |-- Rust版(3001)   優先
                            |                                    `-- Node版(3000)   backup
                            `-- その他全部 -------------------> upstream engawa_node --> Node版(3000)
```

- `engawa_node`: 既定の転送先。Node版と同じ動作。
- `engawa_split`: Rust版を優先し、接続エラー・タイムアウトで `backup` の Node版へ自動で戻る upstream。
- `/_engawa_ready_rust`: 内部専用の readiness 照会先（Rust版の `/healthz` を中継）。`@engawa_node`: readiness 不通時の戻り先。どちらも `nginx-server.conf` にある共用 location で、経路側から `auth_request` / `error_page` で参照する（§4）。
- `routes.d/`: 経路ごとの `location` 定義（「使える経路」の一覧）。
- `routes-enabled/`: 有効な経路。ここにある `*.conf` だけが読み込まれる。**空にすれば全経路が Node版に戻り、導入前と同じ状態になる。**

設定ファイルの一覧と置き場所は [contrib/request-splitting/README.md](../../contrib/request-splitting/README.md)。

## 3. 経路ごとの有効・無効

有効・無効は `routes-enabled/` の中身の差し替えと reload で行う。**アプリ側の変更・再起動は要らない。**

```sh
# 有効化（例: /api/ping）
printf 'include /etc/nginx/engawa/routes.d/api-ping.conf;\n' \
  > /etc/nginx/engawa/routes-enabled/api-ping.conf
nginx -t && nginx -s reload

# 無効化
rm /etc/nginx/engawa/routes-enabled/api-ping.conf
nginx -t && nginx -s reload
```

確認（`X-Engawa-Impl` が `rust` なら Rust版、`node` なら Node版）:

```sh
curl -si -X POST https://<host>/api/ping -H 'Content-Type: application/json' -d '{}' | grep -i x-engawa-impl
```

注意点:

- 同じ経路を2つのファイルで定義すると `nginx -t` が location 重複で失敗する。経路定義は `routes.d/` に1つだけ置く。
- reload は新しい接続から有効になる。処理中の要求は既存の upstream で終わる。
- `routes-enabled/` の中身を git 等で管理する場合、**最後に有効だった集合**を記録しておく（切り戻しの目標状態）。

## 4. readiness 低下時の自動切り戻し

2段の仕組みで readiness 低下を検出して Node版へ戻す。

1. **readiness ゲート（能動的）**: 振り分け経路は `auth_request /_engawa_ready_rust;` で、転送の前に Rust版の `/healthz` を照会する。200 以外ならその要求を `@engawa_node` へ回す。照会は `engawa_ready` キャッシュで200と503の両方を1秒キャッシュする。期限が切れたときは1件だけが照会し直し、その間のほかの要求は前の結果を使う（`proxy_cache_use_stale updating`）。Rust版が応答しない（プロセス停止・接続拒否・3秒の timeout）ときは古い結果を使わず、照会エラー→同じく `@engawa_node`。
2. **upstream backup（受動的）**: `engawa_split` は `max_fails=1 fail_timeout=10s`。照会を通った後の転送で接続エラー・タイムアウトが起きた場合、backup の Node版へ回り、`fail_timeout` の間 Rust版を切り離す。

| 事象 | 検出経路 | 動作 |
| --- | --- | --- |
| Rust版のプロセス停止・クラッシュ | 照会エラー（→`@engawa_node`）+ upstream `error`（→backup） | どちらでも Node版へ戻る |
| `/healthz` が503（DB/Redis停止・drain中など readiness 低下） | 照会（→`@engawa_node`） | Rust版が応答を返していても Node版へ戻る。復旧は最大1秒で検出 |
| 照会後の転送で接続・応答タイムアウト | upstream `timeout` | 冪等な要求（GET等）は backup へ回る |
| 送信済みの要求（POST等の非冪等） | — | 計画 §9 のとおり再送しない。`non_idempotent` は付けない（照会は送信前なので、ゲートでの Node版行きはこの制約に反しない） |
| アプリケーション由来の5xx（Rust版が応答したエラー） | — | backup へ回さずクライアントへ返す（入口で隠さない） |

`fail_timeout` が過ぎると次の1要求で Rust版を再試行し、成功すれば通常運転に戻る。readiness ゲート側も最大1秒で復旧を検出するので、**Rust版が復旧すれば自動で振り分けも戻る**（`slow_start` は nginx Plus 限定のため、受動側では復帰直後に1要求が試行される）。

### 4.1 readiness ゲートの費用と切り替わりの時間（実測、orch c15）

照会キャッシュの設定を変えて、(a) 要求ごとの上乗せと (b) 切り替わりの時間を測った。測定の一式は [contrib/request-splitting/readiness-bench/](../../contrib/request-splitting/readiness-bench/)、記録は同じディレクトリの `results/`。

**環境**: macOS（Apple M2）の Docker Desktop 29.5.2（VM は 4 CPU・8GB）、nginx 1.29.8（公式 alpine イメージ、edge は `cpus: 1`）、Rust版は `engawa-backend:local`（2026-12-04 にビルド、`sha256:04bba3df…`、`cpus: 1`）、PostgreSQL 15・Redis 7。**Node版は nginx の固定応答で代用**した（戻り先の処理時間を外すため）。経路は `POST /api/ping`。ほかのセッションの検証コンテナも同時に動いていたので、絶対値はぶれる。同じ時間帯の中での比較として読む。設定の名前は下の表のとおりで、基準は feb306c151 時点の `nginx-server.conf`。**表と本文の「現行」は測定した時点の設定（`1`）を指す。2026-12-26 からは `1x` を使っている。**

| 名前 | `/_engawa_ready_rust` の設定 |
| --- | --- |
| `0` | キャッシュなし（要求ごとに `/healthz`） |
| `1`（**現行**） | `proxy_cache_valid 200 503 1s` + `proxy_cache_use_stale error timeout` + `proxy_cache_lock on`。timeout は既定（connect・read とも60秒） |
| `5` | `1` の秒数を5秒に |
| `1u` | `1` + `use_stale ... updating` + `proxy_cache_background_update on` |
| `1ut` | `1u` + `proxy_connect_timeout 1s`・`proxy_read_timeout 3s` |
| `1x` | `1` の `proxy_cache_use_stale` を `updating` だけにする（照会が失敗したら古い結果を使わない）+ `proxy_connect_timeout 1s`・`proxy_read_timeout 3s`。background_update なし |

#### (a) 要求ごとの上乗せ（2026-12-07、`results/2026-12-07-overhead/`）

k6 を compose のネットワークから流した。`closed` は32並列で20秒回し続けた処理量、`open` は 200要求/秒を20秒送ったときの遅延。`/healthz` の照会数は `engawa-ready.log` の行数（20秒あたり）。

| 経路・設定 | closed 要求/秒 | closed p50 / p99 (ms) | open p50 / p99 (ms) | `/healthz` 照会（closed / open） |
| --- | --- | --- | --- | --- |
| Rust版へ直接（nginx なし） | 47,535 | 0.47 / 3.6 | 0.46 / 2.3 | — |
| ゲートなし（`engawa_split` だけ） | 31,804 | 0.65 / 5.3 | 0.63 / 3.1 | — |
| ゲート `0` | 12,740 | 2.05 / 8.7 | 1.38 / 7.0 | 254,839 / 4,001（要求と同数） |
| ゲート `1`（現行） | 23,374 | 0.80 / 15.4 | 0.68 / 3.5 | 293 / 12 |
| ゲート `5` | 22,818 | 0.83 / 13.8 | 0.56 / 3.8 | 96 / 3 |
| ゲート `1u` | 24,070 | 0.80 / 13.4 | 0.52 / 2.9 | ログに残らない（下の注） |
| ゲート `1ut` | 18,261 | 1.00 / 14.2 | 0.52 / 3.7 | ログに残らない |
| ゲート `1x` | 23,454 | 0.80 / 14.2 | 0.55 / 3.8 | 10 / 10 |

- キャッシュがあれば、上乗せは p50 で 0.1〜0.2ms 程度、処理量はゲートなしの約3/4（`1ut` の 18,261 は同じ回の中でも外れていて、max が 283ms と大きい。ぶれと見ている）。`0` は要求ごとに `SELECT 1` + `PING` を走らせ、処理量が約4割に落ちる。
- **現行（`1`）は「照会は最大1秒に1回」になっていない**。期限切れの照会（`EXPIRED`）には `proxy_cache_lock` が効かず、期限が切れた瞬間に来ていた要求がそれぞれ `/healthz` へ照会する（closed で20秒に293回、1秒あたり約15回）。`BENCH_READY_DEBUG=1` の記録（2026-12-06、open 200要求/秒の10秒）で、`cache=EXPIRED` の照会が95件あり、期限切れの直後の数百ミリ秒に数十件がまとまっていた。混んでいた時間帯（2026-12-06、`results/2026-12-06-overhead-contended/`）には、この一斉の照会が遅い `/healthz` を待ち、open の p99 が 499ms になった（同じ時間帯のゲートなしは 13ms、`1u` は 9ms）。`updating` を足した設定（`1u`・`1ut`・`1x`）では、更新中のほかの要求は前の結果を使うので一斉の照会は起きない。`5` も期限が切れるたびに同じことが起きる（20秒に96回）。
- **`proxy_cache_background_update on` では `engawa-ready.log` に照会が残らない**。裏の更新は照会の subrequest のさらに subrequest で、変数を親と共有する。`$engawa_ready_log`（`$upstream_cache_status` の map）が親の `STALE` で評価済みになり、裏の更新の行が書かれない（`BENCH_READY_DEBUG=1` で、裏の更新の `EXPIRED` 2件に対し `engawa-ready.log` は最初の `MISS` の1行だけだった）。readiness の切り替わりをこのログで追う運用（§6）と両立しない。

#### (b) 切り替わりの時間（2026-12-06〜07、`results/2026-12-06-failover/`）

k6 が compose のネットワークの中から 50要求/秒で `POST /api/ping` を送り続け、別に Rust版の `/healthz` を 20ms ごとに直接照会した。障害を起こして15秒後に戻した。表の値は「直接の `/healthz` が変わってから、入口の振り分けが変わるまで」（秒、`switch_after_healthz_s`）で、障害側 / 復帰側の順。失敗は 200 以外の応答（probe の打ち切りは30秒）。

| 事象 | `0` | `1`（現行） | `5` | `1u` | `1ut` | `1x` |
| --- | --- | --- | --- | --- | --- | --- |
| SIGTERM（`stop`） | 0.01 / 0.00 | 0.00 / **6.50** | 0.00 / **6.40** | 0.00 / **6.50** | 0.02 / **6.02**、502 1件 | −0.01 / 0.02 |
| SIGKILL（`kill`） | 0.00 / 0.00 | 0.02 / **6.44**、502 1件 | 0.01 / **6.38** | 0.02 / **6.60**、502 1件 | 0.00 / **6.26** | 0.00 / 0.00 |
| Redis 停止（`/healthz` が 2秒待って 503） | 0.00 / 0.02、**障害中は全要求が約2秒**（p50 2,003ms） | 0.94 / 0.02、p99 2,015ms | 2.81 / 4.83、p99 2,010ms | 3.66 / 2.00、p99 14ms | 2.10 / 2.16、p99 10ms | 1.26 / 2.30、p99 12ms（max 2,009ms） |
| プロセスが応答しない（`pause`） | **切り替わらない**。全要求が再開まで待つ（max 19.7秒） | **切り替わらない**（max 19.8秒） | 1.96 / 2.34、p50 9.8秒 | 2.06 / 5.76、p99 15.1秒 | 1.90 / 5.86、p99 15.1秒 | 1.28 / 6.18、p99 15.1秒 |

- **停止・強制終了**: 障害側はどの設定でも数十ミリ秒以内に Node版へ移る。接続が拒否されるので、照会より先に upstream の backup が効くため。SIGKILL・SIGTERM の瞬間に Rust版へ送っていた要求が 502 になることがある（0〜1件。POST は再送しない設計、§4 の表）。
- **復帰が約6秒遅れる（`1`・`5`・`1u`・`1ut`）**: 古い結果を使う設定（`use_stale error`、background_update）では、Rust版が止まっている間も要求が `engawa_split` の Rust版へ送られ続け、そのたびに失敗として数えられる。`max_fails=1 fail_timeout=10s` なので、最後の失敗から10秒は Rust版へ戻らない（**推定**。記録の時刻と `fail_timeout` が合うことからの推定で、nginx の内部の状態は見ていない）。`0`・`1x` は照会が失敗した時点で要求を `@engawa_node` へ回し、`engawa_split` の Rust版を試さないので、復帰はすぐ。
- **Redis の劣化**: この測定では Redis のコンテナを止めたので宛先が消え、Rust版の `/healthz` は依存確認の timeout（2秒）を待ってから 503 を返した（同じホストで Redis のプロセスだけが落ちたなら、接続はすぐ拒否されて待ちは短いはず。**未測定**）。`0` は全要求がこの2秒を待つ。`1`・`5` も期限が切れるたびに一斉の照会が2秒待つ（p99 約2秒）。`updating` を足すと待つのは更新する1件だけ（`1x`）か、誰も待たない（`1u`・`1ut`）。その代わり、切り替わりが「キャッシュの秒数 + 2秒」ほど遅れ、その間は Rust版へ送る（`/api/ping` は Redis を使わないので成功した）。
- **プロセスが応答しない**: `0`・`1` は照会が既定の60秒の timeout を待ち、その間の要求はすべて止まった（Rust版の再開で一斉に応答）。照会の timeout を短くするか、`updating` で古い結果を使うと、1〜2秒で Node版へ移る。ただし、**移る前に Rust版へ送った要求（約1〜2秒分）は、Rust版が再開するか `proxy_read_timeout`（30秒）まで待つ**。ここは照会の設定では防げない（POST は 504 になる。§4 の表）。復帰側の約6秒は、照会先の upstream `engawa_rust` の既定の `max_fails=1 fail_timeout=10s` によるものと**推定**している（未検証）。

#### 採用した設定

`1x` を採用した（2026-12-26、ADR-0012 要判断#6）。`/_engawa_ready_rust` の該当行は次のとおり:

```nginx
	proxy_connect_timeout 1s;
	proxy_read_timeout 3s;
	proxy_cache_valid 200 503 1s;
	proxy_cache_use_stale updating;
	proxy_cache_lock on;
```

- 秒数は **1秒のまま**。5秒にしても処理量はほぼ変わらず（上の表で 22,818 対 23,454）、劣化の検出が数秒遅れる。0秒は処理量が約4割に落ち、依存の劣化で全要求が待つ。
- `updating` で期限切れの一斉照会をなくす。`error`・`timeout` は外し、照会が失敗したら古い結果を使わずに Node版へ回す（停止・強制終了からの復帰が約6.5秒 → 0.0秒）。
- 照会の timeout を短くする。`/healthz` は依存確認を2秒で打ち切るので、read は3秒で足りる。connect はループバックなので1秒で足りる。
- `proxy_cache_background_update` は使わない（`engawa-ready.log` に照会が残らなくなる。上の注）。
- `nginx-server.conf` に入れた後、同じ測定の一式で切り替わりを確かめ直した（2026-12-26、各1回、Docker 29.5.2、`results/2026-12-26-failover-1x/`）。4つとも Node版へ移り、Rust版へ戻った。障害側 / 復帰側は、SIGTERM 0.00 / 0.22 秒（502 が1件）、SIGKILL −0.01 / 0.02 秒、Redis 停止 0.23 / 2.28 秒、応答なし 0.64 / 6.61 秒。
  - SIGTERM の復帰では、最初の要求は0.8秒で Rust版へ戻ったが、その後の約10秒は約3割の要求が Node版で処理された（どれも 200）。nginx の「切り離し中」の状態は、`zone` のない upstream では worker ごとに持つので、1つの worker だけが起動途中の接続の失敗を数え、`fail_timeout=10s` の間 Rust版を試さなかったと**推定**している（未検証）。
- 残る課題: 応答しないプロセスへ移る前に送った要求の待ち（`engawa_split` の `proxy_read_timeout` 30秒）と、照会先 `engawa_rust` の `max_fails`（`max_fails=0` で復帰が早まるかは**未測定**）。
- **未実行**: 本番の nginx・本物の Node版での測定、Rust版の `/healthz` が遅い（数百ms〜秒）が timeout しない状態、多数の経路を振り分けたときの照会の重なり（照会のキャッシュキーは `$uri` で全経路共通なので、経路数では増えない想定）。

## 5. 手動切り戻しの手順

### 経路1つだけ戻す

1. 対象のファイルを `routes-enabled/` から外す（`rm` または退避ディレクトリへ `mv`）。
2. `nginx -t` → `nginx -s reload`。
3. `curl -si` で `X-Engawa-Impl: node` を確認。

### 全部戻す（無変更の旧版と同じ状態）

1. `routes-enabled/` の `*.conf` をすべて外す（空にする）。
2. `nginx -t` → `nginx -s reload`。
3. 全経路で `X-Engawa-Impl: node` を確認。

この状態では `nginx-http.conf`・`nginx-server.conf` の include を残したままでも動作は導入前と同じ（includeは残してよい）。Rust版プロセスは止めてもよいが、再振り分け予定があるなら止めなくてよい。

### 切り戻し後の確認

- `X-Engawa-Impl` が全経路 `node` であること
- `engawa-split` のアクセスログで `impl=node` になったこと、以後の記録が無いこと
- Rust版を停止した場合は `/healthz` への監視アラートも止める・確認対象から外す

### Node版の停止・再起動を伴うときの注意

切り戻しの戻り先は Node版なので、**切り戻しの間は Node版を止めない・再起動しない**。Node版は Rust版と違い、SIGTERM を受けても readiness を先に落とさず、すぐに受付をやめる。drain の期限もない（2026-12-05 に実測。下の表）。そのため Node版の停止・再起動は、振り分けの有無に関係なく、**全経路が止まる保守作業**として扱う。

- **順番**: Node版の再起動（版の切り戻しなど）も要るときは、先に `routes-enabled/` を空にして reload し、全経路の `X-Engawa-Impl: node` を確かめる。その後で Node版を再起動する。両方を同時に変えない。
- **再起動の前に**: Node版の `/healthz` が 200 であることを確かめる。振り分け中の経路では、Node版は backup と `@engawa_node` の戻り先なので、Node版が止まっている間は Rust版の readiness が落ちても戻り先がない。
- **止まっている間の応答**: SIGTERM の直後から新しい接続は拒否される（nginx では 502）。nginx が upstream の keepalive で持っている接続のうち、SIGTERM の時点で処理中だったものには 503 が1回返ってから閉じられる。`/healthz` も応答しなくなるので、監視は停止中のアラートを想定しておく。
- **終了までの時間**: 処理中の要求が終わるまで待ち、期限はない。処理中だった接続は、応答した後も keep-alive（`Keep-Alive: timeout=72`）のまま残る。その接続をクライアント（nginx）が閉じるか、503 を返すまで、プロセスは終了しない。nginx の upstream の keepalive の既定（`keepalive_timeout 60s`）では、要求がなければ最大で約60秒、終了が遅れうる。
- **強制終了**: systemd の既定の `TimeoutStopSec`（90秒）や `docker stop` の既定（10秒）を過ぎると SIGKILL で止まる。強制終了すると、終了時のチャートの保存（`ChartManagementService`）が行われない。本番の unit の `TimeoutStopSec`・`KillMode` はリポジトリにないので、適用時に確かめる。
- **クラスタ構成**: 既定（`CP_DISABLE_CLUSTERING` なし）では、primary が HTTP を受け、worker はキューだけを処理する（[master.ts](../../packages/backend/src/boot/master.ts)、[worker.ts](../../packages/backend/src/boot/worker.ts)）。primary は自分の終了処理を終えると worker に SIGTERM を送り、worker の終了を待たずに exit する（[entry.ts](../../packages/backend/src/boot/entry.ts)）。Docker（tini）では primary だけがシグナルを受ける。systemd の既定（`KillMode=control-group`）では worker も直接 SIGTERM を受ける。
- **Docker での worker の停止**: 期限切れの SIGKILL とは別に、Docker では primary の exit で worker が止まる。primary が exit すると tini も終了し、コンテナに残った worker は SIGKILL で止まる。worker が終了処理（チャートの保存）を終える前に止まりうる。失われうるのは、worker のメモリに溜まったチャートの差分で、前回の定期保存（20分ごと）より後の分。worker はキューの処理（連合の配送・受信など）で更新するチャートを持つ。Docker では worker の終了時の保存には頼らない。2026-12-05 の実測では、worker の `Write skipped`（保存するものなし）のログは出ていたが、保存するデータがある状態では確かめていない。
- **`CP_ONLY_SERVER` のとき**: 上の「primary が HTTP を受ける」は既定の場合だけ。クラスタが有効で `CP_ONLY_SERVER` を指定すると、primary は fork だけをして listen せず、worker が HTTP を受ける（[master.ts](../../packages/backend/src/boot/master.ts)、[worker.ts](../../packages/backend/src/boot/worker.ts)）。このとき primary には Nest のアプリがない。そのため SIGTERM を受けても、worker の再起動を止めるだけで終了処理は動かない（[entry.ts](../../packages/backend/src/boot/entry.ts)）。worker に SIGTERM が届かない Docker（tini）では、期限切れの SIGKILL まで止まらないと読める。systemd の `KillMode=control-group` では worker が直接 SIGTERM を受けて終了する。この構成はコードを読んだだけで、実測していない。
- **`pidFile`**: 終了時に消えない（[fault-injection.md](fault-injection.md) §5）。`pidFile` で生死を判定する監視・スクリプトは、古いファイルを生存と誤認しうる。

#### 実測（2026-12-05）

環境: macOS（Docker Desktop）、`packages/backend/test-baseline` の web（`engawa-baseline:local`、`9695934b3e`、`compose.prof.yml`・`compose.eld.yml` 込み。`--inspect` と ELD の記録あり）、`NODE_ENV=production`、クラスタは既定（primary + worker 1）。`docker kill -s TERM` で tini 経由で primary に送った。処理中の要求は、`POST /api/ping` の本文（2バイト）を1バイトだけ送って作った。Fastify 5.12.7 の既定（`forceCloseConnections: 'idle'`、`return503OnClosing: true`）のまま。

| 条件 | 結果 |
| --- | --- |
| 約12時間動いた後、アイドル | SIGTERM から約2秒で exit 0。チャートは全部 `Write skipped`（保存するものがなかった） |
| SIGTERM 時に空いていた keep-alive 接続 | SIGTERM 直後に閉じられ、次の要求は応答なし |
| SIGTERM 後の新しい接続（`/healthz`・`/api/ping`） | すべて拒否（Docker のポート転送越しなので「応答なしで切断」に見える） |
| 処理中の要求、8秒後に本文を完成 | 200 `Connection: keep-alive, Keep-Alive: timeout=72`。その接続をクライアントが開いたままにすると、SIGTERM から69秒後（クライアントが閉じた時点）まで終了しなかった |
| 同上、3秒後に本文を完成して直ちに閉じる | 閉じてから約0.5秒で exit |
| 同上、応答後の接続で次の要求を送る | 1回目は 503、その後は応答なしで切断。その後すぐ exit |
| 処理中の要求、100秒後に本文を完成 | 100秒間プロセスが残り、200 を返して1秒後に exit。内部の期限はなかった |

[baseline/README.md](baseline/README.md) の「10分の負荷の後、SIGTERM から60秒以内に終わらなかった」件が、この keep-alive の待ちと同じ理由かは確かめていない。

## 6. 応答した実装の確認（ログ・メトリクス）

| 手段 | 場所 | 見る項目 |
| --- | --- | --- |
| 応答ヘッダー | クライアントから見える | `X-Engawa-Impl: node|rust|-`（`-` は upstream が応答しなかった場合） |
| 振り分けアクセスログ | `/var/log/nginx/engawa-split.log` | `impl=`（応答実装）、`via=`（通った道）、`anon=`（匿名GETか）、`upstream=`（試行した upstream）、`us=`（upstreamの応答コード）、`urt=`（upstream応答時間）、`rid=`（request id） |
| readiness 照会ログ | `/var/log/nginx/engawa-ready.log` | `/healthz` への照会結果（`us=` が200か503か）。キャッシュに当たった照会は書かないので、多くても1秒に1行。書式は `engawa_ready`（`impl=` を持たない。§7 の注を参照） |
| バックアップへの切替 | 同上 | ゲート経由の切替は `impl=node` で見える。`upstream=` に2件（`rust:3001, node:3000` 相当）並ぶのは upstream backup 経由の切替 |
| Rust版のログ | engawa-backend の構造化ログ | `trace_id`（nginxの `rid=` と同じ `X-Request-Id`）で対応づけできる。`/healthz` が503の間は Rust側にもwarnが出る |
| readiness | `http://127.0.0.1:3001/healthz`（Rust版）| 監視対象。503が続くなら振り分けを無効化する判断材料 |

### 6.1 実装別のメトリクス（切り替え前後の比較）

振り分けログ（`engawa-split.log`）を集計する（ADR-0012 要判断#4 の決定）。経路・実装・通った道ごとの件数、エラー率、応答時間が出る。

```sh
node scripts/rust-baseline/analyze-access-log.mjs --format engawa_split --out /tmp/split engawa-split.log
```

`.gz` と複数のファイルも渡せる。画面に比較の要約が出て、`split.csv`（通った道ごとの行）と `split.json`（比較）ができる。

#### ログの項目

| 項目 | 内容 |
| --- | --- |
| 先頭の `-` | IPアドレスは記録しない |
| `impl=` | 応答した実装（`rust`・`node`・`-`） |
| `via=` | 転送の道。`split`（`engawa_split` へ転送）、`ready`（readiness が落ちていて Node版へ）、`gate`（匿名GETでないので Node版へ）、`baseline`（切り替え前の基準の経路） |
| `anon=` | 匿名GETなら 1（`$engawa_anon_get`）。認証情報そのものは記録しない |
| `us=`・`urt=`・`rt=` | upstream の応答コード・応答時間と、要求全体の時間（`$request_time`） |

集計は `via=`・`impl=`・`upstream=` から、要求が通った道（`split.csv` の `path`）を次のように分ける。

| `path` | 意味 | ログでの見え方 |
| --- | --- | --- |
| `rust` | Rust版が応答した。Rust版だけを試して失敗したもの（502・504）も含む | `via=split impl=rust` |
| `backup` | Rust版を試して失敗し、Node版が応答した | `via=split impl=node`、`upstream=` が2件 |
| `ejected` | 直前の失敗から `fail_timeout`（10秒）の間で、Rust版を試さなかった | `via=split impl=node`、`upstream=` が1件 |
| `not-ready` | readiness の照会が 200 以外で、Node版へ回した | `via=ready` |
| `gate` | 認証情報があるか GET 以外で、最初から Node版へ送った | `via=gate` |
| `baseline` | 切り替え前の基準の経路 | `via=baseline` |
| `none` | どの upstream にも送らなかった（転送の前にクライアントが切ったなど） | `via=split impl=-` |
| `rejected` | nginx が本文の大きさの上限で断った。`via=` を決める前に終わるので、基準の経路でも `via=split` になる。前後の比較には入れない | `413`、`via=split impl=-` |

#### 手順

1. **切り替えの前に基準を取る。** `routes-enabled/` に `routes.d/api-emojis.baseline.conf` を include するファイルを置いて reload する。全要求を Node版が処理し（Rust版は要らない）、`anon=` と応答時間が残る。本番の通常のログ（`engawa_metrics`）には匿名かどうかが残らないので、基準はこの方法でしか取れない。
2. **切り替える。** 同じファイルの include を `routes.d/api-emojis.conf` に差し替えて reload する。2つは同じ location なので、両方は置けない（`nginx -t` が重複で失敗する）。
3. **集計する。** 前後のログを一緒に渡すと、経路・メソッド・`anon=` が同じもの同士で `baseline` と並べる。

#### 読み方

- `switched` は切り替え後に Rust版へ送る対象だった要求の全体で、Node版へ戻った分も含む。**利用者から見た結果**なので、エラー率の判定はこれを `baseline` と比べる。
- `rust` はそのうち Rust版が応答した分。応答時間の比較に使う。`rust` だけを見ると、失敗して `backup` へ移った要求が抜ける。
- `fallback to node` は `switched` のうち Node版へ送った割合（`backup`・`ejected`・`not-ready`）。上がったら `split.csv` の `path` で理由を見る。
- `rate_499`（応答の前にクライアントが切った）は 4xx と分けてある。応答が止まったときは 5xx より先にこちらが増えうる。
- 件数が少ないと、上位の分位点は数件で決まる（画面に注意が出る）。`/api/emojis` は6.5日で143件（[baseline §4.7](baseline/README.md)）で、Cloudflare のキャッシュに当たった分は nginx に届かない。**短い期間で p99 は比べられない。**
- 基準と切り替え後は別の期間になる。負荷や時間帯が違えば、差は実装の違いだけではない。

#### 本番で継続して取るとき

- 振り分けた経路の要求は `engawa_metrics` のログには出なくなる（location の `access_log` が上の階層の設定を置き換える）。全体の件数は両方を足す。
- Docker の公式イメージが標準出力につないでいるのは `access.log` と `error.log` だけで、`engawa-split.log` はコンテナの中のファイルになる。**コンテナを作り直すと消え、`docker logs` にも出ない。** `/var/log/nginx` をホストに出してローテーションするか、経路ファイルと `nginx-server.conf` の `access_log` を `/dev/stdout` に変える。標準出力に混ぜた場合、集計はほかの書式の行を `unparsed` として読み飛ばす。
- nginx OSS単体には実装別のメトリクス出力はない（`stub_status` は全体の数だけ）。リアルタイムの監視やアラートが要る段階で、方法を見直す（ADR-0012）。

#### 検証（2027-01-01）

`nginx:1.29-alpine`（1.29.8）、macOS の Docker Desktop。§9.1 と同じく、本番用の `nginx-http.conf`・`nginx-server.conf`・`anon-gate.conf`・`routes.d/` をそのまま読み込み、Node版（3000）と Rust版（3001）の代わりに固定応答の server を同じ nginx に立てた。

| 操作 | ログ | `path` |
| --- | --- | --- |
| 基準の経路で、匿名 / `?i=` つき | `impl=node via=baseline`、`anon=1` / `anon=0` | `baseline` |
| 匿名GET | `impl=rust via=split anon=1` | `rust` |
| `?i=` つき / `Authorization` つき / POST | `impl=node via=gate anon=0` | `gate` |
| 匿名GET、Rust版が 500 を返す | `500 impl=rust via=split` | `rust` |
| 匿名GET、`/healthz` が 503 | `impl=node via=ready anon=1` | `not-ready` |
| `?i=` つき、`/healthz` が 503 | `impl=node via=gate anon=0` | `gate` |
| 匿名GET、Rust版が応答せずに接続を閉じる（1件目 / 2件目以降） | `via=split impl=node`、`upstream=` が2件 / 1件 | `backup` / `ejected` |
| `POST /api/ping` | `impl=rust via=split anon=0` | `rust` |

- ログにクエリの値（トークンの代わりの文字列）が出ないことも確かめた。
- `nginx-server.conf` の include を外しても、`nginx-http.conf` だけで `nginx -t` が通る。検証環境のテンプレート（`demo/`）も `nginx -t` が通る。

**本物の Node版・Rust版での確認（2027-01-01、`compose.split.yml`）**: macOS の Docker Desktop 29.5.2、nginx 1.29.8、PostgreSQL 15・Redis 7、データは `small` のスナップショット。Rust版は `3f979ae8fc` の `packages/backend-rs` をビルドしたもの、Node版は 2026-12-04 のイメージ（`9695934b3e`。`/healthz` の2秒打ち切り（#434）より前）。

| 操作 | 結果（応答はすべて 200） | `path` |
| --- | --- | --- |
| 基準の経路で、匿名GET 300件 / 本物のトークンつき 20件 | 全部 node | `baseline`（`anon=1` / `anon=0`） |
| 切り替え後の匿名GET 300件 | 全部 rust | `rust` |
| `?i=` つき・`Authorization` つき・POST、各20件 | 全部 node | `gate` |
| Redis を止める（Rust版の `/healthz` が 503） | 匿名GET・`/api/ping` とも node。Redis を戻すと rust | `not-ready` |
| Rust版を強制終了し、照会のキャッシュが残る1秒以内に12件を並列に送る | 全部 node。1件あたり約5.0秒かかった | `backup` |
| その後 Rust版を戻し、`/healthz` が 200 になってすぐ24件 / 11秒後に24件 | 全部 node / 全部 rust | `ejected` / `rust` |

- 途中の743件で、ログの行数・`impl=` の件数が、クライアントが受け取った `X-Engawa-Impl` の件数と一致した（node 399・rust 344）。`unparsed` は 0。トークンはログに出ていない。
- `backup` の約5秒は `proxy_connect_timeout`（5秒）、強制終了の間の `not-ready` の約1秒は照会の `proxy_connect_timeout`（1秒）を待った時間。Docker ではコンテナを止めると宛先の IP が消えるため。本番の `127.0.0.1` では接続がすぐ拒否されるので、この待ちは起きない見込み（§4.1 の測定の構成を参照）。
- 件数が少なく負荷もかけていないので、応答時間の数値は実装の比較には使わない。
- **未実行**: 本番の nginx での確認。

## 7. ローカルでの検証

`packages/backend/test-baseline` に `compose.split.yml` を追加し、baseline の `web`（Node版）・`db`・`redis` に `rust`（engawa-backend）と `edge`（前段nginx）を足した。前提: Docker Compose v2.17以降（`dockerfile_inline` を使う）。

```sh
cd packages/backend/test-baseline
./run.sh build    # Node版イメージ（初回のみ。既に engawa-baseline:local があれば不要）
docker compose -f compose.yml -f compose.split.yml up -d --build
# rust の初回ビルドは cargo の依存取得・コンパイルで数分かかる
```

以後の手順で使う定義:

```sh
SPLIT='docker compose -f compose.yml -f compose.split.yml'
PING='curl -si -X POST http://127.0.0.1:61980/api/ping -H Content-Type:\ application/json -d {}'
```

### 確認すること

下記は確認と期待結果。結果は次の「検証の結果」にある。

1. **振り分け**: `$PING` が `200 {"pong": ...}` と `X-Engawa-Impl: rust` を返す。Rust版の `/healthz`（`curl -si http://127.0.0.1:61901/healthz`）が `200`。
2. **readiness 低下（応答はする）での自動切り戻し**: `$SPLIT stop redis` で Rust版の `/healthz` が `503` になることを `curl -si http://127.0.0.1:61901/healthz` で確認し、キャッシュ粒度（最大1秒）の後に `$PING` が `X-Engawa-Impl: node` で成功し続ける。`/api/ping` は Redis を使わないので Node版は応答できる。`$SPLIT start redis` で最大1秒後に `rust` へ戻る。照会の切替は `engawa-ready.log` の `us=` で見える。
3. **Rust版の停止での自動切り戻し**: `$SPLIT stop rust` で `$PING` が `X-Engawa-Impl: node` で成功し続ける（照会エラー→`@engawa_node`、または upstream backup）。`$SPLIT start rust` で `fail_timeout`（10秒）以内に `rust` へ戻る（照会の復旧は最大1秒、upstream 側は fail_timeout 明けの1要求で再試行）。
4. **手動切り戻し**: `contrib/request-splitting/routes-enabled/api-ping.conf` を退避し、`$SPLIT exec edge nginx -t` → `$SPLIT exec edge nginx -s reload`。`$PING` が `X-Engawa-Impl: node`。戻すときはファイルを戻して reload → `rust`。
5. **全切り戻し**: `routes-enabled/` を空にして reload すると、全経路で `X-Engawa-Impl: node`（`/api/ping` のGET → 405 も含めて Node版と同じ応答）。
6. **匿名GETのゲート**（Rust版に `/api/emojis` が入った後。RUST-06）: `routes-enabled/` に `api-emojis.conf` を置いて reload する。`curl -si http://127.0.0.1:61980/api/emojis` が `rust`、`-H 'Authorization: Bearer <token>'` 付き・`?i=<token>` 付き・`POST` が `node`。ゲートの判定だけは §9.1 で先に確かめてある。

### 検証の結果（2026-11-29）

環境: macOS（Docker Desktop）、`engawa-baseline:local`（Node版、`99f5a0cf4e`）、Rust版はこのブランチの `packages/backend-rs` を `rust:1-bookworm` でビルド、`nginx:1.29-alpine`。DBは空（スナップショットを戻していない。`/api/ping` は DB を使わない）。

| # | 操作 | 結果 |
| --- | --- | --- |
| 1 | そのまま | `POST /api/ping` 200 `X-Engawa-Impl: rust`。`GET /api/ping` 405 `rust`。振り分け対象でない `POST /api/meta` 200 `node`。Rust版の `/healthz` 200 |
| 2 | `stop redis` | Rust版の `/healthz` 503。`POST /api/ping` は 200 `node` が続いた。`start redis` の後、`/healthz` 200 と `rust` に戻った。`engawa-ready.log` に `us="503"` から `us="200"` への切り替わりが出た |
| 3 | `stop rust` | `POST /api/ping` は 200 `node` が続いた。`start rust` の3秒後の3回はまだ `node`、約14秒後には `rust`（`fail_timeout` 10秒の後に戻る） |
| 4 | `routes-enabled/api-ping.conf` を退避して `nginx -t` と reload | `POST /api/ping` 200 `node`、`GET /api/ping` 405 `node`。ファイルを戻して reload すると `rust` |
| 5 | `routes-enabled/` が空 | 振り分けは `/api/ping` の1経路だけなので、4と同じ状態。全経路が `node` |

検証で見つけて直したこと:

- **デモのビルドが通らなかった**: compose は `dockerfile_inline` の `${RUST_IMAGE}` も展開するため、`FROM` が空になっていた。`$${RUST_IMAGE}` に直した。
- **`engawa-ready.log` が空だった**: `auth_request` の照会はサブリクエストで、nginx は `log_subrequest on` がないとサブリクエストを記録しない。照会の location に `log_subrequest on` を足した。
- **照会ログで `X-Engawa-Impl` が変わった**: サブリクエストは親の要求と変数のキャッシュを共有する。照会ログの書式で `$engawa_impl` を使うと、照会の結果（キャッシュに当たれば `-`、Redis停止中でも `rust`）が親の応答ヘッダーとアクセスログに使われた。照会ログは `$engawa_impl` を持たない `engawa_ready` 書式に分け、キャッシュに当たった照会は書かない（`$engawa_ready_log`）。
- **デモが本番用のファイルを検証していなかった**: テンプレートが `nginx-server.conf` の写しを持っていたので、テンプレートから `nginx-server.conf` を読み込む形にした。http 側はホスト名が違うので写しのまま。`nginx-http.conf` を直したらテンプレートも同じように直す。

検証後は `git checkout contrib/request-splitting/routes-enabled/` で元に戻す。

### 検証環境固有の注意

- `edge` は起動時に `web`・`rust` の名前をDNS解決する。`rust` が停止中に edge を再起動・reload すると、`host not found in upstream` で失敗する。**Rust版を止めたままの reload は検証環境では避ける**（本番は `127.0.0.1` 指定のため起きない）。
- `edge` の upstream 名前解決は起動・reload時のものを使う。`rust` のコンテナを作り直してIPが変わった場合は edge を reload する。
- `SPLIT_*` の環境変数でポート・上限を変えられる（既定: edge=61980、rust=61901）。

## 8. 本番への適用（人が行う操作）

本番の設定はリポジトリに無いため、適用は運用担当が行う。概略:

1. engawa-backend を `127.0.0.1:3001` で systemd 起動し、**3001 がインターネットから届かないこと**を確認する。Rust版は `0.0.0.0` で listen するので（`main.rs`）、ファイアウォールなどで塞ぐ。
   - **Rust版には専用の設定ファイルを `CHERRYPICK_CONFIG_YML` で渡し、`port: 3001` を書いて `socket` を外す。** `pidFile` は Node版と別のパスにするか、外す。
   - 環境変数 `PORT` では分けられない。設定ファイルに `port` があればそちらが優先され、`PORT` は `port` がないときだけ使われる（Node版も同じ）。共用の設定に `port: 3000` があると、`PORT=3001` を渡しても 3000 で待ち受けようとする。
   - `socket` があると Rust版は TCP で待ち受けない。同梱の nginx の設定は、readiness の照会も転送も `127.0.0.1:3001` に向けているので、Rust版に届かず、経路を有効にしても Node版が応答し続ける。Unix socket を使うなら、`nginx-http.conf` の upstream（`engawa_split`・`engawa_rust`）と、ポート番号で実装を判定する `$engawa_impl` の map も合わせて変える。
   - Node版と同じ `pidFile`・`socket` のパスを使うと、Rust版が Node版のファイルを上書きしたり消したりし、`socket` の場合は Node版に接続が届かなくなる（[fault-injection.md](fault-injection.md) §6-2。コード確認、未実行）。
   - 起動したら、経路を有効にする前に `curl -si http://127.0.0.1:3001/healthz` が 200 を返すことを確かめる。経路を有効にした後は、`X-Engawa-Impl: rust` が返ることを確かめる（§3）。
2. `contrib/request-splitting/` の `proxy-common.conf`・`anon-gate.conf`・`routes.d/`・`routes-enabled/` を nginx コンテナの `/etc/nginx/engawa/` に見える形で配置する。
3. `nginx-http.conf` を `http {}` から読み込ませる（Docker内から `web`/`rust` のサービス名で繋ぐなら `demo/templates/` のようにサーバー名を変える）。
4. engawa の `server {}` に `include /etc/nginx/engawa/nginx-server.conf;` を足し、`nginx -t` → `nginx -s reload`。
   - 既存の `location /` の `proxy_pass http://127.0.0.1:3000;` は `proxy_pass http://engawa_node;` に変える（ADR-0012 要判断#5。行き先は同じ）。変えるのはこの1行だけで、WebSocket 用の `Upgrade`・`Connection` などはそのまま残す。全経路に関わるので、変えた後に画面の表示と WebSocket（タイムラインの更新）を確かめ、問題があればこの1行を戻して reload する。
5. `routes-enabled/` は空のまま導入し、経路の有効化は §3 の手順で個別に行う。
6. Rust版の `/healthz` を監視対象に入れる。503が続くときの判断（手動無効化）は §5。

以後の切り替え・切り戻しはすべて「`routes-enabled/` の差し替え + `nginx -t` + `nginx -s reload`」で済む。Node版・Rust版・DBの変更は要らない。

## 9. RUST-07 への引き継ぎ

この機構で未検証・未実施で、RUST-07（匿名GETの限定振り分け）で使う・確かめるもの:

- **匿名GETの条件**: 実装済み（2026-12-04、§9.1）。`GET /api/emojis` は「GET で、`Authorization` ヘッダーもクエリの `i` も無い要求」だけを Rust版へ送る（計画 §7）。

- **段階的な割合振り分け**: 計画 §9 の 0→1→5→…% は `split_clients` で実現できる（`$request_id` などのハッシュで振り分け）。経路ファイル内で upstream を `split_clients` の結果に切り替える形を RUST-07 で決める。
- **drain・復旧の実測記録**: この検証では stop/start での切り替わりを確認する。本番相当の drain・復旧時間の計測は RUST-07 の範囲。
- **書き込み・WebSocket**: 対象外のまま。`engawa_split` へは振り分けない。

### 9.1 匿名GETのゲート

Node版は GET の要求の認証情報を、`Authorization: Bearer` か、クエリの `i` から読む（[ApiCallService.ts](../../packages/backend/src/server/api/ApiCallService.ts)）。そのどちらかがある要求、GET 以外の要求は Rust版へ送らない。

| ファイル | 内容 |
| --- | --- |
| `nginx-http.conf` | `$engawa_args_token`（クエリに `i` のキーがあるか。値は見ない。`%` を含むキーは、Node版が復号して `i` と読みうるので「ある」とみなす）と、`$engawa_anon_get`（GET・`Authorization` なし・`$engawa_args_token` が 0 のときだけ 1） |
| `anon-gate.conf` | `$engawa_anon_get` が 0 なら `return 418` → `error_page 418 = @engawa_node_gate`（転送は `@engawa_node` と同じで、ログの `via=` だけが違う。§6.1）。経路の location で `auth_request` より前に include する。rewrite の段階で判定するので、0 の要求は readiness の照会もせず、Rust版へ一度も届かない |
| `routes.d/api-emojis.conf` | `/api/emojis` の経路。`anon-gate.conf` → readiness ゲート → `engawa_split`。**Rust版に `/api/emojis` が入るまで（RUST-06）`routes-enabled/` に置かない**（置くと Rust版の 404 が返る） |
| `demo/templates/engawa.conf.template` | 検証環境の http 側の写しに同じ map を足した |

`Authorization` は `Bearer` 以外の値でも「ある」とみなす（Node版は `Bearer` でなければクエリの `i` を読むが、入口では区別せず Node版へ送る方を選ぶ）。値が空のヘッダーは、nginx でも Node版でも無いのと同じに扱われる。

**検証（2026-12-04、`nginx:1.29-alpine`、macOS の Docker Desktop）**: 本番用の `nginx-http.conf`・`nginx-server.conf`・`anon-gate.conf`・`routes.d/api-emojis.conf` をそのまま読み込み、`127.0.0.1:3000`（Node版の代わり）と `127.0.0.1:3001`（Rust版の代わり。`/healthz` を 200・503 に切り替えられる）に、受け取った要求を返すだけの server を同じ nginx に立てて確かめた。Node版・Rust版の本体と compose.split.yml は使っていない（Node版のイメージを作っていないため）。

| 要求 | 届いた先 |
| --- | --- |
| `GET /api/emojis`（認証情報なし） | rust |
| `Authorization: Bearer tok` / `Authorization: Basic …` | node |
| `Authorization:`（値が空） | rust |
| `?i=tok` / `?i=` / `?i` / `?a=1&i=tok` / `?%69=tok` | node |
| `?ii=1&xi=2` / `?a=i`（`i` 以外のキー、値が `i`） | rust |
| `POST /api/emojis` / `HEAD /api/emojis` | node |
| `GET /api/emojis`、Rust版の `/healthz` が 503 | node（200 に戻すと rust） |
| `POST /api/ping`（既存の経路）/ `GET /api/meta`（対象外） | rust / node（変わらない） |

- Rust版へ送った要求に `Authorization` もクエリの `i` も無いことを、Rust版の代わりの server が受け取った値で確かめた。
- `engawa-split.log` にクエリは記録されない（`$uri`）。
- 検証環境のテンプレートを `ENGAWA_*` を埋めて展開し、`nginx -t` が通ることも確かめた。

## 10. 既知の制限

- readiness ゲートの切り替わりは `engawa_ready` キャッシュの粒度（1秒）まで遅れる。応答しないプロセスから復帰するときは約6秒遅れ、停止からの復帰でも、一部の要求が `fail_timeout`（10秒）の間 Node版へ回ることがある。実測は §4.1。
- Rust版が止まってから照会のキャッシュが切れるまで（最大1秒）は、要求は `engawa_split` → backup の経路で Node版へ届く（接続拒否の分だけ遅延が増える）。切れた後は照会エラーで直接 `@engawa_node`。
- 応答ヘッダー `X-Engawa-Impl` はクライアントにも見える。問題があれば外側で落とせるが、運用での確認を優先して付けている（ADR-0012 要判断#2、2026-12-26 に決定）。
- `$engawa_impl` の判定は `$upstream_addr` の末尾のポート番号に依存する。Rust版のポートを変えると map も変える。
- `fail_timeout` 中は upstream 側で Rust版を一切試さないので、復帰直後の1要求は Node版に回ることがある（誤検出・再試行は設計どおり）。
- `auth_request` のモジュールは公式nginxパッケージ・イメージに含まれる。自前ビルドのnginxでは `--with-http_auth_request_module` が要る。
