# ADR-0010: 移行済みジョブ処理への内部RPCと、BullMQ版間互換の検証

- 状態: 提案
- 作成日: 2026-11-29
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

S1〜S5 は 2026-11-29 に実行した（結果は「PoCの実測」）。以降の「資料で確認したこと」は公式資料と現行コードの確認に基づく。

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

PoCの実測: S1（1件・1回で上乗せ約32ms）。並列時の値は未測定。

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

## 将来: Rustがキューを直接扱う場合（`bullmq-official`）の検証項目

資料で確認したこと（確認日2026-11-29）。

- `bullmq-official`最新は1.5.2（2026-11-18公開。ADR-0006時点の1.5.1から更新）。MSRV 1.85、Redis 6.2+、Tokio。crates.ioでは`bullmq-official`名で、コード上は`bullmq`として使う。
- 公式の説明: 「ほかのSDKと同じLuaスクリプトとRedisデータ構造」「Node.js（他SDK）が登録したジョブをRust workerが処理でき、その逆もできる」「デプロイを言語混在にできる」。Luaスクリプトは`include_str!`でコンパイル時に埋め込む。
- v5→v6は「Redisデータ構造に破壊的変更なし」（PR #4252）。ただしv6はlegacy repeatableデータ検出でエラーになる。現行コードは`upsertJobScheduler`系だけを使っている。
- データ形式: `data`フィールドはJSON文字列、`opts`はmsgpack。`addJob`の引数もmsgpack配列（Python実装の`scripts.py`で確認）。Rust側は`job.data()`で`serde_json`相当を返す。
- metaキーの`version`フィールドはNodeがキュー作成時に書く互換確認用。`skipVersionCheck`は「v5.0.0以上であることの検証を回避」。**Rustクレートはmetaの`library`フィールドに`bullmq-official:x.y.z`を書く**（docs.rsの`queue.rs`ソース）。Node 5.61.0 workerが`version`未設定や`bullmq-official:*`値のキューをどう扱うかは未確認。要実機検証（`skipVersionCheck`で回避できるか含む）。
- シャットダウンの差分: Node SDKの`close()`は実行中ジョブを無期限に待つが、**Rust SDKの`close(timeout_ms)`は期限切れで未完了の処理を中断する**（graceful shutdownの公式ページ）。停止手順の設計がSDK間で変わる。
- カスタムbackoff（`settings.backoffStrategy`）はJS関数で、失敗時にworker側が遅延を計算してRedisに書く。Rust workerでは同じ関数をRustで再実装する必要がある（`httpRelatedBackoff`を持つdeliver・inbox・webhook系で差が出ないか要検証）。
- ジョブデータの版: 処理側がpayloadの`v`を見て新旧を判別し、未知の版は`UnrecoverableError`相当にする仕組み（queue-jobs.md）を、Rust側でも同じ意味で持つ。

フェーズ5で実機（実際の`bullmq` 5.x/6.xと`bullmq-official`の固定版）で確かめる項目。

| 項目 | 確かめる内容 | 状態 |
| --- | --- | --- |
| enqueue | Nodeの`add`/`addBulk`（jobId、delay、attempts、custom backoff、removeOnComplete/Fail、priority）で登録したジョブをRust workerが処理・結果一致。逆方向（Rust add→Node worker処理）も | 未確認 |
| claim | Node 5.61.0 workerがRust側で登録したキューをclaimするか。meta`version`/`library`の扱いと`skipVersionCheck`の要否 | 未確認 |
| lock更新 | Rust workerのlock更新周期と既定値。Node workerに対する見え方 | 未確認 |
| stalled | Rust workerをkillしてNode workerがstalled回収するか（逆も）。`stc`カウントの扱い | 未確認 |
| retry・backoff | `attempts`、fixed/exponential backoff、`settings.backoffStrategy`（JS関数）をRustで再実装したときの一致 | 未確認 |
| delayed | `delay`オプション、`job.moveToDelayed(token)`相当のRust APIの有無と互換 | 未確認 |
| scheduler | `upsertJobScheduler`/`getJobSchedulers`/`removeJobScheduler`のキー体系。Nodeが登録した定期ジョブをRust workerが実行するか、二重登録にならないか | 未確認 |
| 失敗・完了の保持 | `removeOnComplete`/`removeOnFail`（`{age,count}`と`true`）の解釈の一致。`UnrecoverableError`相当の扱い | 未確認 |
| 管理API | `getJobCounts`/`getJobs`/`getJob`/`getJobLogs`/`clean`/`promoteJobs`/`job.retry`/`promote`/`remove`/`queue.remove(jobId)`/`getMetrics`/`isPaused`/`obliterate`の網羅。管理画面（`admin/queue/*`）とbull-board系の互換 | 未確認 |
| QueueEvents | 両SDKが同じevents streamを読み書きするか（完了・失敗・進捗イベントの混在観測） | 未確認 |
| limiter | キュー別のrate limit（`max`/`duration`）をRust workerが守るか | 未確認 |
| metrics | `metrics.maxDataPoints`の時系列データを両SDKが読めるか | 未確認 |
| 依存の固定 | `bullmq-official`の`redis`/`tokio`/`serde`完全一致指定が、`backend-rs`の`Cargo.lock`で解決できるか（ADR-0006の懸念。現行のbackend-rsはredis 1.8.1/tokio 1.54.1/serde 1.0.229と一致） | 未確認 |

