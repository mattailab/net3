/* Netflix Browse reader 1.4.2. Runs on the NAS beside a Chromium that you have signed in to Netflix yourself.
   It reads your own rows and searches, keeps the lists on disk, and hands them to the Fire Stick. It never plays
   anything, never sees your password, and only opens a page when something is due. */
'use strict';
const http = require('http'), fs = require('fs');
const DATA = process.env.DATA || '/data', PORT = +process.env.PORT || 8704, SITE = process.env.SITE || 'https://www.netflix.com';
const CHROME = process.env.CHROME || 'http://127.0.0.1:9222', MIN = 60000;
const TOP = +process.env.TOP_MINUTES || 30, FULL = (+process.env.FULL_HOURS || 12) * 60, MOST = 150;
// Full reads are heavy, so they only start at night and have limits. NIGHT=0-24 lets them start at any time.
const NIGHT = (process.env.NIGHT || '3-6').split('-').map(Number), LIMIT = (+process.env.FULL_MINUTES || 20) * MIN, HEAP = (+process.env.HEAP_MB || 700) * 1048576;
const hour = () => +new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: process.env.TZ || 'Europe/London' }).format(new Date());
const night = () => { const h = hour(), [a, b] = NIGHT; return a <= b ? h >= a && h < b : h >= a || h < b; };
const GONE = (+process.env.GONE_DAYS || 3) * 1440 * MIN;   // rows Netflix has not shown for this long are cleared out
const SECTIONS = ['/browse', '/latest', '/browse/genre/83', '/browse/genre/34399', '/browse/my-list'];
fs.mkdirSync(DATA, { recursive: true });
const FILE = DATA + '/rows.json';
let saved = {}, need = '', profile = process.env.PROFILE || '', trouble = '', now = '';
try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); saved = j.saved || {}; profile = profile || j.profile || ''; if (j.how !== 2) for (const p in saved) saved[p].full = 0; } catch (e) {}
function keep() { fs.writeFileSync(FILE + '.part', JSON.stringify({ how: 2, saved, profile })); fs.renameSync(FILE + '.part', FILE); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const log = t => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), t);

// ---- One browser tab, opened for a job and closed after it ----
const mine = new Set();                                  // the tabs this has open just now
async function tab(url, work) {
  const r = await fetch(CHROME + '/json/new?about:blank', { method: 'PUT', signal: AbortSignal.timeout(40000) });
  if (!r.ok) throw new Error('browser said ' + r.status);
  const t = await r.json(); mine.add(t.id);
  const ws = new WebSocket(t.webSocketDebuggerUrl), open = new Map();
  let n = 0;
  await new Promise((y, x) => { ws.onopen = y; ws.onerror = () => x(new Error('could not reach the tab')); });
  ws.onmessage = e => { const m = JSON.parse(e.data), p = open.get(m.id); if (p) { open.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); } };
  ws.onclose = () => { for (const p of open.values()) p[1](new Error('the tab closed')); open.clear(); };
  const send = (method, params) => new Promise((y, x) => {
    const id = ++n; open.set(id, [y, x]); ws.send(JSON.stringify({ id, method, params: params || {} }));
    setTimeout(() => { if (open.delete(id)) x(new Error(method + ' took too long')); }, 30000).unref();
  });
  const run = async code => { const v = await send('Runtime.evaluate', { expression: code, returnByValue: true }); return v.exceptionDetails ? null : v.result.value; };
  try {
    await send('Page.enable'); await send('Network.enable', { maxTotalBufferSize: 1e6, maxResourceBufferSize: 1e5 });
    await send('Network.setBlockedURLs', { urls: ['*.nflxso.net/*', '*.nflxvideo.net/*', '*://logs.netflix.com/*'] });   // lists only: no pictures or trailers
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await send('Page.navigate', { url });
    return await work(run, send);
  } finally {
    ws.close();
    await shut(t.id); setTimeout(() => mine.delete(t.id), 20000).unref();   // it can linger in the list for a moment
  }
}
const shut = id => fetch(CHROME + '/json/close/' + id, { signal: AbortSignal.timeout(10000) }).catch(() => {});
/** Closes pages left open by an earlier run. One page of the window's own stays: blank while all is well, and at
    Netflix when you need to sign in or choose a profile. */
