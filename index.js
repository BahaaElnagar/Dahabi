// Worker: ذهبي — يجيب الأسعار بالـ cron ويخزنها في KV ويرد للتطبيق من الـ cache.
// Secrets: TWELVE_KEY (إجباري)، ADMIN_TOKEN (للتحديث اليدوي)، DALEELAK_FEED_URL (اختياري)
const TD = 'https://api.twelvedata.com/price';
const DEFAULT_FEED = 'https://getdaleelak.com/api/v1/feed.json';
const CACHE_SECONDS = 60;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Admin-Token',
  'Access-Control-Max-Age': '86400',
};

// ---------- أوقات التشغيل ----------
function parts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  const wd = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[o.weekday];
  return { wd, m: parseInt(o.hour, 10) * 60 + parseInt(o.minute, 10) };
}
function metalsOpen(now) {
  const { wd, m } = parts(now, 'America/New_York');
  if (wd === 5) return false;
  if (wd === 6 && m < 18 * 60) return false;
  if (wd === 4 && m >= 17 * 60) return false;
  if (m >= 17 * 60 && m < 18 * 60) return false;
  return true;
}
function usdOpen(now) {
  const { wd, m } = parts(now, 'Africa/Cairo');
  if (wd === 4 || wd === 5) return false;       // الجمعة والسبت
  return m >= 7 * 60 && m <= 16 * 60;
}

// أسعار البنوك (دليلك): الأحد–الخميس 07:00–19:00 بتوقيت القاهرة
function banksOpen(now) {
  const { wd, m } = parts(now, 'Africa/Cairo');
  if (wd === 4 || wd === 5) return false;
  return m >= 7 * 60 && m <= 19 * 60;
}

