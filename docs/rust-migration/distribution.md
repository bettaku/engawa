# Rust版（engawa-backend）の配布

作成日: 2026-12-04

状態: 案。Dockerfile と CI でのビルドの確認を入れた。**イメージの公開（GHCR への push）はまだしない**（§4 で決める）。

関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §6（DBマイグレーションと配布）・§9（切り替えと切り戻し）、[ADR-0007](../adr/0007-toolchain-and-tls.md)（ツールチェーンと TLS）、[ADR-0012](../adr/0012-request-splitting.md)（振り分け）、[request-splitting.md](request-splitting.md) §8（本番への適用）

## 1. 何を作ったか

| ファイル | 内容 |
| --- | --- |
| [packages/backend-rs/Dockerfile](../../packages/backend-rs/Dockerfile) | 2段のビルド。`rust:1.100.0-bookworm` でビルドし、`debian:bookworm-slim` に実行ファイルだけを置く。非 root（UID/GID 991、Node 版のイメージと同じ）。`ENTRYPOINT` は `engawa-backend` を PID 1 で直接動かす |
| [packages/backend-rs/Dockerfile.dockerignore](../../packages/backend-rs/Dockerfile.dockerignore) | リポジトリのルートを context にするので、送るファイルを `backend-rs` のソースと `config.schema.json` だけに絞る |
| `.github/workflows/rust-backend.yml` の `image` ジョブ | Rust 関連の変更がある PR と develop への push で、イメージをビルドし、起動して `/api/ping` が返ることを確かめる。push はしない |

ビルド:

```sh
docker build -f packages/backend-rs/Dockerfile -t engawa-backend:local .
```

context をリポジトリのルートにするのは、`engawa-backend` が `packages/backend/config.schema.json` をビルド時に取り込む（`include_str!`）ため。既存の計測用の上書き（`packages/backend/test-baseline/compose.rust.yml`）は `packages/` を context にした同じ手順で、これとは別に残す。

## 2. 実行のしかた

設定ファイルは Node 版と同じものを読む。イメージの中の既定の場所は `/cherrypick/.config/default.yml`（`CHERRYPICK_CONFIG_YML`）で、Node 版のイメージと同じ場所にマウントすれば同じファイルを使える。

```sh
docker run -d --name engawa-backend-rs \
  -p 127.0.0.1:3001:3000 \
  -v /path/to/.config:/cherrypick/.config:ro \
  --network <db・redis に届くネットワーク> \
  engawa-backend:local
```

- **待ち受けのアドレス**: `engawa-backend` は TCP では常に `0.0.0.0:<port>` で待ち受ける（`src/main.rs`）。コンテナでは `-p 127.0.0.1:3001:3000` のようにホスト側を絞る。**コンテナを使わずに systemd で直接動かす場合は、3001 番がインターネットから届かないことをファイアウォールで確かめるか、Unix socket（`socket`）を使う**（request-splitting.md §8 の1）。
- **終了**: `docker stop` の SIGTERM を `engawa-backend` が受け、readiness を落としてから drain する（[fault-injection.md](fault-injection.md) #13〜#17）。drain の期限は `ENGAWA_SHUTDOWN_TIMEOUT_MS`（既定 30000）なので、`docker stop -t` はそれより長くする（例: `-t 40`）。
- **ヘルスチェック**: イメージに `HEALTHCHECK` は付けていない（`curl` などを入れていないため）。readiness は nginx の `auth_request` が `/healthz` を照会する（ADR-0012）。Docker の healthcheck が要る場合は §4 の3で決める。
- **マイグレーション**: `engawa-backend` は DDL を実行しない（TypeORM が唯一の管理元、移行計画 §6）。Node 版の `pnpm migrate` を先に済ませる。

## 3. Node 版のイメージとの並べ方（案）

| 案 | 内容 | 長所 | 短所 |
| --- | --- | --- | --- |
| **A: 別のイメージ（推奨）** | `ghcr.io/bettaku/engawa` は今のまま。Rust 版は別名（例: `ghcr.io/bettaku/engawa-backend-rs`） | Node 版のイメージを変えずに済む（移行計画 §7 フェーズ1「無変更の旧版へ戻せる」）。Rust 版だけを止める・差し替えるのが簡単。イメージが小さい | イメージとタグを2つ管理する。版の組み合わせ（どの Node 版とどの Rust 版を一緒に動かしてよいか）を記録する必要がある |
| B: 同じイメージに同梱 | Node 版のイメージに `engawa-backend` を足し、コマンドで切り替える | 版の組み合わせが1つに決まる | Node 版のイメージが変わり、Rust のビルドが Node 版のリリースを止めうる。Rust 版だけの更新ができない |

推奨は A（**2026-12-26 に A に決定**。イメージの名前は、公開するときに決める）。混在期間は、振り分け（ADR-0012）で経路ごとに担当を切り替えるので、Rust 版を独立して止めたり戻したりできる方が切り戻しに向く。最終的に Node 版のバックエンドをなくす段階（フェーズ6）で、イメージの名前を `ghcr.io/bettaku/engawa` に寄せるかを改めて決める。

版の組み合わせは、両方のイメージを同じコミットから作り、タグを揃える（develop は `develop`、リリースは同じ版番号）ことで管理する案とする。Rust 版はまだ DB に書き込まないので、組み合わせの制約は契約（`/api/*` の応答）と `config.schema.json` だけになる。

## 4. 決めてほしいこと

1. **イメージの並べ方**: A（別イメージ）に決定（2026-12-26）。残るのはイメージの名前。
2. **公開の時期**: GHCR への push を、develop のたびに行うか、RUST-07（本番で一部の要求を Rust 版へ送る）の直前に行うか。リリース版のイメージの公開はリリースの CI（`release-artifacts.yml`）の方針（GHCR のみ、来歴証明はリリース版だけ）に合わせる。
3. **ヘルスチェック**: Docker の `HEALTHCHECK` を付けるか。付けるなら、`curl` を入れるか、`engawa-backend` に自身の `/healthz` を確かめる引数を足すか。
4. **対応する CPU**: 今の CI は `linux/amd64` だけをビルドする。Node 版のイメージは `linux/amd64` と `linux/arm64` を作っている。arm64 も要るか。
