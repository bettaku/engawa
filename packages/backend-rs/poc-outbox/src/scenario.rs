//! 計画書 §8.2 の故障注入シナリオ。各関数は検証用 DB を `reset` してから
//! シナリオを実行し、不変条件ごとの成否を `Report` にして返す。
//!
//! `main.rs`（`cargo run`）と `tests/faults.rs`（`cargo test`）の両方から呼ぶ。

use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::json;
use sqlx::PgPool;

use crate::{
    CrashPoint, JobRow, OutboxRow, ProcessOutcome, RelayOutcome, WriteOutcome, claim_job,
    claim_outbox, count_rows, deliveries, enqueue_job, give_up_outbox, job_id_for, mark_enqueued,
    process_job, relay_once, rescue_stalled, sweep_pending, write_op,
};

/// 1 個の不変条件の成否。
#[derive(Debug, Serialize)]
pub struct Check {
    pub name: &'static str,
    pub ok: bool,
    pub detail: String,
}

/// シナリオの実行結果。
#[derive(Debug, Serialize)]
pub struct Report {
    pub scenario: &'static str,
    pub checks: Vec<Check>,
}

impl Report {
    pub fn passed(&self) -> bool {
        self.checks.iter().all(|c| c.ok)
    }
}

fn check(name: &'static str, ok: bool, detail: impl Into<String>) -> Check {
    Check {
        name,
        ok,
        detail: detail.into(),
    }
}

const LEASE: f64 = 5.0;
const LOCK: f64 = 5.0;

fn payload() -> serde_json::Value {
    json!({"to": "followers"})
}