// ---------- جلب الأسعار ----------
async function getJson(url, ms = 20000) {
  const r = await fetch(url, { headers: { 'User-Agent': 'dahabi-worker', Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function twelve(symbols, key) {
  const j = await getJson(`${TD}?symbol=${encodeURIComponent(symbols.join(','))}&apikey=${key}`, 25000);
  const data = symbols.length === 1 ? { [symbols[0]]: j } : j;
  const out = {};
  for (const s of symbols) {
    const p = parseFloat((data[s] || {}).price);
    out[s] = p > 0 ? [p, null] : [null, (data[s] || {}).message || 'رد غير متوقع'];
  }
  return out;
}
async function goldApi(sym) {
  const p = parseFloat((await getJson('https://api.gold-api.com/price/' + sym)).price);
  if (!(p > 0)) throw new Error('سعر غير منطقي');
  return p;
}

async function updateMarket(env, force, now = new Date()) {
  const want = [];
  if (force || metalsOpen(now)) want.push('xau', 'xag');
  if (force || usdOpen(now)) want.push('usdEgp');
  if (!want.length) return { skipped: true };
  if (!env.TWELVE_KEY) throw new Error('TWELVE_KEY غير مضبوط');

  const old = (await env.PRICES.get('market', 'json')) || {};
  const data = {};
  for (const k of ['xau', 'xag', 'usdEgp']) if (old[k]) data[k] = old[k];
  const stamp = now.toISOString().slice(0, 16) + 'Z';

  const res = {};
  const td = [];
  if (want.includes('xau')) td.push('XAU/USD');
  if (want.includes('usdEgp')) td.push('USD/EGP');
  if (td.length) {
    try { Object.assign(res, await twelve(td, env.TWELVE_KEY)); }
    catch (e) { for (const s of td) res[s] = [null, String(e.message || e)]; }
  }
  if (want.includes('xag')) {
    try { res['XAG/USD'] = [await goldApi('XAG'), null]; }
    catch (e) { res['XAG/USD'] = [null, 'gold-api: ' + e.message]; }
  }
  const sym = { xau: 'XAU/USD', xag: 'XAG/USD', usdEgp: 'USD/EGP' };
  let okCount = 0;
  for (const k of want) {
    const [price] = res[sym[k]] || [null];
    const prev = data[k] || {};
    let next;
    if (price == null) next = { ...prev, ok: false };
    else {
      okCount++;
      next = prev.price === price ? { ...prev, ok: true, checked: stamp } : { price, at: stamp, checked: stamp, ok: true };
      if (k === 'xag') next.source = 'gold-api';
    }
    data[k] = next;
  }
  await env.PRICES.put('market', JSON.stringify({ fetchedAt: stamp, ...data }));
  if (okCount) await recordHistory(env, data, now).catch(e => console.log('history error', e.message));
  return { updated: want, ok: okCount };
}

// ---------- سجل الأيام الماضية (history) ----------
const HISTORY_DAYS = 400;
const cairoDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
function trimHistory(days) {
  const keys = Object.keys(days).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - HISTORY_DAYS))) delete days[k];
  return days;
}
async function recordHistory(env, data, now) {
  const hist = (await env.PRICES.get('history', 'json')) || { days: {} };
  const days = hist.days && typeof hist.days === 'object' ? hist.days : {};
  const day = cairoDay(now);
  const cur = { ...(days[day] || {}) };
  const set = (k, v) => { if (typeof v === 'number' && v > 0) cur[k] = +v.toFixed(4); };
  set('xau', data.xau && data.xau.price);
  set('xag', data.xag && data.xag.price);
  set('usd', data.usdEgp && data.usdEgp.price);
  if (JSON.stringify(cur) === JSON.stringify(days[day] || {})) return;
  days[day] = cur;
  await env.PRICES.put('history', JSON.stringify({ updatedAt: now.toISOString().slice(0, 16) + 'Z', days: trimHistory(days) }));
}
// تعبئة التاريخ القديم مرة واحدة من Twelve Data (الأيام الموجودة مسبقًا لا تُستبدل)
async function backfillHistory(env, count = 365) {
  if (!env.TWELVE_KEY) throw new Error('TWELVE_KEY غير مضبوط');
  const n = Math.min(Math.max(parseInt(count, 10) || 365, 5), 400);
  const map = { 'XAU/USD': 'xau', 'XAG/USD': 'xag', 'USD/EGP': 'usd' };
  const hist = (await env.PRICES.get('history', 'json')) || { days: {} };
  const days = hist.days && typeof hist.days === 'object' ? hist.days : {};
  const report = {};
  for (const [sym, key] of Object.entries(map)) {
    try {
      const j = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(sym)}&interval=1day&outputsize=${n}&apikey=${env.TWELVE_KEY}`, 30000);
      if (!Array.isArray(j.values)) throw new Error(j.message || 'رد غير متوقع');
      let added = 0;
      for (const v of j.values) {
        const d = String(v.datetime || '').slice(0, 10), c = parseFloat(v.close);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !(c > 0)) continue;
        const e = (days[d] ||= {});
        if (e[key] == null) { e[key] = +c.toFixed(4); added++; }
      }
      report[key] = { ok: true, added };
    } catch (e) { report[key] = { ok: false, error: String(e.message || e) }; }
  }
  // الفضة: لو الخطة رفضت XAG/USD، نستنتجها من نسبة الذهب/الفضة (XAU/XAG) وسعر الذهب المحفوظ لنفس اليوم
  if (report.xag && !report.xag.ok) {
    const first = report.xag.error;
    try {
      const j = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent('XAU/XAG')}&interval=1day&outputsize=${n}&apikey=${env.TWELVE_KEY}`, 30000);
      if (!Array.isArray(j.values)) throw new Error(j.message || 'رد غير متوقع');
      let added = 0;
      for (const v of j.values) {
        const d = String(v.datetime || '').slice(0, 10), ratio = parseFloat(v.close), e = days[d];
        if (!e || !(ratio > 0) || !(e.xau > 0) || e.xag != null) continue;
        e.xag = +(e.xau / ratio).toFixed(4); added++;
      }
      report.xag = { ok: true, added, via: 'XAU/XAG (محسوبة من نسبة الذهب للفضة)' };
    } catch (e2) { report.xag = { ok: false, error: first + ' | XAU/XAG: ' + String(e2.message || e2) }; }
  }
  await env.PRICES.put('history', JSON.stringify({ updatedAt: new Date().toISOString().slice(0, 16) + 'Z', days: trimHistory(days) }));
  return { days: Object.keys(days).length, report };
}

