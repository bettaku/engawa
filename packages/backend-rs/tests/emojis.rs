// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! `GET /api/emojis`（RUST-06）の試験。
//!
//! - DBを使わない試験: 匿名GET以外を 501 にすること（入口がNode.js版へ回す要求）。
//! - DBを使う試験（`ENGAWA_TEST_DATABASE_URL`があるときだけ）: Node.js版の契約fixture
//!   （`packages/backend/test/fixtures/contract/emojis/seed.json`）の行を一時テーブルに入れ、
//!   Node.js版が記録した応答（`responses.json`の`emojis/get/anonymous`）と本文・ヘッダーを比べる。
//!   一時テーブル（`pg_temp.emoji`）は同じ接続の`search_path`で実テーブルより先に引かれるので、
//!   マイグレーション済みでないDBでも、Node.js版の試験と同じDBでも動き、実テーブルを汚さない。

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use engawa_backend::http::{AppState, app};
use engawa_backend::redis::{RedisAdapter, RedisConfig, RedisFamily};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{ConnectOptions, PgPool};
use tower::ServiceExt;

const FIXTURE_DIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../backend/test/fixtures/contract/emojis"
);

/// `packages/backend/schema/schema.sql`の`public.emoji`と同じ列。
const CREATE_TEMP_EMOJI: &str = r#"CREATE TEMP TABLE emoji (
    id character varying(32) NOT NULL PRIMARY KEY,
    "updatedAt" timestamp with time zone,
    name character varying(128) NOT NULL,
    host character varying(128),
    "originalUrl" character varying(512) NOT NULL,
    uri character varying(512),
    type character varying(64),
    aliases character varying(128)[] DEFAULT '{}'::character varying[] NOT NULL,
    category character varying(128),
    "publicUrl" character varying(512) DEFAULT ''::character varying NOT NULL,
    license character varying(1024),
    "localOnly" boolean DEFAULT false NOT NULL,
    "isSensitive" boolean DEFAULT false NOT NULL,
    "roleIdsThatCanBeUsedThisEmojiAsReaction" character varying(128)[] DEFAULT '{}'::character varying[] NOT NULL
)"#;

fn dummy_redis_config() -> RedisConfig {
    RedisConfig {
        host: "127.0.0.1".into(),
        port: 1, // 到達しない。lazyなので接続は起こらない。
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

fn unreachable_db_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_millis(500))
        .connect_lazy_with(
            PgConnectOptions::new()
                .host("127.0.0.1")
                .port(1)
                .database("none")
                .username("none"),
        )
}

async fn build_app(db: PgPool) -> axum::Router {
    let redis = RedisAdapter::connect(&dummy_redis_config())
        .await
        .expect("lazy redis");
    app(AppState {
        db,
        redis,
        ready: Arc::new(AtomicBool::new(true)),
    })
}

async fn call(
    app: &axum::Router,
    req: Request<Body>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, headers, body)
}

fn get(uri: &str) -> Request<Body> {
    Request::builder().uri(uri).body(Body::empty()).unwrap()
}

fn assert_not_handled(status: StatusCode, headers: &axum::http::HeaderMap, body: &Value) {
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{body}");
    assert_eq!(body["error"]["code"], "NOT_HANDLED_BY_RUST");
    assert_eq!(
        headers[header::CACHE_CONTROL],
        "private, max-age=0, must-revalidate"
    );
}

#[tokio::test]
async fn requests_with_credentials_are_not_handled() {
    let app = build_app(unreachable_db_pool()).await;

    // Authorizationヘッダー（大文字小文字・中身を問わない。入口の判定と同じ）
    for auth in ["Bearer token", "bearer token", "Basic Zm9vOmJhcg=="] {
        let req = Request::builder()
            .uri("/api/emojis")
            .header(header::AUTHORIZATION, auth)
            .body(Body::empty())
            .unwrap();
        let (s, h, b) = call(&app, req).await;
        assert_not_handled(s, &h, &b);
    }

    // クエリの i（空の値・%エンコードしたキーも）
    for uri in [
        "/api/emojis?i=token",
        "/api/emojis?foo=bar&i=",
        "/api/emojis?%69=token",
        "/api/emojis?i",
    ] {
        let (s, h, b) = call(&app, get(uri)).await;
        assert_not_handled(s, &h, &b);
    }
}

#[tokio::test]
async fn non_get_methods_are_not_handled() {
    let app = build_app(unreachable_db_pool()).await;
    for method in ["POST", "HEAD", "PUT", "DELETE"] {
        let req = Request::builder()
            .method(method)
            .uri("/api/emojis")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{}"))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_IMPLEMENTED, "{method}");
    }
}

