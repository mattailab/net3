/* Netflix Browse 2.1.0: portrait cards, details at the top and a slim menu on the left.
   Reads your own rows from the Netflix website and draws them itself. Titles open in the normal Netflix app (service.js). */
(function () {
  'use strict';
  if (window.top !== window || !/(^|\.)netflix\.com$/.test(location.hostname)) return;
  if (window.__nfTv) return;
  window.__nfTv = true;

  var VERSION = '2.1.0';
  var KEY = { ENTER: 13, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, BACK: 10009, GREEN: 404, YELLOW: 405, BLUE: 406, DONE: 65376, CANCEL: 65385 };
  var SIZES = [['small', 0.84], ['medium', 1], ['large', 1.2], ['largest', 1.4]];
  var ui = {}, rows = [], at = 0, on = false, menuOpen = false, menuAt = 1, log = [], t0 = Date.now(), size = 1, D = {}, place = location.pathname;
  var view = place, views = {}, stale = [], movedAt = 0, moved = false, arrived = Date.now(), heading = null;
  try { var saved = localStorage.getItem('nfb-size'); if (saved !== null && SIZES[+saved]) size = +saved; } catch (e) {}

  // ---------- Messages ----------
  function note(text) {
    text = String(text).slice(0, 200);
    var old = log.filter(function (l) { return l.text === text; })[0];
    if (old) old.n++; else { log.push({ t: Math.round((Date.now() - t0) / 1000), text: text, n: 1 }); if (log.length > 12) log.shift(); }
    if (/not ready|refused|reachable|could not|lost the|not connected|giving up|did not/i.test(text)) toast(text);
    if (ui.log) ui.log.textContent = 'Netflix Browse ' + VERSION + '\n' + log.map(function (l) { return l.t + 's  ' + l.text + (l.n > 1 ? '  x' + l.n : ''); }).join('\n');
  }
  window.__nfTvNote9 = note;
  var toastTimer;
  function toast(text) {
    if (!ui.toast) return;
    ui.toast.textContent = text; ui.toast.style.opacity = 1;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { ui.toast.style.opacity = 0; }, 4000);
  }
  function tell(message) {
    if (typeof window.nfTvPick9 === 'function') { window.nfTvPick9(message); return true; }
    return false;
  }
  // For things that matter: keep asking until the helper answers
  var heard = {}, asks = 0;
  window.__nfTvHeard = function (token) { heard[token] = true; };
  function insist(message) {
    var token = t0 + '-' + (++asks), n = 0;
    (function again() {
      if (heard[token]) return;
      if (n++ > 14) { note('Could not reach the helper. Close the app and open it again.'); return; }
      tell(token + ':' + message);
      setTimeout(again, 700);
    })();
  }

  // ---------- The picture store on the NAS ----------
  var store = false, storeAt = 0, storeBad = 0, asked = {}, missed = {};
  function findStore() {
    if (store || Date.now() - storeAt < 15000 || typeof window.nfTvPick9 !== 'function') return;
    storeAt = Date.now();
    fetch('/__nfb/health', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.ok) return;
      store = true; note('Pictures from the NAS: ' + j.titles + ' titles ready');
      storeBad = 0; known = {}; asked = {}; missed = {};
      if (on) { tell('#lean'); details(); fetchSome(); }
    }).catch(function () {});
  }
  function dropStore() { // the NAS has stopped answering: go back to reading Netflix directly
    if (!store) return;
    store = false; storeAt = Date.now() + 5 * 60000; known = {}; asked = {}; missed = {}; warmed = {};
    note('Pictures: the NAS stopped answering, using Netflix directly'); tell('#full');
  }
  var warmed = {};
  function warm() { // let the NAS prepare every title in these rows
    if (!store) return;
    var ids = [];
    rows.forEach(function (r) { r.items.forEach(function (i) { if (!warmed[i.id] && ids.length < 150) { warmed[i.id] = 1; ids.push(i.id); } }); });
    if (ids.length) fetch('/__nfb/warm/' + ids.join(',')).catch(function () {});
  }

  // ---------- Reading the page ----------
  function idOf(a) { var m = (a.getAttribute('href') || '').match(/(?:\/watch\/|\/title\/|[?&]jbv=)(\d+)/); return m ? m[1] : null; }
  function itemFrom(a) {
    var id = idOf(a), img = a.querySelector('img'), name = (a.getAttribute('aria-label') || (img && img.alt) || '').trim();
    return id && name ? { id: id, name: name, pic: img ? img.currentSrc || img.src : '' } : null;
  }
  function rowFor(el, title, extra) {
    var row = rows.filter(function (r) { return r.el === el; })[0];
    if (!row) {
      // A remembered row of the same name takes on the live one
      row = rows.filter(function (r) { return !r.live && r.title === title; })[0];
      if (row) {
        if (row.c === 0) { row.items = []; row.ids = {}; row.fresh = true; }
      } else { row = { title: title, items: [], ids: {}, c: 0 }; rows.push(row); }
      row.el = el; row.live = true; row.seen = ''; row.full = false; row.dry = 0;
    }
    for (var k in extra) row[k] = extra[k];
    return row;
  }
  function fill(row, links) {
    var before = row.items.length, mark = links.length + (links[0].getAttribute('href') || '') + (links[links.length - 1].getAttribute('href') || '');
    if (row.seen === mark) return 0;                                      // nothing new since last time
    row.seen = mark;
    [].forEach.call(links, function (a) {
      var item = itemFrom(a);
      if (item && !row.ids[item.id]) { row.ids[item.id] = 1; row.items.push(item); }
    });
    if (row.fresh) { row.fresh = false; if (row.box) { row.box.remove(); row.box = null; } return 1; }
    return row.items.length - before;
  }
  // Continue Watching first, Watch It Again second, then Netflix's own order
  function rank(row) { return /^continue watching/i.test(row.title) ? 0 : /^watch it again/i.test(row.title) ? 1 : 2; }
  function arrange() {
    var was = rows[at], sorted = rows.map(function (r, i) { return [rank(r), i, r]; }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; }).map(function (x) { return x[2]; });
    var changed = sorted.some(function (r, i) { return r !== rows[i]; });
    if (!changed) return false;
    rows.splice.apply(rows, [0, rows.length].concat(sorted));
    at = moved ? Math.max(0, rows.indexOf(was)) : 0;
    return true;
  }
  // Sections left over from the last page while the next one is still loading
  function sections() { return [].slice.call(document.querySelectorAll('[data-uia^="carousel-row-section"],.lolomoRow')); }
  function sign(s) { var h = s.querySelector('h2,.rowTitle'), a = s.querySelector('a[href*="jbv="],a[href*="/watch/"]'); return (h ? h.textContent : '') + (a ? idOf(a) : ''); }
  function isStale(s) { return stale.some(function (o) { return o[0] === s && o[1] === sign(s); }); }

  // Remember each section's rows, so it appears at once next time
  function remember() {
    if (!rows.length || !rows.some(function (r) { return r.live; })) return;
    try {
      localStorage.setItem('nfb-rows:' + view, JSON.stringify(rows.slice(0, 24).map(function (r) {
        return [r.title, r.items.slice(0, 30).map(function (i) { return [i.id, i.name]; })];
      })));
    } catch (e) { tidy(); }
  }
  function remembered(path) {
    try {
      return JSON.parse(localStorage.getItem('nfb-rows:' + path)).map(function (r) {
        var row = { title: r[0], items: [], ids: {}, c: 0, live: false };
        r[1].forEach(function (i) { row.ids[i[0]] = 1; row.items.push({ id: i[0], name: i[1], pic: '' }); });
        return row;
      }).filter(function (r) { return r.items.length; });
    } catch (e) { return []; }
  }
  var CARDS = 'a[data-uia="standard-card"],a[data-uia="progress-card"],a[data-uia="ranked-card"]';
  function readPage() {
    var grew = 0;
    [].forEach.call(document.querySelectorAll('[data-uia^="carousel-row-section"]'), function (s) {
      var h = s.querySelector('h2'), cards = s.querySelectorAll(CARDS);
      if (isStale(s)) return;
      if (!h || !cards.length) return;                                   // games, single episodes and adverts
      grew += fill(rowFor(s, h.textContent.trim(), { next: '[data-uia="carousel-hawkins-right-button"]' }), cards);
    });
    [].forEach.call(document.querySelectorAll('.lolomoRow'), function (s) { // New & Popular is built the older way
      var h = s.querySelector('.rowTitle,.row-header-title,h2'), cards = s.querySelectorAll('.slider-item a[href]');
      if (!h || !cards.length || isStale(s)) return;
      grew += fill(rowFor(s, h.textContent.trim(), { next: '.handleNext' }), cards);
    });
    if (/my-list/.test(location.pathname)) {
      var loose = [].filter.call(document.querySelectorAll(CARDS), function (a) { return !a.closest('[data-uia^="carousel-row-section"]'); });
      if (loose.length) grew += fill(rowFor(document.body, 'My List', {}), loose);
    }
    return grew;
  }
  // Ask the page for more titles in a row, or more rows, before you get to the end
  function wantMore() {
    var row = rows[at];
    if (!row) return;
    if (location.pathname !== view) { // showing a remembered section: load the real page only when you near the end of it
      if (row.c > row.items.length - 8 || at > rows.length - 3) travel();
      return;
    }
    if (row.live && row.next && !row.full && !row.busy && row.c > row.items.length - 12) {
      var button = document.contains(row.el) && row.el.querySelector(row.next), had = row.items.length;
      if (button) {
        row.busy = true; button.click();
        setTimeout(function () {
          row.busy = false; readPage();
          row.dry = row.items.length > had ? 0 : (row.dry || 0) + 1;
          if (row.dry > 3) row.full = true;
          if (rows[at] === row) draw();
          wantMore();
        }, 900);
      }
    }
    var hunting = view === '/browse' && Date.now() - arrived < 25000 && !rows.some(function (r) { return r.live && rank(r) === 1; });
    if (at > rows.length - 5 || hunting) window.scrollTo(0, document.scrollingElement.scrollHeight);
  }

  // ---------- Going to another section ----------
  function linkTo(path) { return document.querySelector('a[href="' + path + '"]'); }
  function travel() { // move Netflix's own page along underneath
    if (heading === view || location.pathname === view) return;
    heading = view;
    stale = sections().map(function (s) { return [s, sign(s)]; });
    var link = linkTo(view);
    if (link) link.click(); else location.assign(view);
  }
  function show(path) {
    remember();
    views[view] = { rows: rows, at: at, when: Date.now() };
    rows.forEach(function (r) { if (r.box) { r.box.remove(); r.box = null; } });
    ui.rows.textContent = ''; ui.shownId = null;
    var kept = views[path], recent = kept && Date.now() - kept.when < 20 * 60000;
    view = path; heading = null; moved = false; arrived = Date.now();
    rows = kept ? kept.rows : remembered(path);
    if (location.pathname !== path) rows.forEach(function (r) { r.live = false; r.el = null; });
    at = 0; rows.forEach(function (r) { r.c = 0; });
    ui.wait.style.display = rows.length ? 'none' : 'block';
    menu(false);
    if (rows.length) go(true);
    if (!recent || !rows.length) setTimeout(function () { if (view === path) travel(); }, rows.length ? 900 : 0);
  }

  // ---------- Artwork and details, from each title's public Netflix page ----------
  var known = {}, asking = 0, FRESH = 5 * 864e5;
  function plain(t) { return new DOMParser().parseFromString(String(t || ''), 'text/html').documentElement.textContent; }
  function recall(id) {
    if (known[id]) return known[id];
    try { var d = JSON.parse(localStorage.getItem('nfb:' + id)); if (d && Date.now() - d.when < FRESH && !!d.nas === store) return (known[id] = d); } catch (e) {}
    return null;
  }
  function parse(html) {
    var d = { when: Date.now() }, i = html.indexOf('application/ld+json');
    if (i > 0) {
      try {
        var j = JSON.parse(html.slice(html.indexOf('>', i) + 1, html.indexOf('</script>', i)));
        d.text = plain(j.description);
        d.facts = [plain(j.contentRating), plain(j.genre)].filter(Boolean);
        if (j.name) d.name = plain(j.name);
      } catch (e) {}
    }
    var from = -1, to = -1;
    ['logoStackCropped350', 'billboardOrStoryArt960', 'billboardOrStoryArt1280'].forEach(function (k) {
      var a = html.indexOf(k), b = html.lastIndexOf(k);
      if (a > 0) { from = from < 0 ? a : Math.min(from, a); to = Math.max(to, b); }
    });
    if (from > 0) {
      var part = html.slice(from - 5, Math.min(to + 2500, from + 60000)).replace(/\\x([0-9a-f]{2})/gi, function (m, c) { return String.fromCharCode(parseInt(c, 16)); })
        .replace(/\\u([0-9a-f]{4})/gi, function (m, c) { return String.fromCharCode(parseInt(c, 16)); }).replace(/\\\//g, '/');
      var get = function (k) {
        var p = part.indexOf('"' + k + '"'); if (p < 0) return null;
        var bit = part.slice(p, p + 2400), u = bit.match(/"url":"(https:[^"]+)"/), f = bit.match(/"focalPoint":\{[^}]*?"x":([\d.]+)/);
        return u ? { url: u[1], x: f ? +f[1] : 0.5 } : null;
      };
      var logo = get('logoStackCropped350'), art = get('billboardOrStoryArt960'), wide = get('billboardOrStoryArt1280');
      if (logo) d.logo = logo.url;
      if (art || wide) { d.art = (art || wide).url; d.x = (art || wide).x; d.wide = (wide || art).url; }
    }
    return d;
  }
  function wanted() { // what is on screen first, then a little ahead
    var list = [];
    [at, at + 1, at - 1].forEach(function (r) {
      var row = rows[r]; if (!row) return;
      for (var c = row.c - 1; c < row.c + D.shown + 3; c++) if (row.items[c]) list.push(row.items[c]);
    });
    return list;
  }
  function fetchSome() {
    if (!on || asking >= (store ? 6 : 2) || Date.now() - movedAt < 220) return;           // stay out of the way while you are moving
    var next = wanted().filter(function (it) { return !recall(it.id) && !asked[it.id]; })[0];
    if (!next) return;
    asked[next.id] = 1; asking++;
    var viaStore = store && !missed[next.id];
    (viaStore ? fetch('/__nfb/meta/' + next.id).then(function (r) {
      if (!r.ok) throw 0;
      return r.json();
    }).then(function (d) { storeBad = 0; d.nas = true; d.when = Date.now(); return d; })
      : fetch('/title/' + next.id, { credentials: 'omit' }).then(function (r) { return r.ok ? r.text() : ''; }).then(parse)).then(function (d) {
      known[next.id] = d;
      try { localStorage.setItem('nfb:' + next.id, JSON.stringify(d)); } catch (e) { tidy(); }
    }).catch(function () { if (viaStore) { missed[next.id] = 1; delete asked[next.id]; if (++storeBad > 5) dropStore(); } else known[next.id] = { when: 0 }; }).then(function () { asking--; refresh(next.id); fetchSome(); });
    fetchSome();
  }
  function tidy() { try { Object.keys(localStorage).forEach(function (k) { if (/^nfb[:-](?!size)/.test(k)) localStorage.removeItem(k); }); } catch (e) {} }
  function refresh(id) {
    delete covers[id];
    [].forEach.call(ui.rows.querySelectorAll('[data-id="' + id + '"]'), function (el) { paintCard(el, el.item); });
    var it = current(); if (it && it.id === id) details();
  }

  // ---------- Portrait covers: the show's own artwork, centred where Netflix says, with its logo ----------
  var covers = {}, order = [];
  function load(url, done) { var i = new Image(); i.onload = function () { if (i.decode) i.decode().then(function () { done(i); }, function () { done(i); }); else done(i); }; i.onerror = function () { done(null); }; i.src = url; }
  function cover(item, done) {
    var d = recall(item.id);
    if (covers[item.id]) return done(covers[item.id]);
    if (!d) return;
    if (!d.art && !item.pic) return;
    load(d.art || item.pic, function (art) {
      if (!art) return;
      function finish(logo) {
        var W = 300, H = 422, cv = document.createElement('canvas'), g = cv.getContext('2d');
        cv.width = W; cv.height = H;
        var sw = Math.min(art.width, art.height * W / H), sx = Math.max(0, Math.min(art.width - sw, art.width * (d.art ? d.x : 0.5) - sw / 2));
        g.drawImage(art, sx, 0, sw, art.height, 0, 0, W, H);
        var shade = g.createLinearGradient(0, H * 0.48, 0, H);
        shade.addColorStop(0, 'rgba(0,0,0,0)'); shade.addColorStop(1, 'rgba(0,0,0,.86)');
        g.fillStyle = shade; g.fillRect(0, H * 0.48, W, H * 0.52);
        if (logo) {
          var k = Math.min(W * 0.84 / logo.width, H * 0.27 / logo.height), lw = logo.width * k, lh = logo.height * k;
          g.drawImage(logo, (W - lw) / 2, H * 0.93 - lh, lw, lh);
        } else words(g, item.name, W, H);
        covers[item.id] = cv; order.push(item.id);
        if (order.length > 90) { var old = order.shift(); if (order.indexOf(old) < 0) delete covers[old]; }
        done(cv);
      }
      if (d.logo) load(d.logo, finish); else finish(null);
    });
  }
  function words(g, text, W, H) {
    g.font = '700 30px sans-serif'; g.fillStyle = '#fff'; g.textAlign = 'center';
    var lines = [''], parts = text.split(' ');
    parts.forEach(function (w) { var l = lines[lines.length - 1], t = l ? l + ' ' + w : w; if (g.measureText(t).width > W * 0.86 && l) lines.push(w); else lines[lines.length - 1] = t; });
    lines = lines.slice(0, 4);
    lines.forEach(function (l, i) { g.fillText(l, W / 2, H * 0.92 - (lines.length - 1 - i) * 34); });
  }
  function paintCard(el, item) {
    var d = recall(item.id);
    if (d && d.nas) { // a finished card from the NAS
      if (el.querySelector('img')) return;
      var im = new Image();
      im.decoding = 'async';
      im.onload = function () { if (el.item === item) { el.textContent = ''; el.appendChild(im); if (!d.logo) make('b', '', el).textContent = item.name; } };
      im.src = '/__nfb/card/' + item.id;
      return;
    }
    cover(item, function (cv) {
      if (el.item !== item) return;
      if (el.firstChild && el.firstChild.width === cv.width) return;
      var c = cv;
      if (document.contains(cv)) { c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; c.getContext('2d').drawImage(cv, 0, 0); }
      el.textContent = ''; el.appendChild(c);
    });
  }

  // ---------- Drawing rows ----------
  function current() { var r = rows[at]; return r && r.items[r.c]; }
  function measure() {
    var k = SIZES[size][1], vw = innerWidth / 100, vh = innerHeight / 100;
    D.w = 11.8 * vw * k; D.h = D.w * 1.407; D.step = D.w + 0.42 * vw; D.left = 8.2 * vw;
    D.top = Math.min(55.8 * vh, 88.5 * vh - D.h); D.pitch = D.h + 5.9 * vh; D.head = 4.6 * vh;
    D.shown = Math.ceil((innerWidth - D.left) / D.step);
    ui.clip.style.top = D.top - D.head + 'px';
    var s = ui.ring.style; s.left = D.left + 'px'; s.top = D.top + 'px'; s.width = D.w + 'px'; s.height = D.h + 'px';
  }
  function draw(still) {
    if (!on) return;
    ui.rows.classList.toggle('still', !!still);
    ui.rows.style.transform = 'translate3d(0,' + (-at * D.pitch) + 'px,0)';
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r], near = r >= at - 1 && r <= at + 2;
      if (!near) { if (row.box) { row.box.remove(); row.box = null; row.made = null; } continue; }
      if (!row.box) {
        row.box = make('div', 'nfb-row', ui.rows); row.made = {};
        make('div', 'nfb-head', row.box).textContent = row.title;
        row.track = make('div', 'nfb-track', row.box);
      }
      row.box.style.transform = 'translate3d(0,' + r * D.pitch + 'px,0)';
      row.box.firstChild.style.left = row.track.style.left = D.left + 'px';
      row.track.style.top = D.head + 'px';
      row.track.style.transform = 'translate3d(' + (-row.c * D.step) + 'px,0,0)';
      var lo = Math.max(0, row.c - 2), hi = Math.min(row.items.length, row.c + D.shown + 2), i, el;
      for (i in row.made) if (i < lo || i >= hi) { row.made[i].remove(); delete row.made[i]; }
      for (i = lo; i < hi; i++) {
        el = row.made[i];
        if (!el) {
          el = row.made[i] = make('div', 'nfb-card', row.track);
          el.item = row.items[i]; el.setAttribute('data-id', el.item.id); el.textContent = el.item.name;
          paintCard(el, el.item);
        }
        el.style.left = i * D.step + 'px'; el.style.width = D.w + 'px'; el.style.height = D.h + 'px';
      }
      row.box.classList.toggle('now', r === at);
    }
    ui.ring.style.display = menuOpen ? 'none' : 'block';
  }
  var detailTimer;
  function details() {
    var it = current(); if (!it) return;
    var d = recall(it.id) || {};
    if (ui.shownId !== it.id) { ui.logo.style.display = 'none'; ui.name.style.display = 'block'; ui.name.textContent = it.name; }
    ui.meta.textContent = (d.facts || []).join('  \u2022  ');
    ui.text.textContent = d.text || '';
    clearTimeout(detailTimer);
    detailTimer = setTimeout(function () { // big pictures only once you stop on something
      if (current() !== it) return;
      ui.shownId = it.id;
      var logo = d.nas ? d.logo && '/__nfb/logo/' + it.id : d.logo;
      if (logo) load(logo, function (i) { if (i && current() === it) { ui.logo.src = logo; ui.logo.style.display = 'block'; ui.name.style.display = 'none'; } });
      load(d.nas ? '/__nfb/wide/' + it.id : d.wide || it.pic, function (i) {
        if (!i || current() !== it) return;
        ui.art.src = i.src; ui.art.style.objectPosition = '50% 18%'; ui.art.style.opacity = 1;
      });
    }, 260);
    if (ui.shownId !== it.id) ui.art.style.opacity = 0;                    // never leave the last show's picture up
  }
  function go(still) { draw(still); details(); fetchSome(); wantMore(); }

  // ---------- Menu ----------
  var MENU = [
    ['Search', null, 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm4.8 11.3L20.5 20.5'],
    ['Home', '/browse', 'M4 11l8-7 8 7M6 9.5V20h4.5v-6h3v6H18V9.5'],
    ['New & Popular', '/latest', 'M3.5 17l5.5-6 4 3.5L20 7M15 7h5v5'],
    ['Series', '/browse/genre/83', 'M3 5h18v12H3zM8 20.5h8'],
    ['Films', '/browse/genre/34399', 'M4 10h16v10H4zM4 10l-.8-3.6L18.8 3l.8 3.4L4 10M9 8.8l3-3.6M14.5 7.6l3-3.6'],
    ['My Netflix', '/browse/my-list', 'M12 5v14M5 12h14']
  ];
  function here() { for (var i = 1; i < MENU.length; i++) if (view === MENU[i][1]) return i; return 1; }
  function menu(open) {
    menuOpen = open; if (open) menuAt = here();
    ui.root.classList.toggle('open', open);
    [].forEach.call(ui.menu.children, function (row, i) { row.className = (open && i === menuAt ? 'on ' : '') + (i === here() ? 'here' : ''); });
    ui.ring.style.display = open ? 'none' : 'block';
  }
  function menuGo() {
    var m = MENU[menuAt]; menu(false);
    if (!m[1]) { insist('#search'); toast('Opening search'); return; }
    show(m[1]);
  }

  // ---------- Outside the rows (sign-in and profiles): a simple moving highlight ----------
  var spot = null;
  function isText(el) { return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(checkbox|radio|submit|button|hidden)$/.test(el.type))); }
  function things() {
    return [].filter.call(document.querySelectorAll('a[href],button,input,select,[role="button"],[tabindex="0"]'), function (el) {
      if (ui.root.contains(el) || (el.parentElement && el.parentElement.closest('a[href],button,[role="button"]'))) return false;
      var r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 8 && r.height > 8 && !el.disabled && s.visibility !== 'hidden' && s.display !== 'none' && r.left + r.width / 2 > 0 && r.left + r.width / 2 < innerWidth;
    });
  }
  function moveSpot(k) {
    var list = things(), a = spot && document.contains(spot) && spot.getBoundingClientRect(), best = null, low = Infinity;
    list.forEach(function (el) {
      var b = el.getBoundingClientRect();
      if (!a) { if (b.top >= 0 && b.top + b.left / 10 < low) { low = b.top + b.left / 10; best = el; } return; }
      if (el === spot) return;
      var dx = b.left + b.width / 2 - a.left - a.width / 2, dy = b.top + b.height / 2 - a.top - a.height / 2;
      var side = k === KEY.LEFT || k === KEY.RIGHT, main = side ? (k === KEY.RIGHT ? dx : -dx) : (k === KEY.DOWN ? dy : -dy), cross = Math.abs(side ? dy : dx);
      if (main > 4 && main + cross * (side ? 3 : 0.4) < low) { low = main + cross * (side ? 3 : 0.4); best = el; }
    });
    if (best) { if (isText(document.activeElement)) document.activeElement.blur(); spot = best; best.scrollIntoView({ block: 'center' }); }
    drawSpot();
  }
  function drawSpot() {
    var s = ui.spot.style;
    if (on || !spot || !document.contains(spot)) { s.display = 'none'; return; }
    var r = spot.getBoundingClientRect();
    s.display = 'block'; s.left = r.left - 4 + 'px'; s.top = r.top - 4 + 'px'; s.width = r.width + 'px'; s.height = r.height + 'px';
  }

  // ---------- Remote ----------
  var lastPick = 0;
  function pick() {
    var it = current(); if (!it || Date.now() - lastPick < 1500) return;
    lastPick = Date.now(); note('You picked: ' + it.name);
    toast('Opening ' + it.name); insist(it.name);
  }
  window.addEventListener('keydown', function (e) {
    var k = e.keyCode, row = rows[at], handled = true;
    movedAt = Date.now(); if (on && !menuOpen && k >= KEY.LEFT && k <= KEY.DOWN) moved = true;
    if (!ui.root) return;
    if (k === KEY.YELLOW) ui.log.style.display = ui.log.style.display === 'none' ? 'block' : 'none';
    else if (k === KEY.BLUE) tell('#retry');
    else if (!on) {
      var typing = isText(document.activeElement);
      if (k === KEY.DONE || k === KEY.CANCEL) { if (document.activeElement) document.activeElement.blur(); }
      else if (k === KEY.BACK) { if (typing) document.activeElement.blur(); else history.back(); }
      else if (k === KEY.ENTER && spot && document.contains(spot) && !typing) { if (isText(spot)) spot.focus(); else spot.click(); }
      else if (k >= KEY.LEFT && k <= KEY.DOWN && !(typing && (k === KEY.LEFT || k === KEY.RIGHT))) moveSpot(k);
      else handled = false;
    } else if (k === KEY.GREEN) {
      size = (size + 1) % SIZES.length;
      try { localStorage.setItem('nfb-size', size); } catch (x) {}
      measure(); draw(true); toast('Card size: ' + SIZES[size][0]);
    } else if (menuOpen) {
      if (k === KEY.UP || k === KEY.DOWN) { var to = Math.max(0, Math.min(MENU.length - 1, menuAt + (k === KEY.DOWN ? 1 : -1))); menu(true); menuAt = to; [].forEach.call(ui.menu.children, function (r, i) { r.classList.toggle('on', i === to); }); }
      else if (k === KEY.ENTER) menuGo();
      else if (k === KEY.RIGHT || k === KEY.BACK) menu(false);
      else handled = false;
    } else if (k === KEY.RIGHT) { if (row.c < row.items.length - 1) { row.c++; go(); } }
    else if (k === KEY.LEFT) { if (row.c > 0) { row.c--; go(); } else menu(true); }
    else if (k === KEY.DOWN) { if (at < rows.length - 1) { at++; go(); } }
    else if (k === KEY.UP) { if (at > 0) { at--; go(); } }
    else if (k === KEY.ENTER) pick();
    else if (k === KEY.BACK) { if (row.c > 0) { row.c = 0; go(true); } else if (at > 0) { at = 0; go(true); } else menu(true); }
    else handled = false;
    if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // ---------- Setting up ----------
  function make(tag, cls, parent) { var el = document.createElement(tag); if (cls) el.className = cls; parent.appendChild(el); return el; }
  var CSS = [
    'html.nfb-on{overflow-x:hidden}html.nfb-on::-webkit-scrollbar{display:none}html.nfb-on body>*:not(.nfb){visibility:hidden!important}',
    '.nfb{color:#fff;font-family:inherit}.nfb-page{display:none;position:fixed;left:0;top:0;width:100vw;height:100vh;background:#000;overflow:hidden;z-index:2147483600}.nfb-on .nfb-page{display:block}',
    '.nfb-art{position:absolute;right:0;top:0;width:57vw;height:56vh;overflow:hidden}.nfb-art img{width:100%;height:100%;object-fit:cover;transition:opacity .15s}',
    '.nfb-art:after{content:"";position:absolute;left:0;top:0;right:0;bottom:0;background:linear-gradient(90deg,#000 0,rgba(0,0,0,.35) 24%,rgba(0,0,0,0) 48%),linear-gradient(0deg,#000 0,rgba(0,0,0,0) 26%)}',
    '.nfb-info{position:absolute;left:8.3vw;top:5vh;width:41vw;height:44vh}',
    '.nfb-title{height:17.5vh;display:flex;align-items:flex-end}.nfb-title img{display:none;max-width:25vw;max-height:16vh;object-fit:contain;object-position:left bottom}',
    '.nfb-name{font-size:5.4vh;line-height:1.1;font-weight:700;max-height:16.5vh;overflow:hidden}',
    '.nfb-meta{margin-top:2.2vh;height:3vh;font-size:2.5vh;line-height:3vh;color:#d0d0d0}',
    '.nfb-text{margin-top:1.4vh;font-size:2.7vh;line-height:1.38;color:#e8e8e8;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}',
    '.nfb-clip{position:absolute;left:0;right:0;bottom:0;overflow:hidden}.nfb-rows,.nfb-row,.nfb-track{position:absolute;left:0;top:0;will-change:transform}',
    '.nfb-rows,.nfb-track{transition:transform .17s ease-out}.nfb-rows.still,.nfb-rows.still .nfb-track{transition:none}',
    '.nfb-row{width:100vw;opacity:.6}.nfb-row.now{opacity:1}.nfb-head{position:absolute;top:0;height:4.6vh;line-height:3.8vh;font-size:2.8vh;font-weight:600;white-space:nowrap}',
    '.nfb-card{position:absolute;top:0;box-sizing:border-box;padding:1vw .6vw;background:#222;color:#aaa;font-size:2vh;text-align:center;overflow:hidden;border-radius:.35vw}.nfb-card b{position:absolute;left:6%;right:6%;bottom:7%;color:#fff;font-size:2.6vh}.nfb-card canvas,.nfb-card img{position:absolute;left:0;top:0;width:100%;height:100%}',
    '.nfb-ring{position:absolute;box-shadow:0 0 0 .22vw #fff;border-radius:.35vw;pointer-events:none}',
    '.nfb-menu{position:absolute;left:0;top:0;bottom:0;width:7.9vw;background:#000;display:flex;flex-direction:column;justify-content:center;overflow:hidden}.nfb.open .nfb-menu{width:23vw;background:linear-gradient(90deg,#000 70%,rgba(0,0,0,0))}',
    '.nfb-menu div{position:relative;display:flex;align-items:center;height:8vh;padding-left:3.3vw;color:#9a9a9a;font-size:2.9vh;white-space:nowrap}.nfb-menu svg{width:3.2vh;height:3.2vh;flex:none;margin-right:1.7vw;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}',
    '.nfb-menu span{display:none}.nfb.open .nfb-menu span{display:block}.nfb-menu .here{color:#fff}.nfb-menu .here:after{content:"";position:absolute;left:3.3vw;bottom:1.2vh;width:3.2vh;height:.4vh;background:#d22}.nfb-menu .on{color:#fff;font-weight:700}.nfb-menu .on svg{transform:scale(1.15)}',
    '.nfb-wait{display:none;position:absolute;left:0;top:0;right:0;bottom:0;background:#000;padding:47vh 0 0 8.3vw;font-size:3vh;color:#aaa}',
    '.nfb-spot{position:fixed;display:none;border:4px solid #fff;border-radius:6px;box-shadow:0 0 0 2px #000;pointer-events:none;box-sizing:content-box;z-index:2147483620}',
    '.nfb-log{position:fixed;right:2vw;bottom:3vh;max-width:56vw;padding:2vh 1.4vw;background:rgba(0,0,0,.93);border:1px solid #777;border-radius:8px;font:2vh/1.5 monospace;white-space:pre-wrap;z-index:2147483640}',
    '.nfb-toast{position:fixed;left:50%;bottom:5vh;transform:translateX(-50%);padding:1.4vh 1.6vw;background:#fff;color:#111;border-radius:6px;font-size:2.4vh;font-weight:600;opacity:0;transition:opacity .2s;pointer-events:none;z-index:2147483630}'
  ].join('\n');

  function start() {
    if (!document.body) { setTimeout(start, 100); return; }
    try { var sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); document.adoptedStyleSheets = [].concat([].slice.call(document.adoptedStyleSheets), sheet); }
    catch (e) { make('style', '', document.head).textContent = CSS; }
    ui.root = make('div', 'nfb', document.body);
    var page = make('div', 'nfb-page', ui.root);
    ui.art = make('img', '', make('div', 'nfb-art', page)); ui.art.style.opacity = 0;
    var info = make('div', 'nfb-info', page), title = make('div', 'nfb-title', info);
    ui.logo = make('img', '', title); ui.name = make('div', 'nfb-name', title); ui.meta = make('div', 'nfb-meta', info); ui.text = make('div', 'nfb-text', info);
    ui.clip = make('div', 'nfb-clip', page); ui.rows = make('div', 'nfb-rows', ui.clip); ui.ring = make('div', 'nfb-ring', page);
    ui.menu = make('div', 'nfb-menu', page);
    MENU.forEach(function (m) {
      var row = make('div', '', ui.menu), svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      svg.setAttribute('viewBox', '0 0 24 24'); path.setAttribute('d', m[2]); svg.appendChild(path); row.appendChild(svg);
      make('span', '', row).textContent = m[0];
    });
    ui.wait = make('div', 'nfb-wait', page); ui.wait.textContent = 'Loading';
    ui.spot = make('div', 'nfb-spot', ui.root); ui.log = make('div', 'nfb-log', ui.root); ui.log.style.display = 'none'; ui.toast = make('div', 'nfb-toast', ui.root);
    note('Started');
    window.addEventListener('resize', function () { if (on) { measure(); draw(true); } });
    tick(); setInterval(tick, 700);
  }
  var beats = 0;
  function tick() {
    if (!document.body.contains(ui.root)) document.body.appendChild(ui.root);
    var path = location.pathname;
    if (place !== path) { // Netflix's page has moved
      place = path; spot = null; arrived = Date.now();
      if (path !== view && path !== heading) { // not our doing, such as after signing in or choosing a profile
        rows.forEach(function (r) { if (r.box) r.box.remove(); });
        rows = []; at = 0; view = path; moved = false; stale = []; ui.shownId = null;
      }
      if (path === view) heading = null;
      return;
    }
    if (stale.length && Date.now() - arrived > 8000 && path === view) stale = [];
    var fits = /^\/(browse|latest)/.test(view), here = path === view, grew = 0;
    if (!on && fits && !rows.length && document.querySelector('[data-uia="nav-home"]')) rows = remembered(view); // signed in: start from last time's rows
    if (fits && here) grew = readPage();
    if (arrange()) grew = 1;
    // Rows from last time that Netflix has not repeated
    if (here && Date.now() - arrived > 12000 && !moved && rows.some(function (r) { return !r.live; })) {
      rows.slice().forEach(function (r) { if (!r.live) { if (r.box) r.box.remove(); rows.splice(rows.indexOf(r), 1); } });
      at = Math.min(at, Math.max(0, rows.length - 1)); grew = 1;
    }
    var show = fits && rows.length > 0;
    if (show !== on && (show || !fits || (here && !rows.length && !heading))) {
      on = show; document.documentElement.classList.toggle('nfb-on', on);
      if (store) tell(on ? '#lean' : '#full');
      if (on) { spot = null; measure(); menu(false); go(true); note('Rows found: ' + rows.length); }
    }
    if (on && rows.length) {
      [].forEach.call(document.querySelectorAll('video'), function (v) { if (!v.paused) v.pause(); }); // hidden trailers slow the TV down
      if (ui.wait.style.display !== 'none') { ui.wait.style.display = 'none'; go(true); }
      else if (grew) { draw(true); if (!moved || !ui.shownId) details(); }
      if (++beats % 12 === 0 && here) remember();
      findStore(); fetchSome(); wantMore();
      if (beats % 4 === 0) warm();
    }
    drawSpot();
  }
  start();
})();
