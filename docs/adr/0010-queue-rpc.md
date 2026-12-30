# ADR-0010: 移行済みジョブ処理への内部RPCと、BullMQ版間互換の検証

- 状態: 提案
- 作成日: 2026-11-29
- 更新: 2026-12-06（c17: 3つの版のLuaスクリプトの差分）、2026-12-09（c18: `bullmq-official`とNode 5.61.0の相互運用の実機確認、並列128での内部RPCの往復の費用）
- 関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §5.1・§5.3・§9・§12（RUST-08）、[ADR-0005](0005-redis-client.md)、[ADR-0006](0006-job-queue.md)、[ADR-0009](0009-rust-05-library-selection.md)、PoC [packages/backend-rs/poc-queue](../../packages/backend-rs/poc-queue/README.md)

## 背景

[ADR-0006](0006-job-queue.md)の決定案は「フェーズ4まではNode.js / BullMQがキューを管理し、移行済みのジョブ処理はNode.js版のworkerが内部RPCでRust版を呼ぶ。Rust版のジョブ登録はoutbox経由」だった。このADRは、その方式の成立条件をRUST-08(1/3)で検証した記録と、フェーズ5でRustがキューを直接扱う場合（`bullmq-official`）の検証項目の整理である。

現行の事実（この作業ツリーで確認したもの）。

- `bullmq`は5.61.0（`packages/backend/package.json`、pnpm-lock.yaml）。キュー11種、processor 39ファイル、cron系の定期ジョブ14（`REPEATABLE_SYSTEM_JOB_DEF`、棚卸しのqueue-jobs.csvは11＋後続追加）。
- 定期ジョブは`upsertJobScheduler`/`getJobSchedulers`/`removeJobScheduler`だけを使い、旧形式の`repeat`APIは使っていない（[QueueService.ts](../../packages/backend/src/core/QueueService.ts)）。旧形式のスケジューラーを消す`shouldRemoveJobScheduler`がある。
- Worker側の設定は`baseWorkerOptions`＋キュー別の`concurrency`・`limiter`・`settings.backoffStrategy`（`httpRelatedBackoff`はJS関数）。`lockDuration`・`stalledInterval`・`maxStalledCount`の上書きはなく、BullMQの既定を使う（grepで確認）。
- `job.moveToDelayed(timestamp, token)`を予約系の2プロセッサ（PostScheduledNote、ScheduledNoteDelete）が使う。
- 管理系は`queue.clean`、`promoteJobs`、`getJob`/`getJobs`/`getJobLogs`/`getJobCounts`、`job.retry`/`promote`/`remove`、`queue.remove`、`getMetrics`、`isPaused`を使う（`admin/queue/*`系）。
- 停止時は`QueueProcessorService.stop()`が全workerの`close()`を待つ。

npmの最新は6.x系（ADR-0006時点で6.7.6）。公式のv6リリース説明は「Redisデータ構造に破壊的変更はなく、v5と100%後方互換（deprecatedのrepeatable jobsを除く）」と述べている（PR #4252）。ただしv6はlegacy repeatable jobのデータを見つけるとエラーを出す。現行コードは旧`repeat`APIを使っていないため、この点での障壁は小さい。

## 検証の実施状況

PoCは`packages/backend-rs/poc-queue`に作成した（Node.js製のBullMQ Workerが、Unix socket上のHTTP/JSONでRust製のジョブ処理を呼ぶ構成。シナリオS1〜S5は同ディレクトリのREADME）。

S1〜S5 は 2026-11-29 に実行した（結果は「PoCの実測」）。2026-12-09 に、Rust側の完了待ちをポーリングから通知に直して S1〜S5 を流し直した（同じ節の追記）。並列128での往復の費用と、`bullmq-official`との相互運用の実機確認は 2026-12-09 に行った（「並列128での往復の費用」「相互運用の実機確認」）。以降の「資料で確認したこと」は公式資料と現行コードの確認に基づく。

## 成立条件の検証（ADR-0006「採用前に検証すること」の前半5項目）

### 1. RPCのタイムアウトと再試行・冪等性

資料で確認したこと。

- processorが投げた例外はジョブの失敗として記録され、`attempts`とbackoffに従って再試行される。再試行しない失敗は`UnrecoverableError`（現行コードも同じ対応付け。queue-jobs.md「処理結果」）。
- BullMQ公式は「再試行しても最終状態が変わらないジョブ設計」（冪等ジョブ）を推奨している。
- 「切断後もサーバー側の処理が続く」ことはHTTPの性質ではなく、サーバーの書き方の要件である。axum/hyperは接続が切れるとハンドラのfutureをdropするので、ハンドラ内で処理をawaitすると切断と同時に止まる。**処理本体をリクエストから切り離す**（`tokio::spawn`でdetachedにし、ハンドラは完了だけを待つ）ことで初めて成立する。PoCもこの構成にした（poc-queue/rust-worker/src/main.rs）。

成立条件。

- 移行済みジョブ処理は**operation IDで冪等**にする。RPCタイムアウト→BullMQ再試行で、同じ処理が二重に走りうる。Rust側はoperation IDごとの処理状態を持ち、再呼び出しは「実行中なら完了を待つ（attach）」「完了済みなら結果を返す」にする。
- Rust側はジョブ処理を**リクエストのライフサイクルから切り離す**（detached task）。クライアント切断でハンドラがdropされても、処理が完了まで継続してoperation IDの状態を更新することが前提。
- あるいは、失敗したら`GET /operations/{id}`で結果を照会して回復する（計画§9「書き込みの自動fallbackは行わず、operation IDで結果を照会して回復する」と同じ考え方）。BullMQの再試行で結果照会→既完了ならジョブ完了、未完了なら再試行。

PoCの実測: S2a（冪等でないと再試行が二重実行になる。executions=3）、S2b（operation ID の照合で executions=1）。

### 2. 処理時間とロック更新

資料で確認したこと（確認日2026-11-29、出典参照）。

- BullMQ 5系の既定: `lockDuration` 30000ms、`lockRenewTime`はlockDurationの半分（15000ms）、`stalledInterval` 30000ms、`maxStalledCount` 1。現行コードに上書きはない。
- ロックの更新は、processorの実行を待つ間もworkerが自動で行う（`skipLockRenewal`既定false）。公式のstalled説明が原因として挙げるのは「イベントループを長時間占有するCPU処理」であり、**ネットワークの待機（RPCのawait）はロック更新を妨げない**。
- 「stalled」という状態はなく、ジョブがactive→waitに戻されたときのイベントだけがある。`maxStalledCount`を超えるとfailedにされる（"job stalled more than allowable limit"）。

成立条件。

- Node側processorは、RPCを`await`する形にして**イベントループを占有しない**。大きなpayloadの同期処理（巨大なJSONのparse/stringify等）がlockRenewTimeを超えるとstalled化し得る。
- 処理時間がlockDurationを超えてもよい（更新が続く限り）。ただしstalledで2回回収されるとfailedになる（既定1）。長時間ジョブ（インポート・エクスポート・deleteAccount等）は、再起動・障害でstalledを1回消費しやすいので、失敗後の再駆動（reconcile系ジョブ、管理画面のretry）を前提にする。

PoCの実測: S3（work 12s > lockDuration 5s で stalled は0回、ロックの TTL は更新され続けた）。

### 3. 停止時の待機

資料で確認したこと。

- `worker.close()`は実行中ジョブの終了を待つ。組み込みのタイムアウトはなく、`close(force=true)`で待たない（v6 APIリファレンス・graceful shutdownの公式ページ）。
- 現行の`QueueProcessorService`はアプリのshutdownで全workerの`close()`を呼ぶので、RPCが返らないと停止も終わらない。

成立条件。

- 内部RPCには**必ず期限（deadline）**を付ける。期限切れで呼び出しを中断してもRust側処理は継続するため、ジョブは失敗→再試行となり、operation IDの冪等性に依存する。
- 停止を確実にするには、processorがshutdown時に呼び出しを中断できること（AbortSignal相当）。中断した場合もRust側処理は続くので、再起動後はstalled回収→operation ID照合で結論を得る。
- `worker.close(force)`の即時中断は、中断したジョブがstalledとして他のworkerに回収されることの確認が要る（PoCのS5と同じ検証）。

PoCの実測: S4（`close()` は残りの処理時間と同じ約6秒待って返った）。

