#!/usr/bin/env python3
"""يجلب كل البنوك والعملات من دليلك (getdaleelak.com) ويكتب bank-rates.json.
- يعمل تلقائيًا: الأحد-الخميس من 07:00 صباحًا حتى 16:00 (4:00 عصرًا) بتوقيت القاهرة.
- متوقف تلقائيًا: الجمعة والسبت، وبعد 16:00، وقبل 07:00.
- عند التشغيل اليدوي (FORCE=1 / workflow_dispatch) يعمل فورًا في أي وقت.
- يحدّث usdEgp داخل market.json أيضًا إذا كان متاحًا."""
import datetime
import json
import os
import pathlib
import re
import sys
import urllib.request
from zoneinfo import ZoneInfo

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "bank-rates.json"
MARKET_OUT = ROOT / "market.json"
FEED_URL = (os.environ.get("DALEELAK_FEED_URL") or "https://getdaleelak.com/api/v1/feed.json").strip()

CAIRO_TZ = ZoneInfo("Africa/Cairo")
START_MIN = 7 * 60    # 07:00 صباحًا
END_MIN = 16 * 60   # 16:00 (4:00 عصرًا)


def in_window(now_cairo):
    # Python weekday(): الاثنين=0 ... الخميس=3، الجمعة=4، السبت=5، الأحد=6
    if now_cairo.weekday() in (4, 5):  # الجمعة والسبت إجازة
        return False
    mins = now_cairo.hour * 60 + now_cairo.minute
    return START_MIN <= mins <= END_MIN


def sane_price(val):
    return (
        isinstance(val, (int, float))
        and not isinstance(val, bool)
        and val > 0
        and val < 1000000
    )


def sane_pair(b, s):
    has_b = sane_price(b)
    has_s = sane_price(s)
    if not has_b and not has_s:
        return False
    if has_b and has_s and max(b, s) / min(b, s) > 2.5:
        return False
    return True


def slugify_bank(raw_name):
    s = str(raw_name or "").lower()
    rules = [
        (["(nbe)", "national bank of egypt", "الأهلي المصري"], "nbe"),
        (["(bm)", "banque misr", "بنك مصر"], "banquemisr"),
        (["(alexbank)", "bank of alexandria", "بنك الإسكندرية"], "alexbank"),
        (["(cib)", "commercial international bank", "التجاري الدولي"], "cib"),
        (["(adib)", "abu dhabi islamic bank", "أبوظبي الإسلامي", "أبو ظبي الإسلامي"], "adib"),
        (["qnb", "قطر الوطني"], "qnb"),
        (["(bdc)", "banque du caire", "بنك القاهرة"], "bdc"),
        (["hsbc", "اتش اس بي سي"], "hsbc"),
        (["(aaib)", "arab african", "العربي الأفريقي"], "aaib"),
        (["(ca)", "credit agricole", "كريدي أجريكول"], "ca"),
        (["(adcb)", "abu dhabi commercial", "أبوظبي التجاري"], "adcb"),
        (["(abk)", "al ahli bank of kuwait", "الأهلي الكويتي"], "abk"),
        (["al baraka", "البركة"], "albaraka"),
        (["(aib)", "arab international bank", "المصرف العربي"], "aib"),
        (["(nxt)", "bank nxt", "بنك نكست"], "nxt"),
        (["eg bank", "المصري الخليجي"], "egbank"),
        (["faisal", "بنك فيصل"], "faisal"),
        (["(hdb)", "housing and development", "التعمير والإسكان"], "hdb"),
        (["(idb)", "industrial development", "التنمية الصناعية"], "idb"),
        (["(nbk)", "national bank of kuwait", "الكويت الوطني"], "nbk"),
        (["saib", "الشركة المصرفية"], "saib"),
        (["(scb)", "suez canal bank", "قناة السويس"], "scb"),
        (["(ub)", "united bank", "المصرف المتحد"], "ub"),
        (["kfh", "بيت التمويل الكويتي"], "kfh"),
        (["(ealb)", "arab land bank", "العقاري المصري"], "ealb"),
        (["fabmisr", "first abu dhabi", "أبوظبي الأول"], "fabmisr"),
    ]
    for needles, slug in rules:
        if any(n in s for n in needles):
            return slug
    cleaned = re.sub(r"[^a-z0-9]+", "_", s).strip("_")
    return cleaned or "bank_item"


