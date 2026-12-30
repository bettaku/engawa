#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# readiness ゲート（auth_request + engawa_ready キャッシュ）の費用と切り戻し時間を測る（orch c15）。
#
#   ./run.sh up <cache>        起動。<cache> は照会キャッシュの秒数（0 はキャッシュなし。
#                              1u・1ut・1x のような書き方は prepare() の注を参照）
#   ./run.sh overhead <cache>  要求ごとの上乗せ（k6）。<cache> は up と同じ値を渡す（結果の名前に使う）。
#                              1 のときは比較用（ゲートなし・Node版の代わり・Rust版へ直接）も測る
#   ./run.sh failover <cache> <scenario>  term | kill | redis | pause で切り戻し・復帰の時間を測る
#   ./run.sh all               cache 0・1・1u・5・1ut・1x で overhead と failover 全部を順に流す
#   ./run.sh down              停止・削除
#
# 結果は $BENCH_OUT（既定: ./results/<日時>/）に JSON で残る。BENCH_CACHES で all の対象を変える。
# 環境変数: BENCH_PROJECT（compose の project 名、既定 c15-bench）、BENCH_EDGE_PORT・
# BENCH_RUST_PORT（ホストのポート、既定 62580・62501）、BENCH_RATE（overhead の open
# モードの要求/秒、既定 200）、BENCH_VUS（closed モードの並列数、既定 32）、
# BENCH_DURATION（k6 の1回の長さ、既定 20s）、BENCH_PROBE_RATE（failover の要求/秒、既定 50）。
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
split_dir="$(cd "$here/.." && pwd)"
export BENCH_PROJECT="${BENCH_PROJECT:-c15-bench}"
export BENCH_EDGE_PORT="${BENCH_EDGE_PORT:-62580}"
export BENCH_RUST_PORT="${BENCH_RUST_PORT:-62501}"
# Docker Desktop が共有するパスに置くため、作業用の写しはこのディレクトリの下に作る
work="${BENCH_WORK:-$here/.work}"
out="${BENCH_OUT:-$here/results/$(date +%Y%m%d-%H%M%S)}"
rate="${BENCH_RATE:-200}"
vus="${BENCH_VUS:-32}"
duration="${BENCH_DURATION:-20s}"
probe_rate="${BENCH_PROBE_RATE:-50}"
# compose.yml は毎回 BENCH_ENGAWA_DIR を要る。up が書いた最後の写しを使う。
export BENCH_ENGAWA_DIR="${BENCH_ENGAWA_DIR:-$(cat "$work/current" 2>/dev/null || echo "$work/none")}"

dc() { docker compose -p "$BENCH_PROJECT" -f "$here/compose.yml" "$@"; }
now() { python3 -c 'import time; print(time.time())'; }