### 4. workerプロセスの死亡とstalled回収

資料で確認したこと。

- プロセスが死んでロック更新が止まると、別のworkerのstalledチェック（stalledIntervalごと）がロック期限切れのジョブをwaitへ戻す。`maxStalledCount`既定1を超えるとfailed。
- BullMQ 2.0以降、stalled回収にQueueSchedulerは要らない（worker自身が担う）。

成立条件。

- stalled回収後の再実行も「RPCタイムアウトと同じ」冪等性要件に載る。
- `maxStalledCount` 1のままだと、2回のstalledでジョブがfailedになる。予約系（postScheduledNote・scheduledNoteDelete）のような、遅い時刻まで残すジョブは現行もreconcileジョブで拾う設計になっているので、同じ考え方をRust移行済みジョブでも維持する。

PoCの実測: S5（SIGKILL の約6秒後に別の worker が stalled として回収し、実行中の operation に attach して executions=1 で完了）。

### 5. 並列度と負荷

資料で確認したこと。

- 現行の`concurrency`はdeliver=128（既定値）、inbox=16、userWebhook=64、systemWebhook=16、relationship=16、objectStorage=16、ほかはBullMQ既定（1）。`limiter`（レート制限）もキュー別に設定済み。
- ADR-0006「影響」に同旨: 短く数の多いジョブ（deliver）ではRPC往復が支配的になり得る。

成立条件。

- Nodeのconcurrency×同時RPC数が、Rust側の受入上限を超えないこと。Rust側に処理件数上限（セマフォ）と、超過時の再試行可能な失敗（429等→`retry`相当）を置く。
- RPC往復コストはS1で実測して、移すジョブ種別をRUST-02の計測と突き合わせて選ぶ。

PoCの実測: S1（1件・1回で上乗せ約32ms。大半はPoCの完了待ちのポーリングで、直したあとは14ms）。並列128では、work 0ms のとき RPC 1回の往復が p50 2.8〜3.4ms・p99 5.1〜9.9ms、処理時間の上乗せは平均で約1.4〜2.1ms（work 0ms）・約1.4〜3.8ms（work 50ms）。スループットは並列128・work 0msで毎秒約1.3万〜1.6万件（「並列128での往復の費用」）。

### 6. outboxの中継

このカード（RUST-08 1/3）では方式の確認まで。outbox自体のADR・fixtureは同カードの後続（2/3・3/3）で扱う。

## PoCの実測（2026-11-29）

環境: macOS（Apple Silicon）、Node.js 26.12.1、`bullmq` 5.61.0、Redis 7（`packages/backend/test/compose.yml` の `redistest`）、Rust 1.100.0（`rust-worker` を `--release` でビルド）。ワーカー設定は README のとおり縮めた値（lockDuration 5000ms、stalledInterval 3000ms、maxStalledCount 1）。1回だけの実行で、ばらつきは測っていない。

| ID | 結果 | 実測 |
| --- | --- | --- |
| S1 | OK | work 500ms に対してジョブの処理時間 532ms。RPCを含む上乗せは約32ms（Unix socket上のHTTP/JSONの往復に、BullMQのジョブ処理の費用を含む） |
| S2a | OK（二重実行を確認） | dedupなし・timeout 1000ms・attempts 3。3回とも `rpc timeout` で失敗し、ジョブは failed。Rust側の実行は3回（executions=3）。冪等でない処理は再試行で二重に走ることを示した |
| S2b | OK | dedupあり。1回目が timeout で失敗し、約3.1秒後の2回目は完了済みの operation に当たって `alreadyDone` で即完了。実行は1回（executions=1） |
| S3 | OK | work 12000ms > lockDuration 5000ms でも stalled イベントは0回。ロックのTTLは約1秒ごとの観測で 2993〜4758ms の間を保ち、更新が続いた |
| S4 | OK | 実行開始の約2秒後に `worker.close()`。`close()` は約6035ms 待って返り、残りの処理時間（約6秒）と一致。ジョブは completed |
| S5 | OK | 処理中の worker プロセスを SIGKILL。約6.0秒後（lockDuration 5秒 + stalledInterval の周期）に別の worker が stalled として回収し、実行中の operation に attach して completed。実行は1回（executions=1） |

読み取れること:

- 成立条件のうち、ロック更新（S3）、停止時の待機（S4）、stalled 回収（S5）は、BullMQ 5.61.0 の既定の挙動のままで成り立つ。
- 冪等性は BullMQ では得られず、operation ID の照合が必須（S2a と S2b の差）。
- 往復の上乗せ（S1、約32ms）は 1件・1回の値で、deliver 級の同時実行（128）での値ではない。採否の判断には、並列での計測が別に要る。

追記（2026-12-09、c18）: PoC の rust-worker は、処理の完了を 50ms ごとのポーリングで待っていた（`wait_until_done`）。そのため、往復のたびに 0〜50ms の待ちが乗っていた。S1 の約32ms の大半は、この待ちと考えられる。完了を通知（`tokio::sync::Notify`）で待ち、取りこぼしに備えて 50ms ごとにも状態を見る形に直した。同じ環境で S1〜S5 を流し直すと、すべて OK だった。

| ID | 2026-12-09 の実測 |
| --- | --- |
| S1 | 処理時間 514ms（work 500ms）。上乗せ 14ms（1件目なので、接続の確立を含む） |
| S2a・S2b | executions=3 で failed、executions=1 で `alreadyDone`。前回と同じ |
| S3 | stalled 0回。前回と同じ |
| S4 | `close()` は 6016ms 待って返った。前回と同じ |
| S5 | SIGKILL の約6.0秒後に回収し、attach して completed。executions=1。前回と同じ |

## 並列128での往復の費用（c18、2026-12-09）

deliver と同じ並列128で、同じジョブを2通りで処理して比べた。local は Node の processor 内で `setTimeout(workMs)` を待つだけ。rpc は Unix socket 上の HTTP/JSON で rust-worker に同じ時間の処理を頼む。差を RPC の上乗せとみなす。手順は `packages/backend-rs/poc-queue/node/rpc-bench.mjs`。

環境: macOS（Darwin 27.2.0、Apple M2、8コア）、Node.js 26.12.1、`bullmq` 5.61.0、Redis 7（`redistest`）、rust-worker は `--release`、`POC_QUIET=1`（要求ごとのログと `executions.jsonl` への記録を止める）。同じマシンで RUST-02 の計測環境（`engawa-baseline-*`）も動いていて、開始時の load average は 9.67 だった。ほかの負荷の影響を受けた値として読む。

条件: 1回あたり 3000件を `addBulk` で先に入れ、`concurrency` 128 の worker を起動して全件が終わるまでを測った（`removeOnComplete: true`）。各条件5回。local と rpc は交互に流した。暖機の1回（500件）は数えていない。時間は processor の中で `performance.now()` で測った。

| 条件 | 回数 | スループット（件/秒） | 処理時間 p50（ms） | p95 | p99 | RPC 1回の往復 p50 / p99（ms） |
| --- | --- | --- | --- | --- | --- | --- |
| rpc、並列1、work 0ms（300件） | 5 | 274〜430 | 1.25〜1.50 | 1.43〜2.19 | 1.81〜4.06 | 1.25〜1.50 / 1.81〜4.06 |
| local、並列128、work 0ms | 5 | 14,066〜20,367 | 1.44〜1.51 | 2.34〜2.67 | 2.79〜4.93 | — |
| rpc、並列128、work 0ms | 5 | 12,871〜15,784 | 2.81〜3.40 | 4.47〜6.04 | 5.12〜9.86 | 2.81〜3.40 / 5.12〜9.86 |
| local、並列128、work 50ms | 5 | 1,926〜2,151 | 51.06〜51.66 | 54.53〜61.60 | 62.73〜95.23 | — |
| rpc、並列128、work 50ms | 5 | 1,845〜2,047 | 53.33〜55.10 | 60.23〜64.56 | 61.95〜77.34 | 53.33〜55.10 / 61.95〜77.34 |

同じ回の local と rpc の差（処理時間の平均）: work 0ms で 1.41〜2.05ms、work 50ms で 1.37〜3.84ms。失敗は全条件で0件。

読み取れること:

- 並列128でも、RPC 1回の上乗せは平均 1.4〜3.8ms。RPC 全体の p99 は、work 0ms で 10ms 未満（5.12〜9.86ms）、work 50ms で 61.95〜77.34ms（処理の 50ms を含む）。上乗せ分だけの p99 は測っていない（local と rpc で別のジョブを測ったので、ジョブごとの差は取れない）。2026-11-29 の S1 の約32ms は、PoC のポーリングの待ちによるもので、RPC の費用ではなかった。
- work 50ms では、スループットの差（1,845〜2,047件/秒 と 1,926〜2,151件/秒）は回ごとのぶれと同じくらいだった。処理に数十ms以上かかるジョブでは、往復の費用は効かない。
- work 0ms の並列128では、rpc のスループットは同じ回の local の約64〜112% だった。処理のほとんどない、短いジョブほど RPC の比率が上がる。それでも毎秒1万件を超えた。本番の deliver の件数（RUST-02 の本番ログは HTTP の要求だけで、ジョブの件数は数えていない）とは、まだ突き合わせていない。
- 測っていないもの: 「毎秒128件で投入し続けたときの投入から完了までの遅れ」、本番のマシン（Linux）での値、rust-worker を Docker のコンテナに入れたときの値、socket のファイル権限を本番と同じにしたときの値、RPC の接続数（Node の `http.globalAgent` の keepAlive をそのまま使った）。

## 将来: Rustがキューを直接扱う場合（`bullmq-official`）の検証項目

資料で確認したこと（確認日2026-11-29）。

- `bullmq-official`最新は1.5.2（2026-11-18公開。ADR-0006時点の1.5.1から更新）。MSRV 1.85、Redis 6.2+、Tokio。crates.ioでは`bullmq-official`名で、コード上は`bullmq`として使う。
- 公式の説明: 「ほかのSDKと同じLuaスクリプトとRedisデータ構造」「Node.js（他SDK）が登録したジョブをRust workerが処理でき、その逆もできる」「デプロイを言語混在にできる」。Luaスクリプトは`include_str!`でコンパイル時に埋め込む。
- v5→v6は「Redisデータ構造に破壊的変更なし」（PR #4252）。ただしv6はlegacy repeatableデータ検出でエラーになる。現行コードは`upsertJobScheduler`系だけを使っている。
- データ形式: `data`フィールドはJSON文字列、`opts`はmsgpack。`addJob`の引数もmsgpack配列（Python実装の`scripts.py`で確認）。Rust側は`job.data()`で`serde_json`相当を返す。
- metaキーの`version`フィールドは、Nodeがキュー作成時に`bullmq:<版>`を書く。**Rustクレートはmetaの`library`フィールドに`bullmq-official:0.1.0`（1.5.3でも固定値）を書く**（`queue.rs`の定数`BULLMQ_VERSION`）。2026-12-06にソースを読んだ結果、どちらのフィールドもLuaスクリプトとNodeのworkerは読まず、処理を拒む根拠にならない。`skipVersionCheck`はRedisサーバーの版の確認を省くオプションで、BullMQの版とは関係がない（2026-11-29の記述「v5.0.0以上であることの検証を回避」は誤りだったので直した。「3つの版のLuaスクリプトの差分」の条件5）。
- シャットダウンの差分: Node SDKの`close()`は実行中ジョブを無期限に待つが、**Rust SDKの`close(timeout_ms)`は期限切れで未完了の処理を中断する**（graceful shutdownの公式ページ）。停止手順の設計がSDK間で変わる。
- カスタムbackoff（`settings.backoffStrategy`）はJS関数で、失敗時にworker側が遅延を計算してRedisに書く。Rust workerでは同じ関数をRustで再実装する必要がある（`httpRelatedBackoff`を持つdeliver・inbox・webhook系で差が出ないか要検証）。
- ジョブデータの版: 処理側がpayloadの`v`を見て新旧を判別し、未知の版は`UnrecoverableError`相当にする仕組み（queue-jobs.md）を、Rust側でも同じ意味で持つ。

フェーズ5で実機（実際の`bullmq` 5.x/6.xと`bullmq-official`の固定版）で確かめる項目。

| 項目 | 確かめる内容 | 状態 |
| --- | --- | --- |
| enqueue | Nodeの`add`/`addBulk`（jobId、delay、attempts、custom backoff、removeOnComplete/Fail、priority）で登録したジョブをRust workerが処理・結果一致。逆方向（Rust add→Node worker処理）も | 一部確認（2026-12-09、c18）。jobId・delay・attempts・fixed backoff・`removeOnComplete: true` は4つの組み合わせ（投入 Node/Rust × 処理 Node/Rust）で一致。data・返り値は値が一致し、Rust を通るとオブジェクトの鍵の順序が変わる。`addBulk`・custom backoff・priority・`removeOnFail` は未確認 |
| claim | Node 5.61.0 workerがRust側で登録したキューをclaimするか。meta`version`/`library`の扱い | 確認（2026-12-09、c18）。Rust だけが作ったキュー（meta に `version` がなく `library` だけ）を、Node 5.61.0 の worker が `skipVersionCheck` なしで処理した。ただし Engawa の prefix（`<host>:queue:<name>`）は Rust の SDK が開けない（「相互運用の実機確認」の発見1） |
| lock更新 | Rust workerのlock更新周期と既定値。Node workerに対する見え方 | 未確認（Rust worker でロックの期間より長いジョブは流していない。stalled の試験で、Rust worker が持つロックが SIGKILL 後に切れて回収されることは見た） |
| stalled | Rust workerをkillしてNode workerがstalled回収するか（逆も）。`stc`カウントの扱い | 確認（2026-12-09、c18）。4つの組み合わせ（殺す側 × 回収する側）とも回収して完了した。回収後の `attemptsMade` は0のまま、完了時は `atm`=1・`ats`=2 で、SDK による差はない。`stc` は見ていない。Rust の worker は `WorkerEvent::Stalled` を出さない（発見2） |
| retry・backoff | `attempts`、fixed/exponential backoff、`settings.backoffStrategy`（JS関数）をRustで再実装したときの一致 | 一部確認（2026-12-09、c18）。`attempts` と fixed backoff、使い切ったときの failed と `failedReason`、`UnrecoverableError` 相当（Rust は `Error::Unrecoverable`）で再試行しないことは、4つの組み合わせで一致。exponential と custom backoff は未確認 |
| delayed | `delay`オプション、`job.moveToDelayed(token)`相当のRust APIの有無と互換 | 一部確認（2026-12-09、c18）。`delay` 1500ms のジョブは、4つの組み合わせとも1505〜1572ms後に処理された。`moveToDelayed` は未確認 |
| scheduler | `upsertJobScheduler`/`getJobSchedulers`/`removeJobScheduler`のキー体系。Nodeが登録した定期ジョブをRust workerが実行するか、二重登録にならないか | キー体系は同じ（2026-12-06、静的）。cronの計算ライブラリと`tz`の既定が違う（「3つの版のLuaスクリプトの差分」の条件3）。次回時刻の計算は、同じ`tz`を渡せば実用上そろう（2026-12-24、「定期ジョブの次回時刻の比較」）。スケジューラーを実際に動かした確認は未実行 |
| 失敗・完了の保持 | `removeOnComplete`/`removeOnFail`（`{age,count}`と`true`）の解釈の一致。`UnrecoverableError`相当の扱い | 一部確認（2026-12-09、c18）。`removeOnComplete: true` で消えたあと、同じ jobId を入れ直すともう一度処理される。消える前に同じ jobId を入れても1件にまとまる。4つの組み合わせで同じ。`{age,count}` と `removeOnFail` は未確認 |
| 管理API | `getJobCounts`/`getJobs`/`getJob`/`getJobLogs`/`clean`/`promoteJobs`/`job.retry`/`promote`/`remove`/`queue.remove(jobId)`/`getMetrics`/`isPaused`/`obliterate`の網羅。管理画面（`admin/queue/*`）とbull-board系の互換 | 未確認 |
| QueueEvents | 両SDKが同じevents streamを読み書きするか（完了・失敗・進捗イベントの混在観測） | 一部確認（2026-12-09、c18）。Rust の worker が回収したときも、events stream に `stalled` が書かれた。QueueEvents での混在の観測はしていない |
| limiter | キュー別のrate limit（`max`/`duration`）をRust workerが守るか | 未確認 |
| metrics | `metrics.maxDataPoints`の時系列データを両SDKが読めるか | 未確認 |
| 依存の固定 | `bullmq-official`の`redis`/`tokio`/`serde`完全一致指定が、`backend-rs`の`Cargo.lock`で解決できるか（ADR-0006の懸念。現行のbackend-rsはredis 1.8.1/tokio 1.54.1/serde 1.0.229と一致） | 確認（2026-12-09、c18）。1.5.4 は backend-rs の `Cargo.lock` に足せる（既存の版は変わらず、20個の追加だけ。redis 1.8.3・tokio 1.54.1・serde 1.0.229・serde_json 1.0.157 で一致）。ただし serde 1.0.229 は yank 済みで、lock なしでは解決できず、足したあとは `cargo update -p serde` が失敗する（発見3） |

