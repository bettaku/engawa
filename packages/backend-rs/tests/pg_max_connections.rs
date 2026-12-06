// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! PostgreSQLのサーバー側の接続上限（`max_connections`）に達したときの試験
//! （`docs/rust-migration/fault-injection.md` の #11）。
//!
//! 接続を埋め尽くすので、`max_connections`を小さくした**専用の**PostgreSQL
//! （`tests/compose.pg-max-connections.yml`）に向ける。`ENGAWA_TEST_PG_LIMITED_URL`と
//! `ENGAWA_TEST_REDIS_URL`の両方があるときだけ実行し、なければskipする。
//! 共有のDBを誤って埋めないよう、`max_connections`が[`MAX_ALLOWED_SERVER_LIMIT`]を超えるDBでは失敗させる。
//!
//! 実バイナリを起動し、次の2つの場面で `/healthz`・`POST /api/ping`・`GET /api/emojis` と回復を確かめる。
//!
//! - A: 起動したときから上限に達している（プールはまだ接続を持たない）
//! - B: 動いている間に上限に達する（プールは接続を1本持っている）。その接続が切れた後

#![cfg(unix)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::Read;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sqlx::postgres::{PgConnectOptions, PgConnection};
use sqlx::{ConnectOptions, Connection};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const BIN: &str = env!("CARGO_BIN_EXE_engawa-backend");

/// 試験が埋め尽くしてよいサーバーの上限。これより大きいDBは共有のものとみなして試験を止める。
const MAX_ALLOWED_SERVER_LIMIT: i64 = 50;

/// バイナリの接続を見分ける`application_name`（`db.extra.application_name`）。
const APP_NAME: &str = "engawa-maxconn-test";

/// 上限超過のSQLSTATE（`too_many_connections`）。
const TOO_MANY_CONNECTIONS: &str = "53300";

// ---- 雑多なヘルパー（tests/fault_injection.rs と同型。試験ファイル間で共有する仕組みがないので複製する） ----

fn test_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("engawa-maxconn-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// 試験が途中で失敗しても子プロセスを残さない。
struct KillOnDrop(u32);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &self.0.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// 子の標準出力（構造化ログ）を別スレッドで読み続ける。読まないとパイプが詰まり、子が止まる。
fn collect_stdout(child: &mut Child) -> Arc<Mutex<String>> {
    let buf = Arc::new(Mutex::new(String::new()));
    let mut out = child.stdout.take().expect("piped stdout");
    let sink = Arc::clone(&buf);
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        while let Ok(n) = out.read(&mut chunk) {
            if n == 0 {
                break;
            }
            sink.lock()
                .unwrap()
                .push_str(&String::from_utf8_lossy(&chunk[..n]));
        }
    });
    buf
}

fn spawn_backend(config: &Path) -> Child {
    let mut cmd = Command::new(BIN);
    cmd.env("CHERRYPICK_CONFIG_YML", config)
        .env("CHERRYPICK_CONFIG_VALIDATION", "warn")
        .env("ENGAWA_SHUTDOWN_TIMEOUT_MS", "10000")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    for key in [
        "NODE_ENV",
        "PORT",
        "CHERRYPICK_URL",
        "DATABASE_DB",
        "DATABASE_USER",
        "DATABASE_PASSWORD",
        "CP_ONLY_QUEUE",
        "CP_ONLY_SERVER",
        "CP_NO_DAEMONS",
        "CP_NO_JOB_SCHEDULERS",
        "CP_DISABLE_CLUSTERING",
        "CP_VERBOSE",
        "CP_WITH_LOG_TIME",
        "CP_QUIET",
    ] {
        cmd.env_remove(key);
    }
    cmd.spawn().expect("spawn engawa-backend")
}

