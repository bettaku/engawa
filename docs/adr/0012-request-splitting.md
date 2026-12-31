# ADR-0012: Node版とRust版の振り分け・切り戻し機構

- 状態: 提案
- 作成日: 2026-11-29
- 関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §3.1・§7（フェーズ1）・§9・§12（RUST-07の前提）、設定例 [contrib/request-splitting/](../../contrib/request-splitting/)、手順 [docs/rust-migration/request-splitting.md](../rust-migration/request-splitting.md)、検証 [packages/backend/test-baseline/compose.split.yml](../../packages/backend/test-baseline/compose.split.yml)、実装 `packages/backend-rs/`（RUST-05、`/healthz`・`/api/ping`）

## 背景

フェーズ1の作業に「振り分け・切り戻し機構」がある。RUST-07（匿名GETの限定振り分け検証）の前提でもある。満たす条件（カードより）:

- 経路ごとに有効・無効を切り替えられる
- Rust版の readiness が落ちたら Node版に戻る
- 切り戻しが設定の差し替えと再読み込みだけでできる
- 無変更の旧版へ戻せる

本番構成は Cloudflare → nginx（Docker）→ Engawa（systemd、127.0.0.1:3000）。本番の設定ファイルはリポジトリに無い（`contrib/` に本番向けの例はある）。移行計画 §3.1 は「既存の入口で機能別に振り分け」と既に位置づけを定めている。§9 は readiness と liveness の区別、書き込みの自動再送の禁止、切り戻し順序を定める。

事実（この作業時点）:

- Node版は `GET /healthz`（ready + 全Redis `PING` + `SELECT 1`。`HealthServerService`）をアプリのポートで返す。
- Rust版（RUST-05）は `GET /healthz`（ready + `SELECT 1` + Redis `PING`、依存確認は2秒timeout）と `POST /api/ping` を返す。SIGTERMで readiness を落としてから待受を閉じる。
- `x-request-id` は Rust版が伝播・応答・ログ（`trace_id`）に使う。Node版は無視する（Fastifyの reqId は内部の連番）。

## 検討した選択肢

| 案 | 内容 | 判断 |
| --- | --- | --- |
| A. 既存nginxのパス単位振り分け | 入口のnginxで `location` ごとに upstream を切替。upstreamに `backup` として Node版を置き、受動的health checkで自動切り戻し | **採用** |
| B. Rust版を前段プロキシにする | Rust版が全要求を受け、未知ルートをNode版へ転送 | 不採用 |
| C. Cloudflareで振り分け | 最外段（Worker/ルール）で経路振り分け | 不採用（主方式として） |
| D. 別の前段を追加（HAProxy/Envoy等） | 既存nginxの前にhealth check対応プロキシを1枚足す | 不採用（現時点） |
| E. Node版の中で振り分け | 内部adapterが対象ルートをRust版へ転送 | 不採用（読み取り経路の入口振り分けとして） |

- B: 全トラフィック（書き込み・WebSocket・AP署名を含む）が成熟度の低い新しい前段を通る。前段自体の切り戻し先が要り、§3.1の「既存の入口」とも違う。フェーズ6（Rustを既定にする）で再検討の余地はある。
- C: 本番はCloudflareが入口だが、backendの readiness を見られない・切り戻しがリポジトリ外の操作になる・ローカルとの差が大きい。主方式にはしない。別層の追加防御として後で検討してよい。
- D: Activeなhealth checkはHAProxy等で可能だが、新しい前段の導入・運用がフェーズ1の費用に見合わない。`auth_request`+`proxy_cache` で同じ目的（readinessに応じた切替）をnginx OSS標準モジュールだけで実現できるため、別前段は要らない。
- E: 書き込みの担当実装切替は§9の内部adapterで扱う別問題。読み取り経路をNode版の中で振り分けると、Node版に変更が要り、無変更の旧版へ戻す条件に合わない。

## 決定案

**既存nginxで経路単位に振り分ける。** 設定例は `contrib/request-splitting/`（本番向け断片: `nginx-http.conf`/`nginx-server.conf`/`proxy-common.conf`/`routes.d/`・検証用一式: `demo/`）。

