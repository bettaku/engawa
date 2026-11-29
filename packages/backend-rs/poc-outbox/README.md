# poc-outbox: outbox・冪等性の最小 PoC

RUST-08（移行計画 §5.1・§8.2）の検証コード。`docs/adr/0011-outbox-idempotency.md` とセット。

## 何を検証するか

「DB の書き込みと同じトランザクションで outbox レコードを保存し、中継処理がジョブキューへ投入し、worker が処理済み台帳で重複を防ぐ」方式の、次の故障ケース。

- 書き込みコミット後の応答消失（呼び出し側の再試行）
- outbox 投入前後のプロセス停止（sweep による回収）
- ジョブ投入成功後・記録前の停止（jobId dedup と世代管理）
- worker の強制終了・ack 消失（処理済み台帳による副作用の抑止）
- 中継・worker のロック期限切れ（2 中継の競合）
- 同一 subject の seq 順序、drain 再実行の冪等性

`note_outbox`・`reaction_bake_ledger`・`createProcessNoteOutboxJob` の実装（P3-1・P1-4）を写した形にしてある。BullMQ 本体は触れず、`poc_queue` テーブルで `queue.add(..., {jobId})` の dedup・claim・ack・stalled 再配送を模す。実際の BullMQ との互換性（jobId の制約、`removeOnComplete` 後の再追加、stalled 検知）は別の検証が要る（ADR の「採用前に検証すること」参照）。

## 実行

検証用 Postgres が要る。`packages/backend/test/compose.yml` の postgres:15（127.0.0.1:54312、trust 認証、db `test-cherrypick`）を想定。

```sh
cd packages/backend-rs/poc-outbox

# テスト（環境変数がなければスキップ）
POC_OUTBOX_DATABASE_URL='postgres://postgres@127.0.0.1:54312/test-cherrypick' cargo test

# シナリオ実行器（結果を 1 行 1 JSON で出力）
POC_OUTBOX_DATABASE_URL='postgres://postgres@127.0.0.1:54312/test-cherrypick' cargo run
```

`poc_` プレフィックスのテーブルは実行先 DB にだけ作る。本番のマイグレーションは TypeORM が唯一の管理元（§6）で、この PoC からは追加しない。テスト DB を別のものと共用するときは `poc_` の 5 テーブルを消してから実行する（`reset` は各シナリオの先頭でも呼ぶ）。

## 構成

- `src/lib.rs`: スキーマ、`write_op`（業務書き込み＋outbox、同一トランザクション）、`relay_once`（claim→enqueue→mark）、`sweep_pending`、`process_job`（台帳＋副作用、同一トランザクション→ack）、`rescue_stalled`
- `src/scenario.rs`: 7 シナリオと `run_all`
- `src/main.rs`: 実行器
- `tests/faults.rs`: 同上の統合テスト

## 備考

- `engawa-backend` 本体には依存しない（最小構成）。Cargo.lock はコミットせず、依存版は `=` で engawa-backend のロックに合わせてある。
- エラー処理は anyhow ベース（検証コードのため）。
