#!/usr/bin/env python3
"""يجيب جدول أسعار البنوك من AllRatesToday ويكتب bank-rates.json.
- بيشتغل بس في ساعات البنوك: الأحد-الخميس 9:00 → 15:45 بتوقيت القاهرة (غير كده بيقف والأسعار بتثبت).
- لو بنك فشل بيفضل آخر سعر معروف له ويتعلّم ok=false.
- المفتاح من متغير البيئة ALLRATES_KEY (GitHub Secret)."""
import json, os, sys, datetime, pathlib, urllib.request, urllib.error
from zoneinfo import ZoneInfo

OUT = pathlib.Path(__file__).resolve().parent.parent / "bank-rates.json"
BANKS = [("banquemisr", "بنك مصر"), ("alexbank", "بنك الإسكندرية")]
CURS = {"USD", "SAR", "EUR", "GBP", "AED", "KWD", "QAR", "OMR", "BHD", "JOD", "AUD"}
BASE = "https://allratestoday.com/api/v1/bank-rates/eg/"
CBE_URL = "https://allratestoday.com/api/v1/central-bank/cbe/latest"

def in_window(now):
    wd = now.weekday()                     # الاثنين=0 ... الأحد=6
    if wd in (4, 5):                       # الجمعة والسبت
        return False
    m = now.hour * 60 + now.minute
    return 9 * 60 <= m <= 15 * 60 + 45

def sane(b, s):
    return isinstance(b, (int, float)) and isinstance(s, (int, float)) and 0 < b <= s and s / b < 1.25

def parse_board(j):
    items = j.get("rates") if isinstance(j, dict) else None
    if not isinstance(items, list):
        raise ValueError("شكل الرد غير متوقع (مفيش rates)")
    rates = {}
    for it in items:
        c = str(it.get("ccy") or it.get("currency") or "").upper()
        b, s = it.get("buy"), it.get("sell")
        if c in CURS and sane(b, s):
            rates[c] = [float(b), float(s)]
    return j.get("bank_updated_at"), rates

def parse_cbe(j):
    """البنك المركزي بيرجّع صفوف {base, quote, type: buy|sell, value}، فنجمّعها شراء/بيع لكل عملة مقابل الجنيه."""
    items = j.get("rates") if isinstance(j, dict) else None
    if not isinstance(items, list):
        raise ValueError("شكل رد المركزي غير متوقع (مفيش rates)")
    tmp = {}
    for it in items:
        if str(it.get("quote") or "").upper() != "EGP":
            continue
        c = str(it.get("base") or "").upper()
        t = str(it.get("type") or "").lower()
        v = it.get("value")
        if c in CURS and t in ("buy", "sell") and isinstance(v, (int, float)) and v > 0:
            tmp.setdefault(c, {})[t] = float(v)
    rates = {c: [d["buy"], d["sell"]] for c, d in tmp.items() if "buy" in d and "sell" in d and sane(d["buy"], d["sell"])}
    return j.get("rate_date"), rates

def call_url(url, key):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key,
                                 "Accept": "application/json", "User-Agent": "dahabi-rates"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read().decode("utf-8"))

def call(slug, key):
    req = urllib.request.Request(BASE + slug, headers={"Authorization": "Bearer " + key,
                                 "Accept": "application/json", "User-Agent": "dahabi-rates"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read().decode("utf-8"))

def _entry_changed(old_item, new_item):
    if not isinstance(old_item, dict):
        return True
    return (
        old_item.get("ok") != new_item.get("ok")
        or old_item.get("updated") != new_item.get("updated")
        or old_item.get("rates") != new_item.get("rates")
    )

def main():
    now = datetime.datetime.now(ZoneInfo("Africa/Cairo"))
    if not in_window(now) and os.environ.get("FORCE") != "1":
        print("برّه ساعات البنوك، مفيش تحديث")
        return
    key = os.environ.get("ALLRATES_KEY", "").strip()
    if not key:
        sys.exit("ALLRATES_KEY مش متظبط في GitHub Secrets")
    try:
        old = json.loads(OUT.read_text(encoding="utf-8"))
    except Exception:
        old = {}
    old_banks = old.get("banks") if isinstance(old.get("banks"), dict) else {}
    banks = {k: dict(v) for k, v in old_banks.items() if isinstance(v, dict)}
    changed, failed = False, 0

    for slug, name in BANKS:
        prev = banks.get(slug, {"name": name, "updated": None, "rates": {}})
        try:
            updated, rates = parse_board(call(slug, key))
            if not rates.get("USD"):
                raise ValueError("مفيش سعر دولار")
            new = {"name": name, "updated": updated, "ok": True, "rates": rates}
        except Exception as e:
            failed += 1
            print(slug, "فشل:", e, file=sys.stderr)
            new = dict(prev, name=name, ok=False)
        if _entry_changed(old_banks.get(slug), new):
            changed = True
        banks[slug] = new

    # البنك المركزي المصري: سعره الرسمي بيتنشر مرة كل يوم عمل. لو فشل بيفضل آخر سعر ويتعلّم ok=false
    prev = banks.get("cbe", {"name": "البنك المركزي المصري", "updated": None, "rates": {}})
    try:
        d, rates = parse_cbe(call_url(CBE_URL, key))
        if not rates.get("USD"):
            raise ValueError("مفيش سعر دولار")
        new = {"name": "البنك المركزي المصري", "updated": d, "ok": True, "rates": rates}
    except Exception as e:
        print("cbe فشل:", e, file=sys.stderr)
        new = dict(prev, name="البنك المركزي المصري", ok=False)
    if _entry_changed(old_banks.get("cbe"), new):
        changed = True
    banks["cbe"] = new

    if changed or not OUT.exists():
        out = {
            "fetchedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="minutes"),
            "banks": banks,
        }
        OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("تم التحديث")
    else:
        print("تم الفحص - مفيش تغيير في الأسعار أو الحالة")

    if failed == len(BANKS):
        sys.exit(1)

if __name__ == "__main__":
    main()
