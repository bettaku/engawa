// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! 稼働中の依存（PostgreSQL・Redis）の停止→再開と遅延注入の結合試験（c20。障害注入 #410 の手動項目の自動化）。
//!
//! `docs/rust-migration/fault-injection.md` の #3〜#6・#9 を、実バイナリ（`CARGO_BIN_EXE_engawa-backend`）に対して確かめる。
//!
//! - 停止→再開: `docker compose stop / start` で依存のプロセスごと止める。`/healthz` が503へ落ちる時間・
//!   warnログ（`db_ok=false` / `redis_ok=false`）・停止中も `/api/ping` が200であること・再開後に200へ戻ること。
//! - 遅延注入: toxiproxy の latency toxic。`HEALTH_CHECK_TIMEOUT`（2s）未満の遅延では readiness を誤判定しないこと、
//!   超える遅延では期限内に503を返し、遅延を外すと200へ戻ること。
//!
//! 依存は `tests/chaos/compose.yml`。`ENGAWA_CHAOS_COMPOSE_PROJECT` を設定したときだけ実行する
//! （未設定ならskip。CIの `rust-backend` workflow の `chaos` ジョブが設定する）:
//!
//! ```sh
//! docker compose -p c20 -f tests/chaos/compose.yml up -d --wait
//! ENGAWA_CHAOS_COMPOSE_PROJECT=c20 cargo test --locked --test dependency_chaos -- --nocapture
//! ```
//!
//! 試験どうしは同じ依存を止めたり遅らせたりするので、`CHAOS_LOCK` で1本ずつ流す。

#![cfg(unix)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::Read;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use engawa_backend::http::HEALTH_CHECK_TIMEOUT;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const BIN: &str = env!("CARGO_BIN_EXE_engawa-backend");

/// `tests/chaos/compose.yml` の公開ポート。
const DB_DIRECT_PORT: u16 = 55420;
const DB_PROXY_PORT: u16 = 55421;
const REDIS_DIRECT_PORT: u16 = 56320;
const REDIS_PROXY_PORT: u16 = 56321;
const TOXIPROXY_API: SocketAddr =
    SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 58474);
/// `tests/chaos/toxiproxy.json` のプロキシ名。
const DB_PROXY: &str = "engawa_chaos_db";
const REDIS_PROXY: &str = "engawa_chaos_redis";

/// 1回の `/healthz` が返るまでの上限。DB・Redisそれぞれに `HEALTH_CHECK_TIMEOUT` を掛けるので最悪その2倍。
/// CIの揺れを見込んで1sを足す。
fn healthz_budget() -> Duration {
    HEALTH_CHECK_TIMEOUT * 2 + Duration::from_secs(1)
}

/// 再開後に `/healthz` が200へ戻るまでの上限。PostgreSQLの起動・Redisの再接続のbackoffを含む。
const RECOVERY_LIMIT: Duration = Duration::from_secs(60);

static CHAOS_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// ---- 依存の操作 ----

/// `ENGAWA_CHAOS_COMPOSE_PROJECT` が無ければ `None`（試験をskip）。
fn compose_project() -> Option<String> {
    std::env::var("ENGAWA_CHAOS_COMPOSE_PROJECT")
        .ok()
        .filter(|s| !s.is_empty())
}

fn compose_file() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/chaos/compose.yml")
}