計画§5.3「Redisのキーを推測して操作する独自互換実装は作らない」を前提に、上表は**実機で対象版を動かして確かめる**項目として維持する。確認日・版・結果は実施時に本ADRまたは後続ADRへ記録する。

## 決定案

1. **内部RPCの方式はUnix socket上のHTTP/JSONを第一候補とする**（ADR-0006 要判断#2の第一候補）。Node側は標準の`http.request`（`socketPath`）で依存を増やさず呼べ、Rust側はaxumがそのまま使える。呼び出し元認証はsocketのファイル権限＋共有シークレット（PoCの`x-internal-auth`）、trace IDは`x-trace-id`で渡す。gRPCは型の同期が問題になってから検討する。PoCの S1〜S5 は成立した。採否は、並列時の往復の費用を測ってから決める。
2. **成立条件**（フェーズ4までに満たすべきもの）:
   - 移行済みジョブ処理はoperation IDで冪等（または結果照会可能）。RPCタイムアウト・stalled回収・手動retryのいずれでも二重実行で最終状態が壊れない。
   - Rust側はジョブ処理をリクエストから切り離す（detached task）。axum/hyperは切断でハンドラのfutureをdropする。
   - 内部RPCには必ず期限を付け、中断してもRust側処理がoperation IDで照合できる。
   - Node側processorはイベントループを占有しない（CPUバウンド処理をworkerで行わない）。
   - Rust側に同時処理件数の上限を持たせ、超過は再試行可能な失敗として返す。
   - `maxStalledCount`を超えたfailedジョブを救う手段（reconcileジョブ・管理画面retry）を維持する。
3. **キュー管理は引き続きNode.js / BullMQが担当し、Rust版はBullMQのキーを読み書きしない**（ADR-0006決定案を維持）。Rustの直接管理は`bullmq-official`をフェーズ5で上表の項目を実機検証してから決める。
4. **Node.js版の`bullmq`は5.61.0のままで初期方式を取れる**（ADR-0006要判断#1「(b) 互換がないと分かってから上げる」のまま）。v5→v6はRedisデータ構造互換と公式が説明しており、現行コードは旧`repeat`APIを使っていないため、昇格時の障壁はlegacy repeatableデータの有無だけという理解で進める。
5. **この方式を採るかどうかの判断**は、PoCのS1〜S5の実測（2026-11-29、すべて成立）に加えて、高頻度ジョブでのRPCオーバーヘッド評価のあとに行う。

## 採用前に検証すること

- [x] `packages/backend-rs/poc-queue`のS1〜S5の実測（2026-11-29、すべて成立。「PoCの実測」）
- [ ] S1の往復コストが、deliver級（128同時・128/秒）のジョブで許容範囲か。RUST-02の計測と突合
- [ ] `bullmq-official`の相互運用マトリクス（上表・未確認項目）
- [ ] Unix socketのアクセス制御（ファイル権限・ディレクトリ配置）と共有シークレットの組み合わせを、本番想定の構成で確かめる
- [ ] Node 5.61.0 workerが`bullmq-official`作成のキュー（meta `library`フィールド）を処理する挙動、`skipVersionCheck`の要否

## 影響