計画§5.3「Redisのキーを推測して操作する独自互換実装は作らない」を前提に、上表は**実機で対象版を動かして確かめる**項目として維持する。確認日・版・結果は実施時に本ADRまたは後続ADRへ記録する。

## 3つの版のLuaスクリプトの差分（c17、2026-12-06）

フェーズ5でRustがキューを直接扱う前に、Node 5.61.0・Node 6.x・`bullmq-official`のLuaスクリプトを静的に読み比べた。実機では動かしていない。実機の相互運用はc18で確かめる。

### 読んだもの

2026-12-06 にパッケージを取得し、展開したファイルを読んだ。

| 対象 | 版 | 公開日 | 上流のコミット | 取得元・sha256 |
| --- | --- | --- | --- | --- |
| Node `bullmq`（現行） | 5.61.0 | 2025-10-06 | `d3fff80f7135251db65e22cba8852a5584030cb1`（npmの`gitHead`） | `npm pack bullmq@5.61.0`、`7337ee9a…e093` |
| Node `bullmq`（6.x系の最新） | 6.7.12 | 2026-12-03 | `9640692f4ac5ed805a6a31f297c19ac524ecdb1b`（npmの`gitHead`） | `npm pack bullmq@6.7.12`、`24a23748…0cfc` |
| `bullmq-official`（Rust） | 1.5.3 | 2026-12-02 | `f4c636cef9858165de11480542244e7c78baea27`（`.cargo_vcs_info.json`、`dirty: true`） | crates.ioの`.crate`、`18816f20…5eee`（crates.ioのchecksumと一致） |
| 参考: Node `bullmq` 5.x系の最新 | 5.81.6 | 2026-11-21 | `360b51c7f483b1f280b51d3566345b8658578381` | `npm pack bullmq@5.81.6`。下の「pause」の確認だけに使った |

比べ方:

- Nodeは`dist/cjs/commands/*.lua`（`@include`を展開する前のもの）と、`dist/cjs/scripts/*.js`に埋め込まれた展開後のスクリプトの両方を読んだ。
- Rustは`src/commands/*.lua`（展開済み、`include_str!`で埋め込む）を読んだ。
- ADR-0006・本ADRの`bullmq-official`は、crates.ioの`bullmq-official`（上流`taskforcesh/bullmq`の`rust/`ディレクトリ）を指す。

### 結論

1. **`bullmq-official` 1.5.3のLuaスクリプト64本は、Node 6.7.12の展開後のスクリプト64本とバイト単位で同じ**。ファイル名とキーの数も同じ。Rustクレートは「Node 6.x系の最新と同じスクリプト」を持つ。Node 5.61.0とは同じではない。
2. Node 5.61.0とNode 6.7.12は、スクリプトの数が49本と64本で違う。差の多くは追加機能（relay 14本、deduplicationの拡張、flow）と、旧形式の定期ジョブ（`repeat` API）の削除である。
3. Redisのキー名（`<prefix>:<queue>:wait`など19種）、ジョブのhashの主なフィールド、ロックのキーと更新の手順は、3つの版で同じ。
4. **キーの使い方で1点だけ、意味の変わる差がある。一時停止（pause）中に、ジョブをどのリストに置くか**（下の「互換が崩れる条件」の1）。

### 差分の表

「v5」はNode 5.61.0、「v6」はNode 6.7.12、「Rust」は`bullmq-official` 1.5.3。RustのスクリプトはNode 6.7.12と同じなので、表のv6の列はRustにも当てはまる。

#### キーの構造

| 項目 | v5 | v6・Rust | 差の意味 |
| --- | --- | --- | --- |
| キュー単位のキー | `""`・`active`・`wait`・`waiting-children`・`paused`・`id`・`delayed`・`prioritized`・`stalled-check`・`completed`・`failed`・`stalled`・`repeat`・`limiter`・`meta`・`events`・`pc`・`marker`・`de` | 同じ19種（Node`queue-keys.js`、Rust`keys.rs`） | なし |
| ジョブのhash | `<prefix>:<queue>:<jobId>`。`name`・`data`（JSON）・`opts`（JSON。`storeJob`の`cjson.encode`）・`timestamp`・`delay`・`priority`・`atm`・`ats`・`stc`・`rjk`・`deid`・`defa`・`pb`など | 同じ | 追加の引数はmsgpackで、保存する`opts`はJSON。本ADRの「データ形式」の記述は、引数の形式としては正しい |
| optsの短縮名 | `de`・`fpof`・`cpof`・`idof`・`kl`・`rdof`。エンコード時に旧名`debounce`→`de`も受ける | v6は同じ6種で、`debounce`の受け付けをやめた。Rustは`fpof`・`cpof`・`idof`・`rdof`・`de`を書き、`kl`は書かない | Engawaはdeduplication・debounce・flow・keepLogsを使わない（`QueueService.ts`をgrep） |
| ロックのキー | `<jobKey>:lock`、値はworkerのtoken、`SET PX lockDuration` | 同じ | なし |
| 定期ジョブ | `repeat`（zset）と`repeat:<schedulerId>`（hash）。ジョブIDは`repeat:<schedulerId>:<millis>`。旧`repeat` API用の`addRepeatableJob`・`removeRepeatable`・`updateRepeatableJobMillis`がある | 同じキー。旧API用の3本はない。`nrjid`（前回ジョブに次のジョブIDを書くフィールド）を書かない | 下の「互換が崩れる条件」の4 |
| deduplication | `<prefix>:<queue>:de:<id>` | 同じキーに加えて、次のジョブを保留する`<prefix>:<queue>:dn:<id>`（hash）。`debounced`イベントを出さない | Engawaは使わない |
| relay | なし | `relay*`の14本（v6の新機能） | 既存のキューのキーには触れない |
| meta | `opts.maxLenEvents`、`version`（`bullmq:5.61.0`）、`paused`、`concurrency`、`max`・`duration` | Node v6は同じ（`version`は`bullmq:6.7.12`）。Rustは`version`を書かず、`library`に`bullmq-official:0.1.0`を書く（`queue.rs`の定数`BULLMQ_VERSION`。クレートの版1.5.3と一致しない） | 下の「互換が崩れる条件」の5 |

#### ジョブの状態遷移

| 遷移 | v5 | v6・Rust | 差の意味 |
| --- | --- | --- | --- |
| 登録（`addStandardJob`ほか） | 一時停止中は`paused`リストへ、そうでなければ`wait`へ（`getTargetQueueList`） | 一時停止中も`wait`へ置き、`meta.paused`の有無だけで取り出しを止める（`isQueuePausedOrMaxed`）。`paused`リストには新しく置かない | **意味が変わる** |
| pause | `wait`を`paused`へ`RENAME`し、`meta.paused=1` | `meta.paused=1`とmarkerの削除だけ。リストは動かさない | **意味が変わる** |
| resume | `paused`を`wait`へ`RENAME`（`wait`が既にあれば上書き） | 旧`paused`リストが残っていれば、`wait`が無いときは`RENAME`、あるときは7000件ずつ`wait`へ移し、残りの件数を返す。Node v6は0になるまで繰り返す。Rustの`resume()`は1回しか呼ばない | **意味が変わる** |
| wait/prioritized→active（`moveToActive`） | `wait`から`RPOPLPUSH`、無ければ`prioritized`から。トークンでロック | 同じ（取り出し処理を`fetchNextJob`にまとめた）。待ちの対象は常に`wait` | 一時停止の扱い以外は同じ |
| active→completed/failed（`moveToFinished`） | トークンを照合してから移す。次のジョブも続けて取る | 同じ。deduplicationの保留ジョブの再登録（`requeueDeduplicatedJob`）が増えた。`removeOnComplete/Fail`の`age`での削除は、1回に`keepJobs.limit`（既定1000）件まで | Engawaの`removeOnFail: {age, count}`は、件数が多いと1回で消し切らないことがある |
| active→delayed（`moveToDelayed`） | キー8個 | キー11個。移したあとに次のジョブも取れる（`fetchNext`） | 各SDKは自分のスクリプトを使うので衝突しない |
| stalled回収（`moveStalledJobsToWait`） | ロックが無いactiveを`wait`へ戻し、`stc`を増やす。上限を超えたら`defa`（遅延失敗の理由）を書き、次に取り出したworkerが失敗にする。定期ジョブかどうかは`opts.repeat`で判定 | 同じ流れ。定期ジョブかどうかは`rjk`と`repeat:<id>`のhashの有無で判定（キー9個） | 定期ジョブの判定が違う（「互換が崩れる条件」の4）。`defa`はv5・v6・Rustのworkerがどれも読む（Node`worker.js`、Rust`worker.rs`の`deferred_failure`） |
| retry・promote・changePriority・moveJobFromActiveToWait | 一時停止中は`paused`リストへ戻す | 常に`wait`へ戻す | 一時停止の扱いだけ違う |
| 定期ジョブの登録（`addJobScheduler`） | patternでジョブIDが衝突したら`-10`を返す。everyでは次の枠を1つだけ試す | patternで前回のジョブを消せたなら衝突してもスケジューラーを保存する。everyでは最大32枠先まで探す。`every`を変えたら起点を作り直す。offsetの計算を変えた | Engawaはpatternだけを使う |