let asked = false, keeper = '', sweeping = false;
async function sweep() {
  if (sweeping) return; sweeping = true;
  try {
    const all = (await (await fetch(CHROME + '/json/list', { signal: AbortSignal.timeout(20000) })).json()).filter(t => t.type === 'page' && !mine.has(t.id));
    if (!all.length) return;
    const keep = all.find(t => t.id === keeper) || all[all.length - 1];      // the list is newest first: the oldest is the window's own
    keeper = keep.id;                                                        // never closed, as closing the last page would close the browser
    let n = 0;
    for (const t of all) if (t !== keep) { await shut(t.id); n++; }
    if (n) log(`closed ${n} old page${n > 1 ? 's' : ''}`);
    const to = need && !asked ? SITE + '/browse' : !need && sure && keep && keep.url !== 'about:blank' ? 'about:blank' : '';
    if (!need) asked = false;
    if (!to || !keep) return;
    if (need) asked = true;
    const ws = new WebSocket(keep.webSocketDebuggerUrl);
    await new Promise((y, x) => { ws.onopen = y; ws.onerror = x; setTimeout(x, 8000); });
    ws.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: to } })); await wait(500);
    if (need) { ws.send(JSON.stringify({ id: 2, method: 'Page.bringToFront' })); await wait(300); }
    ws.close();
  } catch (e) {} finally { sweeping = false; }
}
let sure = false;                                        // Netflix has shown us your rows since we started

