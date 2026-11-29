// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! 障害注入の結合試験（計画§7フェーズ1「依存停止・再接続・SIGTERM・接続上限」）。
//!
//! - 外部サービス不要: 到達不能・ハングする依存でも、実バイナリ（`CARGO_BIN_EXE_engawa-backend`）が
//!   起動・readiness 503・SIGTERM/SIGINTで期限付きdrain→後始末まで行うことを確かめる。
//! - `ENGAWA_TEST_DATABASE_URL` / `ENGAWA_TEST_REDIS_URL` が設定されているときだけ、
//!   実PostgreSQL/Redisに対する再接続・プール上限の試験を実行する（CIの`rust-backend`ジョブが提供）。
//!
//! 手動での依存停止・遅延注入・サーバー側接続上限の手順は `docs/rust-migration/fault-injection.md`。

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[cfg(unix)]
use std::net::SocketAddr;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use engawa_backend::config::{DbConfig, DbSsl};
use engawa_backend::db::{self};
use engawa_backend::http::{AppState, HEALTH_CHECK_TIMEOUT, app};
use engawa_backend::redis::{RedisAdapter, RedisConfig, RedisFamily};
#[cfg(unix)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::TcpStream;
use tower::ServiceExt;

#[cfg(unix)]
const BIN: &str = env!("CARGO_BIN_EXE_engawa-backend");

// ---- テスト用の雑多なヘルパー ----