async fn wait_listen(addr: SocketAddr) {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match TcpStream::connect(addr).await {
            Ok(_) => return,
            Err(e) => {
                assert!(
                    Instant::now() < deadline,
                    "engawa-backend did not listen on {addr}: {e}"
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// 生HTTP/1.0で要求を送り、ステータスと所要時間を返す。
async fn http(addr: SocketAddr, method: &str, path: &str, body: Option<&str>) -> (u16, Duration) {
    let start = Instant::now();
    let mut s = TcpStream::connect(addr).await.unwrap();
    let req = match body {
        Some(b) => format!(
            "{method} {path} HTTP/1.0\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}",
            b.len()
        ),
        None => format!("{method} {path} HTTP/1.0\r\nHost: x\r\n\r\n"),
    };
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), s.read_to_end(&mut buf))
        .await
        .unwrap_or_else(|_| panic!("{method} {path}: no response in 30s"))
        .unwrap();
    let head = String::from_utf8_lossy(&buf);
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or_else(|| panic!("no status line in {head:?}"));
    (status, start.elapsed())
}

async fn healthz(addr: SocketAddr) -> (u16, Duration) {
    http(addr, "GET", "/healthz", None).await
}

async fn ping(addr: SocketAddr) -> (u16, Duration) {
    http(addr, "POST", "/api/ping", Some("{}")).await
}

async fn emojis(addr: SocketAddr) -> (u16, Duration) {
    http(addr, "GET", "/api/emojis", None).await
}

/// `/healthz`が`want`になるまで待ち、かかった時間を返す。
async fn wait_healthz(addr: SocketAddr, want: u16, limit: Duration) -> Duration {
    let start = Instant::now();
    loop {
        let (s, _) = healthz(addr).await;
        if s == want {
            return start.elapsed();
        }
        assert!(
            start.elapsed() < limit,
            "/healthz stayed {s}, want {want} within {limit:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn send_signal(child: &Child, sig: &str) {
    let status = Command::new("/bin/kill")
        .args([sig, &child.id().to_string()])
        .status()
        .expect("kill");
    assert!(status.success(), "kill {sig} {} failed", child.id());
}

fn wait_exit(child: &mut Child, limit: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return status;
        }
        assert!(
            Instant::now() < deadline,
            "process did not exit in {limit:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ---- 接続を埋めるヘルパー ----

fn is_too_many(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(db) if db.code().as_deref() == Some(TOO_MANY_CONNECTIONS))
}

/// サーバーの空きを全部埋めるまで接続し、埋めた接続と、上限で断られたときのエラー文を返す。
/// 直前に切った接続のスロットがサーバー側でまだ空いていないことがあるので、断られた後も
/// `settle`の間は再試行して、空きが本当に無くなったことを確かめる。
async fn saturate(opts: &PgConnectOptions, settle: Duration) -> (Vec<PgConnection>, String) {
    let mut held = Vec::new();
    let mut last_refused: Option<(Instant, String)> = None;
    loop {
        match opts.connect().await {
            Ok(c) => {
                held.push(c);
                last_refused = None;
                assert!(
                    held.len() <= MAX_ALLOWED_SERVER_LIMIT as usize,
                    "opened {} connections without hitting the limit",
                    held.len()
                );
            }
            Err(e) if is_too_many(&e) => {
                let first = last_refused.get_or_insert_with(|| (Instant::now(), e.to_string()));
                if first.0.elapsed() >= settle {
                    return (held, first.1.clone());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(e) => panic!("unexpected error while saturating: {e:?}"),
        }
    }
}

async fn release(conns: Vec<PgConnection>) {
    for c in conns {
        let _ = c.close().await;
    }
}

/// バイナリが持つサーバー側の接続（`application_name`で見分ける）の数。
async fn backend_connections(admin: &mut PgConnection) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM pg_stat_activity WHERE application_name = $1")
        .bind(APP_NAME)
        .fetch_one(admin)
        .await
        .unwrap()
}

fn write_config(dir: &Path, port: u16, db: &PgConnectOptions, redis: &str, pid: &Path) -> PathBuf {
    let (redis_host, redis_port) = redis.split_once(':').unwrap_or((redis, "6379"));
    let path = dir.join("config.yml");
    let yaml = format!(
        concat!(
            "url: 'http://127.0.0.1'\n",
            "port: {port}\n",
            "db:\n",
            "  host: {db_host}\n",
            "  port: {db_port}\n",
            "  db: {db_name}\n",
            "  user: {db_user}\n",
            "  pass: ''\n",
            "  extra:\n",
            "    application_name: {app}\n",
            "redis:\n",
            "  host: {redis_host}\n",
            "  port: {redis_port}\n",
            "pidFile: '{pid}'\n"
        ),
        port = port,
        db_host = db.get_host(),
        db_port = db.get_port(),
        db_name = db.get_database().unwrap_or("postgres"),
        db_user = db.get_username(),
        app = APP_NAME,
        redis_host = redis_host,
        redis_port = redis_port,
        pid = pid.display(),
    );
    std::fs::write(&path, yaml).unwrap();
    path
}

/// 1つの試験関数で場面A・Bを順に流す。同じサーバーの枠を取り合うので、並列にしない。
#[tokio::test]
async fn binary_under_server_max_connections() {
    let (Ok(db_url), Ok(redis_url)) = (
        std::env::var("ENGAWA_TEST_PG_LIMITED_URL"),
        std::env::var("ENGAWA_TEST_REDIS_URL"),
    ) else {
        eprintln!("skipping: ENGAWA_TEST_PG_LIMITED_URL / ENGAWA_TEST_REDIS_URL not set");
        return;
    };
    // 埋める側の接続はバイナリと別の名前にする。パスワードは設定に書かない（compose は trust）。
    let db_opts = PgConnectOptions::from_str(&db_url)
        .expect("ENGAWA_TEST_PG_LIMITED_URL")
        .application_name("engawa-maxconn-filler")
        .disable_statement_logging();

    // 管理用の1本（上限の勘定に入る）。上限の大きさを確かめ、バイナリが読む表を用意する。
    let mut admin = db_opts.connect().await.expect("connect admin");
    let limit: i64 = sqlx::query_scalar(
        "SELECT setting::bigint FROM pg_settings WHERE name = 'max_connections'",
    )
    .fetch_one(&mut admin)
    .await
    .unwrap();
    assert!(
        limit <= MAX_ALLOWED_SERVER_LIMIT,
        "max_connections={limit} looks like a shared server; point ENGAWA_TEST_PG_LIMITED_URL at tests/compose.pg-max-connections.yml"
    );
    let reserved: i64 = sqlx::query_scalar(
        "SELECT setting::bigint FROM pg_settings WHERE name = 'superuser_reserved_connections'",
    )
    .fetch_one(&mut admin)
    .await
    .unwrap();
    eprintln!("server: max_connections={limit} superuser_reserved_connections={reserved}");
    // `GET /api/emojis`が読む`emoji`の列だけを持つ表（空）。専用のDBなので実テーブルとして作る。
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS emoji (
            name varchar(128) NOT NULL,
            host varchar(128),
            "originalUrl" varchar(512) NOT NULL,
            aliases varchar(128)[] NOT NULL DEFAULT '{}',
            category varchar(128),
            "publicUrl" varchar(512) NOT NULL DEFAULT '',
            "localOnly" boolean NOT NULL DEFAULT false,
            "isSensitive" boolean NOT NULL DEFAULT false,
            "roleIdsThatCanBeUsedThisEmojiAsReaction" varchar(128)[] NOT NULL DEFAULT '{}'
        )"#,
    )
    .execute(&mut admin)
    .await
    .unwrap();

    let dir = test_dir("binary");
    let port = free_port();
    let pid_file = dir.join("pid");
    let config = write_config(&dir, port, &db_opts, &redis_url, &pid_file);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    // ---- 場面A: 起動したときから上限に達している ----
    let (fillers, refused) = saturate(&db_opts, Duration::from_millis(500)).await;
    eprintln!(
        "A: saturated with {} filler connections (+1 admin); refusal: {refused}",
        fillers.len()
    );
    assert!(
        refused.contains("too many clients") || refused.contains("reserved"),
        "unexpected refusal message: {refused}"
    );

    let mut child = spawn_backend(&config);
    let _kill_on_drop = KillOnDrop(child.id());
    let logs = collect_stdout(&mut child);
    wait_listen(addr).await;

    // 依存不要の`/api/ping`は止まらない。
    let (s, t) = ping(addr).await;
    eprintln!("A: POST /api/ping -> {s} in {t:?}");
    assert_eq!(s, 200);
    // readinessは依存ごとのタイムアウト（2s）で503。acquire_timeout（10s）まで待たない。
    let (s, t) = healthz(addr).await;
    eprintln!("A: GET /healthz -> {s} in {t:?}");
    assert_eq!(s, 503);
    assert!(t < Duration::from_secs(5), "healthz took {t:?}");
    // DBを読むエンドポイントは、sqlxが53300を一時的な失敗として再試行し続け、
    // acquire_timeout（10s）で`PoolTimedOut`→500になる。
    let (s, t) = emojis(addr).await;
    eprintln!("A: GET /api/emojis -> {s} in {t:?}");
    assert_eq!(s, 500);
    assert!(
        t >= Duration::from_secs(8) && t < Duration::from_secs(20),
        "emojis failed after {t:?}"
    );
    assert_eq!(backend_connections(&mut admin).await, 0);

    // 空きが出ると、プロセスを再起動せずに戻る。
    release(fillers).await;
    let t = wait_healthz(addr, 200, Duration::from_secs(15)).await;
    eprintln!("A: /healthz back to 200 {t:?} after release");
    let (s, t) = emojis(addr).await;
    eprintln!("A: GET /api/emojis after release -> {s} in {t:?}");
    assert_eq!(s, 200);

    // ---- 場面B: 動いている間に上限に達する ----
    // プールは接続を持っている（min_connections=0 だが、直前の要求で開いたものがidleで残る）。
    let held_by_backend = backend_connections(&mut admin).await;
    eprintln!("B: backend holds {held_by_backend} connection(s)");
    assert!(held_by_backend >= 1);

    let (fillers, refused) = saturate(&db_opts, Duration::from_millis(500)).await;
    eprintln!(
        "B: saturated with {} filler connections; refusal: {refused}",
        fillers.len()
    );
    // 既に持っている接続を使い回すので、上限に達しても`/healthz`・DBを読む要求は通る。
    let (s, t) = healthz(addr).await;
    eprintln!("B: GET /healthz with pooled connection -> {s} in {t:?}");
    assert_eq!(s, 200);
    let (s, t) = emojis(addr).await;
    eprintln!("B: GET /api/emojis with pooled connection -> {s} in {t:?}");
    assert_eq!(s, 200);

    // その接続がサーバー側で切れると（再起動・pg_terminate_backend・idleの切断など）、
    // 張り直しが上限で断られ、503になる。切った分の空きは埋める側がすぐ取る。
    let killed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1) t",
    )
    .bind(APP_NAME)
    .fetch_one(&mut admin)
    .await
    .unwrap();
    eprintln!("B: terminated {killed} backend connection(s)");
    let (more, _) = saturate(&db_opts, Duration::from_millis(1000)).await;
    eprintln!("B: refilled {} freed slot(s)", more.len());

    let (s, t) = healthz(addr).await;
    eprintln!("B: GET /healthz after terminate -> {s} in {t:?}");
    assert_eq!(s, 503);
    assert!(t < Duration::from_secs(5), "healthz took {t:?}");
    let (s, _) = ping(addr).await;
    assert_eq!(s, 200);
    let (s, t) = emojis(addr).await;
    eprintln!("B: GET /api/emojis after terminate -> {s} in {t:?}");
    assert_eq!(s, 500);

    // 解放の途中で要求が待っていても、空きが出た時点で取れる（acquire_timeout の枠内で再試行している）。
    let waiting = tokio::spawn(emojis(addr));
    tokio::time::sleep(Duration::from_secs(2)).await;
    release(fillers).await;
    release(more).await;
    let (s, t) = waiting.await.unwrap();
    eprintln!("B: GET /api/emojis started before release -> {s} in {t:?}");
    assert_eq!(s, 200);
    let t = wait_healthz(addr, 200, Duration::from_secs(15)).await;
    eprintln!("B: /healthz back to 200 {t:?} after release");

    // ログ: readinessの低下はwarnで残る（db_ok=false）。
    {
        let out = logs.lock().unwrap();
        assert!(out.contains("healthz reports not ready"), "{out}");
        assert!(out.contains("db_ok") && out.contains("false"), "{out}");
    }

    send_signal(&child, "-TERM");
    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");
    assert!(!pid_file.exists());

    sqlx::query("DROP TABLE IF EXISTS emoji")
        .execute(&mut admin)
        .await
        .unwrap();
    let _ = admin.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}
