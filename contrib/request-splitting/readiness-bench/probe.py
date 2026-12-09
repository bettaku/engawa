#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""readiness ゲートの切り戻し時間を集計する（orch c15）。標準ライブラリだけで動く。

analyze: k6-probe.js の記録（要求ごとの JSONL: kind・t0・t1・status・impl）と、run.sh が
         書いたイベント時刻（JSONL: {"t":..., "t_done":..., "name":..., "expect":...}）から、
         切り替わりまでの時間・失敗数・遅延を出す。
"""
import argparse
import json
import sys


def fmt(x):
	return None if x is None else round(x, 3)


def analyze(args):
	recs = [json.loads(l) for l in open(args.records)]
	events = [json.loads(l) for l in open(args.events)]
	pings = sorted((r for r in recs if r["kind"] == "ping"), key=lambda r: r["t0"])
	hz = sorted((r for r in recs if r["kind"] == "healthz"), key=lambda r: r["t0"])
	result = {"requests": len(pings)}
	for i, ev in enumerate(events):
		te = ev["t"]
		tn = events[i + 1]["t"] if i + 1 < len(events) else float("inf")
		win = [r for r in pings if te <= r["t0"] < tn]
		# 事象の直前に送られ、事象の後に返った要求も影響を受けうる
		inflight = [r for r in pings if r["t0"] < te <= r["t1"]]
		want = ev["expect"]  # この事象の後に応答してほしい実装（node | rust）
		ok_want = [r for r in win if r.get("status") == 200 and r.get("impl") == want]
		first_want = ok_want[0]["t0"] - te if ok_want else None
		# 切り替わり後も、もう一方の実装が応答した最後の要求
		other = [r for r in win if r.get("status") == 200 and r.get("impl") not in (want, None)]
		last_other = other[-1]["t0"] - te if other else None
		failed = [r for r in win + inflight if r.get("status") != 200]
		lat = sorted((r["t1"] - r["t0"]) * 1000 for r in win + inflight)
		hz_win = [r for r in hz if te <= r["t0"] < tn]
		if want == "node":
			hz_flip = next((r["t0"] - te for r in hz_win if r.get("status") != 200), None)
		else:
			hz_flip = next((r["t0"] - te for r in hz_win if r.get("status") == 200), None)
		result[ev["name"]] = {
			"expect": want,
			"cmd_s": fmt(ev.get("t_done", te) - te),
			"requests": len(win),
			"inflight_at_event": len(inflight),
			"healthz_flip_s": fmt(hz_flip),
			"first_expected_impl_s": fmt(first_want),
			# 直接の /healthz が変わってから、入口の振り分けが変わるまで（compose の時間を除いた遅れ）
			"switch_after_healthz_s": fmt(first_want - hz_flip) if first_want is not None and hz_flip is not None else None,
			"last_other_impl_s": fmt(last_other),
			"failed": len(failed),
			"failed_detail": sorted({f"{r.get('status')}:{r.get('error', r.get('impl'))}" for r in failed}),
			"latency_ms_p50": fmt(lat[len(lat) // 2]) if lat else None,
			"latency_ms_p99": fmt(lat[int(len(lat) * 0.99)]) if lat else None,
			"latency_ms_max": fmt(lat[-1]) if lat else None,
		}
	json.dump(result, sys.stdout, ensure_ascii=False)
	sys.stdout.write("\n")


def main():
	p = argparse.ArgumentParser()
	sub = p.add_subparsers(dest="cmd", required=True)
	b = sub.add_parser("analyze")
	b.add_argument("--records", required=True)
	b.add_argument("--events", required=True)
	args = p.parse_args()
	analyze(args)


if __name__ == "__main__":
	main()
