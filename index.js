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
  return { updated: want, ok: okCount };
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
  if (!force && !usdOpen(now)) return { skipped: true };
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
  await env.PRICES.put('banks', JSON.stringify({
    source: 'daleelak', creditUrl: 'https://getdaleelak.com/',
    updatedAt: feedUpdated || nowIso, fetchedAt: nowIso, dayKey: today, dayOpen, currenciesMeta: meta, banks,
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method === 'GET' && url.pathname === '/market.json') return serve(request, ctx, env, 'market');
    if (request.method === 'GET' && url.pathname === '/bank-rates.json') return serve(request, ctx, env, 'banks');

    // تحديث يدوي من لوحة التحكم (POST). المسارات: /refresh/market و /refresh/rates (أو /refresh/banks) و /refresh و /admin/trigger
    // الصلاحية: Authorization: Bearer <ADMIN_TOKEN> أو X-Admin-Token. وممكن ?kind=market|banks أو {"scope":"market|banks|all"} في الجسم.
    const manual = /^\/(refresh(\/(market|rates|banks))?|admin\/trigger)$/.exec(url.pathname);
    if (request.method === 'POST' && manual) {
      const auth = request.headers.get('Authorization') || '';
      const tok = request.headers.get('X-Admin-Token') || '';
      const okAuth = env.ADMIN_TOKEN && (auth === 'Bearer ' + env.ADMIN_TOKEN || tok === env.ADMIN_TOKEN);
      if (!okAuth) return json({ ok: false, error: 'unauthorized' }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) { body = {}; }
      let kind = manual[3] || url.searchParams.get('kind') || (body && body.scope) || 'all';
      if (kind === 'rates') kind = 'banks';
      if (!['market', 'banks', 'all'].includes(kind)) return json({ ok: false, error: 'scope must be market, banks or all' }, 400);
      try {
        const out = {};
        if (kind === 'market' || kind === 'all') out.market = await updateMarket(env, true);
        if (kind === 'banks' || kind === 'all') out.banks = await updateBanks(env, true);
        for (const n of ['/market', '/market.json', '/banks', '/bank-rates.json'])
          await caches.default.delete(new Request(new URL(n, request.url).toString()));
        return json({ ok: true, message: 'تم التحديث (' + kind + ')', ...out });
      } catch (e) { return json({ ok: false, error: String(e.message || e) }, 502); }
    }
    return json({ ok: true, service: 'dahabi-prices' });
  },

  async scheduled(event, env, ctx) {
    const at = new Date(event.scheduledTime);
    const minute = at.getUTCMinutes();
    const jobs = [updateMarket(env, false, at).catch(e => console.log('market error', e.message))];
    if (minute % 30 < 15) jobs.push(updateBanks(env, false, at).catch(e => console.log('banks error', e.message)));
    ctx.waitUntil(Promise.all(jobs));
  },
};
