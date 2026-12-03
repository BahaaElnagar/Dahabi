// ينسخ ملفات الواجهة فقط إلى www (البيانات تُجلب من GitHub Pages أثناء التشغيل)
const fs = require('fs'), path = require('path');
const files = ['index.html','privacy.html','manifest.webmanifest','icon-192.png','icon-512.png','maskable-512.png'];
fs.rmSync('www', { recursive: true, force: true });
fs.mkdirSync('www');
for (const f of files) fs.copyFileSync(f, path.join('www', f));
console.log('www ready:', fs.readdirSync('www').join(', '));
