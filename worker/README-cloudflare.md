# إعداد Cloudflare لتطبيق ذهبي

## 1) الـ Worker (الأسعار)
1. Cloudflare ← Storage & Databases ← KV ← Create namespace باسم `dahabi-prices`. انسخ الـ ID.
2. افتح `worker/wrangler.toml` وحط الـ ID مكان `ضع_معرف_KV_هنا`.
3. من جهازك داخل مجلد `worker`: `npx wrangler login` ثم `npx wrangler deploy`
   (أو من لوحة Cloudflare: Workers & Pages ← Create ← Worker، والصق محتوى `src/index.js`، وأضف الـ cron والـ KV binding باسم PRICES).
4. Secrets (من اللوحة: Worker ← Settings ← Variables and Secrets، أو `npx wrangler secret put NAME`):
   - `TWELVE_KEY` مفتاح Twelve Data
   - `ADMIN_TOKEN` كلمة سر طويلة عشوائية من عندك (للتحديث اليدوي)
   - `DALEELAK_FEED_URL` اختياري
5. افتح `https://<اسم-الworker>.workers.dev/market.json`. أول تحديث يظهر خلال 15 دقيقة، أو اعمل تحديث يدوي:
   `curl -X POST -H "Authorization: Bearer ADMIN_TOKEN" "https://<worker>.workers.dev/refresh?kind=market"` (وكمان `kind=banks`).
6. في `index.html` حط الرابط في `var API_BASE='https://<worker>.workers.dev/';` (بالـ / في الآخر).

## 2) الموقع (Cloudflare Pages)
Workers & Pages ← Create ← Pages ← Connect to Git ← repo الذهبي، بدون Build command، والـ output فاضي، والـ branch `main`.

## 3) ملاحظات
- GitHub Actions القديمة (market.yml / rates.yml) أوقفها بعد ما الـ Worker يشتغل، عشان ما يتكرروش.
- زرار التحديث اليدوي في admin.html لسه بيشغّل GitHub Actions. تعديله ليستخدم `/refresh` خطوة جاية.
- config.json لسه بيتحفظ على GitHub من الـ admin، ومع كل حفظ بيحصل build على Pages (حد 500 في الشهر).
- تطبيق الأندرويد: غيّر `DATA_BASE` في index.html لرابط Pages الجديد قبل أول نشر.
