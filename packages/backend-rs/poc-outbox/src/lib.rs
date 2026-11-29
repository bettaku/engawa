//! `operation_outbox`（仮称）方式の最小 PoC。移行計画 §5.1 の
//! 「DB 更新とジョブ登録が分離する Rust の操作では、同じ DB トランザクションに
//! outbox レコードを保存し、中継処理が BullMQ へ投入する」を検証する。
//!
//! 実装上の対応関係:
//! - `poc_op`: 業務の書き込み（operation ID を一意の冪等キーに持つ）
//! - `poc_outbox`: outbox レコード。`note_outbox`（P3-1）と同じく
//!   `lockedUntil` のリースと `attempts` の世代で所有権を管理する
//! - `poc_queue`: BullMQ の `queue.add(..., {jobId})` とワーカーの claim・ack・
//!   stalled 再配送を模したスタブ。実際のジョブ投入は Node.js 側の中継が行う
//!   （ADR-0006: キューの実装は当面 Node.js が管理する）
//! - `poc_ledger`: 処理済み台帳。`reaction_bake_ledger`（P1-4）と同じく
//!   副作用と同じトランザクションで `ON CONFLICT DO NOTHING` する
//! - `poc_effect`: 副作用の記録。`deliveries` が 2 以上なら二重適用を検出できる
//!
//! テーブルはすべて `poc_` プレフィックスで検証用 DB にだけ作る。
//! 本番のマイグレーションは TypeORM が唯一の管理元（§6）で、この PoC からは追加しない。

use anyhow::{Result, bail};
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::PgPool;

pub mod scenario;

/// `poc_op` への書き込み結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteOutcome {
    /// 新規の操作として書き込み、outbox レコードを同じトランザクションで保存した。
    Created,
    /// 同じ operation ID の書き込みが既にあった（応答消失後の再試行など）。
    Duplicate,
}

/// outbox レコード。列名は `note_outbox` に合わせた camelCase を SQL 側で
/// snake_case に別名づけして読む。
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OutboxRow {
    pub seq: i64,
    pub operation_id: String,
    pub subject: String,
    pub kind: String,
    pub payload: Value,
    pub attempts: i32,
    pub locked_until: Option<DateTime<Utc>>,
    pub enqueued_at: Option<DateTime<Utc>>,
}

/// キューのジョブ（スタブ）。
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct JobRow {
    pub job_id: String,
    pub operation_id: String,
    pub attempts: i32,
}

/// 中継処理の結果。
#[derive(Debug)]
pub enum RelayOutcome {
    /// 既に投入済み・他の中継がロック中・または同一 subject の前方レコードが
    /// まだ未処理で順序を守るため claim できなかった。
    NotClaimable,
    /// claim・enqueue 後の注入停止。outbox レコードは未完了のまま残る。
    CrashedAt(CrashPoint),
    /// ジョブ投入と `enqueuedAt` の記録が終わった。
    Enqueued { job_id: String, deduplicated: bool },
}

/// worker の処理結果。
#[derive(Debug)]
pub enum ProcessOutcome {
    /// 台帳に記録し、副作用を適用し、ack した。
    Applied,
    /// 台帳に既存エントリがあり、副作用を飛ばして ack だけした。
    AlreadyApplied,
    /// 副作用のコミット後・ack 前に落ちた（BullMQ の stalled に相当する状態になる）。
    Crashed,
}

/// 故障の注入点。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashPoint {
    /// 中継: claim 後・enqueue 前。
    AfterClaim,
    /// 中継: enqueue 後・`enqueuedAt` 記録前（投入成功後の応答消失に相当）。
    AfterEnqueue,
    /// worker: 副作用コミット後・ack 前（worker 強制終了に相当）。
    AfterApply,
}