#### ロックの扱い

| 項目 | v5 | v6・Rust | 差の意味 |
| --- | --- | --- | --- |
| 取得 | `moveToActive`で`SET <jobKey>:lock <token> PX lockDuration` | 同じ | なし |
| 更新（`extendLock`・`extendLocks`） | tokenが一致すれば`SET PX`して`stalled`集合から外す。一致しない・無いときは失敗として返す | 同じ（無い場合と不一致を分けて書いたが、結果は同じ）。`extendLock`はコメントの綴りの修正だけ | なし |
| 解放（`releaseLock`） | tokenが一致すれば消す | 同じ（コメントだけ違う） | なし |
| 既定値 | `lockDuration` 30000ms、更新はその半分、`stalledInterval` 30000ms、`maxStalledCount` 1 | Rustの`WorkerOptions::default()`も同じ値（`options.rs`） | なし |
| レート制限との関係 | 取り出すたびに`limiter`を増やす | `defa`のあるジョブ（失敗させるだけのジョブ）は数えない | 小さい |

### Rust側から同じキューを扱うと互換が崩れる条件

`bullmq-official` 1.5.3は、Node 6.7.12と同じスクリプトを使う。次の条件では、Node 5.61.0と同じキューを共有すると結果が変わる。各SDKは自分の版のスクリプトを`EVALSHA`で呼ぶので、スクリプトのキーの数が違うこと自体は衝突しない。崩れるのは、Redis上のデータの意味が違う場合である。

1. **一時停止（pause）を使う場合。混在中は使わない。**
   - Node 5.61.0は、一時停止中に登録したジョブや戻したジョブを`paused`リストへ置く。Rust（とNode 6.x）のworkerは`wait`しか見ないので、それらのジョブは再開されるまで処理されない。
   - Node 5.61.0の`resume`は`paused`を`wait`へ`RENAME`する。Rust・Node 6.xが一時停止中に`wait`へ置いたジョブがあると、**`wait`が上書きされ、そのジョブIDがリストから消える**（ジョブのhashだけが残る）。
   - Rustの`resume()`は、旧`paused`リストを1回あたり7000件までしか`wait`へ移さず、繰り返さない。
   - 現行のEngawaのコードは`isPaused()`を読むだけで、`pause`・`resume`を呼ばない（`QueueService.ts`・`admin/queue/*`をgrep）。運用で一時停止する手段（bull-board系の管理画面やredis-cli）を使う場合が該当する。5.x系の最新5.81.6も、v5と同じ`paused`リストの方式のまま。
2. **stalledの判定と回収を、別のSDKのworkerが行う場合。** 回収は`stalled`集合とロックだけを見るので、v5・v6・Rustのどれが回収しても`wait`へ戻る。上限を超えたジョブには`defa`が書かれ、どのworkerが取り出しても失敗になる。この点の静的な差は見つからなかった。ただし、`stc`・`atm`の数え方は実機で確かめていない（c18）。
3. **Node 5.61.0とRustの両方から`upsertJobScheduler`を呼ぶ場合。**
   - 次の実行時刻を計算するライブラリが違う。Nodeは`cron-parser`（5.61.0は`^4.9.0`、6.7.12は`5.10.7`）、Rustは`croner`（`job_scheduler.rs`の`next_cron_millis`）。秒の扱いやタイムゾーンの解釈が違うと、ジョブIDの`repeat:<id>:<millis>`がずれる。その場合、同じ時刻の実行が2つ登録されたり、互いに前回のジョブを置き換えたりしうる。
   - **`tz`を指定しないときの基準が違う。** Node 5.61.0は`cron-parser`の`parseExpression`に`tz`を渡さないので、プロセスのローカル時刻で解釈する（`repeat.js`）。Rustは`tz`が無ければUTCで解釈する。Engawaの`upsertJobScheduler`は`tz`を渡していない（`QueueService.ts`の`REPEATABLE_SYSTEM_JOB_DEF`）。サーバーのTZがUTC以外なら、`'0 0 * * *'`のようなジョブの実行時刻がNodeとRustでずれる。Rustに移すなら、`tz`を明示して両方で同じ値にする。
   - patternの衝突時の扱いが違う。v5は`-10`を返して登録をやめる。v6・Rustは前回のジョブを消せればスケジューラーを保存する。
   - スケジューラーを登録する側は、1つのSDKに限る。
4. **定期ジョブがstalledになった場合。** v5は`opts.repeat`で定期ジョブかどうかを判定し、v6・Rustは`rjk`と`repeat:<id>`のhashで判定する。Node 5.61.0とRustのスケジューラーは、どちらも`opts.repeat`と`rjk`を書く（Node`job-scheduler.js`、Rust`job_scheduler.rs`）。そのため、`upsertJobScheduler`で登録したジョブでは結果は同じになるはずである。`repeat:<id>`のhashを消したあとに残ったジョブだけ、v6・Rustは上限を超えたら失敗にし、v5は失敗にしない。v5は`nrjid`を前回のジョブに書くが、v6・Rustは書かず、読みもしない。
5. **metaで版を判別しようとする場合。** Nodeは`meta.version`に`bullmq:<版>`を書き、Rustは`meta.library`に`bullmq-official:0.1.0`（固定値）を書く。**v5・v6・RustのLuaスクリプトとNodeのworkerは、どちらのフィールドも読まない**（Luaは`grep`で0件。Nodeは`Queue#getVersion()`が`version`を返すだけ）。したがって、どちらかのSDKがキューを作ったことで、もう一方のworkerが処理を拒むことは静的には起きない。`skipVersionCheck`は**Redisサーバーの版**の確認を省くオプションで（Node`redis-connection.js`の`getRedisVersion`）、BullMQの版とは関係がない。本ADRの「`skipVersionCheck`はv5.0.0以上の検証を回避」という記述は誤りだった（下で直した）。
6. **custom backoffを使うジョブ。** 再試行の遅延はworkerが計算する。Engawaの`httpRelatedBackoff`（JS関数）と同じものを、Rust側で`BackoffStrategy::Custom`に渡す関数として実装しない限り、遅延が変わる。Luaの差ではないが、混在すると崩れる条件として記録する。
7. **`removeOnComplete`・`removeOnFail`の`age`で消す件数。** v6・Rustは1回の完了・失敗ごとに最大1000件しか消さない。v5は上限なく消す。混在中は、どのworkerが完了させたかで、消える量が変わる。最終的な状態は同じ。
8. **deduplication・flow・優先度・LIFOを使う場合。** v6でスクリプトが大きく変わった（`dn:`キー、`keepLastIfActive`、親子の依存の解放）。Engawaは現在これらを使わない（優先度とLIFOは`HttpRequestService.ts`の別の`lifo`で、BullMQではない）。使い始めるなら、混在をやめてから使う。

### この比較から言えること

