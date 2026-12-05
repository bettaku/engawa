/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! HTTPサーバー（ADR-0002）。Axum + Tower。
//!
//! **RUST-05の最小サーバー。** 既存のHTTP・SDK契約を壊さないように、共通処理をTowerレイヤーで作る。
//! - `POST /api/ping` → `{"pong": <epoch ms>}`（`packages/backend/src/server/api/endpoints/ping.ts`互換）。
//! - `GET /api/ping` → 405 + `{ error: { ... METHOD_NOT_ALLOWED } }`（pingは`allowGet`未設定。Node版と同じ）。
//!   HEAD・TRACEは本文を読まずに本体を処理する（`fastify.all`。Fastifyはこの2つの本文を解析しない）→ 400 `INVALID_PARAM`。
//! - `GET /api/emojis`（**認証情報のない GET だけ**。RUST-06）→ `{"emojis": [...]}` + `Cache-Control: public, max-age=3600`
//!   （`emojis.ts` + `ApiCallService`の`cacheSec`互換）。それ以外（token付き・GET以外）は 501。入口のnginxが
//!   Node.js版へ回す前提（`contrib/request-splitting/anon-gate.conf`）で、ここへは来ない。
//! - `GET /healthz` → readiness。**DB `SELECT 1` + Redis `PING` + ready** → 200 / 503。`Cache-Control: no-store`（`HealthServerService`互換）。
//! - 未知の`/api/*` → 404 `UNKNOWN_API_ENDPOINT`。`/api`以下の非2xxは`{ error: { message, code, id, kind } }`（`http-errors.ts`互換）。
//! - `/api`のCORSは`@fastify/cors`（`origin: '*'`、ほかは既定）と同じ応答（`api_cors`）。`/api`は`Cache-Control: private, max-age=0, must-revalidate`。
//! - `x-request-id`でtrace IDを付け、応答に返す。**機密をログに出さない。**
//!
//! このサーバーは単体のRust版。混在期間は**未知のルートはNode.js版へ送る**（計画§9）。ここでは404。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodFilter, any, get, on, post};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::TraceLayer;

use crate::logging::TRACE_ID_HEADER;
use crate::redis::RedisAdapter;

/// アプリ共有状態。
#[derive(Clone)]
pub struct AppState {
    /// PostgreSQLプール。
    pub db: PgPool,
    /// Redis（キャッシュ・汎用）adapter。
    pub redis: RedisAdapter,
    /// readiness。起動完了で`true`、終了開始で`false`。
    pub ready: Arc<AtomicBool>,
}

/// `application/json; charset=utf-8`（Node Fastifyと同じ）。
const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";

/// `/api`のキャッシュ制御（`ApiServerService`と同じ）。
const API_CACHE_CONTROL: &str = "private, max-age=0, must-revalidate";

/// `http-errors.ts`の定義を再現。
pub mod api_errors {
    /// `(message, code, id, kind, http_status)`。
    pub type ApiErrorDef = (&'static str, &'static str, &'static str, &'static str, u16);

    /// `UNKNOWN_API_ENDPOINT`.
    pub const UNKNOWN_API_ENDPOINT: ApiErrorDef = (
        "Unknown API endpoint.",
        "UNKNOWN_API_ENDPOINT",
        "2ca3b769-540a-4f08-9dd5-b5a825b6d0f1",
        "client",
        404,
    );
    /// `METHOD_NOT_ALLOWED`.
    pub const METHOD_NOT_ALLOWED: ApiErrorDef = (
        "This endpoint does not accept the request method.",
        "METHOD_NOT_ALLOWED",
        "a85548f6-1eff-414c-888a-912c6bccd6a2",
        "client",
        405,
    );
    /// `INVALID_REQUEST`.
    pub const INVALID_REQUEST: ApiErrorDef = (
        "Invalid request.",
        "INVALID_REQUEST",
        "e14897ec-106a-4c0e-a57b-d5fdc893ee6e",
        "client",
        400,
    );
    /// `UNSUPPORTED_MEDIA_TYPE`.
    pub const UNSUPPORTED_MEDIA_TYPE: ApiErrorDef = (
        "Unsupported content type.",
        "UNSUPPORTED_MEDIA_TYPE",
        "5b2b8fff-de7b-4d11-b63d-d933de7f2481",
        "client",
        415,
    );
    /// `PAYLOAD_TOO_LARGE`.
    pub const PAYLOAD_TOO_LARGE: ApiErrorDef = (
        "The request body is too large.",
        "PAYLOAD_TOO_LARGE",
        "bfc3cfcc-5722-4709-83dd-03d90212e72a",
        "client",
        413,
    );
    /// Rust版がまだ処理しない要求（RUST-06の`/api/emojis`の token付き・GET以外）。Node.js版には無いエラー。
    /// 入口（nginxの`anon-gate.conf`）がこれらをNode.js版へ回すので、本番では返らない前提。
    pub const NOT_HANDLED_BY_RUST: ApiErrorDef = (
        "This request is not handled by the Rust backend. Send it to the Node.js backend.",
        "NOT_HANDLED_BY_RUST",
        "0b6f3f0e-6f0c-4a63-9d3e-8a2f6c1d9e47",
        "server",
        501,
    );
    /// `INTERNAL_ERROR`.
    pub const INTERNAL_ERROR: ApiErrorDef = (
        "Internal error occurred. Please contact us if the error persists.",
        "INTERNAL_ERROR",
        "5d37dbcb-891e-41ca-a3d6-e690c97775ac",
        "server",
        500,
    );
}

