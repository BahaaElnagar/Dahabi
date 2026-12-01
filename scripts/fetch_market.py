#!/usr/bin/env python3
"""يجيب الذهب والفضة والدولار من Twelve Data ويكتب market.json.
- بيشتغل كل 15 دقيقة من GitHub Actions، والسكريبت نفسه هو اللي بيقرر يجيب إيه:
  * الذهب والفضة: بيوقف لما سوق المعادن العالمي يكون مقفول
    (من الجمعة 5 مساءً لحد الأحد 6 مساءً بتوقيت نيويورك، وفترة الصيانة اليومية 5-6 مساءً).
  * الدولار: الأحد-الخميس بس، من 9:00 لحد 16:00 بتوقيت القاهرة.
- لو رمز فشل بيفضل آخر سعر معروف له ويتعلّم ok=false.
- "checked" = وقت آخر فحص ناجح (حتى لو السعر ما اتغيرش)، والتطبيق بيعتمد عليه عشان ما يرجعش لمصدر احتياطي لمجرد إن السعر ثابت.
- المفتاح من متغير البيئة TWELVE_KEY (GitHub Secret).
- الحصة المجانية 800 طلب في اليوم: أقصى استهلاك هنا 3 طلبات × 96 مرة = 288."""
import json, os, sys, datetime, pathlib, urllib.request, urllib.parse
from zoneinfo import ZoneInfo

OUT = pathlib.Path(__file__).resolve().parent.parent / "market.json"
API = "https://api.twelvedata.com/price"
SYMBOLS = {"xau": "XAU/USD", "xag": "XAG/USD", "usdEgp": "USD/EGP"}

# ساعات الدولار (توقيت القاهرة)
USD_START, USD_END = (9, 0), (16, 0)

def metals_open(now_utc):
    ny = now_utc.astimezone(ZoneInfo("America/New_York"))
    wd, m = ny.weekday(), ny.hour * 60 + ny.minute      # الاثنين=0 ... الأحد=6
    if wd == 5:                                          # السبت
        return False
    if wd == 4 and m >= 17 * 60:                         # الجمعة بعد 5 مساءً
        return False
    if wd == 6 and m < 18 * 60:                          # الأحد قبل 6 مساءً
        return False
    if wd != 6 and 17 * 60 <= m < 18 * 60:               # الصيانة اليومية
        return False
    return True

def usd_open(now_utc):
    c = now_utc.astimezone(ZoneInfo("Africa/Cairo"))
    if c.weekday() in (4, 5):                            # الجمعة والسبت
        return False
    m = c.hour * 60 + c.minute
    return USD_START[0] * 60 + USD_START[1] <= m <= USD_END[0] * 60 + USD_END[1]

def get_prices(symbols, key):
    q = urllib.parse.urlencode({"symbol": ",".join(symbols), "apikey": key})
    req = urllib.request.Request(API + "?" + q, headers={"User-Agent": "dahabi-market"})
    with urllib.request.urlopen(req, timeout=40) as r:
        j = json.loads(r.read().decode("utf-8"))
    # رمز واحد بيرجع {"price": ...}، وكذا رمز بيرجع {"XAU/USD": {"price": ...}, ...}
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
        print("السوق مقفول: مفيش تحديث")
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

    try:
        res = get_prices([SYMBOLS[k] for k in want], key)
    except Exception as e:
        sys.exit("فشل الاتصال: %s" % e)

    changed, failed = False, 0
    for k in want:
        price, err = res[SYMBOLS[k]]
        prev = data.get(k) or {}
        if price is None:
            failed += 1
            print(k, "فشل:", err, file=sys.stderr)
            new = dict(prev, ok=False)
        elif prev.get("price") == price:
            new = dict(prev, ok=True, checked=stamp)           # نفس السعر: "at" وقت آخر تغيّر، و"checked" وقت آخر فحص ناجح
            changed = True
        else:
            new = {"price": price, "at": stamp, "checked": stamp, "ok": True}
            changed = True
        data[k] = new

    out = {"fetchedAt": stamp, **data}
    # نكتب الملف بس لو السعر اتغير أو حالة فشل اتغيرت، عشان ما نعملش commit فاضي كل 15 دقيقة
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
