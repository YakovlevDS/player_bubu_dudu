/*
 * karaoke.js — широкий поиск текстов песен с таймкодами (LRCLIB + fallback источники)
 * и караоке-оверлей с плавной подсветкой и "заливкой" строки.
 *
 * Подключение (в index.html перед </body>):
 *   <script src="karaoke.js"></script>
 *   <script>
 *     Karaoke.attach(audioElement, () => назваТрекаАбоФайлу);
 *   </script>
 */
(function (root) {
  'use strict';

  var LRCLIB = 'https://lrclib.net/api';
  var LS = 'karaoke:v2:';
  var mem = new Map();

  /* ---------- парсинг и нормализация ---------- */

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

  function cleanNoise(str) {
    return String(str || '')
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[_]+/g, ' ')
      .replace(/^\s*\d{1,3}\s*[.\-_)]\s*/, '')
      .replace(/\s*[\(\[][^\)\]]*(official|lyrics?|audio|video|hd|hq|remaster|live|clip|acoustic|karaoke|feat\.?|ft\.?)[^\)\]]*[\)\]]/ig, ' ')
      .replace(/\s+(feat\.?|ft\.?)\s+.+$/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function parseName(s) {
    var raw = String(s || '').trim();
    var cleaned = cleanNoise(raw);
    var seps = [' - ', ' — ', ' – ', ' − '];
    for (var k = 0; k < seps.length; k++) {
      var idx = cleaned.indexOf(seps[k]);
      if (idx > 0) {
        return {
          artist: cleaned.slice(0, idx).trim(),
          title: cleaned.slice(idx + seps[k].length).trim(),
          raw: raw
        };
      }
    }
    return { artist: '', title: cleaned, raw: raw };
  }

  function buildQueries(meta) {
    var set = new Set();
    var a = cleanNoise(meta.artist || '');
    var t = cleanNoise(meta.title || '');
    var r = cleanNoise(meta.raw || '');

    if (a && t) set.add(a + ' ' + t);
    if (t) set.add(t);
    if (r && r !== a + ' ' + t && r !== t) set.add(r);
    if (a && t) set.add(t + ' ' + a);

    // Вариант без скобок/спецсимволов
    var simpleT = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
    var simpleA = a.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
    if (simpleA && simpleT) set.add(simpleA + ' ' + simpleT);
    if (simpleT && simpleT !== t) set.add(simpleT);

    return Array.from(set).filter(Boolean).slice(0, 5);
  }

  /* ---------- сеть и источники ---------- */

  async function getJSON(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 10000);
    try {
      var r = await fetch(url, { signal: ctrl.signal });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function scoreRecord(rec, meta, duration) {
    if (!rec) return -1e9;
    var synced = rec.syncedLyrics || rec.synced_lyrics || rec.lrc || '';
    var plain = rec.plainLyrics || rec.plain_lyrics || rec.lyrics || '';
    if (!synced && !plain) return -1e9;

    var sc = 0;
    if (rec.instrumental) sc -= 60;
    if (synced) sc += 120;
    else sc += 15;

    var rArtist = cleanNoise(rec.artistName || rec.artist_name || rec.artist || '').toLowerCase();
    var rTitle = cleanNoise(rec.trackName || rec.track_name || rec.title || rec.name || '').toLowerCase();
    var mArtist = cleanNoise(meta.artist || '').toLowerCase();
    var mTitle = cleanNoise(meta.title || '').toLowerCase();

    if (mTitle && rTitle) {
      if (rTitle === mTitle) sc += 35;
      else if (rTitle.indexOf(mTitle) >= 0 || mTitle.indexOf(rTitle) >= 0) sc += 18;
    }
    if (mArtist && rArtist) {
      if (rArtist === mArtist) sc += 30;
      else if (rArtist.indexOf(mArtist) >= 0 || mArtist.indexOf(rArtist) >= 0) sc += 15;
    }
    if (duration && rec.duration) {
      sc -= Math.min(Math.abs(Number(rec.duration) - Number(duration)), 60) * 0.6;
    }
    return sc;
  }

  function bestFromList(list, meta, duration) {
    if (!Array.isArray(list) || !list.length) return null;
    var best = null, bestScore = -1e9;
    for (var i = 0; i < list.length; i++) {
      var rec = list[i];
      var s = scoreRecord(rec, meta, duration);
      if (s > bestScore) {
        bestScore = s;
        best = {
          synced: rec.syncedLyrics || rec.synced_lyrics || rec.lrc || '',
          plain: rec.plainLyrics || rec.plain_lyrics || rec.lyrics || ''
        };
      }
    }
    return best;
  }

  // Источник 1: LRCLIB точный /get + широкий /search по нескольким вариантам запроса
  async function searchLRCLIB(meta, duration) {
    var a = cleanNoise(meta.artist || '');
    var t = cleanNoise(meta.title || '');
    var candidates = [];

    if (a && t) {
      var p = new URLSearchParams({ artist_name: a, track_name: t });
      if (duration) p.set('duration', String(Math.round(duration)));
      try {
        var exact = await getJSON(LRCLIB + '/get?' + p.toString());
        if (exact) candidates.push(exact);
      } catch (e) {}
    }

    var queries = buildQueries(meta);
    for (var i = 0; i < queries.length; i++) {
      try {
        var list = await getJSON(LRCLIB + '/search?q=' + encodeURIComponent(queries[i]));
        if (Array.isArray(list) && list.length) {
          candidates = candidates.concat(list);
          // Если уже нашли хороший синхронизированный вариант по точному запросу, можно остановиться
          var top = bestFromList(candidates, meta, duration);
          if (top && top.synced && scoreRecord(list[0], meta, duration) >= 150) {
            return top;
          }
        }
      } catch (e) {}
    }

    return bestFromList(candidates, meta, duration);
  }

  // Источник 2: запасной публичный поиск текста (lyrics.ovh — обычно plain lyrics)
  async function searchLyricsOVH(meta) {
    var a = cleanNoise(meta.artist || '');
    var t = cleanNoise(meta.title || '');
    if (!a || !t) return null;
    try {
      var data = await getJSON('https://api.lyrics.ovh/v1/' + encodeURIComponent(a) + '/' + encodeURIComponent(t));
      if (data && data.lyrics && String(data.lyrics).trim()) {
        return { synced: '', plain: String(data.lyrics).trim() };
      }
    } catch (e) {}
    return null;
  }

  async function fetchLyrics(meta, duration) {
    var key = (cleanNoise(meta.artist) + '|' + cleanNoise(meta.title) + '|' + cleanNoise(meta.raw)).toLowerCase();
    if (mem.has(key)) return mem.get(key);
    try {
      var cached = localStorage.getItem(LS + key);
      if (cached) {
        var parsed = JSON.parse(cached);
        mem.set(key, parsed);
        return parsed;
      }
    } catch (e) {}

    var anyNetworkOk = false;
    var found = null;

    try {
      found = await searchLRCLIB(meta, duration);
      anyNetworkOk = true;
    } catch (e) {}

    if (!found || (!found.synced && !found.plain)) {
      try {
        var ovh = await searchLyricsOVH(meta);
        anyNetworkOk = true;
        if (ovh && (!found || (!found.synced && ovh.plain))) {
          found = {
            synced: (found && found.synced) || '',
            plain: (found && found.plain) || ovh.plain
          };
        }
      } catch (e) {}
    }

    if (!anyNetworkOk && !found) {
      throw new Error('NO_NETWORK');
    }

    var res = found && (found.synced || found.plain) ? found : null;
    if (res) {
      mem.set(key, res);
      try { localStorage.setItem(LS + key, JSON.stringify(res)); } catch (e) {}
    }
    return res;
  }

  /* ---------- интерфейс ---------- */

  var st = {
    audio: null, getTrack: null, built: false,
    lines: [], els: [], active: -1, synced: false,
    open: false, token: 0, offset: 0, override: null, raf: 0
  };
  var ui = {};

  var CSS = [
    '.kar-btn{position:fixed;right:16px;bottom:16px;z-index:9998;border:0;border-radius:999px;padding:12px 16px;font:600 15px system-ui,sans-serif;background:#ffd54a;color:#1b1b1b;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer}',
    '.kar{position:fixed;inset:0;z-index:9999;display:none;background:rgba(10,10,20,.94);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);color:#fff;font-family:system-ui,sans-serif}',
    '.kar.open{display:block}',
    '.kar-head{position:absolute;top:0;left:0;right:0;height:56px;display:flex;align-items:center;gap:8px;padding:0 12px;z-index:2;background:linear-gradient(rgba(10,10,20,.96),rgba(10,10,20,0))}',
    '.kar-title{flex:1;min-width:0;font-size:14px;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.kar-head button{border:0;border-radius:8px;padding:8px 10px;font:600 13px system-ui,sans-serif;background:rgba(255,255,255,.12);color:#fff;cursor:pointer}',
    '.kar-head button:hover{background:rgba(255,255,255,.2)}',
    '.kar-scroll{position:absolute;inset:0;overflow:auto;padding:45vh 20px;-webkit-overflow-scrolling:touch}',
    '.kline{font-size:clamp(20px,5vw,32px);font-weight:700;line-height:1.3;margin:14px auto;max-width:760px;text-align:center;color:rgba(255,255,255,.32);cursor:pointer;transition:transform .3s}',
    '.kline.past{color:rgba(255,255,255,.5)}',
    '.kline.active{transform:scale(1.04);-webkit-text-fill-color:transparent;color:transparent;background:linear-gradient(90deg,#ffd54a var(--p,0%),rgba(255,255,255,.45) var(--p,0%));-webkit-background-clip:text;background-clip:text}',
    '.kar-msg{position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);text-align:center;padding:0 24px;font-size:16px;line-height:1.5;opacity:.9;max-width:620px;margin:0 auto}',
    '.kar-msg small{display:block;margin-top:10px;font-size:13px;opacity:.7}',
    '.kar-plain{white-space:pre-wrap;text-align:center;font-size:18px;line-height:1.6;max-width:760px;margin:0 auto;color:rgba(255,255,255,.88)}'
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
    var style = el('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    ui.btn = el('button', 'kar-btn', '🎤 Текст');
    ui.btn.onclick = function () { open(); };

    ui.root = el('div', 'kar');
    var head = el('div', 'kar-head');
    ui.title = el('div', 'kar-title');

    var minus = el('button', '', '−0.5с');
    var plus = el('button', '', '+0.5с');
    var retry = el('button', '', '↻');
    var edit = el('button', '', '✎');
    var close_ = el('button', '', '✕');

    minus.title = 'Текст раньше (−0.5с)';
    plus.title = 'Текст позже (+0.5с)';
    retry.title = 'Повторить поиск';
    edit.title = 'Ввести «Исполнитель - Название» вручную';
    close_.title = 'Закрыть';

    minus.onclick = function () { st.offset += 0.5; tick(); };
    plus.onclick = function () { st.offset -= 0.5; tick(); };
    retry.onclick = function () { st.override = null; loadFor(true); };
    edit.onclick = manualSearch;
    close_.onclick = function () { close(); };

    [ui.title, minus, plus, retry, edit, close_].forEach(function (n) { head.appendChild(n); });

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

  function message(text, hint) {
    clearBody();
    ui.scroll.style.padding = '0';
    var box = el('div', 'kar-msg');
    box.appendChild(document.createTextNode(text));
    if (hint) {
      var sm = el('small', '', hint);
      box.appendChild(sm);
    }
    ui.scroll.appendChild(box);
  }

  function render(res) {
    clearBody();
    st.offset = 0;
    var lines = res.synced ? parseLRC(res.synced) : [];
    if (lines.length) {
      ui.scroll.style.padding = '';
      st.synced = true;
      st.lines = lines;
      lines.forEach(function (ln) {
        var d = el('div', 'kline', ln.text || '♪');
        d.onclick = function () {
          if (st.audio) st.audio.currentTime = Math.max(0, ln.t - 0.05);
        };
        ui.scroll.appendChild(d);
        st.els.push(d);
      });
      tick();
    } else if (res.plain) {
      ui.scroll.style.padding = '70px 20px 40px';
      ui.scroll.appendChild(el('div', 'kar-plain', res.plain));
    } else {
      message(
        'Текст для этого трека не найден',
        'Нажмите ✎ вверху и введите «Исполнитель - Название» (например, «Кино - Группа крови»).'
      );
    }
  }

  function findIdx(t) {
    var lo = 0, hi = st.lines.length - 1, r = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (st.lines[mid].t <= t) { r = mid; lo = mid + 1; }
      else hi = mid - 1;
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
    if (!ui.scroll.firstChild) loadFor(false);
  }

  function close() {
    st.open = false;
    if (ui.root) ui.root.classList.remove('open');
    cancelAnimationFrame(st.raf);
  }

  function currentMeta() {
    if (st.override) return st.override;
    var t = st.getTrack ? st.getTrack() : '';
    if (t && typeof t === 'object') {
      return {
        artist: t.artist || '',
        title: t.title || '',
        raw: ((t.artist ? t.artist + ' - ' : '') + (t.title || '')).trim()
      };
    }
    return parseName(t);
  }

  async function loadFor(forceRefresh) {
    build();
    var token = ++st.token;
    var meta = currentMeta();
    var label = (meta.artist ? meta.artist + ' — ' : '') + (meta.title || meta.raw || '');
    ui.title.textContent = label || 'Трек не выбран';

    if (!meta.title && !meta.raw) {
      message(
        'Не удалось определить название трека',
        'Выберите трек в плеере или нажмите ✎ и введите «Исполнитель - Название».'
      );
      return;
    }

    if (forceRefresh) {
      var key = (cleanNoise(meta.artist) + '|' + cleanNoise(meta.title) + '|' + cleanNoise(meta.raw)).toLowerCase();
      mem.delete(key);
      try { localStorage.removeItem(LS + key); } catch (e) {}
    }

    message('Ищу текст в базах…', 'Запрос: ' + (label || meta.raw));

    try {
      var res = await fetchLyrics(meta, st.audio && st.audio.duration);
      if (token !== st.token) return;
      if (!res) {
        message(
          'Текст не найден',
          'Имя файла могло быть без исполнителя или с лишними словами. Нажмите ✎ и укажите «Исполнитель - Название».'
        );
        return;
      }
      render(res);
    } catch (e) {
      if (token !== st.token) return;
      message(
        'Нет доступа к сети, а текст ещё не сохранён в кэше',
        'Проверьте интернет или VPN и нажмите ↻ для повтора.'
      );
    }
  }

  function manualSearch() {
    var m = currentMeta();
    var seed = (m.artist ? m.artist + ' - ' : '') + (m.title || m.raw || '');
    var v = prompt('Введите «Исполнитель - Название» или просто название песни:', seed);
    if (v == null) return;
    v = String(v).trim();
    if (!v) {
      st.override = null;
      loadFor(false);
      return;
    }
    st.override = parseName(v);
    loadFor(true);
  }

  function attach(audio, getTrack) {
    st.audio = audio;
    st.getTrack = getTrack;
    build();
    if (audio) {
      audio.addEventListener('loadedmetadata', function () {
        st.override = null;
        if (st.open || ui.scroll.firstChild) loadFor(false);
      });
      audio.addEventListener('seeked', tick);
    }
  }

  var api = { attach: attach, open: open, close: close, parseLRC: parseLRC, parseName: parseName };
  root.Karaoke = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
