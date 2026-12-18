/* Alam Reader — ad-free offline EPUB reader. All books stay on the device (IndexedDB). */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  // ---------- settings ----------
  const DEFAULTS = { theme: 'light', fontSize: 100, lineHeight: 1.5, margin: 1, font: '', flow: 'paginated',
    justify: false, wake: false, sort: 'recent', spread: true };
  const MARGINS = [6, 16, 30, 52];
  const MARGIN_LABEL = ['XS', 'S', 'M', 'L'];
  let S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('ar-settings') || '{}'));
  const saveSettings = () => localStorage.setItem('ar-settings', JSON.stringify(S));

  const THEMES = {
    light: { bg: '#ffffff', fg: '#1d1d1b', link: '#1f6f5c' },
    sepia: { bg: '#f4ecd8', fg: '#3b2f22', link: '#8a5a2b' },
    dark:  { bg: '#1e2124', fg: '#d6d3cc', link: '#5fbf9f' },
    black: { bg: '#000000', fg: '#b9b6ae', link: '#5fbf9f' },
  };

  function applyAppTheme() {
    document.body.dataset.theme = S.theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    meta.content = { light: '#f6f4ef', sepia: '#efe6d4', dark: '#16181a', black: '#000000' }[S.theme];
  }
  applyAppTheme();

  // ---------- helpers ----------
  const status = (msg, ms = 2500) => {
    const el = $('#status');
    el.textContent = msg; el.classList.remove('hidden');
    clearTimeout(status.t);
    if (ms) status.t = setTimeout(() => el.classList.add('hidden'), ms);
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const placeholder = (b) => `<div class="ph" style="background:linear-gradient(160deg,hsl(${hue(b.title)} 35% 38%),hsl(${(hue(b.title) + 40) % 360} 40% 22%))">${esc(b.title)}</div>`;
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const coverURLs = new Map();
  const coverURL = (b) => {
    if (!b.cover) return null;
    if (!coverURLs.has(b.id)) coverURLs.set(b.id, URL.createObjectURL(b.cover));
    return coverURLs.get(b.id);
  };

  async function hashBuffer(buf) {
    if (crypto.subtle) {
      const d = await crypto.subtle.digest('SHA-1', buf);
      return Array.from(new Uint8Array(d)).map(x => x.toString(16).padStart(2, '0')).join('');
    }
    return 'b' + buf.byteLength + '-' + Date.now();
  }

  // ---------- import ----------
  async function importFiles(files) {
    files = Array.from(files || []);
    if (!files.length) return;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    let ok = 0, dup = 0, bad = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      status(`Adding ${i + 1}/${files.length}: ${f.name}`, 0);
      try {
        const r = await importOne(f);
        if (r === 'dup') dup++; else ok++;
      } catch (e) {
        console.error(e); bad++;
      }
    }
    const parts = [];
    if (ok) parts.push(`${ok} added`);
    if (dup) parts.push(`${dup} already in library`);
    if (bad) parts.push(`${bad} could not be read (EPUB only)`);
    status(parts.join(' · ') || 'Nothing added', 4000);
    renderLibrary();
  }

  async function importOne(file) {
    const buf = await file.arrayBuffer();
    // EPUB is a zip: must start with "PK"
    const sig = new Uint8Array(buf, 0, 2);
    if (sig[0] !== 0x50 || sig[1] !== 0x4b) throw new Error('Not an EPUB/zip');
    const id = await hashBuffer(buf);
    if (await DB.get('books', id)) return 'dup';

    const book = ePub(buf.slice(0));
    let meta = {}, cover = null;
    try {
      meta = await withTimeout(book.loaded.metadata, 15000);
      const cu = await withTimeout(book.coverUrl(), 8000).catch(() => null);
      if (cu) cover = await shrinkCover(await (await fetch(cu)).blob());
    } finally {
      try { book.destroy(); } catch (_) {}
    }
    const title = (meta.title || file.name.replace(/\.epub$/i, '')).trim();
    await DB.put('files', { id, data: new Blob([buf], { type: 'application/epub+zip' }) });
    await DB.put('books', {
      id, title, author: (meta.creator || '').trim(), lang: meta.language || '', cover,
      size: buf.byteLength, fileName: file.name, added: Date.now(), lastRead: 0, pct: 0, cfi: null,
      locations: null, bookmarks: [],
    });
    return 'ok';
  }

  function withTimeout(p, ms) {
    return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  }

  async function shrinkCover(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const w = 300, h = Math.round(bmp.height * (w / bmp.width));
      if (bmp.width <= w) return blob;
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
    } catch (_) { return blob; }
  }

  // Files shared to the app through Android's "Share" menu land in the inbox store (see sw.js)
  async function drainInbox() {
    try {
      const items = await DB.all('inbox');
      if (!items.length) return;
      await DB.clear('inbox');
      const files = items.map(it => new File([it.blob], it.name || 'book.epub'));
      await importFiles(files);
    } catch (e) { console.warn('inbox', e); }
  }

  // ---------- library ----------
  let libBooks = [];
  async function renderLibrary() {
    libBooks = await DB.all('books');
    const q = $('#libSearch').value.trim().toLowerCase();
    let list = libBooks.filter(b => !q || (b.title + ' ' + b.author).toLowerCase().includes(q));
    const sorters = {
      recent: (a, b) => Math.max(b.lastRead, b.added) - Math.max(a.lastRead, a.added),
      title: (a, b) => a.title.localeCompare(b.title),
      author: (a, b) => (a.author || '~').localeCompare(b.author || '~') || a.title.localeCompare(b.title),
      added: (a, b) => b.added - a.added,
    };
    list.sort(sorters[S.sort] || sorters.recent);

    $('#empty').classList.toggle('hidden', libBooks.length > 0);
    $('#grid').innerHTML = list.map(b => {
      const url = coverURL(b);
      const pct = Math.round((b.pct || 0) * 100);
      return `<div class="book" data-id="${b.id}">
        <div class="cover">${url ? `<img src="${url}" alt="" loading="lazy">` : placeholder(b)}
          ${pct > 0 ? `<div class="bar" style="width:${pct}%"></div>` : ''}
          ${!b.lastRead ? '<span class="badge">NEW</span>' : ''}${pct >= 99 ? '<span class="badge">DONE</span>' : ''}</div>
        <div class="t">${esc(b.title)}</div><div class="a">${esc(b.author)}${pct > 0 && pct < 99 ? ' · ' + pct + '%' : ''}</div>
      </div>`;
    }).join('');

    const last = libBooks.filter(b => b.lastRead && (b.pct || 0) < 0.99).sort((a, b) => b.lastRead - a.lastRead)[0];
    const cont = $('#continue');
    if (last && !q) {
      const url = coverURL(last);
      cont.innerHTML = `${url ? `<img src="${url}" alt="">` : `<div class="ph" style="width:54px;height:80px;border-radius:4px;background:hsl(${hue(last.title)} 35% 35%);font-size:9px">${esc(last.title)}</div>`}
        <div class="cinfo"><div class="label">Continue reading</div><div class="t">${esc(last.title)}</div>
        <div class="muted small">${esc(last.author)} · ${Math.round((last.pct || 0) * 100)}%</div></div><div style="font-size:22px">›</div>`;
      cont.dataset.id = last.id;
      cont.classList.remove('hidden');
    } else cont.classList.add('hidden');
  }

  // tap = open, long-press = menu
  let pressT = null, pressed = false;
  $('#grid').addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.book'); if (!el) return;
    pressed = false;
    pressT = setTimeout(() => { pressed = true; showBookMenu(el.dataset.id); }, 550);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => $('#grid').addEventListener(ev, () => clearTimeout(pressT)));
  $('#grid').addEventListener('pointermove', (e) => { if (Math.abs(e.movementY) > 3) clearTimeout(pressT); });
  $('#grid').addEventListener('click', (e) => {
    const el = e.target.closest('.book'); if (!el || pressed) return;
    openBook(el.dataset.id);
  });
  $('#grid').addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.book'); if (!el) return;
    e.preventDefault(); clearTimeout(pressT); pressed = true; showBookMenu(el.dataset.id);
  });
  $('#continue').addEventListener('click', () => openBook($('#continue').dataset.id));
  $('#libSearch').addEventListener('input', debounce(renderLibrary, 150));
  $('#fileInput').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
  $('#libThemeBtn').addEventListener('click', () => {
    S.theme = (S.theme === 'dark' || S.theme === 'black') ? 'light' : 'dark'; saveSettings(); applyAppTheme();
  });
  $('#sortBtn').addEventListener('click', () => {
    const order = ['recent', 'title', 'author', 'added'];
    const names = { recent: 'Recently read', title: 'Title', author: 'Author', added: 'Date added' };
    S.sort = order[(order.indexOf(S.sort) + 1) % order.length]; saveSettings();
    status('Sort: ' + names[S.sort], 1500); renderLibrary();
  });

  let menuId = null;
  function showBookMenu(id) {
    const b = libBooks.find(x => x.id === id); if (!b) return;
    menuId = id;
    $('#bmTitle').textContent = b.title;
    $('#bmInfo').textContent = [b.author, (b.size / 1048576).toFixed(1) + ' MB', Math.round((b.pct || 0) * 100) + '% read',
      (b.bookmarks || []).length + ' bookmarks'].filter(Boolean).join(' · ');
    $('#bookMenu').classList.remove('hidden');
  }
  const hideMenu = () => $('#bookMenu').classList.add('hidden');
  $('#bmCancel').onclick = hideMenu;
  $('#bookMenu').addEventListener('click', (e) => { if (e.target.id === 'bookMenu') hideMenu(); });
  $('#bmOpen').onclick = () => { hideMenu(); openBook(menuId); };
  $('#bmReset').onclick = async () => {
    const b = await DB.get('books', menuId); b.cfi = null; b.pct = 0; b.lastRead = 0;
    await DB.put('books', b); hideMenu(); renderLibrary();
  };
  $('#bmDelete').onclick = async () => {
    const b = libBooks.find(x => x.id === menuId);
    if (!confirm(`Remove "${b.title}" from this device?`)) return;
    await DB.del('books', menuId); await DB.del('files', menuId);
    if (coverURLs.has(menuId)) { URL.revokeObjectURL(coverURLs.get(menuId)); coverURLs.delete(menuId); }
    hideMenu(); renderLibrary();
  };

  // ---------- reader ----------
  let book = null, rendition = null, rec = null, toc = [], loc = null, locReady = false, openSeq = 0;

  const persist = debounce(async () => { if (rec) await DB.put('books', rec); }, 800);

  async function openBook(id) {
    const seq = ++openSeq;
    rec = await DB.get('books', id);
    const file = await DB.get('files', id);
    if (!rec || !file) { status('Book file missing'); return; }
    $('#library').classList.add('hidden');
    $('#reader').classList.remove('hidden');
    $('#loading').classList.remove('hidden');
    $('#loadingText').textContent = 'Opening…';
    $('#rTitle').textContent = rec.title;
    $('#rChapter').textContent = rec.author || '';
    if (!history.state || !history.state.reader) history.pushState({ reader: 1 }, '');

    try {
      book = ePub(await file.data.arrayBuffer());
      await book.ready;
      if (seq !== openSeq) return;
      const nav = await book.loaded.navigation;
      toc = flattenToc(nav.toc || []);
      buildRendition(rec.cfi);
      await rendition.started;
      await displayAt(rec.cfi);
    } catch (e) {
      console.error(e);
      status('Could not open this book: ' + (e.message || e), 5000);
      closeBook();
      return;
    } finally {
      $('#loading').classList.add('hidden');
    }
    rec.lastRead = Date.now(); persist();
    showChrome(true); setTimeout(() => { if (!panelOpen()) showChrome(false); }, 1800);
    if (!localStorage.getItem('ar-hinted')) {
      localStorage.setItem('ar-hinted', '1');
      $('#tapHint').classList.remove('hidden'); setTimeout(() => $('#tapHint').classList.add('hidden'), 3500);
    }
    setupLocations(seq);
    if (S.wake) wake(true);
  }

  async function displayAt(cfi) {
    try { await rendition.display(cfi || undefined); }
    catch (e) { console.warn('bad cfi, starting at beginning', e); await rendition.display(); }
  }

  function buildRendition() {
    applyMargins();
    const opts = { width: '100%', height: '100%', spread: S.spread ? 'auto' : 'none', minSpreadWidth: 700, flow: S.flow, allowScriptedContent: false };
    if (S.flow !== 'paginated') opts.manager = 'continuous';
    rendition = book.renderTo('viewer', opts);
    rendition.hooks.content.register((contents) => injectStyle(contents));
    rendition.themes.fontSize(S.fontSize + '%');
    rendition.on('relocated', onRelocated);
    rendition.on('click', onFrameClick);
    rendition.on('touchstart', onTouchStart);
    rendition.on('touchend', onTouchEnd);
    rendition.on('keyup', onKey);
    rendition.on('rendered', () => updateBookmarkBtn());
  }

  function styleText() {
    const t = THEMES[S.theme];
    let css = `html, body { background: ${t.bg} !important; color: ${t.fg} !important; }
      body * { color: inherit !important; background-color: transparent !important; border-color: ${t.fg}33 !important; }
      a, a * { color: ${t.link} !important; }
      p, li, div, blockquote, dd, span { line-height: ${S.lineHeight} !important; }
      img, svg, video { max-width: 100% !important; height: auto; }
      ::selection { background: ${t.link}55; }`;
    if (S.font) css += `\nbody, p, li, div, span, blockquote, h1, h2, h3, h4, h5, h6 { font-family: ${S.font} !important; }`;
    if (S.justify) css += `\np, li, blockquote { text-align: justify !important; hyphens: auto; -webkit-hyphens: auto; }`;
    if (S.theme === 'dark' || S.theme === 'black') css += `\nimg { filter: brightness(.85); }`;
    return css;
  }
  function injectStyle(contents) {
    const doc = contents.document;
    let st = doc.getElementById('ar-style');
    if (!st) { st = doc.createElement('style'); st.id = 'ar-style'; doc.head.appendChild(st); }
    st.textContent = styleText();
  }
  function restyle() {
    if (!rendition) return;
    rendition.getContents().forEach(injectStyle);
    rendition.themes.fontSize(S.fontSize + '%');
  }
  function applyMargins() {
    const m = MARGINS[S.margin];
    const v = $('#viewer'); v.style.left = m + 'px'; v.style.right = m + 'px';
  }

  function flattenToc(items, depth = 0, out = []) {
    for (const it of items) {
      out.push({ label: (it.label || '').trim(), href: it.href, depth });
      if (it.subitems && it.subitems.length) flattenToc(it.subitems, depth + 1, out);
    }
    return out;
  }
  function spineIndexOf(href) {
    if (!book || !href) return -1;
    const s = book.spine.get(href.split('#')[0]);
    return s ? s.index : -1;
  }
  function chapterFor(spineIdx) {
    let best = null;
    for (const t of toc) {
      const i = t._idx ?? (t._idx = spineIndexOf(t.href));
      if (i > -1 && i <= spineIdx && (!best || i >= best._idx)) best = t;
    }
    return best;
  }

  function onRelocated(location) {
    loc = location;
    const start = location.start;
    rec.cfi = start.cfi;
    rec.lastRead = Date.now();
    if (locReady) {
      rec.pct = location.atEnd ? 1 : book.locations.percentageFromCfi(start.cfi);
      $('#progress').value = Math.round(rec.pct * 1000);
    }
    const pctTxt = locReady ? Math.round(rec.pct * 100) + '%' : '…';
    $('#pct').textContent = pctTxt;
    $('#miniPct').textContent = pctTxt;
    const ch = chapterFor(start.index);
    const chLabel = ch ? ch.label : '';
    $('#rChapter').textContent = chLabel || rec.author || '';
    $('#miniChapter').textContent = chLabel;
    const d = start.displayed;
    if (d && S.flow === 'paginated' && d.total) {
      const left = d.total - d.page;
      $('#pageInfo').textContent = `Page ${d.page} of ${d.total} in chapter` + (left ? ` · ${left} left` : '');
    } else $('#pageInfo').textContent = '';
    updateBookmarkBtn();
    persist();
  }

  function setupLocations(seq) {
    locReady = false;
    $('#progress').disabled = true;
    const done = () => {
      if (seq !== openSeq) return;
      locReady = true; $('#progress').disabled = false;
      if (rendition && rendition.currentLocation()) {
        const cl = rendition.currentLocation();
        if (cl && cl.start) onRelocated(cl);
      }
    };
    if (rec.locations) {
      try { book.locations.load(rec.locations); done(); return; } catch (_) {}
    }
    $('#pct').textContent = 'Calculating pages…';
    book.locations.generate(1200).then(() => {
      if (seq !== openSeq) return;
      rec.locations = book.locations.save();
      persist();
      done();
    }).catch(e => console.warn('locations', e));
  }

  async function closeBook() {
    openSeq++;
    if (rec) await DB.put('books', rec);
    try { if (book) book.destroy(); } catch (_) {}
    book = null; rendition = null; loc = null; locReady = false;
    $('#viewer').innerHTML = '';
    closePanels();
    wake(false);
    $('#reader').classList.add('hidden');
    $('#library').classList.remove('hidden');
    renderLibrary();
  }

  async function reflow() {
    if (!book) return;
    const cfi = rec.cfi;
    $('#loading').classList.remove('hidden'); $('#loadingText').textContent = 'Re-laying out…';
    try { rendition.destroy(); } catch (_) {}
    $('#viewer').innerHTML = '';
    buildRendition();
    await displayAt(cfi);
    $('#loading').classList.add('hidden');
  }

  // ---------- navigation & gestures ----------
  const next = () => rendition && rendition.next();
  const prev = () => rendition && rendition.prev();

  const chromeOn = () => !$('#reader').classList.contains('chrome-off');
  function showChrome(on) { $('#reader').classList.toggle('chrome-off', !on); }
  const panelOpen = () => !$('#tocPanel').classList.contains('hidden') || !$('#settingsPanel').classList.contains('hidden');
  function closePanels() { $('#tocPanel').classList.add('hidden'); $('#settingsPanel').classList.add('hidden'); }

  function handleTap(xRatio) {
    if (panelOpen()) { closePanels(); return; }
    if (S.flow !== 'paginated') { showChrome(!chromeOn()); return; }
    if (xRatio < 0.28) { if (chromeOn()) showChrome(false); prev(); }
    else if (xRatio > 0.72) { if (chromeOn()) showChrome(false); next(); }
    else showChrome(!chromeOn());
  }

  let touch = null, swiped = false;
  function onTouchStart(e) {
    const t = e.changedTouches[0];
    touch = { x: t.screenX, y: t.screenY, time: Date.now() };
    swiped = false;
  }
  function onTouchEnd(e) {
    if (!touch) return;
    const t = e.changedTouches[0];
    const dx = t.screenX - touch.x, dy = t.screenY - touch.y, dt = Date.now() - touch.time;
    touch = null;
    if (S.flow === 'paginated' && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
      swiped = true;
      if (dx < 0) next(); else prev();
    }
  }
  function onFrameClick(e) {
    if (swiped) { swiped = false; return; }
    const sel = e.view && e.view.getSelection && e.view.getSelection();
    if (sel && String(sel).trim()) return;
    if (e.target.closest && e.target.closest('a[href]')) return; // let links (footnotes) work
    const frame = e.view && e.view.frameElement;
    const left = frame ? frame.getBoundingClientRect().left : 0;
    const x = left + e.clientX;
    const vw = window.innerWidth;
    handleTap(x / vw);
  }
  // taps / swipes in margins outside the iframe
  $('#viewer').addEventListener('click', (e) => { if (e.target.tagName !== 'IFRAME') handleTap(e.clientX / window.innerWidth); });
  $('#viewer').addEventListener('touchstart', onTouchStart, { passive: true });
  $('#viewer').addEventListener('touchend', onTouchEnd, { passive: true });

  function onKey(e) {
    if ($('#reader').classList.contains('hidden')) return;
    if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') next();
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') prev();
  }
  document.addEventListener('keyup', onKey);

  window.addEventListener('popstate', () => {
    if ($('#reader').classList.contains('hidden')) return;
    if (panelOpen()) { closePanels(); history.pushState({ reader: 1 }, ''); return; }
    closeBook();
  });
  $('#backBtn').onclick = () => history.back();

  $('#progress').addEventListener('input', (e) => {
    if (!locReady) return;
    const p = e.target.value / 1000;
    $('#pct').textContent = Math.round(p * 100) + '%';
  });
  $('#progress').addEventListener('change', (e) => {
    if (!locReady) return;
    const cfi = book.locations.cfiFromPercentage(e.target.value / 1000);
    if (cfi) rendition.display(cfi);
  });

  let lastW = window.innerWidth;
  window.addEventListener('resize', debounce(() => {
    if (!rendition) return;
    const w = window.innerWidth, crossed = (lastW >= 700) !== (w >= 700);
    lastW = w;
    if (crossed) reflow(); else rendition.resize();
  }, 300));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (rec && book) DB.put('books', rec); }
    else if (S.wake && book) wake(true);
  });

  // ---------- contents / bookmarks / search panel ----------
  $('#tocBtn').onclick = () => { renderToc(); renderMarks(); $('#tocPanel').classList.remove('hidden'); };
  $$('.tab').forEach(tb => tb.onclick = () => {
    $$('.tab').forEach(x => x.classList.toggle('active', x === tb));
    ['toc', 'marks', 'find'].forEach(n => $('#tab-' + n).classList.toggle('hidden', n !== tb.dataset.tab));
    if (tb.dataset.tab === 'find') setTimeout(() => $('#findInput').focus(), 50);
  });
  $$('[data-close]').forEach(b => b.onclick = () => $('#' + b.dataset.close).classList.add('hidden'));

  function renderToc() {
    const cur = loc ? chapterFor(loc.start.index) : null;
    $('#tab-toc').innerHTML = toc.length ? toc.map((t, i) =>
      `<button class="toc-item ${t.depth === 1 ? 'sub' : t.depth > 1 ? 'sub2' : ''} ${t === cur ? 'current' : ''}" data-i="${i}">${esc(t.label || 'Untitled')}</button>`
    ).join('') : '<div class="empty-note">This book has no table of contents.</div>';
    $$('#tab-toc .toc-item').forEach(b => b.onclick = () => { closePanels(); showChrome(false); rendition.display(toc[b.dataset.i].href); });
    const curEl = $('#tab-toc .current'); if (curEl) curEl.scrollIntoView({ block: 'center' });
  }

  function renderMarks() {
    const marks = (rec.bookmarks || []).slice().sort((a, b) => a.pct - b.pct);
    $('#tab-marks').innerHTML = marks.length ? marks.map(m =>
      `<div class="mark"><button class="toc-item" data-cfi="${esc(m.cfi)}">${esc(m.label || 'Bookmark')}
        <small>${m.pct != null ? Math.round(m.pct * 100) + '% · ' : ''}${new Date(m.created).toLocaleDateString()}${m.text ? ' · “' + esc(m.text) + '…”' : ''}</small></button>
        <button class="icon-btn" data-del="${esc(m.cfi)}" aria-label="Delete bookmark">🗑</button></div>`
    ).join('') : '<div class="empty-note">No bookmarks yet. Tap ☆ while reading to add one.</div>';
    $$('#tab-marks [data-cfi]').forEach(b => b.onclick = () => { closePanels(); showChrome(false); rendition.display(b.dataset.cfi); });
    $$('#tab-marks [data-del]').forEach(b => b.onclick = () => {
      rec.bookmarks = rec.bookmarks.filter(m => m.cfi !== b.dataset.del); persist(); renderMarks(); updateBookmarkBtn();
    });
  }

  function currentMark() {
    if (!loc || !rec.bookmarks || !rec.bookmarks.length) return null;
    const cfi = new ePub.CFI();
    return rec.bookmarks.find(m => {
      try { return cfi.compare(m.cfi, loc.start.cfi) >= 0 && cfi.compare(m.cfi, loc.end.cfi) <= 0; } catch (_) { return false; }
    }) || null;
  }
  function updateBookmarkBtn() {
    const on = !!currentMark();
    $('#bookmarkBtn').textContent = on ? '★' : '☆';
    $('#bookmarkBtn').style.color = on ? 'var(--accent)' : '';
  }
  $('#bookmarkBtn').onclick = async () => {
    if (!loc) return;
    const existing = currentMark();
    rec.bookmarks = rec.bookmarks || [];
    if (existing) {
      rec.bookmarks = rec.bookmarks.filter(m => m !== existing); status('Bookmark removed', 1200);
    } else {
      let text = '';
      try { const r = await book.getRange(loc.start.cfi); text = (r && r.toString() || '').trim().slice(0, 60); } catch (_) {}
      const ch = chapterFor(loc.start.index);
      rec.bookmarks.push({ cfi: loc.start.cfi, label: ch ? ch.label : rec.title, pct: locReady ? rec.pct : null, created: Date.now(), text });
      status('Bookmarked', 1200);
    }
    persist(); updateBookmarkBtn();
  };

  $('#findForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#findInput').value.trim();
    const out = $('#findResults');
    if (q.length < 2) { out.innerHTML = '<div class="empty-note">Type at least 2 letters.</div>'; return; }
    out.innerHTML = '<div class="empty-note">Searching…</div>';
    const results = [];
    const thisBook = book;
    for (const item of book.spine.spineItems) {
      if (thisBook !== book) return;
      try {
        await item.load(book.load.bind(book));
        const found = item.find(q);
        item.unload();
        const ch = chapterFor(item.index);
        found.forEach(f => results.push({ cfi: f.cfi, excerpt: f.excerpt, ch: ch ? ch.label : '' }));
      } catch (_) {}
      if (results.length >= 200) break;
    }
    if (!results.length) { out.innerHTML = `<div class="empty-note">No matches for “${esc(q)}”.</div>`; return; }
    const re = new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
    out.innerHTML = `<div class="empty-note" style="padding:6px 18px;text-align:left">${results.length}${results.length >= 200 ? '+' : ''} matches</div>` +
      results.map((r, i) => `<button class="toc-item find-hit" data-i="${i}">${esc(r.excerpt).replace(re, '<mark>$1</mark>')}<small class="muted" style="display:block">${esc(r.ch)}</small></button>`).join('');
    $$('#findResults .find-hit').forEach(b => b.onclick = () => {
      const r = results[b.dataset.i];
      closePanels(); showChrome(false);
      rendition.display(r.cfi).then(() => {
        try { rendition.annotations.remove(openBook._hl, 'highlight'); } catch (_) {}
        openBook._hl = r.cfi;
        try { rendition.annotations.highlight(r.cfi, {}, null, 'ar-hl', { fill: '#f5d76e', 'fill-opacity': '0.5' }); } catch (_) {}
      });
    });
  });

  // ---------- settings panel ----------
  $('#settingsBtn').onclick = () => { syncSettingsUI(); $('#settingsPanel').classList.remove('hidden'); };
  function syncSettingsUI() {
    $$('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === S.theme));
    $$('#flowSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === S.flow));
    $('#fsVal').textContent = S.fontSize + '%';
    $('#lhVal').textContent = S.lineHeight.toFixed(1);
    $('#mVal').textContent = MARGIN_LABEL[S.margin];
    $('#fontSel').value = S.font;
    $('#justifyChk').checked = S.justify;
    $('#wakeChk').checked = S.wake;
    $('#spreadChk').checked = S.spread;
  }
  const change = (fn, relayout) => { fn(); saveSettings(); syncSettingsUI(); applyAppTheme(); if (relayout) reflow(); else restyle(); };
  $$('#themeSeg button').forEach(b => b.onclick = () => change(() => S.theme = b.dataset.v));
  $$('#flowSeg button').forEach(b => b.onclick = () => { if (S.flow !== b.dataset.v) change(() => S.flow = b.dataset.v, true); });
  $('#fsDown').onclick = () => change(() => S.fontSize = Math.max(60, S.fontSize - 10));
  $('#fsUp').onclick = () => change(() => S.fontSize = Math.min(250, S.fontSize + 10));
  $('#lhDown').onclick = () => change(() => S.lineHeight = Math.max(1.0, +(S.lineHeight - 0.1).toFixed(1)));
  $('#lhUp').onclick = () => change(() => S.lineHeight = Math.min(2.4, +(S.lineHeight + 0.1).toFixed(1)));
  $('#mDown').onclick = () => { if (S.margin > 0) change(() => S.margin--, true); };
  $('#mUp').onclick = () => { if (S.margin < MARGINS.length - 1) change(() => S.margin++, true); };
  $('#fontSel').onchange = (e) => change(() => S.font = e.target.value);
  $('#justifyChk').onchange = (e) => change(() => S.justify = e.target.checked);
  $('#spreadChk').onchange = (e) => change(() => S.spread = e.target.checked, true);
  $('#wakeChk').onchange = (e) => { S.wake = e.target.checked; saveSettings(); wake(S.wake); };

  let wakeLock = null;
  async function wake(on) {
    try {
      if (on && 'wakeLock' in navigator && !document.hidden) wakeLock = await navigator.wakeLock.request('screen');
      else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (_) {}
  }

  // ---------- boot ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('sw', e));
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data === 'inbox') drainInbox(); });
  }
  history.replaceState({ lib: 1 }, '');
  renderLibrary().then(drainInbox);
  if (location.search.includes('shared')) history.replaceState({ lib: 1 }, '', location.pathname);

  window.__ar = { importFiles, openBook, closeBook }; // for testing
})();