- upstream: `engawa_node`（既定・全経路）と `engawa_split`（Rust版 `max_fails=1 fail_timeout=10s` 優先 + Node版 `backup`）。`proxy_next_upstream error timeout`。送信済み要求は再送しない（`non_idempotent` なし。§9）。
- **readiness ゲート（能動的）**: 振り分け経路は `auth_request` で転送前に Rust版の `/healthz` を照会する。200以外（依存障害の503、照会先への接続不可を含む）なら `error_page 500 = @engawa_node` で Node版へ回す。「503だが応答はする」状態も検出できる。照会は `proxy_cache`（`engawa_ready`）で1秒キャッシュし、期限切れの結果は照会し直している間だけ使う（`proxy_cache_use_stale updating`）。照会が失敗したら Node版へ回す（要判断#6。費用と切り替わりの時間の実測は手順書 §4.1）。
- 経路の有効・無効: `routes.d/` に経路定義、`routes-enabled/` に `include` ファイル。server ブロックは `routes-enabled/*.conf` を読む。切替はファイルの差し替え + `nginx -t` + `nginx -s reload`。空にすれば導入前と同じ。
- どちらが応答したか: `map $upstream_addr $engawa_impl`（末尾のポートで判定）→ 応答ヘッダー `X-Engawa-Impl`。振り分け経路だけ `engawa_split` 形式のアクセスログ（`impl=`/`via=`/`anon=`/`upstream=`/`us=`/`urt=`/`rid=`。クエリ文字列は記録しない）。`X-Request-Id` を upstream へ送り、Rust版の `trace_id` と対応づける。
- 認証情報のある要求をNode版へ逃がす匿名GET限定の振り分け（RUST-07）は、`if` + named location で経路ファイルに足す（runbook §9）。

## 実装別メトリクスの収集方法（要判断#4の材料、2026-12-24）

限定トラフィックの切り替え（RUST-07）で、経路ごと・実装ごとの**件数・応答時間・エラー率**を比べるための方法を並べる。

| 案 | 取れるもの | 足りないもの | 費用 |
| --- | --- | --- | --- |
| (a) 振り分けログ（`engawa-split.log`）の集計 | 経路・`impl=`・状態コード・`rt=`・`urt=`・backup への切り替え（`upstream=`） | 振り分けていない経路（`location /`）は出ない。リアルタイムの監視にはならない | 集計スクリプトの対応だけ。本番の nginx に足すものはない（ログの設定は振り分けに含まれる） |
| (b) nginx の exporter | 案によって違う。OSS の `stub_status` は全体の接続数・要求数だけで、実装別には取れない。upstream 別の統計を出す標準の status モジュールは商用版だけ。第三者のモジュール（VTS）なら取れる | VTS は組み込んだ nginx のイメージを自分で用意する | nginx の差し替えと、集める側（Prometheus など）の新設 |
| (c) 各実装がメトリクスを出す | 実装の内側（DB の時間など）まで取れる | Node版・Rust版とも、今は出していない。**nginx が Node版へ戻した要求**は、経路の失敗として見えない | 両実装の変更と、集める側の新設 |
| (d) Cloudflare | 利用者から見た件数・状態コード | どちらの実装かは、応答ヘッダー `X-Engawa-Impl` を Logpush の custom fields に足さないと分からない。使えるプランと費用は未確認。キャッシュに当たった要求も混ざる | Cloudflare 側の設定と、ログの保存先 |

**推奨は (a)**（当初の案のまま）。RUST-07 の比較に要る項目がそろい、本番に足すものがない。本番の要求は平均0.20件/秒、`/api/emojis` は6.5日で143件（[baseline §4.7](../rust-migration/baseline/README.md)）で、常設のメトリクス基盤を入れても、短い時間の比較には件数が足りない。(b)・(c) は、割合を上げてアラートが要る段階で見直す。

**本番の既存のログ（`engawa_metrics`）との関係**

- `engawa_metrics` は combined と同じ並びに `$request_time` を足したもので、実装の区別はない。振り分けた経路は `location` の中の `access_log` が上の階層の設定を置き換えるので、**`engawa_metrics` には出なくなり、`engawa-split.log` だけに出る**。全体の件数を数えるときは両方を足す。両方に残すなら、経路ファイルに `engawa_metrics` の `access_log` も書く。
- 比べるのは**匿名GET同士**にする。Rust版へ送るのは匿名GETだけなので、切り替え前の全GETと比べると条件が違う。
  - 切り替え後: `engawa_split` の `impl=rust` の `rt=`（`$request_time`）。
  - 切り替え前: **既存の `engawa_metrics` のログからは、匿名GETの基準を復元できない**（クエリも `Authorization` の有無も記録していない）。切り替えの前に、対象の経路を Node版のまま、匿名かどうかの判定（`$engawa_anon_get` の 0/1 だけ。認証情報そのものは書かない）と `$request_time` をログに残す期間を取り、`1` の要求だけを基準にする。このログの設定はまだない（実装のときに足す）。
  - `urt=` は切り替え前に同じログを取っていれば比べられるが、利用者から見た時間は `rt=` なので、そちらを主にする。
