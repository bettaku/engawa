# syntax=docker/dockerfile:1
# SPDX-License-Identifier: AGPL-3.0-only
#
# engawa-backend（Rust版）の配布用イメージ。
# Node版のイメージ（ルートの Dockerfile）とは別のイメージにする（docs/rust-migration/distribution.md）。
#
# ビルド（リポジトリのルートを context にする。config.schema.json を include_str! するため）:
#   docker build -f packages/backend-rs/Dockerfile -t engawa-backend:local .
#
# 送るファイルは packages/backend-rs/Dockerfile.dockerignore で絞っている。

# rust-toolchain.toml の channel と合わせる。上げるときはこのタグも上げる（ADR-0007）
ARG RUST_VERSION=1.100.0
ARG DEBIAN_SUITE=bookworm

FROM rust:${RUST_VERSION}-${DEBIAN_SUITE} AS build
WORKDIR /src/packages/backend-rs
# aws-lc-rs の C コードのビルドに cmake と perl が要る（ADR-0007）
RUN apt-get update && apt-get install -y --no-install-recommends cmake perl \
	&& rm -rf /var/lib/apt/lists/*
COPY packages/backend-rs/rust-toolchain.toml packages/backend-rs/Cargo.toml packages/backend-rs/Cargo.lock ./
COPY packages/backend/config.schema.json /src/packages/backend/config.schema.json
# 依存のビルドを先に済ませて層をキャッシュする（src のダミーでパッケージを通す）
RUN mkdir src && echo 'fn main() {}' > src/main.rs && echo 'pub fn stub() {}' > src/lib.rs \
	&& cargo build --release --locked \
	&& rm -rf src
COPY packages/backend-rs/src ./src
# ダミーの成果物より古い mtime のソースが「新しい」と見なされないよう、touch してから本ビルドする
RUN find src -type f -exec touch {} + \
	&& cargo build --release --locked --bin engawa-backend \
	&& strip target/release/engawa-backend

FROM debian:${DEBIAN_SUITE}-slim AS runner
ARG UID="991"
ARG GID="991"
# ca-certificates: PostgreSQL への TLS 接続の検証（sqlx の tls-rustls-aws-lc-rs-native-roots はシステムの証明書を使う）
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& groupadd -g "${GID}" engawa \
	&& useradd -l -u "${UID}" -g "${GID}" -m -d /engawa engawa
COPY --from=build /src/packages/backend-rs/target/release/engawa-backend /usr/local/bin/engawa-backend

# Node版のイメージと同じ場所（/cherrypick/.config/default.yml）に設定ファイルをマウントする前提
WORKDIR /cherrypick
ENV CHERRYPICK_CONFIG_YML=/cherrypick/.config/default.yml
USER engawa
EXPOSE 3000
# SIGTERM は engawa-backend 自身が受けて drain する（PID 1 で動かす。tini は使わない）
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/engawa-backend"]

LABEL org.opencontainers.image.source="https://github.com/bettaku/engawa" \
	org.opencontainers.image.description="Engawa backend (Rust, packages/backend-rs)" \
	org.opencontainers.image.licenses="AGPL-3.0-only"
