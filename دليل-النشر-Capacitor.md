# دليل ذهبي على Google Play (Capacitor + AdMob)

اسم الحزمة: `com.bahaa.dahabi` (نهائي بعد النشر، غيّره في capacitor.config.json قبل أول رفع لو عايز).

## 1) مفتاح التوقيع (مرة واحدة، احتفظ به في مكان آمن)
keytool -genkeypair -v -keystore upload.jks -alias dahabi -keyalg RSA -keysize 2048 -validity 10000
ثم: base64 -w0 upload.jks   (على ويندوز: certutil -encode)

## 2) أسرار GitHub (Settings > Secrets and variables > Actions)
- KEYSTORE_B64 : ناتج base64
- KEYSTORE_PASSWORD : كلمة المرور
- KEY_ALIAS : dahabi

## 3) البناء
Actions > Build Android AAB > Run workflow. حمّل الملف dahabi-aab من نتيجة التشغيل.
كل تشغيل يرفع versionCode تلقائياً.

## 4) Google Play
- ارفع الـ AAB في الاختبار المغلق، 12 مختبر لمدة 14 يوم متواصلة.
- فعّل Play App Signing (الافتراضي).
- أكمل: سياسة الخصوصية (رابط privacy.html)، Data safety، إقرار الإعلانات (نعم، التطبيق يحتوي إعلانات)، Advertising ID.

## 5) AdMob
- أنشئ تطبيقاً وحدة بانر في AdMob واستبدل معرّفات الاختبار في مكانين:
  1. index.html (متغير ADMOB: banner و interstitial)
  2. android.yml (ADMOB_APP_ID)
- لا تضغط على إعلاناتك أبداً.
- ضع app-ads.txt على موقع المطوّر (أنت تحتاج دومين أو صفحة المطوّر في Play).
- أنشئ نموذج الموافقة UMP من AdMob > Privacy & messaging.

## ملاحظات
- التطبيق يجلب الأسعار من https://bahaaelnagar.github.io/Dahabi/ (ثابت DATA_BASE في index.html). عند الانتقال لـ Cloudflare غيّر هذا السطر فقط.
- نسخة الويب (PWA) تشتغل كما هي بدون إعلانات.
- لا حاجة لـ assetlinks.json ولا لمستودع github.io منفصل.