// ---------- سبائك وعملات الشركات (مصنعية وكاش باك) ----------
const BULLION_COMPANIES = ['btc', 'salima', 'swiss', 'sam', 'goldera', 'gala', 'mb', 'ajyal'];
const BULLION_KINDS = ['bars', 'coins'];
const okNum = v => typeof v === 'number' && isFinite(v) && v >= 0 && v < 1e5;
// يقبل { companies: { id: { bars|coins: { "<الوزن>"|"def": { m, c } } } } } ويرجّع نسخة نظيفة
function cleanBullion(src) {
  const out = {};
  const cs = src && typeof src.companies === 'object' && src.companies ? src.companies : {};
  for (const id of BULLION_COMPANIES) {
    const co = cs[id]; if (!co || typeof co !== 'object') continue;
    for (const kind of BULLION_KINDS) {
      const tbl = co[kind]; if (!tbl || typeof tbl !== 'object') continue;
      for (const [w, v] of Object.entries(tbl)) {
        if (!(w === 'def' || /^\d{1,4}(\.\d{1,2})?$/.test(w)) || !v || typeof v !== 'object') continue;
        const e = {};
        if (okNum(v.m)) e.m = +v.m;
        if (okNum(v.c)) e.c = +v.c;
        if (Object.keys(e).length) (((out[id] ||= {})[kind] ||= {})[w] = e);
      }
    }
  }
  return out;
}
// المصدر الخارجي (اختياري): BULLION_FEED_URL يشير لـ JSON بنفس الشكل أعلاه ومصرّح باستخدامه. لو غير مضبوط لا يحدث أي سحب.
async function updateBullion(env) {
  const url = (env.BULLION_FEED_URL || '').trim();
  if (!url) return { skipped: true, reason: 'BULLION_FEED_URL غير مضبوط' };
  const j = await getJson(url, 25000);
  const companies = cleanBullion(j);
  if (!Object.keys(companies).length) throw new Error('المصدر لا يحتوي بيانات صالحة');
  await env.PRICES.put('bullion:feed', JSON.stringify({ fetchedAt: new Date().toISOString().slice(0, 16) + 'Z', companies }));
  return { companies: Object.keys(companies).length };
}
// الرد العام: المصدر الخارجي (إن وُجد) ثم القيم اليدوية فوقه
async function bullionPublic(env) {
  const man = (await env.PRICES.get('store:bullion', 'json')) || {};
  const feed = (await env.PRICES.get('bullion:feed', 'json')) || {};
  const m = cleanBullion(man.data || {}), f = cleanBullion(feed);
  const merged = {};
  for (const layer of [f, m]) {
    for (const [id, co] of Object.entries(layer)) for (const [kind, tbl] of Object.entries(co)) for (const [w, v] of Object.entries(tbl)) {
      const t = (((merged[id] ||= {})[kind] ||= {}));
      t[w] = { ...(t[w] || {}), ...v };
    }
  }
  const manAt = man.data && man.data.updatedAt, feedAt = feed.fetchedAt;
  return { updatedAt: [manAt, feedAt].filter(Boolean).sort().pop() || null, sources: { manual: manAt || null, feed: feedAt || null }, companies: merged };
}

// ---------- البنوك (دليلك) ----------
const sanePrice = v => typeof v === 'number' && v > 0 && v < 1e6;
function sanePair(b, s) {
  const hb = sanePrice(b), hs = sanePrice(s);
  if (!hb && !hs) return false;
  if (hb && hs && Math.max(b, s) / Math.min(b, s) > 2.5) return false;
  return true;
}
const BANK_RULES = [
  [['(nbe)', 'national bank of egypt', 'الأهلي المصري'], 'nbe'],
  [['(bm)', 'banque misr', 'بنك مصر'], 'banquemisr'],
  [['(alexbank)', 'bank of alexandria', 'بنك الإسكندرية'], 'alexbank'],
  [['(cib)', 'commercial international bank', 'التجاري الدولي'], 'cib'],
  [['(adib)', 'abu dhabi islamic bank', 'أبوظبي الإسلامي', 'أبو ظبي الإسلامي'], 'adib'],
  [['qnb', 'قطر الوطني'], 'qnb'],
  [['(bdc)', 'banque du caire', 'بنك القاهرة'], 'bdc'],
  [['hsbc', 'اتش اس بي سي'], 'hsbc'],
  [['(aaib)', 'arab african', 'العربي الأفريقي'], 'aaib'],
  [['(ca)', 'credit agricole', 'كريدي أجريكول'], 'ca'],
  [['(adcb)', 'abu dhabi commercial', 'أبوظبي التجاري'], 'adcb'],
  [['(abk)', 'al ahli bank of kuwait', 'الأهلي الكويتي'], 'abk'],
  [['al baraka', 'البركة'], 'albaraka'],
  [['(aib)', 'arab international bank', 'المصرف العربي'], 'aib'],
  [['(nxt)', 'bank nxt', 'بنك نكست'], 'nxt'],
  [['eg bank', 'المصري الخليجي'], 'egbank'],
  [['faisal', 'بنك فيصل'], 'faisal'],
  [['(hdb)', 'housing and development', 'التعمير والإسكان'], 'hdb'],
  [['(idb)', 'industrial development', 'التنمية الصناعية'], 'idb'],
  [['(nbk)', 'national bank of kuwait', 'الكويت الوطني'], 'nbk'],
  [['saib', 'الشركة المصرفية'], 'saib'],
  [['(scb)', 'suez canal bank', 'قناة السويس'], 'scb'],
  [['(ub)', 'united bank', 'المصرف المتحد'], 'ub'],
  [['kfh', 'بيت التمويل الكويتي'], 'kfh'],
  [['(ealb)', 'arab land bank', 'العقاري المصري'], 'ealb'],
  [['fabmisr', 'first abu dhabi', 'أبوظبي الأول'], 'fabmisr'],
];
function slugify(raw) {
  const s = String(raw || '').toLowerCase();
  for (const [needles, slug] of BANK_RULES) if (needles.some(n => s.includes(n))) return slug;
  return s.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'bank_item';
}
function isoMin(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? String(v) : d.toISOString().slice(0, 16) + 'Z';
}