- `engawa_split` は先頭に `$remote_addr` を記録する。`engawa_metrics` は IP を `-` にしてある。集計には使わないので、`-` に揃えることを勧める（未変更。実装のときに直す）。
- 匿名GETの経路では、`impl=node` に**理由の違う要求**が混ざる: (1) 認証情報があって最初から Node版へ送ったもの、(2) readiness が落ちて回したもの、(3) Rust版を試して失敗し backup へ移ったもの、(4) (3) の後の `fail_timeout`（10秒）の間、Rust版を試さずに backup へ送ったもの。
  - `upstream=` に2件並ぶので分かるのは (3) だけ。(4) は Node版だけが記録される。
  - 書式に `$engawa_anon_get` を足せば (1) は分けられるが、(2) と (4) はどちらも匿名GETなので分けられない。理由ごとに数えるには、`@engawa_node` を通ったかどうかなど、転送の経路を示す値も書式に足す（どちらも実装のときに足す）。
- `scripts/rust-baseline/analyze-access-log.mjs` は `combined` と `json` しか読めない。実装では、`engawa_split` を読んで実装ごとに集計する形式を足す。

**実装（2027-01-01）**: 上で「実装のときに足す・直す」とした点を入れた。`engawa_split` の書式に `via=`（通った道）と `anon=` を足し、IPアドレスを `-` にした。切り替え前の基準は `routes.d/api-emojis.baseline.conf` で取る。集計は `analyze-access-log.mjs --format engawa_split`。使い方と読み方は手順書 §6.1。

## 採用前に検証すること

- `compose.split.yml` で、①振り分け（`X-Engawa-Impl: rust`）、②`/healthz`=503（依存障害）での自動切り戻し（`node`、ゲート経路）、③Rust版停止での自動切り戻し（`node`、ゲート+backup）、④復帰での自動復帰、⑤`routes-enabled` 差し替えでの手動切り戻し、⑥空にしたときの全経路Node版、を確認する（runbook §7）。
- `nginx -t` + `nginx -s reload` での適用が壊れないこと（location重複・includeの順、`auth_request` モジュールの有無）。
- Host・`X-Forwarded-*`・`trustProxy`・署名対象パスが現行 `location /` と同じ扱いになること（§9の維持条件）。
- WebSocket等の長い接続は、現行どおり `location /` が担当し、切り替えの対象にしない。
- readiness ゲートの費用（`/healthz` は `SELECT 1`+`PING` を1秒に1回まで）と、POST経路での `error_page` 内部リダイレクトの挙動。
  - **実測（2026-12-06〜07、orch c15）**: 手順書 §4.1。キャッシュがあれば上乗せは p50 で 0.1〜0.2ms、処理量はゲートなしの約3/4。ただし測定した時点の設定では (1) 期限切れの照会に `proxy_cache_lock` が効かず、同時に来た要求が一斉に `/healthz` を照会する（「1秒に1回まで」にならない）、(2) `use_stale error timeout` のため Rust版の停止から戻るときに upstream の `fail_timeout` の分（約6.5秒）遅れる、(3) 照会の timeout が既定の60秒で、応答しないプロセスでは要求が止まる。`proxy_cache_use_stale updating` だけにして照会の timeout を短くする設定（`1x`）で3点とも改善したので、2026-12-26 に採用した（要判断#6）。

## 影響

- 本番nginxに追加するのは「httpへの1 include（upstreams・map・log_format）」「serverへの1 include」「`/etc/nginx/engawa/` への配置」の3点。Node版は無変更。Rust版は別ポート（例: 127.0.0.1:3001、ループバックのみ）を1つ増やす。
- フェーズ1の振り分け対象は `/api/ping` のみ。応答の契約差は両実装で揃っている（RUST-05が Node互換を実装済み）。
- 新しい運用の負担: `routes-enabled/` の管理（有効な集合の記録）、`engawa-split`/`engawa-ready` ログの収集・集計、`/healthz` の監視。切り戻しはreloadのみで、後戻りの手数は小さい。
- 残るリスク: `upstream_addr` のポート判定は「Rust版=3001」の約束に依存する（変えたらmapも変える）。upstream名のDNS解決は起動・reload時なので、Docker構成でupstreamが欠けているとreloadが失敗する（本番はIP指定で起きない）。`auth_request` は要求ごとに subrequest を1本足す（キャッシュで照会自体は1秒に1回まで。経路の多重度は要求数に比例する）。

## 要判断

