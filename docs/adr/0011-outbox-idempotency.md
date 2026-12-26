# ADR-0011: outbox・所有権・冪等性（RUST-08）

- 状態: 提案
- 作成日: 2026-11-29
- 関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §4・§5.1・§8.2・§9・§12（RUST-08）、[ADR-0003](0003-postgresql-access.md)、[ADR-0006](0006-job-queue.md)、[ADR-0009](0009-rust-05-library-selection.md)、[inventory](../rust-migration/inventory/README.md) §5、技術的負債設計書 P1-4・P3-1
- PoC: [packages/backend-rs/poc-outbox](../../packages/backend-rs/poc-outbox/)

## 背景

計画書 §5.1 は、DB 更新とジョブ登録が分離する Rust の操作について、「DB 更新と同じトランザクションで outbox を保存し、中継処理が BullMQ へ投入する」方式を第一候補にすると定めている。§8.2 は検証すべき故障（書き込み成功後の応答消失、outbox 投入前後の停止、worker 強制終了、ロック期限切れ）を挙げ、§9 は書き込みの自動 fallback を行わず「operation ID で結果を照会して回復する」と決めている。本 ADR はこの方式の設計、冪等性の担保、混在期間の所有権の決め方をまとめる。

### 現行実装にある同型の機構（事実）

この方式は新規ではなく、Node.js 側に本番運用中の実装がすでにある。

- `note_outbox` 表 + `NoteOutboxService`（P3-1、[models/NoteOutbox.ts](../../packages/backend/src/models/NoteOutbox.ts)、[core/NoteOutboxService.ts](../../packages/backend/src/core/NoteOutboxService.ts)）
  - ノートの作成・更新・削除の後処理を outbox レコードとして、業務の書き込みと同じ DB トランザクションで保存する（`NoteCreateService`・`NoteUpdateService`・`NoteDeleteService` が `addClaimed` / `add` をトランザクション内で呼ぶ）。
  - リースは `lockedUntil`（5 分）、所有権の世代は `attempts`。再試行は `attempts` 世代を条件にした更新で古い持ち主を無効化する。`doneSteps` で副作用ごとの完了を記録し、途中からの再開を可能にする。
  - 同じ noteId のレコードは seq 順にだけ処理できる（前方の未処理レコードがあれば claim しない）。
  - 滞留したレコードは `sweepNoteOutbox`（system キューの cron）が `processNoteOutbox` ジョブに流す。ジョブは `jobId: noteOutbox-{seq}` で dedup し `attempts: 1` — 再試行管理は BullMQ ではなく outbox レコードが持つ（[QueueService.ts:725-737](../../packages/backend/src/core/QueueService.ts)）。
  - `attempts >= 5` で放棄してエラーログ後に削除。運用時は CLI の `drain-note-outbox` が滞留を流す（[boot/cli.ts](../../packages/backend/src/boot/cli.ts)）。
- `reaction_bake_ledger` 表（P1-4、[core/ReactionsBufferingService.ts:273-345](../../packages/backend/src/core/ReactionsBufferingService.ts)）
  - Redis 上のリアクション差分をバッチで DB に焼くとき、`takeOut` Lua スクリプトが RENAME + 取得済みマーカー + 期限でアトミックに取得し（ioredis のコマンド再送対策）、`applyBatch` が `reaction_bake_ledger` への `INSERT ... ON CONFLICT DO NOTHING RETURNING` と note カウンタ更新を同じトランザクションで行う。台帳の行が「適用済み」の記録になる。
