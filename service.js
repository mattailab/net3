/* Netflix Browse 2.1.0 helper. Runs inside TizenBrew's background service on the TV.
   1. Makes the Netflix page identify itself the way the TV's own browser does (real engine version).
   2. When a title is picked, opens the normal Netflix app and searches for it by pressing remote keys.
   3. Brings this app back when you leave Netflix.
   The TV ignores key presses that come from itself, so they go out to a relay on the NAS and
   straight back. The TV asks once for permission. */
'use strict';
var http = require('http'), https = require('https'), crypto = require('crypto'), fs = require('fs');
var page = null, busy = false, waiting = [], trip = 0, remote = null, remoteAt = 0, misses = 0, dialling = false, tries = 0, stopped = false;
var NETFLIX = '3201907018807', TOKEN_FILE = '/home/owner/share/netflixBrowseToken.txt', GAP = 130, RELAY = '192.168.0.246', RELAY_PORT = 8702, STORE_PORT = 8703, tvAgent = '';
if (process.nfTvStop) { try { process.nfTvStop(); } catch (e) {} }

// Small WebSocket client, so nothing else needs downloading
function openSocket(opts, onMessage, onClose, onOpen, onFail) {
  opts.headers = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13,
    'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') };
  var req = (opts.secure ? https : http).request(opts), done = false;
  function fail(e) { if (!done) { done = true; onFail(e); } }
  req.on('error', fail);
  req.on('response', function (res) { res.resume(); fail(new Error('HTTP ' + res.statusCode)); });
  req.on('upgrade', function (res, sock, head) {
    done = true;
    var buf = Buffer.alloc(0), parts = [], closed = false;
    function write(op, data) {
      var n = data.length, h, mask = crypto.randomBytes(4), out = Buffer.alloc(n), i;
      if (n < 126) { h = Buffer.from([128 | op, 128 | n]); }
      else if (n < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 254; h.writeUInt16BE(n, 2); }
      else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 255; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
      for (i = 0; i < n; i++) out[i] = data[i] ^ mask[i & 3];
      if (!closed) sock.write(Buffer.concat([h, mask, out]));
    }
    var conn = {
      send: function (o) { write(1, Buffer.from(JSON.stringify(o))); },
      close: function () { sock.destroy(); }
    };
    function read(chunk) {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        var op = buf[0] & 15, fin = buf[0] & 128, len = buf[1] & 127, at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(2) * 4294967296 + buf.readUInt32BE(6); at = 10; }
        if (buf.length < at + len) return;
        var data = buf.slice(at, at + len);
        buf = buf.slice(at + len);
        if (op === 8) { sock.destroy(); return; }
        if (op === 9) { write(10, data); continue; }
        if (op > 2) continue;
        parts.push(data);
        if (fin) {
          var text = Buffer.concat(parts).toString(), msg = null;
          parts = [];
          try { msg = JSON.parse(text); } catch (e) {}
          if (msg) onMessage(msg, conn);
        }
      }
    }
    sock.on('data', read);
    sock.on('error', function () {});
    sock.on('close', function () { if (!closed) { closed = true; onClose(conn); } });
    onOpen(conn);
    if (head && head.length) read(head);
  });
  req.setTimeout(opts.wait || 4000, function () { if (!done) req.abort(); });
  req.end();
}

// TizenBrew already holds a connection to its own page's debugger: reuse that address
function debuggers() {
  var seen = {};
  return process._getActiveHandles().filter(function (h) {
    var key = h && h.remotePort && h.remoteAddress && h.remoteAddress.replace('::ffff:', '') + ':' + h.remotePort;
    if (!key || seen[key] || [443, 8001, 8002, 8080, 26101, RELAY_PORT, STORE_PORT].indexOf(h.remotePort) >= 0 || h.localPort === 8081) return false;
    seen[key] = true;
    return true;
  }).map(function (h) { return { host: h.remoteAddress.replace('::ffff:', ''), port: h.remotePort }; })
    .concat(lastSeen && !seen[lastSeen.host + ':' + lastSeen.port] ? [lastSeen] : []);
}