#[cfg(unix)]
fn test_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("engawa-fi-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// 空きポートを拾う（bindしてすぐ離す）。僅かな競合は残るが、bind失敗時は子が死んでテストが落ちるので分かる。
#[cfg(unix)]
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// 最小の設定YAMLを書く。`db`/`redis`は指定ポートに向ける（1なら到達不能＝依存停止相当）。
#[cfg(unix)]
fn write_config(
    dir: &Path,
    port: u16,
    db_port: u16,
    redis_port: u16,
    pid_file: &Path,
    extra: &str,
) -> PathBuf {
    let path = dir.join("config.yml");
    let yaml = format!(
        concat!(
            "url: 'http://127.0.0.1'\n",
            "port: {port}\n",
            "db:\n",
            "  host: 127.0.0.1\n",
            "  port: {db_port}\n",
            "  db: fault-injection\n",
            "  user: fault\n",
            "  pass: ''\n",
            "redis:\n",
            "  host: 127.0.0.1\n",
            "  port: {redis_port}\n",
            "pidFile: '{pid}'\n",
            "{extra}"
        ),
        port = port,
        db_port = db_port,
        redis_port = redis_port,
        pid = pid_file.display(),
        extra = extra,
    );
    std::fs::write(&path, yaml).unwrap();
    path
}

/// 試験が途中で失敗しても子プロセスを残さない。残ると次の試験や`cargo test`全体が終わらなくなる。
/// 正常に終了した後は`kill`が失敗するだけなので、結果は見ない。
#[cfg(unix)]
struct KillOnDrop(u32);

#[cfg(unix)]
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &self.0.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// 応答の状態行のステータスコード。要求をHTTP/1.0で送ると、状態行も`HTTP/1.0`で返る。
#[cfg(unix)]
fn status_code(resp: &str) -> Option<&str> {
    resp.split_whitespace().nth(1)
}

/// バイナリを子プロセスとして起動する。テストの環境変数が設定解釈を変えないよう、関連する`CP_*`/`CHERRYPICK_*`を外す。
#[cfg(unix)]
fn spawn_backend(config: &Path, shutdown_timeout_ms: u64) -> Child {
    let mut cmd = Command::new(BIN);
    cmd.env("CHERRYPICK_CONFIG_YML", config)
        .env("CHERRYPICK_CONFIG_VALIDATION", "warn")
        .env(
            "ENGAWA_SHUTDOWN_TIMEOUT_MS",
            shutdown_timeout_ms.to_string(),
        )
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

/// ポートが接続を受け付けるまで待つ（子の起動待ち）。
#[cfg(unix)]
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

/// 生HTTPでGETしてステータスを返す（HTTP/1.0、応答後に切断）。
#[cfg(unix)]
async fn http_get_status(addr: SocketAddr, path: &str) -> u16 {
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.0\r\nHost: x\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let head = String::from_utf8_lossy(&buf);
    head.split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or_else(|| panic!("no status line in {head:?}"))
}

#[cfg(unix)]
fn send_signal(child: &Child, sig: &str) {
    let status = Command::new("/bin/kill")
        .args([sig, &child.id().to_string()])
        .status()
        .expect("kill");
    assert!(status.success(), "kill {sig} {} failed", child.id());
}

/// 子が終了するまで`try_wait`で待つ。期限内に終わらなければpanic。
#[cfg(unix)]
fn wait_exit(child: &mut Child, limit: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return status;
        }
        assert!(Instant::now() < deadline, "child did not exit in {limit:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
fn child_stdout(output: &std::process::Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

// ---- 実バイナリに対する SIGTERM / SIGINT（外部サービス不要、unixのみ） ----

/// DB・Redisが到達不能でも起動し、`/api/ping`は応答し、`/healthz`は503。
/// その状態でSIGTERMすると期限内に終了し、`shutdown complete`を出してpidFileを消す。
#[cfg(unix)]
#[tokio::test]
async fn binary_deps_down_serves_ping_then_sigterm_exits_clean() {
    let dir = test_dir("sigterm");
    let port = free_port();
    let pid_file = dir.join("pid");
    let config = write_config(&dir, port, 1, 1, &pid_file, "");
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let mut child = spawn_backend(&config, 10_000);
    let _kill_on_drop = KillOnDrop(child.id());
    wait_listen(addr).await;

    // 依存は止まっている: readinessは503。DB/Redisを使わない/api/pingは200。
    assert_eq!(http_get_status(addr, "/healthz").await, 503);
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(b"POST /api/ping HTTP/1.0\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
        .await
        .unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let resp = String::from_utf8_lossy(&buf);
    assert_eq!(status_code(&resp), Some("200"), "{resp}");
    assert!(resp.contains("\"pong\":"), "{resp}");

    // pidFileが書かれている。
    assert!(pid_file.exists(), "pidFile not written");

    send_signal(&child, "-TERM");
    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");

    let out = child_stdout(&child.wait_with_output().unwrap());
    assert!(
        out.contains("received shutdown signal"),
        "no shutdown log: {out}"
    );
    assert!(out.contains("shutdown complete"), "no complete log: {out}");

    assert!(!pid_file.exists(), "pidFile was not removed");
}

/// SIGINTでも同じ終了処理を通る。
#[cfg(unix)]
#[tokio::test]
async fn binary_sigint_exits_clean() {
    let dir = test_dir("sigint");
    let port = free_port();
    let pid_file = dir.join("pid");
    let config = write_config(&dir, port, 1, 1, &pid_file, "");
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let mut child = spawn_backend(&config, 10_000);
    let _kill_on_drop = KillOnDrop(child.id());
    wait_listen(addr).await;
    // シグナルハンドラ登録の猶予（wait_listenはlisten開始のみを保証する）。
    tokio::time::sleep(Duration::from_millis(300)).await;
    send_signal(&child, "-INT");
    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");
    let out = child_stdout(&child.wait_with_output().unwrap());
    assert!(out.contains("SIGINT"), "expected SIGINT in logs: {out}");
    assert!(out.contains("shutdown complete"), "{out}");
    assert!(!pid_file.exists());
}

/// 処理中のリクエストがあるとdrainを待ち、応答を返してから終了する。
/// drain中は新しい接続が拒否される（graceful shutdownでlistenerが閉じられる）。
#[cfg(unix)]
#[tokio::test]
async fn binary_sigterm_drains_in_flight_then_exits() {
    let dir = test_dir("drain");
    let port = free_port();
    let pid_file = dir.join("pid");
    let config = write_config(&dir, port, 1, 1, &pid_file, "");
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let mut child = spawn_backend(&config, 10_000);
    let _kill_on_drop = KillOnDrop(child.id());
    wait_listen(addr).await;

    // ボディ未完了のリクエストを掴んで、in-flight状態を作る。
    let mut held = TcpStream::connect(addr).await.unwrap();
    held.write_all(
        b"POST /api/ping HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{",
    )
    .await
    .unwrap();

    // サーバーがリクエストを処理中（in-flight）になるまで待ってからシグナルを送る。
    tokio::time::sleep(Duration::from_millis(300)).await;
    send_signal(&child, "-TERM");
    // シグナル処理の猶予。drain中はまだ生きている。
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(
        child.try_wait().unwrap().is_none(),
        "process exited while a request was still in flight"
    );

    // drain中の新規接続は拒否される。axumのgraceful shutdownはacceptをやめてlistenerをdropするので、
    // ポートへのconnectはConnectionRefusedになる。タイミングでacceptに間に合った接続があれば、
    // リクエストを送っても応答が来ないことを確認する。
    match TcpStream::connect(addr).await {
        Err(e) => assert_eq!(
            e.kind(),
            std::io::ErrorKind::ConnectionRefused,
            "connect failed but not with ConnectionRefused: {e:?}"
        ),
        Ok(mut late) => {
            late.write_all(b"GET /healthz HTTP/1.0\r\nHost: x\r\n\r\n")
                .await
                .unwrap();
            let mut late_buf = Vec::new();
            let late_read =
                tokio::time::timeout(Duration::from_millis(1500), late.read_to_end(&mut late_buf))
                    .await;
            assert!(
                late_read.is_err() || late_buf.is_empty(),
                "new request was served during drain: {late_buf:?}"
            );
        }
    }

    // in-flightのボディを完成させると、応答が返り、drainが終わってプロセスが終わる。
    held.write_all(b"}").await.unwrap();
    let mut resp_buf = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), held.read_to_end(&mut resp_buf))
        .await
        .expect("in-flight request did not finish during drain")
        .unwrap();
    let resp = String::from_utf8_lossy(&resp_buf);
    assert_eq!(status_code(&resp), Some("200"), "{resp}");
    assert!(resp.contains("\"pong\":"), "{resp}");

    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");
    let out = child_stdout(&child.wait_with_output().unwrap());
    assert!(
        out.contains("drained in-flight requests"),
        "no drain log: {out}"
    );
    assert!(out.contains("shutdown complete"), "{out}");
    assert!(!pid_file.exists());
}

/// in-flightが終わらなければ`ENGAWA_SHUTDOWN_TIMEOUT_MS`で打ち切って終了する。
#[cfg(unix)]
#[tokio::test]
async fn binary_sigterm_drain_timeout_forces_exit() {
    let dir = test_dir("drain-timeout");
    let port = free_port();
    let pid_file = dir.join("pid");
    let config = write_config(&dir, port, 1, 1, &pid_file, "");
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let timeout_ms = 1500u64;
    let mut child = spawn_backend(&config, timeout_ms);
    let _kill_on_drop = KillOnDrop(child.id());
    wait_listen(addr).await;

    let mut held = TcpStream::connect(addr).await.unwrap();
    held.write_all(
        b"POST /api/ping HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{",
    )
    .await
    .unwrap();

    // in-flightを作ってからシグナル（上のdrainテストと同じ待ち）。
    tokio::time::sleep(Duration::from_millis(300)).await;
    let sent = Instant::now();
    send_signal(&child, "-TERM");

    // 期限前には終わらない（in-flightが残っている）。
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(
        child.try_wait().unwrap().is_none(),
        "exited before deadline"
    );

    // 期限＋後始末で終了する。強制打ち切りのログが出る。
    let status = wait_exit(&mut child, Duration::from_secs(30));
    let elapsed = sent.elapsed();
    assert!(
        elapsed >= Duration::from_millis(timeout_ms - 400),
        "exited before the drain deadline: {elapsed:?}"
    );
    assert!(status.success(), "exit status: {status}");
    let out = child_stdout(&child.wait_with_output().unwrap());
    assert!(
        out.contains("drain timeout exceeded"),
        "no timeout log: {out}"
    );
    assert!(out.contains("shutdown complete"), "{out}");
    assert!(!pid_file.exists());
    drop(held);
}

/// Unix socket待ち受け: 古いsocketファイルを起動時に消し、SIGTERMでsocket・pidFileを消す。
#[cfg(unix)]
#[tokio::test]
async fn binary_unix_socket_cleanup_on_sigterm() {
    use tokio::net::UnixStream;

    let dir = test_dir("unix-sock");
    let sock = dir.join("engawa.sock");
    let pid_file = dir.join("pid");
    // 残っている古いsocketファイルは起動時に消される（Node版相当の掃除）。
    std::fs::write(&sock, "stale").unwrap();
    let extra = format!("socket: '{}'\nchmodSocket: '0o600'\n", sock.display());
    let config = write_config(&dir, 1, 1, 1, &pid_file, &extra);
    // port優先でなくsocket優先。configにはportを残さない: 別configを書く。
    let yaml = std::fs::read_to_string(&config)
        .unwrap()
        .lines()
        .filter(|l| !l.starts_with("port:"))
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(&config, yaml).unwrap();

    let mut child = spawn_backend(&config, 10_000);
    let _kill_on_drop = KillOnDrop(child.id());
    // socketができるまで待つ。
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if UnixStream::connect(&sock).await.is_ok() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "unix socket {} did not appear",
            sock.display()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(pid_file.exists());

    // シグナルハンドラ登録の猶予。
    tokio::time::sleep(Duration::from_millis(300)).await;
    send_signal(&child, "-TERM");
    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");
    assert!(!sock.exists(), "socket file was not removed");
    assert!(!pid_file.exists(), "pidFile was not removed");
}

// ---- 依存がハングしたときのreadiness（外部サービス不要） ----

/// TCPの接続は受けるが何も応答しないサーバー（依存の遅延・ハングを模す）。ポート番号を返す。
async fn blackhole_listener() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = listener.accept().await {
            held.push(s); // 読みも書きもせず保持し続ける
        }
    });
    port
}

