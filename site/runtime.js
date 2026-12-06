/*
 * Static runtime for the Canton Development Fund dashboard.
 *
 * site/dashboard.html and site/dashboard.js are the dashboard page. They are written
 * against a small host API: a `dash` object (calc, data, draw), the d3 library and the
 * data. This file provides them on GitHub Pages.
 *
 * Data: the hourly build commits dash/manifest.json and the files it lists. A file is
 * used only when its size, sha256 and row count match the manifest, so every figure on
 * screen comes from one build. A file that does not match yet (a load that straddles a
 * deploy, or a stale cache) is fetched again a little later; after two more tries the
 * parts that need it say they didn't load, and the tries go on. The page checks for a
 * newer build every 10 minutes and when its tab comes back into view, and switches only
 * once every changed file has been verified. A request that takes too long counts as a
 * failed try, so one that never answers cannot stop the checks.
 *
 * Drawings: each element with data-draw="name" is drawn by the function the page
 * registered under that name, in document order, once the page script has run. After
 * that, a data change redraws only the elements whose drawings read the data that
 * changed, and a change in an element's width redraws that element. Keyboard focus in a
 * redrawn table row, or in the detail row under it, goes back to the same control of the
 * row with the same key; keyboard focus on a chart goes back to the mark in its place.
 *
 * Browsers may keep this file for up to 10 minutes after a deploy, while the page and its
 * script are always fresh (this file fetches them). So a change here must keep working
 * with the previous page, and a page change that needs a newer runtime must go out at
 * least 10 minutes after that runtime.
 */
