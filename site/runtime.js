/*
 * Static runtime for the Canton Development Fund dashboard.
 *
 * site/dashboard.html and site/dashboard.js are the dashboard page. They are written
 * against a small host API: a `dash` object (calc, data, draw, onData, and two hooks
 * this host leaves empty), the d3 library and the data. This file provides them on
 * the public site.
 *
 * Data: the hourly build commits dash/manifest.json and the files it lists. A file is
 * used only when its size, sha256 and row count match the manifest, so every figure on
 * screen comes from one build. A file that does not match yet (a load that straddles a
 * deploy, or a stale cache) is fetched again a little later; after two more tries the
 * parts that need it say they didn't load, and the tries go on. The page checks for a
 * newer build every 10 minutes, and when its tab comes back into view if the last check
 * was more than 2 minutes before, and switches only once every changed file has been
 * verified. A request that takes too long counts as a failed try, so one that never
 * answers cannot stop the checks (for fetches, in browsers that have AbortSignal.timeout).
 *
 * Drawings: each element with data-draw="name" is drawn by the function the page
 * registered under that name, in document order, once the page script has run. After
 * that, a data change redraws only the elements whose drawings read the data that
 * changed, and a change in an element's width redraws that element. Keyboard focus in a
 * redrawn table row, or in the detail row under it, goes back to the same control of the
 * row with the same key; keyboard focus on a chart goes back to the mark in its place.
 *
 * Browsers check every file with the host on each load, so this file, the page and its
 * script normally come from the same deploy; a load that straddles a deploy can mix them.
 * So a change here must keep working with the previous page, and a page change that needs
 * a newer runtime must go out after that runtime.
 */
