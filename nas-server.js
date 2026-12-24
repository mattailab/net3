/* Netflix Browse picture store 1.0.0. Runs on the NAS.
   For each title it reads Netflix's public page once, makes a small portrait card and a background,
   and keeps them on disk so the TV only downloads finished pictures. No account or sign-in is used. */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), sharp = require('sharp');
const DATA = process.env.DATA || '/data', ORIGIN = process.env.ORIGIN || 'https://www.netflix.com', FRESH = 14 * 864e5;
const PICTURES = process.env.PICTURES ? new RegExp(process.env.PICTURES) : /^https:\/\/[\w.-]+\.(nflxso|nflximg)\.net\//;
let agent = 'Mozilla/5.0 (X11; Linux x86_64) NetflixBrowse/1.0';
fs.mkdirSync(DATA, { recursive: true });
const file = (id, kind) => path.join(DATA, id + '.' + kind);
const plain = t => String(t || '').replace(/&#x([0-9a-f]+);/gi, (m, c) => String.fromCodePoint(parseInt(c, 16))).replace(/&#(\d+);/g, (m, c) => String.fromCodePoint(+c))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function parse(html) {
  const d = { when: Date.now() }, i = html.indexOf('application/ld+json');
  if (i > 0) {
    try {
      const j = JSON.parse(html.slice(html.indexOf('>', i) + 1, html.indexOf('</script>', i)));
      d.name = plain(j.name); d.text = plain(j.description); d.facts = [plain(j.contentRating), plain(j.genre)].filter(Boolean);
    } catch (e) {}
  }
  const keys = ['logoStackCropped350', 'billboardOrStoryArt960', 'billboardOrStoryArt1280'];
  const at = keys.map(k => html.indexOf(k)).filter(n => n > 0), last = Math.max(...keys.map(k => html.lastIndexOf(k)));
  if (at.length) {
    const part = html.slice(Math.min(...at) - 5, last + 2500).replace(/\\x([0-9a-f]{2})/gi, (m, c) => String.fromCharCode(parseInt(c, 16)))
      .replace(/\\u([0-9a-f]{4})/gi, (m, c) => String.fromCharCode(parseInt(c, 16))).replace(/\\\//g, '/');
    const get = k => {
      const p = part.indexOf('"' + k + '"'); if (p < 0) return null;
      const bit = part.slice(p, p + 2400), u = bit.match(/"url":"(https?:[^"]+)"/), f = bit.match(/"focalPoint":\{[^}]*?"x":([\d.]+)/);
      return u && PICTURES.test(u[1]) ? { url: u[1], x: f ? +f[1] : 0.5 } : null;
    };
    const logo = get(keys[0]), art = get(keys[1]) || get(keys[2]), wide = get(keys[2]) || art;
    if (logo) d.logo = logo.url;
    if (art) { d.art = art.url; d.x = art.x; d.wide = wide.url; }
  }
  return d;
}
async function get(url) {
  const r = await fetch(url, { headers: { 'user-agent': agent, 'accept-language': 'en-GB,en' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r;
}
async function build(id) {
  const d = parse(await (await get(ORIGIN + '/title/' + id)).text());
  if (!d.art) throw new Error('no artwork');
  const [art, wide, logo] = await Promise.all([d.art, d.wide, d.logo].map(u => u ? get(u).then(r => r.arrayBuffer()).then(Buffer.from) : null));
  const W = 300, H = 422, m = await sharp(art).metadata(), cut = Math.min(m.width, Math.round(m.height * W / H));
  const left = Math.max(0, Math.min(m.width - cut, Math.round(m.width * d.x - cut / 2)));
  const shade = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset=".48" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".86"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/></svg>`);
  const layers = [{ input: shade, left: 0, top: 0 }];
  if (logo) {
    const l = await sharp(logo).resize({ width: Math.round(W * 0.84), height: Math.round(H * 0.27), fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
    layers.push({ input: l.data, left: Math.round((W - l.info.width) / 2), top: Math.round(H * 0.93) - l.info.height });
    save(id, 'logo', await sharp(logo).png().toBuffer());
  }
  save(id, 'card', await sharp(art).extract({ left, top: 0, width: cut, height: m.height }).resize(W, H).composite(layers).jpeg({ quality: 84 }).toBuffer());
  save(id, 'wide', await sharp(wide).resize({ width: 1100 }).jpeg({ quality: 80 }).toBuffer());
  const out = { when: d.when, name: d.name, text: d.text, facts: d.facts, logo: !!logo, art: true };
  save(id, 'meta', JSON.stringify(out));
  return out;
}
function save(id, kind, data) { const f = file(id, kind); fs.writeFileSync(f + '.part', data); fs.renameSync(f + '.part', f); }

// A few titles at a time: what the TV is waiting for first, then the rest of its rows
const jobs = new Map(), urgent = [], later = [], failed = new Map();
let running = 0;
function want(id, now) {
  if (jobs.has(id)) { const n = later.indexOf(id); if (now && n >= 0) { later.splice(n, 1); urgent.push(id); } return jobs.get(id).promise; }
  if (failed.has(id) && Date.now() - failed.get(id) < 10 * 60000) return Promise.reject(new Error('failed recently'));
  const job = {}; job.promise = new Promise((y, n) => { job.y = y; job.n = n; }); job.promise.catch(() => {});
  jobs.set(id, job); (now ? urgent : later).push(id); next();
  return job.promise;
}
function next() {
  while (running < (urgent.length ? 5 : 2) && (urgent.length || later.length)) {
    const id = urgent.shift() || later.shift(), job = jobs.get(id);
    running++;
    build(id).then(job.y, e => { failed.set(id, Date.now()); console.log(id, e.message); job.n(e); }).finally(() => { jobs.delete(id); running--; next(); });
  }
}
function stored(id) { try { return JSON.parse(fs.readFileSync(file(id, 'meta'), 'utf8')); } catch (e) { return null; } }
const TYPE = { card: 'image/jpeg', wide: 'image/jpeg', logo: 'image/png', meta: 'application/json' };

http.createServer(async (req, res) => {
  const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'max-age=86400' }); res.end(body); };
  if (/^[\x20-\x7e]{20,300}$/.test(req.headers['x-tv-agent'] || '')) agent = req.headers['x-tv-agent'];
  try {
    const u = req.url.split('?')[0];
    if (u === '/health') return send(200, 'application/json', JSON.stringify({ ok: true, titles: fs.readdirSync(DATA).filter(f => f.endsWith('.meta')).length, waiting: urgent.length + later.length }));
    let m = u.match(/^\/warm\/([\d,]{5,6000})$/);
    if (m) { m[1].split(',').filter(id => /^\d{5,12}$/.test(id) && !stored(id)).forEach(id => want(id, false).catch(() => {})); return send(200, 'application/json', '{}'); }
    m = u.match(/^\/(card|wide|logo|meta)\/(\d{5,12})$/);
    if (!m) return send(404, 'text/plain', 'Not found');
    const old = stored(m[2]);
    if (!old) await want(m[2], true); else if (Date.now() - old.when > FRESH) want(m[2], false).catch(() => {});
    send(200, TYPE[m[1]], fs.readFileSync(file(m[2], m[1])));
  } catch (e) { send(404, 'text/plain', 'Not available'); }
}).listen(process.env.PORT || 8703, () => console.log('Picture store ready'));
