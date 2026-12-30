#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# RUST-02: sampler コンテナの中で動き、ホストの cgroup から各コンテナの CPU 時間・匿名メモリ・CPU の抑制を読む。
# 計測対象のコンテナに docker exec を繰り返すと、Docker Desktop の VM に負荷がかかって計測が乱れるため、
# 読み取りはこのコンテナの中だけで行う。時刻は VM の /proc/uptime（秒、10ms単位）と、壁時計の epoch 秒。
# epoch は event-loop-delay.mjs の t（epoch ms、同じ VM の時計）と突き合わせるために残す。
#
#   sampler.sh once LABEL OUT name=id...   1回記録する
#   sampler.sh loop INTERVAL OUT name=id...   止められるまで記録する（label は bg）
#
# 列: ts label container cpu_usec anon_bytes nr_throttled throttled_usec epoch（どれも累積値。anon と時刻を除く）
# id に / を渡すと VM 全体（cgroup の根）を読む。根には CPU の上限がないので、抑制の列は 0 になる

set -eu

row() {
	label=$1; out=$2; shift 2
	ts=$(cut -d' ' -f1 /proc/uptime)
	epoch=$(date +%s)
	for pair in "$@"; do
		name=${pair%%=*}; id=${pair#*=}
		if [ "$id" = / ]; then cg=/hostcg; else cg=/hostcg/docker/$id; fi
		awk -v ts="$ts" -v label="$label" -v name="$name" -v epoch="$epoch" '
			BEGIN { n = us = "0" }
			/^usage_usec /{cpu=$2} /^nr_throttled /{n=$2} /^throttled_usec /{us=$2} /^anon /{anon=$2}
			END { printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", ts, label, name, cpu, anon, n, us, epoch }
		' "$cg/cpu.stat" "$cg/memory.stat" >> "$out"
	done
}

mode=$1; shift
case "$mode" in
	once) label=$1; out=$2; shift 2; row "$label" "$out" "$@" ;;
	loop) interval=$1; out=$2; shift 2; while true; do row bg "$out" "$@"; sleep "$interval"; done ;;
esac