function findNetflix(list, cb, read) { // read: some page list did load, so "not there" can be believed
  var d = list.shift();
  if (!d) return cb(null, read);
  var ended = false;
  function next() { if (!ended) { ended = true; findNetflix(list, cb, read); } }
  var req = http.get({ host: d.host, port: d.port, path: '/json', agent: false }, function (res) {
    var body = '';
    res.on('data', function (c) { body += c; });
    res.on('end', function () {
      var hit = null;
      try {
        var pages = JSON.parse(body);
        read = true;
        hit = pages.filter(function (t) { return /^https:\/\/([a-z0-9-]+\.)*netflix\.com\//.test(t.url); })[0];
      } catch (e) {}
      if (!hit || ended) return next();
      ended = true; lastSeen = { host: d.host, port: d.port };
      cb({ host: d.host, port: d.port, id: hit.id });
    });
  });
  req.on('error', next);
  req.setTimeout(2000, function () { req.abort(); next(); });
}

// Messages wait here until the page is ready to show them
function say(text) { waiting.push(text); if (waiting.length > 40) waiting.shift(); flush(); }
var sending = 0;
function flush() {
  if (!page || !waiting.length || sending) return;
  sending = waiting.length;
  page.send({ id: 90, method: 'Runtime.evaluate', params: { returnByValue: true,
    expression: 'window.__nfTvNote9?(' + JSON.stringify(waiting) + '.forEach(window.__nfTvNote9),true):false' } });
}

// ---- Remote keys ----
function readToken() { try { return fs.readFileSync(TOKEN_FILE, 'utf8').replace(/\D/g, ''); } catch (e) { return ''; } }
function dial() {
  if (stopped || dialling || remote) return;
  dialling = true;
  var token = readToken(), over = false;
  tries++;
  function end(why) {
    if (over) return;
    over = true; dialling = false;
    say(/ECONN|EHOST|ENET|hang up|HTTP|aborted/i.test(why) ? 'NAS relay not reachable: ' + why : 'Remote keys: ' + why);
    if (tries < 6) setTimeout(dial, 4000); else say('Remote keys: giving up. Blue tries again.');
  }
  // The TV's certificate is self-signed, so the check is skipped for this connection, which stays on the home network
  openSocket({ secure: true, rejectUnauthorized: false, host: RELAY, port: RELAY_PORT, wait: 10000,
    path: '/api/v2/channels/samsung.remote.control?name=' + encodeURIComponent(Buffer.from('Netflix Keys').toString('base64')) +
      (token ? '&token=' + token : '') }, function (msg, conn) {
    if (msg.event === 'ms.channel.connect') {
      over = true; dialling = false; tries = 0; remote = conn; remoteAt = Date.now();
      if (msg.data && msg.data.token) { try { fs.writeFileSync(TOKEN_FILE, String(msg.data.token)); } catch (e) {} }
      say('REMOTE KEYS READY');
    } else if (/unauthorized|timeOut/.test(msg.event || '')) { end(msg.event); conn.close(); }
  }, function (conn) {
    if (remote === conn) { remote = null; setTimeout(dial, 1000); } else end('closed');
  }, function () { say('Remote keys: choose Allow if the TV asks'); }, function (e) { end(e.message); });
}
var ROWS = ['abcdef', 'ghijkl', 'mnopqr', 'stuvwx', 'yz1234', '567890'];
function times(k, n) { var o = []; while (n-- > 0) o.push(k); return o; }
var TO_SEARCH = times('KEY_RETURN', 8).concat(400, 'KEY_LEFT', 'KEY_ENTER', 'KEY_DOWN', 500);
function searchText(name) {
  var text = name.replace(/\([^)]*\)/g, ' ').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'\u2019.]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  // A dozen characters is normally enough. Sequels need the whole name.
  return text.slice(0, /\d|\b(part|chapter|volume|vol|ii|iii|iv)\b/.test(text) ? 30 : 12).trim();
}
function searchKeys(name) { // starts anywhere in Netflix; numbers are pauses
  var text = searchText(name);
  if (!text) return null;
  var out = TO_SEARCH.slice(), r = 0, c = 0;
  text.split('').forEach(function (ch) {
    if (ch === ' ') { // Up from columns 1-3 reaches space, from 4-6 backspace. Down from space is always b.
      out = out.concat(times('KEY_UP', r + 1), c > 2 ? 'KEY_LEFT' : [], 'KEY_ENTER', 'KEY_DOWN');
      r = 0; c = 1; return;
    }
    var y = 0; while (ROWS[y].indexOf(ch) < 0) y++;
    var x = ROWS[y].indexOf(ch);
    out = out.concat(times(y > r ? 'KEY_DOWN' : 'KEY_UP', Math.abs(y - r)), times(x > c ? 'KEY_RIGHT' : 'KEY_LEFT', Math.abs(x - c)), 'KEY_ENTER');
    r = y; c = x;
  });
  return out.concat(1500, times('KEY_RIGHT', 6 - c), 300, 'KEY_ENTER');
}
function press(mine, list, done) {
  (function next(i) {
    if (mine !== trip || stopped) return;
    if (i >= list.length) return done(true);
    if (typeof list[i] === 'number') return setTimeout(function () { next(i + 1); }, list[i]);
    if (!remote) return done(false);
    remote.send({ method: 'ms.remote.control', params: { Cmd: 'Click', DataOfCmd: list[i], Option: 'false', TypeOfRemote: 'SendRemoteKey' } });
    setTimeout(function () { next(i + 1); }, GAP);
  })(0);
}

// ---- Netflix app ----
function netflixInfo(cb) {
  var ended = false;
  function end(v) { if (!ended) { ended = true; cb(v); } }
  var req = http.get({ host: '127.0.0.1', port: 8001, path: '/api/v2/applications/' + NETFLIX, agent: false }, function (res) {
    var body = '';
    res.on('data', function (d) { body += d; });
    res.on('end', function () { try { end(JSON.parse(body)); } catch (e) { end({}); } });
  });
  req.on('error', function () { end({}); });
  req.setTimeout(2000, function () { req.abort(); end({}); });
}
// Have a working connection to the relay: one that has sat idle for a while may be dead without saying so
function whenRemote(mine, cb) {
  if (remote && Date.now() - remoteAt > 180000) { var old = remote; remote = null; old.close(); }
  if (remote) return cb(true);
  var waited = 0;
  tries = 0; dial();
  (function check() {
    if (mine !== trip) return;
    if (remote) return cb(true);
    if (++waited > 48) return cb(false);
    setTimeout(check, 250);
  })();
}
function pick(name, searchOnly) {
  var keys = searchOnly ? TO_SEARCH : searchKeys(name);
  if (!keys) return say('Could not make a search from that name');
  var mine = ++trip;
  netflixInfo(function (before) {
    if (mine !== trip) return;
    say('Opening Netflix');
    tizen.application.launch(NETFLIX, function () {
      var checks = 0, opened = Date.now();
      (function shown() {
        netflixInfo(function (now) {
          if (mine !== trip) return;
          if (now.visible !== true) {
            if (++checks > 30) return say('Netflix did not come up');
            return setTimeout(shown, 400);
          }
          waitForReturn(mine);
          whenRemote(mine, function (ok) {
            if (!ok) return say('Could not reach the NAS relay, so nothing was typed');
            // Started from scratch: wait for the profile screen and choose the highlighted profile
            var settle = Math.max(200, (before.running === false ? 9000 : 900) - (Date.now() - opened));
            var lead = before.running === false ? [settle, 'KEY_ENTER', 5000] : [settle];
            press(mine, lead.concat(keys), function (sent) {
              remoteAt = Date.now();
              say(sent ? (name ? 'Searched for ' + name : 'Search is open') : 'Lost the remote connection while typing');
            });
          });
        });
      })();
    }, function (e) { say('Could not open Netflix: ' + (e && e.name || e)); });
  });
}
function waitForReturn(mine) {
  var away = 0;
  (function check() {
    if (mine !== trip || stopped) return;
    netflixInfo(function (info) {
      if (mine !== trip) return;
      if (info.visible === true) away = 0; else if (info.visible === false) away++;
      if (away < 2) return setTimeout(check, 1000);
      trip++;
      tizen.application.launch(tizen.application.getAppInfo().packageId + '.TizenBrewStandalone', function () {}, function (e) { say('Could not return: ' + (e && e.name || e)); });
    });
  })();
}

// ---- Netflix page ----
// Pictures: requests the page makes under /__nfb/ are answered from the store on the NAS
function watch(conn, lean) {
  conn.send({ id: 13, method: 'Fetch.enable', params: { patterns: [{ urlPattern: 'https://www.netflix.com/__nfb/*' }].concat(lean ? [{ urlPattern: '*.nflxso.net/*', resourceType: 'Image' }] : []) } });
}
function fromStore(conn, p) {
  if (p.request.url.indexOf('https://www.netflix.com/__nfb/') !== 0) return conn.send({ id: 72, method: 'Fetch.failRequest', params: { requestId: p.requestId, errorReason: 'BlockedByClient' } });
  var ended = false;
  function answer(code, type, body) {
    if (ended) return;
    ended = true;
    conn.send({ id: 70, method: 'Fetch.fulfillRequest', params: { requestId: p.requestId, responseCode: code,
      responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Cache-Control', value: code === 200 ? 'max-age=86400' : 'no-store' }], body: body.toString('base64') } });
  }
  var route = p.request.url.replace(/^https:\/\/www\.netflix\.com\/__nfb/, '');
  var req = http.get({ host: RELAY, port: STORE_PORT, path: route, headers: { 'X-TV-Agent': tvAgent }, agent: false }, function (res) {
    var parts = [];
    res.on('data', function (d) { parts.push(d); });
    res.on('end', function () { answer(res.statusCode, res.headers['content-type'] || 'text/plain', Buffer.concat(parts)); });
  });
  req.on('error', function () { answer(504, 'text/plain', Buffer.from('')); });
  req.setTimeout(route === '/health' ? 3000 : 30000, function () { req.abort(); answer(504, 'text/plain', Buffer.from('')); });
}
var lastToken = '', lastSeen = null;

function attach(target) {
  busy = true;
  openSocket({ host: target.host, port: target.port, path: '/devtools/page/' + target.id }, function (msg, conn) {
    if (msg.id === 1) {
      var info = String(msg.result && msg.result.result && msg.result.result.value || '').split('|'), ua = info[0];
      var had = /Chrome\/\d/.test(ua);
      var engine = (ua.match(/Chrome\/(\d{2,3}\.[\d.]+)/) || ua.match(/Gecko\) (?:Version\/)?(\d{2,3}\.[\d.]+)/) || [])[1];
      var tz = (ua.match(/Tizen ([\d.]+)/) || [])[1];
      if (!engine || !tz) return say('Unknown browser ' + ua.slice(-60));
      var sb = { '6.5': '5.0', '7.0': '6.0', '8.0': '7.0', '9.0': '8.0' }[tz] || '6.0';
      tvAgent = 'Mozilla/5.0 (SMART-TV; Linux; Tizen ' + tz +
        ') AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/' + sb + ' Chrome/' + engine + ' TV Safari/537.36';
      conn.send({ id: 2, method: 'Network.setUserAgentOverride', params: { userAgent: tvAgent } });
      if (!had && info[1] !== 'true') conn.send({ id: 3, method: 'Page.navigate', params: { url: 'https://www.netflix.com/browse' } });
      dial();
    } else if (msg.id === 90) {
      if (msg.result && msg.result.result && msg.result.result.value) waiting.splice(0, sending);
      sending = 0;
    }
    else if (msg.method === 'Fetch.requestPaused') fromStore(conn, msg.params);
    else if (msg.method === 'Runtime.bindingCalled' && msg.params.name === 'nfTvPick9') {
      var name = String(msg.params.payload).slice(0, 160);
      var ask = name.match(/^(\d+-\d+):(.*)$/);
      if (ask) { // the page repeats a pick until it hears back, in case it got lost
        conn.send({ id: 91, method: 'Runtime.evaluate', params: { expression: 'window.__nfTvHeard&&window.__nfTvHeard("' + ask[1] + '")' } });
        if (ask[1] === lastToken) return;
        lastToken = ask[1]; name = ask[2];
      }
      // With pictures coming from the NAS, stop Netflix's hidden page downloading its own
      if (name === '#lean' || name === '#full') watch(conn, name === '#lean');
      else if (name === '#retry') { tries = 0; dial(); }
      else if (name === '#search') pick('', true);
      else pick(name);
    }
  }, function (conn) { if (page === conn) page = null; }, function (conn) {
    page = conn; busy = false; sending = 0;
    conn.send({ id: 10, method: 'Runtime.enable' });
    watch(conn, false);
    conn.send({ id: 11, method: 'Runtime.addBinding', params: { name: 'nfTvPick9' } });
    conn.send({ id: 1, method: 'Runtime.evaluate', params: { expression: "[navigator.userAgent,!!document.querySelector('.nfb-row')].join('|')", returnByValue: true } });
  }, function () { busy = false; });
}
var ticks = 0;
var timer = setInterval(function () {
  flush();
  if (busy || (page && ++ticks % 3)) return;   // look less often once connected
  busy = true;
  findNetflix(debuggers(), function (target, read) {
    busy = false;
    misses = target ? 0 : read ? misses + 1 : misses;   // a slow answer while the TV is busy does not count
    if (misses >= 6 && page) { page.close(); page = null; }   // left Netflix: put the identity back
    if (target && !page) attach(target);
  });
}, 1000);
process.nfTvStop = function () { stopped = true; clearInterval(timer); if (page) page.close(); if (remote) remote.close(); };