/// 最新の outbox レコードを seq で読む（検査用）。
async fn outbox_row(pool: &PgPool, seq: i64) -> Result<Option<OutboxRow>> {
    let row = sqlx::query_as::<_, OutboxRow>(
        r#"SELECT "seq",
                  "operationId" AS operation_id,
                  "subject",
                  "kind",
                  "payload",
                  "attempts",
                  "lockedUntil" AS locked_until,
                  "enqueuedAt" AS enqueued_at
           FROM "poc_outbox" WHERE "seq" = $1"#,
    )
    .bind(seq)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

async fn job_state(pool: &PgPool, job_id: &str) -> Result<Option<String>> {
    let state =
        sqlx::query_scalar::<_, String>(r#"SELECT "state" FROM "poc_queue" WHERE "jobId" = $1"#)
            .bind(job_id)
            .fetch_optional(pool)
            .await?;
    Ok(state)
}

/// シナリオ1: 書き込みコミット後の応答消失 → 呼び出し側の再試行。
/// 期待: 業務行・outbox・ジョブ・副作用はすべて 1 回分だけ。
pub async fn response_loss_write_retry(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    let first = write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;
    // ここで応答が失われたとする（クライアントは成否を知らずに再試行する）。
    let retry = write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;

    checks.push(check(
        "first write creates",
        first == WriteOutcome::Created,
        format!("{first:?}"),
    ));
    checks.push(check(
        "retry is duplicate",
        retry == WriteOutcome::Duplicate,
        format!("{retry:?}"),
    ));
    checks.push(check(
        "op rows = 1",
        count_rows(pool, "poc_op").await? == 1,
        "業務行が二重に作られない",
    ));
    checks.push(check(
        "outbox rows = 1",
        count_rows(pool, "poc_outbox").await? == 1,
        "outbox レコードが二重に作られない",
    ));

    let outcome = relay_once(pool, 1, LEASE, None).await?;
    checks.push(check(
        "relay enqueues once",
        matches!(outcome, RelayOutcome::Enqueued { .. }),
        format!("{outcome:?}"),
    ));

    let job = claim_job(pool, &job_id_for(1), LOCK)
        .await?
        .context("job が claim できない")?;
    let processed = process_job(pool, &job, None).await?;
    checks.push(check(
        "worker applies once",
        matches!(processed, ProcessOutcome::Applied),
        format!("{processed:?}"),
    ));
    checks.push(check(
        "deliveries = 1",
        deliveries(pool, "op-1").await? == Some(1),
        "副作用はちょうど 1 回",
    ));
    checks.push(check(
        "queue rows = 1",
        count_rows(pool, "poc_queue").await? == 1,
        "ジョブが二重に投入されない",
    ));

    Ok(Report {
        scenario: "response_loss_write_retry",
        checks,
    })
}

/// シナリオ2: outbox 投入前（書き込みコミット直後）にプロセス停止。
/// 期待: レコードは残り、sweep が拾って中継・処理まで届く。
pub async fn crash_before_relay_sweep(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;
    // ここで書き込み側プロセスが死んだとする（claim も enqueue も走っていない）。

    let pending = sweep_pending(pool, 0.0, 100).await?;
    checks.push(check(
        "sweep finds abandoned record",
        pending == vec![1],
        format!("{pending:?}"),
    ));

    let outcome = relay_once(pool, pending[0], LEASE, None).await?;
    checks.push(check(
        "swept record relays",
        matches!(outcome, RelayOutcome::Enqueued { .. }),
        format!("{outcome:?}"),
    ));

    let job = claim_job(pool, &job_id_for(1), LOCK)
        .await?
        .context("job が claim できない")?;
    process_job(pool, &job, None).await?;
    checks.push(check(
        "deliveries = 1",
        deliveries(pool, "op-1").await? == Some(1),
        "停止→再開で欠落しない",
    ));

    Ok(Report {
        scenario: "crash_before_relay_sweep",
        checks,
    })
}

/// シナリオ3: enqueue 成功後・`enqueuedAt` 記録前に停止（投入応答消失）。
/// 期待: 再中継でジョブは dedup され、`enqueuedAt` は新しい世代で記録できる。
pub async fn crash_after_enqueue_dedup(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;

    // リース 0 秒で claim → enqueue → 停止。レコードはロック切れ・未記録のまま残る。
    let crashed = relay_once(pool, 1, 0.0, Some(CrashPoint::AfterEnqueue)).await?;
    checks.push(check(
        "first relay crashed after enqueue",
        matches!(crashed, RelayOutcome::CrashedAt(CrashPoint::AfterEnqueue)),
        format!("{crashed:?}"),
    ));
    checks.push(check(
        "queue rows = 1 after crash",
        count_rows(pool, "poc_queue").await? == 1,
        "enqueue は届いている",
    ));

    // sweep（または再試行した中継）がもう一度走る。
    let second = relay_once(pool, 1, LEASE, None).await?;
    checks.push(check(
        "second relay enqueues with dedup",
        matches!(
            second,
            RelayOutcome::Enqueued {
                deduplicated: true,
                ..
            }
        ),
        format!("{second:?}"),
    ));
    checks.push(check(
        "queue rows still = 1",
        count_rows(pool, "poc_queue").await? == 1,
        "同じ jobId の追加は重複しない",
    ));
    let row = outbox_row(pool, 1).await?.context("outbox 行がない")?;
    checks.push(check(
        "enqueuedAt recorded",
        row.enqueued_at.is_some(),
        format!("attempts={}", row.attempts),
    ));

    let job = claim_job(pool, &job_id_for(1), LOCK)
        .await?
        .context("job が claim できない")?;
    process_job(pool, &job, None).await?;
    checks.push(check(
        "deliveries = 1",
        deliveries(pool, "op-1").await? == Some(1),
        "中継の再実行でも副作用は 1 回",
    ));

    Ok(Report {
        scenario: "crash_after_enqueue_dedup",
        checks,
    })
}

/// シナリオ4: worker が副作用コミット後・ack 前に強制終了（ack 消失）。
/// 期待: stalled 救出で再配送されるが、台帳により副作用は 1 回。
pub async fn worker_kill_stalled_rescue(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;
    relay_once(pool, 1, LEASE, None).await?;

    // ロック 0 秒で claim し、副作用コミット後に落ちる。ジョブは active のまま残る。
    let job = claim_job(pool, &job_id_for(1), 0.0)
        .await?
        .context("job が claim できない")?;
    let crashed = process_job(pool, &job, Some(CrashPoint::AfterApply)).await?;
    checks.push(check(
        "worker crashed after apply",
        matches!(crashed, ProcessOutcome::Crashed),
        format!("{crashed:?}"),
    ));
    checks.push(check(
        "deliveries = 1 after crash",
        deliveries(pool, "op-1").await? == Some(1),
        "副作用はコミット済み",
    ));

    let rescued = rescue_stalled(pool).await?;
    checks.push(check(
        "stalled job rescued",
        rescued == vec![job_id_for(1)],
        format!("{rescued:?}"),
    ));

    // 再配送: 台帳にあるので副作用を飛ばして ack だけする。
    let job2 = claim_job(pool, &job_id_for(1), LOCK)
        .await?
        .context("再配送の claim ができない")?;
    let second = process_job(pool, &job2, None).await?;
    checks.push(check(
        "redelivery skips effect",
        matches!(second, ProcessOutcome::AlreadyApplied),
        format!("{second:?}"),
    ));
    checks.push(check(
        "deliveries still = 1",
        deliveries(pool, "op-1").await? == Some(1),
        "ack 消失で副作用が二重にならない",
    ));
    let state = job_state(pool, &job_id_for(1))
        .await?
        .context("job がない")?;
    checks.push(check(
        "job completed",
        state == "completed",
        format!("state={state}"),
    ));

    Ok(Report {
        scenario: "worker_kill_stalled_rescue",
        checks,
    })
}

/// シナリオ5: 中継のロック期限切れ。A が claim して応答を失う間に B が
/// claim し直す。期待: jobId dedup でジョブは 1 つ、`enqueuedAt` の記録は
/// 新しい世代だけが成功し、古い世代の書き込みは世代不一致で捨てられる。
pub async fn lease_expiry_two_relays(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    write_op(pool, "op-1", "note-1", "deliver", "body", &payload()).await?;

    // A: リース 0 秒で claim（すぐ期限切れになる）。
    let a = claim_outbox(pool, 1, 0.0)
        .await?
        .context("A が claim できない")?;
    checks.push(check(
        "A claims gen 1",
        a.attempts == 1,
        format!("{}", a.attempts),
    ));

    // B: A のロック切れを拾って claim し直し、enqueue → mark まで行う。
    let b = claim_outbox(pool, 1, LEASE)
        .await?
        .context("B が claim できない")?;
    checks.push(check(
        "B claims gen 2",
        b.attempts == 2,
        format!("{}", b.attempts),
    ));
    let added_b = enqueue_job(
        pool,
        &job_id_for(b.seq),
        &b.kind,
        &b.operation_id,
        &b.payload,
    )
    .await?;
    let marked_b = mark_enqueued(pool, b.seq, b.attempts).await?;
    checks.push(check("B enqueues", added_b, "B がジョブを追加"));
    checks.push(check("B marks", marked_b, "B の世代で記録できる"));

    // A が目覚めて処理を再開する。enqueue は dedup、mark は世代不一致。
    let added_a = enqueue_job(
        pool,
        &job_id_for(a.seq),
        &a.kind,
        &a.operation_id,
        &a.payload,
    )
    .await?;
    let marked_a = mark_enqueued(pool, a.seq, a.attempts).await?;
    checks.push(check(
        "A enqueue deduplicated",
        !added_a,
        "A の重複投入は jobId で弾かれる",
    ));
    checks.push(check(
        "A mark rejected",
        !marked_a,
        "古い世代の mark は 0 行で失敗",
    ));
    checks.push(check(
        "queue rows = 1",
        count_rows(pool, "poc_queue").await? == 1,
        "ジョブは 1 つだけ",
    ));
    checks.push(check(
        "enqueuedAt recorded once",
        outbox_row(pool, 1)
            .await?
            .context("outbox 行がない")?
            .enqueued_at
            .is_some(),
        "B の記録だけが残る",
    ));

    Ok(Report {
        scenario: "lease_expiry_two_relays",
        checks,
    })
}

/// シナリオ6: 同一 subject の seq 順序。後続レコードは前方が未処理の間
/// claim できない。期待: `note_outbox` と同じく同一対象の操作順序が守られる。
pub async fn ordering_same_subject(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    write_op(pool, "op-a", "note-1", "deliver", "a", &payload()).await?;
    write_op(pool, "op-b", "note-1", "deliver", "b", &payload()).await?;

    // seq=2（op-b）を先に中継しようとしても、seq=1 が未処理なので取れない。
    let out_of_order = relay_once(pool, 2, LEASE, None).await?;
    checks.push(check(
        "later seq not claimable first",
        matches!(out_of_order, RelayOutcome::NotClaimable),
        format!("{out_of_order:?}"),
    ));

    let first = relay_once(pool, 1, LEASE, None).await?;
    checks.push(check(
        "earlier seq relays",
        matches!(first, RelayOutcome::Enqueued { .. }),
        format!("{first:?}"),
    ));
    let second = relay_once(pool, 2, LEASE, None).await?;
    checks.push(check(
        "later seq relays after",
        matches!(second, RelayOutcome::Enqueued { .. }),
        format!("{second:?}"),
    ));

    Ok(Report {
        scenario: "ordering_same_subject",
        checks,
    })
}

/// シナリオ7: 全体を一度通した後、sweep と再処理をもう一度流す。
/// 期待: 二周目は何も起きず、副作用回数は変わらない（drain の冪等性）。
/// あわせて、試行上限で放棄したレコードが後続の順序ブロックを解くことも見る。
pub async fn drain_rerun_idempotent(pool: &PgPool) -> Result<Report> {
    crate::reset(pool).await?;
    let mut checks = Vec::new();

    for op in ["op-1", "op-2"] {
        write_op(pool, op, "note-1", "deliver", "body", &payload()).await?;
    }
    for seq in [1i64, 2] {
        relay_once(pool, seq, LEASE, None).await?;
        let job: JobRow = claim_job(pool, &job_id_for(seq), LOCK)
            .await?
            .context("job が claim できない")?;
        process_job(pool, &job, None).await?;
    }

    // 二周目: 滞留も新しいジョブも増えない。
    let pending = sweep_pending(pool, 0.0, 100).await?;
    checks.push(check(
        "nothing left for sweep",
        pending.is_empty(),
        format!("{pending:?}"),
    ));
    for op in ["op-1", "op-2"] {
        checks.push(check(
            "deliveries stays 1",
            deliveries(pool, op).await? == Some(1),
            op.to_string(),
        ));
    }

    // 放棄のモデル: seq=3 を新しく書いて give_up すると、後続 seq=4 が
    // 順序ブロックを解けて中継できる（既存実装が諦めて削除する挙動に相当）。
    write_op(pool, "op-3", "note-1", "deliver", "body", &payload()).await?;
    write_op(pool, "op-4", "note-1", "deliver", "body", &payload()).await?;
    give_up_outbox(pool, 3).await?;
    let fourth = relay_once(pool, 4, LEASE, None).await?;
    checks.push(check(
        "give-up unblocks subject",
        matches!(fourth, RelayOutcome::Enqueued { .. }),
        format!("{fourth:?}"),
    ));

    Ok(Report {
        scenario: "drain_rerun_idempotent",
        checks,
    })
}

/// `cargo run` で全部走らせるシナリオの一覧。
pub async fn run_all(pool: &PgPool) -> Vec<Result<Report>> {
    let mut out = Vec::new();
    out.push(response_loss_write_retry(pool).await);
    out.push(crash_before_relay_sweep(pool).await);
    out.push(crash_after_enqueue_dedup(pool).await);
    out.push(worker_kill_stalled_rescue(pool).await);
    out.push(lease_expiry_two_relays(pool).await);
    out.push(ordering_same_subject(pool).await);
    out.push(drain_rerun_idempotent(pool).await);
    out
}
