#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# RUST-02: web を再起動せずに全シナリオを繰り返し流し、その間 master の CPU プロファイルを10分ごとに取る。
# 長く動いたプロセスでだけ起きる張り付き（docs/rust-migration/baseline/README.md §4.6）を再現させるための試験。
#
# 前提: web が compose.prof.yml（インスペクタ付き）と compose.eld.yml（イベントループ遅延の記録）で起動していること。
#   docker compose -f compose.yml -f compose.prof.yml -f compose.eld.yml up -d web
#
#   ./soak.sh [CYCLES=3] [RATE=50] [DURATION=2m]
#
# 結果: results/soak-<開始時刻>/ にプロファイル（chunk-N.cpuprofile）と、web のログのうち
# 遅延・遅いクエリ・chart の保存の行（web-key.log）を残す。各計測の結果は results/ に通常どおり。
# 遅延が最初に大きくなった時刻と、その前後のログ・プロファイルの突き合わせは eld-report.mjs。

set -euo pipefail
cd "$(dirname "$0")"

CYCLES=${1:-3}
RATE=${2:-50}
DURATION=${3:-2m}
OUT="results/soak-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

curl -fs http://127.0.0.1:9229/json/list >/dev/null || { echo "inspector not reachable; start web with compose.prof.yml" >&2; exit 1; }

web=$(docker compose -f compose.yml ps -q web)
docker inspect -f 'id={{.Id}} startedAt={{.State.StartedAt}}' "$web" > "$OUT/web.txt"
# grep -q は最初の一致で抜けるため、ログが多いと docker logs が SIGPIPE で落ち、pipefail で失敗扱いになる。
# サブシェルで pipefail を外す
if ! (set +o pipefail; docker logs "$web" 2>/dev/null | grep -qm1 '^ELD'); then
	echo "no ELD lines in web logs; start web with compose.eld.yml to record event loop delay" >&2
	exit 1
fi

# プロセスが起動してからの ELD 行・遅いクエリ・chart の保存のログを、soak の間ずっと残す。
# 各計測の .web.log は計測の区間だけなので、計測の合間に起きた保存や最初に遅くなった時刻はこちらで追う
(
	# 行の長さは awk で切る（行ごとに fflush して、止めたときに取りこぼさない）。grep -oE '^.{1,300}' は
	# macOS の BSD grep で「maximum repetition exceeds 255」になり、何も残らなかった（2026-12-04）
	docker logs -f "$web" 2>/dev/null | grep --line-buffered -E '^ELD|query is slow|: Updated|: Write skipped|: Failed to save' | awk '{ print substr($0, 1, 300); fflush() }' >> "$OUT/web-key.log"
) &
logs=$!

# 10分ごとのプロファイル。soak が終わったら止める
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
# 計測が途中で失敗して set -e で抜けた場合も、取得のループと取得中のプロセスを止める
stop_capture() {
	local status=$?
	kill "$capture" "$logs" 2>/dev/null || true
	pkill -f "prof-capture.mjs --seconds 600 --out $OUT" 2>/dev/null || true
	pkill -f "docker logs -f $web" 2>/dev/null || true
	wait "$capture" "$logs" 2>/dev/null || true
	return "$status"
}
trap stop_capture EXIT

scenarios=(emojis_anon meta_anon ltl_anon notes_show_anon users_show_anon htl_auth i_auth notifications_auth mix)
for c in $(seq 1 "$CYCLES"); do
	for s in "${scenarios[@]}"; do
		r=$RATE
		# i/notifications の利用者ごとの制限（small の50人なら 40rps まで）
		[ "$s" = notifications_auth ] && r=25
		printf '%s\t%s\tcycle %s\t%s\t%s\n' "$(date +%s)" "$(date +%H:%M:%S)" "$c" "$s" "$r" >> "$OUT/timeline.tsv"
		./run.sh measure "$s" "$r" "$DURATION" warm 2>&1 | tail -1 | tee -a "$OUT/runs.log"
	done
done

# 最後の区切りまで取り終えるのを待たず、取得中のプロファイルは捨てる（EXIT の trap で止める）
echo "soak done: $OUT" >&2
