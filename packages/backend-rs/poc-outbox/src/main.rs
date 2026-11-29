//! PoC のシナリオ実行器。検証用 Postgres に接続して全部の故障注入シナリオを
//! 流し、結果を 1 行 1 JSON で標準出力に出す。終了コードは失敗があれば 1。
//!
//! ```sh
//! POC_OUTBOX_DATABASE_URL='postgres://postgres@127.0.0.1:54312/test-cherrypick' \
//!   cargo run
//! ```

use std::time::Duration;

use anyhow::{Context, Result};
use sqlx::postgres::PgPoolOptions;

use engawa_poc_outbox::scenario;

#[tokio::main]
async fn main() -> Result<()> {
    let url = std::env::var("POC_OUTBOX_DATABASE_URL")
        .or_else(|_| std::env::var("ENGAWA_TEST_DATABASE_URL"))
        .context("POC_OUTBOX_DATABASE_URL（または ENGAWA_TEST_DATABASE_URL）を指定してください")?;

    let pool = PgPoolOptions::new()
        .max_connections(3)
        .acquire_timeout(Duration::from_secs(10))
        .connect(&url)
        .await
        .context("検証用 Postgres に接続できません")?;

    engawa_poc_outbox::setup(&pool).await?;

    let mut all_ok = true;
    for report in scenario::run_all(&pool).await {
        match report {
            Ok(report) => {
                all_ok &= report.passed();
                println!("{}", serde_json::to_string(&report)?);
            }
            Err(err) => {
                all_ok = false;
                println!(
                    "{}",
                    serde_json::json!({
                        "scenario": null,
                        "error": format!("{err:#}"),
                    })
                );
            }
        }
    }

    std::process::exit(if all_ok { 0 } else { 1 });
}
