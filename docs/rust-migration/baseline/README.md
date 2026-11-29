# RUST-02 基準負荷と運用指標

作成日: 2026-11-24

状態: 初版＋§6（2026-11-29）。計測の方法と環境、合成負荷での結果2回分をまとめた。§4.2 の前半のシナリオは基準値の候補として使える。§4.3 の現象は未解決。本番のアクセスログによる入口の分布と、SLOの値はまだ決まっていない（[§5](#5-未確定と次の作業)）。Rust 版と同じ条件で比べる手順は [§6](#6-rust-版との比較手順rust-06-以降) に書いた。

関連: [Rust移行計画](../../RUST_BACKEND_MIGRATION_PLAN.md) §8.3・§12（RUST-02）、[RUST-01 棚卸し](../inventory/README.md) §6.3

## 1. この資料の位置づけ

移行計画のRUST-02は、成果物として「再現可能なfixture、計測条件、対象別p95 / p99・CPU・RSS・DB負荷、確定SLO」を求めている。この資料は、そのうち次のものを扱う。

| 成果物 | 置き場所 | 状態 |
| --- | --- | --- |
| 再現可能なfixture | [test-baseline/seed.mjs](../../../packages/backend/test-baseline/seed.mjs) と、それで作ったDBのスナップショット | 済み（スナップショット自体はリポジトリに入れない） |
| 計測条件 | [test-baseline/compose.yml](../../../packages/backend/test-baseline/compose.yml)、[env.example](../../../packages/backend/test-baseline/env.example)、本書§3 | 済み |
| 対象別 p95 / p99・CPU・RSS・DB負荷 | [test-baseline/run.sh](../../../packages/backend/test-baseline/run.sh) の結果、本書§4 | 合成負荷の初回のみ |
| 入口ごとの負荷の分布 | [scripts/rust-baseline/analyze-access-log.mjs](../../../scripts/rust-baseline/analyze-access-log.mjs) の結果 | 集計スクリプトのみ。本番ログ待ち |
| 確定SLO | 本書§5 | 未確定 |
| Rust 版との比較手順 | 本書§6、[compose.rust.yml](../../../packages/backend/test-baseline/compose.rust.yml) | 済み（2026-11-29。`ping` での動作確認も済み・§6.5） |

## 2. 何を測るか

移行計画 §8.3 の合否基準のうち、Rust移行の前に基準値が必要なものを測る。

| 指標 | 定義 | 計画の基準 |
| --- | --- | --- |
| 応答時間 | エンドポイント別の p50・p95・p99（k6、計測区間のみ） | 基準比で10%を超える悪化がない |
| エラー | 2xx以外の割合。到着率を処理しきれず送れなかった要求（取りこぼし）は別に数える | 5xx率の増加が0.1ポイントを超えて続かない |
| CPU | web コンテナの CPU 時間 ÷ 成功要求数（待機時の使用量を差し引く） | 20%以上の改善を継続投資の仮目標とする |
| メモリ | web コンテナの cgroup `anon` の最大と平均（RSS に近い値） | 同上 |
| DB負荷 | `pg_stat_statements` の実行時間と文の数 ÷ 成功要求数 | 全体コストに併記する |

同じ要求を Rust で処理したときに、同じ環境・同じスナップショット・同じ到着率で、この表の値を比べる。

## 3. 計測条件

### 3.1 環境

| 項目 | 既定値 | 理由 |
| --- | --- | --- |
| web | CPU 2、メモリ 2GB、`clusterLimit: 1`、`NODE_ENV=production` | 1プロセスにして、要求あたりの CPU を割り出しやすくする。レート制限など production だけの処理も含める |
| db | PostgreSQL 15、CPU 2、メモリ 2GB、`shared_buffers=256MB`、`pg_stat_statements` | CLAUDE.md の前提版。本番が別の版なら `BASELINE_PG_VERSION` で合わせる |
| redis | Redis 7、CPU 1、メモリ 512MB、永続化なし | |
| k6 | CPU 2、同じ Docker ネットワーク内 | ホストのポート転送を通さない |
| 到着率 | 固定（constant-arrival-rate） | 応答が遅くなっても負荷が下がらないようにする。飽和は取りこぼしで分かる |
| warm | 同じ到着率で20秒流してから60秒測る | |
| cold | web・db・redis を再起動した直後に60秒測る | Docker VM のページキャッシュは残る（制約） |
| レート制限 | k6 が仮想利用者ごとに `X-Forwarded-For` を変え、`trustProxy: true` で受ける | 本番と同じく利用者・IP単位で働かせ、1つのIPに全要求が集まって429になるのを避ける |

上限の値は、比べる計測の間で変えない。値は結果の `.env` ファイルに残る。

### 3.2 データ

`seed.mjs` が公開APIだけで投入する。DBへ直接書かないので、カウンタ・outbox・キャッシュの更新も本番と同じ経路を通る。投入時だけ `NODE_ENV=development` で起動してレート制限を外す。

| 規模 | 利用者 | ノート | フォロー/人 | 絵文字 | リアクション |
| --- | ---: | ---: | ---: | ---: | ---: |
| small | 50 | 3,000 | 15 | 200 | 3,000 |
| medium | 200 | 20,000 | 40 | 600 | 20,000 |
| large | 1,000 | 100,000 | 80 | 1,500 | 100,000 |

スナップショットは PostgreSQL のダンプ（`snapshots/<規模>.dump`）と Redis の RDB（`snapshots/<規模>.rdb`）の組で、ホームタイムラインの fan-out の一覧やキャッシュも含めて戻す。

ノートは投稿者の偏り（少数の利用者が多く投稿する）、公開範囲（public 70%・home 15%・followers 12%・specified 3%）、返信・Renote・メンション・ハッシュタグ・カスタム絵文字・CWを混ぜる。乱数は固定するが、並行に投入するためIDと順序は実行ごとに変わる。比べる計測は、投入後に取ったDBのスナップショット（`snapshots/<規模>.dump`）から戻して行う。

規模はまだ本番に合わせていない。本番の件数が分かったら比率を合わせる（[test-baseline/README.md](../../../packages/backend/test-baseline/README.md)「規模を合わせる」）。

### 3.3 範囲外

この環境ではまだ測らない。対象の移行フェーズまでに追加する。

- Streaming（WebSocket）の接続数・配信遅延（フェーズ3の前）
- キュー：oldest job age、処理時間、再試行、outbox滞留（フェーズ4の前）
- 連合：inbox の受信・配送（フェーズ5の前。[test-federation](../../../packages/backend/test-federation/README.md) の環境を使う）
- ドライブ・画像処理・検索

## 4. 結果

> **注意（2026-11-25 に判明）:** §4.1〜§4.4 の計測は、スナップショットから PostgreSQL だけを戻し、Redis を空のまま始めていた。そのため、ホームタイムラインなどの fan-out の一覧が Redis になく、`htl_auth` は DB へのフォールバック（`enableFanoutTimelineDbFallback`）の経路で測られていた。Redis も戻すように直した後の `htl_auth` 50rps は、DB 実行が 1要求あたり 0.36〜0.41ms で、§4.2 の 5.29ms の1割以下になった。§4.2 の `htl_auth`・`mix` の値と、§4.4 の CPU の内訳は、本番の通常の経路の値ではない。匿名の参照（`emojis_anon`・`meta_anon`・`notes_show_anon`・`users_show_anon`）と `ltl_anon` は fan-out の一覧を使わないので影響は小さいが、Redis のキャッシュが空から始まった点は同じである。基準値はチャートの修正後にすべて取り直す。

### 4.1 初回（2026-11-24、合成負荷・small）

条件: コミット `064cee604f`、規模 small、macOS の Docker Desktop（VM に CPU 8・メモリ 8GB）、既定の上限（§3.1）。各60秒。本番のログによる重みと規模はまだ反映していない。

**この表は判定の基準値としては使わない。** 同じ条件でも p95・p99 が数倍ぶれていて（`emojis_anon` 50rps を3回測り、p95 が 6.7・9.8・69.1ms）、異常値も残っている。計測の手順が最後まで動くことの確認と、どの値が使えそうかの見当付けとして残す。

| commit | 規模 | シナリオ | 到着率 | cache | 成功 | 失敗率 | 取りこぼし | p50 | p95 | p99 | web CPU ms/要求 | web cores | web anon最大 MiB | Engawa RSS MiB | DB 実行ms/要求 | DB 文/要求 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 064cee604f | small | emojis_anon | 25 | cold | 1500 | 0% | 0 | 5.39 | 10.76 | 41.37 | 0.253 | 0.21 | 939.6 | 876.5 | 0.813 | 1.01 |
| 064cee604f | small | emojis_anon | 25 | warm | 1501 | 0% | 0 | 5.82 | 11.16 | 43.87 | 7.802 | 0.214 | 868.1 | 862.8 | 0.834 | 1.01 |
| 064cee604f | small | emojis_anon | 50 | warm | 1498 | 0% | 3 | 3.97 | 69.13 | 316.81 | 6.498 | 0.316 | 861.9 | 854.4 | 0.837 | 1.01 |
| 064cee604f | small | emojis_anon | 50 | warm | 3001 | 0% | 0 | 3.9 | 6.67 | 50.52 | 5.144 | 0.264 | 868.5 | 861.3 | 0.707 | 1.01 |
| 064cee604f | small | emojis_anon | 50 | warm | 3000 | 0% | 0 | 3.53 | 9.76 | 187.49 | 5.397 | 0.284 | 868.2 |  | 0.728 | 1.01 |
| 064cee604f | small | emojis_anon | 100 | warm | 6001 | 0% | 0 | 2.8 | 5.82 | 54.73 | 3.702 | 0.372 | 882.6 | 873.4 | 0.54 | 1 |
| 064cee604f | small | htl_auth | 25 | warm | 1500 | 0% | 0 | 14.02 | 21.1 | 67.83 | 5.52 | 0.147 | 908.4 | 901.4 | 5.397 | 13.53 |
| 064cee604f | small | htl_auth | 50 | warm | 3001 | 0% | 0 | 10.7 | 15.82 | 101.09 | 4.1 | 0.212 | 935.6 | 929.2 | 4.175 | 13.37 |
| 064cee604f | small | htl_auth | 100 | warm | 5996 | 0% | 5 | 11.62 | 111.36 | 433.36 | 4.231 | 0.428 | 967.4 | 960.9 | 4.546 | 13.42 |
| 064cee604f | small | i_auth | 25 | warm | 806 | 0% | 695 | 7.9 | 55343.94 | 57654.94 | 81.514 | 0.764 | 1165.9 | 1008.3 | 0.165 | 6.14 |
| 064cee604f | small | i_auth | 50 | warm | 3001 | 0% | 0 | 4.92 | 7.87 | 13.11 | 2.417 | 0.134 | 1012.7 | 997.5 | 0.108 | 6.01 |
| 064cee604f | small | i_auth | 100 | warm | 5985 | 0% | 15 | 3.47 | 61.09 | 355.35 | 2.537 | 0.259 | 880.6 | 864.2 | 0.101 | 6 |
| 064cee604f | small | ltl_anon | 25 | warm | 1495 | 0% | 5 | 9.59 | 25.61 | 202.4 | 7.743 | 0.21 | 886.7 | 880.7 | 0.483 | 4.01 |
| 064cee604f | small | ltl_anon | 50 | warm | 3001 | 0% | 0 | 7.05 | 15.05 | 130.57 | 4.559 | 0.256 | 887.4 | 873.8 | 0.355 | 4.01 |
| 064cee604f | small | ltl_anon | 100 | warm | 5914 | 0% | 87 | 6.12 | 443 | 1502.88 | 5.334 | 0.519 | 910.8 | 905 | 0.398 | 4 |
| 064cee604f | small | meta_anon | 25 | warm | 1501 | 0% | 0 | 2.62 | 4.35 | 6.3 | 1.413 | 0.058 | 872.5 | 860.5 | 0.006 | 1.01 |
| 064cee604f | small | meta_anon | 50 | warm | 3001 | 0% | 0 | 2.32 | 4.49 | 12.89 | 1.767 | 0.096 | 869.5 | 861 | 0.006 | 1.01 |
| 064cee604f | small | meta_anon | 100 | warm | 6001 | 0% | 0 | 1.95 | 3.56 | 7.06 | 1.365 | 0.145 | 868 | 862.3 | 0.005 | 1 |
| 064cee604f | small | mix | 25 | cold | 1501 | 0% | 0 | 8.26 | 30.37 | 51.05 | 0 | 0.16 | 947.1 | 898.6 | 2.15 | 5.97 |
| 064cee604f | small | mix | 25 | warm | 1501 | 0% | 0 | 7.71 | 27.81 | 66.12 | 5.537 | 0.154 | 881.1 | 872.1 | 2.207 | 5.96 |
| 064cee604f | small | mix | 50 | warm | 3000 | 0% | 0 | 5.57 | 21.37 | 105.61 | 3.67 | 0.192 | 911.2 | 892.2 | 1.877 | 6.12 |
| 064cee604f | small | mix | 100 | warm | 6001 | 0% | 0 | 4.46 | 16.1 | 241.85 | 2.658 | 0.272 | 921.2 | 912.9 | 1.39 | 5.97 |
| 064cee604f | small | notes_show_anon | 25 | warm | 1501 | 0% | 0 | 8.82 | 15.1 | 66.53 | 5.152 | 0.148 | 906.7 | 897 | 0.185 | 2.06 |
| 064cee604f | small | notes_show_anon | 50 | warm | 3000 | 0% | 0 | 6.42 | 30.22 | 172.44 | 4.645 | 0.241 | 903.5 | 897.5 | 0.178 | 2.05 |
| 064cee604f | small | notes_show_anon | 100 | warm | 6001 | 0% | 0 | 4.26 | 39.81 | 236.01 | 2.224 | 0.225 | 913 | 906.6 | 0.136 | 2.05 |
| 064cee604f | small | notifications_auth | 25 | warm | 0 | 100% | 0 | 2.19 | 4.66 | 20.87 | null | 0.096 | 865 | 775.4 | null | null |
| 064cee604f | small | notifications_auth | 50 | warm | 0 | 100% | 0 | 1.93 | 3.39 | 8.89 | null | 0.104 | 825.7 | 818.1 | null | null |
| 064cee604f | small | notifications_auth | 100 | warm | 0 | 100% | 30 | 1.63 | 15.17 | 218.33 | null | 0.212 | 840 | 833.2 | null | null |
| 064cee604f | small | users_show_anon | 25 | warm | 1500 | 0% | 0 | 6.29 | 9.44 | 17.09 | 4.077 | 0.111 | 903.1 | 896.6 | 0.109 | 3.05 |
| 064cee604f | small | users_show_anon | 50 | warm | 3001 | 0% | 0 | 3.74 | 5.81 | 8.88 | 2.157 | 0.115 | 909.7 | 896.9 | 0.076 | 3.01 |
| 064cee604f | small | users_show_anon | 100 | warm | 6001 | 0% | 0 | 2.48 | 3.94 | 6.75 | 1.31 | 0.139 | 905.2 | 896 | 0.054 | 3 |

読み方と、まだ調べていない点:

- **`i_auth` 25rps（p95 55秒、取りこぼし695）は異常値。** 同じシナリオの 50rps・100rps は正常だった。この計測の間だけ何かが起きた（定期処理、GC、Docker Desktop の停止など）と見ているが、原因は未調査。測り直す。
- **`notifications_auth` は3本とも失敗率100%。** 同じシナリオの5秒の試し打ちは成功していたので、利用者ごとのレート制限にかかった可能性が高いが、未確認。`mix` に含まれる分は失敗していない。
- **cold の web CPU（0〜0.25ms/要求）は誤り。** 再起動の直後に待機時の CPU を測るため、起動処理の CPU を待機分として差し引きすぎている。cold は待機時の計測を起動から十分後にするか、warm の待機値を使うよう直す。
- **到着率が上がるほど web CPU ms/要求が下がる**（`emojis_anon` 25→100rps で 7.8→3.7）。待機時の CPU を差し引いても固定費が残っているか、低い到着率では1要求あたりの固定費が大きく見えるかのどちらか。比較には同じ到着率の値を使う。
- **`ltl_anon` 100rps の取りこぼし87件・p95 443ms** は、web の CPU が 0.52 コアで上限（2）に届いていないので、CPU の飽和ではない。ばらつきか別の待ちかは未調査。
- **`htl_auth` は DB の実行時間が 1要求あたり 4〜5ms** で、他のシナリオ（0.005〜0.8ms）より一桁大きい。RUST-06 以降でタイムラインを移すときの比較の主な対象になる。
- **Engawa のメモリ（master＋worker の RSS）は 850〜960MiB。** コンテナ全体ではこれに `pnpm run` の起動ラッパー約250MiB が加わる。
- `emojis_anon`（RUST-06 の最初の対象）は、50rps で web CPU 5.1〜6.5ms/要求、DB 0.7〜0.8ms/要求、p50 3.5〜4.0ms。p95・p99 はぶれが大きい。


### 4.2 2回目（2026-11-25、合成負荷・small、各条件の中央値）

条件は4.1と同じ。4.1の後に次を直してから測った。

- `notifications_auth` の失敗率100%は、利用者ごとのレート制限（`i/notifications` は 30回/30秒）が原因だった（1人に41回送り、31回目から429になることを確認）。k6 が仮想利用者の番号で利用者を選んでいたため、到着率が低いと少数の利用者に要求が集中した。認証付きの要求は毎回ランダムな利用者で送るようにし、1人あたり制限の80%を超える到着率は始める前に止めるようにした（small の50人では 40rps が上限）。
- cold の CPU は、計測後の10秒の待機区間を差し引くようにした（計測前の待機区間には起動直後の処理が入る。待機時の CPU は計測前 0.13 コア、計測後 0.075 コアだった）。
- 到着率 50rps は3回測り、疑わしい計測（web が 1コアに10秒以上張り付いた、取りこぼしか失敗が1%を超えた）を除いた中央値を取る。1回ずつの値は `results/runs.md` に残す。

除いたもの:

- `emojis_anon` の 25rps と 50rps×3 の最初の4本は、別の作業（PR #399）の `docker build` と同じ Docker VM で重なったので除き、全体の後に web を再起動して測り直した（表の値は測り直した分）。50rps の3回は p95 6.1〜6.3ms、CPU 4.5〜4.6ms/要求でよくそろった。
- **`htl_auth` 以降の warm（`htl_auth`・`i_auth`・`notifications_auth`・`mix`）は参考値。** web を再起動せずに9シナリオを続けて測ったため、後半ほど web の状態が前の計測の影響を受けている。`htl_auth` 50rps の2本目と 100rps、`mix` 50rps の2本目で、web が 1コアに張り付いて要求が詰まった（§4.3）。

| commit | 規模 | シナリオ | 到着率 | cache | 採用/計測 | p50 | p95 | p99 | p95の幅 | web CPU ms/要求 | Engawa RSS MiB | DB 実行ms/要求 | DB 文/要求 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 064cee604f | small | emojis_anon | 25 | warm | 1/1 | 5.82 | 8.32 | 14.82 |  | 2.56 | 860.1 | 0.88 | 1.01 |
| 064cee604f | small | emojis_anon | 50 | cold | 3/3 | 3.87 | 19.73 | 151.2 | 6.6〜25.4 | 3.51 | 763.9 | 0.78 | 1.01 |
| 064cee604f | small | emojis_anon | 50 | warm | 3/3 | 3.97 | 6.24 | 18 | 6.1〜6.3 | 4.48 | 926.5 | 0.71 | 1.01 |
| 064cee604f | small | emojis_anon | 100 | warm | 0/1 |  |  |  |  |  |  |  |  |
| 064cee604f | small | htl_auth | 25 | warm | 1/1 | 14.56 | 25.69 | 143.37 |  | 6.03 | 929.9 | 5.68 | 13.4 |
| 064cee604f | small | htl_auth | 50 | warm | 1/3 | 12.97 | 49.12 | 393.64 |  | 6.09 | 968.9 | 5.29 | 13.46 |
| 064cee604f | small | htl_auth | 100 | warm | 0/1 |  |  |  |  |  |  |  |  |
| 064cee604f | small | i_auth | 25 | warm | 1/1 | 7.9 | 16.93 | 66.57 |  | 5.32 | 851.1 | 0.14 | 6.05 |
| 064cee604f | small | i_auth | 50 | warm | 3/3 | 5.07 | 11.48 | 116.5 | 8.5〜12.1 | 3.17 | 875.6 | 0.11 | 6.02 |
| 064cee604f | small | i_auth | 100 | warm | 1/1 | 3.41 | 6.29 | 19.44 |  | 1.82 | 906.2 | 0.07 | 6.01 |
| 064cee604f | small | ltl_anon | 25 | warm | 1/1 | 10.12 | 13.41 | 21.5 |  | 5.09 | 930.7 | 0.47 | 4.03 |
| 064cee604f | small | ltl_anon | 50 | warm | 3/3 | 6.71 | 9.41 | 56.24 | 9〜9.4 | 4.28 | 925.3 | 0.33 | 4.01 |
| 064cee604f | small | ltl_anon | 100 | warm | 1/1 | 4.83 | 8.31 | 78.78 |  | 3.14 | 930.6 | 0.25 | 4 |
| 064cee604f | small | meta_anon | 25 | warm | 1/1 | 2.54 | 4.62 | 8.19 |  | 1.57 | 904.6 | 0.01 | 1.02 |
| 064cee604f | small | meta_anon | 50 | warm | 3/3 | 2.39 | 4.17 | 14.43 | 4〜6.1 | 1.55 | 922.3 | 0.01 | 1.01 |
| 064cee604f | small | meta_anon | 100 | warm | 1/1 | 1.93 | 3.49 | 19.19 |  | 1.29 | 914 | 0.01 | 1 |
| 064cee604f | small | mix | 25 | warm | 1/1 | 7.62 | 27.97 | 64.08 |  | 4.94 | 925.9 | 2.27 | 5.83 |
| 064cee604f | small | mix | 50 | cold | 2/3 | 5.76 | 30.67 | 116.18 | 16.8〜44.6 | 2.42 | 795.3 | 1.76 | 5.96 |
| 064cee604f | small | mix | 50 | warm | 2/3 | 5.4 | 18.3 | 39.02 | 18.1〜18.5 | 3.22 | 937.1 | 1.72 | 5.98 |
| 064cee604f | small | mix | 100 | warm | 1/1 | 4.3 | 14.49 | 107.21 |  | 2.5 | 942.1 | 1.41 | 5.97 |
| 064cee604f | small | notes_show_anon | 25 | warm | 1/1 | 9.4 | 12.92 | 33.87 |  | 4.97 | 924.3 | 0.19 | 2.08 |
| 064cee604f | small | notes_show_anon | 50 | warm | 3/3 | 6.08 | 8.92 | 31.12 | 8.9〜11.9 | 2.59 | 922.9 | 0.13 | 2.06 |
| 064cee604f | small | notes_show_anon | 100 | warm | 1/1 | 4.32 | 6.64 | 33.9 |  | 1.74 | 928.6 | 0.09 | 2.05 |
| 064cee604f | small | notifications_auth | 25 | warm | 1/1 | 2.45 | 5.13 | 17.2 |  | 3.14 | 897.7 | 0 | 0.02 |
| 064cee604f | small | users_show_anon | 25 | warm | 1/1 | 6.98 | 10.34 | 20.16 |  | 4.14 | 922.9 | 0.14 | 3.12 |
| 064cee604f | small | users_show_anon | 50 | warm | 3/3 | 4.01 | 6.55 | 13.71 | 6.4〜6.6 | 2.41 | 921.3 | 0.08 | 3.01 |
| 064cee604f | small | users_show_anon | 100 | warm | 1/1 | 2.55 | 4.67 | 101.5 |  | 1.6 | 923 | 0.06 | 3 |

「採用/計測」は、疑わしい計測を除いて中央値に使った本数と、測った本数。`emojis_anon` 100rps は build と重なった時間帯の計測で、疑わしい計測として除かれている（測り直していない）。

### 4.3 web が 1コアに張り付いて要求が詰まる現象（原因特定済み・未修正）

4.1 の `i_auth` 25rps と、4.2 の `htl_auth`・`mix` で起きた。どれも同じ形をしている。

- web コンテナの CPU が 1.00 コア前後に数十秒張り付く。DB と Redis の CPU はほぼ 0 のまま。
- web のメモリ（cgroup の anon）が増えては減るのを繰り返す。
- 要求は詰まり、p50 は数ms のまま p90 以上が数十秒になる。web のログでは TypeORM が「query is slow: execution time: 30432」と出すが、`pg_stat_statements` では同じ文の実行時間は短い。TypeORM の計測にイベントループの停止時間が含まれているためで、止まっているのは Node のプロセスである。

既定の設定では、HTTP は master プロセスがすべて受け、worker プロセスはジョブキューだけを処理する（[master.ts](../../../packages/backend/src/boot/master.ts)、[worker.ts](../../../packages/backend/src/boot/worker.ts)）。計測中の master の最大 RSS は 835MB で、V8 のヒープ上限は1プロセス 1,120MB だった。

**GC が原因という仮説は、2026-11-25 の確認で否定された。** web を `--trace-gc` 付きで起動し（[compose.gc.yml](../../../packages/backend/test-baseline/compose.gc.yml)、集計は [gc-report.mjs](../../../packages/backend/test-baseline/gc-report.mjs)）、`htl_auth` を 50rps で15分流した。

- master のヒープ（GC 後の使用量）は 250〜394MB で、上限の 1,120MB に近づかなかった。15分で mark-compact は43回、GC の停止の合計は 8.9秒（全体の約1%）、1回の最長は 110ms。GC 以外に使えた時間の割合（mu）は最低でも 0.965。
- この間も、短い張り付きは起きた。1秒ごとの web の CPU は大半が 0.2〜0.3 コアだが、合計約36秒は 0.9〜1.5 コアに上がり、そのとき要求が詰まった（p99 932ms、最大 4.5秒、取りこぼし157）。数十秒続く張り付きは、この15分では再現しなかった。
- master の RSS は 680MB で、ヒープ（最大 394MB）との差の約300MB はヒープの外（Buffer、ネイティブのメモリなど）にある。

したがって、張り付いている間に master が使っている CPU は GC ではなく、JavaScript の処理（定期処理か、一部の要求の処理）である。何がそれを使っているかは、CPU プロファイルで確かめる必要がある。

**起動したばかりのプロセスでは再現しなかった（2026-11-25）。** web を再起動し、インスペクタ経由で master の CPU プロファイルを取りながら（[compose.prof.yml](../../../packages/backend/test-baseline/compose.prof.yml)、[prof-capture.mjs](../../../packages/backend/test-baseline/prof-capture.mjs)、集計は [prof-report.mjs](../../../packages/backend/test-baseline/prof-report.mjs)）、`htl_auth` を 50rps で10分流した。CPU を85%以上使い切った秒は1秒もなく、p99 は 85ms、取りこぼしは0だった。これまでに張り付きが出たのは、どれも web を再起動せずに何本も計測を続けた後のプロセスである（大きな張り付きは約20本の後、15分の計測の短い張り付きは約5本の後）。プロセスが長く動いて何かが溜まることが条件になっている可能性が高い。

あわせて分かったこと:

- `--cpu-prof` は終了時にしか書かない。10分の負荷の後、master は SIGTERM を受けても60秒以内に終了処理を終えず、強制終了された（起動直後に止めたときは1秒以内に終わった）。長く動いた後の終了処理の遅れは、§9 の切り戻し（旧版での再開15分以内）に関わるので、別に調べる。

**原因: チャートの保存（2026-11-25 の soak で特定）。** web を再起動せずに全シナリオを3周（約75分）流し、master の CPU プロファイルを10分ごとに取った（[soak.sh](../../../packages/backend/test-baseline/soak.sh)）。3周目の `meta_anon`（p99 19.8秒、取りこぼし810）と `htl_auth` で張り付きが再現した。`meta_anon` の張り付いた20秒間、master の CPU の 95.4% は [chart/core.ts](../../../packages/backend/src/core/chart/core.ts) の `saveBuffer` の中の `update` で、その 99.5% が次の1行だった。

```ts
(finalDiffs[k] as string[]) = (finalDiffs[k] as string[]).concat(v);
```

- 認証付きのタイムライン（`notes/timeline`・`local-timeline`・`hybrid-timeline` など）は、要求ごとに `activeUsersChart.read(me)` を呼び、利用者のIDを1件ずつバッファに積む（`read` と `registeredWithin*` の配列。重複を除かない）。
- バッファは20分ごとに保存される（[ChartManagementService.ts](../../../packages/backend/src/core/chart/ChartManagementService.ts)）。保存の `update` は、積まれた件数だけ `concat` で配列を作り直すので、件数の2乗に比例する。手元のベンチマークでは、5,000件 40ms、10,000件 143ms、20,000件 649ms、40,000件 4.3秒（4キー分）。
- この処理は同期的で、HTTP を受ける master のイベントループを止める。web のログの「activeUsers」の保存の開始から「Updated」までは、10分の `htl_auth` 50rps（約31,000要求）の後で **4分31秒**、soak の各周の後で 15〜22秒だった。認証付きのタイムラインの要求がなかった20分間は「Write skipped」で、張り付きは起きない。
- これまでの張り付きは、どれも20分ごとの保存の時刻と重なっていた。シナリオそのもの（`meta_anon` など）とは関係がない。起動直後の10分の計測で再現しなかったのは、計測の区間に保存の時刻が入らなかったためで、プロセスが長く動いたことは条件ではなかった。
- 終了処理の遅れも同じ原因である。終了時の `dispose()` はすべてのチャートを保存するので、10分の負荷の直後は保存に数分かかり、60秒で強制終了された。**このとき、バッファにあったチャートのデータは失われる。**

影響と扱い:

- 本番でも、20分間の認証付きタイムラインの要求の数が数万になれば、HTTP を受けるプロセスが数十秒〜数分止まる。本番のログで「activeUsers」の保存の開始（前の行の時刻）から「Updated」までの時間を見れば、実際に起きているかが分かる。
- 修正（重複を `Set` で除きながら集計し、件数に比例する処理にする）は Rust 移行とは別の不具合修正として扱う。修正の前後で、Node 版の基準値（特に p99）が変わる。基準値は修正後の版で取り直す。
- 修正までの計測では、張り付きの印が付いた計測を中央値から除く（§4.2 の方法のまま）。20分ごとの保存に重なった計測は、張り付きの検出で除かれる。

### 4.4 master の CPU の内訳（`htl_auth` 50rps、10分、起動直後のプロセス）

| 分類 | 割合 |
| --- | ---: |
| TypeORM（クエリの組み立て、結果のエンティティへの変換） | 38.8% |
| Node の内部・ネイティブ（I/O、文字列の変換など） | 21.3% |
| pg ドライバ（結果の行の解析） | 20.0% |
| Engawa のコード | 8.4% |
| GC | 7.4% |
| Fastify | 2.3% |
| その他の依存 | 1.2% |
| Redis クライアント | 0.6% |

idle を除いたサンプルでの割合。**Redis が空で DB へのフォールバックの経路を通った計測である（§4 冒頭の注意）。** `htl_auth` は1要求で約13文の SQL を実行し、master の CPU の約6割が TypeORM と pg ドライバで使われている。Engawa 自身のコードは1割に満たない。関数単位で多いのは pg の `parseRow`（10.2%）、TypeORM の `transformColumns`・`transformRawResultsGroup`（合わせて10.5%）、`replacePropertyNamesForTheWholeQuery`（3.7%）。Rust 版で同じ要求を処理するとき、改善が見込めるのは主にこの部分である（言語よりも、ORM を通さずに必要な列だけを読むかどうかの影響が大きい可能性がある。移行計画 §1 の「既存実装の改善案とも比較する」に当たる）。

この現象は、Rust 移行の比較の前に原因を確かめる。HTTP を1プロセスで受けている以上、そのプロセスを数秒止める処理は、どの入口の応答時間にも出る。Rust 版と比べるとき、この張り付きが Node 版の p99 を決めている可能性がある。

## 5. 未確定と次の作業

1. **本番のアクセスログを集計する。** `analyze-access-log.mjs` に数日分（平日と休日を含む）を通し、入口ごとの割合・応答時間・1分単位のピークを得る。出力の `weights.json` を mix シナリオの重みにし、ピークの到着率を計測の到着率に使う。ログの形式が combined に `$request_time` を足したものでなければ、`--format json` を使うか正規表現を足す。
2. **規模を本番に合わせる。** §3.2。
3. **SLOを決める。** 1の本番の p95・p99 を出発点に、入口のグループ（匿名参照・認証付き参照・書き込み・連合）ごとに値と観測期間を決める。移行計画 §8.3 の「既存SLO内」はこの値を指す。
4. **§4.3 のチャート保存の不具合を直し、基準値を取り直す。** 修正は別の PR。修正した版で §4.2 の計測をやり直す。本番のログでも、保存にかかっている時間を確かめる。あわせて、計測ごとに web を再起動するかどうかを決める（再起動すれば各計測の条件はそろうが、長く動かしたときの劣化は別の試験で測る必要がある）。
5. **RUST-06 の比較の手順を決める。** 同じスナップショットで、Node版と Rust版の `emojis_anon` を同じ到着率で測る。→ §6 に書いた（2026-11-29）。

## 6. Rust 版との比較手順（RUST-06 以降）

計画 §8.3 の条件（同一 CPU・メモリ上限、同一データ量・要求分布・DB 条件、warm / cold を分ける）で、同じシナリオを Rust 版に流し、§2 の表の指標を比べる。RUST-06 の `GET /api/emojis` の対象シナリオは `emojis_anon`。

### 6.1 仕組み

- [compose.rust.yml](../../../packages/backend/test-baseline/compose.rust.yml) は compose.yml の `web` サービスを engawa-backend（packages/backend-rs）に差し替える上書き。CPU・メモリの上限、ポート、db・redis への依存、baseline ネットワーク（k6 の送り先 `http://web:3000` と `engawa.baseline.test` のエイリアス）、`./config` のマウントは compose.yml の値をそのまま継承するので、§3.1 の条件は自動的にそろう。イメージは compose が `dockerfile_inline` で `packages/` を context にして作る（`engawa-backend-baseline:local`。backend-rs が `backend/config.schema.json` を `include_str!` するため、相対位置を保つ context が要る）。
- `run.sh` は `BASELINE_COMPOSE_FILES=compose.rust.yml` を渡すと compose に上書きを重ねる。`BASELINE_TARGET=rust` をいっしょに付けると、結果ファイル名に `-rust` が付き、`.env` に `target` と、実際に動いていた web のイメージ名（`imageName`）が残る。`summarize.mjs` の中央値は `imageName` でも集計を分けるので、同じ条件の Node 版と Rust 版が同じ行に混ざらない。
- スナップショットは両実装で共通。seed は公開APIで投入するので Node 版でしかできない。測る直前に `restore` で、両実装とも同じ `snapshots/<規模>` に戻す。
- 設定ファイルは Node 版と同じ `./config/default.yml`（コンテナ内 `/cherrypick/.config/default.yml`）。`trustProxy`・`clusterLimit` など Rust 版が未対応のキーは起動時に警告が出るが止まらない（`CHERRYPICK_CONFIG_VALIDATION` の既定 warn）。
- `wait_healthy`（`/healthz`）、cold の再起動、sampler、`.procs.tsv`、`.web.log`、`pg_stat_statements` の集計は、サービス名が `web` のままなのでそのまま使える。`.web.log` は JSON 形式の構造化ログになる。
- 並べて同時に動かす方式は取らない。同じ db・redis・CPU を共有するため、同時起動は片方の条件を変えてしまう。restore → 片実装の計測 → restore → もう片方、の順に逐次で行う。

### 6.2 手順

前提: `./run.sh seed small`（上書きなし）が済んでいて、`snapshots/small.*` がある。`.env` の上限は両実装で同じものを使う（変えない）。

```sh
cd packages/backend/test-baseline

# 1. Rust 版のイメージを作る（初回は Rust の依存のビルドが入る）
docker compose -f compose.yml -f compose.rust.yml build web

# 2. Rust 版: スナップショットを戻し、web を engawa-backend で起動して測る
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh restore small
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh measure emojis_anon 50 60s warm   # 計3回
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh measure emojis_anon 25 60s warm
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh measure emojis_anon 100 60s warm
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh measure emojis_anon 50 60s cold   # 計3回

# 3. Node 版（基準値）: 上書きを付けず、同じスナップショットから戻して同じことを測る
./run.sh restore small
./run.sh measure emojis_anon 50 60s warm   # 計3回
./run.sh measure emojis_anon 25 60s warm
./run.sh measure emojis_anon 100 60s warm
./run.sh measure emojis_anon 50 60s cold   # 計3回

# 4. まとめ。imageName の違う行どうしを見比べる
node summarize.mjs --table results   # results/summary.md（中央値）と runs.md（1回ずつ）
```

基準値を §4.2 の既存の値から流用するのではなく、比較の直前に同じマシンで Node 版も測り直す（環境差・時差を消すため。matrix と同じく main rate の 50rps は3回、他の到着率は1回でよい）。`.env` の `imageName` で、各計測がどちらの実装のものかを確認する。

### 6.3 比べる指標

| 指標 | Node 版 | Rust 版 |
| --- | --- | --- |
| web CPU ms/要求 | web コンテナの CPU 時間 − 待機分 ÷ 成功要求 | 同じ（cgroup の取り方は変わらない） |
| Engawa RSS | `Engawa (master)` + `Engawa (worker)` の RSS | `engawa-backend` 1プロセスの RSS |
| web anon 最大 | コンテナ全体（`pnpm run` 起動ラッパー約250MiB を含む） | コンテナ全体（実質 `engawa-backend` のみ） |
| DB 実行ms/要求 | `pg_stat_statements` 上位40文 ÷ 成功要求 | 同じ（SQLx の文も同じ集計に入る） |
| p50・p95・p99・失敗率・取りこぼし | k6 | 同じ |

- RSS の比較は **Engawa RSS**（サーバーのプロセスだけ）で行う。`web anon 最大` はコンテナ全体なので、Node 版では `pnpm run` の起動ラッパー約250MiB が含まれる。ラッパーは Node 版の配布方法の費用として `web anon 最大` の列で併記し、Engawa RSS の比較には混ぜない。Rust 版にはラッパーがないため、`web anon 最大` どうしの比較はこの分だけ Rust 側に有利に見える。
- CPU も `web CPU ms/要求` はコンテナ全体（Node 版は master＋worker＋ラッパー）の値。ラッパーは起動を中継するだけでほぼ CPU を使わないので実害は小さいが、気になるときは `.procs.tsv` と `.samples.tsv` で内訳を確かめる。
- DB 実行ms/要求は文の形が実装ごとに違う（TypeORM と SQLx）が、`pg_stat_statements` の集計は文ごとの実行時間なのでそのまま比べられる。差が出たら `.pgss.tsv` で文の内容を見る。
- Rust 版にはこの段階ではレート制限が無い。k6 が送る `X-Forwarded-For` の分散は Node 版のレート制限対策なので、Rust 版では無関係（送っていても害はない）。逆に、Node 版でレート制限にかかるような到着率は、片方だけ 429 になるので比較に使えない。

### 6.4 判定の注意

- **macOS の Docker Desktop では同じ条件でも p95・p99 が数倍ぶれる**（§4.1）。比較に使う値は同じ条件を3回以上測った中央値にする。両実装とも同じマシンで、間をあけずに実行する。
- **疑わしい計測は中央値から除く**（web が1コアに10秒以上張り付き・取りこぼし/失敗が1%超。`suspect` が付き `summary.md` でも除かれる）。張り付きの検出は CPU 使用率だけを見ているので、Rust 版で負荷に応じて正しく1コアを使い切った計測にも印が付くことがある。除く前に p99・取りこぼしと `.web.log` / `.samples.tsv` を見て、応答が止まる「張り付き」（CPU は1コアのまま応答が数秒〜数十秒遅れる）か、実際の飽和かを区別する。
- **cold の CPU は計測後の待機区間を差し引く**（§4.1 の「cold の CPU が小さすぎる」問題の修正済み。計測前の待機区間には起動処理が入るため）。Rust 版は起動処理が軽いので cold の CPU は warm に近い値になるはずで、大きく違う場合は差し引き方を疑う。
- **§4.3 のチャート保存による張り付きは Node 版の現象。** `emojis_anon` 単体では activeUsersChart のバッファは増えないが、同じ web プロセスで認証付きタイムラインの計測を先に流していると、20分ごとの保存に重なることがある。Node 側の p99 がこれに支配されている場合は、修正版で取り直した基準値を使う（§5-4）。
- **到着率が上がるほど web CPU ms/要求が下がる傾向がある**（§4.1）。CPU の比較も同じ到着率どうしで行う。
- **RUST-06 時点の Rust 版は `/api/emojis` 以外の `/api/*` を 404 で返す。** `emojis_anon` 以外のシナリオ（`mix` を含む）は全失敗で比較にならない。比較は対象エンドポイントの実装ごとに行う。
- 結果を残すときは、§4 と同じく環境（コミット・規模・ホスト・Docker Desktop の割当）と日付を添える。`.env` にも入っているが、表に転記するときは `imageName` も併記する。

### 6.5 動作確認（/api/ping）

比較の前に、`ping` シナリオで環境が Rust 版でも通ることを一度確かめる（数値は参考で、比較には使わない）。

```sh
# 最小の fixture でよい（ping は fixture の中身を参照しない。seed 済みならこの3行は飛ばす）
mkdir -p fixture
[ -f fixture/fixture.json ] || echo '{"users":[]}' > fixture/fixture.json
[ -f fixture/scale ] || echo unknown > fixture/scale

docker compose -f compose.yml -f compose.rust.yml up -d db redis
docker compose -f compose.yml -f compose.rust.yml up -d web
docker exec "$(docker compose -f compose.yml -f compose.rust.yml ps -q db)" \
  psql -U engawa -d engawa -qc 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'

# 先に直接 pong を確かめる（{"pong": ...} が返ればサーバー自体は通っている）
curl -s -X POST -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:${BASELINE_WEB_PORT:-61900}/api/ping"

# 計測パイプライン全体を通す
BASELINE_COMPOSE_FILES=compose.rust.yml BASELINE_TARGET=rust ./run.sh measure ping 10 30s warm
```

`results/*-ping-10rps-warm-rust.*` ができ、`pong` が返っていれば、イメージのビルド・設定・依存への接続・k6・sampler・集計まで全部通っている。

**実行結果（2026-11-29）**: 上の手順のとおりに通った。macOS の Docker Desktop、Rust 版は `rust:1.100.0-bookworm` でビルドした `engawa-backend-baseline:local`、DB は空（`restore` していない）。

- `POST /api/ping` は `{"pong": ...}` 200、`/healthz` は 200。起動ログに `trustProxy`・`clusterLimit` などの未対応キーの警告が出たが止まらなかった
- `./run.sh measure ping 10 30s warm` は 301 要求、失敗0、取りこぼし0。p95 1.81ms、p99 2.85ms、web CPU 0.646 ms/要求、Engawa RSS 12.4MiB（数値は参考で、比較には使わない）
- `.env` に `target=rust` と `imageName=engawa-backend-baseline:local` が残り、`.procs.tsv` には `engawa-backend` の1プロセスだけが出た

初回はイメージのビルドが通らなかった。ビルドの作業ディレクトリが `/src/backend-rs` なので、成果物は `/src/backend-rs/target/release/` にできるが、`/src/target/release/` からコピーしていた。直してある。