#[tokio::test]
async fn db_failure_is_internal_error_without_details() {
    let app = build_app(unreachable_db_pool()).await;
    let (s, h, b) = call(&app, get("/api/emojis")).await;
    assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(b["error"]["code"], "INTERNAL_ERROR");
    assert_eq!(b["error"]["id"], "5d37dbcb-891e-41ca-a3d6-e690c97775ac");
    // 追跡用のIDだけを返す（例外の内容は返さない）
    let info = b["error"]["info"].as_object().unwrap();
    assert_eq!(info.len(), 1);
    assert_eq!(b["error"]["info"]["e"].as_object().unwrap().len(), 1);
    assert!(b["error"]["info"]["e"]["id"].as_str().unwrap().len() == 36);
    // 失敗した応答は公開キャッシュさせない
    assert_eq!(
        h[header::CACHE_CONTROL],
        "private, max-age=0, must-revalidate"
    );
}

/// 一時テーブルに seed を入れたプール。一時テーブルは接続ごとなので、接続は1本だけにして使い回す。
async fn seeded_pool(url: &str) -> PgPool {
    let opts: PgConnectOptions = url
        .parse::<PgConnectOptions>()
        .unwrap()
        .disable_statement_logging();
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .min_connections(1)
        .idle_timeout(None)
        .max_lifetime(None)
        .connect_with(opts)
        .await
        .unwrap();
    sqlx::query(CREATE_TEMP_EMOJI).execute(&pool).await.unwrap();

    let seed: Value =
        serde_json::from_str(&std::fs::read_to_string(format!("{FIXTURE_DIR}/seed.json")).unwrap())
            .unwrap();
    let mut rows = seed["emojis"].clone();
    // fixtureに無いリモートの絵文字も入れ、host IS NULL の条件を確かめる
    rows.as_array_mut().unwrap().push(serde_json::json!({
        "id": "rsremoteemoji01",
        "name": "aaa_remote",
        "host": "remote.example",
        "category": "animals",
        "originalUrl": "https://remote.example/aaa.png",
        "publicUrl": "",
        "aliases": [],
        "localOnly": false,
        "isSensitive": false,
        "roleIdsThatCanBeUsedThisEmojiAsReaction": []
    }));
    // seed.json のキーはDBの列名そのもの（contract-external.ts の sql preparer と同じ前提）
    sqlx::query("INSERT INTO emoji SELECT * FROM json_populate_recordset(NULL::emoji, $1::json)")
        .bind(rows)
        .execute(&pool)
        .await
        .unwrap();
    pool
}

#[tokio::test]
async fn anonymous_get_matches_node_contract() {
    let Ok(url) = std::env::var("ENGAWA_TEST_DATABASE_URL") else {
        eprintln!("skipping: ENGAWA_TEST_DATABASE_URL not set");
        return;
    };
    let app = build_app(seeded_pool(&url).await).await;

    let recorded: Value = serde_json::from_str(
        &std::fs::read_to_string(format!("{FIXTURE_DIR}/responses.json")).unwrap(),
    )
    .unwrap();

    for (id, uri) in [
        ("emojis/get/anonymous", "/api/emojis"),
        ("emojis/get/unknown-param", "/api/emojis?foo=bar"),
        // 空の Authorization は入口でも匿名扱い（$http_authorization が空）
        ("emojis/get/anonymous", "/api/emojis?"),
    ] {
        let expected = &recorded["responses"][id];
        let (s, h, b) = call(&app, get(uri)).await;
        assert_eq!(
            s.as_u16() as u64,
            expected["status"].as_u64().unwrap(),
            "{uri}"
        );
        assert_eq!(b, expected["body"], "{uri}");
        for (name, value) in expected["headers"].as_object().unwrap() {
            if name == "access-control-allow-origin" {
                // CorsLayer は Origin 付きの要求にだけ付ける。下の試験で確かめる
                continue;
            }
            assert_eq!(h[name.as_str()], value.as_str().unwrap(), "{uri} {name}");
        }
    }

    // 空の Authorization ヘッダー
    let req = Request::builder()
        .uri("/api/emojis")
        .header(header::AUTHORIZATION, "")
        .body(Body::empty())
        .unwrap();
    let (s, _, _) = call(&app, req).await;
    assert_eq!(s, StatusCode::OK);
}

#[tokio::test]
async fn anonymous_get_key_order_and_cors() {
    let Ok(url) = std::env::var("ENGAWA_TEST_DATABASE_URL") else {
        eprintln!("skipping: ENGAWA_TEST_DATABASE_URL not set");
        return;
    };
    let app = build_app(seeded_pool(&url).await).await;
    let req = Request::builder()
        .uri("/api/emojis")
        .header(header::ORIGIN, "https://client.example")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let text = std::str::from_utf8(&bytes).unwrap();
    // プロパティの順も Node.js版（packSimple のリテラル順）と同じ
    assert!(
        text.contains(r#"{"aliases":["caution","注意"],"name":"warning","category":"symbols","url":"https://media.contract.test/emoji/warning.webp","localOnly":true,"isSensitive":true}"#),
        "{text}"
    );
    assert!(!text.contains("aaa_remote"));
}