/// outbox レコードを保存する操作の書き込み。
///
/// 呼び出し側は operation ID を安定させる。同じ operation ID での再試行は
/// 業務行と outbox レコードの両方を作らず `Duplicate` を返す。
/// `subject` は同一対象への操作の順序づけに使う（`note_outbox` の noteId 相当）。
pub async fn write_op(
    pool: &PgPool,
    operation_id: &str,
    subject: &str,
    kind: &str,
    body: &str,
    payload: &Value,
) -> Result<WriteOutcome> {
    let mut tx = pool.begin().await?;
    let created = sqlx::query(
        r#"INSERT INTO "poc_op" ("operationId","subject","body")
           VALUES ($1,$2,$3)
           ON CONFLICT ("operationId") DO NOTHING
           RETURNING "operationId""#,
    )
    .bind(operation_id)
    .bind(subject)
    .bind(body)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();

    if created {
        sqlx::query(
            r#"INSERT INTO "poc_outbox" ("operationId","subject","kind","payload")
               VALUES ($1,$2,$3,$4)"#,
        )
        .bind(operation_id)
        .bind(subject)
        .bind(kind)
        .bind(payload.clone())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(if created {
        WriteOutcome::Created
    } else {
        WriteOutcome::Duplicate
    })
}

/// BullMQ に渡す jobId。キューの実装が Node.js 側にある間は
/// `noteOutbox-{seq}` と同じ形にする。BullMQ は整数のみの ID と
/// コロンを含む ID を受け付けないため、operation ID そのものは使わない
/// （`QueueService.createProcessNoteOutboxJob` の規則に合わせる）。
pub fn job_id_for(seq: i64) -> String {
    format!("poc-outbox-{seq}")
}

/// outbox レコードの claim。`note_outbox` の `lockedUntil` リースと
/// `attempts` 世代、同一 subject の seq 順序制約をそのまま写す。
/// 1 つの UPDATE が行ロックで直列化するため、同時に claim しても
/// 片方だけが取れる。
pub async fn claim_outbox(pool: &PgPool, seq: i64, lease_secs: f64) -> Result<Option<OutboxRow>> {
    let row = sqlx::query_as::<_, OutboxRow>(
        r#"UPDATE "poc_outbox" AS o
           SET "lockedUntil" = now() + make_interval(secs => $2),
               "attempts" = o."attempts" + 1
           WHERE o."seq" = $1
             AND o."enqueuedAt" IS NULL
             AND (o."lockedUntil" IS NULL OR o."lockedUntil" < now())
             AND NOT EXISTS (
                 SELECT 1 FROM "poc_outbox" AS p
                 WHERE p."subject" = o."subject"
                   AND p."seq" < o."seq"
                   AND p."enqueuedAt" IS NULL
             )
           RETURNING o."seq",
                     o."operationId" AS operation_id,
                     o."subject",
                     o."kind",
                     o."payload",
                     o."attempts",
                     o."lockedUntil" AS locked_until,
                     o."enqueuedAt" AS enqueued_at"#,
    )
    .bind(seq)
    .bind(lease_secs)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 中継の一度の試行: claim → ジョブ投入 → `enqueuedAt` の記録。
/// `crash_after` で各ステップの直後に停止を注入する。
/// `enqueuedAt` の記録は `attempts` の世代を確認するため、リース切れで
/// 別の中継に取られた後の古い書き込みは 0 行で失敗する。
pub async fn relay_once(
    pool: &PgPool,
    seq: i64,
    lease_secs: f64,
    crash_after: Option<CrashPoint>,
) -> Result<RelayOutcome> {
    let Some(row) = claim_outbox(pool, seq, lease_secs).await? else {
        return Ok(RelayOutcome::NotClaimable);
    };
    if crash_after == Some(CrashPoint::AfterClaim) {
        return Ok(RelayOutcome::CrashedAt(CrashPoint::AfterClaim));
    }

    let job_id = job_id_for(row.seq);
    let added = enqueue_job(pool, &job_id, &row.kind, &row.operation_id, &row.payload).await?;
    if crash_after == Some(CrashPoint::AfterEnqueue) {
        return Ok(RelayOutcome::CrashedAt(CrashPoint::AfterEnqueue));
    }

    if !mark_enqueued(pool, seq, row.attempts).await? {
        bail!("outbox seq={seq} の mark が世代不一致で失敗（所有権を喪失）");
    }
    Ok(RelayOutcome::Enqueued {
        job_id,
        deduplicated: !added,
    })
}

/// ジョブの投入（BullMQ `queue.add(name, data, {jobId})` のスタブ）。
/// jobId の一意制約で、中継の再実行は二つ目のジョブを作らない。
/// 戻り値は「実際に追加したか」。
pub async fn enqueue_job(
    pool: &PgPool,
    job_id: &str,
    name: &str,
    operation_id: &str,
    payload: &Value,
) -> Result<bool> {
    let inserted = sqlx::query(
        r#"INSERT INTO "poc_queue" ("jobId","name","operationId","payload")
           VALUES ($1,$2,$3,$4)
           ON CONFLICT ("jobId") DO NOTHING
           RETURNING "jobId""#,
    )
    .bind(job_id)
    .bind(name)
    .bind(operation_id)
    .bind(payload.clone())
    .fetch_optional(pool)
    .await?;
    Ok(inserted.is_some())
}

/// `enqueuedAt` の記録。claim 時の世代（`attempts`）が変わっていたら書かない。
pub async fn mark_enqueued(pool: &PgPool, seq: i64, generation: i32) -> Result<bool> {
    let rows = sqlx::query(
        r#"UPDATE "poc_outbox"
           SET "enqueuedAt" = now(), "lockedUntil" = NULL
           WHERE "seq" = $1 AND "attempts" = $2"#,
    )
    .bind(seq)
    .bind(generation)
    .execute(pool)
    .await?
    .rows_affected();
    Ok(rows > 0)
}

/// 滞留レコードの掃き出し（`sweepNoteOutbox` 相当）。
/// 未投入で、リースを持たないまま古いもの・リース切れのものを拾う。
/// 戻り値は再中継すべき seq。
pub async fn sweep_pending(pool: &PgPool, stale_secs: f64, limit: i64) -> Result<Vec<i64>> {
    let seqs = sqlx::query_scalar::<_, i64>(
        r#"SELECT "seq" FROM "poc_outbox"
           WHERE "enqueuedAt" IS NULL
             AND (
                 ("lockedUntil" IS NULL AND "createdAt" < now() - make_interval(secs => $1))
                 OR "lockedUntil" < now()
             )
           ORDER BY "seq"
           LIMIT $2"#,
    )
    .bind(stale_secs)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(seqs)
}

/// 試行上限に達したレコードの放棄（既存実装の 5 回で諦めて削除する挙動に相当）。
/// 行を消すので、同一 subject の後続レコードの順序ブロックも解ける。
/// 本番では削除前にエラーログ・アラートが要る（運用手順の項目）。
pub async fn give_up_outbox(pool: &PgPool, seq: i64) -> Result<bool> {
    let rows = sqlx::query(r#"DELETE FROM "poc_outbox" WHERE "seq" = $1 AND "enqueuedAt" IS NULL"#)
        .bind(seq)
        .execute(pool)
        .await?
        .rows_affected();
    Ok(rows > 0)
}

/// worker のジョブ claim（wait → active、ロック付き）。
/// BullMQ の lockDuration に相当する `lock_secs` 以内に ack しないと
/// stalled として再配送対象になる。
pub async fn claim_job(pool: &PgPool, job_id: &str, lock_secs: f64) -> Result<Option<JobRow>> {
    let row = sqlx::query_as::<_, JobRow>(
        r#"UPDATE "poc_queue"
           SET "state" = 'active',
               "lockedUntil" = now() + make_interval(secs => $2),
               "attempts" = "poc_queue"."attempts" + 1
           WHERE "jobId" = $1 AND "state" = 'wait'
           RETURNING "jobId" AS job_id, "operationId" AS operation_id, "attempts""#,
    )
    .bind(job_id)
    .bind(lock_secs)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// worker の処理。台帳エントリと副作用を同じトランザクションで書き、
/// ack は別ステップにする。ack 前に `Crashed` を注入すると active のまま
/// 残り、stalled として再配送されたときに台帳で副作用を飛ばせることを検証する。
pub async fn process_job(
    pool: &PgPool,
    job: &JobRow,
    crash_after: Option<CrashPoint>,
) -> Result<ProcessOutcome> {
    let mut tx = pool.begin().await?;
    let applied = sqlx::query(
        r#"INSERT INTO "poc_ledger" ("operationId")
           VALUES ($1)
           ON CONFLICT ("operationId") DO NOTHING
           RETURNING "operationId""#,
    )
    .bind(&job.operation_id)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();

    if applied {
        sqlx::query(
            r#"INSERT INTO "poc_effect" ("operationId","deliveries")
               VALUES ($1,1)
               ON CONFLICT ("operationId") DO UPDATE
               SET "deliveries" = "poc_effect"."deliveries" + 1"#,
        )
        .bind(&job.operation_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    if crash_after == Some(CrashPoint::AfterApply) {
        return Ok(ProcessOutcome::Crashed);
    }

    // ack。claim 時の世代とズレていたら（= stalled で他の worker に
    // 取られていたら）書かない。実際の BullMQ では stalled lock の
    // 延長が失敗した時点でジョブの完了も失敗する。
    let rows = sqlx::query(
        r#"UPDATE "poc_queue"
           SET "state" = 'completed', "lockedUntil" = NULL
           WHERE "jobId" = $1 AND "attempts" = $2"#,
    )
    .bind(&job.job_id)
    .bind(job.attempts)
    .execute(pool)
    .await?
    .rows_affected();
    if rows == 0 {
        bail!(
            "job {} の ack が世代不一致で失敗（所有権を喪失）",
            job.job_id
        );
    }
    Ok(if applied {
        ProcessOutcome::Applied
    } else {
        ProcessOutcome::AlreadyApplied
    })
}

/// stalled ジョブの救出（BullMQ の stalled check に相当）。
/// active のままロックが切れたジョブを wait に戻す。
/// 戻り値は wait に戻した jobId。
pub async fn rescue_stalled(pool: &PgPool) -> Result<Vec<String>> {
    let ids = sqlx::query_scalar::<_, String>(
        r#"UPDATE "poc_queue"
           SET "state" = 'wait', "lockedUntil" = NULL
           WHERE "state" = 'active' AND "lockedUntil" < now()
           RETURNING "jobId""#,
    )
    .fetch_all(pool)
    .await?;
    Ok(ids)
}

/// 副作用の適用回数（二重適用の検査用）。
pub async fn deliveries(pool: &PgPool, operation_id: &str) -> Result<Option<i32>> {
    let n = sqlx::query_scalar::<_, i32>(
        r#"SELECT "deliveries" FROM "poc_effect" WHERE "operationId" = $1"#,
    )
    .bind(operation_id)
    .fetch_optional(pool)
    .await?;
    Ok(n)
}

/// テーブルの行数（検査用）。`table` は定数だけを渡すこと。
pub async fn count_rows(pool: &PgPool, table: &str) -> Result<i64> {
    let n =
        // 表名はバインドできないので文字列で組み立てる。呼び出し元は定数だけを渡す（上の注）。
        sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(format!(r#"SELECT COUNT(*) FROM "{table}""#)))
            .fetch_one(pool)
            .await?;
    Ok(n)
}

/// PoC 用テーブルの作成（検証用 DB のみで使う）。
pub async fn setup(pool: &PgPool) -> Result<()> {
    sqlx::raw_sql(
        r#"
        CREATE TABLE IF NOT EXISTS "poc_op" (
            "operationId" varchar(64) PRIMARY KEY,
            "subject" varchar(64) NOT NULL,
            "body" text NOT NULL,
            "createdAt" timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS "poc_outbox" (
            "seq" bigserial PRIMARY KEY,
            "operationId" varchar(64) NOT NULL,
            "subject" varchar(64) NOT NULL,
            "kind" varchar(16) NOT NULL,
            "payload" jsonb NOT NULL DEFAULT '{}',
            "attempts" integer NOT NULL DEFAULT 0,
            "lockedUntil" timestamptz,
            "enqueuedAt" timestamptz,
            "createdAt" timestamptz NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "IDX_POC_OUTBOX_OPERATION"
            ON "poc_outbox" ("operationId");
        CREATE INDEX IF NOT EXISTS "IDX_POC_OUTBOX_PENDING"
            ON "poc_outbox" ("seq") WHERE "enqueuedAt" IS NULL;
        CREATE TABLE IF NOT EXISTS "poc_queue" (
            "jobId" varchar(64) PRIMARY KEY,
            "name" varchar(64) NOT NULL,
            "operationId" varchar(64) NOT NULL,
            "payload" jsonb NOT NULL DEFAULT '{}',
            "state" varchar(16) NOT NULL DEFAULT 'wait',
            "attempts" integer NOT NULL DEFAULT 0,
            "lockedUntil" timestamptz,
            "createdAt" timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS "poc_ledger" (
            "operationId" varchar(64) PRIMARY KEY,
            "appliedAt" timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS "poc_effect" (
            "operationId" varchar(64) PRIMARY KEY,
            "deliveries" integer NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// PoC 用テーブルを作り直す（各シナリオの先頭で呼ぶ）。
pub async fn reset(pool: &PgPool) -> Result<()> {
    sqlx::raw_sql(
        r#"DROP TABLE IF EXISTS "poc_op","poc_outbox","poc_queue","poc_ledger","poc_effect" CASCADE"#,
    )
    .execute(pool)
    .await?;
    setup(pool).await
}
