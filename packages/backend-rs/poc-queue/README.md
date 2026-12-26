<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# poc-queue — BullMQ Node管理キュー + 内部RPC の検証PoC（RUST-08）

[移行計画](../../../docs/RUST_BACKEND_MIGRATION_PLAN.md) §5.3 と [ADR-0006](../../../docs/adr/0006-job-queue.md) の決定案「Node.js / BullMQがキューを管理し、移行済みの処理を内部RPCでRustに委譲する」が成り立つ条件を、現行の `bullmq` **5.61.0**（`packages/backend/package.json`）で実測するための検証コード。

本番コード（`packages/backend/src`）は変更しない。検証結果は [ADR-0010](../../../docs/adr/0010-queue-rpc.md) に記録する。

## 構成

```text
poc-queue/
  rust-worker/    Rust製の「移行済みジョブ処理」。Unix socket上のHTTP/JSONサーバー（axum）
  node/           Node.js製のキュー管理。BullMQ Workerがprocessorから内部RPCを呼ぶ
  interop-rust/   bullmq-official（Rust）の add・get・worker・cron を行う CLI（相互運用の確認用）
```

- `rust-worker`: `POST /jobs` でジョブ処理を実行する。`operationId` ごとに処理状態（`running`/`done`）と実行回数を保持し、`GET /operations/{id}` で結果を照会できる（計画 §9「operation IDで結果を照会」に対応）。`dedup` 指定時、実行中の同じoperation IDへの呼び出しは完了を待って結果を返す（attach）。実行のたびに `executions.jsonl` に記録するので、二重実行を数えられる。処理本体は `tokio::spawn` の detached task で実行する（axum/hyper はクライアント切断でハンドラの future を drop するため、ハンドラ内で処理を await すると切断と同時に止まる）。これにより、Node側がRPCタイムアウトで切断しても、または呼んだプロセスが死んでも、処理は完了まで継続する。完了は `tokio::sync::Notify` で待つ（以前は 50ms ごとのポーリングで、往復のたびに最大 50ms が乗っていた）。`POC_QUIET=1` で、要求ごとの標準エラー出力と `executions.jsonl` への記録を止める（計測用）。
- `node`: `Worker`（`queue:poc`）のprocessorが、Unix socket越しに `POST /jobs` を呼ぶ。`x-internal-auth`（呼び出し元認証）と `x-trace-id`（trace ID = job id）を送る。

## 前提

- Redis 7。`POC_REDIS_HOST`/`POC_REDIS_PORT`（既定 `127.0.0.1:56312`。`packages/backend/test/compose.yml` の `redistest` と同じポート）
- Node.js（`bullmq` 5.61.0 を `node/package.json` で固定）
- Rust（`packages/backend-rs` と同じツールチェーン）

## 実行

```sh
# 0. Redisを起動する（既存のテスト環境を使う）
docker compose -f packages/backend/test/compose.yml up -d redistest

# 1. Rust側を起動する
cd packages/backend-rs/poc-queue/rust-worker
cargo run --release
#   POC_SOCK=/tmp/engawa-poc-queue.sock (既定)
#   POC_TOKEN=... 共有シークレット（既定 dev-poc-token）
#   POC_LOG=executions.jsonl 実行記録の出力先

# 2. Node側の依存を入れてシナリオを実行する
cd ../node
pnpm install --ignore-workspace   # bullmq 5.61.0 だけを入れる（ワークスペース外）
node poc.mjs        # S1〜S5を順に実行し、結果を results.json に書く
```

## シナリオ（ADR-0006「採用前に検証すること」に対応）

| ID | 確かめること | 手順 |
| --- | --- | --- |
| S1 | RPC往復の基本費用 | work=500ms、timeout=5s で完了時間とRPC処理時間を比較 |
| S2a | RPCタイムアウト後もRust処理が続く → 再試行で二重実行 | dedup無し、work=3000ms、timeout=1000ms、attempts=3、backoff=2000ms。試行ごとに新しい実行が始まり executions=3、ジョブはfailedになることを確認 |
| S2b | operation IDの照合で二重実行を防げる | dedup有り、同条件。再試行が実行中opにattachするか、完了済みならalready-doneを返し、executions=1で完了 |
| S3 | 処理時間 > lockDuration でもロック更新が続く | work=12s、lockDuration=5s（既定30sを短縮）。stalledイベントが出ず、ロックTTLが更新されることを確認 |
| S4 | workerの停止時の待機 | 実行中に `worker.close()`。RPCの完了を待ってからcloseが返ることを実測 |
| S5 | workerプロセスの死亡 → stalled検出 → 別workerが再処理 | 子プロセスをSIGKILL。lockDuration経過後にstalledとして回収され、実行中opへattachして完了 |