/// `errorBody(err)`。
pub fn error_body(def: api_errors::ApiErrorDef) -> Value {
    json!({
        "error": {
            "message": def.0,
            "code": def.1,
            "id": def.2,
            "kind": def.3,
        }
    })
}

/// JSONレスポンスを`application/json; charset=utf-8`で。
fn json_response(status: StatusCode, body: Value) -> Response {
    let mut resp = (status, body.to_string()).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(JSON_CONTENT_TYPE),
    );
    resp
}

/// AxumのRouterを作る。`state`は共有。
pub fn app(state: AppState) -> Router {
    let api = Router::new()
        .route(
            "/ping",
            // Node版は`fastify.all`で、GETだけを405にする（`allowGet`なし）。PUT・PATCH・DELETEも本体を処理する。
            // HEAD・TRACEも本体まで進むが、Fastifyは本文を解析しないので引数がなくINVALID_PARAM。
            // OPTIONSは`api_cors`が先に応答する（`@fastify/cors`のpreflightのroute）。
            post(api_ping)
                .put(api_ping)
                .patch(api_ping)
                .delete(api_ping)
                .get(api_ping_get)
                .head(api_ping_bodyless)
                .merge(on(MethodFilter::TRACE, api_ping_bodyless))
                .fallback(api_method_not_allowed),
        )
        // emojisは`allowGet`+`cacheSec: 3600`。メソッドの判定はhandlerで行う（HEADもGETのrouteに入るため）。
        .route("/emojis", any(api_emojis))
        .fallback(api_unknown_endpoint)
        .layer(axum::middleware::from_fn(api_cache_control))
        // CORSはCache-Controlより外側。preflightの応答にはCache-Controlが付かない（Node版も付かない）
        .layer(axum::middleware::from_fn(api_cors));

    Router::new()
        .nest("/api", api)
        .route("/healthz", get(healthz))
        .with_state(state)
        // Towerレイヤー（ADR-0002）。`.layer`は後に足したものほど外側。
        // 内側から: Trace → PropagateRequestId → SetRequestId。リクエストIDを先に付け（SetRequestId）、
        // スパンに同じIDを記録し（Trace）、応答に返す（Propagate）。
        .layer(TraceLayer::new_for_http().make_span_with(|req: &Request| {
            // クエリ文字列（`?i=<token>`など）をログに残さない。パスだけを記録する。
            let trace_id = req
                .headers()
                .get(TRACE_ID_HEADER)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            tracing::info_span!(
                "request",
                method = %req.method(),
                path = %req.uri().path(),
                trace_id = %trace_id,
            )
        }))
        .layer(PropagateRequestIdLayer::x_request_id())
        .layer(SetRequestIdLayer::x_request_id(MakeRequestUuid))
        .layer(tower_http::timeout::TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            std::time::Duration::from_secs(30),
        ))
        .layer(tower_http::catch_panic::CatchPanicLayer::new())
}

/// `@fastify/cors`の既定の`methods`。
const CORS_ALLOW_METHODS: &str = "GET,HEAD,PUT,PATCH,POST,DELETE";

