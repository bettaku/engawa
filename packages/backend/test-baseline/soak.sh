#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# RUST-02: web を再起動せずに全シナリオを繰り返し流し、イベントループ遅延と CPU の抑制を1秒ごとに残す。
# 長く動いたプロセスでだけ起きる張り付き（docs/rust-migration/baseline/README.md §4.6）を再現させるための試験。
#
# 前提: web が compose.eld.yml（イベントループ遅延の記録）を重ねて起動していること。
#   プロファイラなし（既定。ELU・遅延を見るときはこちら）:
#     docker compose -f compose.yml -f compose.gc.yml -f compose.eld.yml up -d web
#   プロファイラあり（SOAK_PROFILE=1。master の CPU プロファイルを10分ごとに取る）:
#     docker compose -f compose.yml -f compose.prof.yml -f compose.eld.yml up -d web
#   プロファイラは待機中の ELU を約 0.7 に上げ、取得の開始でループを約 0.8 秒止める（§4.6.1）。
#
#   [SOAK_PROFILE=1] ./soak.sh [CYCLES=3] [RATE=50] [DURATION=2m]
#
# mix の重みは k6/baseline.js の既定か、fixture/weights.json。使った重みは results/*.k6.json に残る。
#
# 結果: results/soak-<開始時刻>/
#   web-key.log   web のログのうち、遅延・遅いクエリ・chart の保存・Mark-Compact（--trace-gc）の行
#   cgroup.tsv    web・db・redis・VM 全体の CPU 時間と抑制（1秒ごと、計測の合間も含む。列は sampler.sh）
#   timeline.tsv  各計測の開始時刻
#   host-load.tsv 各計測の開始時のホストの load average（ほかの負荷がなかったかを後で確かめる）
#   chunk-N.cpuprofile・chunks.tsv  SOAK_PROFILE=1 のときだけ
# 各計測の結果は results/ に通常どおり。突き合わせは eld-report.mjs。

set -euo pipefail
cd "$(dirname "$0")"

CYCLES=${1:-3}
RATE=${2:-50}
DURATION=${3:-2m}
OUT="results/soak-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

PROFILE=${SOAK_PROFILE:-0}
if [ "$PROFILE" = 1 ]; then
	curl -fs http://127.0.0.1:9229/json/list >/dev/null || { echo "inspector not reachable; start web with compose.prof.yml" >&2; exit 1; }
fi

web=$(docker compose -f compose.yml ps -q web)
docker inspect -f 'id={{.Id}} startedAt={{.State.StartedAt}}' "$web" > "$OUT/web.txt"
# grep -q は最初の一致で抜けるため、ログが多いと docker logs が SIGPIPE で落ち、pipefail で失敗扱いになる。
# サブシェルで pipefail を外す
if ! (set +o pipefail; docker logs "$web" 2>/dev/null | grep -qm1 '^ELD'); then
	echo "no ELD lines in web logs; start web with compose.eld.yml to record event loop delay" >&2
	exit 1
fi

# 計測が途中で失敗して set -e で抜けた場合も、記録のループと取得中のプロセスを止める。
# sampler の起動の失敗でもログの収集が残らないよう、何かを動かす前に登録する
logs=
sampler=
capture=
stop_capture() {
	local status=$?
	[ -z "$sampler" ] || docker exec "$sampler" pkill -f "sampler.sh loop 1 /$OUT/cgroup.tsv" 2>/dev/null || true
	kill ${capture:+"$capture"} ${logs:+"$logs"} 2>/dev/null || true
	pkill -f "prof-capture.mjs --seconds 600 --out $OUT" 2>/dev/null || true
	pkill -f "docker logs -f $web" 2>/dev/null || true
	wait ${capture:+"$capture"} ${logs:+"$logs"} 2>/dev/null || true
	return "$status"
}
trap stop_capture EXIT

# プロセスが起動してからの ELD 行・遅いクエリ・chart の保存・Mark-Compact のログを、soak の間ずっと残す。
# 各計測の .web.log は計測の区間だけなので、計測の合間に起きた保存や最初に遅くなった時刻はこちらで追う
(
	# 行の長さは awk で切る（行ごとに fflush して、止めたときに取りこぼさない）。grep -oE '^.{1,300}' は
	# macOS の BSD grep で「maximum repetition exceeds 255」になり、何も残らなかった（2026-12-04）
	docker logs -f "$web" 2>/dev/null | grep --line-buffered -E '^ELD|query is slow|: Updated|: Write skipped|: Failed to save|ms: Mark-Compact' | awk '{ print substr($0, 1, 300); fflush() }' >> "$OUT/web-key.log"
) &
logs=$!

# CPU 時間と抑制を、計測の合間も含めて1秒ごとに残す。run.sh の計測が使う sampler と同じコンテナで動かす
docker compose -f compose.yml --profile tools up -d sampler >/dev/null 2>&1
sampler=$(docker compose -f compose.yml --profile tools ps -q sampler)
db=$(docker compose -f compose.yml ps -q db)
redis=$(docker compose -f compose.yml ps -q redis)
printf 'ts\tlabel\tcontainer\tcpu_usec\tanon_bytes\tnr_throttled\tthrottled_usec\tepoch\n' > "$OUT/cgroup.tsv"
docker exec -d "$sampler" sh /sampler.sh loop 1 "/$OUT/cgroup.tsv" "web=$web" "db=$db" "redis=$redis" vm=/

# 10分ごとのプロファイル。soak が終わったら止める
if [ "$PROFILE" = 1 ]; then
	(
		n=1
		while true; do
			start=$(date +%s)
			node prof-capture.mjs --seconds 600 --out "$OUT/chunk-$n.cpuprofile" 2>>"$OUT/capture.log" || break
			printf 'chunk-%s\t%s\t%s\n' "$n" "$start" "$(date +%s)" >> "$OUT/chunks.tsv"
			n=$((n + 1))
		done
	) &
	capture=$!
fi
scenarios=(emojis_anon meta_anon ltl_anon notes_show_anon users_show_anon htl_auth i_auth notifications_auth mix)
for c in $(seq 1 "$CYCLES"); do
	for s in "${scenarios[@]}"; do
		r=$RATE
		# i/notifications の利用者ごとの制限（small の50人なら 40rps まで）
		[ "$s" = notifications_auth ] && r=25
		printf '%s\t%s\tcycle %s\t%s\t%s\n' "$(date +%s)" "$(date +%H:%M:%S)" "$c" "$s" "$r" >> "$OUT/timeline.tsv"
		printf '%s\t%s\n' "$(date +%s)" "$(uptime | sed 's/.*averages*: *//')" >> "$OUT/host-load.tsv"
		./run.sh measure "$s" "$r" "$DURATION" warm 2>&1 | tail -1 | tee -a "$OUT/runs.log"
	done
done

# 取得中のプロファイルは、最後の区切りまで待たずに捨てる（EXIT の trap で止める）
echo "soak done: $OUT" >&2