| # | 判断すること | 選択肢 | 推奨 | 決定 | 決定日 |
| --- | --- | --- | --- | --- | --- |
| 1 | 「503だが応答はする」状態の扱い | (a) `/healthz`監視+手動切り戻し (b) `auth_request`で転送前に`/healthz`を照会 (c) 外部watchdogがroutes-enabledを自動操作 (d) Active health checkの前段を導入 | (b)。nginx標準モジュールだけで「readinessが落ちたらNode版へ戻る」を自動化できる。照会は1秒キャッシュで費用を抑える | **決定**: (b)。`auth_request`+`error_page`+`proxy_cache` で実装（`nginx-server.conf`・経路ファイル） | 2026-11-29 |
| 2 | `X-Engawa-Impl` を公開応答で返すか | (a) 返す (b) Cloudflare/edgeで落とす (c) 内部向け応答だけ付ける | (a)。実装の識別は攻撃面を増やさず、確認の費用を下げる | **決定**: (a)。いまの設定のまま | 2026-12-26 |
| 3 | `routes-enabled` 等の本番配置先 | `/etc/nginx/engawa/` 推奨。nginxコンテナへどう配置するかは本番の運用方法に合わせる | 同 | **決定**: `/etc/nginx/engawa/`。本番への配置は運用担当が行う（手順書 §8） | 2026-12-26 |
| 4 | 実装別メトリクスの作り方 | (a) 振り分けログの集計 (b) 専用exporter/VTS等 (c) 各実装がメトリクスを出す (d) Cloudflare のログ | (a)。フェーズ1・2はログ集計で足りる。比較と、既存のログとの関係は「実装別メトリクスの収集方法」。メトリクス基盤が決まれば載せ替え | **決定**: (a)。ログの書式と集計は実装済み（2027-01-01、手順書 §6.1） | 2026-12-26 |
| 5 | upstream keepalive・`location /` を `engawa_node` 経由にするか | (a) 現行 `proxy_pass http://127.0.0.1:3000` のまま (b) upstream経由に揃える | (b)。実装判定のmapとkeepaliveが揃うが、現行動作を変えたくなければ(a)でも動く | **決定**: (b)。本番の`location /`の`proxy_pass`を`http://engawa_node`に変える（手順書 §8 の4）。本番には未適用 | 2026-12-26 |
| 6 | readiness 照会（`/_engawa_ready_rust`）のキャッシュと timeout | (a) 現行（`proxy_cache_valid 200 503 1s`、`use_stale error timeout`、timeout は既定60秒）(b) `use_stale updating` だけ + `proxy_connect_timeout 1s`・`proxy_read_timeout 3s`（秒数は1秒のまま）(c) 現行に `updating` と `proxy_cache_background_update on`（と短い timeout）を足す (d) キャッシュなし | (b)。実測（手順書 §4.1）で一斉照会をなくし、停止からの復帰を約6.5秒→0秒、応答しないプロセスでも1〜2秒で Node版へ移った。(c) は `engawa-ready.log` に照会が残らなくなる。(d) は処理量が約4割に落ちる | **決定**: (b)。`nginx-server.conf`に入れ、停止・強制終了・Redisの停止・無応答の4つで動作を確かめた（手順書 §4.1） | 2026-12-26 |

## 出典

- 移行計画 `docs/RUST_BACKEND_MIGRATION_PLAN.md` §3.1・§7・§9・§12（確認日2026-11-29）。
- nginx ドキュメント（確認日2026-11-29）: `upstream`（`backup`・`max_fails`・`fail_timeout`）<https://nginx.org/en/docs/http/ngx_http_upstream_module.html>、`proxy_next_upstream`（`non_idempotent` の意味）<https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream>、`map` <https://nginx.org/en/docs/http/ngx_http_map_module.html>、`add_header`（`always`）<https://nginx.org/en/docs/http/ngx_http_headers_module.html>、`split_clients` <https://nginx.org/en/docs/http/ngx_http_split_clients_module.html>、`$request_id` <https://nginx.org/en/docs/http/ngx_http_core_module.html#var_request_id>、`error_page` <https://nginx.org/en/docs/http/ngx_http_core_module.html#error_page>、`auth_request` <https://nginx.org/en/docs/http/ngx_http_auth_request_module.html>、`proxy_cache`・`proxy_cache_use_stale`・`proxy_method` <https://nginx.org/en/docs/http/ngx_http_proxy_module.html>。
- 実装別メトリクス（確認日2026-12-24）: `ngx_http_status_module` が商用版だけであること <https://nginx.org/en/docs/http/ngx_http_status_module.html>、`access_log` の継承 <https://nginx.org/en/docs/http/ngx_http_log_module.html#access_log>、Cloudflare Logpush の custom fields（応答ヘッダーの記録）<https://developers.cloudflare.com/logs/logpush/logpush-job/custom-fields/>。
- `packages/backend-rs/src/http.rs`・`main.rs`（`/healthz`・`x-request-id`・終了時の待受を閉じる処理）、`packages/backend/src/server/HealthServerService.ts`・`ServerService.ts`、`contrib/nginx.sample.conf`（現行のproxy設定方針）。
- **未確認**: 本番nginxの実設定・版、Cloudflare側の挙動、production相当のkeepalive効果、RUST-07の匿名GET条件の最終形（上の `if` 例は案）。