# contrib/request-splitting の本番用断片（1x と同じ設定）を写し、照会のキャッシュの設定を書き換える。
prepare() {
	local cache="$1" dir="$work/engawa-cache$1"
	rm -rf "$dir" && mkdir -p "$dir/routes-enabled"
	cp -R "$split_dir/anon-gate.conf" "$split_dir/proxy-common.conf" "$split_dir/nginx-server.conf" "$split_dir/routes.d" "$dir/"
	cp "$split_dir/routes-enabled/api-ping.conf" "$dir/routes-enabled/"
	# 書き方: 秒数のあとに u（use_stale updating + background_update）、t（照会の短い timeout）、
	# x（照会が失敗したら古い結果を使わない: use_stale は updating だけ + 短い timeout。
	# background_update は使わない）を付けられる。例 1ut、1x
	local base="${cache%x}" short_timeout=0 updating=0 strict=0
	[ "$base" != "$cache" ] && strict=1 && short_timeout=1
	local base2="${base%t}"
	[ "$base2" != "$base" ] && short_timeout=1
	base="$base2"
	local secs="${base%u}"
	[ "$secs" != "$base" ] && updating=1
	if [ "$secs" = 0 ]; then
		sed -i.bak 's/^\tproxy_cache engawa_ready;$/\tproxy_cache off;/' "$dir/nginx-server.conf"
		grep -q $'^\tproxy_cache off;$' "$dir/nginx-server.conf"
	else
		sed -i.bak "s/^\tproxy_cache_valid 200 503 1s;$/\tproxy_cache_valid 200 503 ${secs}s;/" "$dir/nginx-server.conf"
		grep -q $'^\tproxy_cache_valid 200 503 '"${secs}s;$" "$dir/nginx-server.conf"
	fi
	# u: 期限切れの照会を更新している間、ほかの要求は古い結果を使い（updating）、
	# 更新は要求を待たせずに裏で行う（background_update）
	if [ "$updating" = 1 ]; then
		sed -i.bak 's/^\tproxy_cache_use_stale updating;$/\tproxy_cache_use_stale error timeout updating;\n\tproxy_cache_background_update on;/' "$dir/nginx-server.conf"
		grep -q $'^\tproxy_cache_background_update on;$' "$dir/nginx-server.conf"
	elif [ "$strict" = 0 ]; then
		# 印なし: 変更前の設定（照会が失敗したら古い結果を使う）
		sed -i.bak 's/^\tproxy_cache_use_stale updating;$/\tproxy_cache_use_stale error timeout;/' "$dir/nginx-server.conf"
		grep -q $'^\tproxy_cache_use_stale error timeout;$' "$dir/nginx-server.conf"
	else
		grep -q $'^\tproxy_cache_use_stale updating;$' "$dir/nginx-server.conf"
	fi
	# t・x 以外は、照会の短い timeout を外して既定（connect・read とも60秒）に戻す
	if [ "$short_timeout" = 0 ]; then
		sed -i.bak -e '/^\tproxy_connect_timeout 1s;$/d' -e '/^\tproxy_read_timeout 3s;$/d' "$dir/nginx-server.conf"
		[ "$(grep -c $'^\tproxy_read_timeout' "$dir/nginx-server.conf")" = 0 ]
	else
		grep -q $'^\tproxy_read_timeout 3s;$' "$dir/nginx-server.conf"
	fi
	rm -f "$dir/nginx-server.conf.bak"
	if [ "${BENCH_READY_DEBUG:-0}" = 1 ]; then
		sed -i.bak 's|^\taccess_log /var/log/nginx/engawa-ready.log engawa_ready if=$engawa_ready_log;$|&\n\taccess_log /var/log/nginx/bench-ready.log bench_ready;|' "$dir/nginx-server.conf"
		grep -q bench-ready.log "$dir/nginx-server.conf"
		rm -f "$dir/nginx-server.conf.bak"
	fi
	# 比較用の経路: ゲートなしで engawa_split へ / Node版へ直接
	cat > "$dir/routes-enabled/zz-bench.conf" <<'CONF'
location = /bench/ungated/api/ping {
	proxy_pass http://engawa_split/api/ping;
	include /etc/nginx/engawa/proxy-common.conf;
}
location = /bench/node/api/ping {
	proxy_pass http://engawa_node/api/ping;
	include /etc/nginx/engawa/proxy-common.conf;
}
CONF
	echo "$dir"
}

wait_ready() {
	for _ in $(seq 1 120); do
		if curl -fs -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:$BENCH_EDGE_PORT/api/ping" \
			&& [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$BENCH_RUST_PORT/healthz")" = 200 ]; then
			# 振り分けが rust まで戻っているか
			if curl -s -D - -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:$BENCH_EDGE_PORT/api/ping" | grep -qi '^x-engawa-impl: rust'; then
				return 0
			fi
		fi
		sleep 0.5
	done
	echo "not ready" >&2
	return 1
}

up() {
	local cache="$1"
	BENCH_ENGAWA_DIR="$(prepare "$cache")"
	echo "$BENCH_ENGAWA_DIR" > "$work/current"
	dc up -d --force-recreate edge >/dev/null 2>&1 || dc up -d --force-recreate edge
	dc up -d db redis rustnet rust node >/dev/null
	wait_ready
	echo "cache=$cache ready"
}

ready_log_lines() { dc exec -T edge sh -c 'wc -l < /var/log/nginx/engawa-ready.log 2>/dev/null || echo 0' | tr -d ' \r'; }

k6run() {
	local name="$1"; shift
	mkdir -p "$out"
	local before after
	before="$(ready_log_lines)"
	dc --profile load run --rm -T "$@" k6 run --quiet /bench/k6-overhead.js 2>/dev/null | grep '^{' > "$out/overhead-$name.json"
	after="$(ready_log_lines)"
	python3 - "$out/overhead-$name.json" "$before" "$after" <<'PY'
import json, sys
p, b, a = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
d = json.load(open(p)); d["healthz_queries"] = a - b
json.dump(d, open(p, "w")); print(json.dumps(d))
PY
}

