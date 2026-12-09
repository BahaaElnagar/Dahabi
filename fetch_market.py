#!/usr/bin/env python3
"""يجيب الذهب والفضة والدولار من Twelve Data ويكتب market.json.
- الفضة بتتجاب من gold-api.com (مجاني)، لأن Twelve Data المجاني مش بيدعم XAG/USD.
- الذهب والفضة: إيقاف التحديث التلقائي يومي السبت والأحد، والجمعة بعد 5 مساءً بتوقيت نيويورك، وفترة الصيانة اليومية 5-6 مساءً.
- الدولار: الأحد-الخميس من 07:00 صباحًا حتى 16:00 (4:00 عصرًا) بتوقيت القاهرة (متوقف الجمعة والسبت وبعد 16:00).
- عند التشغيل اليدوي (FORCE=1 / workflow_dispatch) يعمل فورًا."""
import json, os, sys, datetime, pathlib, urllib.request, urllib.parse
from zoneinfo import ZoneInfo

OUT = pathlib.Path(__file__).resolve().parent.parent / "market.json"
API = "https://api.twelvedata.com/price"
SYMBOLS = {"xau": "XAU/USD", "xag": "XAG/USD", "usdEgp": "USD/EGP"}

# ساعات العملات/الدولار (توقيت القاهرة): 07:00 إلى 16:00
USD_START, USD_END = (7, 0), (16, 0)


def metals_open(now_utc):
    ny = now_utc.astimezone(ZoneInfo("America/New_York"))
    wd, m = ny.weekday(), ny.hour * 60 + ny.minute  # الاثنين=0 ... الأحد=6
    if wd == 5:                                     # السبت: مقفول
        return False
    if wd == 6 and m < 18 * 60:                     # الأحد: مقفول لحد 6 مساءً نيويورك (= الاثنين 2 فجرًا بتوقيت السعودية)
        return False
    if wd == 4 and m >= 17 * 60:                    # الجمعة بعد 5 مساءً
        return False
    if 17 * 60 <= m < 18 * 60:                      # الصيانة اليومية 5-6 مساءً
        return False
    return True


def usd_open(now_utc):
    c = now_utc.astimezone(ZoneInfo("Africa/Cairo"))
    if c.weekday() in (4, 5):                       # الجمعة والسبت إجازة
        return False
    m = c.hour * 60 + c.minute
    return USD_START[0] * 60 + USD_START[1] <= m <= USD_END[0] * 60 + USD_END[1]


def gold_api_price(sym):
    """سعر الفضة من gold-api.com (مجاني بدون مفتاح). Twelve Data الخطة المجانية مش بتدعم XAG/USD."""
    req = urllib.request.Request("https://api.gold-api.com/price/" + sym, headers={"User-Agent": "dahabi-market"})
    with urllib.request.urlopen(req, timeout=30) as r:
        j = json.loads(r.read().decode("utf-8"))
    p = float(j.get("price"))
    if not p > 0:
        raise ValueError("سعر غير منطقي")
    return p


def get_prices(symbols, key):
    q = urllib.parse.urlencode({"symbol": ",".join(symbols), "apikey": key})
    req = urllib.request.Request(API + "?" + q, headers={"User-Agent": "dahabi-market"})
    with urllib.request.urlopen(req, timeout=40) as r:
        j = json.loads(r.read().decode("utf-8"))
    if len(symbols) == 1:
        j = {symbols[0]: j}
    out = {}
    for s in symbols:
        item = j.get(s) or {}
        try:
            p = float(item.get("price"))
        except (TypeError, ValueError):
            out[s] = (None, item.get("message") or "رد غير متوقع")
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
        print("السوق/البنوك في فترة إيقاف التحديث التلقائي: مفيش تحديث")
        return

    key = os.environ.get("TWELVE_KEY", "").strip()
    if not key:
        sys.exit("TWELVE_KEY مش متظبط في GitHub Secrets")

    try:
        old = json.loads(OUT.read_text(encoding="utf-8"))
    except Exception:
        old = {}
    data = {k: old.get(k) for k in SYMBOLS if old.get(k)}
    stamp = now.isoformat(timespec="minutes")

    # الفضة: من gold-api.com. الذهب والدولار: من Twelve Data
    td_keys = [k for k in want if k != "xag"]
    res = {}
    if td_keys:
        try:
            res = get_prices([SYMBOLS[k] for k in td_keys], key)
        except Exception as e:
            sys.exit("فشل الاتصال: %s" % e)
    if "xag" in want:
        try:
            res[SYMBOLS["xag"]] = (gold_api_price("XAG"), None)
        except Exception as e:
            res[SYMBOLS["xag"]] = (None, "gold-api: %s" % e)

    changed, failed = False, 0
    for k in want:
        price, err = res[SYMBOLS[k]]
        prev = data.get(k) or {}
        if price is None:
            failed += 1
            print(k, "فشل:", err, file=sys.stderr)
            new = dict(prev, ok=False)
        elif prev.get("price") == price:
            new = dict(prev, ok=True, checked=stamp)
            if k == "xag":
                new["source"] = "gold-api"
            changed = True
        else:
            new = {"price": price, "at": stamp, "checked": stamp, "ok": True}
            if k == "xag":
                new["source"] = "gold-api"
            changed = True
        data[k] = new

    out = {"fetchedAt": stamp, **data}
    status_changed = any(
        (old.get(k) or {}).get("ok") != (data.get(k) or {}).get("ok") for k in want
    )
    if changed or status_changed or not OUT.exists():
        OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("تم التحديث:", ", ".join(want))
    else:
        print("مفيش تغيير في الأسعار")
    if failed == len(want):
        sys.exit(1)


if __name__ == "__main__":
    main()
