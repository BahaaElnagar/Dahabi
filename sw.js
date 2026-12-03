var CACHE = 'dahabi-v8';
var SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); }));
  }));
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }));
  self.clients.claim();
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== location.origin) return;               // أسعار الإنترنت دايماً من الشبكة
  var isPage = req.mode === 'navigate' || /\.(html|json)$/.test(url.pathname) || url.pathname.slice(-1) === '/';
  if (isPage) {                                             // الصفحات والإعدادات: الأحدث أولاً، والكاش عند انقطاع النت
    // المفتاح بدون ?t=... عشان الكاش ما يكبرش ويلاقي النسخة القديمة وقت انقطاع النت
    var key = url.origin + url.pathname;
    e.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {                                // ما نخزّنش ردود الخطأ (404 وغيرها)
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(key, copy); });
        }
        return res;
      }).catch(function () { return caches.match(key); })
    );
    return;
  }
  e.respondWith(caches.match(req).then(function (hit) {
    return hit || fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    });
  }));
});
