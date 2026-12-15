/*
 * karaoke.js — поиск текстов песен (LRCLIB + lyrics.ovh) и распознавание музыки
 * по звуку с микрофона / мелодии (AudD / ACRCloud / Shazam-совместимые API + быстрые ссылки).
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
  var LS = 'karaoke:v3:';
  var mem = new Map();

  // Опциональные ключи распознавания звука по мелодии/аудио (если захотите подключить своё API):
  // Можно задать глобально перед подключением karaoke.js:
  // window.KARAOKE_AUDIO_CONFIG = { auddToken: '', acrHost: '', acrKey: '', acrSecret: '' };
  var CFG = Object.assign({
    auddToken: '',
    acrHost: '',
    acrKey: '',
    acrSecret: ''
  }, (root && root.KARAOKE_AUDIO_CONFIG) || {});

  /* ---------- парсинг и нормализация ---------- */

  function parseTimeTag(mm, ss, fracStr) {
    var frac = fracStr ? parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10) / 1000 : 0;
    return (+mm) * 60 + (+ss) + frac;
  }

  function parseEnhancedLine(rawText, lineStart) {
    // Matches enhanced inline tags like <00:12.34>word
    var tagRe = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
    var matches = [];
    var m;
    while ((m = tagRe.exec(rawText))) {
      matches.push({
        t: parseTimeTag(m[1], m[2], m[3]),
        idx: m.index,
        end: tagRe.lastIndex
      });
    }
    var plain = rawText.replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '').replace(/\s{2,}/g, ' ').trim();
    if (!matches.length) {
      return { text: plain, words: null };
    }
    var words = [];
    for (var i = 0; i < matches.length; i++) {
      var curM = matches[i];
      var nextM = matches[i + 1];
      var seg = rawText.slice(curM.end, nextM ? nextM.idx : rawText.length);
      var cleanSeg = seg.replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '');
      if (!cleanSeg.trim()) continue;
      var startT = Math.max(lineStart, curM.t);
      var endT = nextM ? Math.max(startT + 0.08, nextM.t) : startT + Math.max(0.45, cleanSeg.trim().length * 0.08);
      words.push({ text: cleanSeg, start: startT, end: endT });
    }
    return { text: plain, words: words.length ? words : null };
  }

  function parseLRC(lrc) {
    var out = [];
    var re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    String(lrc || '').split(/\r?\n/).forEach(function (raw) {
      var times = [], m, last = 0;
      re.lastIndex = 0;
      while ((m = re.exec(raw))) {
        times.push(parseTimeTag(m[1], m[2], m[3]));
        last = re.lastIndex;
      }
      if (!times.length) return;
      var body = raw.slice(last).trim();
      times.forEach(function (t) {
        var parsed = parseEnhancedLine(body, t);
        out.push({ t: t, text: parsed.text, words: parsed.words });
      });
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

    var simpleT = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
    var simpleA = a.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
    if (simpleA && simpleT) set.add(simpleA + ' ' + simpleT);
    if (simpleT && simpleT !== t) set.add(simpleT);

    return Array.from(set).filter(Boolean).slice(0, 5);
  }

  /* ---------- сеть и поиск текстов ---------- */

  async function getJSON(url, opts) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 11000);
    try {
      var r = await fetch(url, Object.assign({ signal: ctrl.signal }, opts || {}));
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
      var diff = Math.abs(Number(rec.duration) - Number(duration));
      if (diff <= 3) sc += 25;
      else if (diff <= 8) sc += 8;
      else sc -= Math.min(diff, 120) * 1.4;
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
          var top = bestFromList(candidates, meta, duration);
          if (top && top.synced && scoreRecord(list[0], meta, duration) >= 150) {
            return top;
          }
        }
      } catch (e) {}
    }

    return bestFromList(candidates, meta, duration);
  }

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

  /* ---------- распознавание по звуку / мелодии с микрофона ---------- */

  function pickMimeType() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
    var list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < list.length; i++) {
      if (MediaRecorder.isTypeSupported(list[i])) return list[i];
    }
    return '';
  }

  async function recordMicSnippet(seconds, onProgress) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Микрофон или MediaRecorder не поддерживается в этом браузере/контексте (нужен HTTPS).');
    }
    var stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true }
    });
    try {
      var mime = pickMimeType();
      var rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      var chunks = [];
      rec.ondataavailable = function (e) {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      var stopped = new Promise(function (resolve, reject) {
        rec.onstop = resolve;
        rec.onerror = function (ev) { reject(ev.error || new Error('Ошибка записи с микрофона')); };
      });

      rec.start(250);
      var total = seconds || 7;
      for (var s = 1; s <= total; s++) {
        if (onProgress) onProgress(s, total);
        await new Promise(function (r) { setTimeout(r, 1000); });
      }
      if (rec.state !== 'inactive') rec.stop();
      await stopped;

      var type = rec.mimeType || mime || (chunks[0] && chunks[0].type) || 'audio/webm';
      return new Blob(chunks, { type: type });
    } finally {
      stream.getTracks().forEach(function (tr) { tr.stop(); });
    }
  }

  // Распознавание через AudD (если указан auddToken в KARAOKE_AUDIO_CONFIG)
  async function recognizeViaAudD(blob) {
    if (!CFG.auddToken) return null;
    var fd = new FormData();
    fd.append('api_token', CFG.auddToken);
    fd.append('file', blob, 'sample.webm');
    fd.append('return', 'timecode,apple_music,spotify');
    var data = await getJSON('https://api.audd.io/', { method: 'POST', body: fd });
    if (data && data.status === 'success' && data.result) {
      return {
        artist: data.result.artist || '',
        title: data.result.title || '',
        album: data.result.album || '',
        source: 'AudD'
      };
    }
    return null;
  }

  // Пользовательский хук для любого API распознавания мелодии / humming / Shazam / ACRCloud:
  // window.KARAOKE_RECOGNIZE_AUDIO = async (blob) => ({ artist, title })
  async function recognizeAudioBlob(blob) {
    if (typeof root.KARAOKE_RECOGNIZE_AUDIO === 'function') {
      var customRes = await root.KARAOKE_RECOGNIZE_AUDIO(blob);
      if (customRes && (customRes.artist || customRes.title)) {
        return {
          artist: customRes.artist || '',
          title: customRes.title || '',
          source: customRes.source || 'Custom API'
        };
      }
    }
    if (CFG.auddToken) {
      var auddRes = await recognizeViaAudD(blob);
      if (auddRes && (auddRes.artist || auddRes.title)) return auddRes;
    }
    return null;
  }

  /* ---------- интерфейс ---------- */

  var st = {
    audio: null, getTrack: null, built: false,
    lines: [], els: [], active: -1, synced: false,
    open: false, token: 0, offset: 0, override: null, raf: 0, listening: false, userScrolling: false, scrollTimer: 0, followMode: true, currentKey: '', onLine: null
  };
  var ui = {};

  var CSS = [
    '.kar-btn{position:fixed;right:16px;bottom:16px;z-index:9998;border:0;border-radius:999px;padding:12px 16px;font:600 15px system-ui,sans-serif;background:#ffd54a;color:#1b1b1b;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer}',
    '.kar{position:fixed;inset:0;z-index:9999;display:none;background:rgba(10,10,20,.94);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);color:#fff;font-family:system-ui,sans-serif}',
    '.kar.open{display:block}',
    '.kar-head{position:absolute;top:0;left:0;right:0;height:56px;display:flex;align-items:center;gap:6px;padding:0 12px;z-index:2;background:linear-gradient(rgba(10,10,20,.96),rgba(10,10,20,0))}',
    '.kar-title{flex:1;min-width:0;font-size:14px;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.kar-head button{border:0;border-radius:8px;padding:8px 9px;font:600 13px system-ui,sans-serif;background:rgba(255,255,255,.12);color:#fff;cursor:pointer}',
    '.kar-head button:hover{background:rgba(255,255,255,.2)}',
    '.kar-head button.busy{background:#ffd54a;color:#1b1b1b}',
    '.kar-scroll{position:absolute;inset:0;overflow:auto;padding:45vh 20px;-webkit-overflow-scrolling:touch}',
    '.kline{font-size:clamp(20px,5vw,32px);font-weight:700;line-height:1.3;margin:14px auto;max-width:760px;text-align:center;color:rgba(255,255,255,.32);cursor:pointer;transition:transform .3s}',
    '.kline.past{color:rgba(255,255,255,.5)}',
    '.kline.active{transform:scale(1.04);-webkit-text-fill-color:transparent;color:transparent;background:linear-gradient(90deg,#ffd54a var(--p,0%),rgba(255,255,255,.45) var(--p,0%));-webkit-background-clip:text;background-clip:text}',
    '.kline.has-words.active{-webkit-text-fill-color:initial;color:rgba(255,255,255,.52);background:none}',
    '.kword{display:inline;background:linear-gradient(90deg,#ffd54a var(--wp,0%),rgba(255,255,255,.52) var(--wp,0%));-webkit-background-clip:text;background-clip:text;color:transparent}',
    '.kline:not(.active) .kword{background:none;-webkit-text-fill-color:initial;color:inherit}',
    '.kar-head .kar-sync-tag{font-size:12px;padding:4px 8px;border-radius:999px;background:rgba(255,213,74,.16);color:#ffd54a;white-space:nowrap}',
    '.kar-msg{position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);text-align:center;padding:0 24px;font-size:16px;line-height:1.55;opacity:.92;max-width:640px;margin:0 auto}',
    '.kar-msg small{display:block;margin-top:10px;font-size:13px;opacity:.75}',
    '.kar-links{margin-top:16px;display:flex;flex-wrap:wrap;gap:8px;justify-content:center}',
    '.kar-links a{display:inline-block;padding:8px 12px;border-radius:999px;background:rgba(255,255,255,.14);color:#ffd54a;text-decoration:none;font-size:13px;font-weight:600}',
    '.kar-links a:hover{background:rgba(255,255,255,.24)}',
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

    ui.syncTag = el('span', 'kar-sync-tag', '0.0с');
    ui.syncTag.title = 'Текущее смещение синхронизации (нажмите для сброса в 0.0с)';
    ui.syncTag.style.cursor = 'pointer';
    ui.syncTag.onclick = function () { setOffset(0); };

    var minus = el('button', '', '−0.25с');
    var plus = el('button', '', '+0.25с');
    var listen = el('button', '', '🎧 Звук');
    var retry = el('button', '', '↻');
    var edit = el('button', '', '✎');
    var close_ = el('button', '', '✕');

    minus.title = 'Текст раньше (−0.5с)';
    plus.title = 'Текст позже (+0.5с)';
    listen.title = 'Послушать звук/мелодию с микрофона и найти песню';
    retry.title = 'Повторить поиск текста';
    edit.title = 'Ввести «Исполнитель - Название» вручную';
    close_.title = 'Закрыть';

    ui.listenBtn = listen;

    minus.onclick = function () { setOffset(st.offset - 0.25); };
    plus.onclick = function () { setOffset(st.offset + 0.25); };
    listen.onclick = function () { listenAndFind(); };
    retry.onclick = function () { st.override = null; loadFor(true); };
    edit.onclick = manualSearch;
    close_.onclick = function () { close(); };

    [ui.title, ui.syncTag, minus, plus, listen, retry, edit, close_].forEach(function (n) { head.appendChild(n); });

    ui.scroll = el('div', 'kar-scroll');
    ui.scroll.addEventListener('scroll', function () {
      st.userScrolling = true;
      clearTimeout(st.scrollTimer);
      st.scrollTimer = setTimeout(function () { st.userScrolling = false; }, 1800);
    }, { passive: true });
    ui.root.appendChild(ui.scroll);
    ui.root.appendChild(head);

    document.body.appendChild(ui.btn);
    document.body.appendChild(ui.root);
  }

  function offsetStorageKey(key) {
    return LS + 'offset:' + (key || 'default');
  }

  function formatOffset(val) {
    var rounded = Math.round(val * 100) / 100;
    return (rounded > 0 ? '+' : '') + rounded.toFixed(2).replace(/\.00$/, '.0').replace(/(\.\d)0$/, '$1') + 'с';
  }

  function updateSyncTag() {
    if (!ui.syncTag) return;
    ui.syncTag.textContent = formatOffset(st.offset);
  }

  function setOffset(val) {
    st.offset = Math.max(-30, Math.min(30, Math.round(val * 100) / 100));
    updateSyncTag();
    if (st.currentKey) {
      try {
        if (Math.abs(st.offset) < 0.01) localStorage.removeItem(offsetStorageKey(st.currentKey));
        else localStorage.setItem(offsetStorageKey(st.currentKey), String(st.offset));
      } catch (e) {}
    }
    st.active = -1;
    tick();
  }

  function loadSavedOffset(key) {
    st.currentKey = key || '';
    var saved = 0;
    if (key) {
      try {
        var raw = localStorage.getItem(offsetStorageKey(key));
        if (raw != null && raw !== '' && isFinite(Number(raw))) {
          saved = Math.max(-30, Math.min(30, Number(raw)));
        }
      } catch (e) {}
    }
    st.offset = saved;
    updateSyncTag();
  }

  function clearBody() {
    ui.scroll.innerHTML = '';
    st.lines = []; st.els = []; st.active = -1; st.synced = false;
    if (typeof st.onLine === 'function') st.onLine('', { index: -1, synced: false, line: null });
  }

  function renderSearchLinks(box, queryText) {
    var q = encodeURIComponent(queryText || '');
    var wrap = el('div', 'kar-links');

    var shazam = el('a', '', '🎵 Shazam');
    shazam.href = 'https://www.shazam.com/search/' + q;
    shazam.target = '_blank';
    shazam.rel = 'noopener noreferrer';

    var genius = el('a', '', '📖 Genius');
    genius.href = 'https://genius.com/search?q=' + q;
    genius.target = '_blank';
    genius.rel = 'noopener noreferrer';

    var web = el('a', '', '🌐 Поиск в сети');
    web.href = 'https://www.google.com/search?q=' + encodeURIComponent((queryText || '') + ' текст песни');
    web.target = '_blank';
    web.rel = 'noopener noreferrer';

    wrap.appendChild(shazam);
    wrap.appendChild(genius);
    wrap.appendChild(web);
    box.appendChild(wrap);
  }

  function message(text, hint, linkQuery) {
    clearBody();
    ui.scroll.style.padding = '0';
    var box = el('div', 'kar-msg');
    box.appendChild(document.createTextNode(text));
    if (hint) {
      box.appendChild(el('small', '', hint));
    }
    if (linkQuery) {
      renderSearchLinks(box, linkQuery);
    }
    ui.scroll.appendChild(box);
  }

  function render(res, foundMeta, trackKey) {
    clearBody();
    loadSavedOffset(trackKey || st.currentKey);
    st.userScrolling = false;
    if (foundMeta && (foundMeta.artist || foundMeta.title)) {
      ui.title.textContent = (foundMeta.artist ? foundMeta.artist + ' — ' : '') + (foundMeta.title || '');
    }
    var lines = res.synced ? parseLRC(res.synced) : [];
    if (lines.length) {
      ui.scroll.style.padding = '';
      st.synced = true;
      st.lines = lines;
      lines.forEach(function (ln) {
        var d = el('div', 'kline' + (ln.words ? ' has-words' : ''));
        if (ln.words && ln.words.length) {
          ln.wordEls = [];
          ln.words.forEach(function (w) {
            var sp = el('span', 'kword', w.text);
            d.appendChild(sp);
            ln.wordEls.push(sp);
          });
        } else {
          d.textContent = ln.text || '♪';
        }
        d.onclick = function () {
          if (st.audio) st.audio.currentTime = Math.max(0, ln.t - st.offset - 0.05);
        };
        ui.scroll.appendChild(d);
        st.els.push(d);
      });
      tick();
    } else if (res.plain) {
      ui.scroll.style.padding = '70px 20px 40px';
      ui.scroll.appendChild(el('div', 'kar-plain', res.plain));
    } else {
      var m = currentMeta();
      var q = ((m.artist ? m.artist + ' ' : '') + (m.title || m.raw || '')).trim();
      message(
        'Текст для этого трека не найден',
        'Нажмите ✎ чтобы ввести название вручную или 🎧 Звук для распознавания по звуку.',
        q || null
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
    if (typeof st.onLine === 'function') {
      var lineObj = i >= 0 && st.lines[i] ? st.lines[i] : null;
      st.onLine(lineObj ? (lineObj.text || '♪') : '', { index: i, synced: st.synced, line: lineObj });
    }
    if (i >= 0 && !st.userScrolling && st.open) {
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
      if (cur.words && cur.wordEls && cur.wordEls.length === cur.words.length) {
        var totalChars = 0;
        var doneChars = 0;
        for (var wIdx = 0; wIdx < cur.words.length; wIdx++) {
          var wObj = cur.words[wIdx];
          var wEl = cur.wordEls[wIdx];
          var len = Math.max(1, wObj.text.trim().length);
          totalChars += len;
          var wp = 0;
          if (t >= wObj.end) wp = 1;
          else if (t > wObj.start) {
            wp = Math.max(0, Math.min(1, (t - wObj.start) / Math.max(0.08, wObj.end - wObj.start)));
          }
          wEl.style.setProperty('--wp', (wp * 100).toFixed(1) + '%');
          doneChars += len * wp;
        }
        st.els[i].style.setProperty('--p', ((doneChars / Math.max(1, totalChars)) * 100).toFixed(1) + '%');
      } else {
        var rawSpan = next ? (next.t - cur.t) : 5;
        if (rawSpan <= 0.25) rawSpan = Math.max(2.0, cur.text.length * 0.095);
        var nextStart = next ? next.t : (cur.t + rawSpan);
        var usable = Math.max(1.2, nextStart - cur.t - 0.15);
        var span = Math.max(1.4, Math.min(usable, 15));
        var p = Math.max(0, Math.min(1, (t - cur.t) / span));
        st.els[i].style.setProperty('--p', (p * 100).toFixed(1) + '%');
      }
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

  async function listenAndFind() {
    build();
    if (!st.open) open();
    if (st.listening) return;
    st.listening = true;
    if (ui.listenBtn) ui.listenBtn.classList.add('busy');

    var token = ++st.token;
    try {
      message(
        'Слушаю мелодию / звук с микрофона…',
        'Поднесите устройство к источнику звука или напойте мелодию (7 сек.)'
      );
      var blob = await recordMicSnippet(7, function (sec, total) {
        if (token !== st.token) return;
        message(
          'Слушаю мелодию… ' + sec + '/' + total + ' сек.',
          'Записываю фрагмент аудио для распознавания'
        );
      });
      if (token !== st.token) return;

      message('Распознаю трек по аудиоотпечатку…', 'Проверяю подключённый сервис распознавания музыки');
      var rec = await recognizeAudioBlob(blob);
      if (token !== st.token) return;

      if (rec && (rec.artist || rec.title)) {
        st.override = {
          artist: rec.artist || '',
          title: rec.title || '',
          raw: ((rec.artist ? rec.artist + ' - ' : '') + (rec.title || '')).trim()
        };
        await loadFor(true);
      } else {
        var m = currentMeta();
        var fallbackQ = ((m.artist ? m.artist + ' ' : '') + (m.title || m.raw || '')).trim();
        message(
          'Распознавание по звуку в браузере не настроено или не нашло совпадение',
          'Прямой доступ к закрытым серверам Shazam из браузера без ключа/сервера недоступен. Можно указать токен AudD (KARAOKE_AUDIO_CONFIG.auddToken), свой хук KARAOKE_RECOGNIZE_AUDIO, ввести название вручную (✎) или открыть внешний поиск:',
          fallbackQ || 'песня мелодия'
        );
      }
    } catch (err) {
      if (token !== st.token) return;
      var m2 = currentMeta();
      var q2 = ((m2.artist ? m2.artist + ' ' : '') + (m2.title || m2.raw || '')).trim();
      message(
        'Не удалось записать или распознать звук',
        err && err.message ? err.message : 'Разрешите доступ к микрофону и проверьте подключение к интернету.',
        q2 || null
      );
    } finally {
      st.listening = false;
      if (ui.listenBtn) ui.listenBtn.classList.remove('busy');
    }
  }

  async function loadFor(forceRefresh) {
    build();
    var token = ++st.token;
    var meta = currentMeta();
    var trackKey = (cleanNoise(meta.artist) + '|' + cleanNoise(meta.title) + '|' + cleanNoise(meta.raw)).toLowerCase();
    loadSavedOffset(trackKey);
    var label = (meta.artist ? meta.artist + ' — ' : '') + (meta.title || meta.raw || '');
    ui.title.textContent = label || 'Трек не выбран';

    if (!meta.title && !meta.raw) {
      message(
        'Не удалось определить название трека',
        'Выберите трек в плеере, нажмите 🎧 Звук для прослушивания с микрофона или ✎ для ручного ввода.',
        null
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
        var q = ((meta.artist ? meta.artist + ' ' : '') + (meta.title || meta.raw || '')).trim();
        message(
          'Текст не найден',
          'Попробуйте 🎧 Звук (послушать с микрофона), ✎ (ввести «Исполнитель - Название») или откройте внешний поиск:',
          q
        );
        return;
      }
      render(res, meta, trackKey);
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

  function onLineChange(fn) {
    st.onLine = typeof fn === 'function' ? fn : null;
  }

  function startBackgroundSync() {
    cancelAnimationFrame(st.raf);
    (function bgLoop() {
      if (st.synced && st.audio && !st.audio.paused) {
        tick();
      }
      st.raf = requestAnimationFrame(bgLoop);
    })();
  }

  function attach(audio, getTrack) {
    st.audio = audio;
    st.getTrack = getTrack;
    build();
    startBackgroundSync();
    if (audio) {
      audio.addEventListener('loadedmetadata', function () {
        st.override = null;
        loadFor(false);
      });
      audio.addEventListener('play', function () {
        if (!st.lines.length && currentMeta().title) loadFor(false);
        tick();
      });
      audio.addEventListener('timeupdate', tick);
      audio.addEventListener('seeked', function () { st.active = -1; tick(); });
      audio.addEventListener('ratechange', function () { st.active = -1; tick(); });
    }
  }

  var api = {
    attach: attach,
    open: open,
    close: close,
    listen: listenAndFind,
    onLineChange: onLineChange,
    parseLRC: parseLRC,
    parseName: parseName
  };
  root.Karaoke = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