/// `/api`のCORS。Node版の`@fastify/cors`（`origin: '*'`、ほかは既定）と同じ応答にする（`ApiServerService`）。
///
/// - すべての応答に`Access-Control-Allow-Origin: *`（Originの有無によらない）。`Vary`・`Expose-Headers`は付けない。
/// - `OPTIONS`はpreflightのrouteが先に受ける（エンドポイントへ進まない）。`Origin`と
///   `Access-Control-Request-Method`の両方があれば204。どちらかが無ければ`strictPreflight`で400になり、
///   `ApiServerService`の応答の形の修正で`INVALID_REQUEST`になる。
async fn api_cors(req: Request, next: Next) -> Response {
    let mut resp = if req.method() == Method::OPTIONS {
        cors_preflight(req.headers())
    } else {
        next.run(req).await
    };
    resp.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    resp
}

/// `OPTIONS /api/*`の応答（`@fastify/cors`の`onRequest`のpreflight処理）。
fn cors_preflight(headers: &HeaderMap) -> Response {
    // 値が空のヘッダーは、Node版でも無いのと同じ（`!req.headers.origin`）
    let present = |name: header::HeaderName| headers.get(name).is_some_and(|v| !v.is_empty());
    if !present(header::ORIGIN) || !present(header::ACCESS_CONTROL_REQUEST_METHOD) {
        return json_response(
            StatusCode::BAD_REQUEST,
            error_body(api_errors::INVALID_REQUEST),
        );
    }

    let mut resp = StatusCode::NO_CONTENT.into_response();
    let out = resp.headers_mut();
    out.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
    // `allowedHeaders`が未設定なので、要求したヘッダーをそのまま返す（空の値も返す）。
    // 同じヘッダーが複数あれば、Node.jsは`, `でつないだ1つの値として読む
    let requested: Vec<&[u8]> = headers
        .get_all(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .iter()
        .map(HeaderValue::as_bytes)
        .collect();
    if !requested.is_empty()
        && let Ok(value) = HeaderValue::from_bytes(&requested.join(&b", "[..]))
    {
        out.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, value);
    }
    out.insert(
        header::VARY,
        HeaderValue::from_static("Access-Control-Request-Headers"),
    );
    resp
}

/// `/api`の`Cache-Control`。`/api`以下だけに付ける。
///
/// handlerが付けた値（`cacheSec`の`public, max-age=N`）は残す。Node版も`onRequest`で既定値を付け、
/// `ApiCallService`が後から上書きする。
async fn api_cache_control(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    resp.headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static(API_CACHE_CONTROL));
    resp
}

/// `emojis.ts`の`cacheSec`。
const EMOJIS_CACHE_CONTROL: &str = "public, max-age=3600";

/// 要求が認証情報を持ちうるか。入口の`$engawa_anon_get`（`contrib/request-splitting/nginx-http.conf`）と
/// 同じ境界にする: 空でない`Authorization`ヘッダー、またはクエリのキー`i`（デコード後）。
///
/// Node版の`ApiCallService`は`Bearer `で始まらない`Authorization`を token と見なさない（匿名扱い）が、
/// Rust版ではそれも処理しない。ここで token を検証しないので、迷う要求はNode.js版に任せる。
fn has_credentials(parts: &axum::http::request::Parts) -> bool {
    let auth = parts
        .headers
        .get(header::AUTHORIZATION)
        .is_some_and(|v| !v.as_bytes().is_empty());
    let query_token = parts
        .uri
        .query()
        .is_some_and(|q| url::form_urlencoded::parse(q.as_bytes()).any(|(k, _)| k == "i"));
    auth || query_token
}