- ジョブ処理を移すたびにRPC往復が1回増える。1件・1回では約32ms（S1）。並列時の値は未測定。
- ジョブの移行にはoperation IDと冪等実行（または結果照会）の設計が必須になる。`GET /operations`相当の照会は移行済み処理の共通要件になる。
- Node.jsのworkerプロセスと`bullmq`依存はフェーズ5まで必須のまま残る。
- `maxStalledCount`（既定1）を超えたジョブはfailedになる。stalledを消費しやすい長時間ジョブは、reconcile系の存在か、監視・手動retryの運用が前提になる。
- Rust worker導入時、shutdownの意味が変わる（`close(timeout)`は期限切れでabort）。Node側の停止手順と共に設計する。

## 要判断

| # | 判断すること | 選択肢 | 推奨 | 決定 | 決定日 |
| --- | --- | --- | --- | --- | --- |
| 1 | 内部RPCの方式 | (a) Unix socket上のHTTP/JSON (b) TCP内部ネットワーク (c) gRPC | (a)。PoCを(a)で作った | 保留（並列時の往復の費用を測ってから決める）。第一候補は(a)。S1〜S5 は(a)で成立した | — |
| 2 | RPCの期限とattempts/backoffの対応 | ジョブ種別ごとに決める | RPC timeoutは想定処理時間の上振れ分を含めて設定し、attempts≥2＋operation ID冪等を前提にする | 保留（ジョブ移行ごとに決める） | — |
| 3 | stalled再実行の扱い | `maxStalledCount`を上げる / reconcileで拾う | 現行1のまま（reconcileジョブの運用と整合） | 保留（フェーズ4の対象ジョブを見て決める） | — |

## 出典

確認日: 2026-11-29（ADR-0006の2026-11-13分を除く外部資料はすべて同日に確認）

- BullMQ WorkerOptionsの既定値: <https://docs.bullmq.io/api/interfaces/v5.WorkerOptions.html>、<https://github.com/taskforcesh/bullmq/blob/master/src/interfaces/worker-options.ts>
- Stalledジョブの説明: <https://docs.bullmq.io/guide/jobs/stalled>
- Graceful shutdown（SDKごとの差・Rustの`close(timeout)`）: <https://docs.bullmq.io/guide/workers/graceful-shutdown>
- `Worker#close` API: <https://docs.bullmq.io/api/classes/v6.Worker.html>
- 冪等ジョブの指針: <https://docs.bullmq.io/patterns/idempotent-jobs>
- 手動ジョブ処理（ロック・extendLock・startStalledCheckTimer）: <https://docs.bullmq.io/patterns/manually-fetching-jobs>
- `bullmq-official`: <https://crates.io/crates/bullmq-official>、<https://docs.rs/crate/bullmq-official/latest>、<https://docs.bullmq.io/rust/introduction>、<https://bullmq.io/news/260712/rust-release/>
- Rust SDKがmetaに書く`library`フィールド（`bullmq-official:x.y.z`）: <https://docs.rs/bullmq-official/latest/src/bullmq/queue.rs.html>
- v5→v6移行とRedis構造の互換: <https://docs.bullmq.io/guide/migrations/migrate-from-v5-to-v6>、<https://github.com/taskforcesh/bullmq/pull/4252>、<https://docs.bullmq.io/changelog>、<https://bullmq.io/news/260927/bullmq-v6-postgresql/>
- `skipVersionCheck`・`QueueMeta.version`: <https://docs.bullmq.io/api/interfaces/v6.QueueBaseOptions.html>、<https://docs.bullmq.io/api/interfaces/v6.QueueMeta.html>
- ジョブのRedis上の形式（`data`=JSON、`opts`=msgpack、addJob引数=msgpack）: <https://docs.bullmq.io/guide/jobs/job-data>、<https://redis.io/docs/latest/integrate/bullmq/>、<https://github.com/taskforcesh/bullmq/blob/master/python/bullmq/scripts.py>
- 未確認: `close()`の呼び出し順によるforce無効化（第三者の報告のみ、要自前確認）、Node 5.61.0 workerが`bullmq-official`作成キューを処理する挙動、meta `version`/`library`の混在時の扱い、Rust SDKの`moveToDelayed`相当API、stalled回収時の`attemptsMade`・`stc`の正確な挙動（S5では回収後も `attemptsMade` は1だった。1回の観測のみ）
