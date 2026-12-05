// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

//! `api/ping` + `/healthz` のHTTP契約テスト（RUST-03/RUST-05、`http-errors.ts` / `HealthServerService` / `ping.ts`互換）。

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use engawa_backend::http::{AppState, app};
use engawa_backend::redis::{RedisAdapter, RedisConfig, RedisFamily};
use http_body_util::BodyExt;
use sqlx::postgres::PgConnectOptions;
use sqlx::{PgPool, postgres::PgPoolOptions};
use tower::ServiceExt;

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

fn dummy_db_pool() -> PgPool {
    PgPoolOptions::new().max_connections(1).connect_lazy_with(
        PgConnectOptions::new()
            .host("127.0.0.1")
            .port(1)
            .database("none")
            .username("none"),
    )
}

async fn build_app(ready: bool) -> axum::Router {
    let redis = RedisAdapter::connect(&dummy_redis_config())
        .await
        .expect("lazy redis");
    app(AppState {
        db: dummy_db_pool(),
        redis,
        ready: Arc::new(AtomicBool::new(ready)),
    })
}

async fn body_string(resp: axum::response::Response) -> String {
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn req(method: &str, uri: &str, body: Body, content_type: Option<&str>) -> Request<Body> {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(ct) = content_type {
        b = b.header(header::CONTENT_TYPE, ct);
    }
    b.body(body).unwrap()
}

// ---- POST /api/ping ----

#[tokio::test]
async fn post_ping_returns_pong_number() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("{}"),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(ct.contains("application/json"), "content-type={ct}");
    assert!(ct.contains("charset=utf-8"), "content-type={ct}");
    // CORS
    assert_eq!(
        resp.headers().get("access-control-allow-origin").unwrap(),
        "*"
    );
    // Cache-Control
    assert_eq!(
        resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "private, max-age=0, must-revalidate"
    );
    // trace id
    assert!(resp.headers().get("x-request-id").is_some());

    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    let pong = v["pong"].as_i64().expect("pong number");
    assert!(pong > 0);
    // `Date.now()`相当。だいたい現在時刻。
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    assert!((now - pong).abs() < 60_000);
}

#[tokio::test]
async fn post_ping_empty_json_object_ok() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("{}"),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn post_ping_extra_params_allowed() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from(r#"{"i":"x","foo":1}"#),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK); // pingのparamDefはadditionalPropertiesを禁止しない
}

#[tokio::test]
async fn post_ping_invalid_json_is_400() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("{not json"),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "INVALID_REQUEST");
    assert_eq!(v["error"]["kind"], "client");
    assert_eq!(v["error"]["id"], "e14897ec-106a-4c0e-a57b-d5fdc893ee6e");
    assert!(v["error"]["message"].is_string());
}

#[tokio::test]
async fn post_ping_no_body_is_400_invalid_param() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req("POST", "/api/ping", Body::empty(), None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "INVALID_PARAM");
    assert_eq!(v["error"]["id"], "3d81ceae-475f-4600-b2a8-2bc116157532");
    assert_eq!(v["error"]["info"]["param"], "#/type");
}

#[tokio::test]
async fn post_ping_json_ct_empty_body_is_400_invalid_request() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::empty(),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "INVALID_REQUEST");
}

// ---- GET /api/ping → 405 ----

#[tokio::test]
async fn get_ping_is_405_method_not_allowed() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req("GET", "/api/ping", Body::empty(), None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "METHOD_NOT_ALLOWED");
    assert_eq!(v["error"]["id"], "a85548f6-1eff-414c-888a-912c6bccd6a2");
    assert_eq!(v["error"]["kind"], "client");
}

#[tokio::test]
async fn put_patch_delete_ping_return_pong() {
    // Node版は`fastify.all`で登録し、GETだけを405にする。
    for method in ["PUT", "PATCH", "DELETE"] {
        let app = build_app(true).await;
        let resp = app
            .oneshot(req(
                method,
                "/api/ping",
                Body::from("{}"),
                Some("application/json"),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{method}");
    }
}

#[tokio::test]
async fn post_ping_text_plain_object_is_not_read_as_json() {
    // JSON以外のContent-Typeでは本文を読まない。`{}`でもオブジェクトとは扱わず、INVALID_PARAM。
    // Node版もtext/plainは文字列として読んでINVALID_PARAMを返す（emojis fixtureの記録と同じ）。
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("{}"),
            Some("text/plain"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "INVALID_PARAM");
}

#[tokio::test]
async fn post_ping_unsupported_media_type_is_415() {
    // Node Fastify（v5）が読めるのは application/json と text/plain だけ。
    // それ以外は本文の前に FST_ERR_CTP_INVALID_MEDIA_TYPE → 415 UNSUPPORTED_MEDIA_TYPE。
    for (body, content_type) in [
        ("<a/>", "application/xml"),
        ("x=1", "application/x-www-form-urlencoded"),
    ] {
        let app = build_app(true).await;
        let resp = app
            .oneshot(req(
                "POST",
                "/api/ping",
                Body::from(body),
                Some(content_type),
            ))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{content_type}"
        );
        let s = body_string(resp).await;
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["error"]["code"], "UNSUPPORTED_MEDIA_TYPE");
        assert_eq!(v["error"]["id"], "5b2b8fff-de7b-4d11-b63d-d933de7f2481");
    }
}