/// `GET /api/emojis`（RUST-06）。認証情報のない GET だけを処理する。
///
/// - ローカルの絵文字を`category ASC, name ASC`で`packSimple`して`{ emojis }`で返す。
/// - 匿名のGETなので`Cache-Control: public, max-age=3600`（`ApiCallService`の`cacheSec`）。
/// - 定義にないクエリは無視する（`emojis.ts`の`paramDef`はプロパティなし・追加を禁止しない）。
/// - token付き・GET以外（HEAD・POSTを含む）は 501 `NOT_HANDLED_BY_RUST`。入口がNode.js版へ回す。
async fn api_emojis(State(state): State<AppState>, req: Request) -> Response {
    let (parts, _body) = req.into_parts();
    if parts.method != Method::GET || has_credentials(&parts) {
        return json_response(
            StatusCode::NOT_IMPLEMENTED,
            error_body(api_errors::NOT_HANDLED_BY_RUST),
        );
    }

    let rows = match crate::emoji::list_local(&state.db).await {
        Ok(rows) => rows,
        Err(e) => return internal_error("emojis", &e),
    };
    let emojis: Vec<crate::emoji::EmojiSimple> = rows
        .into_iter()
        .map(crate::emoji::EmojiRow::pack_simple)
        .collect();

    let mut resp = match serde_json::to_string(&serde_json::json!({ "emojis": emojis })) {
        Ok(body) => (StatusCode::OK, body).into_response(),
        Err(e) => return internal_error("emojis", &e),
    };
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(JSON_CONTENT_TYPE),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(EMOJIS_CACHE_CONTROL),
    );
    resp
}

/// 500 `INTERNAL_ERROR`。Node版の`#onExecError`と同じく、追跡用のIDだけを`info.e.id`で返し、
/// 例外の内容はログにだけ出す。
fn internal_error(endpoint: &str, err: &dyn std::fmt::Display) -> Response {
    let err_id = uuid::Uuid::new_v4().to_string();
    tracing::error!(ep = endpoint, err_id = %err_id, error = %err, "internal error occurred");
    let def = api_errors::INTERNAL_ERROR;
    json_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({
            "error": {
                "message": def.0,
                "code": def.1,
                "id": def.2,
                "kind": def.3,
                "info": { "e": { "id": err_id } },
            }
        }),
    )
}

/// `POST /api/ping`. `ping.ts`の`paramDef={type:"object",properties:{},required:[]}` + `additionalProperties`非禁止。
/// - bodyは**JSONオブジェクト**（`{}`で十分。余分なプロパティは許す）。`request.body`がobjectでない→`400 INVALID_PARAM`（Node `#/type must be object`）。
/// - `Content-Type: application/json`でbody空→`400 INVALID_REQUEST`; invalid JSON→`400 INVALID_REQUEST`（Node Fastify `FST_ERR_CTP_EMPTY_JSON_BODY`/`FST_ERR_CTP_INVALID_JSON_BODY`）。
/// - `ping`に`allowGet`は無い→GET→405。**`fastify.all`**: POST/PUT/PATCH/DELETE + object body→pong。
async fn api_ping(State(_state): State<AppState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                error_body(api_errors::PAYLOAD_TOO_LARGE),
            );
        }
    };
    let trimmed = trim_ascii(&bytes);
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let essence = content_type
        .split(';')
        .next()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let is_json_ct = essence == "application/json";
    // /api scopeでパーサーのあるContent-Typeは application/json・text/plain・multipart/form-data だけ。
    // application/activity+json・application/ld+json のパーサーは ActivityPubServerService のscopeに
    // だけ登録されていて /api には効かない（parserはscopeごとにencapsulateされる）。
    let readable_ct = is_json_ct || essence == "text/plain" || essence == "multipart/form-data";

    // 読めないContent-Typeが付いていれば、本文の解析の前に FST_ERR_CTP_INVALID_MEDIA_TYPE →
    // 415 UNSUPPORTED_MEDIA_TYPE。本文があるのにContent-Typeが無い場合も、catch-allパーサーが
    // 無いので同じ415（本文が無いときだけパーサーを呼ばずhandlerへ進む。Nodeはヘッダーの
    // Content-Length/Transfer-Encodingで「本文の有無」を見るので、空白だけの本文でも415になる）。
    if !readable_ct && (!essence.is_empty() || !bytes.is_empty()) {
        return json_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            error_body(api_errors::UNSUPPORTED_MEDIA_TYPE),
        );
    }

    // 値（bodyが無ければ null）。
    // JSON以外のContent-Typeは本文を読まない（Node Fastifyと同じ。text/plainは文字列として、
    // multipartはストリームのままrequest.bodyに入らない。どちらもオブジェクトとは扱わない）。
    let body_value: Option<Value> = if trimmed.is_empty() || !is_json_ct {
        None
    } else {
        match serde_json::from_slice::<Value>(trimmed) {
            Ok(v) => Some(v),
            // invalid JSON（JSON Content-Typeのときだけここに来る）→INVALID_REQUEST。
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    error_body(api_errors::INVALID_REQUEST),
                );
            }
        }
    };

    // `application/json`でbodyが空→Node Fastify FST_ERR_CTP_EMPTY_JSON_BODY→INVALID_REQUEST。
    if is_json_ct && trimmed.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            error_body(api_errors::INVALID_REQUEST),
        );
    }

    // `paramDef.type=object`。`request.body`がobjectでない（null/無し/[]/scalar）→INVALID_PARAM `#/type must be object`.
    if !matches!(body_value, Some(Value::Object(_))) {
        return invalid_param("#/type", "must be object");
    }

    let pong = epoch_millis();
    json_response(StatusCode::OK, json!({ "pong": pong }))
}