// ---- This function runs inside Netflix's page, once per step ----
function inPage(cfg) {
  const S = window.__reader || (window.__reader = { order: [], by: {}, t0: Date.now(), tall: 0, still: 0, scrolled: 0, idle: 0, seen: -1, same: 0 });
  const CARDS = 'a[data-uia="standard-card"],a[data-uia="progress-card"],a[data-uia="ranked-card"]', age = Date.now() - S.t0;
  const out = state => ({ state, rows: S.order.length, items: S.order.reduce((a, r) => a + r.items.length, 0) });
  if (/\/(login|signup|logout|clearcookies)/i.test(location.pathname)) return out('signin');
  const take = (title, el, links, next) => {
    title = (title || '').trim(); if (!title || !links.length) return;
    let r = S.by[title]; if (!r) { r = S.by[title] = { title, items: [], ids: {}, dry: 0, last: 0, had: 0 }; S.order.push(r); }
    r.el = el; r.next = next;
    for (const a of links) {
      const m = (a.getAttribute('href') || '').match(/(?:\/watch\/|\/title\/|[?&]jbv=)(\d+)/), img = a.querySelector('img');
      const name = (a.getAttribute('aria-label') || (img && img.alt) || '').trim();
      if (m && name && !r.ids[m[1]]) { r.ids[m[1]] = 1; r.items.push([m[1], name]); }
    }
  };
  if (cfg.path === '/search') take('Results for \u201c' + cfg.q + '\u201d', null, document.querySelectorAll(CARDS));
  else {
    document.querySelectorAll('[data-uia^="carousel-row-section"]').forEach(s => { const h = s.querySelector('h2'); if (h) take(h.textContent, s, s.querySelectorAll(CARDS), '[data-uia="carousel-hawkins-right-button"]'); });
    document.querySelectorAll('.lolomoRow').forEach(s => { const h = s.querySelector('.rowTitle,.row-header-title,h2'); if (h) take(h.textContent, s, s.querySelectorAll('.slider-item a[href]'), '.handleNext'); });
    if (/my-list/.test(cfg.path)) take('My List', null, [...document.querySelectorAll(CARDS)].filter(a => !a.closest('[data-uia^="carousel-row-section"]')));
  }
  if (!S.order.length) {
    const tiles = [...document.querySelectorAll('[data-uia^="profile-selector+tile"],.list-profiles .profile')];
    if (tiles.length) {
      const want = (cfg.profile || '').trim().toLowerCase();
      const mine = want && tiles.find(t => t.textContent.trim().toLowerCase() === want || (t.getAttribute('aria-label') || '').toLowerCase().includes(want));
      if (!mine) return out('profile');
      if (!S.chose) { S.chose = 1; (mine.matches('a,button') ? mine : mine.querySelector('a,button') || mine).click(); }
      return out(age > 25000 ? 'profile' : 'wait');
    }
    return out(age > (cfg.path === '/search' ? 15000 : 40000) ? 'nothing' : 'wait');
  }
  document.querySelectorAll('video').forEach(v => v.pause());
  if (cfg.path === '/search') { const n = S.order[0].items.length; S.same = n === S.seen ? S.same + 1 : 0; S.seen = n; return out(S.same > 2 ? 'done' : 'work'); }
  if (!cfg.full) return out(age > 4500 && (S.order.length > 4 || age > 12000) ? 'done' : 'work');
  if (age > cfg.limit || (performance.memory && performance.memory.usedJSHeapSize > cfg.heap)) return out('done');   // enough: keep what there is
  const e = document.scrollingElement, now = Date.now();
  // First down the page, until nothing more has come for a good while. Netflix only notices movement, so at the end
  // go up a little and back.
  if (!S.low) {
    if (e.scrollHeight !== S.tall || S.order.length !== S.rows) { S.tall = e.scrollHeight; S.rows = S.order.length; S.grew = now; }
    if (now - S.grew > (cfg.path === '/browse' && S.order.length < 30 ? 40000 : 15000)) S.low = 1;
    else if (now - S.scrolled > 1500) {
      S.scrolled = now;
      if (scrollY + innerHeight >= S.tall - 40) { scrollTo(0, Math.max(0, S.tall - innerHeight * 2.5)); setTimeout(() => scrollTo(0, e.scrollHeight), 150); } else scrollTo(0, S.tall);
    }
    return out('down');
  }
  // Then along the rows from the top, four at a time. A row is finished when it is long enough, or when plenty of
  // presses over plenty of time have brought nothing new. A slow computer needs both.
  let busy = 0, first = null;
  for (const r of S.order) {
    if (busy >= 4) break;
    if (!r.next || r.over || r.items.length >= cfg.most) continue;
    if (!r.began) { r.began = r.grew = now; r.had = r.items.length; }
    if (r.items.length > r.had) { r.had = r.items.length; r.grew = now; r.dry = 0; }
    if (r.dry > 7 && now - r.grew > 15000) { r.over = 1; continue; }
    busy++; first = first || r;
    if (now - r.last < 900 + Math.min(r.dry, 4) * 500) continue;
    r.last = now; r.dry++;
    const b = document.contains(r.el) && r.el.querySelector(r.next); if (b) b.click();
  }
  if (first && S.at !== first.title && document.contains(first.el)) { S.at = first.title; first.el.scrollIntoView({ block: 'start' }); }
  return out(!busy ? 'done' : 'work');
}
const GET = 'JSON.stringify((window.__reader||{order:[]}).order.map(r=>[r.title,r.items]))';
const rank = t => /^continue watching/i.test(t) ? 0 : /^watch it again/i.test(t) ? 1 : 2;

async function read(path, full, q, part) {
  const cfg = { path, full, q, profile, most: MOST, limit: LIMIT, heap: HEAP };
  return tab(SITE + path + (q ? '?q=' + encodeURIComponent(q) : ''), async (run, send) => {
    const code = '(' + inPage.toString() + ')(' + JSON.stringify(cfg) + ')';
    let kept = Date.now(), stuck = 0;
    for (const t0 = Date.now(); Date.now() - t0 < LIMIT + 5 * MIN;) {
      await wait(q ? 400 : 700);
      if (!q && quiet()) { while (quiet()) await wait(300); await send('Page.bringToFront').catch(() => {}); }
      const s = await run(code).catch(e => { if (/closed/.test(e.message) || (/too long/.test(e.message) && ++stuck > 2)) throw e; return null; });
      if (!s) continue;                                    // between pages
      stuck = 0;
      if (s.state === 'signin' || s.state === 'profile') { need = s.state; throw new Error(s.state === 'signin' ? 'not signed in' : 'does not know which profile'); }
      if (part && Date.now() - kept > 45000) { kept = Date.now(); part(JSON.parse(await run(GET) || '[]')); }   // the stick can use what there is so far
      if (s.state === 'done' || s.state === 'nothing') { need = ''; return JSON.parse(await run(GET) || '[]'); }
    }
    throw new Error('took too long');
  });
}