def fetch_feed():
    req = urllib.request.Request(
        FEED_URL,
        headers={
            "Accept": "application/json",
            "User-Agent": "Dahabi-Rates-Updater/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=40) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_ts(val):
    if not val:
        return None
    try:
        dt = datetime.datetime.fromisoformat(str(val).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone(datetime.timezone.utc).isoformat(timespec="minutes")
    except Exception:
        return str(val)


def main():
    now_cairo = datetime.datetime.now(CAIRO_TZ)
    force = os.environ.get("FORCE") == "1"
    if not in_window(now_cairo) and not force:
        print("خارج أوقات التحديث التلقائي للعملات (الأحد-الخميس 07:00 - 16:00 بتوقيت القاهرة)")
        return

    try:
        feed = fetch_feed()
    except Exception as e:
        print("فشل جلب بيانات دليلك:", e, file=sys.stderr)
        sys.exit(1)

    banks = {}
    currencies_meta = {}
    feed_updated = parse_ts(feed.get("generatedAt"))
    now_utc_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="minutes")

    for item in feed.get("assets") or []:
        if not isinstance(item, dict) or item.get("category") != "currencies":
            continue
        asset_id = str(item.get("id") or "").upper()
        if not asset_id.endswith("-EGP"):
            continue
        code = asset_id[:-4].strip()
        if not code or code == "EGP" or not re.fullmatch(r"[A-Z]{2,6}", code):
            continue

        ar_name = str(item.get("nameAr") or item.get("titleAr") or item.get("name") or "").strip()
        if ar_name:
            currencies_meta[code] = ar_name

        obs_ts = parse_ts(item.get("observedAt")) or feed_updated or now_utc_iso

        bench = item.get("benchmark")
        if isinstance(bench, dict):
            b_buy = bench.get("buy")
            b_sell = bench.get("sell")
            if sane_pair(b_buy, b_sell):
                cbe_entry = banks.setdefault(
                    "cbe",
                    {"name": "البنك المركزي المصري", "updated": obs_ts, "ok": True, "rates": {}},
                )
                cbe_entry["rates"][code] = [
                    float(b_buy) if sane_price(b_buy) else None,
                    float(b_sell) if sane_price(b_sell) else None,
                ]
                cbe_entry["updated"] = obs_ts
                cbe_entry["ok"] = True

        for sl in item.get("sellers") or []:
            if not isinstance(sl, dict):
                continue
            raw_name = sl.get("sellerAr") or sl.get("seller") or ""
            slug = slugify_bank(raw_name)
            if slug == "parallel":
                continue
            s_buy = sl.get("buy")
            s_sell = sl.get("sell")
            if not sane_pair(s_buy, s_sell):
                continue
            b_entry = banks.setdefault(
                slug,
                {
                    "name": sl.get("sellerAr") or sl.get("seller") or slug,
                    "updated": obs_ts,
                    "ok": True,
                    "rates": {},
                },
            )
            b_entry["rates"][code] = [
                float(s_buy) if sane_price(s_buy) else None,
                float(s_sell) if sane_price(s_sell) else None,
            ]
            b_entry["updated"] = obs_ts
            b_entry["ok"] = True

    if not banks or not any("USD" in (b.get("rates") or {}) for b in banks.values()):
        print("لم يتم العثور على أسعار عملات صالحة في رد دليلك", file=sys.stderr)
        sys.exit(1)

    prev_payload = {}
    if OUT.exists():
        try:
            prev_payload = json.loads(OUT.read_text(encoding="utf-8"))
            if not isinstance(prev_payload, dict):
                prev_payload = {}
        except Exception:
            prev_payload = {}

    today_cairo = now_cairo.strftime("%Y-%m-%d")
    prev_day = prev_payload.get("dayKey")
    prev_open = prev_payload.get("dayOpen") if isinstance(prev_payload.get("dayOpen"), dict) else {}
    prev_banks = prev_payload.get("banks") if isinstance(prev_payload.get("banks"), dict) else {}

    day_open = {}
    for slug, b_info in banks.items():
        b_rates = b_info.get("rates") or {}
        old_b_open = prev_open.get(slug) if (prev_day == today_cairo and isinstance(prev_open.get(slug), dict)) else {}
        old_b_rates = ((prev_banks.get(slug) or {}).get("rates") or {}) if isinstance(prev_banks.get(slug), dict) else {}
        day_open[slug] = {}
        for code, pair in b_rates.items():
            sell_now = pair[1] if isinstance(pair, list) and len(pair) >= 2 and sane_price(pair[1]) else None
            if sell_now is None:
                continue
            if prev_day == today_cairo and sane_price(old_b_open.get(code)):
                day_open[slug][code] = float(old_b_open[code])
            else:
                old_pair = old_b_rates.get(code)
                old_sell = old_pair[1] if isinstance(old_pair, list) and len(old_pair) >= 2 and sane_price(old_pair[1]) else None
                day_open[slug][code] = float(old_sell) if old_sell is not None else float(sell_now)

    out_payload = {
        "source": "daleelak",
        "creditUrl": "https://getdaleelak.com/",
        "updatedAt": feed_updated or now_utc_iso,
        "fetchedAt": now_utc_iso,
        "dayKey": today_cairo,
        "dayOpen": day_open,
        "currenciesMeta": currencies_meta,
        "banks": banks,
    }
    OUT.write_text(json.dumps(out_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    usd_sell = None
    for preferred in ("nbe", "banquemisr", "cbe"):
        r_usd = ((banks.get(preferred) or {}).get("rates") or {}).get("USD")
        if isinstance(r_usd, list) and len(r_usd) >= 2 and isinstance(r_usd[1], (int, float)) and r_usd[1] > 0:
            usd_sell = float(r_usd[1])
            break

    if usd_sell and MARKET_OUT.exists():
        try:
            mkt = json.loads(MARKET_OUT.read_text(encoding="utf-8"))
            if isinstance(mkt, dict):
                mkt["usdEgp"] = {
                    "price": usd_sell,
                    "source": "daleelak",
                    "at": feed_updated or now_utc_iso,
                    "checked": now_utc_iso,
                    "ok": True,
                }
                MARKET_OUT.write_text(json.dumps(mkt, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        except Exception as e:
            print("تنبيه: تعذر تحديث usdEgp في market.json:", e, file=sys.stderr)

    print(f"تم تحديث {len(banks)} بنك من دليلك بنجاح.")


if __name__ == "__main__":
    main()