/// `400 INVALID_PARAM`. `info`。`WWW-Authenticate`（`http-errors.ts` + `ApiCallService`）。
fn invalid_param(param: &str, reason: &str) -> Response {
    let body = json!({
        "error": {
            "message": "Invalid param.",
            "code": "INVALID_PARAM",
            "id": "3d81ceae-475f-4600-b2a8-2bc116157532",
            "kind": "client",
            "info": { "param": param, "reason": reason },
        }
    });
    let mut resp = json_response(StatusCode::BAD_REQUEST, body);
    let header_value = HeaderValue::from_str(
        "Bearer realm=\"Engawa\", error=\"invalid_request\", error_description=\"Invalid param.\"",
    )
    .unwrap_or(HeaderValue::from_static("Bearer realm=\"Engawa\""));
    resp.headers_mut()
        .insert(header::WWW_AUTHENTICATE, header_value);
    resp
}

/// `HEAD`・`TRACE /api/ping`。Fastifyはこの2つのメソッドの本文を解析しない（Content-Typeも見ない）ので、
/// 引数が無く`#/type must be object`。HEADの応答の本文はhyperが送らない。
async fn api_ping_bodyless() -> Response {
    invalid_param("#/type", "must be object")
}

/// `GET /api/ping` → 405。
async fn api_ping_get() -> Response {
    json_response(
        StatusCode::METHOD_NOT_ALLOWED,
        error_body(api_errors::METHOD_NOT_ALLOWED),
    )
}

/// `/api/ping`の他メソッド → 405。
async fn api_method_not_allowed() -> Response {
    json_response(
        StatusCode::METHOD_NOT_ALLOWED,
        error_body(api_errors::METHOD_NOT_ALLOWED),
    )
}

/// 未知の`/api/*` → 404 `UNKNOWN_API_ENDPOINT`.
async fn api_unknown_endpoint() -> Response {
    json_response(
        StatusCode::NOT_FOUND,
        error_body(api_errors::UNKNOWN_API_ENDPOINT),
    )
}

/// readiness。`ready` + `SELECT 1` + `PING`. **依存チェックは短いtimeoutで**。依存停止でも503を速く返す。livenessは`/healthz`以外の別管理。
async fn healthz(State(state): State<AppState>) -> Response {
    let ready = state.ready.load(Ordering::Acquire);
    let db_ok = tokio::time::timeout(HEALTH_CHECK_TIMEOUT, crate::db::ping(&state.db))
        .await
        .ok()
        .and_then(std::result::Result::ok)
        .is_some();
    let redis_ok = tokio::time::timeout(HEALTH_CHECK_TIMEOUT, state.redis.ping())
        .await
        .ok()
        .and_then(std::result::Result::ok)
        .is_some();
    let ok = ready && db_ok && redis_ok;
    if !ok {
        tracing::warn!(ready, db_ok, redis_ok, "healthz reports not ready");
    }
    let status = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let mut resp = status.into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// ヘルスチェックの依存確認timeout。
pub const HEALTH_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// `Date.now()`. Node `pong: Date.now()`. ミリ秒整数。
pub fn epoch_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn trim_ascii(b: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = b.len();
    while start < end && b[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && b[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &b[start..end]
}

/// `TRACE_ID_HEADER`の再エクスポート。
pub const TRACE_ID_HEADER_NAME: &str = TRACE_ID_HEADER;

/// `Method`の再エクスポート（テスト用）。
pub type HttpMethod = Method;

/// `Bytes`の再エクスポート。
pub type BodyBytes = Bytes;
