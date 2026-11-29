//! 故障注入シナリオの統合テスト。検証用 Postgres が要る。
//! `POC_OUTBOX_DATABASE_URL`（または `ENGAWA_TEST_DATABASE_URL`）が
//! なければ各テストは何もせずに終わる（`engawa-backend` の `tests/db_redis.rs` と
//! 同じ方針）。
//!
//! テスト用 DB は `packages/backend/test/compose.yml` の
//! `postgres:15`（127.0.0.1:54312、trust 認証、db `test-cherrypick`）を想定する。

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use sqlx::{PgPool, postgres::PgPoolOptions};
use tokio::sync::Mutex;

use engawa_poc_outbox::scenario::{self, Report};

/// 全シナリオが同じ `poc_*` テーブルを `reset` して使い、seq が 1 から
/// 始まることを前提にしている。`cargo test` の既定は並列実行なので、
/// テスト同士が DROP/CREATE をまたいで壊し合わないよう直列化する。
static SERIAL: Mutex<()> = Mutex::const_new(());

async fn pool() -> Option<PgPool> {
    let Ok(url) = std::env::var("POC_OUTBOX_DATABASE_URL")
        .or_else(|_| std::env::var("ENGAWA_TEST_DATABASE_URL"))
    else {
        return None;
    };
    PgPoolOptions::new()
        .max_connections(3)
        .connect(&url)
        .await
        .ok()
}

async fn run(scenario: impl std::future::Future<Output = anyhow::Result<Report>>) -> Report {
    let report = scenario.await.expect("シナリオがエラーを返した");
    assert!(report.passed(), "{report:?}");
    report
}

macro_rules! fault_test {
    ($name:ident) => {
        #[tokio::test]
        async fn $name() {
            let Some(pool) = pool().await else { return };
            let _serial = SERIAL.lock().await;
            run(scenario::$name(&pool)).await;
        }
    };
}

fault_test!(response_loss_write_retry);
fault_test!(crash_before_relay_sweep);
fault_test!(crash_after_enqueue_dedup);
fault_test!(worker_kill_stalled_rescue);
fault_test!(lease_expiry_two_relays);
fault_test!(ordering_same_subject);
fault_test!(drain_rerun_idempotent);
