// SPDX-License-Identifier: AGPL-3.0-only
//
// RUST-08 PoC: Node.jsのBullMQ Workerから内部RPCで呼ばれる「移行済みジョブ処理」の模擬。
//
// - Unix socket（既定）またはTCPでHTTP/JSONを受ける（ADR-0006 要判断#2の第一候補）
// - POST /jobs: `{ operationId, workMs, dedup }`
//     - dedup=true かつ同じ operationId が done      → 即座に done を返す（executionsは増えない）
//     - dedup=true かつ同じ operationId が running   → 完了を待って done を返す（attach）
//     - それ以外                                     → workMs ミリ秒の処理を実行して done を返す
// - GET /operations/{operationId}: 処理状態の照会（計画§9「operation IDで結果を照会」）
// - GET /operations: すべての処理状態
// - GET /healthz: 生存確認
//
// 処理本体は detached task（tokio::spawn）で実行する。axum/hyper はクライアント切断で
// ハンドラの future を drop するため、ハンドラ内で処理を await すると切断と同時に止まる。
// 処理を切り離せば、切断・タイムアウトが起きても処理は完了まで継続し、
// 再呼び出しは running の op に attach できる。
// 実行のたびに executions.jsonl へ1行書くので、Node側の再試行による二重実行を数えられる。

use std::{
    collections::HashMap,
    fs::OpenOptions,
    io::Write,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use tokio::{net::UnixListener, sync::Notify};

#[derive(Clone)]
struct AppState {
    ops: Arc<Mutex<HashMap<String, Op>>>,
    token: String,
    log_path: String,
    // op が done になったことを待っている呼び出しに知らせる（ポーリングの間隔を往復の費用に入れない）
    done: Arc<Notify>,
    // POC_QUIET=1 のとき、要求ごとの標準エラー出力と executions.jsonl への記録をしない（計測用）
    quiet: bool,
}

struct Op {
    status: &'static str, // "running" | "done"
    started_ms: u64,
    finished_ms: Option<u64>,
    executions: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobRequest {
    operation_id: String,
    work_ms: u64,
    #[serde(default)]
    dedup: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JobResponse {
    operation_id: String,
    status: &'static str,
    attached: bool,
    already_done: bool,
    executions: u32,
    started_ms: u64,
    finished_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpView {
    operation_id: String,
    status: &'static str,
    executions: u32,
    started_ms: u64,
    finished_ms: Option<u64>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn log_event(state: &AppState, event: &str, op: &str, executions: u32) {
    if state.quiet {
        return;
    }
    let line = serde_json::json!({
        "t": now_ms(),
        "event": event,
        "operationId": op,
        "executions": executions,
    });
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&state.log_path)
    {
        let _ = writeln!(f, "{line}");
    }
}

fn authorized(state: &AppState, headers: &HeaderMap) -> bool {
    headers.get("x-internal-auth").and_then(|v| v.to_str().ok()) == Some(state.token.as_str())
}

async fn post_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<JobRequest>,
) -> Result<Json<JobResponse>, StatusCode> {
    if !authorized(&state, &headers) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if !state.quiet {
        eprintln!(
            "[rust-worker] POST /jobs op={} workMs={} dedup={} trace={}",
            req.operation_id,
            req.work_ms,
            req.dedup,
            headers
                .get("x-trace-id")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-")
        );
    }

    enum Action {
        Execute { executions: u32 },
        Attach,
        AlreadyDone,
    }

    let action = {
        let mut ops = match state.ops.lock() {
            Ok(o) => o,
            Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR),
        };
        match ops.get_mut(&req.operation_id) {
            Some(op) if req.dedup && op.status == "done" => Action::AlreadyDone,
            Some(op) if req.dedup && op.status == "running" => Action::Attach,
            Some(op) => {
                // dedupなしの再実行。実行回数だけ数える。
                op.executions += 1;
                op.status = "running";
                op.started_ms = now_ms();
                op.finished_ms = None;
                Action::Execute {
                    executions: op.executions,
                }
            }
            None => {
                ops.insert(
                    req.operation_id.clone(),
                    Op {
                        status: "running",
                        started_ms: now_ms(),
                        finished_ms: None,
                        executions: 1,
                    },
                );
                Action::Execute { executions: 1 }
            }
        }
    };

    match action {
        Action::Execute { executions } => {
            log_event(&state, "start", &req.operation_id, executions);

            // 処理本体は detached task で実行する。
            // axum/hyper はクライアント切断でこのハンドラの future を drop するため、
            // ここで直接 await すると切断と同時に処理が止まり、op が running のまま残る。
            {
                let work_state = state.clone();
                let work_op = req.operation_id.clone();
                let work_ms = req.work_ms;
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(work_ms)).await;
                    let finished = now_ms();
                    if let Ok(mut ops) = work_state.ops.lock()
                        && let Some(op) = ops.get_mut(&work_op)
                    {
                        op.status = "done";
                        op.finished_ms = Some(finished);
                    }
                    log_event(&work_state, "done", &work_op, executions);
                    work_state.done.notify_waiters();
                });
            }

            // ハンドラは完了だけを待つ。切断でこの future が drop されても処理は継続する。
            wait_until_done(&state, &req.operation_id).await?;
            op_response(&state, &req.operation_id, false, false)
        }
        Action::Attach => {
            log_event(&state, "attach", &req.operation_id, 0);
            wait_until_done(&state, &req.operation_id).await?;
            op_response(&state, &req.operation_id, true, false)
        }
        Action::AlreadyDone => op_response(&state, &req.operation_id, false, true),
    }
}