- 「Rust（`bullmq-official` 1.5.3）とNode 5.61.0を同じキューで混在させる」ことは、静的には**一時停止を使わない・スケジューラーの登録をどちらかに寄せる・custom backoffをRustでも実装する**という条件つきで成り立つ見込みである。実機での確認はc18で行う。
- Node側を6.7.12へ上げれば、スクリプトはRustと同じになる。上の1・3（衝突時の扱い）・4・5・7・8は消え、残るのは3（cronの計算ライブラリと`tz`の既定）・6（backoff）だけになる。ADR-0006 要判断#1は「(b) 互換がないと分かってから上げる」に決まっている。この比較は、上げる理由の一つ（一時停止の意味の違い）になる。
- `bullmq-official`はパッチ版ごとにNode 6.xの最新のスクリプトを取り込んでいる（1.5.3は6.7.12と同じ）。Rust側の版を固定する場合、同じスクリプトを持つNodeの版を、版を上げるたびにこの方法で確かめる。

## 相互運用の実機確認（c18、2026-12-09）

`bullmq-official`（Rust）と Node の `bullmq` 5.61.0 を同じ Redis・同じキューで動かし、投入側 × 処理側の4つの組み合わせで、投入・処理・再試行・stalled の回収を確かめた。手順は `packages/backend-rs/poc-queue/node/interop.mjs`。Rust 側は `packages/backend-rs/poc-queue/interop-rust`（`add`・`get`・`worker` を持つ小さな CLI）で、Node 側の worker は `node/interop-worker.mjs`。どちらの worker も同じ処理（`sleepMs`・`failTimes`・`unrecoverable` を data で指定）をして、同じ形のイベントを出す。

環境: macOS（Darwin 27.2.0、Apple M2）、Node.js 26.12.1、`bullmq` 5.61.0、`bullmq-official` 1.5.4（2026-12-09 の crates.io の最新。c17 で読んだ 1.5.3 の次の版。1.5.4 の Lua スクリプトが Node 6.x のどの版と同じかは比べていない）、Rust 1.100.0、Redis 7（`redistest`）。worker の設定は S1〜S5 と同じく縮めた値（lockDuration 5000ms、stalledInterval 3000ms、maxStalledCount 1）。prefix は `engawapoc`（発見1のため `:` を含めない）。

実行（2026-12-09）: 組み合わせの試験だけを15回、stalled の試験を含む全体を6回（うち3回は「Rust だけが作ったキュー」の確認も含む）流し、すべて OK だった。途中で見つかった不安定さ（再試行中のジョブを、状態とジョブ本体を別々に読んだため値が混ざった）は試験の側の誤りで、直したあとは出ていない。

### 組み合わせごとの結果

4つの組み合わせ（投入 Node・Rust × 処理 Node・Rust）すべてで、次の6項目が同じ結果になった。

| ID | 確かめたこと | 結果（4つの組み合わせで同じ） |
| --- | --- | --- |
| T1 | 投入→処理→結果。日本語・絵文字・入れ子・`2^53-1` を含む data を、処理側がそのまま返す | completed。値は一致し、投入側の SDK で結果を読める。Rust が書いた data・返り値は、オブジェクトの鍵が並べ替わる（発見5） |
| T2 | 2回失敗して3回目で完了（attempts 3、fixed backoff 300ms） | completed。処理中の `attemptsMade` は 0→1→2、完了時は3。再試行の間隔は 308〜408ms |
| T3 | attempts を使い切る（attempts 2） | failed。`attemptsMade`=2、`failedReason` は2回目の失敗の文。投入側の SDK でも failed と読める |
| T4 | 再試行しない失敗（Node `UnrecoverableError`、Rust `Error::Unrecoverable`）、attempts 3 | failed。`attemptsMade`=1、`failedReason` はそのまま |
| T5 | `delay` 1500ms | 1505〜1572ms 後に処理された |
| T6 | 同じ jobId を2回入れる → `removeOnComplete: true` で消えたあと、同じ jobId を入れ直す | 1回目の2件は1件にまとまる（2件目の data は捨てられる）。消えたあとに入れ直したものは、もう一度処理される |

### stalled の回収

処理中（`sleepMs` 4000）の worker を SIGKILL し、別の worker を起動して回収させた。回収する側の SDK にかかわらず、同じように回収された。

| 殺した側 → 回収した側 | 結果 | SIGKILL から回収までの時間（ms、3回） | 回収後 |
| --- | --- | --- | --- |
| Node → Node | OK | 6185〜6239 | 回収した側の `attemptsMade` は0。完了時 `atm`=1・`ats`=2 |
| Node → Rust | OK | 6050〜9178 | 同上 |
| Rust → Node | OK | 6267〜6883 | 同上 |
| Rust → Rust | OK | 6043〜9029 | 同上 |

回収までの時間は、ロックが切れるまでの5秒に、回収する worker の stalled の確認の周期（3秒）のどこで切れたかが足される。実測には 5秒＋3秒を超えるもの（最大 9178ms）もあった。回収する worker は SIGKILL の直後に起動したので、起動と最初の確認までの時間が足されたと考えられる（内訳は測っていない）。本番の既定（lockDuration 30秒・stalledInterval 30秒）での回収の目安は、**回収できる worker が動いていれば**ロックが切れてから最大で約30秒、SIGKILL からはおよそ30〜60秒強である。保証の値ではない。回収できる worker が1つも動いていない間は stalled の確認が行われないので、回収はその worker が起動するまで遅れる。stalled は `attemptsMade` を増やさず、`attemptsStarted` だけを増やす。これは Node と Rust で同じだった。`stc` の値は見ていない。

### Rust だけが作ったキューを Node が処理する

Node の `Queue` を一度も開かずに、Rust の `add` だけでキューを作った。meta は `library: bullmq-official:0.1.0` と `opts.maxLenEvents` だけで、`version` はない。このキューを Node 5.61.0 の worker が `skipVersionCheck` なしで処理した（c17 の静的な読みと一致）。Node の worker は meta に `version` を書かない。Node の `Queue` を開くと書く。

### 発見

1. **Engawa のキューの prefix を、Rust の SDK は開けない。** `bullmq-official` 1.5.4 は、prefix に `:` を含むと `InvalidConfig("Prefix must be non-empty and cannot contain :")` を返す（`keys.rs` の `validate_prefix`）。queue 名の `:` も拒む（Node も queue 名の `:` は拒む）。Engawa の prefix は `<redisForJobQueue.prefix か host>:queue:<queue名>`（`queue/const.ts` の `baseQueueOptions`）で、必ず `:` を含む。Redis のキーは `<prefix>:<queue>:...` なので、`:` を含まない prefix と queue 名の組み合わせで同じキーを表すこともできない。Rust に同じキューを扱わせるには、次のどれかが要る。
   - (a) Engawa の prefix を `:` を含まない形に変え、既存のキューを移す（キューを空にしてから切り替える、または移し替えの手順を作る）
   - (b) 上流に、prefix の `:` を許すよう提案する（Node の SDK は許している）
   - (c) クレートに手を入れて使う（計画 §5.3 の「独自互換実装は作らない」に近づくので避けたい）
2. **Rust の worker は `WorkerEvent::Stalled` を出さない。** Lua の `moveStalledJobsToWait` はジョブID の平らな配列を返すが、1.5.4 の `worker.rs` は戻り値の1つ目の要素を配列として読むので、一度も当たらない。回収そのものは行われ、events stream にも `stalled` が書かれる。Rust で stalled を監視するなら、worker のイベントではなく QueueEvents（events stream）を読む。上流への報告の候補。
3. **依存の完全一致の指定が、yank 済みの版を指している。** 1.5.4 は `serde = "=1.0.229"` を指定するが、1.0.229 は yank 済み（最新は 1.0.230）。そのため、`Cargo.lock` に 1.0.229 がない環境では依存を解決できない（検証用のクレートは backend-rs の `Cargo.lock` を写してビルドした）。backend-rs の `Cargo.lock` の写しに 1.5.4 を足すと、既存の版は変わらず20個の追加だけで済んだ。redis 1.8.3・tokio 1.54.1・serde 1.0.229・serde_json 1.0.157 は今の backend-rs と一致する。ただし、足したあとは `cargo update -p serde` が失敗し、serde を上げられない。ADR-0006 の「依存を完全一致で固定している」懸念が、実際に起きる形で確かめられた。
4. **meta の `library` は版によらず `bullmq-official:0.1.0`** だった（1.5.4 でも固定値）。Rust の `QueueOptions::skip_version_check`・`WorkerOptions::skip_version_check` は、1.5.4 ではどこからも読まれていない（設定しても何も変わらない）。
5. **Rust を通ると JSON の鍵の順序が変わる。** `bullmq-official` は data と返り値を `serde_json::Value` で扱い、`preserve_order` を有効にしていないので、オブジェクトの鍵を辞書順に並べ替えて書く。値は同じ。Engawa のジョブの data（deliver の `content` など）を Rust が読み直して書く場合、署名やダイジェストを data の文字列から作る処理があると結果が変わる。Rust に移すジョブでは、鍵の順序に意味を持たせない（署名は送る直前のバイト列で作る）ことを確かめる。
6. 1.5.4 の `.crate` には、`include` の `README.md` がどの階層にも当たるため、上流のビルド環境の `node_modules` にある README などの文書 331個（約3MB）が入っている。実行されるファイル（`.js`）はない。`.cargo_vcs_info.json` は `dirty: true`。