overhead() {
	local cache="$1"
	for mode in open closed; do
		local e=(-e MODE="$mode" -e RATE="$rate" -e VUS="$vus" -e DURATION="$duration")
		k6run "c${cache}-gated-$mode" "${e[@]}" -e TARGET=http://edge/api/ping
		if [ "$cache" = 1 ]; then
			k6run "ungated-$mode" "${e[@]}" -e TARGET=http://edge/bench/ungated/api/ping
			k6run "nodestub-$mode" "${e[@]}" -e TARGET=http://edge/bench/node/api/ping
			k6run "direct-rust-$mode" "${e[@]}" -e TARGET=http://rustnet:3001/api/ping
		fi
	done
}

failover() {
	local cache="$1" scenario="$2" stop_cmd start_cmd
	case "$scenario" in
		term) stop_cmd=(stop -t 10 rust); start_cmd=(start rust) ;;
		kill) stop_cmd=(kill rust); start_cmd=(start rust) ;;
		redis) stop_cmd=(stop redis); start_cmd=(start redis) ;;
		pause) stop_cmd=(pause rust); start_cmd=(unpause rust) ;;
		*) echo "unknown scenario: $scenario" >&2; return 1 ;;
	esac
	mkdir -p "$out"
	local rec="$out/failover-c${cache}-$scenario.jsonl" ev="$out/failover-c${cache}-$scenario.events.jsonl"
	: > "$ev"
	# probe は compose のネットワークの中の k6（k6-probe.js）。起動に数秒かかるので先に出す
	dc --profile load run --rm -T -e DURATION=65s -e RATE="$probe_rate" -e TIMEOUT=30s k6 \
		run --quiet --log-format raw /bench/k6-probe.js 2>&1 | grep '^{' > "$rec" &
	local pid=$!
	sleep 10
	# t: コマンドを出す直前、t_done: コマンドが戻った時刻（compose 自体の時間の幅）
	local t
	t="$(now)"; dc "${stop_cmd[@]}" >/dev/null 2>&1 || echo "stop failed: ${stop_cmd[*]}" >&2
	printf '{"t":%s,"t_done":%s,"name":"down","expect":"node"}\n' "$t" "$(now)" >> "$ev"
	sleep 15
	t="$(now)"
	# 失敗しても次の測定のために必ず戻す
	until dc "${start_cmd[@]}" >/dev/null 2>&1; do echo "retry: ${start_cmd[*]}" >&2; sleep 1; done
	printf '{"t":%s,"t_done":%s,"name":"up","expect":"rust"}\n' "$t" "$(now)" >> "$ev"
	wait "$pid" || echo "probe exited with $?" >&2
	python3 "$here/probe.py" analyze --records "$rec" --events "$ev" | tee "$out/failover-c${cache}-$scenario.json"
	wait_ready
}

meta() {
	mkdir -p "$out"
	{
		echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
		echo "git: $(git -C "$here" rev-parse --short HEAD)"
		echo "host: $(uname -sm) $(sysctl -n machdep.cpu.brand_string 2>/dev/null || true)"
		echo "docker: $(docker version --format '{{.Server.Version}}') ncpu=$(docker info --format '{{.NCPU}}') mem=$(docker info --format '{{.MemTotal}}')"
		echo "rust_image: $(docker image inspect "${BENCH_RUST_IMAGE:-engawa-backend:local}" --format '{{.Id}} {{.Created}}')"
		echo "nginx: $(dc exec -T edge nginx -v 2>&1)"
		echo "rate=$rate vus=$vus duration=$duration probe_rate=$probe_rate"
	} > "$out/meta.txt"
	cat "$out/meta.txt"
}

case "${1:-}" in
	prepare) prepare "${2:?cache seconds}" ;;
	up) up "${2:?cache seconds}" ;;
	overhead) overhead "${2:-1}" ;;
	failover) failover "${2:?cache seconds}" "${3:?scenario}" ;;
	down) dc --profile load down -v --remove-orphans ;;
	all)
		for cache in ${BENCH_CACHES:-0 1 1u 5 1ut 1x}; do
			up "$cache"
			[ "$cache" = 0 ] && meta
			overhead "$cache"
			for s in term kill redis pause; do
				failover "$cache" "$s"
			done
		done
		echo "results: $out"
		;;
	*) sed -n '2,19p' "$0"; exit 1 ;;
esac