fn compose(project: &str, args: &[&str]) {
    let out = Command::new("docker")
        .arg("compose")
        .arg("-p")
        .arg(project)
        .arg("-f")
        .arg(compose_file())
        .args(args)
        .output()
        .expect("run docker compose");
    assert!(
        out.status.success(),
        "docker compose {args:?} failed: {}\n{}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// 依存を元の状態（起動中・遅延なし）に戻す。前の試験が途中で落ちても次の試験に持ち越さない。
struct RestoreDeps {
    project: String,
}

impl RestoreDeps {
    async fn new(project: String) -> Self {
        let me = Self { project };
        me.restore().await;
        me
    }

    async fn restore(&self) {
        // stopした依存を戻す。`--wait` で healthcheck が通るまで待つ。
        let project = self.project.clone();
        tokio::task::spawn_blocking(move || compose(&project, &["up", "-d", "--wait"]))
            .await
            .unwrap();
        for proxy in [DB_PROXY, REDIS_PROXY] {
            remove_toxic(proxy, "latency_downstream").await;
        }
    }
}

impl Drop for RestoreDeps {
    fn drop(&mut self) {
        // 試験の終わり（成功・失敗とも）に停止中の依存を起こしておく。toxicは次の試験の`new`で外す。
        let _ = Command::new("docker")
            .arg("compose")
            .arg("-p")
            .arg(&self.project)
            .arg("-f")
            .arg(compose_file())
            .args(["start"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// toxiproxyのHTTP APIを生HTTPで叩く（試験のためだけにHTTPクライアントを依存へ足さない）。
async fn toxiproxy(method: &str, path: &str, body: Option<&str>) -> (u16, String) {
    let mut s = TcpStream::connect(TOXIPROXY_API)
        .await
        .expect("connect toxiproxy API");
    let body = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.0\r\nHost: toxiproxy\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let resp = String::from_utf8_lossy(&buf).into_owned();
    let code = resp
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or_else(|| panic!("no status line from toxiproxy: {resp:?}"));
    (code, resp)
}

/// 下り（依存→engawa-backend）に固定の遅延を足す。
async fn add_latency(proxy: &str, latency_ms: u64) {
    let body = format!(
        r#"{{"name":"latency_downstream","type":"latency","stream":"downstream","toxicity":1.0,"attributes":{{"latency":{latency_ms},"jitter":0}}}}"#
    );
    let (code, resp) = toxiproxy("POST", &format!("/proxies/{proxy}/toxics"), Some(&body)).await;
    assert_eq!(code, 200, "add latency toxic to {proxy}: {resp}");
}

async fn remove_toxic(proxy: &str, toxic: &str) {
    let (code, resp) = toxiproxy("DELETE", &format!("/proxies/{proxy}/toxics/{toxic}"), None).await;
    // 204: 外した。404: 付いていなかった。
    assert!(code == 204 || code == 404, "remove toxic {toxic}: {resp}");
}

// ---- engawa-backend の起動と観察 ----

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// 起動した `engawa-backend`。標準出力（JSONログ）を別スレッドで読み続け、試験の途中でもログを確かめられるようにする
/// （読まないとパイプが埋まって子が止まる）。dropで子を確実に止める。
struct Backend {
    child: Child,
    addr: SocketAddr,
    log: Arc<Mutex<String>>,
    reader: Option<std::thread::JoinHandle<()>>,
    _dir: PathBuf,
}

impl Backend {
    fn spawn(name: &str, db_port: u16, redis_port: u16) -> Self {
        let dir = std::env::temp_dir().join(format!("engawa-chaos-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let port = free_port();
        let config = dir.join("config.yml");
        let yaml = format!(
            concat!(
                "url: 'http://127.0.0.1'\n",
                "port: {port}\n",
                "db:\n",
                "  host: 127.0.0.1\n",
                "  port: {db_port}\n",
                "  db: test-cherrypick\n",
                "  user: postgres\n",
                "  pass: ''\n",
                "redis:\n",
                "  host: 127.0.0.1\n",
                "  port: {redis_port}\n",
            ),
            port = port,
            db_port = db_port,
            redis_port = redis_port,
        );
        std::fs::write(&config, yaml).unwrap();

        let mut cmd = Command::new(BIN);
        cmd.env("CHERRYPICK_CONFIG_YML", &config)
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
            "CP_VERBOSE",
            "CP_QUIET",
        ] {
            cmd.env_remove(key);
        }
        let mut child = cmd.spawn().expect("spawn engawa-backend");
        let mut stdout = child.stdout.take().unwrap();
        let log = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&log);
        let reader = std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = stdout.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink.lock()
                    .unwrap()
                    .push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        Self {
            child,
            addr: SocketAddr::from(([127, 0, 0, 1], port)),
            log,
            reader: Some(reader),
            _dir: dir,
        }
    }

    fn log(&self) -> String {
        self.log.lock().unwrap().clone()
    }

    /// ログの長さ。ある時点より後のログだけを見るのに使う。
    fn log_len(&self) -> usize {
        self.log.lock().unwrap().len()
    }

    fn log_since(&self, from: usize) -> String {
        self.log.lock().unwrap()[from..].to_string()
    }

    async fn wait_listen(&self) {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            match TcpStream::connect(self.addr).await {
                Ok(_) => return,
                Err(e) => {
                    assert!(
                        Instant::now() < deadline,
                        "engawa-backend did not listen on {}: {e}\n{}",
                        self.addr,
                        self.log()
                    );
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }

    /// `/healthz` のステータスと、返るまでの時間。
    async fn healthz(&self) -> (u16, Duration) {
        let start = Instant::now();
        let resp = self.raw("GET /healthz HTTP/1.0\r\nHost: x\r\n\r\n").await;
        (status_of(&resp), start.elapsed())
    }

    /// 依存を使わない `/api/ping`。ステータスと時間。
    async fn ping(&self) -> (u16, Duration) {
        let start = Instant::now();
        let resp = self
            .raw("POST /api/ping HTTP/1.0\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
            .await;
        let code = status_of(&resp);
        if code == 200 {
            assert!(resp.contains("\"pong\":"), "{resp}");
        }
        (code, start.elapsed())
    }

    async fn raw(&self, req: &str) -> String {
        let fut = async {
            let mut s = TcpStream::connect(self.addr).await.unwrap();
            s.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            s.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        };
        // ぶら下がりは試験の失敗として扱う（試験全体を止めない）。
        tokio::time::timeout(Duration::from_secs(30), fut)
            .await
            .unwrap_or_else(|_| panic!("request hung: {req:?}\n{}", self.log()))
    }

    /// `/healthz` が `want` を返すまで繰り返し、かかった時間を返す。各回が `healthz_budget()` 内に返ることも確かめる。
    async fn wait_healthz(&self, want: u16, limit: Duration) -> Duration {
        let start = Instant::now();
        loop {
            let (code, took) = self.healthz().await;
            assert!(
                took <= healthz_budget(),
                "/healthz took {took:?} (> {:?})",
                healthz_budget()
            );
            if code == want {
                return start.elapsed();
            }
            assert!(
                start.elapsed() < limit,
                "/healthz stayed {code} (want {want}) for {limit:?}\n{}",
                self.log()
            );
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// SIGTERMで止め、きれいに終わることを確かめる（依存の障害の後もshutdownが詰まらない）。
    fn sigterm_and_wait(mut self) -> String {
        let status = Command::new("/bin/kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status()
            .expect("kill");
        assert!(status.success());
        let deadline = Instant::now() + Duration::from_secs(20);
        let exit = loop {
            if let Some(s) = self.child.try_wait().unwrap() {
                break s;
            }
            assert!(Instant::now() < deadline, "engawa-backend did not exit");
            std::thread::sleep(Duration::from_millis(50));
        };
        if let Some(r) = self.reader.take() {
            r.join().unwrap();
        }
        let log = self.log();
        assert!(exit.success(), "exit status {exit}\n{log}");
        assert!(log.contains("shutdown complete"), "{log}");
        log
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn status_of(resp: &str) -> u16 {
    resp.split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or_else(|| panic!("no status line in {resp:?}"))
}

// ---- 停止→再開（#3〜#6） ----

/// 稼働中に依存を `docker compose stop` → `start` したときの readiness・応答・再接続・ログ。
async fn stop_then_start(service: &str, flag: &str) {
    let Some(project) = compose_project() else {
        eprintln!("skipping: ENGAWA_CHAOS_COMPOSE_PROJECT not set");
        return;
    };
    let _guard = CHAOS_LOCK.lock().await;
    let deps = RestoreDeps::new(project.clone()).await;

    let backend = Backend::spawn(
        &format!("stop-{service}"),
        DB_DIRECT_PORT,
        REDIS_DIRECT_PORT,
    );
    backend.wait_listen().await;
    backend.wait_healthz(200, Duration::from_secs(20)).await;

    // 停止。`docker compose stop` が返った時点で依存のプロセスは止まっている。
    let p = project.clone();
    let svc = service.to_string();
    tokio::task::spawn_blocking(move || compose(&p, &["stop", "-t", "5", &svc]))
        .await
        .unwrap();
    let log_mark = backend.log_len();

    // 停止後の最初の `/healthz` で503。1回が `healthz_budget()` 以内に返る（ぶら下がらない）。
    let (code, took) = backend.healthz().await;
    eprintln!("[{service} stopped] first /healthz: {code} in {took:?}");
    assert_eq!(
        code, 503,
        "/healthz must be 503 right after {service} stopped"
    );
    assert!(took <= healthz_budget(), "/healthz took {took:?}");

    // 依存を使わない `/api/ping` は止まらない。
    let (code, took) = backend.ping().await;
    eprintln!("[{service} stopped] /api/ping: {code} in {took:?}");
    assert_eq!(code, 200);
    assert!(took < Duration::from_secs(1), "/api/ping took {took:?}");

    // warnログに、止まった依存だけがfalseで出る。
    let log = backend.log_since(log_mark);
    let warn = log
        .lines()
        .find(|l| l.contains("healthz reports not ready"))
        .unwrap_or_else(|| panic!("no 'healthz reports not ready' log:\n{log}"));
    assert!(warn.contains("\"level\":\"WARN\""), "{warn}");
    assert!(warn.contains(&format!("\"{flag}\":false")), "{warn}");
    let other = if flag == "db_ok" { "redis_ok" } else { "db_ok" };
    assert!(warn.contains(&format!("\"{other}\":true")), "{warn}");
    assert!(warn.contains("\"ready\":true"), "{warn}");

    // 停止が続く間は503のまま（誤って200に戻らない）。
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(backend.healthz().await.0, 503);

    // 再開。自動再接続で200へ戻る（プロセスの再起動は不要）。
    let p = project.clone();
    let svc = service.to_string();
    let restart = Instant::now();
    tokio::task::spawn_blocking(move || compose(&p, &["start", &svc]))
        .await
        .unwrap();
    let recovered = backend.wait_healthz(200, RECOVERY_LIMIT).await;
    eprintln!(
        "[{service} restarted] /healthz back to 200 {recovered:?} after start returned ({:?} after start began)",
        restart.elapsed()
    );
    // 戻った後は続けて200（一度きりではない）。
    for _ in 0..3 {
        assert_eq!(backend.healthz().await.0, 200);
    }

    let log = backend.sigterm_and_wait();
    // 障害中もプロセスは落ちていない（致命的エラーのログがない）。
    assert!(
        !log.contains("fatal error occurred"),
        "unexpected fatal log:\n{log}"
    );
    drop(deps);
}

/// #3・#5: 稼働中に PostgreSQL を止めると `/healthz` は503（`db_ok=false`）、`/api/ping` は200。再開で200へ戻る。
#[tokio::test]
async fn postgres_stop_then_start_recovers_readiness() {
    stop_then_start("db", "db_ok").await;
}

/// #4・#6: 稼働中に Redis を止めると `/healthz` は503（`redis_ok=false`）、`/api/ping` は200。再開で200へ戻る。
#[tokio::test]
async fn redis_stop_then_start_recovers_readiness() {
    stop_then_start("redis", "redis_ok").await;
}

// ---- 遅延注入（#9） ----

/// 打ち切りの期限（DBは `HEALTH_CHECK_TIMEOUT`、Redisは redis-rs 既定の500ms）未満の遅延（DB・Redisとも下り300ms）では、
/// readinessは遅くなるが200のまま。
/// `/api/ping` は依存を使わないので遅延の影響を受けない。
#[tokio::test]
async fn latency_below_health_timeout_keeps_ready() {
    let Some(project) = compose_project() else {
        eprintln!("skipping: ENGAWA_CHAOS_COMPOSE_PROJECT not set");
        return;
    };
    let _guard = CHAOS_LOCK.lock().await;
    let deps = RestoreDeps::new(project).await;

    let backend = Backend::spawn("latency-low", DB_PROXY_PORT, REDIS_PROXY_PORT);
    backend.wait_listen().await;
    backend.wait_healthz(200, Duration::from_secs(20)).await;
    let (_, base) = backend.healthz().await;

    const LATENCY_MS: u64 = 300;
    add_latency(DB_PROXY, LATENCY_MS).await;
    add_latency(REDIS_PROXY, LATENCY_MS).await;
    let log_mark = backend.log_len();

    let mut samples = Vec::new();
    for _ in 0..5 {
        let (code, took) = backend.healthz().await;
        assert_eq!(
            code, 200,
            "/healthz must stay 200 under {LATENCY_MS}ms latency"
        );
        // 遅延が効いている（DBとRedisを順に確かめるので、少なくとも片方ぶんは遅れる）。
        assert!(
            took >= Duration::from_millis(LATENCY_MS),
            "latency not applied? {took:?}"
        );
        assert!(took < HEALTH_CHECK_TIMEOUT * 2, "{took:?}");
        samples.push(took);
    }
    eprintln!("[latency {LATENCY_MS}ms] /healthz baseline {base:?}, with latency {samples:?}");

    let (code, took) = backend.ping().await;
    eprintln!("[latency {LATENCY_MS}ms] /api/ping: {code} in {took:?}");
    assert_eq!(code, 200);
    assert!(
        took < Duration::from_millis(LATENCY_MS),
        "/api/ping took {took:?}"
    );

    let log = backend.log_since(log_mark);
    assert!(
        !log.contains("healthz reports not ready"),
        "readiness misjudged under latency:\n{log}"
    );

    backend.sigterm_and_wait();
    drop(deps);
}

/// redis-rs 1.x の `ConnectionManager` が `response_timeout` を設定しないときに使う既定値（`redis::client::DEFAULT_RESPONSE_TIMEOUT`、
/// 非公開の定数）。`commandTimeout` 未設定の Rust版では、Redis のコマンドは `HEALTH_CHECK_TIMEOUT`（2s）より先にこの500msで失敗する。
const REDIS_DEFAULT_RESPONSE_TIMEOUT: Duration = Duration::from_millis(500);

/// 依存の応答が打ち切られるまでの時間（`/healthz` が503を返すまでの下限）。
fn dependency_timeout(flag: &str) -> Duration {
    if flag == "redis_ok" {
        REDIS_DEFAULT_RESPONSE_TIMEOUT
    } else {
        HEALTH_CHECK_TIMEOUT
    }
}

/// `HEALTH_CHECK_TIMEOUT` を超える遅延は、応答しない依存と同じく期限内に503（ぶら下がらない）。
/// Redis は redis-rs の既定の応答タイムアウト（500ms）で先に打ち切られる。遅延を外すと200へ戻る。
async fn latency_above_timeout(proxy: &str, flag: &str) {
    let Some(project) = compose_project() else {
        eprintln!("skipping: ENGAWA_CHAOS_COMPOSE_PROJECT not set");
        return;
    };
    let _guard = CHAOS_LOCK.lock().await;
    let deps = RestoreDeps::new(project).await;

    let backend = Backend::spawn(
        &format!("latency-high-{flag}"),
        DB_PROXY_PORT,
        REDIS_PROXY_PORT,
    );
    backend.wait_listen().await;
    backend.wait_healthz(200, Duration::from_secs(20)).await;

    let latency = HEALTH_CHECK_TIMEOUT + Duration::from_secs(1);
    add_latency(proxy, u64::try_from(latency.as_millis()).unwrap()).await;
    let log_mark = backend.log_len();

    let (code, took) = backend.healthz().await;
    eprintln!("[{proxy} latency {latency:?}] /healthz: {code} in {took:?}");
    assert_eq!(code, 503);
    let floor = dependency_timeout(flag);
    assert!(took >= floor, "{took:?} < {floor:?}");
    if flag == "redis_ok" {
        // DBは遅れていないので、HEALTH_CHECK_TIMEOUT を待たずに返る。
        assert!(took < HEALTH_CHECK_TIMEOUT, "{took:?}");
    }
    assert!(took <= healthz_budget(), "{took:?}");

    let (code, took) = backend.ping().await;
    assert_eq!(code, 200);
    assert!(took < Duration::from_secs(1), "/api/ping took {took:?}");

    let log = backend.log_since(log_mark);
    let warn = log
        .lines()
        .find(|l| l.contains("healthz reports not ready"))
        .unwrap_or_else(|| panic!("no 'healthz reports not ready' log:\n{log}"));
    assert!(warn.contains(&format!("\"{flag}\":false")), "{warn}");

    remove_toxic(proxy, "latency_downstream").await;
    let recovered = backend.wait_healthz(200, RECOVERY_LIMIT).await;
    eprintln!("[{proxy} latency removed] /healthz back to 200 in {recovered:?}");

    backend.sigterm_and_wait();
    drop(deps);
}

/// #7・#9: PostgreSQLの遅延が `HEALTH_CHECK_TIMEOUT` を超えると503（`db_ok=false`）。外すと200。
#[tokio::test]
async fn postgres_latency_above_health_timeout_reports_503_then_recovers() {
    latency_above_timeout(DB_PROXY, "db_ok").await;
}

/// #8・#9: Redisの遅延が `HEALTH_CHECK_TIMEOUT` を超えると503（`redis_ok=false`）。外すと200。
/// 打ち切りは redis-rs の既定の応答タイムアウト（500ms）で起きる。
#[tokio::test]
async fn redis_latency_above_health_timeout_reports_503_then_recovers() {
    latency_above_timeout(REDIS_PROXY, "redis_ok").await;
}
