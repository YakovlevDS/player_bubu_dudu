/*
 * karaoke.js — підтягує тексти пісень з інтернету (LRCLIB, з таймкодами)
 * і показує їх як караоке: поточний рядок підсвічується і "заливається"
 * золотим кольором разом із музикою.
 *
 * Підключення (в index.html перед </body>):
 *   <script src="karaoke.js"></script>
 *   <script>
 *     Karaoke.attach(audioElement, () => назваТрекаАбоФайлу);
 *   </script>
 *
 * Другий аргумент повертає або рядок ("Artist - Title.mp3"),
 * або об'єкт { artist: '...', title: '...' }.
 */
(function (root) {
  'use strict';

  var API = 'https://lrclib.net/api';
  var LS = 'karaoke:v1:';
  var mem = new Map();

  /* ---------- парсинг ---------- */

  function parseLRC(lrc) {
    var out = [];
    var re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    String(lrc || '').split(/\r?\n/).forEach(function (raw) {
      var times = [], m, last = 0;
      re.lastIndex = 0;
      while ((m = re.exec(raw))) {
        var frac = m[3] ? parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) / 1000 : 0;
        times.push(+m[1] * 60 + +m[2] + frac);
        last = re.lastIndex;
      }
      if (!times.length) return;
      var text = raw.slice(last).trim();
      times.forEach(function (t) { out.push({ t: t, text: text }); });
    });
    return out.sort(function (a, b) { return a.t - b.t; });
  }

  function parseName(s) {
    s = String(s || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/_/g, ' ');
    s = s.replace(/^\s*\d{1,3}\s*[.\-)]\s*/, '');
    s = s.replace(/\s*[\(\[][^\)\]]*(official|lyrics?|audio|video|hd|hq|remaster)[^\)\]]*[\)\]]/ig, '');
    s = s.trim();
    var i = s.indexOf(' - ');
    if (i > 0) return { artist: s.slice(0, i).trim(), title: s.slice(i + 3).trim() };
    return { artist: '', title: s };
  }

  /* ---------- мережа ---------- */

  async function getJSON(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 12000);
    try {
      var r = await fetch(url, { signal: ctrl.signal });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function pick(list, duration) {
    var best = null, bs = -1e9;
    list.forEach(function (r) {
      var sc = 0;
      if (r.instrumental) sc -= 50;
      if (r.syncedLyrics) sc += 100;
      else if (r.plainLyrics) sc += 10;
      else sc -= 1000;
      if (duration && r.duration) sc -= Math.min(Math.abs(r.duration - duration), 60);
      if (sc > bs) { bs = sc; best = r; }
    });
    return best;
  }

  // повертає {synced, plain} або null (не знайдено); кидає помилку, якщо немає мережі
  async function fetchLyrics(meta, duration) {
    var key = (meta.artist + '|' + meta.title).toLowerCase();
    if (mem.has(key)) return mem.get(key);
    try {
      var c = localStorage.getItem(LS + key);
      if (c) { var o = JSON.parse(c); mem.set(key, o); return o; }
    } catch (e) {}

    var rec = null;
    if (meta.artist && meta.title) {
      var p = new URLSearchParams({ artist_name: meta.artist, track_name: meta.title });
      if (duration) p.set('duration', String(Math.round(duration)));
      try { rec = await getJSON(API + '/get?' + p.toString()); } catch (e) {}
    }
    if (!rec || !(rec.syncedLyrics || rec.plainLyrics)) {
      var q = (meta.artist ? meta.artist + ' ' : '') + meta.title;
      var list = await getJSON(API + '/search?q=' + encodeURIComponent(q));
      rec = Array.isArray(list) ? pick(list, duration) : null;
    }
    var res = rec && (rec.syncedLyrics || rec.plainLyrics)
      ? { synced: rec.syncedLyrics || '', plain: rec.plainLyrics || '' }
      : null;
    if (res) {
      mem.set(key, res);
      try { localStorage.setItem(LS + key, JSON.stringify(res)); } catch (e) {}
    }
    return res;
  }

  /* ---------- інтерфейс ---------- */

  var st = {
    audio: null, getTrack: null, built: false,
    lines: [], els: [], active: -1, synced: false,
    open: false, token: 0, offset: 0, override: null, raf: 0
  };
  var ui = {};

  var CSS = [
    '.kar-btn{position:fixed;right:16px;bottom:16px;z-index:9998;border:0;border-radius:999px;padding:12px 16px;font:600 15px system-ui,sans-serif;background:#ffd54a;color:#1b1b1b;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer}',
    '.kar{position:fixed;inset:0;z-index:9999;display:none;background:rgba(10,10,20,.93);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);color:#fff;font-family:system-ui,sans-serif}',
    '.kar.open{display:block}',
    '.kar-head{position:absolute;top:0;left:0;right:0;height:56px;display:flex;align-items:center;gap:8px;padding:0 12px;z-index:2;background:linear-gradient(rgba(10,10,20,.95),rgba(10,10,20,0))}',
    '.kar-title{flex:1;min-width:0;font-size:14px;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.kar-head button{border:0;border-radius:8px;padding:8px 10px;font:600 13px system-ui,sans-serif;background:rgba(255,255,255,.12);color:#fff;cursor:pointer}',
    '.kar-scroll{position:absolute;inset:0;overflow:auto;padding:45vh 20px;-webkit-overflow-scrolling:touch}',
    '.kline{font-size:clamp(20px,5vw,32px);font-weight:700;line-height:1.3;margin:14px auto;max-width:760px;text-align:center;color:rgba(255,255,255,.32);cursor:pointer;transition:transform .3s}',
    '.kline.past{color:rgba(255,255,255,.5)}',
    '.kline.active{transform:scale(1.04);-webkit-text-fill-color:transparent;color:transparent;background:linear-gradient(90deg,#ffd54a var(--p,0%),rgba(255,255,255,.45) var(--p,0%));-webkit-background-clip:text;background-clip:text}',
    '.kar-msg{position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);text-align:center;padding:0 24px;font-size:18px;opacity:.8}',
    '.kar-plain{white-space:pre-wrap;text-align:center;font-size:18px;line-height:1.6;max-width:760px;margin:0 auto;color:rgba(255,255,255,.85)}'
  ].join('\n');

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function build() {
    if (st.built) return;
    st.built = true;
    var style = el('style'); style.textContent = CSS; document.head.appendChild(style);

    ui.btn = el('button', 'kar-btn', '🎤 Текст');
    ui.btn.onclick = function () { open(); };

    ui.root = el('div', 'kar');
    var head = el('div', 'kar-head');
    ui.title = el('div', 'kar-title');
    var minus = el('button', '', '−0.5с');
    var plus = el('button', '', '+0.5с');
    var edit = el('button', '', '✎');
    var close_ = el('button', '', '✕');
    minus.title = 'Текст раніше'; plus.title = 'Текст пізніше'; edit.title = 'Знайти вручну';
    minus.onclick = function () { st.offset += 0.5; };   // текст йде раніше
    plus.onclick = function () { st.offset -= 0.5; };    // текст йде пізніше
    edit.onclick = manualSearch;
    close_.onclick = function () { close(); };
    [ui.title, minus, plus, edit, close_].forEach(function (n) { head.appendChild(n); });

    ui.scroll = el('div', 'kar-scroll');
    ui.root.appendChild(ui.scroll);
    ui.root.appendChild(head);

    document.body.appendChild(ui.btn);
    document.body.appendChild(ui.root);
  }

  function clearBody() {
    ui.scroll.innerHTML = '';
    st.lines = []; st.els = []; st.active = -1; st.synced = false;
  }

  function message(text) {
    clearBody();
    ui.scroll.style.padding = '0';
    ui.scroll.appendChild(el('div', 'kar-msg', text));
  }

  function render(res) {
    clearBody();
    st.offset = 0;
    var lines = res.synced ? parseLRC(res.synced) : [];
    if (lines.length) {
      ui.scroll.style.padding = '';
      st.synced = true;
      st.lines = lines;
      lines.forEach(function (ln, i) {
        var d = el('div', 'kline', ln.text || '♪');
        d.onclick = function () { st.audio.currentTime = Math.max(0, ln.t - 0.05); };
        ui.scroll.appendChild(d);
        st.els.push(d);
      });
      tick();
    } else if (res.plain) {
      ui.scroll.style.padding = '70px 20px 40px';
      ui.scroll.appendChild(el('div', 'kar-plain', res.plain));
    } else {
      message('Для цього треку тексту немає (інструментал?)');
    }
  }

  function findIdx(t) {
    var lo = 0, hi = st.lines.length - 1, r = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (st.lines[mid].t <= t) { r = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return r;
  }

  function setActive(i) {
    st.active = i;
    st.els.forEach(function (d, k) {
      d.className = 'kline' + (k < i ? ' past' : k === i ? ' active' : '');
      if (k !== i) d.style.removeProperty('--p');
    });
    if (i >= 0) {
      var d = st.els[i];
      ui.scroll.scrollTo({
        top: d.offsetTop - ui.scroll.clientHeight / 2 + d.clientHeight / 2,
        behavior: 'smooth'
      });
    }
  }

  function tick() {
    if (!st.synced || !st.audio) return;
    var t = st.audio.currentTime + st.offset;
    var i = findIdx(t);
    if (i !== st.active) setActive(i);
    if (i >= 0 && st.lines[i].text) {
      var cur = st.lines[i], next = st.lines[i + 1];
      var span = next ? next.t - cur.t : 4;
      span = Math.min(span, Math.max(1.2, cur.text.length * 0.09));
      var p = Math.max(0, Math.min(1, (t - cur.t) / span));
      st.els[i].style.setProperty('--p', (p * 100).toFixed(1) + '%');
    }
  }

  function loop() {
    tick();
    if (st.open) st.raf = requestAnimationFrame(loop);
  }

  function open() {
    build();
    st.open = true;
    ui.root.classList.add('open');
    cancelAnimationFrame(st.raf);
    loop();
    if (!st.lines.length && !ui.scroll.firstChild) loadFor();
  }

  function close() {
    st.open = false;
    if (ui.root) ui.root.classList.remove('open');
    cancelAnimationFrame(st.raf);
  }

  function currentMeta() {
    if (st.override) return st.override;
    var t = st.getTrack ? st.getTrack() : '';
    if (t && typeof t === 'object') return { artist: t.artist || '', title: t.title || '' };
    return parseName(t);
  }

  async function loadFor() {
    build();
    var token = ++st.token;
    var meta = currentMeta();
    ui.title.textContent = (meta.artist ? meta.artist + ' — ' : '') + (meta.title || '');
    if (!meta.title) { message('Не вдалося визначити назву треку'); return; }
    message('Шукаю текст…');
    try {
      var res = await fetchLyrics(meta, st.audio && st.audio.duration);
      if (token !== st.token) return;               // трек уже змінився
      if (!res) { message('Текст не знайдено. Спробуйте ✎ (Виконавець - Назва)'); return; }
      render(res);
    } catch (e) {
      if (token !== st.token) return;
      message('Немає інтернету, а цього тексту ще немає в кеші');
    }
  }

  function manualSearch() {
    var m = currentMeta();
    var v = prompt('Виконавець - Назва', (m.artist ? m.artist + ' - ' : '') + m.title);
    if (!v) return;
    st.override = parseName(v);
    loadFor();
  }

  function attach(audio, getTrack) {
    st.audio = audio;
    st.getTrack = getTrack;
    build();
    audio.addEventListener('loadedmetadata', function () {
      st.override = null;
      loadFor();
    });
    audio.addEventListener('seeked', tick);
  }

  var api = { attach: attach, open: open, close: close, parseLRC: parseLRC, parseName: parseName };
  root.Karaoke = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