async function updateBanks(env, force, now = new Date()) {
  if (!force && !banksOpen(now)) return { skipped: true };
  const feed = await getJson((env.DALEELAK_FEED_URL || DEFAULT_FEED).trim(), 30000);
  const nowIso = now.toISOString().slice(0, 16) + 'Z';
  const feedUpdated = isoMin(feed.generatedAt);
  const banks = {}, meta = {};
  for (const item of feed.assets || []) {
    if (!item || item.category !== 'currencies') continue;
    const id = String(item.id || '').toUpperCase();
    if (!id.endsWith('-EGP')) continue;
    const code = id.slice(0, -4).trim();
    if (!code || code === 'EGP' || !/^[A-Z]{2,6}$/.test(code)) continue;
    const ar = String(item.nameAr || item.titleAr || item.name || '').trim();
    if (ar) meta[code] = ar;
    const ts = isoMin(item.observedAt) || feedUpdated || nowIso;
    const b = item.benchmark;
    if (b && typeof b === 'object' && sanePair(b.buy, b.sell)) {
      const e = (banks.cbe ||= { name: 'البنك المركزي المصري', updated: ts, ok: true, rates: {} });
      e.rates[code] = [sanePrice(b.buy) ? +b.buy : null, sanePrice(b.sell) ? +b.sell : null];
      e.updated = ts; e.ok = true;
    }
    for (const sl of item.sellers || []) {
      if (!sl || typeof sl !== 'object') continue;
      const slug = slugify(sl.sellerAr || sl.seller || '');
      if (slug === 'parallel' || !sanePair(sl.buy, sl.sell)) continue;
      const e = (banks[slug] ||= { name: sl.sellerAr || sl.seller || slug, updated: ts, ok: true, rates: {} });
      e.rates[code] = [sanePrice(sl.buy) ? +sl.buy : null, sanePrice(sl.sell) ? +sl.sell : null];
      e.updated = ts; e.ok = true;
    }
  }
  if (!Object.values(banks).some(b => b.rates && b.rates.USD)) throw new Error('لا توجد أسعار صالحة في رد دليلك');
  // سعر افتتاح اليوم (بتوقيت القاهرة) لحساب نسبة التغيّر في التطبيق
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(now);
  const prev = (await env.PRICES.get('banks', 'json')) || {};
  const prevOpen = prev.dayKey === today && prev.dayOpen && typeof prev.dayOpen === 'object' ? prev.dayOpen : {};
  const dayOpen = {};
  for (const [slug, info] of Object.entries(banks)) {
    dayOpen[slug] = {};
    for (const [code, pair] of Object.entries(info.rates || {})) {
      const now_ = Array.isArray(pair) && sanePrice(pair[1]) ? pair[1] : null;
      if (now_ == null) continue;
      const kept = prevOpen[slug] && prevOpen[slug][code];
      const oldPair = prev.banks && prev.banks[slug] && prev.banks[slug].rates && prev.banks[slug].rates[code];
      const oldSell = Array.isArray(oldPair) && sanePrice(oldPair[1]) ? oldPair[1] : null;
      dayOpen[slug][code] = sanePrice(kept) ? kept : (oldSell != null ? oldSell : now_);
    }
  }
  // إغلاق اليوم السابق (آخر سعر بيع متخزّن قبل بداية اليوم الجديد بتوقيت القاهرة) = مرجع الأسهم الخضراء والحمراء
  let prevClose = {};
  if (prev.dayKey === today) {
    if (prev.prevClose && typeof prev.prevClose === 'object') prevClose = prev.prevClose;
  } else if (prev.banks && typeof prev.banks === 'object') {
    for (const [slug, info] of Object.entries(prev.banks)) {
      for (const [code, pair] of Object.entries((info && info.rates) || {})) {
        if (Array.isArray(pair) && sanePrice(pair[1])) (prevClose[slug] ||= {})[code] = pair[1];
      }
    }
  }
  await env.PRICES.put('banks', JSON.stringify({
    source: 'daleelak', creditUrl: 'https://getdaleelak.com/',
    updatedAt: feedUpdated || nowIso, fetchedAt: nowIso, dayKey: today, dayOpen, prevClose, currenciesMeta: meta, banks,
  }));
  return { banks: Object.keys(banks).length };
}