### この確認から言えること

- 投入・処理・再試行・delay・jobId のまとめ・stalled の回収は、Node 5.61.0 と `bullmq-official` 1.5.4 の混在で同じ結果になった。c17 の静的な比較（pause を使わない、スケジューラーの登録を片方に寄せる、custom backoff を Rust でも実装する、という条件つきで成り立つ見込み）と食い違うところはなかった。
- ただし、**今の Engawa のキューを Rust から開くことはできない**（発見1）。フェーズ5で Rust がキューを直接扱うなら、prefix の変更とキューの移し替えを先に設計する必要がある。決定案3（Rust 版は BullMQ のキーを読み書きしない）と、内部RPC の方式は、この結果の影響を受けない。
- 未確認のもの: pause・resume の混在（c17 の条件1。今回は流していない）、custom・exponential backoff、`moveToDelayed`、ロックの期間を超える Rust の処理、スケジューラー、limiter、管理API、metrics、`removeOnFail` と `{age,count}`、`addBulk`、priority、Rust の `close(timeout)`、Node 6.x との混在。

## 定期ジョブの次回時刻の比較（2026-12-24）

「互換が崩れる条件」の3にある、cron の計算ライブラリと `tz` の既定の違いを確かめた。どちらも、SDK がスケジューラーで使う関数をそのまま呼んだ（Node は `bullmq` 5.61.0 の `getNextMillis`（`cron-parser` 4.9.0）、Rust は `bullmq-official` 1.5.4 の `next_cron_millis`（`croner` 5.0.1））。Redis は使わず、次回時刻の計算だけを比べた。手順は `packages/backend-rs/poc-queue/node/cron-compare.mjs`。

- 対象: `REPEATABLE_SYSTEM_JOB_DEF` の14件が使う7種類の pattern。
- 基準時刻: 2027年の1年を約5時間おき、時差の切り替えの前後26時間を10分おき・前後90分を1分おき。1つの pattern につき、切り替えのない地域で1,746点、ある地域で3,646点。
- 環境: macOS arm64、Node.js 26.12.1、Rust 1.100.0。

| タイムゾーン | 両方に同じ `tz` を渡す | どちらにも渡さない（Node のプロセスの TZ だけを変える。**今の Engawa の呼び方**） |
| --- | --- | --- |
| UTC | 全部一致 | 全部一致 |
| Asia/Tokyo | 全部一致 | 日次の3種類（`0 0`・`0 3`・`0 4`）が**全点で不一致** |
| Europe/Berlin、America/New_York | 全部一致 | 同上 |
| America/Santiago | `0 0 * * *` だけ、454点で不一致（下） | 同上 |
| Australia/Lord_Howe（時差が30分単位） | 全部一致 | 同上。`30 * * * *`・`55 * * * *` も、時差が UTC+10:30 の間は不一致 |

- **同じ `tz` を渡せば、2つのライブラリは実用上そろう。** 違ったのは、夏時間の開始で0時が存在しない日だけだった。Santiago の 2027-09-05 は 0:00 が 1:00 に飛ぶ。Rust は飛んだ先（1:00）に実行し、Node はその日を飛ばして翌日の 0:00 にする。
- **`tz` を渡さないと、サーバーの TZ が UTC でない限り日次ジョブがずれる。** Node はプロセスのローカル時刻、Rust は UTC で解釈するため。`REPEATABLE_SYSTEM_JOB_DEF` のコメントは「毎日午前4時（最も人の少ない時間帯）」のように、ローカル時刻を想定している。

**`tz` を明示する場合の Node 版への影響**（要判断#4）

- (a) `tz` を `UTC` に固定: サーバーの TZ が UTC なら何も変わらない。UTC でなければ、日次ジョブ7件（`resyncCharts`・`cleanCharts`・`aggregateRetention`・`clean`・`bakeBufferedReactions`・`cleanRemoteNotes`・`autoDeleteNotes`）の実行時刻が、その時差の分だけ動く。
- (b) プロセスの TZ を読み取って `tz` に渡す（`Intl.DateTimeFormat().resolvedOptions().timeZone`）: Node 版の実行時刻は変わらない。Rust 版が登録・計算するときも、保存された `tz` を使うのでそろう。TZ の違う複数のプロセスが登録すると、最後に登録したものになる。
- (c) 設定項目にする: 運用者が選べる。設定が1つ増える。
- 公式の Docker イメージで動かす場合の TZ と、本番（systemd）のサーバーの TZ は確かめていない。

**未確認**: 登録済みのスケジューラーに後から `tz` を足したときの、Redis 上の次回ジョブの置き換え。Rust の worker が Node の登録した `tz` つきのスケジューラーを続けて回すこと。

## 決定案

1. **内部RPCの方式はUnix socket上のHTTP/JSONを第一候補とする**（ADR-0006 要判断#2の第一候補）。Node側は標準の`http.request`（`socketPath`）で依存を増やさず呼べ、Rust側はaxumがそのまま使える。呼び出し元認証はsocketのファイル権限＋共有シークレット（PoCの`x-internal-auth`）、trace IDは`x-trace-id`で渡す。gRPCは型の同期が問題になってから検討する。PoCの S1〜S5 は成立した。並列128での往復の費用は、平均で1件あたり約1.4〜3.8ms だった（2026-12-09、「並列128での往復の費用」）。
2. **成立条件**（フェーズ4までに満たすべきもの）:
   - 移行済みジョブ処理はoperation IDで冪等（または結果照会可能）。RPCタイムアウト・stalled回収・手動retryのいずれでも二重実行で最終状態が壊れない。
   - Rust側はジョブ処理をリクエストから切り離す（detached task）。axum/hyperは切断でハンドラのfutureをdropする。
   - 内部RPCには必ず期限を付け、中断してもRust側処理がoperation IDで照合できる。
   - Node側processorはイベントループを占有しない（CPUバウンド処理をworkerで行わない）。
   - Rust側に同時処理件数の上限を持たせ、超過は再試行可能な失敗として返す。
   - `maxStalledCount`を超えたfailedジョブを救う手段（reconcileジョブ・管理画面retry）を維持する。
3. **キュー管理は引き続きNode.js / BullMQが担当し、Rust版はBullMQのキーを読み書きしない**（ADR-0006決定案を維持）。Rustの直接管理は`bullmq-official`をフェーズ5で上表の項目を実機検証してから決める。
4. **Node.js版の`bullmq`は5.61.0のままで初期方式を取れる**（ADR-0006要判断#1「(b) 互換がないと分かってから上げる」のまま）。v5→v6はRedisデータ構造互換と公式が説明しており、現行コードは旧`repeat`APIを使っていないため、昇格時の障壁はlegacy repeatableデータの有無だけという理解で進める。
5. **この方式を採るかどうかの判断**は、PoCのS1〜S5の実測（2026-11-29、すべて成立）と、並列128での往復の費用（2026-12-09）をもとに行う。残っているのは、本番のジョブの件数との突き合わせと、本番と同じ構成（Linux、socket の権限）での確認である。

## 採用前に検証すること