fn dummy_redis_config(port: u16) -> RedisConfig {
    RedisConfig {
        host: "127.0.0.1".into(),
        port,
        path: None,
        username: None,
        password: None,
        db: 0,
        prefix: None,
        key_prefix: "test:".into(),
        tls: None,
        family: RedisFamily::Dual,
        connect_timeout: None,
        command_timeout: None,
        max_retries_per_request: None,
    }
}

/// 依存が接続を受け付けて応答しない（遅延・ハング）でも、`/healthz`は依存ごとのタイムアウト
/// （`HEALTH_CHECK_TIMEOUT`）で503を返す。`acquire_timeout`（10s）まで待たない。
#[tokio::test]
async fn healthz_503_within_timeout_when_deps_hang() {
    let port = blackhole_listener().await;
    let pool = db::connect_pool(&DbConfig {
        host: "127.0.0.1".into(),
        port,
        database: "none".into(),
        username: "none".into(),
        password: "".into(),
        statement_timeout_ms: 10_000,
        max_connections: 1,
        ssl: DbSsl::Disabled,
        application_name: None,
        disable_cache: true,
    })
    .await
    .unwrap();
    let redis = RedisAdapter::connect(&dummy_redis_config(port))
        .await
        .unwrap();
    let router = app(AppState {
        db: pool,
        redis,
        ready: Arc::new(AtomicBool::new(true)),
    });

    let start = Instant::now();
    let resp = router
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/healthz")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let elapsed = start.elapsed();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    // DB(2s)+Redis(2s)で約4s。上限は余裕を見て10s未満。
    assert!(
        elapsed < Duration::from_secs(10),
        "healthz took {elapsed:?} against hanging deps"
    );
    assert!(elapsed >= HEALTH_CHECK_TIMEOUT, "elapsed {elapsed:?}");
}

