// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08（c18）: bullmq-official（Rust）側の投入・処理・照会を行う小さな CLI。
// 組み合わせの試験は node/interop.mjs が回し、このバイナリを子プロセスとして呼ぶ。
//
//   poc-queue-interop add <queue> <spec-json>   ジョブを1件入れ、{"id": ...} を出す
//   poc-queue-interop get <queue> <job-id>      ジョブの状態を JSON で出す（ないときは null）
//   poc-queue-interop open <queue> <prefix>     指定の prefix で Queue を開けるかだけを確かめる
//   poc-queue-interop worker <queue>            worker を動かし、イベントを1行1件の JSON で出す。
//                                               標準入力が閉じたら close(10000) して終わる
//   poc-queue-interop cron                      cron の次回時刻を計算する（Redis は使わない）。標準入力の
//                                               「<tz>\t<pattern>\t<基準のepoch ms>」1行ごとに、次回の
//                                               epoch ms か `ERR <理由>` を1行出す。tz が `-` なら指定なし
//
// spec-json: {"name": "...", "data": {...}, "opts": {"jobId", "attempts", "backoffFixed",
//             "delay", "removeOnComplete"}}
//
// ジョブの data で処理を変える（Node 側の processor と同じ意味）:
//   sleepMs        処理にかける時間
//   failTimes      attemptsMade がこの値より小さい間は失敗させる
//   unrecoverable  true なら Unrecoverable で失敗させる（再試行しない）
//
// 環境変数: INTEROP_REDIS_URL（既定 redis://127.0.0.1:56312）、INTEROP_PREFIX（既定 engawapoc）、
// INTEROP_CONCURRENCY、INTEROP_LOCK_MS、INTEROP_STALLED_MS、INTEROP_MAX_STALLED。

