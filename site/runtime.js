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
 * once every changed file has been verified.
 *
 * Drawings: each element with data-draw="name" is drawn by the function the page
 * registered under that name, in document order, once the page script has run. After
 * that, a data change redraws only the elements whose drawings read the data that
 * changed, and a change in an element's width redraws that element. Keyboard focus
 * inside a redrawn table row is put back on the same row.
 */
(() => {
  'use strict';

  const PAGE = 'site/dashboard.html';
  const SCRIPT = 'site/dashboard.js';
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
  let shown = null; // {man, key, complete}: the build on screen
  let busy = false;
  let timer = 0;
  let attempt = 0;
  let lastCheck = 0;
  let scrolled = false;

  const sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000));
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const say = (text) => { if (status && status.textContent !== text) status.textContent = text; };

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

  // Run a redraw, and if it replaced the table row that had keyboard focus, focus the
  // same control in the row with the same key.
  function keepFocus(redraw) {
    const a = document.activeElement;
    let was = null;
    if (a && a !== document.body && root.contains(a)) {
      const row = a.closest('tr[data-key]');
      const box = row && row.closest('[data-draw]');
      if (box) was = { box, key: row.dataset.key, index: [row, ...row.querySelectorAll(FOCUSABLE)].indexOf(a) };
    }
    redraw();
    if (!was || a.isConnected) return;
    const row = [...was.box.querySelectorAll('tr[data-key]')].find((r) => r.dataset.key === was.key);
    if (!row) return;
    const target = [row, ...row.querySelectorAll(FOCUSABLE)][was.index] || row;
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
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
    started = true;
    runAll();
    if (resized) elements().forEach((el) => resized.observe(el));
    maybeScroll(false);
  }

  // ---- links to sections ----

  function sectionOf(hash) {
    let id = '';
    try { id = decodeURIComponent(hash.replace(/^#/, '')); } catch (e) { return null; }
    if (!id) return null;
    return own(OLD_ANCHORS, id) ? OLD_ANCHORS[id] : id;
  }

  // The page draws late, so a link to one of its sections is followed once the data is in
  // (or has failed). A fragment navigation, unlike a plain scroll, also moves the point
  // where Tab starts.
  function maybeScroll(force) {
    if (scrolled || !started || !shown || !(shown.complete || force)) return;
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

  function fail(message) {
    const p = document.createElement('p');
    p.className = 'dash-note';
    p.textContent = message;
    root.replaceChildren(p);
    say(message);
  }

  async function fetchPage() {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(PAGE, { cache: 'no-cache' });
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

  // The script's address carries the version of the page that was just served, so the
  // browser never pairs a cached older script with a newer page.
  function loadScript(ver, tries) {
    const s = document.createElement('script');
    s.src = SCRIPT + '?v=' + encodeURIComponent(ver) + (tries ? '&try=' + tries : '');
    s.onload = start;
    s.onerror = () => {
      s.remove();
      if (tries < PAGE_RETRY.length) setTimeout(() => loadScript(ver, tries + 1), PAGE_RETRY[tries] * 1000);
      else fail('The dashboard could not be loaded. Please reload the page.');
    };
    document.body.appendChild(s);
  }

  async function mountPage() {
    let page;
    try {
      page = await fetchPage();
    } catch (e) {
      console.error(e);
      fail('The dashboard could not be loaded. Please reload the page.');
      return;
    }
    // The page was written for a host that serves its logo from an upload and loads its
    // script itself; here the logo is the repository's copy and the script is added below.
    root.innerHTML = page.html.split(LOGO_BLOB).join(LOGO).replace(/<script\b[^>]*><\/script>/gi, '');
    loadScript(page.ver, 0);
  }

  // ---- data ----

  const subtle = window.crypto && window.crypto.subtle;
  if (!subtle) console.warn('dashboard data: no crypto.subtle here, so files are checked by size and rows only');

  async function get(path) {
    const res = await fetch(path, { cache: 'no-store' });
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
    const before = {};
    IDS.forEach((id) => {
      before[id] = src[id];
      if (got.rows[id]) src[id] = { status: 'ok', data: got.rows[id] };
      else if (got.absent.includes(id)) src[id] = { status: 'error', data: [], message: 'not in this build' };
      else if (src[id].status !== 'error') src[id] = { status: 'loading', data: [] }; // a part shown as failed stays so until it verifies
    });
    shown = { man, key: keyOf(man), complete: got.unverified.length === 0 };
    redraw(new Set(IDS.filter((id) => before[id].status !== src[id].status || before[id].data !== src[id].data)));
    if (shown.complete) say('');
    maybeScroll(false);
  }

  function markFailed() {
    const changed = new Set(IDS.filter((id) => src[id].status === 'loading'));
    changed.forEach((id) => { src[id] = { status: 'error', data: [], message: 'could not be loaded' }; });
    if (!changed.size) return;
    redraw(changed);
    say('Some figures could not be loaded.');
    maybeScroll(true);
  }

  async function check() {
    if (busy) return;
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