// ---- 実PostgreSQL / Redisを使う再接続・接続上限（envで有効化。CIのrust-backendジョブ） ----

fn db_config_from_env() -> Option<DbConfig> {
    let url = std::env::var("ENGAWA_TEST_DATABASE_URL").ok()?;
    let u = url::Url::parse(&url).expect("ENGAWA_TEST_DATABASE_URL");
    Some(DbConfig {
        host: u.host_str().unwrap_or("127.0.0.1").to_string(),
        port: u.port().unwrap_or(5432),
        database: u.path().trim_start_matches('/').to_string(),
        username: u.username().to_string(),
        password: u.password().unwrap_or("").to_string(),
        statement_timeout_ms: 10_000,
        max_connections: 3,
        ssl: DbSsl::Disabled,
        application_name: Some("engawa-fi-test".into()),
        disable_cache: true,
    })
}

fn redis_config_from_env() -> Option<RedisConfig> {
    let addr = std::env::var("ENGAWA_TEST_REDIS_URL").ok()?;
    let (host, port) = match addr.split_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().unwrap()),
        None => (addr.clone(), 6379),
    };
    Some(RedisConfig {
        host,
        port,
        path: None,
        username: None,
        password: None,
        db: 0,
        prefix: None,
        key_prefix: "engawa-fi-test:".into(),
        tls: None,
        family: RedisFamily::Dual,
        connect_timeout: None,
        command_timeout: None,
        max_retries_per_request: None,
    })
}