(() => {
  'use strict';

  const PAGE = 'site/dashboard.html'; // the page's markup and styles
  const SCRIPT = 'site/dashboard.js'; // the page's script: its calcs, drawings and controls
  const D3 = 'site/d3.v7.9.2.min.js'; // the copy index.html loads before this file
  const DATA = 'dash/'; // the hourly build: manifest.json and the files it lists
  // The page names its dark-theme logo by its address on the other host that serves it; here
  // the logo is the repository's copy with the yellow C, as on wallets.canton.foundation.
  const LOGO_BLOB = '/_blob/28046e656308f3007f42aae8b02e7e93';
  const LOGO = 'Canton-Foundation-Logo-Yellow.png';
  // The data files, by their ids in dash/manifest.json (DATASETS in make_dash_data.py).
  const IDS = ['grants', 'milestones', 'payments', 'weekly', 'proposals', 'approval_speed',
    'rfps', 'teams_over_time', 'votes', 'build'];
  // Seconds between tries while some file does not match the manifest. Together they
  // span more than 10 minutes, enough to outlast a deploy or a cache on the way. Once the
  // first try and SHOW_FAILED_AFTER more have failed, parts still missing say they didn't
  // load; the tries go on, and a later match draws them.
  const RETRY = [3, 10, 30, 60, 120, 240, 300];
  const SHOW_FAILED_AFTER = 2;
  // Seconds before each further try at the page, its script or d3: five tries in all.
  const PAGE_RETRY = [1, 3, 10, 30];
  // How often to look for a newer build, and how long since the last look before a tab
  // that comes back into view looks again.
  const CHECK_EVERY = 10 * 60 * 1000;
  const RECHECK_ON_RETURN = 2 * 60 * 1000;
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

  const root = document.getElementById('dash-root'); // the page goes here
  const status = document.getElementById('dash-status'); // the status line read out by screen readers
  // id -> what dash.data(id) returns for a data file: {status: 'loading' | 'ok' | 'error', data, message}
  const sources = {};
  IDS.forEach((id) => { sources[id] = { status: 'loading', data: [] }; });
  const calcs = {}; // id -> {inputs, fn}, from dash.calc
  const draws = {}; // name -> a drawing function, or {mount, update, unmount}, from dash.draw
  const onData = []; // functions the page asked to run before the drawings run on new data
  const calcCache = new Map(); // id -> {version, result}: a calc's result for one data version
  const mounted = new WeakMap(); // element -> what its drawing's mount() returned
  const widths = new WeakMap(); // element -> its width the last time it was measured
  const deps = new WeakMap(); // element -> ids its drawing read last time, calcs expanded to their inputs
  const verified = {}; // id -> {sha256, rows}: the latest verified copy of each file
  let reading = null; // ids read by the drawing being run
  let dataVersion = 0; // bumped on every data change; calc results are cached per version
  let started = false; // the page script has run and the drawings have been drawn once
  let stopped = false; // the page could not be loaded, so nothing more is fetched or drawn
  let shown = null; // {man, key, complete}: the build on screen
  let checking = false; // a check() is under way
  let checkTimer = 0; // the next scheduled check()
  let attempt = 0; // retries made for the build being loaded; RETRY[attempt] is the next wait
  let lastCheck = 0; // when the last check() started (ms)
  let scrolled = false; // the link to a section in the address has been followed (or there was none)
  let toldFailed = false; // the status line said that some figures could not be loaded

  // Resolve after s seconds.
  const sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000));
  // True if o has its own property k (not one inherited, such as "constructor").
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // Put text on the status line; the same text is not written again, so it is not read out twice.
  const say = (text) => { if (status && status.textContent !== text) status.textContent = text; };
  // A fetch signal that aborts after ms; undefined (no deadline) in browsers without AbortSignal.timeout.
  const deadline = (ms) =>
    (typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined);
  // True once no data file is still loading (each one is shown or has failed).
  const settled = () => !IDS.some((id) => sources[id].status === 'loading');
  // The text of a caught error, for the console.
  const errorText = (e) => (e && e.message) || e;

  // ---- the API the page script uses ----

  const dash = {
    // Register a calculation: dash.data(id) then returns spec.fn applied to the data of
    // spec.inputs (ids of files or of other calcs).
    calc(id, spec) { calcs[id] = spec; },

    // The current state of a data file or calc: {status, data, message}. A calc is 'ok' only
    // when all its inputs are; otherwise it takes the status of the first input that failed
    // ('error') or, if none did, of the first that is not 'ok'. Its result is kept until the
    // data next changes. While a drawing runs, the ids it reads are noted, so that a data
    // change redraws only the drawings that read it.
    data(id) {
      if (reading) reading.add(id);
      const c = calcs[id];
      if (!c) return sources[id] || { status: 'missing', data: [] };
      const hit = calcCache.get(id);
      if (hit && hit.version === dataVersion) return hit.result;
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
          result = { status: 'error', data: null, message: String(errorText(e)) };
        }
      }
      calcCache.set(id, { version: dataVersion, result });
      return result;
    },

    // Register the drawing for elements with data-draw="name": a function of the element, or
    // {mount(el), update(el, state), unmount(el, state)}. Without fn, it asks for those
    // elements to be drawn again (the page does so when a control changes what they show).
    // Either way they are drawn at once if the drawings have started.
    draw(name, fn) {
      if (fn !== undefined) draws[name] = fn;
      if (started) run(name);
    },

    // Register fn to run before the drawings, at the start and on every data change; it
    // runs at once if the drawings have started.
    onData(fn) {
      onData.push(fn);
      if (started) fn();
    },

    // Part of the host API the page is written against: this host has no page parameters,
    // and nothing to do when the page sets a link.
    params() { return {}; },
    setLink() {},
  };
  window.dash = dash;

  // ---- drawings ----

  // Every element that names a drawing.
  const elements = () => root.querySelectorAll('[data-draw]');
  // An element is drawn by its own drawing unless it sits inside another drawing (which
  // draws it) or inside a hidden part of the page (skipped while hidden).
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

  // Draw one element with its drawing, and note what it read. A drawing given as
  // {mount, update, unmount} is mounted on first use and updated after that; one that throws
  // is unmounted, so its next run mounts it afresh. An error in one drawing is logged and
  // does not stop the others.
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
        if (!mounted.has(el)) {
          el.replaceChildren();
          mounted.set(el, f.mount ? f.mount(el) : undefined);
        }
        if (f.update) f.update(el, mounted.get(el));
      }
    } catch (e) {
      console.error('drawing ' + name + ':', e);
      if (typeof f !== 'function' && mounted.has(el)) {
        try { if (f.unmount) f.unmount(el, mounted.get(el)); } catch (e2) { console.error(e2); }
        mounted.delete(el);
      }
    } finally {
      deps.set(el, expand(reading));
      reading = outer;
    }
  }

  // Draw every element that names the drawing `name`.
  function run(name) {
    elements().forEach((el) => { if (el.dataset.draw === name) runEl(el); });
  }

  // Run the onData functions, then redraw every element, or with `changed` (a Set of ids)
  // only those whose drawings read a changed id.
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

  // True if el's focus came from the keyboard (browsers without :focus-visible count all
  // focus as such). Focus that a mouse click left on a chart is not put back, so its
  // tooltip stays closed.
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
  // drawing that changes its own height cannot loop). The first measurement of an
  // element only records its width.
  const resized = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    entries.forEach((en) => {
      const w = Math.round(en.contentRect.width);
      const before = widths.get(en.target);
      widths.set(en.target, w);
      if (before !== undefined && before !== w) keepFocus(() => runEl(en.target));
    });
  }) : null;

  // Called once the page script has run: draw everything with the data there is so far,
  // watch the drawings' widths, and follow a link to a section if the data allows.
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

  // The id of the section a link's #hash names, with an old site's id mapped to the section
  // that took its place; null when there is none or the hash is not valid percent-encoding.
  function sectionOf(hash) {
    let id = '';
    try { id = decodeURIComponent(hash.replace(/^#/, '')); } catch (e) { return null; }
    if (!id) return null;
    return own(OLD_ANCHORS, id) ? OLD_ANCHORS[id] : id;
  }

  // The page draws late, so a link to one of its sections is followed once a build is on
  // screen and either all of it is in or nothing is loading any more (some parts failed).
  // A fragment navigation, unlike a plain scroll, also moves the point where Tab starts.
  // The jump happens only if the reader has not scrolled (scrollY under 10 px) nor moved
  // focus; otherwise only the address is corrected (an old site's id becomes the section's).
  // Acts once per page load.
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
      // In case the navigation did not bring the section to the top, scroll there directly.
      if (window.scrollY < 10 && target.getBoundingClientRect().top > 10) target.scrollIntoView({ block: 'start' });
    } else if (hash !== location.hash) {
      try { history.replaceState(null, '', hash); } catch (e) { /* ignore */ }
    }
  }

  // An old-site link followed on an open page goes to the section that took its place.
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (own(OLD_ANCHORS, id) && document.getElementById(OLD_ANCHORS[id])) location.replace('#' + OLD_ANCHORS[id]);
  });

  // ---- the page ----

  // The skip links in index.html point into the page, so they show only while it is there.
  const skipLinks = (on) => document.querySelectorAll('.dash-skip').forEach((n) => { n.hidden = !on; });

  // Give up: stop all fetching and drawing, and show `message` in place of the page.
  function fail(message) {
    stopped = true;
    clearTimeout(checkTimer);
    skipLinks(false);
    const p = document.createElement('p');
    p.className = 'dash-note';
    p.textContent = message;
    root.replaceChildren(p);
    say(message);
  }

  // Fetch the page's HTML, trying again after each PAGE_RETRY wait. Resolves to {html,
  // version}, where version is the response's Last-Modified or ETag (else the time), and
  // rejects once the last try has failed.
  async function fetchPage() {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(PAGE, { cache: 'no-cache', signal: deadline(PAGE_DEADLINE) });
        if (!res.ok) throw new Error(PAGE + ': HTTP ' + res.status);
        const version = res.headers.get('last-modified') || res.headers.get('etag') || String(Date.now());
        return { html: await res.text(), version };
      } catch (e) {
        if (i >= PAGE_RETRY.length) throw e;
        console.warn('dashboard page:', errorText(e));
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
  // here, since the page script uses it from its first lines. Resolves to true once d3
  // is there, false if it never came.
  async function ensureD3() {
    for (let i = 0; i < PAGE_RETRY.length && typeof window.d3 === 'undefined'; i++) {
      console.warn('dashboard: d3 did not load, trying again');
      await sleep(PAGE_RETRY[i]);
      if (typeof window.d3 === 'undefined') await addScript(D3 + '?try=' + (i + 1));
    }
    return typeof window.d3 !== 'undefined';
  }

  // Load the page script; once it has run, start() draws the page. `tries` counts the
  // tries already made. The script's address carries the version of the page that was
  // just served, so the browser never pairs a cached older script with a newer page. A
  // try that fails or takes too long is followed by another; a copy that still arrives
  // late does no harm, because start() runs only once.
  function loadScript(pageVersion, tries) {
    if (started || stopped) return;
    const s = document.createElement('script');
    let over = false; // set once this try has failed or timed out, so it is not handled twice
    let t = 0;
    const next = () => {
      if (over || started || stopped) return;
      over = true;
      clearTimeout(t);
      if (tries < PAGE_RETRY.length) setTimeout(() => loadScript(pageVersion, tries + 1), PAGE_RETRY[tries] * 1000);
      else fail(LOAD_FAILED);
    };
    t = setTimeout(next, PAGE_DEADLINE);
    s.onload = () => { clearTimeout(t); start(); };
    s.onerror = () => { s.remove(); next(); };
    s.src = SCRIPT + '?v=' + encodeURIComponent(pageVersion) + (tries ? '&try=' + tries : '');
    document.body.appendChild(s);
  }

  // Put the page into #dash-root, then load its script once d3 is there (d3 is checked
  // while the page downloads). Either one failing for good shows LOAD_FAILED instead.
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
    loadScript(page.version, 0);
  }

  // ---- data ----

  // crypto.subtle exists only in secure contexts (https pages and localhost).
  const subtle = window.crypto && window.crypto.subtle;
  if (!subtle) console.warn('dashboard data: no crypto.subtle here, so files are checked by size and rows only');

  // A file's bytes, never from the browser's cache. Rejects on an HTTP error or after DATA_DEADLINE.
  async function fetchBytes(path) {
    const res = await fetch(path, { cache: 'no-store', signal: deadline(DATA_DEADLINE) });
    if (!res.ok) throw new Error(path + ': HTTP ' + res.status);
    return res.arrayBuffer();
  }

  // The SHA-256 of some bytes, as lowercase hex (as the manifest writes it).
  async function sha256(buf) {
    const d = new Uint8Array(await subtle.digest('SHA-256', buf));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Parse JSON bytes.
  const decode = (buf) => JSON.parse(new TextDecoder().decode(buf));
  // Names a build by its files' checksums: the same key means the same figures.
  const keyOf = (man) => IDS.map((id) => (man.files[id] && man.files[id].sha256) || '-').join(',');
  // When a build's inputs were made (ms): the later of the data and votes times, 0 if unknown.
  const stampOf = (man) => Math.max(Date.parse(man.data_generated_at) || 0, Date.parse(man.votes_generated_at) || 0);
  // build.json repeats the manifest's own times, so they stand in for it if it lags.
  const buildRows = (man) => [{
    data_built_at: man.data_generated_at,
    payments_fetched_at: man.payments_fetched_at || '',
    votes_built_at: man.votes_generated_at,
  }];

  // Fetch the file a manifest entry `f` names and return its rows, or null if its size,
  // sha256 or row count does not match the entry. Rejects if it cannot be fetched or parsed.
  async function fetchVerified(f) {
    const buf = await fetchBytes(DATA + f.file);
    if (buf.byteLength !== f.bytes) return null;
    if (subtle && (await sha256(buf)) !== f.sha256) return null;
    const doc = decode(buf);
    return doc && Array.isArray(doc.rows) && doc.rows.length === f.rows ? doc.rows : null;
  }

  // Load every file of the build `man` describes, reusing a verified copy whose sha256 has
  // not changed. Returns {rows: id -> rows, unverified: ids that did not load or match yet,
  // absent: ids the manifest does not list}. Nothing is thrown: a failure only puts the id
  // in a list.
  async function loadBuild(man) {
    const rows = {};
    const unverified = [];
    const absent = [];
    // A file that is not there: build.json is the one the manifest can stand in for; any
    // other goes on `list`.
    const missing = (id, list) => {
      if (id === 'build') rows.build = buildRows(man);
      else list.push(id);
    };
    await Promise.all(IDS.map(async (id) => {
      const f = man.files[id];
      if (!f || typeof f.file !== 'string' || !/^[A-Za-z0-9_-]+\.json$/.test(f.file)) {
        missing(id, absent);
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
        console.warn('dashboard data:', errorText(e));
      }
      missing(id, unverified);
    }));
    return { rows, unverified, absent };
  }

  // After the data files in `changed` (a Set of ids) changed: drop the cached calc results
  // and, once the drawings have started, redraw what read those files, keeping focus.
  function redraw(changed) {
    if (!changed.size) return;
    dataVersion++;
    if (started) keepFocus(() => runAll(changed));
  }

  // Put a loaded build (`got`, from loadBuild) on screen: its verified files are shown, and
  // the rest show as loading until a later try verifies them. Once the build is complete,
  // the status line is cleared, or says all figures are loaded now if it had said some failed.
  function show(man, got) {
    if (stopped) return;
    // A newer build gets its own count of tries, and its missing parts load afresh.
    const fresh = !shown || stampOf(man) > stampOf(shown.man);
    if (fresh) attempt = 0;
    const before = {};
    IDS.forEach((id) => {
      before[id] = sources[id];
      if (got.rows[id]) sources[id] = { status: 'ok', data: got.rows[id] };
      else if (got.absent.includes(id)) sources[id] = { status: 'error', data: [], message: 'not in this build' };
      // Within one build, a part shown as failed stays so until it verifies.
      else if (fresh || sources[id].status !== 'error') sources[id] = { status: 'loading', data: [] };
    });
    shown = { man, key: keyOf(man), complete: got.unverified.length === 0 };
    redraw(new Set(IDS.filter((id) => before[id].status !== sources[id].status || before[id].data !== sources[id].data)));
    if (shown.complete) {
      say(toldFailed ? 'All figures are loaded now.' : '');
      toldFailed = false;
    }
    maybeScroll(settled());
  }

  // Show every part that is still loading as failed, and say so on the status line. The
  // tries go on, and a later verified copy replaces the failure.
  function markFailed() {
    if (stopped) return;
    const changed = new Set(IDS.filter((id) => sources[id].status === 'loading'));
    changed.forEach((id) => { sources[id] = { status: 'error', data: [], message: 'could not be loaded' }; });
    if (!changed.size) return;
    redraw(changed);
    say('Some figures could not be loaded.');
    toldFailed = true;
    maybeScroll(true);
  }

  // Read the manifest and, if it names a newer or different build (or the one on screen is
  // incomplete), load and show it; then schedule the next check. While a file is missing,
  // checks come after the RETRY waits (the parts still missing are shown as failed after
  // SHOW_FAILED_AFTER of them); once they run out, or all is in, the next check comes after
  // CHECK_EVERY and the waits start over. Only one check runs at a time.
  async function check() {
    if (checking || stopped) return;
    checking = true;
    clearTimeout(checkTimer);
    lastCheck = Date.now();
    let retry = false;
    try {
      const man = decode(await fetchBytes(DATA + 'manifest.json'));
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
      console.warn('dashboard data:', errorText(e));
      retry = true;
    } finally {
      checking = false;
    }
    if (stopped) return;
    if (retry) {
      if (attempt >= SHOW_FAILED_AFTER) markFailed();
      if (attempt < RETRY.length) {
        checkTimer = setTimeout(check, RETRY[attempt++] * 1000);
        return;
      }
    }
    attempt = 0;
    checkTimer = setTimeout(check, CHECK_EVERY);
  }

  // A tab that comes back into view looks for a newer build, unless it looked recently.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > RECHECK_ON_RETURN) check();
  });

  // The data and the page load side by side: the page draws whatever data has arrived when
  // its script has run, and each build is drawn as it is verified.
  say('Loading the figures…');
  check();
  mountPage();
})();