ワーカー設定（lockDuration=5000ms, stalledInterval=3000ms, maxStalledCount=1）は、本番の既定値（BullMQ 5系の既定、コード内に上書きなし）を速く回すために縮めたもの。実測値は `results.json` とADR-0010に記録する（2026-11-29 に S1〜S5 を実行し、すべて成立）。

`POC_SOCK` は Unix socket の長さの上限（macOS では約104バイト）より短いパスにする。長いと `path must be shorter than SUN_LEN` で起動に失敗する。

Node側は、リポジトリの pnpm ワークスペースに入れずに `pnpm install --ignore-workspace` で入れる。

## 並列128での往復の費用（c18）

`node/rpc-bench.mjs` は、同じジョブを「Node の processor 内で待つだけ（local）」と「rust-worker に RPC で頼む（rpc）」で処理し、並列128での処理時間とスループットを比べる。rust-worker は自分で起動する（`POC_QUIET=1`、socket は `/tmp/engawa-poc-bench.sock`）。

```sh
(cd rust-worker && cargo build --release)
cd node && node rpc-bench.mjs   # 結果は rpc-bench-results.json
```

`BENCH_JOBS`（既定 3000）、`BENCH_RUNS`（既定 5）、`BENCH_CONCURRENCY`（既定 128）、`BENCH_WORK_MS`（既定 `0,50`）で条件を変えられる。2026-12-09 の結果は ADR-0010「並列128での往復の費用」。

## bullmq-official との相互運用（c18）

`node/interop.mjs` は、投入側（Node `bullmq` 5.61.0 / Rust `bullmq-official`）× 処理側（同）の4つの組み合わせで、投入・処理・再試行・delay・jobId のまとめ・stalled の回収を確かめる。処理側はどちらも子プロセスで動かす（Node は `node/interop-worker.mjs`、Rust は `interop-rust` の `worker`）。

```sh
# bullmq-official 1.5.4 は yank 済みの serde 1.0.229 を完全一致で指定しているので、
# Cargo.lock なしでは依存を解決できない。backend-rs の Cargo.lock を写してからビルドする。
cp ../Cargo.lock interop-rust/Cargo.lock
(cd interop-rust && cargo build --release)
cd node && node interop.mjs     # 結果は interop-results.json。NG の件数を最後に出す
```

- prefix は `engawapoc`。`bullmq-official` は `:` を含む prefix を受け付けないので、本番と同じ `queue:<name>` は使えない（ADR-0010「相互運用の実機確認」の発見1）。
- `INTEROP_ONLY=rust-node`（カンマ区切り）で組み合わせを絞り、`INTEROP_SKIP_STALLED=1` で stalled の試験を飛ばせる。`INTEROP_DEBUG=1` で、NG のときにジョブの hash と worker のイベントを出す。
- 観測に使う Node の `Queue` は `skipMetasUpdate: true` で開き、meta に `version` を書かない。どちらの SDK がキューを作ったかを meta で見分けるため。
- 2026-12-09 の結果は ADR-0010「相互運用の実機確認」。

## 定期ジョブの次回時刻の比較

`node/cron-compare.mjs` は、Engawa の定期ジョブの pattern（`QueueService.ts` から読む）について、Node（`cron-parser`）と Rust（`croner`）の次回時刻を比べる。Redis は使わない。4並列で40秒ほどかかる。

```sh
(cd interop-rust && cargo build --release)   # Cargo.lock の用意は上と同じ
cd node && node cron-compare.mjs             # 結果は cron-compare-results.json
```

2026-12-24 の結果は ADR-0010「定期ジョブの次回時刻の比較」。