use std::{
    io::Write,
    process::ExitCode,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bullmq::{
    Error, Job, Queue, QueueOptions, Worker, WorkerOptions,
    job_scheduler::next_cron_millis,
    options::RedisConnectionOptions,
    types::{BackoffStrategy, RemoveOnFinish},
    worker::{CancellationToken, WorkerEvent},
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, stdin};

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn connection() -> RedisConnectionOptions {
    let url = std::env::var("INTEROP_REDIS_URL")
        .unwrap_or_else(|_| "redis://127.0.0.1:56312".to_string());
    RedisConnectionOptions::new().url(url)
}

fn prefix() -> String {
    std::env::var("INTEROP_PREFIX").unwrap_or_else(|_| "engawapoc".to_string())
}

async fn open_queue(name: &str, prefix: &str) -> Result<Queue, Error> {
    Queue::with_options(
        name,
        QueueOptions::new().connection(connection()).prefix(prefix),
    )
    .await
}

fn emit(v: Value) {
    println!("{v}");
}

async fn cmd_add(queue: &str, spec: &str) -> Result<(), Error> {
    let spec: Value = serde_json::from_str(spec)?;
    let q = open_queue(queue, &prefix()).await?;
    let name = spec["name"].as_str().unwrap_or("interop");
    let opts = &spec["opts"];
    let mut add = q.add(name, spec["data"].clone());
    if let Some(id) = opts["jobId"].as_str() {
        add = add.job_id(id);
    }
    if let Some(n) = opts["attempts"].as_u64() {
        add = add.attempts(u32::try_from(n).unwrap_or(u32::MAX));
    }
    if let Some(ms) = opts["backoffFixed"].as_u64() {
        add = add.backoff(BackoffStrategy::Fixed(ms));
    }
    if let Some(ms) = opts["delay"].as_u64() {
        add = add.delay(Duration::from_millis(ms));
    }
    if let Some(b) = opts["removeOnComplete"].as_bool() {
        add = add.remove_on_complete(RemoveOnFinish::Bool(b));
    }
    let job = add.await?;
    emit(json!({ "id": job.id() }));
    q.close().await;
    Ok(())
}

async fn cmd_get(queue: &str, id: &str) -> Result<(), Error> {
    let q = open_queue(queue, &prefix()).await?;
    match q.get_job(id).await? {
        None => emit(Value::Null),
        Some(job) => {
            let state = q.get_job_state(id).await?;
            emit(json!({
                "id": job.id(),
                "state": state.as_str(),
                "attemptsMade": job.attempts_made(),
                "attemptsStarted": job.attempts_started(),
                "returnvalue": job.returnvalue(),
                "failedReason": job.failed_reason(),
                "data": job.data(),
                "processedOn": job.processed_on(),
                "finishedOn": job.finished_on(),
            }));
        }
    }
    q.close().await;
    Ok(())
}

async fn cmd_open(queue: &str, prefix: &str) -> Result<(), Error> {
    match open_queue(queue, prefix).await {
        Ok(q) => {
            emit(json!({ "ok": true }));
            q.close().await;
        }
        Err(e) => emit(json!({ "ok": false, "error": e.to_string() })),
    }
    Ok(())
}

async fn process(job: Job, _token: CancellationToken) -> Result<Value, Error> {
    let data = job.data().clone();
    emit(json!({
        "t": now_ms(), "event": "active", "jobId": job.id(),
        "attemptsMade": job.attempts_made(),
    }));
    if let Some(ms) = data["sleepMs"].as_u64() {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }
    if data["unrecoverable"].as_bool() == Some(true) {
        return Err(Error::Unrecoverable("interop unrecoverable".to_string()));
    }
    let fail_times = data["failTimes"].as_u64().unwrap_or(0);
    if u64::from(job.attempts_made()) < fail_times {
        return Err(Error::ProcessingError(format!(
            "interop fail attempt={}",
            job.attempts_made()
        )));
    }
    Ok(json!({
        "by": "rust",
        "attemptsMade": job.attempts_made(),
        "attemptsStarted": job.attempts_started(),
        "echo": data["payload"],
    }))
}

async fn cmd_worker(queue: &str) -> Result<(), Error> {
    let lock_ms = env_u64("INTEROP_LOCK_MS", 5000);
    let opts = WorkerOptions::new()
        .connection(connection())
        .prefix(prefix())
        .concurrency(usize::try_from(env_u64("INTEROP_CONCURRENCY", 1)).unwrap_or(1))
        .lock_duration(Duration::from_millis(lock_ms))
        .lock_renew_time(Duration::from_millis(lock_ms / 2))
        .stalled_interval(Duration::from_millis(env_u64("INTEROP_STALLED_MS", 3000)))
        .max_stalled_count(u32::try_from(env_u64("INTEROP_MAX_STALLED", 1)).unwrap_or(1));
    let worker = Worker::with_options(queue, process, opts).await?;

    let events = async {
        while let Some(ev) = worker.next_event().await {
            let v = match ev {
                WorkerEvent::Completed { job_id, result } => {
                    json!({ "event": "completed", "jobId": job_id, "result": result })
                }
                WorkerEvent::Failed { job_id, error } => {
                    json!({ "event": "failed", "jobId": job_id, "err": error })
                }
                WorkerEvent::Stalled { job_id } => json!({ "event": "stalled", "jobId": job_id }),
                WorkerEvent::Error(e) => json!({ "event": "error", "err": e }),
                WorkerEvent::Ready => json!({ "event": "ready" }),
                WorkerEvent::Closed => json!({ "event": "closed" }),
                _ => continue,
            };
            let mut v = v;
            v["t"] = json!(now_ms());
            emit(v);
        }
    };
    // 標準入力が閉じたら止める（親が stdin を end する）。SIGKILL の試験では親が殺す。
    let wait_stdin = async {
        let mut buf = [0u8; 64];
        let mut input = stdin();
        while input.read(&mut buf).await.map(|n| n > 0).unwrap_or(false) {}
    };
    tokio::select! {
        () = events => {}
        () = wait_stdin => {}
    }
    let started = now_ms();
    worker.close(10_000).await?;
    emit(json!({ "t": now_ms(), "event": "exit", "closeMs": now_ms() - started }));
    Ok(())
}

/// 定期ジョブの次回時刻を、SDK がスケジューラーで使う関数（`next_cron_millis`）でそのまま計算する。
fn cmd_cron() -> std::io::Result<()> {
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    for line in std::io::stdin().lines() {
        let line = line?;
        let mut cols = line.split('\t');
        let (Some(tz), Some(pattern), Some(Ok(ms))) =
            (cols.next(), cols.next(), cols.next().map(str::parse))
        else {
            writeln!(out, "ERR bad input")?;
            continue;
        };
        match next_cron_millis(pattern, ms, (tz != "-").then_some(tz), None) {
            Ok(Some(next)) => writeln!(out, "{next}")?,
            Ok(None) => writeln!(out, "ERR none")?,
            Err(e) => writeln!(out, "ERR {e}")?,
        }
    }
    out.flush()?;
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg = |i: usize| args.get(i).map(String::as_str).unwrap_or_default();
    let result = match arg(0) {
        "add" => cmd_add(arg(1), arg(2)).await,
        "get" => cmd_get(arg(1), arg(2)).await,
        "open" => cmd_open(arg(1), arg(2)).await,
        "worker" => cmd_worker(arg(1)).await,
        "cron" => cmd_cron().map_err(|e| Error::InvalidConfig(e.to_string())),
        _ => {
            eprintln!("usage: poc-queue-interop add|get|open|worker <queue> ...");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            emit(json!({ "error": e.to_string() }));
            ExitCode::FAILURE
        }
    }
}