- BullMQ の jobId dedup（公式資料、確認日 2026-11-28）
  - カスタム `jobId` で同じ ID のジョブは、キューに既存の間は追加を無視される（[Job Ids](https://docs.bullmq.io/guide/jobs/job-ids)）。
  - ただし `removeOnComplete` / `removeOnFailed` / 手動で消えたジョブは重複として数えないので、同じ jobId が再投入されうる（同資料の DANGER、[Throttle jobs](https://docs.bullmq.io/patterns/throttle-jobs)）。つまり jobId dedup だけでは二重実行を完全には防げず、worker 側の冪等性が要る。
  - 整数だけの jobId とコロンを含む jobId は使えない（既存コードのコメントと同じ記述）。

### 決めるべきこと

1. §5.1 の方式を、Rust が持つ業務操作の書き込みに一般化した形（表の形、中継の置き場所、再試行・順序・放棄の規則）。
2. operation ID の安定化（呼び出し側が再試行で同じ ID を出せるか）。
3. worker 側の冪等性（ack 消失・ジョブ再投入での重複適用を防ぐ台帳・一意制約）。
4. 混在期間の所有権（どの書き込み・副作用をどちらの実装が担当するか）の決め方。
5. DDL の管理元は TypeORM マイグレーションのみ（§6）。PoC のテーブルは検証用 DB にだけ作る。

## 検討した選択肢

### 中継の置き場所

- **A. Node.js 側の中継（採る案）**: 中継プロセスが outbox を claim し、`queue.add(name, data, {jobId})` を呼び、`enqueuedAt` を記録する。BullMQ の管理は当面 Node.js（ADR-0006）なので、キューへの投入を行う中継は Node.js 側が自然。書き込み直後の即時トリガは、Rust 側から内部 RPC で「滞留を流せ」と通知する形にすれば既存の `dispatchClaimed` と同じ遅延が出せる。定期 sweep が信頼性の柱になる。
- **B. `note_outbox` の `type` 拡張**: `noteId`・順序・`cancelUnstarted`・payload 規約などノート特化の意味論が表に染みている。別用途を混ぜると claim/順序の条件が曖昧になるので採らない。仕組み自体の設計は写す。
- **C. Rust から BullMQ（`redisForJobQueue`）に直接投入**: ADR-0006 で「キューの Redis キーに Rust 側は触れず、Node.js が管理する」とした方針に反する。BullMQ のキー形式を Rust に持ち込むと版間互換の検証面も増えるので採らない。
- **D. outbox なしで書き込みパスから直接 `queue.add`**: コミットと投入の原子性がなく、§5.1 の要件を満たさない。採らない。
- **E. `pg_notify` 等の通知だけの起動**: 永続化されないので信頼性の柱にはできない。即時トリガの補助としてのみ検討する。

### worker 側の冪等性

- **F. jobId dedup のみ**: 上記のとおりジョブが消えた後は再投入される。ack 消失→stalled 再配送は BullMQ 側で起きるが、消えたジョブの再投入まで考えると不十分。単独では採らない。
- **G. 処理済み台帳（`reaction_bake_ledger` 型）**: `operationId` を主キーに `INSERT ... ON CONFLICT DO NOTHING RETURNING` を副作用と同じトランザクションで行い、0 行なら副作用を飛ばす。ジョブ ID に依らず操作の実体で dedup できる。採る案。
- **H. 副作用表の自然キー一意制約**: 通知・リアクション等、副作用に自然キーがあるなら一意制約で dedup するほうが台帳行を増やさない。G と併用する採る案（自然キーがない副作用の保険として台帳）。

### operation ID の安定化

- **I. `{kind}:{natural-key}` の導出**: 予約投稿は draftId、inbox は activity.id、ノート系操作は noteId のように、入口ごとに天然キーから決定的に導く。再試行で同じ ID が出る。
- **J. 呼び出し側生成の UUID を必須引数にする**: 汎用だが、API 直打ちで天然キーがない入口では「再試行で同じ UUID を出せる」ための保存先が要る。§9 の「operation ID で結果を照会」が成立しないと意味がない。
- → I を基本とし、天然キーのない入口は `kind` ごとの導出規則（引数ハッシュ等）を移行単位ごとに表にして決める（要判断 #5）。

## 決定案

以下はすべて「提案」段階の案であり、PoC と版間互換の検証結果で確定する。

### 1. 汎用 outbox 表（仮称 `operation_outbox`）

`note_outbox` の形を写した、操作一般化版。

| 列 | 役割 |
| --- | --- |
| `seq` BIGSERIAL PK | 投入順序・jobId・世代管理の基準 |
| `operationId` varchar UNIQUE | 操作の冪等キー。呼び出し側が安定化する |
| `subject` varchar | 同一対象（noteId 等）への操作順序づけ |
| `kind` varchar | 投入するジョブ名・処理ハンドラの選択 |
| `payload` jsonb | ジョブに渡すデータ |
| `attempts` int | 所有権の世代・再試行回数 |
| `lockedUntil` timestamptz | 中継のリース |
| `enqueuedAt` timestamptz | 中継完了の記録（既存の done 相当） |
| `createdAt` timestamptz | 発生時刻 |

索引: `("subject","seq")`、`("seq") WHERE "enqueuedAt" IS NULL`。

### 2. 書き込み側（Rust）

業務行と outbox レコードを同じ DB トランザクションで保存する。再試行の dedup は operation ID の一意制約で行い、`ON CONFLICT DO NOTHING` で既存の結果を返す（§9 の結果照会の根拠になる）。書き込み側はコミット後、即時トリガとして Node.js 側に「滞留を流せ」の内部 RPC を送る（失敗しても sweep が拾う）。

### 3. 中継（Node.js 側）

1. claim: `UPDATE ... SET "lockedUntil", "attempts"+1 WHERE seq AND "enqueuedAt" IS NULL AND ("lockedUntil" IS NULL OR "lockedUntil" < now()) AND 同一 subject に未完了の前方 seq がない`。1 文の UPDATE で直列化する。
2. 投入: `queue.add(kind, payload, {jobId: 'op-outbox-' + seq})`。jobId は seq 由来（既存 `noteOutbox-{seq}` と同じ規則。BullMQ の jobId 制約に合い、中継の再実行で安定）。
3. 記録: `UPDATE ... SET "enqueuedAt" WHERE seq AND "attempts" = 世代`。世代が変わっていれば書かない（リース切れで所有権が移った古い中継の書き込みを弾く）。

起動は三重: 書き込み直後の即時 RPC、定期 sweep（system キュー、既存 `sweepNoteOutbox` と同等）、および絞った上限での一括処理（drain CLI 相当）。

### 4. worker（ジョブ処理側）

処理は「台帳 insert → 副作用 → commit → ack」。台帳は `operationId` PK の `INSERT ... ON CONFLICT DO NOTHING RETURNING` を副作用と同じトランザクションで行う。既存入りなら副作用を飛ばして ack だけする。自然キー一意制約がある副作用はそちらで dedup し、台帳は補助とする（要判断 #4）。

**台帳が exactly-once にできるのは同一 DB トランザクション内の副作用だけである。** ActivityPub の配送 HTTP、Redis Stream・タイムライン・リアクション差分への書き込み、内部イベント、Web Push などトランザクションの外の副作用は、外部呼び出しの直後・台帳コミット前に落ちると二度実行される（at-least-once）。外部副作用を持つジョブは次のどちらかを前提にする。

- 受け手側の冪等性。AP の deliver は配送先が activity.id で dedup する前提をプロトコル側に置ける。通知・ストリーム書き込みは、重複したときに同じキーで衝突する形にする（消費側が dedup する仕組みと合わせる）。
- `NoteOutboxService` の `doneSteps` 型のステップ記録。副作用をステップに分け、完了したステップを記録して途中から再開する。外部呼び出しを含む in-flight のステップは再実行されうる前提で、そのステップ自体を冪等にする。

PoC の `poc_effect` は DB 内の副作用だけをモデル化しており、外部副作用の再実行経路は検証していない（「採用前に検証すること」参照）。

### 5. 再試行・放棄・保持

- claim/リースは `lockedUntil` + `attempts` 世代（既存と同一）。
- `attempts >= 5` で放棄・削除・エラーログ（既存 `NOTE_OUTBOX_MAX_ATTEMPTS` 準拠）。削除すれば同一 subject の順序ブロックも解ける。放棄時にアラートを出すかは要判断 #6。
- `enqueuedAt` 記録済み行は、ジョブ保持期間（`removeOnComplete` 等）より長く残してから削除してよい。台帳行は削除しない（容量は保守項目）。

### 6. 混在期間の所有権の決め方

inventory（[write-sites.csv](../rust-migration/inventory/write-sites.csv)、[tables.csv](../rust-migration/inventory/tables.csv)、README §5）から導く規則。

- **単位は「業務操作と全呼び出し経路」**（§5.1）。テーブル単位では決めない。`user`（20 クラス 35 サイト）、`user_profile`（21 クラス 27 サイト）、`note`（7 クラス）のように複数の操作が同じ表を書くため。
- **R1** [write-sites.csv](../rust-migration/inventory/write-sites.csv) の 1 行（1 書き込みサイト）ごとに Node.js/Rust のどちらが書くかを決め、重複して書かない。同じ `via`/`method` のサイト群は操作単位でまとめて移す。
- **R2** 操作を移したら、その操作に届く全入口（API・ジョブ・inbox・CLI）は持ち主側に通す。未移行側からの呼び出しは内部 RPC（ADR-0006）で持ち主に渡す。
- **R3** 書き込み元が 1 クラスの表は、その操作に付いて移る（`note_outbox` → `NoteOutboxService` を持つノート操作、`reaction_bake_ledger` → `ReactionsBufferingService`、`chat_*` → `ChatService`）。
- **R4** 複数操作が書く共有表は書き込みサイトごとの持ち主にする（例: `user."notesCount"` はノート操作、`note."reactions"` はリアクション焼き付け、`instance` のカウンタは各フォロー/ノート操作）。
- **R5** Redis 副作用（ストリーム、タイムライン、リアクション差分、キャッシュ無効化）と内部イベントの発行は操作の単位に含める。ドライバ違いによるフォーマット差が出ないよう、Redis の値フォーマットは操作単位で固定する。
- **R6** ハブ層（`pack`・`apResolve`・`notify`・`lazyInit`）に届く入口は、ハブ内の書き込みも副作用に含む。ハブの分解・書き込み除去が先に要る操作は後回しにする。
- **R7** 定期ジョブは単一持ち主。「DB を読んでキューに流す」だけの reconcile/sweep 系（`sweepNoteOutbox`、`reconcileNotePost` 系）はデータを書かないのでキュー持ち主（当面 Node.js）に残せる。
- **R8** DDL は TypeORM マイグレーションのみが管理元（§6）。Rust 側はテーブル定義を書かない。

この規則を write-sites.csv の各行に当てた表は [write-ownership.md](../rust-migration/write-ownership.md)（本体は [write-ownership.csv](../rust-migration/write-ownership.csv)）にある。

### 7. 工数への反映（工数更新）

- outbox 機構そのものは既存実装を写す範囲で小さい。新規に要るのは汎用表・中継サービス・sweep/drain の整備で、人日オーダと見込む（未計測。PoC は 2026-11-29 に通ったが、工数の再見積もりは RUST-08 のまとめで行う）。
- 重いのは呼び出し側の配線。write-sites.csv の 371 行への持ち主割り当てと、入口→持ち主の経路変更（とくに `user`・`user_profile` の 35/27 サイト）がフェーズ 4 の主体になる。
- worker 側の台帳・一意制約の適用はジョブ種別ごとに要る（queue-jobs.csv の 53 行）。

## 採用前に検証すること

- [x] **PoC の実行**。2026-11-29 に7シナリオを実行し、すべての検査が通った（下記「PoC」の実行結果）。
- [ ] BullMQ 5.61.0 での jobId dedup の実地確認（`removeOnComplete` 後の同 ID 再投入、整数のみ・コロンの制約、ワーカーの stalled/lock 挙動）。RUST-08 の BullMQ 版間互換カードと結果を共有する。
- [ ] 中継を Node.js 側に置いたときの遅延（sweep 周期と即時 RPC で `dispatchClaimed` 相当の遅延が出るか）。
- [ ] **外部副作用（DB トランザクション外）の重複抑止。** 台帳の exactly-once はトランザクション内の副作用に限られる。deliver の HTTP 配送・Redis Stream/タイムライン・内部イベント等は at-least-once であり、受け手側の冪等性（AP activity.id の dedup、`doneSteps` 型ステップ記録）の確認がジョブ種別ごとに要る。PoC は DB 内副作用のみをモデル化しておりこの経路は未検証。
- [ ] 台帳・outbox 表の容量と保守（古い行の削除、drain 手順）。
- [ ] 内部 RPC（Unix ソケット HTTP/JSON が第一候補、ADR-0006）の応答消失時の再試行設計。
- [ ] `pg_notify` を即時トリガに使う場合の接続切れ・リスナ不在時の挙動（柱は sweep のまま）。

## PoC

`packages/backend-rs/poc-outbox/`。`note_outbox`・`reaction_bake_ledger`・`createProcessNoteOutboxJob` の写しを、`poc_` プレフィックスの検証用テーブルのみで組む（BullMQ 本体は触れず、`poc_queue` で `queue.add(..., {jobId})`・claim・ack・stalled 再配送を模す）。シナリオ中の `kind`（例: `deliver`）はモデル用の名前であり、外部副作用は含まない — `poc_effect` は台帳と同じ Postgres 内の書き込みだけを数える。

実行方法: `POC_OUTBOX_DATABASE_URL=postgres://postgres@127.0.0.1:54312/test-cherrypick cargo run`（1 シナリオ 1 行の JSON レポート）または同環境変数で `cargo test`。

実装済みシナリオと期待する不変条件:

| シナリオ | 注入する故障 | 期待 |
| --- | --- | --- |
| `response_loss_write_retry` | 書き込みコミット後の応答消失→同一 operation ID で再試行 | 業務行・outbox・ジョブ・副作用が 1 回分だけ |
| `crash_before_relay_sweep` | コミット直後・中継前に停止 | sweep が拾って投入・処理まで届く |
| `crash_after_enqueue_dedup` | enqueue 成功後・`enqueuedAt` 記録前に停止 | 再中継は jobId で dedup、`enqueuedAt` は新世代で記録 |
| `worker_kill_stalled_rescue` | worker が副作用コミット後・ack 前に強制終了 | stalled 再配送で台帳により副作用を飛ばす（deliveries=1） |
| `lease_expiry_two_relays` | 中継のリース切れ→別中継が claim | ジョブは 1 つ、古い世代の mark は 0 行で失敗 |
| `ordering_same_subject` | 同一 subject の seq を逆順で中継 | 前方未処理がある後続は claim できない |
| `drain_rerun_idempotent` | 全体の再実行 | 滞留・重複ジョブ・副作用の増分なし |

**実行結果（2026-11-29）**: 7シナリオとも、すべての検査が通った。環境は macOS（Apple Silicon）、PostgreSQL 15（`packages/backend/test/compose.yml` の `dbtest`）、Rust 1.100.0。`cargo test` の7本の合計は約0.3秒で、シナリオごとの所要時間は測っていない。

| シナリオ | 検査 | 主な結果 |
| --- | --- | --- |
| `response_loss_write_retry` | 8/8 | 再試行は `Duplicate`。業務行・outbox・ジョブ・副作用はどれも1件 |
| `crash_before_relay_sweep` | 3/3 | sweep が放置された記録を拾って投入し、副作用は1回 |
| `crash_after_enqueue_dedup` | 6/6 | 2回目の中継は `deduplicated: true`。ジョブは1件、副作用は1回 |
| `worker_kill_stalled_rescue` | 6/6 | stalled の再配送は `AlreadyApplied` で副作用を飛ばし、deliveries=1 のまま completed |
| `lease_expiry_two_relays` | 8/8 | 古い世代（A）の投入は jobId で弾かれ、mark は0行。ジョブは1件 |
| `ordering_same_subject` | 3/3 | 先の seq が未処理の間、後の seq は `NotClaimable` |
| `drain_rerun_idempotent` | 4/4 | 再実行で滞留・副作用の増分なし。諦めた記録の後の subject は進む |

この結果は `poc_queue` で BullMQ を模した上でのもので、実際の BullMQ の jobId dedup（`removeOnComplete` 後の再投入など）は上の「採用前に検証すること」の2項目めで別に確かめる。

初回は PoC のビルドが通らなかった（作成時に cargo を実行できなかったため）。sqlx の `derive`・`macros` 機能が抜けていて `FromRow` が使えなかったこと、sqlx 0.9 で動的な SQL 文字列に `AssertSqlSafe` が要ること、serde の版が engawa-backend のロック（1.0.229）とずれていたことを直した。

## 影響

- 新テーブル（汎用 outbox、台帳）は TypeORM マイグレーションとして追加する（§6 の管理元単一性を維持）。PoC の `poc_` 表は検証用 DB にだけ存在する。
- Node.js 側に中継サービス・sweep ジョブ・drain 相当のコマンドが増える。
- Rust の書き込み経路は operation ID を必須入力にし、導出規則を入口ごとに決める。
- リスク: operation ID の導出が呼び出し側任せで、不安定な ID が紛れ込むと dedup が効かず重複する。入口ごとの規則表を移行単位の完了条件に含めることで緩和する。

## 要判断

| # | 判断すること | 選択肢 | 推奨 | 決定 | 決定日 |
| --- | --- | --- | --- | --- | --- |
| 1 | outbox 表 | 汎用新表 / `note_outbox` 拡張 | 汎用新表 | **決定**: 汎用新表 | 2026-12-26 |
| 2 | 中継の即時トリガ | 内部 RPC / `pg_notify` / sweep のみ | 内部 RPC + sweep | **決定**: 内部 RPC + sweep | 2026-12-26 |
| 3 | jobId の導出 | `op-outbox-{seq}` / operationId 由来 | `op-outbox-{seq}` | **決定**: `op-outbox-{seq}` | 2026-12-26 |
| 4 | worker 冪等性 | 台帳のみ / 台帳＋自然キー制約併用 | 併用 | **決定**: 併用 | 2026-12-26 |
| 5 | operation ID の導出規則（天然キーなし入口） | 引数ハッシュ / 明示キー / 入口ごと | 入口ごとの規則表 | **決定**（方針）: 入口ごとの規則表。規則の中身は、移行単位ごとに決める | 2026-12-26 |
| 6 | 放棄ポリシー | 既存準拠（5 回で削除）＋アラート / 保持 | 既存準拠＋アラート | **決定**: 既存準拠＋アラート | 2026-12-26 |
| 7 | 中継の実装場所 | 既存 sweep 系ジョブに統合 / 専用常駐サービス | 既存 sweep に統合 | **決定**: 既存 sweep に統合。遅延を実測して足りなければ見直す（遅延は未測定） | 2026-12-26 |

## 出典

- BullMQ: Job Ids — https://docs.bullmq.io/guide/jobs/job-ids （確認日: 2026-11-28）
- BullMQ: Deduplication — https://docs.bullmq.io/guide/jobs/deduplication （確認日: 2026-11-28）
- BullMQ: Throttle jobs — https://docs.bullmq.io/patterns/throttle-jobs （確認日: 2026-11-28）
- BullMQ: Idempotent jobs — https://docs.bullmq.io/patterns/idempotent-jobs （計画書 §5.1 が参照。執筆環境では webfetch を許可されず内容は未確認）