// ---------- الرد على الزوار ----------
async function serve(request, ctx, env, key) {
  const cache = caches.default;
  const cacheKey = new Request(new URL('/' + key, request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return withCors(hit);
  const body = await env.PRICES.get(key);
  if (!body) return new Response('{"error":"no data yet"}', { status: 503, headers: { ...CORS, 'Content-Type': 'application/json' } });
  const resp = new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` } });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return withCors(resp);
}
function withCors(resp) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

function isAdmin(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const auth = request.headers.get('Authorization') || '';
  const tok = request.headers.get('X-Admin-Token') || '';
  return auth === 'Bearer ' + env.ADMIN_TOKEN || tok === env.ADMIN_TOKEN;
}
async function readStore(env, name) {
  const v = await env.PRICES.get('store:' + name, 'json');
  return v && typeof v === 'object' ? { rev: Number(v.rev) || 0, data: v.data || {} } : { rev: 0, data: {} };
}
async function serveStore(request, ctx, env, name) {
  const cache = caches.default;
  const cacheKey = new Request(new URL('/' + name + '.json', request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return withCors(hit);
  const st = await readStore(env, name);
  if (st.rev === 0) return json({ ok: false, error: 'empty' }, 404);
  const resp = new Response(JSON.stringify(st.data), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' } });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return withCors(resp);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method === 'GET' && url.pathname === '/market.json') return serve(request, ctx, env, 'market');
    if (request.method === 'GET' && url.pathname === '/bank-rates.json') return serve(request, ctx, env, 'banks');
    if (request.method === 'GET' && url.pathname === '/history.json') return serve(request, ctx, env, 'history');
    if (request.method === 'GET' && url.pathname === '/bullion.json') {
      const cache = caches.default, ck = new Request(new URL('/bullion.json', request.url).toString());
      const hit = await cache.match(ck);
      if (hit) return withCors(hit);
      const resp = new Response(JSON.stringify(await bullionPublic(env)), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` } });
      ctx.waitUntil(cache.put(ck, resp.clone()));
      return withCors(resp);
    }
    if (request.method === 'POST' && url.pathname === '/admin/backfill') {
      if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
      let b = {};
      try { b = await request.json(); } catch (e) { /* body اختياري */ }
      try { return json({ ok: true, ...(await backfillHistory(env, b && b.count)) }); }
      catch (e) { return json({ ok: false, error: String(e.message || e) }, 500); }
    }

    // ---------- الإعدادات والأخبار (config.json / news.json) داخل KV ----------
    const STORES = { '/config.json': 'config', '/news.json': 'news', '/admin/config': 'config', '/admin/news': 'news', '/admin/bullion': 'bullion' };
    const storeName = STORES[url.pathname];
    if (storeName && request.method === 'GET' && url.pathname.startsWith('/admin/')) {
      if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
      const st = await readStore(env, storeName);
      return json({ ok: true, rev: st.rev, data: st.data, empty: st.rev === 0 });
    }
    if (storeName && request.method === 'GET') return serveStore(request, ctx, env, storeName);
    if (storeName && request.method === 'POST' && url.pathname.startsWith('/admin/')) {
      if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
      const data = body && body.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ ok: false, error: 'data must be an object' }, 400);
      if (storeName === 'news' && !Array.isArray(data.items)) return json({ ok: false, error: 'news needs items array' }, 400);
      if (storeName === 'bullion' && (!data.companies || typeof data.companies !== 'object')) return json({ ok: false, error: 'bullion needs companies object' }, 400);
      const text = JSON.stringify(data);
      if (text.length > 400000) return json({ ok: false, error: 'too large' }, 413);
      const cur = await readStore(env, storeName);
      if (Number(body.rev) !== cur.rev) return json({ ok: false, error: 'conflict', rev: cur.rev }, 409);
      const rev = cur.rev + 1;
      await env.PRICES.put('store:' + storeName, JSON.stringify({ rev, data }));
      await caches.default.delete(new Request(new URL('/' + storeName + '.json', request.url).toString()));
      return json({ ok: true, rev });
    }

    // ---------- إرسال تنبيه (OneSignal) ----------
    if (request.method === 'POST' && url.pathname === '/admin/notify') {
      if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
      if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_API_KEY) return json({ ok: false, error: 'ONESIGNAL_APP_ID أو ONESIGNAL_API_KEY غير مضبوطين في Secrets' }, 500);
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
      const title = String(b.title || '').trim(), msg = String(b.message || '').trim(), link = String(b.url || '').trim();
      if (!title || !msg) return json({ ok: false, error: 'العنوان والنص مطلوبين' }, 400);
      if (title.length > 80 || msg.length > 300) return json({ ok: false, error: 'العنوان أو النص أطول من المسموح' }, 400);
      if (link && !/^https?:\/\//i.test(link)) return json({ ok: false, error: 'الرابط لازم يبدأ بـ https://' }, 400);
      const last = Number(await env.PRICES.get('notify:last')) || 0;
      if (Date.now() - last < 30000) return json({ ok: false, error: 'استنى 30 ثانية قبل تنبيه تاني' }, 429);
      await env.PRICES.put('notify:last', String(Date.now()), { expirationTtl: 120 });
      const payload = {
        app_id: env.ONESIGNAL_APP_ID, target_channel: 'push', included_segments: ['Subscribed Users'],
        headings: { en: title, ar: title }, contents: { en: msg, ar: msg },
      };
      if (link) payload.url = link;
      try {
        const r = await fetch('https://api.onesignal.com/notifications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: 'Key ' + env.ONESIGNAL_API_KEY },
          body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
        });
        const res = await r.json().catch(() => ({}));
        if (!r.ok || res.errors) return json({ ok: false, error: 'OneSignal: ' + JSON.stringify(res.errors || res).slice(0, 300) }, 502);
        return json({ ok: true, id: res.id || null, recipients: res.recipients ?? null });
      } catch (e) { return json({ ok: false, error: 'فشل الاتصال بـ OneSignal: ' + (e.message || e) }, 502); }
    }

    // تحديث يدوي من لوحة التحكم (POST). المسارات: /refresh/market و /refresh/rates (أو /refresh/banks) و /refresh و /admin/trigger
    // الصلاحية: Authorization: Bearer <ADMIN_TOKEN> أو X-Admin-Token. وممكن ?kind=market|banks أو {"scope":"market|banks|all"} في الجسم.
    const manual = /^\/(refresh(\/(market|rates|banks|bullion))?|admin\/trigger)$/.exec(url.pathname);
    if (request.method === 'POST' && manual) {
      if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) { body = {}; }
      let kind = manual[3] || url.searchParams.get('kind') || (body && body.scope) || 'all';
      if (kind === 'rates') kind = 'banks';
      if (!['market', 'banks', 'bullion', 'all'].includes(kind)) return json({ ok: false, error: 'scope must be market, banks or all' }, 400);
      try {
        const out = {};
        if (kind === 'market' || kind === 'all') out.market = await updateMarket(env, true);
        if (kind === 'banks' || kind === 'all') out.banks = await updateBanks(env, true);
        if (kind === 'bullion') { out.bullion = await updateBullion(env); await caches.default.delete(new Request(new URL('/bullion.json', request.url).toString())); }
        for (const n of ['/market', '/market.json', '/banks', '/bank-rates.json'])
          await caches.default.delete(new Request(new URL(n, request.url).toString()));
        return json({ ok: true, message: 'تم التحديث (' + kind + ')', ...out });
      } catch (e) { return json({ ok: false, error: String(e.message || e) }, 502); }
    }
    if (request.method === 'GET' && url.pathname === '/') return json({ ok: true, service: 'dahabi-prices' });
    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    const at = new Date(event.scheduledTime);
    const jobs = [updateMarket(env, false, at).catch(e => console.log('market error', e.message))];
    jobs.push(updateBanks(env, false, at).catch(e => console.log('banks error', e.message)));
    if (env.BULLION_FEED_URL && at.getUTCMinutes() % 30 < 15) jobs.push(updateBullion(env).catch(e => console.log('bullion error', e.message)));
    ctx.waitUntil(Promise.all(jobs));
  },
};