- [x] `packages/backend-rs/poc-queue`のS1〜S5の実測（2026-11-29、すべて成立。「PoCの実測」）
- [x] 並列128での往復の費用（2026-12-09、c18。「並列128での往復の費用」）。毎秒128件で投入し続けたときの遅れは未測定
- [ ] 上の往復の費用が、本番の deliver・inbox のジョブの件数で許容範囲か。RUST-02 の計測と突合（本番のジョブの件数はまだ集めていない）
- [ ] `bullmq-official`の相互運用マトリクス（上表）。投入・処理・再試行・delay・jobId・stalled は2026-12-09に確認した（c18、「相互運用の実機確認」）。pause・custom backoff・scheduler・管理APIなどは未確認
- [ ] Unix socketのアクセス制御（ファイル権限・ディレクトリ配置）と共有シークレットの組み合わせを、本番想定の構成で確かめる
- [x] Node 5.61.0・6.x・`bullmq-official`のLuaスクリプトの差分（2026-12-06、静的。「3つの版のLuaスクリプトの差分」）
- [x] Node 5.61.0 workerが`bullmq-official`作成のキュー（meta `library`フィールド）を処理する挙動の実機確認（2026-12-09、c18。`skipVersionCheck` なしで処理した）
- [ ] Engawa の prefix（`:` を含む）を Rust の SDK が開けない点の扱い（「相互運用の実機確認」の発見1。フェーズ5の前に決める）

## 影響

- ジョブ処理を移すたびにRPC往復が1回増える。並列128で1件あたり平均約1.4〜3.8ms。RPC 全体の p99 は work 0ms で10ms未満、work 50ms で 61.95〜77.34ms（処理の 50ms を含み、上乗せ分だけの p99 は未測定）（2026-12-09、ほかの負荷のある開発機）。2026-11-29 の S1 の約32ms は、PoC の完了待ちのポーリングによるものだった。
- フェーズ5で Rust がキューを直接扱うには、Engawa のキューの prefix を `:` を含まない形に変え、既存のキューを移す必要がある（`bullmq-official` 1.5.4 の場合）。
- ジョブの移行にはoperation IDと冪等実行（または結果照会）の設計が必須になる。`GET /operations`相当の照会は移行済み処理の共通要件になる。
- Node.jsのworkerプロセスと`bullmq`依存はフェーズ5まで必須のまま残る。
- `maxStalledCount`（既定1）を超えたジョブはfailedになる。stalledを消費しやすい長時間ジョブは、reconcile系の存在か、監視・手動retryの運用が前提になる。
- Rust worker導入時、shutdownの意味が変わる（`close(timeout)`は期限切れでabort）。Node側の停止手順と共に設計する。

## 要判断

| # | 判断すること | 選択肢 | 推奨 | 決定 | 決定日 |
| --- | --- | --- | --- | --- | --- |
| 1 | 内部RPCの方式 | (a) Unix socket上のHTTP/JSON (b) TCP内部ネットワーク (c) gRPC | (a)。PoCを(a)で作った。並列128でも上乗せは1件あたり平均約1.4〜3.8ms で、(b)・(c)に替える理由は見つからなかった | **決定**: (a)。S1〜S5 が成立し、並列128の往復の費用も問題にならなかった（2026-12-09） | 2026-12-26 |
| 2 | RPCの期限とattempts/backoffの対応 | ジョブ種別ごとに決める | RPC timeoutは想定処理時間の上振れ分を含めて設定し、attempts≥2＋operation ID冪等を前提にする。処理のほとんどないジョブ（work 0ms）では、並列128でも RPC 全体の p99 が10ms未満だった（2026-12-09）。処理時間のあるジョブの上乗せ分の p99 は測っていないが、平均の上乗せは数msなので、期限は主に処理時間の上振れで決まる見込み | **決定**（方針）: 推奨のとおり。期限と`attempts`・`backoff`の値は、ジョブを移すときに種別ごとに決める | 2026-12-26 |
| 3 | stalled再実行の扱い | `maxStalledCount`を上げる / reconcileで拾う | 現行1のまま（reconcileジョブの運用と整合）。stalled の回収は `attemptsMade` を増やさないので、`attempts` の残りは減らない（2026-12-09、Node・Rust とも同じ） | **決定**: 現行の1のまま。フェーズ4の対象ジョブを決めるときに、合わないものがないかを見直す | 2026-12-26 |
| 4 | 定期ジョブの`tz` | (a) `UTC`に固定 (b) プロセスのTZを明示して渡す (c) 設定項目にする (d) 今のまま渡さない（登録と計算をNode版だけに限る） | Rustがスケジューラーを扱う前に(b)。Node版の実行時刻を変えずに、両方の解釈をそろえられる。それまでは(d)のままで問題は起きない | **決定**: (b)。Rustがスケジューラーを扱う前に、Node版の登録で`tz`を渡すようにする。それまでは今のまま（未実装） | 2026-12-26 |

## 出典

確認日: 2026-11-29（ADR-0006の2026-11-13分を除く外部資料はすべて同日に確認）。c17 の分は2026-12-06、c18 の分は2026-12-09

- BullMQ WorkerOptionsの既定値: <https://docs.bullmq.io/api/interfaces/v5.WorkerOptions.html>、<https://github.com/taskforcesh/bullmq/blob/master/src/interfaces/worker-options.ts>
- Stalledジョブの説明: <https://docs.bullmq.io/guide/jobs/stalled>
- Graceful shutdown（SDKごとの差・Rustの`close(timeout)`）: <https://docs.bullmq.io/guide/workers/graceful-shutdown>
- `Worker#close` API: <https://docs.bullmq.io/api/classes/v6.Worker.html>
- 冪等ジョブの指針: <https://docs.bullmq.io/patterns/idempotent-jobs>
- 手動ジョブ処理（ロック・extendLock・startStalledCheckTimer）: <https://docs.bullmq.io/patterns/manually-fetching-jobs>
- `bullmq-official`: <https://crates.io/crates/bullmq-official>、<https://docs.rs/crate/bullmq-official/latest>、<https://docs.bullmq.io/rust/introduction>、<https://bullmq.io/news/260712/rust-release/>
- Rust SDKがmetaに書く`library`フィールド（1.5.3では`bullmq-official:0.1.0`の固定値）: <https://docs.rs/bullmq-official/latest/src/bullmq/queue.rs.html>
- Luaスクリプトの比較（取得日2026-12-06）: `npm pack bullmq@5.61.0`・`bullmq@6.7.12`・`bullmq@5.81.6`、<https://static.crates.io/crates/bullmq-official/bullmq-official-1.5.3.crate>、上流 <https://github.com/taskforcesh/bullmq>（コミットは「3つの版のLuaスクリプトの差分」の表）
- v5→v6移行とRedis構造の互換: <https://docs.bullmq.io/guide/migrations/migrate-from-v5-to-v6>、<https://github.com/taskforcesh/bullmq/pull/4252>、<https://docs.bullmq.io/changelog>、<https://bullmq.io/news/260927/bullmq-v6-postgresql/>
- `skipVersionCheck`・`QueueMeta.version`: <https://docs.bullmq.io/api/interfaces/v6.QueueBaseOptions.html>、<https://docs.bullmq.io/api/interfaces/v6.QueueMeta.html>
- ジョブのRedis上の形式（`data`=JSON、`opts`=msgpack、addJob引数=msgpack）: <https://docs.bullmq.io/guide/jobs/job-data>、<https://redis.io/docs/latest/integrate/bullmq/>、<https://github.com/taskforcesh/bullmq/blob/master/python/bullmq/scripts.py>
- 相互運用の実機確認と並列128の計測（2026-12-09）: `bullmq-official` 1.5.4（crates.io、ソースは `keys.rs` の `validate_prefix`、`worker.rs` の stalled の確認、`queue.rs` の `BULLMQ_VERSION`、`Cargo.toml` の依存）、`bullmq` 5.61.0（npm）、serde の yank は `cargo info serde`・`cargo update -p serde --dry-run` で確認。手順と結果は `packages/backend-rs/poc-queue/node/interop.mjs`・`rpc-bench.mjs`（結果の JSON はコミットしない）
- 未確認: `close()`の呼び出し順によるforce無効化（第三者の報告のみ、要自前確認）、Rust SDKの`Job::move_to_delayed(timestamp)`（1.5.3にある。tokenは引数に取らず、ジョブが持つworkerのtokenを使う）とNodeの`moveToDelayed(timestamp, token)`の実機での一致、stalled回収時の`stc`の値（`attemptsMade` は増えず `attemptsStarted` だけが増えることは、2026-12-09 に Node・Rust の4つの組み合わせで確かめた）