// ---- Jobs, one at a time ----
const quiet = () => seeking > 0 || Date.now() < hush;
const queue = [], tried = {}, fullTry = {};          // fullTry: when a full read last began, so a failing one is not repeated over and over
const mayFull = p => night() && Date.now() - (fullTry[p] || 0) > 6 * 60 * MIN;
let working = false, lost = 0, hush = 0, seeking = 0;      // until then someone is searching, so long reads stand still
function ask(path, full) {
  const j = queue.find(x => x.path === path); if (j) { j.full = j.full || full; return; }
  if (now === path + full) return;
  queue.push({ path, full }); work();
}
// Puts what was read together with what was known
function store(path, got, full) {
  const old = saved[path], size = l => l.reduce((a, r) => a + r[1].length, 0);
  const whole = full && !(old && size(got) < size(old.rows) * 0.6);          // a poor reading must not replace a good one
  if (got.length) {
    const cw = l => (l.find(r => /^continue watching for/i.test(r[0])) || [''])[0], names = new Set(got.map(r => r[0]));
    const mine = cw(got).replace(/^continue watching for\s*/i, ''); if (mine) profile = mine;
    const same = old && (!cw(old.rows) || !cw(got) || cw(old.rows) === cw(got));
    if (same) for (const r of got) { // a short read keeps the titles a full one found
      if (rank(r[0]) === 0 || whole) continue;
      const was = old.rows.find(o => o[0] === r[0]), has = new Set(r[1].map(i => i[0]));
      if (was) r[1].push(...was[1].filter(i => !has.has(i[0])));
    }
    // Rows Netflix has stopped showing stay for a while. They go after GONE_DAYS, and only once three full reads have
    // missed them, so that a bad night or a NAS that was off clears nothing. A read that found very little does not count.
    const at = Date.now(), seen = {}, missed = {}, fair = full && old && got.length >= Math.min(20, old.rows.length / 2);
    for (const r of got) { seen[r[0]] = at; missed[r[0]] = 0; }
    const stay = !same ? [] : old.rows.filter(r => {
      const t = r[0]; if (names.has(t) || rank(t) === 0) return false;
      seen[t] = (old.seen && old.seen[t]) || at; missed[t] = ((old.missed && old.missed[t]) || 0) + (fair ? 1 : 0);
      return !(missed[t] >= 3 && at - seen[t] > GONE);
    });
    if (same) { const n = old.rows.filter(r => !names.has(r[0]) && rank(r[0]) !== 0).length - stay.length; if (n) log(`cleared ${n} old row${n > 1 ? 's' : ''} from ${path}`); }
    let rows = got.concat(stay);
    rows = rows.map((r, i) => [rank(r[0]), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => [x[2][0], x[2][1].slice(0, MOST)]);
    saved[path] = { rows, top: Date.now(), full: full ? Date.now() : old ? old.full : 0, when: Date.now(), seen: {}, missed: {} };
    for (const x of rows) { saved[path].seen[x[0]] = seen[x[0]]; saved[path].missed[x[0]] = missed[x[0]]; }
    keep();
  }
}
async function work() {
  if (working) return; working = true;
  while (queue.length) {
    const { path, full } = queue.shift(), t0 = Date.now(); now = path + full; tried[path] = t0; if (full) fullTry[path] = t0;
    try {
      const got = await read(path, full, '', full && (rows => store(path, rows, false)));
      store(path, got, full);
      trouble = ''; lost = 0; if (got.length && !sure) { sure = true; sweep(); }
      log(`read ${path}${full ? ' in full' : ''}: ${got.length} rows, ${got.reduce((a, r) => a + r[1].length, 0)} titles, ${Math.round((Date.now() - t0) / 1000)} s`);
    } catch (e) {
      trouble = e.message; log(`could not read ${path}: ${e.message}`);
      if (need) lost = 0; else if (/fetch failed/.test(e.message) && ++lost > 4) { log('The browser has gone. Restarting to find it again.'); process.exit(1); } // Docker starts this again, joined to the browser's new network
      if (need) { queue.length = 0; sweep(); }
    }
    now = ''; await wait(1500);
    if (!queue.length && !need) for (const p of SECTIONS) if (saved[p] && !saved[p].full && !trouble && mayFull(p)) { queue.push({ path: p, full: true }); break; }
  }
  working = false;
}
function due() {
  if (need && Date.now() - (due.at || 0) < 3 * MIN) return;   // waiting for you to sign in: look again now and then
  due.at = Date.now();
  if (need) return ask('/browse', false);
  for (const p of SECTIONS) if (!saved[p] && (Date.now() - (tried[p] || 0) > 30 * MIN || lost)) ask(p, false);                  // a quick look first, so there is something to show
  for (const p of SECTIONS) if (saved[p] && Date.now() - saved[p].full > FULL * MIN && mayFull(p) && (Date.now() - (tried[p] || 0) > 5 * MIN || lost)) ask(p, true);
}
setInterval(due, MIN); setInterval(sweep, 10 * MIN);
setTimeout(async () => { await sweep(); await openFinder().catch(() => {}); due(); }, 3000);   // the search page first, while the browser is quiet

// ---- Searching as you type ----
// Netflix's search page stays open while you are searching, and each new word is typed into its own search box.
let finder = null, chain = Promise.resolve();
function openFinder() {
  if (finder) return finder.ready;
  const f = finder = { born: Date.now() };
  f.ready = new Promise((yes, no) => {
    f.life = tab(SITE + '/search?q=a', async (run, send) => {
      const cfg = JSON.stringify({ path: '/search', q: 'a', profile, most: MOST });
      for (const t0 = Date.now();;) {
        await wait(250);
        const s = await run('(' + inPage.toString() + ')(' + cfg + ')').catch(e => { if (/closed/.test(e.message)) throw e; return null; });
        if (s && (s.state === 'signin' || s.state === 'profile')) { need = s.state; throw new Error('not signed in'); }
        if (s && s.rows && await run('!!(' + BOX + ')')) break;
        if (Date.now() - t0 > 30000) throw new Error('search did not open');
      }
      f.ok = true; yes({ run, send });
      log('search is ready'); sure = true; sweep();
      while (Date.now() - f.born < 8 * 60 * MIN && !f.bad) await wait(1000);   // it stays open, so that a search never has to wait for it
    }).catch(e => { trouble = e.message; no(e); }).finally(() => { if (finder === f) finder = null; });
  });
  f.ready.catch(() => {});
  return f.ready;
}
const BOX = `document.querySelector('input[data-uia="navigation+actions+search+input"],input[data-uia="search-box-input"],input[name="search"]')`;
const SEEN = `(() => { const items = [], ids = {};
  document.querySelectorAll('a[data-uia="standard-card"],a[data-uia="progress-card"],a[data-uia="ranked-card"]').forEach(a => {
    const m = (a.getAttribute('href') || '').match(/(?:\\/watch\\/|\\/title\\/|[?&]jbv=)(\\d+)/), img = a.querySelector('img'), name = (a.getAttribute('aria-label') || (img && img.alt) || '').trim();
    if (m && name && !ids[m[1]]) { ids[m[1]] = 1; items.push([m[1], name]); } });
  const box = ${BOX};
  return { here: /^\\/search/.test(location.pathname) && !!box, q: box && box.value, items: items.slice(0, 60), more: [...document.querySelectorAll('[data-uia="search-suggestion-item"]')].map(b => b.textContent.trim()).filter(Boolean).slice(0, 12) }; })()`;
async function typed(q) {
  const { run, send } = await openFinder(), f = finder;
  try {
    await send('Page.bringToFront').catch(() => {});
    const sign = s => JSON.stringify([s.items, s.more]), was = await run(SEEN);
    if (!was || !was.here) throw new Error('search page went away');
    if (was.q !== q) await run(`(() => { const i = ${BOX}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(q)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    let last = '', s = was;
    for (const t0 = Date.now(); Date.now() - t0 < 6000;) {
      await wait(120);
      s = await run(SEEN); if (!s || !s.here) throw new Error('search page went away');
      const now = sign(s), fresh = was.q === q || now !== sign(was);
      if (fresh && now === last && (s.items.length || Date.now() - t0 > 2500)) break;   // changed, and settled
      if (!fresh && Date.now() - t0 > 2500) break;                                      // the same titles fit both
      last = now;
    }
    need = ''; trouble = '';
    return s;
  } catch (e) { if (f) f.bad = true; if (finder === f) finder = null; throw e; }
}

// ---- What the Fire Stick asks for ----
const finds = new Map();
http.createServer(async (req, res) => {
  const send = (code, o) => { const b = JSON.stringify(o); res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(b); };
  try {
    const u = req.url.split('?')[0];
    if (u === '/status') return send(200, { ok: true, version: '1.4.2', need, trouble, reading: quiet() && now ? now + ' (waiting for a search)' : now, search: finder && finder.ok ? 'ready' : 'not open', profile, sections: Object.fromEntries(Object.entries(saved).map(([p, s]) => [p, { rows: s.rows.length, titles: s.rows.reduce((a, r) => a + r[1].length, 0), full: new Date(s.full).toISOString(), top: new Date(s.top).toISOString() }])) });
    if (u === '/played') { setTimeout(() => ask('/browse', false), 5000); return send(200, {}); }
    let m = u.match(/^\/rows\/([a-z0-9_-]{2,60})$/);
    if (m) {
      const p = m[1].replace(/_/g, '/'); if (!/^\/(browse|latest)/.test(p)) return send(404, {});
      const s = saved[p];
      if (!s) { if (need) return send(409, { need }); if (tried[p] && !lost && now !== p + 'false' && !queue.some(j => j.path === p)) { if (Date.now() - tried[p] > 5 * MIN) ask(p, false); return send(404, { empty: true }); } ask(p, false); return send(202, { waiting: true }); }
      if (Date.now() - s.top > TOP * MIN) ask(p, false);
      return send(200, { when: s.when, rows: s.rows, need });
    }
    m = u.match(/^\/search\/(.{1,200})$/);
    if (m) {
      const q = decodeURIComponent(m[1]).trim().replace(/\s+/g, ' ').slice(0, 60), k = q.toLowerCase(), had = finds.get(k);
      if (!q) return send(400, {});
      if (need) return send(409, { need });
      hush = Date.now() + 6000;
      if (had && Date.now() - had.when < 60 * MIN) return send(200, had);
      const job = chain.then(() => typed(q)).catch(() => read('/search', false, q).then(rows => ({ items: rows.length ? rows[0][1] : [], more: [] })));
      chain = job.catch(() => {}); seeking++; job.catch(() => {}).then(() => { seeking--; hush = Date.now() + 6000; });
      const got = await job, out = { when: Date.now(), rows: got.items.length ? [['Results for \u201c' + q + '\u201d', got.items]] : [], more: got.more };
      if (got.items.length) finds.set(k, out); if (finds.size > 200) finds.delete(finds.keys().next().value);
      return send(200, out);
    }
    if (u === '/finder') { hush = Date.now() + 8000; if (!need) openFinder(); return send(200, {}); }                      // you have opened the search screen
    send(404, {});
  } catch (e) { trouble = e.message; send(need ? 409 : 503, { need, trouble: e.message }); }
}).listen(PORT, () => log('Reader 1.4.2 ready'));
