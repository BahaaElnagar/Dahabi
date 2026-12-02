#!/usr/bin/env python3
"""يجيب الذهب والفضة والدولار من Twelve Data ويكتب market.json.
- بيشتغل كل 15 دقيقة من GitHub Actions، والسكريبت نفسه هو اللي بيقرر يجيب إيه:
  * الذهب والفضة: بيوقف لما سوق المعادن العالمي يكون مقفول
    (من الجمعة 5 مساءً لحد الأحد 6 مساءً بتوقيت نيويورك، وفترة الصيانة اليومية 5-6 مساءً).
  * الدولار: الأحد-الخميس بس، من 9:00 لحد 16:00 بتوقيت القاهرة.
- لو رمز فشل بيفضل آخر سعر معروف له ويتعلّم ok=false.
- "checked" = وقت آخر فحص ناجح (حتى لو السعر ما اتغيرش).
- المفتاح من متغير البيئة TWELVE_KEY (GitHub Secret)."""
import datetime
import json
import os
import pathlib
import sys
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

OUT = pathlib.Path(__file__).resolve().parent.parent / "market.json"
API = "https://api.twelvedata.com/price"
SYMBOLS = {"xau": "XAU/USD", "xag": "XAG/USD", "usdEgp": "USD/EGP"}

# ساعات الدولار (توقيت القاهرة)
USD_START, USD_END = (9, 0), (16, 0)


def metals_open(now_utc):
    ny = now_utc.astimezone(ZoneInfo("America/New_York"))
    wd, m = ny.weekday(), ny.hour * 60 + ny.minute
    if wd == 5:
        return False
    if wd == 4 and m >= 17 * 60:
        return False
    if wd == 6 and m < 18 * 60:
        return False
    if wd != 6 and 17 * 60 <= m < 18 * 60:
        return False
    return True


def usd_open(now_utc):
    c = now_utc.astimezone(ZoneInfo("Africa/Cairo"))
    if c.weekday() in (4, 5):
        return False
    m = c.hour * 60 + c.minute
    return USD_START[0] * 60 + USD_START[1] <= m <= USD_END[0] * 60 + USD_END[1]


def get_prices(symbols, key):
    q = urllib.parse.urlencode({"symbol": ",".join(symbols), "apikey": key})
    req = urllib.request.Request(API + "?" + q, headers={"User-Agent": "dahabi-market"})
    with urllib.request.urlopen(req, timeout=40) as r:
        j = json.loads(r.read().decode("utf-8"))

    if not isinstance(j, dict):
        raise ValueError("رد غير متوقع من Twelve Data")

    if j.get("status") == "error" and "price" not in j and not any(s in j for s in symbols):
        raise ValueError(j.get("message") or f"خطأ من Twelve Data (code={j.get('code')})")

    if len(symbols) == 1 and symbols[0] not in j:
        j = {symbols[0]: j}

    out = {}
    for s in symbols:
        item = j.get(s)
        if not isinstance(item, dict):
            out[s] = (None, "رد غير متوقع للرمز")
            continue
        if item.get("status") == "error":
            err_msg = item.get("message") or "خطأ من API"
            if item.get("code"):
                err_msg = f"{err_msg} (code={item.get('code')})"
            out[s] = (None, err_msg)
            continue
        try:
            p = float(item.get("price"))
        except (TypeError, ValueError):
            out[s] = (None, item.get("message") or "سعر غير صالح")
            continue
        out[s] = (p, None) if p > 0 else (None, "سعر غير منطقي")
    return out


def main():
    now = datetime.datetime.now(datetime.timezone.utc)
    force = os.environ.get("FORCE") == "1"
    want = []
    if force or metals_open(now):
        want += ["xau", "xag"]
    if force or usd_open(now):
        want += ["usdEgp"]
    if not want:
        print("السوق مقفول: مفيش تحديث")
        return

    key = os.environ.get("TWELVE_KEY", "").strip()
    if not key:
        sys.exit("TWELVE_KEY مش متظبط في GitHub Secrets")

    try:
        old = json.loads(OUT.read_text(encoding="utf-8"))
    except Exception:
        old = {}

    data = {k: dict(old[k]) for k in SYMBOLS if isinstance(old.get(k), dict)}
    stamp = now.isoformat(timespec="minutes")

    try:
        res = get_prices([SYMBOLS[k] for k in want], key)
    except Exception as e:
        sys.exit(f"فشل الاتصال: {e}")

    price_changed = False
    status_changed = False
    failed = 0

    for k in want:
        price, err = res[SYMBOLS[k]]
        prev = data.get(k) or {}
        prev_ok = prev.get("ok")

        if price is None:
            failed += 1
            print(f"{k} فشل: {err}", file=sys.stderr)
            new = dict(prev, ok=False)
            if prev_ok is not False:
                status_changed = True
        else:
            if prev_ok is not True:
                status_changed = True
            if prev.get("price") == price:
                new = dict(prev, ok=True, checked=stamp)
            else:
                new = {"price": price, "at": stamp, "checked": stamp, "ok": True}
                price_changed = True

        data[k] = new

    if price_changed or status_changed or not OUT.exists():
        out = {"fetchedAt": stamp, **data}
        OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("تم التحديث:", ", ".join(want))
    else:
        print("مفيش تغيير في الأسعار أو الحالة")

    if failed == len(want):
        sys.exit(1)


if __name__ == "__main__":
    main()