(() => {
  'use strict';

  const PAGE = 'site/dashboard.html';
  const SCRIPT = 'site/dashboard.js';
  const D3 = 'site/d3.v7.9.2.min.js'; // the copy index.html loads before this file
  const DATA = 'dash/';
  const LOGO_BLOB = '/_blob/28046e656308f3007f42aae8b02e7e93';
  const LOGO = 'Canton-Foundation-Logo-Light.svg';
  const IDS = ['grants', 'milestones', 'payments', 'weekly', 'proposals', 'approval_speed',
    'rfps', 'teams_over_time', 'votes', 'build'];
  // Seconds between tries while some file does not match the manifest. Together they
  // outlast GitHub Pages' 10-minute cache. After SHOW_FAILED_AFTER tries, parts still
  // missing say they didn't load; the tries go on, and a later match draws them.
  const RETRY = [3, 10, 30, 60, 120, 240, 300];
  const SHOW_FAILED_AFTER = 2;
  const PAGE_RETRY = [1, 3, 10, 30];
  const CHECK_EVERY = 10 * 60 * 1000;
  // How long one request may take before it counts as a failed try.
  const PAGE_DEADLINE = 60 * 1000;
  const DATA_DEADLINE = 120 * 1000;
  const LOAD_FAILED = 'The dashboard could not be loaded. Please reload the page.';
  // Ids of the old site, and the sections of this page that took their place.
  const OLD_ANCHORS = {
    'tab-financials': 'top', tabs: 'top', 'tab-votes': 'votes', 'v-search': 'votes', 'v-kind': 'votes',
    conc: 'teams', months: 'monthly', search: 'ledger', sort: 'ledger',
  };
  const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

  const root = document.getElementById('dash-root');
  const status = document.getElementById('dash-status');
  const src = {};
  IDS.forEach((id) => { src[id] = { status: 'loading', data: [] }; });
  const calcs = {};
  const draws = {};
  const onData = [];
  const calcCache = new Map();
  const made = new WeakMap();
  const widths = new WeakMap();
  const deps = new WeakMap(); // element -> ids its drawing read last time, calcs expanded to their inputs
  const verified = {}; // id -> {sha256, rows}: the latest verified copy of each file
  let reading = null; // ids read by the drawing being run
  let version = 0; // bumped on every data change; calc results are cached per version
  let started = false;
  let stopped = false; // the page could not be loaded, so nothing more is fetched or drawn
  let shown = null; // {man, key, complete}: the build on screen
  let busy = false;
  let timer = 0;
  let attempt = 0;
  let lastCheck = 0;
  let scrolled = false;
  let toldFailed = false; // the status line said that some figures could not be loaded

  const sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000));
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const say = (text) => { if (status && status.textContent !== text) status.textContent = text; };
  const deadline = (ms) =>
    (typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined);
  const settled = () => !IDS.some((id) => src[id].status === 'loading');

  // ---- the API the page script uses ----

  const dash = {
    calc(id, spec) { calcs[id] = spec; },
    data(id) {
      if (reading) reading.add(id);
      const c = calcs[id];
      if (!c) return src[id] || { status: 'missing', data: [] };
      const hit = calcCache.get(id);
      if (hit && hit.version === version) return hit.result;
      const ins = (c.inputs || []).map((i) => dash.data(i));
      const bad = ins.find((x) => x.status === 'error') || ins.find((x) => x.status !== 'ok');
      let result;
      if (bad) {
        result = { status: bad.status, data: null };
      } else {
        try {
          result = { status: 'ok', data: c.fn(...ins.map((x) => x.data)) };
        } catch (e) {
          console.error('calc ' + id + ':', e);
          result = { status: 'error', data: null, message: String((e && e.message) || e) };
        }
      }
      calcCache.set(id, { version, result });
      return result;
    },
    draw(name, fn) {
      if (fn !== undefined) draws[name] = fn;
      if (started) run(name);
    },
    onData(fn) {
      onData.push(fn);
      if (started) fn();
    },
    params() { return {}; },
    setLink() {},
  };
  window.dash = dash;

  // ---- drawings ----

  const elements = () => root.querySelectorAll('[data-draw]');
  const eligible = (el) =>
    !(el.parentElement && el.parentElement.closest('[data-draw]')) && !el.closest('[hidden]');

  // Every id a drawing depends on: what it read, plus the inputs of any calc it read
  // (a cached calc result does not read its inputs again).
  function expand(ids) {
    const out = new Set();
    const add = (id) => {
      if (out.has(id)) return;
      out.add(id);
      if (calcs[id]) (calcs[id].inputs || []).forEach(add);
    };
    ids.forEach(add);
    return out;
  }

  function runEl(el) {
    const name = el.dataset.draw;
    const f = draws[name];
    if (!f || !eligible(el)) return;
    const outer = reading;
    reading = new Set();
    try {
      if (typeof f === 'function') {
        f(el);
      } else {
        if (!made.has(el)) {
          el.replaceChildren();
          made.set(el, f.mount ? f.mount(el) : undefined);
        }
        if (f.update) f.update(el, made.get(el));
      }
    } catch (e) {
      console.error('drawing ' + name + ':', e);
      if (typeof f !== 'function' && made.has(el)) {
        try { if (f.unmount) f.unmount(el, made.get(el)); } catch (e2) { console.error(e2); }
        made.delete(el);
      }
    } finally {
      deps.set(el, expand(reading));
      reading = outer;
    }
  }

  function run(name) {
    elements().forEach((el) => { if (el.dataset.draw === name) runEl(el); });
  }

  // Redraw every element, or with `changed` only those whose drawings read a changed id.
  function runAll(changed) {
    onData.forEach((fn) => { try { fn(); } catch (e) { console.error('onData:', e); } });
    elements().forEach((el) => {
      const d = changed && deps.get(el);
      if (d && ![...d].some((id) => changed.has(id))) return;
      runEl(el);
    });
  }

  // The drawing an element is part of (a drawing inside another is drawn by the outer one).
  function boxOf(el) {
    let box = el.closest('[data-draw]');
    while (box && box.parentElement) {
      const up = box.parentElement.closest('[data-draw]');
      if (!up) break;
      box = up;
    }
    return box;
  }

  // A control's table row: its own row if that has a key, else the keyed row above it
  // (an open detail row follows its row).
  function keyedRow(el) {
    let tr = el.closest('tr');
    while (tr && !tr.dataset.key) tr = tr.previousElementSibling;
    return tr;
  }

  // A keyed row and its controls, then the controls of the detail rows under it.
  function controlsOf(row) {
    const out = [row, ...row.querySelectorAll(FOCUSABLE)];
    for (let n = row.nextElementSibling; n && !n.dataset.key; n = n.nextElementSibling) {
      out.push(...n.querySelectorAll(FOCUSABLE));
    }
    return out;
  }

  // Focus that a mouse click left on a chart is not put back, so its tooltip stays closed.
  function byKeyboard(el) {
    try { return el.matches(':focus-visible'); } catch (e) { return true; }
  }

  // Run a redraw. If it replaced the element that had focus, focus the same control in
  // the table row with the same key, or the mark in the same place of the same drawing.
  function keepFocus(redraw) {
    const a = document.activeElement;
    let was = null;
    if (a && a !== document.body && root.contains(a)) {
      const box = boxOf(a);
      const row = box && keyedRow(a);
      if (row && box.contains(row)) was = { box, key: row.dataset.key, index: controlsOf(row).indexOf(a) };
      else if (box && byKeyboard(a)) was = { box, index: [...box.querySelectorAll(FOCUSABLE)].indexOf(a) };
    }
    redraw();
    if (!was || a.isConnected || !was.box.isConnected) return;
    let target = null;
    if (was.key !== undefined) {
      const row = [...was.box.querySelectorAll('tr[data-key]')].find((r) => r.dataset.key === was.key);
      if (row) target = controlsOf(row)[was.index] || row;
    } else if (was.index >= 0) {
      target = was.box.querySelectorAll(FOCUSABLE)[was.index] || null;
    }
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }

  // Redraw one element when its width changes (height changes are ignored, so a
  // drawing that changes its own height cannot loop).
  const resized = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    entries.forEach((en) => {
      const w = Math.round(en.contentRect.width);
      const before = widths.get(en.target);
      widths.set(en.target, w);
      if (before !== undefined && before !== w) keepFocus(() => runEl(en.target));
    });
  }) : null;

  function start() {
    if (started || stopped) return;
    if (!Object.keys(draws).length) {
      // The page script ran but stopped on an error before it set up any drawing.
      fail(LOAD_FAILED);
      return;
    }
    started = true;
    runAll();
    if (resized) elements().forEach((el) => resized.observe(el));
    maybeScroll(settled());
  }

  // ---- links to sections ----

  function sectionOf(hash) {
    let id = '';
    try { id = decodeURIComponent(hash.replace(/^#/, '')); } catch (e) { return null; }
    if (!id) return null;
    return own(OLD_ANCHORS, id) ? OLD_ANCHORS[id] : id;
  }

  // The page draws late, so a link to one of its sections is followed once a build is on
  // screen and either all of it is in or nothing is loading any more (some parts failed).
  // A fragment navigation, unlike a plain scroll, also moves the point where Tab starts.
  function maybeScroll(force) {
    if (scrolled || !started || !shown || !(force || shown.complete)) return;
    scrolled = true;
    const id = sectionOf(location.hash);
    const target = id && document.getElementById(id);
    if (!target) return;
    const hash = '#' + encodeURIComponent(id);
    const active = document.activeElement;
    if (window.scrollY < 10 && (!active || active === document.body)) {
      location.replace(hash);
      if (window.scrollY < 10 && target.getBoundingClientRect().top > 10) target.scrollIntoView({ block: 'start' });
    } else if (hash !== location.hash) {
      try { history.replaceState(null, '', hash); } catch (e) { /* ignore */ }
    }
  }

  // An old-site link followed on an open page.
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (own(OLD_ANCHORS, id) && document.getElementById(OLD_ANCHORS[id])) location.replace('#' + OLD_ANCHORS[id]);
  });

  // ---- the page ----

  // The skip links in index.html point into the page, so they show only while it is there.
  const skipLinks = (on) => document.querySelectorAll('.dash-skip').forEach((n) => { n.hidden = !on; });

  function fail(message) {
    stopped = true;
    clearTimeout(timer);
    skipLinks(false);
    const p = document.createElement('p');
    p.className = 'dash-note';
    p.textContent = message;
    root.replaceChildren(p);
    say(message);
  }

  async function fetchPage() {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(PAGE, { cache: 'no-cache', signal: deadline(PAGE_DEADLINE) });
        if (!res.ok) throw new Error(PAGE + ': HTTP ' + res.status);
        const ver = res.headers.get('last-modified') || res.headers.get('etag') || String(Date.now());
        return { html: await res.text(), ver };
      } catch (e) {
        if (i >= PAGE_RETRY.length) throw e;
        console.warn('dashboard page:', (e && e.message) || e);
        await sleep(PAGE_RETRY[i]);
      }
    }
  }

  // Add a script. Resolves once it has run, failed, or taken longer than PAGE_DEADLINE.
  function addScript(url) {
    return new Promise((resolve) => {
      const s = document.createElement('script');
      const t = setTimeout(resolve, PAGE_DEADLINE);
      s.onload = () => { clearTimeout(t); resolve(); };
      s.onerror = () => { clearTimeout(t); s.remove(); resolve(); };
      s.src = url;
      document.body.appendChild(s);
    });
  }

  // index.html loads d3 before this file. If that request failed, d3 is fetched again
  // here, since the page script uses it from its first lines.
  async function ensureD3() {
    for (let i = 0; i < PAGE_RETRY.length && typeof window.d3 === 'undefined'; i++) {
      console.warn('dashboard: d3 did not load, trying again');
      await sleep(PAGE_RETRY[i]);
      if (typeof window.d3 === 'undefined') await addScript(D3 + '?try=' + (i + 1));
    }
    return typeof window.d3 !== 'undefined';
  }

  // The script's address carries the version of the page that was just served, so the
  // browser never pairs a cached older script with a newer page. A try that fails or
  // takes too long is followed by another; a copy that still arrives late does no harm,
  // because start() runs only once.
  function loadScript(ver, tries) {
    if (started || stopped) return;
    const s = document.createElement('script');
    let over = false;
    let t = 0;
    const next = () => {
      if (over || started || stopped) return;
      over = true;
      clearTimeout(t);
      if (tries < PAGE_RETRY.length) setTimeout(() => loadScript(ver, tries + 1), PAGE_RETRY[tries] * 1000);
      else fail(LOAD_FAILED);
    };
    t = setTimeout(next, PAGE_DEADLINE);
    s.onload = () => { clearTimeout(t); start(); };
    s.onerror = () => { s.remove(); next(); };
    s.src = SCRIPT + '?v=' + encodeURIComponent(ver) + (tries ? '&try=' + tries : '');
    document.body.appendChild(s);
  }

  async function mountPage() {
    const d3Ready = ensureD3();
    let page;
    try {
      page = await fetchPage();
    } catch (e) {
      console.error(e);
      fail(LOAD_FAILED);
      return;
    }
    // The page was written for a host that serves its logo from an upload and loads its
    // script itself; here the logo is the repository's copy and the script is added below.
    root.innerHTML = page.html.split(LOGO_BLOB).join(LOGO).replace(/<script\b[^>]*><\/script>/gi, '');
    skipLinks(true);
    if (!(await d3Ready)) {
      fail(LOAD_FAILED);
      return;
    }
    loadScript(page.ver, 0);
  }

  // ---- data ----

  const subtle = window.crypto && window.crypto.subtle;
  if (!subtle) console.warn('dashboard data: no crypto.subtle here, so files are checked by size and rows only');

  async function get(path) {
    const res = await fetch(path, { cache: 'no-store', signal: deadline(DATA_DEADLINE) });
    if (!res.ok) throw new Error(path + ': HTTP ' + res.status);
    return res.arrayBuffer();
  }

  async function sha256(buf) {
    const d = new Uint8Array(await subtle.digest('SHA-256', buf));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const decode = (buf) => JSON.parse(new TextDecoder().decode(buf));
  const keyOf = (man) => IDS.map((id) => (man.files[id] && man.files[id].sha256) || '-').join(',');
  const stampOf = (man) => Math.max(Date.parse(man.data_generated_at) || 0, Date.parse(man.votes_generated_at) || 0);
  // build.json repeats the manifest's own times, so they stand in for it if it lags.
  const buildRows = (man) => [{
    data_built_at: man.data_generated_at,
    payments_fetched_at: man.payments_fetched_at || '',
    votes_built_at: man.votes_generated_at,
  }];

  async function fetchVerified(f) {
    const buf = await get(DATA + f.file);
    if (buf.byteLength !== f.bytes) return null;
    if (subtle && (await sha256(buf)) !== f.sha256) return null;
    const doc = decode(buf);
    return doc && Array.isArray(doc.rows) && doc.rows.length === f.rows ? doc.rows : null;
  }

  async function loadBuild(man) {
    const rows = {};
    const unverified = [];
    const absent = [];
    await Promise.all(IDS.map(async (id) => {
      const f = man.files[id];
      if (!f || typeof f.file !== 'string' || !/^[A-Za-z0-9_-]+\.json$/.test(f.file)) {
        if (id === 'build') rows.build = buildRows(man);
        else absent.push(id);
        return;
      }
      const have = verified[id];
      if (have && have.sha256 === f.sha256) { rows[id] = have.rows; return; }
      try {
        const r = await fetchVerified(f);
        if (r) {
          verified[id] = { sha256: f.sha256, rows: r };
          rows[id] = r;
          return;
        }
        console.warn('dashboard data: ' + f.file + ' does not match the manifest yet');
      } catch (e) {
        console.warn('dashboard data:', (e && e.message) || e);
      }
      if (id === 'build') rows.build = buildRows(man);
      else unverified.push(id);
    }));
    return { rows, unverified, absent };
  }

  function redraw(changed) {
    if (!changed.size) return;
    version++;
    if (started) keepFocus(() => runAll(changed));
  }

  function show(man, got) {
    if (stopped) return;
    // A newer build gets its own count of tries, and its missing parts load afresh.
    const fresh = !shown || stampOf(man) > stampOf(shown.man);
    if (fresh) attempt = 0;
    const before = {};
    IDS.forEach((id) => {
      before[id] = src[id];
      if (got.rows[id]) src[id] = { status: 'ok', data: got.rows[id] };
      else if (got.absent.includes(id)) src[id] = { status: 'error', data: [], message: 'not in this build' };
      // Within one build, a part shown as failed stays so until it verifies.
      else if (fresh || src[id].status !== 'error') src[id] = { status: 'loading', data: [] };
    });
    shown = { man, key: keyOf(man), complete: got.unverified.length === 0 };
    redraw(new Set(IDS.filter((id) => before[id].status !== src[id].status || before[id].data !== src[id].data)));
    if (shown.complete) {
      say(toldFailed ? 'All figures are loaded now.' : '');
      toldFailed = false;
    }
    maybeScroll(settled());
  }

  function markFailed() {
    if (stopped) return;
    const changed = new Set(IDS.filter((id) => src[id].status === 'loading'));
    changed.forEach((id) => { src[id] = { status: 'error', data: [], message: 'could not be loaded' }; });
    if (!changed.size) return;
    redraw(changed);
    say('Some figures could not be loaded.');
    toldFailed = true;
    maybeScroll(true);
  }

  async function check() {
    if (busy || stopped) return;
    busy = true;
    clearTimeout(timer);
    lastCheck = Date.now();
    let retry = false;
    try {
      const man = decode(await get(DATA + 'manifest.json'));
      if (!man || typeof man.files !== 'object' || !man.files || typeof man.data_generated_at !== 'string') {
        throw new Error('dash/manifest.json is not a build manifest');
      }
      if (shown && stampOf(man) < stampOf(shown.man)) {
        // An older copy of the manifest (a cache that has not caught up): keep what is shown.
        retry = !shown.complete;
      } else if (!shown || keyOf(man) !== shown.key || !shown.complete) {
        const got = await loadBuild(man);
        const complete = got.unverified.length === 0;
        if (shown && shown.complete && !complete) {
          retry = true; // keep the complete build on screen until the new one verifies
        } else {
          show(man, got);
          retry = !complete;
        }
      }
    } catch (e) {
      console.warn('dashboard data:', (e && e.message) || e);
      retry = true;
    } finally {
      busy = false;
    }
    if (stopped) return;
    if (retry) {
      if (attempt >= SHOW_FAILED_AFTER) markFailed();
      if (attempt < RETRY.length) {
        timer = setTimeout(check, RETRY[attempt++] * 1000);
        return;
      }
    }
    attempt = 0;
    timer = setTimeout(check, CHECK_EVERY);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > 2 * 60 * 1000) check();
  });

  say('Loading the figures…');
  check();
  mountPage();
})();