#[tokio::test]
async fn post_ping_multipart_is_invalid_param_because_body_is_not_read() {
    // /api scopeには @fastify/multipart のパーサーがあるので multipart/form-data は415に
    // ならないが、requireFileでないpingは本文を読まない（Nodeでは request.body が無い）
    // ので INVALID_PARAM。drive/files/create など requireFile の経路はまた別。
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("--contract\r\nContent-Disposition: form-data; name=\"x\"\r\n\r\n1\r\n--contract--\r\n"),
            Some("multipart/form-data; boundary=contract"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "INVALID_PARAM");
}

#[tokio::test]
async fn post_ping_body_without_content_type_is_415() {
    // Node: 本文があるのにContent-Typeが無い → catch-allパーサーが無くて FST_ERR_CTP_INVALID_MEDIA_TYPE。
    // 本文が無いときだけパーサーを呼ばずhandlerへ進む（→ INVALID_PARAM。上のテストを参照）。
    let app = build_app(true).await;
    let resp = app
        .oneshot(req("POST", "/api/ping", Body::from("{}"), None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "UNSUPPORTED_MEDIA_TYPE");
}

#[tokio::test]
async fn post_ping_ld_json_is_415_because_parser_is_ap_scope_only() {
    // Node版では application/ld+json・activity+json のJSONパーサーが ActivityPubServerService
    // のscopeにだけ登録されている（parserはscopeごとにencapsulate）。/apiでは読めないので415。
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/ping",
            Body::from("{}"),
            Some("application/ld+json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "UNSUPPORTED_MEDIA_TYPE");
}

// ---- HEAD・TRACE・OPTIONS（c25。Node版で記録した ping/head・ping/trace・ping/options/* と同じ） ----

#[tokio::test]
async fn head_and_trace_ping_are_400_invalid_param_without_reading_body() {
    // Node版は`fastify.all`でHEAD・TRACEも本体まで進む。Fastifyはこの2つの本文を解析しないので、
    // JSONの本文があっても引数が無く`#/type must be object`。
    for (method, body, ct) in [
        ("HEAD", Body::empty(), None),
        ("TRACE", Body::empty(), None),
        ("TRACE", Body::from("{}"), Some("application/json")),
        ("TRACE", Body::from("<a/>"), Some("application/xml")),
    ] {
        let app = build_app(true).await;
        let resp = app
            .oneshot(req(method, "/api/ping", body, ct))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{method} {ct:?}");
        assert_eq!(
            resp.headers()[header::WWW_AUTHENTICATE],
            "Bearer realm=\"Engawa\", error=\"invalid_request\", error_description=\"Invalid param.\""
        );
        assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert_eq!(
            resp.headers()[header::CACHE_CONTROL],
            "private, max-age=0, must-revalidate"
        );
        let text = body_string(resp).await;
        if method == "HEAD" {
            // HEADの応答には本文を付けない（axumが落とす。Node版の記録も本文なし）
            assert_eq!(text, "");
            continue;
        }
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_PARAM", "{method} {ct:?}");
    }
}

fn options(headers: &[(&str, &str)], uri: &str) -> Request<Body> {
    let mut b = Request::builder().method("OPTIONS").uri(uri);
    for (k, v) in headers {
        b = b.header(*k, *v);
    }
    b.body(Body::empty()).unwrap()
}

#[tokio::test]
async fn cors_preflight_is_204_like_fastify_cors() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(options(
            &[
                ("origin", "https://contract.example"),
                ("access-control-request-method", "POST"),
                (
                    "access-control-request-headers",
                    "content-type,authorization",
                ),
            ],
            "/api/ping",
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    let h = resp.headers();
    assert_eq!(h[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert_eq!(
        h[header::ACCESS_CONTROL_ALLOW_METHODS],
        "GET,HEAD,PUT,PATCH,POST,DELETE"
    );
    assert_eq!(
        h[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "content-type,authorization"
    );
    assert_eq!(h[header::VARY], "Access-Control-Request-Headers");
    // preflightはエンドポイントへ進まないので、/api の Cache-Control も付かない（Node版と同じ）
    assert!(h.get(header::CACHE_CONTROL).is_none());
    assert!(h.get(header::ACCESS_CONTROL_EXPOSE_HEADERS).is_none());
    assert!(h.get(header::ACCESS_CONTROL_MAX_AGE).is_none());
    assert_eq!(body_string(resp).await, "");
}

#[tokio::test]
async fn cors_preflight_without_request_headers_omits_allow_headers() {
    // 未知のエンドポイントでも、OPTIONSはpreflightのrouteが受ける（Node版の`OPTIONS *`）
    for uri in ["/api/ping", "/api/this-does-not-exist"] {
        let app = build_app(true).await;
        let resp = app
            .oneshot(options(
                &[
                    ("origin", "https://contract.example"),
                    ("access-control-request-method", "POST"),
                ],
                uri,
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT, "{uri}");
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
                .is_none()
        );
        assert_eq!(
            resp.headers()[header::VARY],
            "Access-Control-Request-Headers"
        );
    }
}

#[tokio::test]
async fn options_without_preflight_headers_is_400_invalid_request() {
    // `@fastify/cors`の`strictPreflight`（既定）。Origin・Access-Control-Request-Methodのどちらかが
    // 無い（値が空も含む）と400になり、ApiServerServiceが INVALID_REQUEST の形に直す
    for headers in [
        &[][..],
        &[("origin", "https://contract.example")][..],
        &[("access-control-request-method", "POST")][..],
        &[("origin", ""), ("access-control-request-method", "POST")][..],
    ] {
        let app = build_app(true).await;
        let resp = app.oneshot(options(headers, "/api/ping")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{headers:?}");
        assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert!(resp.headers().get(header::CACHE_CONTROL).is_none());
        let v: serde_json::Value = serde_json::from_str(&body_string(resp).await).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_REQUEST", "{headers:?}");
        assert_eq!(v["error"]["id"], "e14897ec-106a-4c0e-a57b-d5fdc893ee6e");
    }
}

#[tokio::test]
async fn request_with_origin_gets_only_allow_origin() {
    // `origin: '*'`では Vary: Origin も Expose-Headers も付けない
    let app = build_app(true).await;
    let mut r = req(
        "POST",
        "/api/ping",
        Body::from("{}"),
        Some("application/json"),
    );
    r.headers_mut()
        .insert(header::ORIGIN, "https://contract.example".parse().unwrap());
    let resp = app.oneshot(r).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert!(resp.headers().get(header::VARY).is_none());
    assert!(
        resp.headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .is_none()
    );
}

#[tokio::test]
async fn healthz_has_no_cors_headers() {
    // Node版の`@fastify/cors`は ApiServerService（/api）のscopeだけに登録されている
    let app = build_app(false).await;
    let mut r = req("GET", "/healthz", Body::empty(), None);
    r.headers_mut()
        .insert(header::ORIGIN, "https://contract.example".parse().unwrap());
    let resp = app.oneshot(r).await.unwrap();
    assert!(
        resp.headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none()
    );
}

// ---- unknown api ----

#[tokio::test]
async fn unknown_api_endpoint_is_404() {
    let app = build_app(true).await;
    let resp = app
        .oneshot(req(
            "POST",
            "/api/this-does-not-exist",
            Body::from("{}"),
            Some("application/json"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let s = body_string(resp).await;
    let v: serde_json::Value = serde_json::from_str(&s).unwrap();
    assert_eq!(v["error"]["code"], "UNKNOWN_API_ENDPOINT");
    assert_eq!(v["error"]["id"], "2ca3b769-540a-4f08-9dd5-b5a825b6d0f1");
}

// ---- /healthz ----

#[tokio::test]
async fn healthz_503_when_not_ready_or_deps_down() {
    let app = build_app(false).await; // ready=false かつ DB/Redis到達不可
    let resp = app
        .oneshot(req("GET", "/healthz", Body::empty(), None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
}

#[tokio::test]
async fn healthz_503_when_ready_but_deps_down() {
    let app = build_app(true).await; // ready=true だが DB/Redis到達不可
    let resp = app
        .oneshot(req("GET", "/healthz", Body::empty(), None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
}
