/* Alam Reader: PDF support. The PDF engine (PDF.js, bundled in lib/pdfjs) is loaded only when a PDF is first used. */
(function (g) {
  'use strict';
  const BASE = new URL('lib/pdfjs/', document.baseURI).href;
  const MAX_ZOOM = 6;
  const ZOOM_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6];
  // Largest canvas drawn for one page. Keeps memory safe on phones; beyond it a zoomed page is upscaled.
  const MAX_CANVAS_PX = (navigator.deviceMemory && navigator.deviceMemory <= 4) ? 6e6 : 10e6;
  const CACHE_PX = 16e6;          // budget for pre-drawn neighbour pages in page mode
  const PAGE_GAP = 6;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
  const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
  const free = (c) => { if (c) { c.width = 0; c.height = 0; c.remove(); } };
  const dist = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
  const norm = (x) => { try { return x.normalize('NFKC'); } catch (_) { return x; } };

  let libP = null;
  function lib() {
    if (!libP) {
      libP = import(BASE + 'pdf.min.mjs').then((m) => {
        m.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
        return m;
      }).catch((e) => { libP = null; throw new Error('The PDF engine could not be loaded. Go online once and try again.'); });
    }
    return libP;
  }

  // A PDF starts with "%PDF-" (a few stray bytes before it are tolerated)
  function isPdf(buf) {
    const b = new Uint8Array(buf, 0, Math.min(1024, buf.byteLength));
    for (let i = 0; i + 4 < b.length; i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46 && b[i + 4] === 0x2d) return true;
    }
    return false;
  }

  // buf is handed over to the PDF engine and cannot be reused afterwards
  async function load(buf, askPassword) {
    const pdfjs = await lib();
    const task = pdfjs.getDocument({
      data: new Uint8Array(buf),
      cMapUrl: BASE + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: BASE + 'standard_fonts/',
      wasmUrl: BASE + 'wasm/', iccUrl: BASE + 'iccs/',
      enableXfa: false,
    });
    task.onPassword = (update, reason) => {
      const pw = askPassword ? askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD) : null;
      if (pw == null || pw === '') update(new Error('A password is needed to open this PDF.'));
      else update(pw);
    };
    const doc = await task.promise;
    return { pdfjs, task, doc };
  }

  const JUNK_TITLE = /^(untitled|about:|https?:\/\/|file:\/\/|microsoft word|microsoft powerpoint|document\s*\d*$|slide\s*\d*$|.*\.(docx?|pdf|indd|pptx?|xlsx?|tex|dvi|qxd|ps|rtf|odt)$)/i;

  // Title, author, page count and a cover picture for the library
  async function inspect(buf, fileName, askPassword) {
    const { task, doc } = await load(buf, askPassword);
    try {
      let info = {};
      try { info = (await doc.getMetadata()).info || {}; } catch (_) {}
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      let title = clean(info.Title);
      if (title.length < 3 || JUNK_TITLE.test(title)) {
        title = clean(String(fileName || '').replace(/\.pdf$/i, '').replace(/_+/g, ' ')) || 'Untitled PDF';
      }
      let cover = null;
      try {
        const page = await doc.getPage(1);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: 300 / base.width });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
        await page.render({ canvas: c, viewport: vp }).promise;
        cover = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
        c.width = c.height = 0;
      } catch (e) { console.warn('pdf cover', e); }
      return { title, author: clean(info.Author), pages: doc.numPages, cover };
    } finally {
      try { await task.destroy(); } catch (_) {}
    }
  }

  class View {
    constructor(host, loaded, opts, cb) {
      this.host = host; this.pdfjs = loaded.pdfjs; this.task = loaded.task; this.doc = loaded.doc;
      this.pages = this.doc.numPages; this.cb = cb || {};
      this.flow = opts.flow === 'paginated' ? 'paginated' : 'scrolled-doc';
      this.spread = !!opts.spread;
      this.zoom = clamp(+opts.zoom || 1, 1, MAX_ZOOM);
      this.page = clamp(Math.round(+opts.page || 1), 1, this.pages);
      this.frac = clamp(+opts.frac || 0, -1, 1);   // where the top of the screen sits on that page (below 0: the page starts lower down)
      this.sizes = []; this.proxies = new Map(); this.wraps = new Map(); this.near = new Set();
      this.pre = new Map(); this.texts = new Map(); this.hl = null; this.dead = false;
      this.scroller = el('div', 'pdf-scroll'); this.sheet = el('div', 'pdf-sheet');
      this.scroller.appendChild(this.sheet); host.appendChild(this.scroller);
    }

    async init() {
      await this._size(1);
      if (this.page !== 1) await this._size(this.page).catch(() => {});
      this.hostW = this.host.clientWidth; this.hostH = this.host.clientHeight;
      this._build();
      this._bind();
      this._emit();
    }

    // ---------- pages and sizes ----------
    _proxy(n) {
      let p = this.proxies.get(n);
      if (!p) { p = this.doc.getPage(n); this.proxies.set(n, p); }
      return p;
    }
    async _size(n) {
      if (this.sizes[n]) return this.sizes[n];
      const vp = (await this._proxy(n)).getViewport({ scale: 1 });
      return (this.sizes[n] = { w: vp.width, h: vp.height });
    }
    _sz(n) { return this.sizes[n] || this.sizes[1] || { w: 595, h: 842 }; }
    _learn(n, base) {
      const s = this.sizes[n];
      if (s && Math.abs(s.w - base.width) < 0.5 && Math.abs(s.h - base.height) < 0.5) return;
      const first = !s;
      this.sizes[n] = { w: base.width, h: base.height };
      const d = this._sz(1);
      if (first && Math.abs(d.w - base.width) < 0.5 && Math.abs(d.h - base.height) < 0.5) return;
      const w = this.wraps.get(n);
      if (!w) return;
      if (this.flow === 'paginated') this._sizePaged();
      else w.style.aspectRatio = base.width + ' / ' + base.height;
    }

    // ---------- layout ----------
    _twoUp() { return this.spread && this.pages > 1 && this.host.clientWidth >= 700; }
    _left(p) { return this._twoUp() ? p - ((p - 1) % 2) : p; }
    _shown() {
      const a = this._left(this.page);
      return this._twoUp() && a + 1 <= this.pages ? [a, a + 1] : [a];
    }
    _baseW() { return Math.max(120, Math.min(this.host.clientWidth, 1000)); }

    _wrap(n) {
      const w = el('div', 'pdf-page'); w.dataset.n = n;
      const s = this._sz(n); w.style.aspectRatio = s.w + ' / ' + s.h;
      this.wraps.set(n, w);
      if (this.hl && this.hl.page === n) this._drawHl(w);
      return w;
    }

    _build() {
      this._cancelAll();
      this.wraps.forEach((w) => free(w.querySelector('canvas')));
      this.sheet.textContent = ''; this.wraps.clear(); this.near.clear();
      if (this.io) { this.io.disconnect(); this.io = null; }
      const paged = this.flow === 'paginated';
      this.scroller.classList.toggle('paged', paged);
      this.scroller.classList.toggle('fit', this.zoom <= 1.001);
      this.sheet.className = 'pdf-sheet ' + (paged ? 'paged' : 'scroll');
      this.sheet.style.transform = ''; this.sheet.style.width = '';
      if (paged) this._buildPaged(); else this._buildScroll();
    }

    _buildScroll() {
      const frag = document.createDocumentFragment();
      for (let n = 1; n <= this.pages; n++) frag.appendChild(this._wrap(n));
      this.sheet.appendChild(frag);
      this._sizeScroll();
      this.io = new IntersectionObserver((ents) => {
        for (const e of ents) {
          const n = +e.target.dataset.n;
          if (e.isIntersecting) { this.near.add(n); this._render(n); }
          else { this.near.delete(n); this._release(n); }
        }
      }, { root: this.scroller, rootMargin: '100% 0px 100% 0px' });
      this.wraps.forEach((w) => this.io.observe(w));
      this._restore();
    }
    _sizeScroll() { this.sheet.style.width = Math.round(this._baseW() * this.zoom) + 'px'; }
    _restore() {
      const w = this.wraps.get(this.page);
      if (!w) return;
      this.scroller.scrollTop = Math.max(0, w.offsetTop + this.frac * w.offsetHeight - (this.frac ? 0 : 3));
    }

    _buildPaged() {
      this.page = this._left(this.page);
      const shown = this._shown();
      for (const n of shown) this.sheet.appendChild(this._wrap(n));
      this._sizePaged();
      shown.forEach((n) => this._render(n));
      const key = shown.join();
      Promise.all(shown.map((n) => this._size(n))).then(() => {
        if (!this.dead && this.flow === 'paginated' && this._shown().join() === key) { this._sizePaged(); shown.forEach((n) => this._render(n)); }
      }).catch(() => {});
      this._prerender();
    }
    _fitFor(shown) {
      const hw = this.host.clientWidth, hh = this.host.clientHeight;
      const sz = shown.map((n) => this._sz(n));
      const totW = sz.reduce((a, s) => a + s.w, 0), maxH = Math.max.apply(null, sz.map((s) => s.h));
      const wFit = (hw - PAGE_GAP * (shown.length - 1)) / totW, hFit = hh / maxH;
      let f = Math.min(wFit, hFit);
      if (shown.length === 1 && hFit < 0.62 * wFit) f = wFit;   // wide screen, tall page: fit the width and scroll down
      return { f, sz };
    }
    _sizePaged() {
      const shown = this._shown();
      const { f, sz } = this._fitFor(shown);
      shown.forEach((n, i) => {
        const w = this.wraps.get(n); if (!w) return;
        w.style.aspectRatio = '';
        w.style.width = (sz[i].w * f * this.zoom).toFixed(2) + 'px';
        w.style.height = (sz[i].h * f * this.zoom).toFixed(2) + 'px';
      });
    }

    // ---------- drawing ----------
    _render(n) {
      const wrap = this.wraps.get(n);
      if (!wrap || this.dead) return;
      const cssW = parseFloat(wrap.style.width) || wrap.offsetWidth;
      if (!cssW) return;
      const key = Math.round(cssW * dpr());
      if (wrap._key === key || (wrap._job && wrap._job.key === key)) return;
      const cached = this.pre.get(n);
      if (cached && cached.key === key) { this.pre.delete(n); this._place(wrap, cached.canvas, key); return; }
      if (wrap._job) this._cancel(wrap._job);
      const job = wrap._job = { key, n };
      this._paint(n, key, job).then((c) => {
        if (!c) { if (wrap._job === job) wrap._job = null; return; }
        if (wrap._job !== job || this.dead || this.wraps.get(n) !== wrap) { free(c); return; }
        wrap._job = null;
        this._place(wrap, c, key);
      });
    }
    async _paint(n, key, job) {
      try {
        const page = await this._proxy(n);
        if (job.cancelled || this.dead) return null;
        const base = page.getViewport({ scale: 1 });
        this._learn(n, base);
        let scale = key / base.width;
        const px = base.width * base.height * scale * scale;
        if (px > MAX_CANVAS_PX) scale *= Math.sqrt(MAX_CANVAS_PX / px);
        const vp = page.getViewport({ scale });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
        const rt = job.rt = page.render({ canvas: c, viewport: vp });
        await rt.promise;
        if (job.cancelled || this.dead) { free(c); return null; }
        return c;
      } catch (e) {
        if (!e || e.name !== 'RenderingCancelledException') console.warn('pdf page', n, e);
        return null;
      }
    }
    _place(wrap, canvas, key) {
      free(wrap.querySelector('canvas'));
      wrap.insertBefore(canvas, wrap.firstChild);
      wrap._key = key;
      wrap.classList.add('ready');
    }
    _cancel(job) {
      job.cancelled = true;
      try { if (job.rt) job.rt.cancel(); } catch (_) {}
    }
    _cancelAll() {
      this.wraps.forEach((w) => { if (w._job) { this._cancel(w._job); w._job = null; } });
    }
    _release(n) {
      const w = this.wraps.get(n);
      if (!w) return;
      if (w._job) { this._cancel(w._job); w._job = null; }
      free(w.querySelector('canvas'));
      w._key = null; w.classList.remove('ready');
      const p = this.proxies.get(n);
      if (p) p.then((pg) => { try { pg.cleanup(); } catch (_) {} }).catch(() => {});
    }
    _rerenderSoon() {
      clearTimeout(this._zt);
      this._zt = setTimeout(() => {
        if (this.dead) return;
        (this.flow === 'paginated' ? this._shown() : Array.from(this.near)).forEach((n) => this._render(n));
        this._prerender();
      }, 140);
    }

    // page mode: keep the pages just left, and draw the next ones ahead, so turning is instant
    _stash() {
      this.wraps.forEach((w, n) => {
        const c = w.querySelector('canvas');
        if (c && w._key && !w._job) { c.remove(); this.pre.set(n, { canvas: c, key: w._key }); }
      });
    }
    _trimCache(keep) {
      let total = 0;
      const entries = Array.from(this.pre.entries()).reverse();   // newest first
      for (const [n, e] of entries) {
        const px = e.canvas.width * e.canvas.height;
        if ((keep && !keep.has(n)) || total + px > CACHE_PX) { free(e.canvas); this.pre.delete(n); } else total += px;
      }
    }
    _prerender() {
      if (this.flow !== 'paginated' || this.dead) return;
      const shown = this._shown(), step = shown.length, a = shown[0];
      const keep = new Set();
      for (let n = a - step; n < a + 2 * step; n++) if (n >= 1 && n <= this.pages && shown.indexOf(n) < 0) keep.add(n);
      this._trimCache(keep);
      if (this.zoom > 1.5) return;
      const nextShown = [];
      for (let n = a + step; n < a + 2 * step && n <= this.pages; n++) nextShown.push(n);
      if (!nextShown.length) return;
      const seq = this._preSeq = (this._preSeq || 0) + 1;
      Promise.all(nextShown.map((n) => this._size(n))).then(async () => {
        const { f, sz } = this._fitFor(nextShown);
        for (let i = 0; i < nextShown.length; i++) {
          const n = nextShown[i];
          if (this.dead || seq !== this._preSeq || this.flow !== 'paginated') return;
          const key = Math.round(parseFloat((sz[i].w * f * this.zoom).toFixed(2)) * dpr());
          const have = this.pre.get(n);
          if (have && have.key === key) continue;
          const job = { key, n };
          const c = await this._paint(n, key, job);
          if (!c) continue;
          if (this.dead || seq !== this._preSeq || this.wraps.has(n)) { free(c); continue; }
          if (have) free(have.canvas);
          this.pre.set(n, { canvas: c, key });
        }
        this._trimCache(keep);
      }).catch(() => {});
    }

    // ---------- position ----------
    _track() {
      if (this.flow !== 'scrolled-doc' || this.dead || !this.wraps.size) return;
      const sc = this.scroller, top = sc.scrollTop, mark = top + sc.clientHeight * 0.35;
      let lo = 1, hi = this.pages;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (this.wraps.get(m).offsetTop <= mark) lo = m; else hi = m - 1;
      }
      if (top > 0 && top + sc.clientHeight >= sc.scrollHeight - 2) lo = this.pages;   // reached the end
      const w = this.wraps.get(lo);
      this.frac = w.offsetHeight ? clamp((top - w.offsetTop) / w.offsetHeight, -1, 1) : 0;
      if (lo !== this.page) { this.page = lo; this._emit(); }
    }
    position() {
      if (this.flow === 'scrolled-doc') this._track();
      return { page: this.page, frac: this.flow === 'scrolled-doc' ? this.frac : 0 };
    }
    visible() { return this.flow === 'paginated' ? this._shown() : [this.page]; }
    _emit() { if (this.cb.onPage && !this.dead) this.cb.onPage(); }

    goTo(n, toEnd) {
      n = clamp(Math.round(n) || 1, 1, this.pages);
      if (this.flow === 'paginated') {
        const a = this._left(n);
        if (a !== this._left(this.page) || !this.wraps.has(a)) {
          this.page = a;
          this._stash();
          this._build();
        }
        this.scroller.scrollTop = toEnd ? this.scroller.scrollHeight : 0;
      } else {
        this.page = n; this.frac = 0;
        this._restore();
      }
      this._emit();
    }
    next() {
      const sc = this.scroller;
      if (this.flow !== 'paginated') { sc.scrollBy({ top: sc.clientHeight * 0.9, behavior: 'smooth' }); return; }
      if (sc.scrollTop + sc.clientHeight < sc.scrollHeight - 8) { sc.scrollBy({ top: sc.clientHeight * 0.9 }); return; }
      const a = this._left(this.page), step = this._shown().length;
      if (a + step <= this.pages) this.goTo(a + step);
    }
    prev() {
      const sc = this.scroller;
      if (this.flow !== 'paginated') { sc.scrollBy({ top: -sc.clientHeight * 0.9, behavior: 'smooth' }); return; }
      if (sc.scrollTop > 8) { sc.scrollBy({ top: -sc.clientHeight * 0.9 }); return; }
      const a = this._left(this.page), step = this._twoUp() ? 2 : 1;
      if (a - 1 >= 1) this.goTo(Math.max(1, a - step), true);
    }

    setFlow(flow) {
      flow = flow === 'paginated' ? 'paginated' : 'scrolled-doc';
      if (flow === this.flow) return;
      const p = this.position();
      this.page = p.page; this.frac = p.frac;
      this.flow = flow;
      this._clearCache();
      this._build();
      this._emit();
    }
    setSpread(on) {
      on = !!on;
      if (on === this.spread) return;
      this.spread = on;
      if (this.flow === 'paginated') { this._clearCache(); this._build(); this._emit(); }
    }

    _anchorAt(cx, cy) {
      const sc = this.scroller, sr = sc.getBoundingClientRect();
      const x = cx - sr.left + sc.scrollLeft, y = cy - sr.top + sc.scrollTop;
      let n;
      if (this.flow === 'paginated') {
        const shown = this._shown();
        n = shown[0];
        for (const k of shown) { const w = this.wraps.get(k); if (w && x >= w.offsetLeft) n = k; }
      } else {
        let lo = 1, hi = this.pages;
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.wraps.get(m).offsetTop <= y) lo = m; else hi = m - 1; }
        n = lo;
      }
      const w = this.wraps.get(n);
      if (!w || !w.offsetWidth || !w.offsetHeight) return null;
      return { n, fx: (x - w.offsetLeft) / w.offsetWidth, fy: (y - w.offsetTop) / w.offsetHeight, dx: cx - sr.left, dy: cy - sr.top };
    }
    setZoom(z, cx, cy) {
      z = clamp(Math.round(z * 100) / 100, 1, MAX_ZOOM);
      if (Math.abs(z - this.zoom) < 0.005) return;
      const sr = this.scroller.getBoundingClientRect();
      if (cx == null) { cx = sr.left + sr.width / 2; cy = sr.top + sr.height * 0.35; }
      const a = this._anchorAt(cx, cy);
      this.zoom = z;
      this.scroller.classList.toggle('fit', z <= 1.001);
      if (this.flow === 'paginated') this._sizePaged(); else this._sizeScroll();
      const w = a && this.wraps.get(a.n);
      if (w) {
        this.scroller.scrollLeft = w.offsetLeft + a.fx * w.offsetWidth - a.dx;
        this.scroller.scrollTop = w.offsetTop + a.fy * w.offsetHeight - a.dy;
      }
      this._rerenderSoon();
      if (this.cb.onZoom) this.cb.onZoom(z);
    }
    zoomStep(dir) {
      const z = this.zoom;
      let t = z;
      if (dir > 0) t = ZOOM_STEPS.find((s) => s > z + 0.01) || MAX_ZOOM;
      else t = ZOOM_STEPS.slice().reverse().find((s) => s < z - 0.01) || 1;
      this.setZoom(t);
    }

    _resized() {
      if (this.dead) return;
      const w = this.host.clientWidth, h = this.host.clientHeight;
      if (!w || !h || (w === this.hostW && h === this.hostH)) return;
      this.hostW = w; this.hostH = h;
      const p = this.position();
      this.page = p.page; this.frac = p.frac;
      if (this.flow === 'paginated') { this._clearCache(); this._build(); }
      else { this._sizeScroll(); this._restore(); this._rerenderSoon(); }
      this._emit();
    }

    // ---------- input ----------
    _bind() {
      const sc = this.scroller;
      sc.addEventListener('scroll', () => {
        if (this._raf) return;
        this._raf = requestAnimationFrame(() => { this._raf = 0; this._track(); });
      }, { passive: true });
      sc.addEventListener('click', (e) => this._click(e));
      sc.addEventListener('touchstart', (e) => this._ts(e), { passive: true });
      sc.addEventListener('touchmove', (e) => this._tm(e), { passive: false });
      sc.addEventListener('touchend', (e) => this._te(e), { passive: true });
      sc.addEventListener('touchcancel', (e) => this._te(e), { passive: true });
      sc.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        this.setZoom(this.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12), e.clientX, e.clientY);
      }, { passive: false });
      this.ro = new ResizeObserver(() => { clearTimeout(this._rt); this._rt = setTimeout(() => this._resized(), 150); });
      this.ro.observe(this.host);
    }
    _click(e) {
      const now = Date.now();
      if (this._quiet && now < this._quiet) return;
      const x = e.clientX, y = e.clientY, ratio = x / window.innerWidth;
      const last = this._tap;
      if (last && now - last.t < 320 && Math.hypot(x - last.x, y - last.y) < 36) {   // double tap
        clearTimeout(last.timer); this._tap = null;
        this.setZoom(this.zoom > 1.05 ? 1 : 2.5, x, y);
        return;
      }
      if (this.flow === 'paginated' && (ratio < 0.28 || ratio > 0.72)) {   // edges turn the page at once
        this._tap = null;
        if (this.cb.onTap) this.cb.onTap(ratio);
        return;
      }
      const tap = this._tap = { x, y, t: now };
      tap.timer = setTimeout(() => {
        if (this._tap === tap) this._tap = null;
        if (!this.dead && this.cb.onTap) this.cb.onTap(ratio);
      }, 290);
    }
    _ts(e) {
      if (e.touches.length === 2) {
        const sr = this.sheet.getBoundingClientRect();
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2, cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        this._pinch = { d0: dist(e.touches) || 1, z0: this.zoom, z: this.zoom, cx, cy };
        this.sheet.style.transformOrigin = (cx - sr.left) + 'px ' + (cy - sr.top) + 'px';
        this._sw = null;
      } else if (e.touches.length === 1) {
        const t = e.touches[0];
        this._sw = { x: t.clientX, y: t.clientY, t: Date.now(), sl: this.scroller.scrollLeft };
      }
    }
    _tm(e) {
      const p = this._pinch;
      if (!p || e.touches.length < 2) return;
      if (e.cancelable) e.preventDefault();
      p.z = clamp(p.z0 * dist(e.touches) / p.d0, 1, MAX_ZOOM);
      this.sheet.style.transform = 'scale(' + (p.z / p.z0).toFixed(4) + ')';
    }
    _te(e) {
      const p = this._pinch;
      if (p) {
        if (e.touches.length < 2) {
          this._pinch = null;
          this.sheet.style.transform = ''; this.sheet.style.transformOrigin = '';
          this._quiet = Date.now() + 400;
          this.setZoom(p.z, p.cx, p.cy);
        }
        return;
      }
      const s = this._sw; this._sw = null;
      if (!s || this.flow !== 'paginated' || !e.changedTouches || !e.changedTouches.length) return;
      const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y, dt = Date.now() - s.t;
      const sc = this.scroller;
      if (sc.scrollWidth > sc.clientWidth + 2) return;        // zoomed in: a sideways drag moves the page instead
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
        this._quiet = Date.now() + 350;
        if (this.cb.onSwipe) this.cb.onSwipe(dx < 0 ? 'next' : 'prev');
      }
    }

    // ---------- contents ----------
    async outline() {
      if (this._outline) return this._outline;
      const out = [];
      const walk = (items, depth) => {
        for (const it of items || []) {
          out.push({ label: String(it.title || '').replace(/\s+/g, ' ').trim(), depth, dest: it.dest, page: null });
          if (it.items && it.items.length) walk(it.items, depth + 1);
        }
      };
      try { walk(await this.doc.getOutline(), 0); } catch (_) {}
      this._outline = out;
      (async () => {
        for (let i = 0; i < out.length; i++) {
          if (this.dead) return;
          out[i].page = await this.destPage(out[i].dest);
          if (i % 25 === 24) this._emit();
        }
        this._emit();
      })();
      return out;
    }
    async destPage(dest) {
      try {
        if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
        if (!Array.isArray(dest) || !dest.length) return null;
        const ref = dest[0];
        if (Number.isInteger(ref)) return clamp(ref + 1, 1, this.pages);
        if (ref && typeof ref === 'object') return clamp((await this.doc.getPageIndex(ref)) + 1, 1, this.pages);
      } catch (_) {}
      return null;
    }

    // ---------- text, search, highlight ----------
    async pageText(n) {
      let t = this.texts.get(n);
      if (t) return t;
      const page = await this._proxy(n);
      const tc = await page.getTextContent();
      let s = '';
      const map = [];
      for (const it of tc.items) {
        if (typeof it.str !== 'string') continue;
        if (it.str) {
          const str = norm(it.str);      // "ﬁ" becomes "fi", Arabic-script presentation forms become plain letters
          const m = it.transform || [1, 0, 0, 1, 0, 0];
          map.push([s.length, s.length + str.length, m[4], m[5], it.width || 0, it.height || Math.hypot(m[2], m[3]) || 10, it.dir === 'rtl' ? 1 : 0]);
          s += str;
        }
        if (it.hasEOL) s += '\n';
      }
      t = { s, map };
      this.texts.set(n, t);
      return t;
    }
    async snippet(n) {
      try { return (await this.pageText(n)).s.replace(/\s+/g, ' ').trim().slice(0, 60); } catch (_) { return ''; }
    }
    // Finds q on every page. Resolves to a list of { page, a, b, excerpt }; list.noText is set for a scan without text.
    async search(q, onProgress) {
      const seq = this._findSeq = (this._findSeq || 0) + 1;
      const needle = norm(q).toLowerCase().replace(/\s+/g, ' ');
      const out = [];
      let chars = 0;
      for (let n = 1; n <= this.pages; n++) {
        if (this.dead || seq !== this._findSeq) return null;
        let t;
        try { t = await this.pageText(n); } catch (_) { continue; }
        chars += t.s.length;
        const hay = t.s.toLowerCase().replace(/\s/g, ' ');
        let i = hay.indexOf(needle);
        while (i > -1 && out.length < 200) {
          const a = Math.max(0, i - 40), b = Math.min(hay.length, i + needle.length + 60);
          out.push({ page: n, a: i, b: i + needle.length, excerpt: (a ? '…' : '') + t.s.slice(a, b).replace(/\s+/g, ' ') + (b < hay.length ? '…' : '') });
          i = hay.indexOf(needle, i + needle.length);
        }
        if (out.length >= 200) break;
        if (n % 8 === 0) { if (onProgress) onProgress(n); await new Promise((r) => setTimeout(r, 0)); }
      }
      out.noText = chars === 0;
      return out;
    }
    async highlight(hit) {
      this.clearHighlight();
      if (!hit) return;
      try {
        const t = await this.pageText(hit.page);
        const vp = (await this._proxy(hit.page)).getViewport({ scale: 1 });
        const rects = [];
        for (const m of t.map) {
          if (m[1] <= hit.a || m[0] >= hit.b) continue;
          const len = m[1] - m[0];
          let f0 = (Math.max(hit.a, m[0]) - m[0]) / len, f1 = (Math.min(hit.b, m[1]) - m[0]) / len;
          if (m[6]) { const s0 = 1 - f1; f1 = 1 - f0; f0 = s0; }
          const x = m[2], y = m[3], w = m[4], h = m[5];
          const p0 = vp.convertToViewportPoint(x + w * f0, y - h * 0.24), p1 = vp.convertToViewportPoint(x + w * f1, y + h * 0.9);
          rects.push([Math.min(p0[0], p1[0]) / vp.width, Math.min(p0[1], p1[1]) / vp.height,
            Math.abs(p1[0] - p0[0]) / vp.width, Math.abs(p1[1] - p0[1]) / vp.height]);
        }
        if (this.dead) return;
        this.hl = { page: hit.page, rects };
        const w = this.wraps.get(hit.page);
        if (w) this._drawHl(w);
      } catch (e) { console.warn('pdf highlight', e); }
    }
    _drawHl(wrap) {
      wrap.querySelectorAll('.pdf-hl').forEach((x) => x.remove());
      if (!this.hl) return;
      for (const r of this.hl.rects) {
        const d = el('div', 'pdf-hl');
        d.style.left = (r[0] * 100).toFixed(3) + '%'; d.style.top = (r[1] * 100).toFixed(3) + '%';
        d.style.width = (r[2] * 100).toFixed(3) + '%'; d.style.height = (r[3] * 100).toFixed(3) + '%';
        wrap.appendChild(d);
      }
    }
    clearHighlight() {
      this.hl = null;
      this.sheet.querySelectorAll('.pdf-hl').forEach((x) => x.remove());
    }

    _clearCache() { this.pre.forEach((e) => free(e.canvas)); this.pre.clear(); }
    destroy() {
      if (this.dead) return;
      this.dead = true;
      this._findSeq = -1;
      clearTimeout(this._zt); clearTimeout(this._rt);
      if (this._tap) clearTimeout(this._tap.timer);
      if (this._raf) cancelAnimationFrame(this._raf);
      if (this.io) this.io.disconnect();
      if (this.ro) this.ro.disconnect();
      this._cancelAll();
      this.wraps.forEach((w) => free(w.querySelector('canvas')));
      this._clearCache();
      this.scroller.remove();
      this.texts.clear(); this.proxies.clear(); this.wraps.clear();
      try { this.task.destroy(); } catch (_) {}
    }
  }

  // Opens a PDF inside host. cb: { askPassword(wrong), onPage(), onTap(xRatio), onSwipe('next'|'prev'), onZoom(z) }
  async function openView(host, buf, opts, cb) {
    const loaded = await load(buf, cb && cb.askPassword);
    const v = new View(host, loaded, opts || {}, cb || {});
    try { await v.init(); } catch (e) { v.destroy(); throw e; }
    return v;
  }

  g.PDFKit = { isPdf, inspect, openView, ZOOM_STEPS, MAX_ZOOM };
})(window);
