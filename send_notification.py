#!/usr/bin/env python3
"""يبعت تنبيه Push لكل المشتركين عن طريق OneSignal.
بيتشغّل من workflow اسمه notify.yml (زر "إرسال" في لوحة التحكم).
المتغيرات: ONESIGNAL_APP_ID و ONESIGNAL_API_KEY (من GitHub Secrets)
          NOTIF_TITLE و NOTIF_MESSAGE و NOTIF_URL (اختياري)"""
import json
import os
import sys
import urllib.error
import urllib.request

API = "https://api.onesignal.com/notifications"


def main():
    app_id = os.environ.get("ONESIGNAL_APP_ID", "").strip()
    key = os.environ.get("ONESIGNAL_API_KEY", "").strip()
    title = os.environ.get("NOTIF_TITLE", "").strip()
    msg = os.environ.get("NOTIF_MESSAGE", "").strip()
    url = os.environ.get("NOTIF_URL", "").strip()

    if not app_id or not key:
        sys.exit("ONESIGNAL_APP_ID أو ONESIGNAL_API_KEY مش متظبطين في GitHub Secrets")
    if not title or not msg:
        sys.exit("العنوان والنص مطلوبين")
    if len(title) > 80 or len(msg) > 300:
        sys.exit("العنوان أو النص أطول من المسموح")
    if url and not url.lower().startswith(("https://", "http://")):
        sys.exit("الرابط لازم يبدأ بـ https://")

    body = {
        "app_id": app_id,
        "target_channel": "push",
        "included_segments": ["Subscribed Users"],
        "headings": {"en": title, "ar": title},
        "contents": {"en": msg, "ar": msg},
    }
    if url:
        body["url"] = url

    req = urllib.request.Request(
        API,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": "Key " + key,
            "User-Agent": "dahabi-notify",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            res = json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        sys.exit("OneSignal رفض الطلب (%s): %s" % (e.code, detail))
    except Exception as e:
        sys.exit("فشل الاتصال بـ OneSignal: %s" % e)

    if res.get("errors"):
        sys.exit("OneSignal رجّع أخطاء: %s" % json.dumps(res["errors"], ensure_ascii=False)[:500])
    print("تم إرسال التنبيه. المعرّف:", res.get("id"), "| عدد المستلمين:", res.get("recipients", "غير معروف"))


if __name__ == "__main__":
    main()
