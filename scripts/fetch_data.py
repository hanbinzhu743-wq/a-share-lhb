#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
A股龙虎榜游资博弈与短线涨停板块复盘 - 盘后数据抓取与规则分析管线 (纯标准库)
用法:
  python3 scripts/fetch_data.py --backfill 25
  python3 scripts/fetch_data.py --daily
"""

import argparse
import datetime
import json
import math
import os
import random
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DAILY_DIR = DATA_DIR / "daily"
PROFILES_PATH = DATA_DIR / "youzi_profiles.json"

SSL_CTX = ssl.create_default_context()
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

INVALID_SEAT_EXACT = {
    "中小投资者",
    "自然人",
    "其他自然人",
    "机构投资者",
    "深股通投资者",
    "沪股通投资者",
    "其他机构",
    "境外机构",
    "一般法人",
}

WEEKDAY_CN = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]


def http_get_json(url: str, retries: int = 3, timeout: int = 12, sleep_base: float = 0.25):
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": UA,
                    "Accept": "application/json, text/plain, */*",
                    "Referer": "https://data.eastmoney.com/",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
                raw = resp.read().decode("utf-8", "ignore")
            data = json.loads(raw)
            return data
        except Exception as exc:
            last_err = exc
            wait = sleep_base * (2 ** attempt) + random.uniform(0.05, 0.25)
            time.sleep(wait)
    raise RuntimeError(f"GET failed after {retries} attempts: {url} -> {last_err}")


def safe_float(val, default=0.0):
    if val is None or val == "" or val == "-":
        return default
    try:
        x = float(val)
        return x if math.isfinite(x) else default
    except (ValueError, TypeError):
        return default


def safe_int(val, default=0):
    try:
        return int(round(safe_float(val, default)))
    except Exception:
        return default


def fmt_time_hhmm(val):
    if val is None or val == "" or val == 0:
        return ""
    s = str(int(val)).zfill(6)
    return f"{s[:2]}:{s[2:4]}"


def round2(x):
    return round(safe_float(x, 0.0), 2)


def round4(x):
    return round(safe_float(x, 0.0), 4)


def market_prefix(code: str) -> str:
    c = str(code).strip()
    if c.startswith(("6", "9")):
        return "sh"
    if c.startswith(("8", "4")) or c.startswith("920"):
        return "bj"
    return "sz"


def is_bj(code: str) -> bool:
    c = str(code).strip()
    return c.startswith(("8", "4")) or c.startswith("920")


def is_20pct(code: str) -> bool:
    c = str(code).strip()
    return c.startswith(("30", "68"))


def zt_limit_pct(code: str, name: str) -> float:
    if "ST" in (name or "").upper():
        return 5.0
    if is_bj(code):
        return 30.0
    if is_20pct(code):
        return 20.0
    return 10.0


def load_profiles():
    with open(PROFILES_PATH, "r", encoding="utf-8") as f:
        profiles = json.load(f)
    compiled = []
    for t in profiles.get("traders", []):
        regs = [re.compile(p) for p in t.get("patterns", [])]
        compiled.append((t, regs))
    return profiles, compiled


def match_seat(seat_name: str, compiled_profiles):
    name = (seat_name or "").strip()
    for trader, regs in compiled_profiles:
        for reg in regs:
            if reg.search(name):
                return {
                    "trader_id": trader["id"],
                    "trader_name": trader["name"],
                    "category": trader["category"],
                    "style_tags": trader.get("style_tags", [])[:3],
                    "overnight_bias": trader.get("overnight_bias", 0),
                }
    return {
        "trader_id": "normal",
        "trader_name": "",
        "category": "normal",
        "style_tags": [],
        "overnight_bias": 0,
    }


def short_branch_name(full_name: str) -> str:
    s = (full_name or "").strip()
    if s in ("机构专用", "沪股通专用", "深股通专用"):
        return s
    s = re.sub(r"(股份)?有限公司|有限责任公司", "", s)
    s = s.replace("证券营业部", "").replace("证券", "")
    return s


# ------------------------- 1. 腾讯指数与两市成交额 -------------------------
def fetch_index_series(count: int = 80):
    symbols = ["sh000001", "sz399001", "bj899050"]
    series = {}
    for sym in symbols:
        url = f"https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param={sym},day,,,{count},qfq"
        try:
            data = http_get_json(url, retries=3, timeout=12)
            node = (data.get("data") or {}).get(sym) or {}
            rows = node.get("day") or node.get("qfqday") or []
            parsed = {}
            for row in rows:
                if len(row) < 6:
                    continue
                dt = row[0]
                op = safe_float(row[1])
                cl = safe_float(row[2])
                hi = safe_float(row[3])
                lo = safe_float(row[4])
                vol = safe_float(row[5])
                amt_wan = safe_float(row[8]) if len(row) > 8 else 0.0
                parsed[dt] = {
                    "date": dt,
                    "open": round2(op),
                    "close": round2(cl),
                    "high": round2(hi),
                    "low": round2(lo),
                    "vol": round2(vol),
                    "amt_yi": round2(amt_wan / 10000.0),
                }
            series[sym] = parsed
            time.sleep(0.15)
        except Exception as exc:
            print(f"[WARN] index {sym} failed: {exc}", file=sys.stderr)
            series[sym] = {}

    dates = sorted(set(series.get("sh000001", {}).keys()) & set(series.get("sz399001", {}).keys()))
    # Build pct_change and delta_amt_yi
    market_by_date = {}
    prev_sh = prev_sz = prev_bj = prev_amt2 = None
    for dt in dates:
        sh = series["sh000001"][dt]
        sz = series["sz399001"][dt]
        bj = series.get("bj899050", {}).get(dt)
        amt2 = round2(sh["amt_yi"] + sz["amt_yi"])
        bj_amt = round2(bj["amt_yi"]) if bj else 0.0
        amt3 = round2(amt2 + bj_amt)
        sh_pct = round2((sh["close"] / prev_sh - 1.0) * 100.0) if prev_sh else 0.0
        sz_pct = round2((sz["close"] / prev_sz - 1.0) * 100.0) if prev_sz else 0.0
        bj_pct = round2((bj["close"] / prev_bj - 1.0) * 100.0) if (bj and prev_bj) else 0.0
        delta_amt = round2(amt2 - prev_amt2) if prev_amt2 is not None else 0.0
        delta_pct = round2(delta_amt / prev_amt2 * 100.0) if prev_amt2 else 0.0

        market_by_date[dt] = {
            "date": dt,
            "sh_close": sh["close"],
            "sh_pct": sh_pct,
            "sh_amt": sh["amt_yi"],
            "sz_close": sz["close"],
            "sz_pct": sz_pct,
            "sz_amt": sz["amt_yi"],
            "bj_close": bj["close"] if bj else 0.0,
            "bj_pct": bj_pct,
            "bj_amt": bj_amt,
            "total_amt": amt2,  # 沪深两市总成交额（亿元）
            "total_3mkt_amt": amt3,  # 沪深北三市总成交额（亿元）
            "delta_amt": delta_amt,
            "delta_pct": delta_pct,
        }
        prev_sh = sh["close"]
        prev_sz = sz["close"]
        if bj and bj["close"] > 0:
            prev_bj = bj["close"]
        prev_amt2 = amt2

    return dates, market_by_date


def fetch_stock_kline(code: str, cache: dict, count: int = 50):
    if code in cache:
        return cache[code]
    prefix = market_prefix(code)
    sym = f"{prefix}{code}"
    # Use fqkline fallback to newfqkline
    url = f"https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param={sym},day,,,{count},qfq"
    rows_out = []
    try:
        data = http_get_json(url, retries=2, timeout=10, sleep_base=0.15)
        node = (data.get("data") or {}).get(sym) or {}
        raw_rows = node.get("qfqday") or node.get("day") or []
        for r in raw_rows:
            if len(r) < 6:
                continue
            rows_out.append(
                {
                    "d": r[0],
                    "o": round2(r[1]),
                    "c": round2(r[2]),
                    "h": round2(r[3]),
                    "l": round2(r[4]),
                    "v": round2(r[5]),
                    "a": round2(safe_float(r[8]) / 10000.0) if len(r) > 8 else 0.0,  # 亿元
                }
            )
    except Exception:
        rows_out = []
    cache[code] = rows_out
    return rows_out


def prefetch_klines(codes: list, cache: dict, count: int = 55, workers: int = 8):
    todo = [c for c in set(codes) if c and c not in cache]
    if not todo:
        return

    def _job(code):
        tmp = {}
        return code, fetch_stock_kline(code, tmp, count=count)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_job, c) for c in todo]
        for fut in as_completed(futs):
            try:
                c, bars = fut.result()
                cache[c] = bars
            except Exception:
                pass


# ------------------------- 2. 涨停 / 炸板 / 跌停池 -------------------------
def fetch_pools(date_str: str):
    """Returns (has_pools, zt_list, zb_list, dt_list)."""
    d8 = date_str.replace("-", "")
    ut = "7eea3edcaed734bea9cbfc24409ed989"

    def _get_pool(ep: str, sort: str, fallback_sorts=("amount:desc", "fund:desc", "lbc:desc")):
        merged = {}
        tc_max = 0
        for s_opt in (sort,) + tuple(fallback_sorts):
            url = (
                f"https://push2ex.eastmoney.com/{ep}"
                f"?ut={ut}&dpt=wz.ztzt&Pageindex=0&pagesize=300&sort={s_opt}&date={d8}"
            )
            try:
                res = http_get_json(url, retries=2, timeout=10, sleep_base=0.2)
                node = res.get("data") or {}
                rows = node.get("pool") or []
                tc = safe_int(node.get("tc"), 0)
                tc_max = max(tc_max, tc)
                for row in rows:
                    code = row.get("c")
                    if code and code not in merged:
                        merged[code] = row
                if tc_max == 0 or len(merged) >= tc_max:
                    break
                time.sleep(0.15)
            except Exception as exc:
                print(f"[WARN] pool {ep} ({s_opt}) {date_str}: {exc}", file=sys.stderr)
                if s_opt == sort and not merged:
                    continue
        return list(merged.values()), tc_max

    zt_raw, zt_tc = _get_pool("getTopicZTPool", "fbt:asc")
    time.sleep(0.15)
    zb_raw, _ = _get_pool("getTopicZBPool", "fbt:asc", ("amount:desc",))
    time.sleep(0.15)
    # 关键避坑：跌停池必须用 sort=fund:asc
    dt_raw, _ = _get_pool("getTopicDTPool", "fund:asc", ("amount:desc",))
    time.sleep(0.15)

    has_pools = len(zt_raw) > 0 or zt_tc > 0
    if not has_pools:
        return False, [], [], []

    zt_list = []
    for item in zt_raw:
        zttj = item.get("zttj") or {}
        fbt = fmt_time_hhmm(item.get("fbt"))
        lbt = fmt_time_hhmm(item.get("lbt"))
        zbc = safe_int(item.get("zbc"), 0)
        lbc = safe_int(item.get("lbc"), 1)
        is_yizi = (fbt == "09:25" and zbc == 0)
        zt_list.append(
            {
                "code": item.get("c", ""),
                "name": item.get("n", ""),
                "price": round2(safe_float(item.get("p")) / 1000.0),
                "pct": round2(item.get("zdp")),
                "amount_yi": round2(safe_float(item.get("amount")) / 1e8),
                "float_mv_yi": round2(safe_float(item.get("ltsz")) / 1e8),
                "turnover": round2(item.get("hs")),
                "lbc": lbc,
                "fbt": fbt,
                "lbt": lbt,
                "seal_amt_yi": round2(safe_float(item.get("fund")) / 1e8),
                "zbc": zbc,
                "is_yizi": is_yizi,
                "industry": (item.get("hybk") or "其他").strip(),
                "days": safe_int(zttj.get("days"), lbc),
                "ct": safe_int(zttj.get("ct"), lbc),
            }
        )

    zb_list = []
    for item in zb_raw:
        zttj = item.get("zttj") or {}
        zb_list.append(
            {
                "code": item.get("c", ""),
                "name": item.get("n", ""),
                "price": round2(safe_float(item.get("p")) / 1000.0),
                "pct": round2(item.get("zdp")),
                "amount_yi": round2(safe_float(item.get("amount")) / 1e8),
                "float_mv_yi": round2(safe_float(item.get("ltsz")) / 1e8),
                "turnover": round2(item.get("hs")),
                "fbt": fmt_time_hhmm(item.get("fbt")),
                "zbc": safe_int(item.get("zbc"), 1),
                "amplitude": round2(item.get("zf")),
                "industry": (item.get("hybk") or "其他").strip(),
                "days": safe_int(zttj.get("days"), 1),
                "ct": safe_int(zttj.get("ct"), 0),
            }
        )

    dt_list = []
    for item in dt_raw:
        dt_list.append(
            {
                "code": item.get("c", ""),
                "name": item.get("n", ""),
                "price": round2(safe_float(item.get("p")) / 1000.0),
                "pct": round2(item.get("zdp")),
                "amount_yi": round2(safe_float(item.get("amount")) / 1e8),
                "float_mv_yi": round2(safe_float(item.get("ltsz")) / 1e8),
                "turnover": round2(item.get("hs")),
                "lbt": fmt_time_hhmm(item.get("lbt")),
                "seal_amt_yi": round2(safe_float(item.get("fund")) / 1e8),
                "days": safe_int(item.get("days"), 1),
                "open_cnt": safe_int(item.get("oc"), 0),
                "industry": (item.get("hybk") or "其他").strip(),
            }
        )

    def _dedup_by_code(items):
        seen = {}
        for x in items:
            c = x.get("code")
            if not c:
                continue
            if c not in seen:
                seen[c] = x
        return list(seen.values())

    return True, _dedup_by_code(zt_list), _dedup_by_code(zb_list), _dedup_by_code(dt_list)


# ------------------------- 3. 东财龙虎榜批量抓取 -------------------------
def fetch_dc_all_pages(report_name: str, trade_date: str, page_size: int = 500):
    base = "https://datacenter-web.eastmoney.com/api/data/v1/get"
    all_rows = []
    page = 1
    while page <= 12:
        params = {
            "reportName": report_name,
            "columns": "ALL",
            "filter": f"(TRADE_DATE='{trade_date}')",
            "pageNumber": page,
            "pageSize": page_size,
            "source": "WEB",
            "client": "WEB",
        }
        url = f"{base}?{urllib.parse.urlencode(params)}"
        data = http_get_json(url, retries=3, timeout=15, sleep_base=0.3)
        res = data.get("result") or {}
        rows = res.get("data") or []
        all_rows.extend(rows)
        pages = safe_int(res.get("pages"), 1)
        if page >= pages or not rows:
            break
        page += 1
        time.sleep(0.25)
    return all_rows


def is_valid_seat_row(row: dict) -> bool:
    name = (row.get("OPERATEDEPT_NAME") or "").strip()
    if not name:
        return False
    if name in INVALID_SEAT_EXACT:
        return False
    if name.endswith("投资者"):
        return False
    return True


def parse_lhb_day(trade_date: str, compiled_profiles):
    summary_rows = fetch_dc_all_pages("RPT_DAILYBILLBOARD_DETAILSNEW", trade_date)
    if not summary_rows:
        return []
    time.sleep(0.25)
    buy_rows = fetch_dc_all_pages("RPT_BILLBOARD_DAILYDETAILSBUY", trade_date)
    time.sleep(0.25)
    sell_rows = fetch_dc_all_pages("RPT_BILLBOARD_DAILYDETAILSSELL", trade_date)

    # Group seats by (code, list_type) and dedup by OPERATEDEPT_NAME keeping larger total deal
    def _group_seats(raw_rows):
        grouped = defaultdict(dict)
        for r in raw_rows:
            if not is_valid_seat_row(r):
                continue
            code = str(r.get("SECURITY_CODE") or "").strip()
            if not code:
                continue
            exp = str(r.get("EXPLANATION") or "")
            ltype = "3d" if ("连续三个交易日" in exp or "3个交易日" in exp) else "1d"
            seat_name = str(r.get("OPERATEDEPT_NAME") or "").strip()
            buy_amt = safe_float(r.get("BUY"))
            sell_amt = safe_float(r.get("SELL"))
            net_amt = safe_float(r.get("NET"), buy_amt - sell_amt)
            total_deal = buy_amt + sell_amt
            key = (code, ltype)
            prev = grouped[key].get(seat_name)
            if prev is None or total_deal > (prev["_deal"]):
                match = match_seat(seat_name, compiled_profiles)
                grouped[key][seat_name] = {
                    "name": seat_name,
                    "short_name": short_branch_name(seat_name),
                    "buy": round2(buy_amt / 1e4),  # 万元
                    "sell": round2(sell_amt / 1e4),  # 万元
                    "net": round2(net_amt / 1e4),  # 万元
                    "buy_ratio": round2(safe_float(r.get("TOTAL_BUYRIO")) * 100.0),
                    "sell_ratio": round2(safe_float(r.get("TOTAL_SELLRIO")) * 100.0),
                    "trader_id": match["trader_id"],
                    "trader_name": match["trader_name"],
                    "category": match["category"],
                    "style_tags": match["style_tags"],
                    "overnight_bias": match["overnight_bias"],
                    "prev_tag": "",
                    "_deal": total_deal,
                }
        return grouped

    buy_map = _group_seats(buy_rows)
    sell_map = _group_seats(sell_rows)

    # Deduplicate summary rows per code, separating 1d and 3d
    stocks_by_code = {}
    for r in summary_rows:
        code = str(r.get("SECURITY_CODE") or "").strip()
        if not code:
            continue
        name = str(r.get("SECURITY_NAME_ABBR") or "").strip()
        exp = str(r.get("EXPLANATION") or "")
        is_3d = "连续三个交易日" in exp or "3个交易日" in exp
        ltype = "3d" if is_3d else "1d"

        if code not in stocks_by_code:
            stocks_by_code[code] = {
                "code": code,
                "name": name,
                "close": round2(r.get("CLOSE_PRICE")),
                "pct": round2(r.get("CHANGE_RATE")),
                "turnover": round2(r.get("TURNOVERRATE")),
                "float_mv_yi": round2(safe_float(r.get("FREE_MARKET_CAP")) / 1e8),
                "amount_yi": round2(safe_float(r.get("ACCUM_AMOUNT")) / 1e8),
                "is_st": "ST" in name.upper(),
                "lists": {},
            }

        cur = stocks_by_code[code]
        deal_amt = safe_float(r.get("BILLBOARD_DEAL_AMT"))
        prev_list = cur["lists"].get(ltype)
        if prev_list and deal_amt <= prev_list["_deal_raw"]:
            if exp and exp not in prev_list["reasons"]:
                prev_list["reasons"].append(exp)
            continue

        buys = sorted(
            buy_map.get((code, ltype), {}).values(),
            key=lambda x: x["buy"],
            reverse=True,
        )[:5]
        sells = sorted(
            sell_map.get((code, ltype), {}).values(),
            key=lambda x: x["sell"],
            reverse=True,
        )[:5]
        for b in buys:
            b.pop("_deal", None)
        for s in sells:
            s.pop("_deal", None)

        reasons = prev_list["reasons"] if prev_list else []
        if exp and exp not in reasons:
            reasons.append(exp)

        cur["lists"][ltype] = {
            "type": ltype,
            "reasons": reasons,
            "buy_amt_wan": round2(safe_float(r.get("BILLBOARD_BUY_AMT")) / 1e4),
            "sell_amt_wan": round2(safe_float(r.get("BILLBOARD_SELL_AMT")) / 1e4),
            "net_amt_wan": round2(safe_float(r.get("BILLBOARD_NET_AMT")) / 1e4),
            "deal_amt_wan": round2(deal_amt / 1e4),
            "deal_ratio": round2(r.get("DEAL_AMOUNT_RATIO")),
            "net_ratio": round2(r.get("DEAL_NET_RATIO")),
            "buys": buys,
            "sells": sells,
            "_deal_raw": deal_amt,
        }

    out = []
    for code, item in stocks_by_code.items():
        if not item["lists"]:
            continue
        for lst in item["lists"].values():
            lst.pop("_deal_raw", None)
        primary = "1d" if "1d" in item["lists"] else "3d"
        item["primary_list"] = primary
        item["has_3d"] = "3d" in item["lists"]
        item["has_1d"] = "1d" in item["lists"]
        p_obj = item["lists"][primary]
        item["net_amt_wan"] = p_obj["net_amt_wan"]
        item["deal_ratio"] = p_obj["deal_ratio"]
        item["net_ratio"] = p_obj["net_ratio"]
        out.append(item)

    out.sort(key=lambda x: x["net_amt_wan"], reverse=True)
    return out


# ------------------------- 4. 规则量化引擎 -------------------------
def attach_prev_day_continuity(lhb_items: list, prev_lhb_items: list):
    prev_map = {it["code"]: it for it in (prev_lhb_items or [])}
    rank_cn = ["一", "二", "三", "四", "五"]

    for item in lhb_items:
        p = prev_map.get(item["code"])
        item["prev_lhb_summary"] = None
        if not p:
            continue
        pl = p["lists"].get(p["primary_list"]) or {}
        p_buys = pl.get("buys") or []
        p_sells = pl.get("sells") or []
        prev_buy_rank = {s["name"]: f"昨买{rank_cn[i]}" for i, s in enumerate(p_buys) if i < 5}
        prev_sell_rank = {s["name"]: f"昨卖{rank_cn[i]}" for i, s in enumerate(p_sells) if i < 5}

        active_list = item["lists"].get(item["primary_list"]) or {}
        cur_sell_names = {s["name"] for s in active_list.get("sells", [])}
        cur_buy_names = {s["name"] for s in active_list.get("buys", [])}

        for lobj in item["lists"].values():
            for s in lobj.get("buys", []):
                s["prev_tag"] = prev_buy_rank.get(s["name"]) or prev_sell_rank.get(s["name"]) or ""
            for s in lobj.get("sells", []):
                s["prev_tag"] = prev_buy_rank.get(s["name"]) or prev_sell_rank.get(s["name"]) or ""

        # Count how many of yesterday's top 5 buyers showed up on sell side vs still locked/added
        exited = []
        added = []
        locked = []
        for s in p_buys:
            if s["name"] == "机构专用":
                continue
            label = s["trader_name"] or s["short_name"]
            if s["name"] in cur_sell_names:
                exited.append(label)
            elif s["name"] in cur_buy_names:
                added.append(label)
            else:
                locked.append(label)

        item["prev_lhb_summary"] = {
            "had_prev_lhb": True,
            "exited": exited[:3],
            "added": added[:3],
            "locked": locked[:3],
        }


def analyze_lhb_item(item: dict, market_info: dict, sector_map: dict):
    lobj = item["lists"].get(item["primary_list"]) or {}
    buys = lobj.get("buys") or []
    sells = lobj.get("sells") or []

    sum_buy = sum(max(0.0, s["buy"]) for s in buys)
    sum_sell = sum(max(0.0, s["sell"]) for s in sells)
    total_seat_deal = sum(s["buy"] + s["sell"] for s in buys + sells)

    buy1_ratio = round2((buys[0]["buy"] / sum_buy * 100.0)) if (buys and sum_buy > 0) else 0.0
    net_amt = lobj.get("net_amt_wan", 0.0)
    amount_wan = item.get("amount_yi", 0.0) * 10000.0
    net_to_turnover = round2(net_amt / amount_wan * 100.0) if amount_wan > 0 else safe_float(lobj.get("net_ratio"))

    cat_net = defaultdict(float)
    quant_deal = 0.0
    lasa_buy_cnt = 0
    inst_buy_cnt = 0
    inst_sell_cnt = 0
    top_youzi_buyers = []
    active_youzi_buyers = []
    oneday_buyers = []
    quant_buyers = []

    for s in buys:
        cat = s["category"]
        cat_net[cat] += s["net"]
        if cat == "quant":
            quant_deal += s["buy"] + s["sell"]
            quant_buyers.append(s["trader_name"] or s["short_name"])
        elif cat == "retail_lasa":
            lasa_buy_cnt += 1
        elif cat == "institution":
            inst_buy_cnt += 1
        elif cat == "top_youzi":
            top_youzi_buyers.append(s["trader_name"] or s["short_name"])
        elif cat == "active_youzi":
            active_youzi_buyers.append(s["trader_name"] or s["short_name"])
        elif cat == "oneday_youzi":
            oneday_buyers.append(s["trader_name"] or s["short_name"])

    for s in sells:
        cat = s["category"]
        cat_net[cat] += s["net"]
        if cat == "quant":
            quant_deal += s["buy"] + s["sell"]
        elif cat == "institution":
            inst_sell_cnt += 1

    quant_share = round2(quant_deal / total_seat_deal * 100.0) if total_seat_deal > 0 else 0.0
    youzi_net = round2(cat_net["top_youzi"] + cat_net["active_youzi"] + cat_net["oneday_youzi"])
    inst_net = round2(cat_net["institution"])
    north_net = round2(cat_net["northbound"])
    quant_net = round2(cat_net["quant"])
    lasa_net = round2(cat_net["retail_lasa"])

    # Pattern tags
    tags = []
    unique_top = list(dict.fromkeys(top_youzi_buyers))
    unique_active = list(dict.fromkeys(active_youzi_buyers))
    unique_all_yz = list(dict.fromkeys(top_youzi_buyers + active_youzi_buyers))

    if len(unique_top) >= 2 and buy1_ratio < 52:
        tags.append("游资合力")
    elif len(unique_all_yz) >= 2 and buy1_ratio < 46 and net_amt > 1500:
        tags.append("游资合力")
    if inst_buy_cnt >= 1 and inst_net > 800 and (unique_all_yz or item.get("is_zt")):
        tags.append("机构共振")
    elif inst_buy_cnt >= 2 and inst_net > 1500:
        tags.append("机构主买")
    if buy1_ratio >= 48 and buys and buys[0]["buy"] >= 2500:
        tags.append("买一独大")
    if quant_share >= 28 or len(quant_buyers) >= 2:
        tags.append("量化主导")
    if lasa_buy_cnt >= 2:
        tags.append("拉萨预警")
    if oneday_buyers:
        tags.append("一日游介入")

    prev_sum = item.get("prev_lhb_summary")
    if prev_sum:
        if prev_sum.get("added") or (len(prev_sum.get("locked", [])) >= 2 and not prev_sum.get("exited")):
            tags.append("先手锁仓")
        if len(prev_sum.get("exited", [])) >= 2:
            tags.append("先手兑现")

    if net_amt < -3000 and item.get("pct", 0) >= 0:
        tags.append("高位派发")
    if not tags:
        tags.append("常规博弈")

    # Scoring (0-100)
    score = 50.0
    # Net buy strength relative to turnover
    if net_to_turnover >= 8:
        score += 10
    elif net_to_turnover >= 3:
        score += 6
    elif net_to_turnover <= -6:
        score -= 12
    elif net_to_turnover <= -2:
        score -= 6

    # Weighted trader bias from buyers (buy-weighted)
    if sum_buy > 0:
        bias_sum = sum(s["overnight_bias"] * (s["buy"] / sum_buy) for s in buys)
        score += bias_sum * 1.4

    # Structural bonuses/penalties
    if "游资合力" in tags:
        score += 8
    if "机构共振" in tags:
        score += 9
    elif "机构主买" in tags:
        score += 6
    if "先手锁仓" in tags:
        score += 6
    if "买一独大" in tags:
        score -= 4
    if "量化主导" in tags:
        score -= 7
    if "拉萨预警" in tags:
        score -= 9
    if "一日游介入" in tags:
        score -= 8
    if "先手兑现" in tags:
        score -= 6
    if "高位派发" in tags:
        score -= 10

    # Seal status & board height
    if item.get("is_zt"):
        score += 6
        if item.get("is_yizi"):
            score += 4
        elif item.get("zbc", 0) >= 3:
            score -= 4
    elif item.get("pct", 0) < -5:
        score -= 8

    # Sector resonance
    sec = sector_map.get(item.get("industry", ""))
    if sec:
        if sec.get("tier") == "主线强化":
            score += 6
        elif sec.get("tier") == "一日游脉冲":
            score -= 4

    # Market volume delta
    if market_info.get("delta_pct", 0) >= 8:
        score += 4
    elif market_info.get("delta_pct", 0) <= -10:
        score -= 5

    score = max(5, min(95, round(score)))

    if score >= 68:
        bias_label = "偏多看溢价"
        open_range = "+2% ~ +6%" if item.get("is_zt") else "+1% ~ +4%"
    elif score >= 52:
        bias_label = "分歧博弈"
        open_range = "-1% ~ +3%"
    elif score >= 38:
        bias_label = "谨慎防兑现"
        open_range = "-3% ~ +1%"
    else:
        bias_label = "高危防核"
        open_range = "-6% ~ -1%"

    # Build 3 conditional next-day scripts
    lead_buyer = (buys[0]["trader_name"] or buys[0]["short_name"]) if buys else "买方主力"
    lead_tag = " / ".join(tags[:2])
    if score >= 65:
        super_txt = f"竞价高开超预期（> +4%且量比放大），{lead_tag}共识强化，板块前排同步高开，观察弱转强秒板或换手承接。"
        inline_txt = f"高开 +1%~+4% 后分歧换手，留意 {lead_buyer} 是否锁仓及分时均线承接；回踩不破均线再评估低吸。"
        below_txt = f"若平开或低开且板块后排掉队，警惕{('量化/一日游' if ('量化主导' in tags or '一日游介入' in tags) else '先手资金')}抢跑兑现，放弃追高等待止跌。"
    elif score >= 45:
        super_txt = f"竞价主动高开 > +2.5% 且封单/买盘持续增强，化解筹码分歧（{lead_tag}），才具备弱转强跟随价值。"
        inline_txt = f"震荡开盘（-1%~+3%），预计日内分歧加大，多看少动，重点观察早盘 30 分钟换手后的方向选择。"
        below_txt = f"低开低于 -2% 且反弹无力，说明买榜资金缺乏格局（{lead_tag}），严格规避接飞刀。"
    else:
        super_txt = f"需板块出现强力反包催化且竞价高开翻红、放量消化抛压，否则不轻易推翻弱势预期。"
        inline_txt = f"低开冲高回落概率较高，{lead_tag}结构下先手资金兑现意愿强，有仓位宜逢高减仓。"
        below_txt = f"竞价大幅低开（< -4%）核按钮，防连锁负反馈补跌，严禁盲目抄底。"

    return {
        "score": score,
        "bias_label": bias_label,
        "open_range": open_range,
        "tags": tags,
        "buy1_ratio": buy1_ratio,
        "net_to_turnover": net_to_turnover,
        "quant_share": quant_share,
        "lasa_buy_cnt": lasa_buy_cnt,
        "inst_buy_cnt": inst_buy_cnt,
        "inst_sell_cnt": inst_sell_cnt,
        "youzi_net": youzi_net,
        "inst_net": inst_net,
        "north_net": north_net,
        "quant_net": quant_net,
        "lasa_net": lasa_net,
        "scripts": {
            "super": super_txt,
            "inline": inline_txt,
            "below": below_txt,
        },
    }


def build_sectors(zt_list: list, zb_list: list, dt_list: list, lhb_by_code: dict):
    buckets = defaultdict(lambda: {"zt": [], "zb": [], "dt": []})
    for s in zt_list:
        ind = s.get("industry") or "其他"
        buckets[ind]["zt"].append(s)
    for s in zb_list:
        ind = s.get("industry") or "其他"
        buckets[ind]["zb"].append(s)
    for s in dt_list:
        ind = s.get("industry") or "其他"
        buckets[ind]["dt"].append(s)

    sectors = []
    for ind, grp in buckets.items():
        zts = sorted(grp["zt"], key=lambda x: (x["lbc"], -x.get("zbc", 0), x["fbt"]), reverse=True)
        zbs = grp["zb"]
        dts = grp["dt"]
        zt_cnt = len(zts)
        zb_cnt = len(zbs)
        dt_cnt = len(dts)
        if zt_cnt == 0 and zb_cnt < 2:
            continue
        seal_rate = round2(zt_cnt / (zt_cnt + zb_cnt) * 100.0) if (zt_cnt + zb_cnt) > 0 else 0.0
        max_board = max((x["lbc"] for x in zts), default=0)
        yizi_cnt = sum(1 for x in zts if x.get("is_yizi"))
        yizi_ratio = round2(yizi_cnt / zt_cnt * 100.0) if zt_cnt > 0 else 0.0
        total_amt_yi = round2(sum(x["amount_yi"] for x in zts))

        ladder = defaultdict(int)
        for x in zts:
            ladder[str(x["lbc"])] += 1
        ladder_dict = {k: ladder[k] for k in sorted(ladder.keys(), key=lambda z: int(z), reverse=True)}

        # Check ladder gaps between 1 and max_board
        gap_levels = [lvl for lvl in range(1, max_board) if ladder.get(str(lvl), 0) == 0]

        has_big_core = any((x["amount_yi"] >= 15.0 or x["float_mv_yi"] >= 150.0) for x in zts)
        big_core_name = next(
            (x["name"] for x in sorted(zts, key=lambda r: r["amount_yi"], reverse=True)
             if (x["amount_yi"] >= 15.0 or x["float_mv_yi"] >= 150.0)),
            "",
        )

        # Integrity score (0-100)
        integrity = 20.0
        integrity += min(30.0, max_board * 8.0)
        if max_board >= 2 and not gap_levels:
            integrity += 22.0
        else:
            integrity -= min(18.0, len(gap_levels) * 9.0)
        if ladder.get("1", 0) >= 3:
            integrity += 14.0
        elif ladder.get("1", 0) >= 1:
            integrity += 6.0
        if has_big_core:
            integrity += 12.0
        if yizi_ratio > 50 and zt_cnt >= 2:
            integrity -= 10.0  # 一字过多易断层
        integrity = max(5, min(100, round(integrity)))

        # Strength score (0-100)
        strength = 12.0
        strength += min(38.0, zt_cnt * 5.2)
        strength += seal_rate * 0.28
        strength += min(16.0, max_board * 4.0)
        if has_big_core:
            strength += 8.0
        strength -= min(20.0, dt_cnt * 6.0)
        strength -= min(10.0, zb_cnt * 1.5)
        strength = max(5, min(100, round(strength)))

        if zt_cnt >= 4 and strength >= 66 and integrity >= 58:
            tier = "主线强化"
        elif zt_cnt >= 3 and (strength >= 52 or max_board >= 2):
            tier = "主线分歧"
        elif zt_cnt >= 2:
            tier = "支线轮动"
        else:
            tier = "一日游脉冲"

        if not zts:
            summary = f"炸板 {zb_cnt} 家未封住，承接偏弱"
        elif gap_levels:
            gap_str = "、".join(f"{g}板" for g in gap_levels)
            summary = f"最高 {max_board} 板但缺少 {gap_str} 断层，封板率 {int(seal_rate)}%"
        elif max_board >= 3 and not gap_levels:
            summary = f"梯队完整({max_board}→1板无断层)，{'含中军'+big_core_name if big_core_name else '纯情绪接力'}"
        else:
            summary = f"涨停 {zt_cnt} 家，封板率 {int(seal_rate)}%，{'有容量中军共振' if has_big_core else '关注明日1进2晋级'}"

        sectors.append(
            {
                "name": ind,
                "zt_count": zt_cnt,
                "zb_count": zb_cnt,
                "dt_count": dt_cnt,
                "seal_rate": seal_rate,
                "max_board": max_board,
                "yizi_count": yizi_cnt,
                "yizi_ratio": yizi_ratio,
                "total_amt_yi": total_amt_yi,
                "ladder": ladder_dict,
                "gap_levels": gap_levels,
                "has_big_core": has_big_core,
                "big_core_name": big_core_name,
                "integrity_score": integrity,
                "strength_score": strength,
                "tier": tier,
                "summary": summary,
                "stocks": [
                    {
                        "code": x["code"],
                        "name": x["name"],
                        "lbc": x["lbc"],
                        "fbt": x["fbt"],
                        "is_yizi": x["is_yizi"],
                        "zbc": x["zbc"],
                        "amount_yi": x["amount_yi"],
                        "turnover": x["turnover"],
                        "seal_amt_yi": x["seal_amt_yi"],
                        "days": x["days"],
                        "ct": x["ct"],
                        "has_lhb": x["code"] in lhb_by_code,
                    }
                    for x in zts
                ],
                "zb_stocks": [
                    {
                        "code": x["code"],
                        "name": x["name"],
                        "pct": x["pct"],
                        "fbt": x["fbt"],
                        "zbc": x["zbc"],
                        "has_lhb": x["code"] in lhb_by_code,
                    }
                    for x in zbs
                ],
            }
        )

    sectors.sort(key=lambda x: (x["strength_score"], x["zt_count"], x["integrity_score"]), reverse=True)
    return sectors


def evaluate_sentiment(market: dict, has_pools: bool, zt_list: list, zb_list: list, dt_list: list, prev_zt_stats: dict, sectors: list):
    zt_cnt = len(zt_list)
    zb_cnt = len(zb_list)
    dt_cnt = len(dt_list)
    seal_rate = round2(zt_cnt / (zt_cnt + zb_cnt) * 100.0) if (zt_cnt + zb_cnt) > 0 else 0.0
    max_board = max((x["lbc"] for x in zt_list), default=0)
    streak_cnt = sum(1 for x in zt_list if x["lbc"] >= 2)
    yizi_cnt = sum(1 for x in zt_list if x.get("is_yizi"))
    amt = market.get("total_amt", 0.0)
    dpct = market.get("delta_pct", 0.0)

    if amt >= 18000:
        vol_regime = "充沛放量" if dpct >= 5 else "高位充沛"
    elif amt >= 13000:
        vol_regime = "温和放量" if dpct >= 6 else ("缩量整理" if dpct <= -6 else "中等活跃")
    elif amt >= 9500:
        vol_regime = "存量博弈"
    else:
        vol_regime = "地量冰点"

    if not has_pools:
        return {
            "cycle": "历史归档",
            "score": 50,
            "vol_regime": vol_regime,
            "zt_count": 0,
            "zb_count": 0,
            "dt_count": 0,
            "seal_rate": 0,
            "max_board": 0,
            "streak_count": 0,
            "yizi_count": 0,
            "position_hint": "仅量能与龙虎榜历史记录",
            "advice": f"该日超出东财涨停池回溯窗口，保留两市成交额（{amt:.0f}亿）与完整龙虎榜数据供游资胜率回测与盲测训练。",
            "watch_points": ["结合两市放缩量幅度观察游资风格稳定性"],
        }

    avg_prev_pct = (prev_zt_stats or {}).get("avg_pct", 0.0)
    red_rate = (prev_zt_stats or {}).get("red_rate", 50.0)

    score = 50.0
    score += (zt_cnt - 45) * 0.45
    score += (seal_rate - 68) * 0.45
    score -= dt_cnt * 0.85
    score += (max_board - 3) * 4.0
    score += avg_prev_pct * 2.6
    score += max(-8, min(8, dpct * 0.4))
    score = max(5, min(95, round(score)))

    if zt_cnt <= 28 and dt_cnt >= 20:
        cycle = "冰点"
    elif avg_prev_pct < -1.0 or (dt_cnt >= 25 and seal_rate < 55):
        cycle = "退潮"
    elif zt_cnt >= 80 and seal_rate >= 76 and dpct >= 5:
        cycle = "高潮"
    elif zt_cnt >= 55 and seal_rate >= 68 and avg_prev_pct >= 1.5:
        cycle = "发酵"
    elif zb_cnt >= 20 or seal_rate < 62 or (zt_cnt >= 45 and dt_cnt >= 12):
        cycle = "分歧"
    else:
        cycle = "启动"

    top_secs = [s["name"] for s in sectors[:3] if s["zt_count"] >= 2]
    sec_text = "、".join(top_secs) if top_secs else "题材较散乱"

    vol_note = (
        f"两市成交 {amt:.0f} 亿（较前日{'+' if dpct >= 0 else ''}{dpct:.1f}%，{vol_regime}）"
    )

    if cycle == "高潮":
        pos_hint = "控制仓位 · 去弱留强（3~5成）"
        advice = f"{vol_note}，情绪进入高潮阶段（涨停{zt_cnt}家、封板率{seal_rate:.0f}%）。主线聚焦 {sec_text}，次日谨防强分歧，优先锁定前排换手核心，忌追高潮后排杂毛。"
    elif cycle == "发酵":
        pos_hint = "积极围绕主线核心（5~7成）"
        advice = f"{vol_note}，短线赚钱效应扩散（昨板今平均{'+' if avg_prev_pct>=0 else ''}{avg_prev_pct:.2f}%）。重点锚定 {sec_text} 的梯队完整性与容量中军承接，分歧换手仍可看高。"
    elif cycle == "启动":
        pos_hint = "试错前排核心（3~5成）"
        advice = f"{vol_note}，情绪温和修复或启动试错期。关注 {sec_text} 能否走出 1进2 连续性，量能若配合放大则主线有望强化；否则按轮动套利处理。"
    elif cycle == "分歧":
        pos_hint = "聚焦辨识度活口（2~4成）"
        advice = f"{vol_note}，盘面分歧加剧（炸板{zb_cnt}家、封板率{seal_rate:.0f}%）。存量资金向 {sec_text} 核心集中，次日先观察高标是否核按钮，再决定分歧低吸还是防守。"
    elif cycle in ("冰点", "退潮"):
        pos_hint = "空仓或极轻仓防守（0~2成）"
        advice = f"{vol_note}，亏钱效应显现（跌停{dt_cnt}家、昨板今{avg_prev_pct:+.2f}%）。管住手、避开高位连板与量化/拉萨扎堆票，等待情绪冰点后的新周期首板试错。"

    watch = [
        f"明日开盘量能锚定：能否维持 {max(amt*0.95, 10000):.0f} 亿以上，放量支持主线共振、缩量防兑现。",
        f"重点盯防空间龙（最高 {max_board} 板）竞价开盘溢价与封板率反馈。",
        f"主线前排：{sec_text}（重点关注无断层完整梯队）。",
    ]
    if prev_zt_stats and prev_zt_stats.get("promo_1to2_total", 0) > 0:
        watch.append(
            f"今日晋级率参考：1进2 {prev_zt_stats['promo_1to2_ok']}/{prev_zt_stats['promo_1to2_total']}，2进3 {prev_zt_stats['promo_2to3_ok']}/{prev_zt_stats['promo_2to3_total']}。"
        )

    return {
        "cycle": cycle,
        "score": score,
        "vol_regime": vol_regime,
        "zt_count": zt_cnt,
        "zb_count": zb_cnt,
        "dt_count": dt_cnt,
        "seal_rate": seal_rate,
        "max_board": max_board,
        "streak_count": streak_cnt,
        "yizi_count": yizi_cnt,
        "position_hint": pos_hint,
        "advice": advice,
        "watch_points": watch,
    }


def compute_next_day_info(code: str, name: str, trade_date: str, klines: list):
    if not klines:
        return None, []
    idx = -1
    for i, bar in enumerate(klines):
        if bar["d"] == trade_date:
            idx = i
            break
    if idx == -1:
        return None, []

    start_i = max(0, idx - 12)
    end_i = min(len(klines), idx + 4)  # include up to T+3 for reveal
    snippet = klines[start_i:end_i]
    t_index = idx - start_i

    if idx + 1 >= len(klines):
        return None, {"t_idx": t_index, "bars": snippet}

    t_bar = klines[idx]
    n_bar = klines[idx + 1]
    base_c = t_bar["c"]
    if base_c <= 0:
        return None, {"t_idx": t_index, "bars": snippet}

    open_pct = round2((n_bar["o"] / base_c - 1.0) * 100.0)
    high_pct = round2((n_bar["h"] / base_c - 1.0) * 100.0)
    low_pct = round2((n_bar["l"] / base_c - 1.0) * 100.0)
    close_pct = round2((n_bar["c"] / base_c - 1.0) * 100.0)
    lim = zt_limit_pct(code, name)
    hit_zt = high_pct >= lim - 0.35
    sealed_zt = close_pct >= lim - 0.35

    nd = {
        "date": n_bar["d"],
        "open_pct": open_pct,
        "high_pct": high_pct,
        "low_pct": low_pct,
        "close_pct": close_pct,
        "hit_zt": hit_zt,
        "sealed_zt": sealed_zt,
        "he_button": open_pct <= -4.0,
    }
    if idx + 2 < len(klines):
        n2_bar = klines[idx + 2]
        nd["d2_close_pct"] = round2((n2_bar["c"] / base_c - 1.0) * 100.0)

    return nd, {"t_idx": t_index, "bars": snippet}


def compute_prev_zt_stats(prev_zt_list: list, cur_zt_codes: set, cur_date: str, kline_cache: dict):
    if not prev_zt_list:
        return None
    pcts = []
    ok_12 = tot_12 = ok_23 = tot_23 = ok_hi = tot_hi = 0
    for s in prev_zt_list:
        code = s["code"]
        bars = fetch_stock_kline(code, kline_cache, count=40)
        if not bars:
            continue
        p_idx = -1
        for i, b in enumerate(bars):
            if b["d"] == cur_date:
                p_idx = i
                break
        if p_idx <= 0:
            continue
        prev_c = bars[p_idx - 1]["c"]
        if prev_c <= 0:
            continue
        pct = (bars[p_idx]["c"] / prev_c - 1.0) * 100.0
        pcts.append(pct)
        lbc = s.get("lbc", 1)
        promoted = code in cur_zt_codes
        if lbc == 1:
            tot_12 += 1
            if promoted:
                ok_12 += 1
        elif lbc == 2:
            tot_23 += 1
            if promoted:
                ok_23 += 1
        else:
            tot_hi += 1
            if promoted:
                ok_hi += 1

    if not pcts:
        return None
    avg_pct = round2(sum(pcts) / len(pcts))
    red_rate = round2(sum(1 for p in pcts if p > 0) / len(pcts) * 100.0)
    return {
        "sample": len(pcts),
        "avg_pct": avg_pct,
        "red_rate": red_rate,
        "promo_1to2_ok": ok_12,
        "promo_1to2_total": tot_12,
        "promo_2to3_ok": ok_23,
        "promo_2to3_total": tot_23,
        "promo_hi_ok": ok_hi,
        "promo_hi_total": tot_hi,
    }


def save_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))


def load_json(path: Path):
    if not path.exists():
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def rebuild_traders_and_drills(daily_files: list, profiles: dict):
    trader_meta = {t["id"]: t for t in profiles.get("traders", [])}
    agg = defaultdict(
        lambda: {
            "appearances": 0,
            "verified": 0,
            "total_net_wan": 0.0,
            "open_sum": 0.0,
            "high_sum": 0.0,
            "close_sum": 0.0,
            "high_open_cnt": 0,
            "red_close_cnt": 0,
            "zt_cnt": 0,
            "he_btn_cnt": 0,
            "trades": [],
        }
    )

    drill_buckets = defaultdict(list)

    # Iterate chronological oldest -> newest so latest trades end up cleanly sorted
    for fp in sorted(daily_files):
        day = load_json(fp)
        if not day:
            continue
        dt = day["date"]
        mkt = day.get("market") or {}
        sent = day.get("sentiment") or {}
        sec_map = {s["name"]: s for s in day.get("sectors", [])}

        for item in day.get("lhb", []):
            nd = item.get("next_day")
            kline = item.get("kline")
            analysis = item.get("analysis") or {}
            lobj = (item.get("lists") or {}).get(item.get("primary_list", "1d")) or {}
            buys = lobj.get("buys") or []
            sells = lobj.get("sells") or []
            if not buys:
                continue

            # Aggregate per-trader buy stats (avoid double counting same trader on same stock/day)
            seen_tid = set()
            for s in buys:
                tid = s.get("trader_id") or "normal"
                if tid == "normal" or tid in seen_tid:
                    continue
                if s.get("net", 0) < 500:  # >= 500万净买入才有代表性
                    continue
                seen_tid.add(tid)
                st = agg[tid]
                st["appearances"] += 1
                st["total_net_wan"] += s.get("net", 0.0)
                trade_rec = {
                    "date": dt,
                    "code": item["code"],
                    "name": item["name"],
                    "pct": item["pct"],
                    "net_wan": s["net"],
                    "is_zt": item.get("is_zt", False),
                    "lbc": item.get("lbc", 0),
                    "industry": item.get("industry", ""),
                }
                if nd:
                    st["verified"] += 1
                    op = nd["open_pct"]
                    hi = nd["high_pct"]
                    cl = nd["close_pct"]
                    st["open_sum"] += op
                    st["high_sum"] += hi
                    st["close_sum"] += cl
                    if op > 0:
                        st["high_open_cnt"] += 1
                    if cl > 0:
                        st["red_close_cnt"] += 1
                    if nd.get("sealed_zt"):
                        st["zt_cnt"] += 1
                    if nd.get("he_button"):
                        st["he_btn_cnt"] += 1
                    trade_rec["next_open_pct"] = op
                    trade_rec["next_high_pct"] = hi
                    trade_rec["next_close_pct"] = cl
                    trade_rec["next_zt"] = nd.get("sealed_zt", False)
                st["trades"].append(trade_rec)

            # Collect high-quality drill cases (needs next_day + valid kline with >= 4 bars up to T)
            if nd and isinstance(kline, dict) and kline.get("t_idx", 0) >= 3 and not item.get("is_st"):
                tags = analysis.get("tags") or []
                if abs(item.get("net_amt_wan", 0)) < 1500:
                    continue
                cat_key = None
                if item.get("lbc", 0) >= 2 and item.get("is_zt"):
                    cat_key = "streak_relay"
                elif "游资合力" in tags:
                    cat_key = "youzi_synergy"
                elif "机构共振" in tags or "机构主买" in tags:
                    cat_key = "inst_resonance"
                elif "拉萨预警" in tags:
                    cat_key = "lasa_trap"
                elif "量化主导" in tags:
                    cat_key = "quant_led"
                else:
                    # Also allow strong famous trader presence
                    if any(s.get("category") == "top_youzi" for s in buys[:2]):
                        cat_key = "youzi_synergy"
                if not cat_key:
                    continue

                sec = sec_map.get(item.get("industry", ""))
                # Determine objective answer bucket for next-day open/close premium
                # Based on close/open blended actual outcome
                actual_cl = nd["close_pct"]
                actual_op = nd["open_pct"]
                if nd.get("sealed_zt") or (actual_op >= 3.0 and actual_cl >= 4.0) or actual_cl >= 6.0:
                    outcome_bucket = "strong_up"  # 大幅溢价/连板
                elif actual_cl >= 0.5 or (actual_op >= 1.5 and actual_cl >= -0.5):
                    outcome_bucket = "mild_up"  # 温和溢价/震荡偏强
                elif actual_cl <= -4.5 or actual_op <= -4.5:
                    outcome_bucket = "big_down"  # 低开核按钮/大亏
                else:
                    outcome_bucket = "weak"  # 兑现走弱/小亏

                # Recommended action label for grading
                if outcome_bucket == "strong_up":
                    best_action = "buy_relay"
                elif outcome_bucket == "mild_up":
                    best_action = "dip_buy"
                elif outcome_bucket == "big_down":
                    best_action = "avoid_sell"
                else:
                    best_action = "watch_skip"

                review_parts = [
                    f"当日【{'、'.join(tags[:3])}】，系统赛前评分 {analysis.get('score', 50)} 分（{analysis.get('bias_label', '')}）。",
                    f"次日真实开盘 {actual_op:+.2f}%、盘中最高 {nd['high_pct']:+.2f}%、收盘 {actual_cl:+.2f}%{'（封板晋级）' if nd.get('sealed_zt') else ('（核按钮低开）' if nd.get('he_button') else '')}。",
                ]
                if cat_key == "quant_led" and actual_cl < actual_op - 2:
                    review_parts.append("典型的量化主导结构：次日冲高兑现明显，追高易吃大面。")
                elif cat_key == "lasa_trap" and actual_cl < 0:
                    review_parts.append("拉萨系买榜扎堆代表筹码发散，次日承接偏弱符合避坑纪律。")
                elif cat_key in ("youzi_synergy", "inst_resonance") and actual_cl > 2:
                    review_parts.append("优质合力/机构共振在主线语境下兑现了强溢价，格局席位加分显著。")
                elif outcome_bucket == "strong_up":
                    review_parts.append("资金高度一致且情绪/梯队共振，超预期走出强溢价。")
                elif outcome_bucket == "big_down":
                    review_parts.append("买榜资金格局不足或遭遇大盘分歧，次日核按钮兑现。")

                case = {
                    "id": f"{dt}_{item['code']}",
                    "category": cat_key,
                    "date": dt,
                    "code": item["code"],
                    "name": item["name"],
                    "industry": item.get("industry", "其他"),
                    "pct": item["pct"],
                    "turnover": item.get("turnover", 0),
                    "amount_yi": item.get("amount_yi", 0),
                    "float_mv_yi": item.get("float_mv_yi", 0),
                    "is_zt": item.get("is_zt", False),
                    "is_yizi": item.get("is_yizi", False),
                    "lbc": item.get("lbc", 0),
                    "fbt": item.get("fbt", ""),
                    "zbc": item.get("zbc", 0),
                    "list_type": item.get("primary_list", "1d"),
                    "reasons": lobj.get("reasons", [])[:2],
                    "net_amt_wan": lobj.get("net_amt_wan", 0),
                    "deal_ratio": lobj.get("deal_ratio", 0),
                    "buys": buys,
                    "sells": sells,
                    "prev_lhb_summary": item.get("prev_lhb_summary"),
                    "market": {
                        "total_amt": mkt.get("total_amt", 0),
                        "delta_pct": mkt.get("delta_pct", 0),
                        "vol_regime": sent.get("vol_regime", ""),
                        "cycle": sent.get("cycle", ""),
                        "zt_count": sent.get("zt_count", 0),
                        "seal_rate": sent.get("seal_rate", 0),
                        "sh_pct": mkt.get("sh_pct", 0),
                    },
                    "sector": {
                        "zt_count": sec["zt_count"] if sec else 0,
                        "max_board": sec["max_board"] if sec else 0,
                        "seal_rate": sec["seal_rate"] if sec else 0,
                        "tier": sec["tier"] if sec else "未知",
                        "integrity_score": sec["integrity_score"] if sec else 0,
                    },
                    "analysis": {
                        "score": analysis.get("score", 50),
                        "bias_label": analysis.get("bias_label", ""),
                        "tags": tags,
                        "buy1_ratio": analysis.get("buy1_ratio", 0),
                        "quant_share": analysis.get("quant_share", 0),
                        "lasa_buy_cnt": analysis.get("lasa_buy_cnt", 0),
                    },
                    "kline": kline,
                    "next_day": nd,
                    "outcome_bucket": outcome_bucket,
                    "best_action": best_action,
                    "review": "".join(review_parts),
                }
                drill_buckets[cat_key].append(case)

    # Finalize traders_stats.json
    traders_out = []
    for tid, tmeta in trader_meta.items():
        st = agg.get(tid)
        if not st:
            traders_out.append(
                {
                    "id": tid,
                    "name": tmeta["name"],
                    "category": tmeta["category"],
                    "style_tags": tmeta.get("style_tags", []),
                    "summary": tmeta.get("summary", ""),
                    "next_day_tendency": tmeta.get("next_day_tendency", ""),
                    "overnight_bias": tmeta.get("overnight_bias", 0),
                    "patterns": tmeta.get("patterns", []),
                    "appearances": 0,
                    "verified": 0,
                    "total_net_yi": 0.0,
                    "avg_next_open_pct": None,
                    "avg_next_high_pct": None,
                    "avg_next_close_pct": None,
                    "high_open_rate": None,
                    "red_close_rate": None,
                    "zt_rate": None,
                    "he_button_rate": None,
                    "trades": [],
                }
            )
            continue
        v = st["verified"]
        traders_out.append(
            {
                "id": tid,
                "name": tmeta["name"],
                "category": tmeta["category"],
                "style_tags": tmeta.get("style_tags", []),
                "summary": tmeta.get("summary", ""),
                "next_day_tendency": tmeta.get("next_day_tendency", ""),
                "overnight_bias": tmeta.get("overnight_bias", 0),
                "patterns": tmeta.get("patterns", []),
                "appearances": st["appearances"],
                "verified": v,
                "total_net_yi": round2(st["total_net_wan"] / 10000.0),
                "avg_next_open_pct": round2(st["open_sum"] / v) if v else None,
                "avg_next_high_pct": round2(st["high_sum"] / v) if v else None,
                "avg_next_close_pct": round2(st["close_sum"] / v) if v else None,
                "high_open_rate": round2(st["high_open_cnt"] / v * 100.0) if v else None,
                "red_close_rate": round2(st["red_close_cnt"] / v * 100.0) if v else None,
                "zt_rate": round2(st["zt_cnt"] / v * 100.0) if v else None,
                "he_button_rate": round2(st["he_btn_cnt"] / v * 100.0) if v else None,
                "trades": list(reversed(st["trades"]))[:18],
            }
        )

    traders_out.sort(key=lambda x: (x["verified"], x["appearances"]), reverse=True)
    save_json(
        DATA_DIR / "traders_stats.json",
        {
            "updated_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "window_days": len(daily_files),
            "categories": profiles.get("categories", {}),
            "traders": traders_out,
        },
    )

    # Finalize drill_cases.json (balanced up to 24 per category, max 120)
    drills = []
    for ck in ["youzi_synergy", "inst_resonance", "quant_led", "lasa_trap", "streak_relay"]:
        pool = drill_buckets.get(ck, [])
        pool.sort(key=lambda x: (x["date"], abs(x["net_amt_wan"])), reverse=True)
        # Keep mix of outcomes by taking recent high-net-amount ones
        drills.extend(pool[:28])
    drills.sort(key=lambda x: x["date"], reverse=True)
    save_json(
        DATA_DIR / "drill_cases.json",
        {
            "updated_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "total": len(drills),
            "counts": {ck: min(28, len(drill_buckets.get(ck, []))) for ck in ["youzi_synergy", "inst_resonance", "quant_led", "lasa_trap", "streak_relay"]},
            "cases": drills,
        },
    )
    print(f"[INFO] traders_stats: {sum(1 for t in traders_out if t['verified']>0)} active verified traders; drills: {len(drills)} cases")


def build_manifest(daily_files: list, market_by_date: dict):
    days_meta = []
    for fp in sorted(daily_files):
        d = load_json(fp)
        if not d:
            continue
        dt = d["date"]
        wd = WEEKDAY_CN[datetime.date.fromisoformat(dt).weekday()]
        mkt = d.get("market") or {}
        sent = d.get("sentiment") or {}
        days_meta.append(
            {
                "date": dt,
                "weekday": wd,
                "has_pools": bool(d.get("has_pools")),
                "lhb_count": len(d.get("lhb") or []),
                "total_amt": mkt.get("total_amt", 0),
                "delta_pct": mkt.get("delta_pct", 0),
                "sh_pct": mkt.get("sh_pct", 0),
                "zt_count": sent.get("zt_count", 0),
                "zb_count": sent.get("zb_count", 0),
                "dt_count": sent.get("dt_count", 0),
                "seal_rate": sent.get("seal_rate", 0),
                "max_board": sent.get("max_board", 0),
                "cycle": sent.get("cycle", ""),
            }
        )
    latest = days_meta[-1]["date"] if days_meta else ""
    save_json(
        DATA_DIR / "manifest.json",
        {
            "updated_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "latest_date": latest,
            "total_days": len(days_meta),
            "days": days_meta,
        },
    )
    print(f"[INFO] manifest.json updated: {len(days_meta)} days, latest={latest}")


def process_dates(target_dates: list, all_dates: list, market_by_date: dict, profiles: dict, compiled_profiles, skip_existing: bool = False):
    kline_cache = {}
    daily_prev_lhb = {}
    daily_prev_zt = {}

    # Load existing daily files immediately before target_dates for continuity
    sorted_targets = sorted(target_dates)
    for dt in sorted_targets:
        idx = all_dates.index(dt) if dt in all_dates else -1
        if idx > 0:
            prev_dt = all_dates[idx - 1]
            if prev_dt not in daily_prev_lhb:
                prev_fp = DAILY_DIR / f"{prev_dt}.json"
                prev_doc = load_json(prev_fp)
                if prev_doc:
                    daily_prev_lhb[prev_dt] = prev_doc.get("lhb") or []
                    daily_prev_zt[prev_dt] = prev_doc.get("zt_pool") or []

    for i, dt in enumerate(sorted_targets):
        out_fp = DAILY_DIR / f"{dt}.json"
        if skip_existing and out_fp.exists():
            existing = load_json(out_fp)
            if existing and existing.get("lhb"):
                daily_prev_lhb[dt] = existing.get("lhb") or []
                daily_prev_zt[dt] = existing.get("zt_pool") or []
                print(f"[{i+1}/{len(sorted_targets)}] Cached {dt} (skip)", flush=True)
                continue

        print(f"[{i+1}/{len(sorted_targets)}] Fetching {dt} ...", flush=True)
        mkt = market_by_date.get(dt, {"date": dt, "total_amt": 0, "delta_pct": 0, "sh_pct": 0})
        lhb_items = parse_lhb_day(dt, compiled_profiles)
        has_pools, zt_list, zb_list, dt_list = fetch_pools(dt)

        if not lhb_items and not has_pools:
            print(f"  -> Skip {dt}: no LHB and no ZT pool (intraday or holiday)", flush=True)
            continue

        zt_by_code = {x["code"]: x for x in zt_list}
        zb_by_code = {x["code"]: x for x in zb_list}
        lhb_by_code = {x["code"]: x for x in lhb_items}

        # Enrich LHB items with ZT/ZB info
        for item in lhb_items:
            zt = zt_by_code.get(item["code"])
            zb = zb_by_code.get(item["code"])
            if zt:
                item["is_zt"] = True
                item["is_yizi"] = zt["is_yizi"]
                item["lbc"] = zt["lbc"]
                item["fbt"] = zt["fbt"]
                item["zbc"] = zt["zbc"]
                item["seal_amt_yi"] = zt["seal_amt_yi"]
                item["industry"] = zt["industry"]
                item["days"] = zt["days"]
                item["ct"] = zt["ct"]
                if not item.get("amount_yi"):
                    item["amount_yi"] = zt["amount_yi"]
            elif zb:
                item["is_zt"] = False
                item["is_zb"] = True
                item["is_yizi"] = False
                item["lbc"] = 0
                item["fbt"] = zb["fbt"]
                item["zbc"] = zb["zbc"]
                item["seal_amt_yi"] = 0.0
                item["industry"] = zb["industry"]
            else:
                item["is_zt"] = False
                item["is_yizi"] = False
                item["lbc"] = 0
                item["fbt"] = ""
                item["zbc"] = 0
                item["seal_amt_yi"] = 0.0
                item["industry"] = item.get("industry") or "其他"

        # Previous day continuity
        idx = all_dates.index(dt) if dt in all_dates else -1
        prev_dt = all_dates[idx - 1] if idx > 0 else None
        if prev_dt and prev_dt in daily_prev_lhb:
            attach_prev_day_continuity(lhb_items, daily_prev_lhb[prev_dt])

        # Build sectors first so analysis can incorporate sector tier
        sectors = build_sectors(zt_list, zb_list, dt_list, lhb_by_code) if has_pools else []
        sector_map = {s["name"]: s for s in sectors}

        # Prefetch all needed K-lines concurrently
        codes_to_fetch = [it["code"] for it in lhb_items]
        if has_pools and prev_dt and daily_prev_zt.get(prev_dt):
            codes_to_fetch.extend(s["code"] for s in daily_prev_zt[prev_dt])
        prefetch_klines(codes_to_fetch, kline_cache, count=55, workers=8)

        # Prev ZT stats (1-to-2, 2-to-3 promotion, avg return)
        prev_zt_stats = None
        if has_pools and prev_dt and daily_prev_zt.get(prev_dt):
            prev_zt_stats = compute_prev_zt_stats(
                daily_prev_zt[prev_dt], set(zt_by_code.keys()), dt, kline_cache
            )

        # Compute next-day outcome & mini kline for each LHB stock
        for item in lhb_items:
            bars = kline_cache.get(item["code"], [])
            nd, kline_pack = compute_next_day_info(item["code"], item["name"], dt, bars)
            item["next_day"] = nd
            item["kline"] = kline_pack
            item["analysis"] = analyze_lhb_item(item, mkt, sector_map)

        # Sentiment & market strategy
        sentiment = evaluate_sentiment(mkt, has_pools, zt_list, zb_list, dt_list, prev_zt_stats, sectors)

        # Compute summary bar for LHB
        inst_net_total = round2(sum(it["analysis"]["inst_net"] for it in lhb_items) / 10000.0)
        north_net_total = round2(sum(it["analysis"]["north_net"] for it in lhb_items) / 10000.0)
        zt_lhb_cnt = sum(1 for it in lhb_items if it.get("is_zt"))
        active_traders = set()
        for it in lhb_items:
            pl = it["lists"].get(it["primary_list"]) or {}
            for s in pl.get("buys", []) + pl.get("sells", []):
                if s["category"] in ("top_youzi", "active_youzi", "oneday_youzi"):
                    active_traders.add(s["trader_id"])

        # Cache for next loop iteration
        daily_prev_lhb[dt] = lhb_items
        daily_prev_zt[dt] = zt_list

        # Save daily JSON
        wd = WEEKDAY_CN[datetime.date.fromisoformat(dt).weekday()]
        doc = {
            "date": dt,
            "weekday": wd,
            "updated_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "has_pools": has_pools,
            "market": mkt,
            "sentiment": sentiment,
            "prev_zt_stats": prev_zt_stats,
            "lhb_summary": {
                "total": len(lhb_items),
                "zt_count": zt_lhb_cnt,
                "youzi_count": len(active_traders),
                "inst_net_yi": inst_net_total,
                "north_net_yi": north_net_total,
            },
            "sectors": sectors,
            "zt_pool": zt_list,
            "zb_pool": zb_list,
            "dt_pool": dt_list,
            "lhb": lhb_items,
        }
        save_json(out_fp, doc)
        print(
            f"  -> Saved {dt}: LHB={len(lhb_items)}, ZT={len(zt_list)}, ZB={len(zb_list)}, DT={len(dt_list)}, "
            f"Amt={mkt.get('total_amt',0):.0f}亿, cycle={sentiment['cycle']}, pools={has_pools}",
            flush=True,
        )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backfill", type=int, default=0, help="回溯最近 N 个交易日")
    parser.add_argument("--daily", action="store_true", help="日常增量更新最近交易日并回填次日结果")
    parser.add_argument("--force", action="store_true", help="强制重新抓取已存在的历史日期")
    args = parser.parse_args()

    DAILY_DIR.mkdir(parents=True, exist_ok=True)
    profiles, compiled_profiles = load_profiles()

    print("[INFO] Fetching index calendar & market turnover...", flush=True)
    all_dates, market_by_date = fetch_index_series(count=80)
    if not all_dates:
        print("[ERROR] Could not fetch index calendar!", file=sys.stderr, flush=True)
        sys.exit(1)

    if args.backfill > 0:
        n = min(args.backfill, len(all_dates))
        target_dates = all_dates[-n:]
        skip_existing = not args.force
    else:
        target_dates = all_dates[-4:]
        skip_existing = False

    print(f"[INFO] Target dates ({len(target_dates)}): {target_dates[0]} .. {target_dates[-1]}", flush=True)
    process_dates(target_dates, all_dates, market_by_date, profiles, compiled_profiles, skip_existing=skip_existing)

    daily_files = sorted(DAILY_DIR.glob("*.json"))
    if len(daily_files) > 45:
        for old in daily_files[:-45]:
            old.unlink()
        daily_files = sorted(DAILY_DIR.glob("*.json"))

    build_manifest(daily_files, market_by_date)
    rebuild_traders_and_drills(daily_files, profiles)
    print("[DONE] Pipeline finished.", flush=True)


if __name__ == "__main__":
    main()