// 実行中の op が done になるまで待つ。完了の通知（Notify）で起き、取りこぼしに備えて
// 50ms ごとにも状態を見る。通知は状態を見る前に登録するので、その間の完了も逃さない。
async fn wait_until_done(state: &AppState, operation_id: &str) -> Result<(), StatusCode> {
    loop {
        let notified = state.done.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let status = {
            let ops = state
                .ops
                .lock()
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            ops.get(operation_id).map(|op| op.status)
        };
        match status {
            Some("running") => {
                let _ = tokio::time::timeout(Duration::from_millis(50), notified).await;
                continue;
            }
            Some(_) => return Ok(()),
            None => return Err(StatusCode::INTERNAL_SERVER_ERROR),
        }
    }
}

fn op_response(
    state: &AppState,
    operation_id: &str,
    attached: bool,
    already_done: bool,
) -> Result<Json<JobResponse>, StatusCode> {
    let ops = state
        .ops
        .lock()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    match ops.get(operation_id) {
        Some(op) => Ok(Json(JobResponse {
            operation_id: operation_id.to_owned(),
            status: "done",
            attached,
            already_done,
            executions: op.executions,
            started_ms: op.started_ms,
            finished_ms: op.finished_ms,
        })),
        None => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn to_view(id: &str, op: &Op) -> OpView {
    OpView {
        operation_id: id.to_owned(),
        status: op.status,
        executions: op.executions,
        started_ms: op.started_ms,
        finished_ms: op.finished_ms,
    }
}

async fn get_operation(
    State(state): State<AppState>,
    Path(operation_id): Path<String>,
) -> Result<Json<OpView>, StatusCode> {
    let ops = state
        .ops
        .lock()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    match ops.get(&operation_id) {
        Some(op) => Ok(Json(to_view(&operation_id, op))),
        None => Err(StatusCode::NOT_FOUND),
    }
}

async fn list_operations(State(state): State<AppState>) -> Json<Vec<OpView>> {
    let views = match state.ops.lock() {
        Ok(ops) => ops.iter().map(|(id, op)| to_view(id, op)).collect(),
        Err(_) => Vec::new(),
    };
    Json(views)
}

async fn healthz() -> &'static str {
    "ok"
}

#[tokio::main]
async fn main() {
    let sock_path =
        std::env::var("POC_SOCK").unwrap_or_else(|_| "/tmp/engawa-poc-queue.sock".into());
    let token = std::env::var("POC_TOKEN").unwrap_or_else(|_| "dev-poc-token".into());
    let log_path = std::env::var("POC_LOG").unwrap_or_else(|_| "executions.jsonl".into());
    let tcp_addr = std::env::var("POC_TCP").ok(); // 例: 127.0.0.1:3911

    let state = AppState {
        ops: Arc::new(Mutex::new(HashMap::new())),
        token,
        log_path,
        done: Arc::new(Notify::new()),
        quiet: std::env::var("POC_QUIET").is_ok_and(|v| v == "1"),
    };

    let app = Router::new()
        .route("/jobs", post(post_job))
        .route("/operations", get(list_operations))
        .route("/operations/{operation_id}", get(get_operation))
        .route("/healthz", get(healthz))
        .with_state(state);

    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = match UnixListener::bind(&sock_path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[rust-worker] failed to bind {sock_path}: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("[rust-worker] listening on unix:{sock_path}");

    if let Some(addr) = tcp_addr {
        let tcp_listener = match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[rust-worker] failed to bind tcp:{addr}: {e}");
                std::process::exit(1);
            }
        };
        eprintln!("[rust-worker] listening on tcp:{addr}");
        let app_tcp = app.clone();
        tokio::spawn(async move {
            let _ = axum::serve(tcp_listener, app_tcp).await;
        });
    }

    if let Err(e) = axum::serve(unix_listener, app).await {
        eprintln!("[rust-worker] serve error: {e}");
        std::process::exit(1);
    }
}
