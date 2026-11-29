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

def call(slug, key):
    req = urllib.request.Request(BASE + slug, headers={"Authorization": "Bearer " + key,
                                 "Accept": "application/json", "User-Agent": "dahabi-rates"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read().decode("utf-8"))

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
    banks = old.get("banks", {})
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
        if new != banks.get(slug):
            changed = True
        banks[slug] = new
    if changed or not OUT.exists():
        out = {"fetchedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="minutes"), "banks": banks}
        OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("تم التحديث")
    else:
        print("مفيش تغيير")
    if failed == len(BANKS):
        sys.exit(1)

if __name__ == "__main__":
    main()