/// PostgreSQLの接続をサーバー側から切っても、プールが再接続してクエリが通る。
#[tokio::test]
async fn postgres_pool_recovers_after_terminate_backend() {
    let Some(cfg) = db_config_from_env() else {
        eprintln!("skipping: ENGAWA_TEST_DATABASE_URL not set");
        return;
    };
    let pool = db::connect_pool(&cfg).await.unwrap();
    db::ping(&pool).await.expect("SELECT 1 before kill");

    // プールの1接続を切る。killは別接続から行う。
    let mut conn = pool.acquire().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    let killed: bool = sqlx::query_scalar("SELECT pg_terminate_backend($1)")
        .bind(pid)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(killed, "pg_terminate_backend did not kill pid {pid}");
    drop(conn); // 死んだ接続をプールへ戻す

    // `test_before_acquire`で死んだ接続は捨てられ、再接続してクエリが通る。
    tokio::time::timeout(Duration::from_secs(15), db::ping(&pool))
        .await
        .expect("pool did not recover in time")
        .expect("query failed after terminate");
    db::close(&pool).await;
}

/// Redisの接続をサーバー側から切っても、`ConnectionManager`が再接続してコマンドが通る。
#[tokio::test]
async fn redis_reconnects_after_client_kill() {
    let Some(cfg) = redis_config_from_env() else {
        eprintln!("skipping: ENGAWA_TEST_REDIS_URL not set");
        return;
    };
    let adapter = RedisAdapter::connect(&cfg).await.unwrap();
    adapter.ping().await.expect("PING before kill");

    // 接続IDを取り、別接続からKILLする（自分へのKILLは応答が返らず、KILLしたかを確かめられないため）。
    let id: i64 = {
        let mut conn = adapter.connection();
        redis::cmd("CLIENT")
            .arg("ID")
            .query_async::<i64>(&mut conn)
            .await
            .unwrap()
    };
    let mut killer = RedisAdapter::connect(&cfg).await.unwrap().connection();
    let killed: i64 = redis::cmd("CLIENT")
        .arg("KILL")
        .arg("ID")
        .arg(id)
        .query_async::<i64>(&mut killer)
        .await
        .unwrap();
    assert!(killed >= 1, "CLIENT KILL did not kill id {id}");

    // 自動再接続: RESP2では切断のpushが来ないので、kill直後のコマンドは死んだソケットに投げて
    // 'connection dropped'で失敗する。ConnectionManagerはそのコマンドをretryせず、背景で再接続する
    // （`number_of_retries`は再接続試行の回数で、コマンドの再試行ではない）。
    // 再接続が済むまで期限付きでPINGを繰り返し、最終的に通ることを確かめる。
    let first = adapter.ping().await;
    eprintln!("first ping after CLIENT KILL: {first:?}");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match adapter.ping().await {
            Ok(()) => break,
            Err(e) => {
                assert!(
                    Instant::now() < deadline,
                    "redis did not reconnect in time: {e}"
                );
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
    adapter.shutdown().await;
}

/// プール上限に達すると、空きが出るまでacquireが待ち、`acquire_timeout`で`PoolTimedOut`になる。
#[tokio::test]
async fn postgres_pool_max_connections_is_enforced() {
    let Some(mut cfg) = db_config_from_env() else {
        eprintln!("skipping: ENGAWA_TEST_DATABASE_URL not set");
        return;
    };
    cfg.max_connections = 2;
    let pool = db::connect_pool(&cfg).await.unwrap();
    assert_eq!(pool.options().get_max_connections(), 2);

    let c1 = pool.acquire().await.unwrap();
    let c2 = pool.acquire().await.unwrap();

    let start = Instant::now();
    match pool.acquire().await {
        Err(sqlx::Error::PoolTimedOut) => {}
        Err(e) => panic!("expected PoolTimedOut, got {e:?}"),
        Ok(_) => panic!("third acquire must not succeed while pool is exhausted"),
    }
    let elapsed = start.elapsed();
    // acquire_timeoutは10s（DEFAULT_ACQUIRE_TIMEOUT）。
    assert!(
        elapsed >= Duration::from_secs(8) && elapsed < Duration::from_secs(25),
        "acquire timeout fired at {elapsed:?}"
    );

    // 空きが戻れば直ちに取れる。
    drop(c1);
    pool.acquire().await.expect("acquire after release failed");
    // PgPool::closeは貸し出し中の接続が全部戻るまで待つ。c2を持ったままだと終わらない。
    drop(c2);
    db::close(&pool).await;
}

/// 実DB・Redisを向いた実バイナリが `/healthz` 200を出し、SIGTERMできれいに終わる。
#[cfg(unix)]
#[tokio::test]
async fn binary_healthz_200_with_live_deps_then_sigterm() {
    let (Some(db_cfg), Some(redis_cfg)) = (db_config_from_env(), redis_config_from_env()) else {
        eprintln!("skipping: ENGAWA_TEST_* not set");
        return;
    };

    let dir = test_dir("live-deps");
    let port = free_port();
    let pid_file = dir.join("pid");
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
            "  pass: '{db_pass}'\n",
            "redis:\n",
            "  host: {redis_host}\n",
            "  port: {redis_port}\n",
            "pidFile: '{pid}'\n"
        ),
        port = port,
        db_host = db_cfg.host,
        db_port = db_cfg.port,
        db_name = db_cfg.database,
        db_user = db_cfg.username,
        db_pass = db_cfg.password,
        redis_host = redis_cfg.host,
        redis_port = redis_cfg.port,
        pid = pid_file.display(),
    );
    std::fs::write(&path, yaml).unwrap();

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut child = spawn_backend(&path, 10_000);
    let _kill_on_drop = KillOnDrop(child.id());
    wait_listen(addr).await;

    // 実依存に対してreadiness 200になるまで待つ（起動プローブで既に通っているはず）。
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        let s = http_get_status(addr, "/healthz").await;
        if s == 200 {
            break 200;
        }
        assert!(Instant::now() < deadline, "healthz stayed {s}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    assert_eq!(status, 200);

    send_signal(&child, "-TERM");
    let status = wait_exit(&mut child, Duration::from_secs(15));
    assert!(status.success(), "exit status: {status}");
    let out = child_stdout(&child.wait_with_output().unwrap());
    assert!(out.contains("shutdown complete"), "{out}");
    assert!(!pid_file.exists());
}
