// The Canton Development Fund dashboard: its calculations, number and date formats, and drawings.
//
// dashboard.html is the page's markup; this script fills it in. site/runtime.js gives it d3 and a small API:
//   dash.calc(id, spec)  registers a calculation: spec.fn gets the data of the data sets or calculations
//                        named in spec.inputs, in that order, and returns its result.
//   dash.data(id)        returns {status, data} for a data set or calculation; status is 'loading', 'ok'
//                        or 'error' (site/runtime.js also says 'missing' for an id it does not know).
//   dash.draw(name, fn)  registers the drawing of every element with data-draw="name": fn(element) draws
//                        one. A drawing that keeps something between draws (a timer, say) registers
//                        {mount, update, unmount} instead. dash.draw(name) on its own draws them again.
// The runtime draws an element again when data it read changes (site/runtime.js says how), and when its width changes
// if it has data-resize: the drawings that measure their box (the charts and the headline bar) have it in
// dashboard.html. A drawing can run as soon as it is registered, so whatever it uses is defined above it.

(() => {
  'use strict';

  // The runtime loads this script once, but after a retry a slow first copy can still arrive: whichever copy runs
  // second does nothing.
  if (window.cdfDashboard) return;
  window.cdfDashboard = true;

  // ---------- Calculations ----------
  // Each one is worked out from the data sets or calculations named in its inputs, and kept until the data changes.

  // The sum of field `f` over `rows`; a missing or non-numeric value counts as 0.
  const sumOf = (rows, f) => rows.reduce((a, r) => a + (Number(r[f]) || 0), 0);
  // The value of measure `m` in the proposals data set (rows of {measure, value}); 0 when it is not there.
  const measure = (proposals, m) => Number((proposals.find((r) => r.measure === m) || {}).value) || 0;

  // Fund totals. Committed and still to pay are summed over every approved grant; a grant's still to pay is its
  // committed less the payments tied to it, never below 0. Paid is every payment from the fund, so it includes any
  // payment not yet tied to a grant.
  dash.calc('totals', {
    inputs: ['grants', 'payments', 'teams'],
    fn: (grants, payments, teams) => {
      const committed = sumOf(grants, 'committed');
      const paid = sumOf(payments, 'amount');
      return [{
        committed,
        paid,
        remaining: sumOf(grants, 'remaining'),
        paid_share: committed ? paid / committed : 0,
        waiting_cc: sumOf(grants, 'accepted_unpaid') + sumOf(grants, 'in_vote'),
        grants: grants.length,
        teams: teams.length,
        repeat_teams: teams.filter((t) => t.grants > 1).length,
      }];
    },
  });

  // The number of on-chain payments from the fund that Lighthouse records.
  dash.calc('payment_count', {
    inputs: ['payments'],
    fn: (payments) => payments.length,
  });

  // Where the committed money is: committed CC split into paid, approved but unpaid, in a vote, vote failed and not
  // yet delivered, each with its share of the whole.
  dash.calc('budget', {
    inputs: ['grants'],
    fn: (grants) => {
      const committed = sumOf(grants, 'committed');
      return [
        ['paid', 'Paid', 'paid'],
        ['accepted_unpaid', 'Approved, awaiting payment', 'accepted_unpaid'],
        ['in_vote', 'In a vote', 'in_vote'],
        ['vote_failed', 'Vote failed, to redeliver', 'vote_failed'],
        ['not_delivered', 'Not yet delivered', 'not_delivered'],
      ].map(([part, label, field]) => {
        const amount = sumOf(grants, field);
        return { part, label, amount, share: committed ? amount / committed : 0 };
      });
    },
  });

  // Milestones waiting on the fund: approved by vote but unpaid, and in a vote now.
  dash.calc('waiting', {
    inputs: ['milestones'],
    fn: (milestones) => {
      const accepted = milestones.filter((m) => m.status === 'accepted').length;
      const voting = milestones.filter((m) => m.status === 'voting').length;
      return [{ milestones: accepted + voting, accepted, voting }];
    },
  });

  // Milestones by status: how many are in each, and the CC they carry where an amount is given.
  dash.calc('ms_status', {
    inputs: ['milestones'],
    fn: (milestones) => [
      ['paid', 'Paid'],
      ['accepted', 'Approved, awaiting payment'],
      ['voting', 'In a vote'],
      ['failed', 'Vote failed'],
      ['open', 'Not yet delivered'],
      ['closed', 'Closed'],
    ].map(([status, label]) => {
      const rows = milestones.filter((m) => m.status === status);
      return { status, label, milestones: rows.length, amount: sumOf(rows, 'amount') };
    }),
  });

  // Paid by month: payments summed by calendar month, oldest first.
  dash.calc('monthly_paid', {
    inputs: ['payments'],
    fn: (payments) => {
      const by = {};
      payments.forEach((p) => {
        by[p.month] = by[p.month] || { month: p.month, paid: 0, payments: 0 };
        by[p.month].paid += Number(p.amount) || 0;
        by[p.month].payments += 1;
      });
      return Object.values(by).sort((a, b) => (a.month < b.month ? -1 : 1));
    },
  });

  // The teams a grant pays, each with its share of the grant's committed and paid CC: two or more make a joint grant.
  // A share marked unnamed is for recipients the proposal doesn't name (third-party auditors, say): it shows in the
  // grant's split but is no team. A grant row built before rows carried their shares counts in full for the team its
  // proposal names first.
  const sharesOf = (g) => (Array.isArray(g.shares) && g.shares.length ? g.shares
    : [{ team: g.lead_team || g.team, committed: g.committed, paid: g.paid }]);

  // Committed and paid by team, largest committed first. A joint grant counts toward each of its teams by that team's
  // share, and adds to each one's grants and joint (its grants shared with other teams). Shares for recipients a
  // proposal doesn't name are left out, so the teams add up to less than the fund when a grant has one.
  dash.calc('teams', {
    inputs: ['grants'],
    fn: (grants) => {
      const by = {};
      grants.forEach((g) => {
        const shares = sharesOf(g).filter((s) => !s.unnamed);
        shares.forEach((s) => {
          const t = s.team;
          by[t] = by[t] || { team: t, committed: 0, paid: 0, grants: 0, joint: 0 };
          by[t].committed += Number(s.committed) || 0;
          by[t].paid += Number(s.paid) || 0;
          by[t].grants += 1;
          if (shares.length > 1) by[t].joint += 1;
        });
      });
      return Object.values(by).sort((a, b) => b.committed - a.committed);
    },
  });

  // The share held by the top 3 teams: the committed CC of the three teams with the most, over all committed CC
  // (recipients a proposal doesn't name included, though they are no team).
  dash.calc('top3_share', {
    inputs: ['grants', 'teams'],
    fn: (grants, teams) => {
      const total = sumOf(grants, 'committed');
      return total ? sumOf(teams.slice(0, 3), 'committed') / total : 0;
    },
  });

  // The share of proposals funded: approved proposals over all proposals submitted.
  dash.calc('approval_rate', {
    inputs: ['proposals'],
    fn: (proposals) => (measure(proposals, 'submitted') ? measure(proposals, 'approved') / measure(proposals, 'submitted') : 0),
  });

  // Votes by result: proposals and milestones put to a GitVote vote, counted by the result of their latest vote, and
  // every vote held on them, re-votes included.
  dash.calc('votes_summary', {
    inputs: ['votes'],
    fn: (votes) => [{
      total: votes.length,
      in_progress: votes.filter((v) => v.status === 'in_progress').length,
      passed: votes.filter((v) => v.status === 'passed').length,
      failed: votes.filter((v) => v.status === 'failed').length,
      rounds: votes.reduce((a, v) => a + (Number(v.round) || 1), 0),
    }],
  });

  // ---------- Page state ----------

  // What the reader has set on the page, kept across redraws:
  //   sort, q      the ledger's sort and search box.
  //   team         set when a team bar is clicked: the ledger then lists that team's own grants.
  //   allPay       the payments table lists every payment, not only the latest.
  //   open         keys of the ledger rows that are expanded.
  //   refocus      key of the ledger row to give keyboard focus to when the ledger is next drawn.
  //   rfpOpen, rfpRefocus   the same two for the RFP table's rows.
  //   vq, vstatus, vkind   the votes table's search and filters.
  //   unfolded     names of the tables whose "Show N more" button was pressed (see foldRows).
  const state = {
    sort: 'committed', q: '', team: null, allPay: false, open: new Set(), refocus: null, rfpOpen: new Set(), rfpRefocus: null,
    vq: '', vstatus: 'all', vkind: 'all', unfolded: new Set(),
  };

  // ---------- Formatting ----------

  // Wraps a formatter so that a missing value, or one that is not a number, shows as a dash.
  const orDash = (format) => (v) => (v == null || isNaN(v) ? '—' : format(v));

  // The number formats. A figure in the markup names one with data-fmt (see the 'val' drawing).
  const FMT = {
    // Compact CC: 412.2M / 520k / 900. From 999,500 up it is millions, so nothing shows as "1000k".
    cc: orDash((n) => {
      const a = Math.abs(n);
      if (a >= 999500) return (n / 1e6).toFixed(1) + 'M';
      if (a >= 1e3) return (n / 1e3).toFixed(0) + 'k';
      return String(Math.round(n));
    }),
    // Full CC with thousands separators: 28,378,378. A coupon can carry half a
    // CC (1,064,188.5), so up to two decimals show and payments add up to their total.
    full: orDash(d3.format(',.2~f')),
    // A count: 1,234.
    num: orDash(d3.format(',.0f')),
    // A share (0.304) as a percentage: 30% with pct, 30.4% with pct1.
    pct: orDash((v) => (v * 100).toFixed(0) + '%'),
    pct1: orDash((v) => (v * 100).toFixed(1) + '%'),
    // A vote's share, which votes.json gives out of 100 (66.666): 66.67 with of100, 67 with of100r. The % sign is
    // left to the caller.
    of100: orDash(d3.format('.2~f')),
    of100r: orDash((v) => v.toFixed(0)),
  };
  // Axis ticks drop a trailing ".0": 500M, not 500.0M.
  const fmtTick = (n) => FMT.cc(n).replace(/\.0(?=[Mk]$)/, '');

  // Dates and times, in UTC like the data.
  const monthFmt = d3.utcFormat('%b');
  const yearFmt = d3.utcFormat('%Y');
  const axisMonth = (d) => (d.getUTCMonth() === 0 ? yearFmt(d) : monthFmt(d)); // a January tick shows its year
  const monthYearFmt = d3.utcFormat('%B %Y'); // November 2026
  const dayFmt = d3.utcFormat('%Y-%m-%d'); // 2026-11-30
  const stampFmt = d3.utcFormat('%Y-%m-%d %H:%M UTC');
  // A date or time string ("2026-11-30…") as midnight UTC of its day.
  const parseDay = (s) => new Date(String(s).slice(0, 10) + 'T00:00:00Z');
  // The day of a date or time string, as written in the data, or a dash when there is none.
  const isoDay = (s) => (s ? String(s).slice(0, 10) : '—');
  // True when the date is the last day of its month.
  const isMonthEnd = (d) => d3.utcDay.offset(d, 1).getUTCDate() === 1;

  // "1 grant", "3 grants": a count and its noun.
  const plural = (n, noun) => n + ' ' + noun + (Number(n) === 1 ? '' : 's');
  // A link from the data is followed only if it is a web address; anything else shows as plain text.
  const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//.test(u) ? u : null);
  // Smooth scrolling, unless the reader has asked for less motion.
  const scrollMode = () => (window.matchMedia('(prefers-reduced-motion: no-preference)').matches ? 'smooth' : 'auto');

  // ---------- Building blocks ----------

  // Creates a `tag` element with an optional class and text.
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // A link to `url` that opens in a new tab, or plain text when `url` is not a web address.
  function link(text, url, cls) {
    const u = safeUrl(url);
    if (!u) return el('span', cls, text);
    const a = el('a', cls, text);
    a.href = u;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }

  // Milestone statuses: the pill's word, icon and colour class, and the colour of the status's bar.
  const MS = {
    paid: { tag: 'Paid', icon: '✓', cls: 'paid', mark: 'var(--c-paid)' },
    accepted: { tag: 'Approved', icon: '◷', cls: 'approved', mark: 'var(--c-approved)' },
    voting: { tag: 'In vote', icon: '⚖', cls: 'vote', mark: 'var(--c-vote)' },
    failed: { tag: 'Failed', icon: '✕', cls: 'failed', mark: 'var(--c-failed)' },
    open: { tag: 'Open', icon: '○', cls: 'open', mark: 'var(--c-open)' },
    closed: { tag: 'Closed', icon: '–', cls: 'closed', mark: 'var(--c-closed)' },
  };

  // A status pill: an icon and a word in the status's colour, so colour never carries the meaning alone.
  // `meta` is {cls, icon, tag} (an MS entry, say); `text`, when given, replaces its tag.
  function pill(meta, text) {
    const s = el('span', 'cdf-pill cdf-pill-' + meta.cls);
    const i = el('span', null, meta.icon);
    i.setAttribute('aria-hidden', 'true');
    s.append(i, document.createTextNode(text || meta.tag));
    return s;
  }

  // ---------- Chart parts ----------

  // Puts a chart box into its waiting / failed / empty state. Returns true when the data is ready to draw.
  function ready(box, d) {
    const ok = d.status === 'ok' && d.data != null && (!Array.isArray(d.data) || d.data.length > 0);
    if (ok) { box.classList.remove('dash-skeleton'); return true; }
    box.replaceChildren();
    if (d.status === 'loading') { box.classList.add('dash-skeleton'); return false; }
    box.classList.remove('dash-skeleton');
    if (d.status === 'error') box.append(el('p', 'cdf-empty', 'This part didn’t load.'));
    else if (d.status === 'ok') box.append(el('p', 'cdf-empty', 'Nothing to show yet.'));
    else box.append(el('p', 'cdf-empty', '—'));
    return false;
  }

  // Shows the empty note in a chart box whose data is in but has nothing to draw.
  function nothingYet(box) {
    box.replaceChildren(el('p', 'cdf-empty', 'Nothing to show yet.'));
  }

  // A tooltip kept inside its chart's box (which must be positioned). It sits below and right of the point it is for,
  // or to its left where it would run past the box's right edge, and never above or left of the box.
  // show(ev, title, rows) follows the pointer; showAt(node, title, rows) sits on the middle of a focused mark;
  // `rows` are the lines under the title. hide() closes it.
  function makeTip(box) {
    const GAP = 14; // px between the point and the tooltip
    const t = el('div', 'cdf-tip');
    t.hidden = true;
    box.append(t);
    // Writes the title and rows into the tooltip and shows it.
    const fill = (title, rows) => {
      t.replaceChildren(el('div', 'cdf-tip-t', title), ...rows.map((r) => el('div', 'cdf-tip-r', r)));
      t.hidden = false;
    };
    const place = (mx, my) => {
      const w = t.offsetWidth;
      const cw = box.clientWidth;
      let left = mx + GAP;
      if (left + w > cw) left = Math.max(0, mx - GAP - w);
      t.style.left = left + 'px';
      t.style.top = Math.max(0, my + GAP) + 'px';
    };
    return {
      show(ev, title, rows) {
        fill(title, rows);
        const [mx, my] = d3.pointer(ev, box);
        place(mx, my);
      },
      showAt(node, title, rows) {
        fill(title, rows);
        const b = box.getBoundingClientRect();
        const r = node.getBoundingClientRect();
        place(r.left - b.left + r.width / 2, r.top - b.top + r.height / 2);
      },
      hide() { t.hidden = true; },
    };
  }

  // Opens `tip` with `title` and `rows` on `node` by hover, a tap or keyboard focus, so no value needs a mouse.
  // Escape, blur and a mouse or pen leaving close it; a tap's tooltip stays open after the finger lifts.
  function bindTip(node, tip, title, rows) {
    // Opens the tooltip where the pointer is.
    const show = (ev) => tip.show(ev, title, rows);
    node.addEventListener('pointermove', show);
    node.addEventListener('pointerdown', show);
    node.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'touch') tip.hide(); });
    node.addEventListener('pointercancel', () => tip.hide()); // a finger that scrolls, not a tap
    node.addEventListener('focus', () => tip.showAt(node, title, rows));
    node.addEventListener('blur', () => tip.hide());
    node.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') tip.hide(); });
  }

  // Makes each mark of the d3 selection `sel` focusable, labelled for assistive tech, and the opener of `tip`
  // (see bindTip). title(d) and rows(d) give the tooltip of the mark with data d.
  // With `click` ({fn, hint}), the mark is also a button: a click, Enter or Space runs click.fn(d), and its
  // label ends with click.hint.
  function tipTarget(sel, tip, title, rows, click) {
    sel.attr('class', 'cdf-hit').attr('tabindex', 0).attr('role', click ? 'button' : 'img')
      .attr('aria-label', (r) => title(r) + ': ' + rows(r).join(', ') + (click ? '. ' + click.hint : ''))
      .each(function (r) { bindTip(this, tip, title(r), rows(r)); });
    if (click) {
      sel.on('click', (ev, r) => click.fn(r))
        .on('keydown', (ev, r) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); click.fn(r); } });
    }
  }

  // The width in px of `text` set in `svg` with class `cls`, measured on a copy that is removed again at once.
  function textWidth(svg, text, cls) {
    const t = svg.append('text').attr('class', cls).text(text);
    const w = t.node().getComputedTextLength();
    t.remove();
    return w;
  }

  // SVG paths for bars with a rounded data end, of radius rr (4 by default): the right end of a horizontal bar
  // (hbarPath), the top of a column (vbarPath). A bar of no length draws nothing.
  function hbarPath(x, y, w, h, rr) {
    if (w <= 0) return '';
    const r = Math.min(rr || 4, w, h / 2);
    return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  }
  function vbarPath(x, y, w, h, rr) {
    if (h <= 0) return '';
    const r = Math.min(rr || 4, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }

  // Adds the <svg> a chart draws in: `height` px tall, its viewBox as wide as the box (at least 200px), so one unit
  // is one pixel. Every chart's marks can take focus, so its <svg> is a labelled group of labelled marks.
  function svgIn(box, height, label) {
    return d3.select(box).append('svg').attr('height', height).attr('viewBox', `0 0 ${Math.max(200, box.clientWidth)} ${height}`)
      .attr('role', 'group').attr('aria-label', label);
  }

  // One bar split into parts: each part as wide as its share of the total, and labelled
  // inside where it is over 5% of it. parts: [{label, value, cls}], where cls picks the colour (.cdf-seg-*); parts with
  // no value are left out. opts.inline(v) formats a value inside its part and opts.full(v) in the tooltip, which also
  // gives the share "of " + opts.totalLabel; opts.aria labels the whole bar.
  function shareBar(box, parts, opts) {
    box.replaceChildren();
    const total = d3.sum(parts, (p) => p.value) || 1;
    const bar = el('div', 'cdf-sharebar');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', opts.aria);
    box.append(bar);
    const tip = makeTip(box);
    parts.filter((p) => p.value > 0).forEach((p) => {
      const s = el('span', 'cdf-seg cdf-seg-' + p.cls);
      s.style.flex = p.value + ' 1 0px';
      if (p.value / total > 0.05) s.textContent = opts.inline(p.value);
      const rows = [opts.full(p.value), FMT.pct(p.value / total) + ' of ' + opts.totalLabel];
      s.tabIndex = 0;
      s.setAttribute('role', 'img');
      s.setAttribute('aria-label', p.label + ': ' + rows.join(', '));
      bindTip(s, tip, p.label, rows);
      bar.append(s);
    });
  }

  // ---------- Single numbers ----------

  // One figure in the text. data-source names a data set or calculation; data-field the field to show (none for a
  // calculation that returns one number); data-where ("field=value", the value URI-encoded) or data-row (0 by default)
  // the row; data-fmt a key of FMT (num by default). It shows a dash until its data is in.
  dash.draw('val', (node) => {
    const d = dash.data(node.dataset.source);
    const format = FMT[node.dataset.fmt] || FMT.num;
    if (d.status !== 'ok') {
      node.textContent = '—';
      if (d.status !== 'loading') node.classList.remove('dash-skeleton');
      return;
    }
    let v = null;
    const f = node.dataset.field;
    if (!f) v = d.data;
    else {
      const rows = Array.isArray(d.data) ? d.data : [d.data];
      let row;
      if (node.dataset.where) {
        const [k, val] = node.dataset.where.split('=');
        row = rows.find((r) => String(r[k]) === decodeURIComponent(val));
      } else row = rows[Number(node.dataset.row || 0)];
      v = row ? Number(row[f]) : null;
    }
    node.textContent = format(v);
    node.classList.remove('dash-skeleton');
  });

  // A time stamp at least this many hours old also says its age, in amber (the page's definitions say the same).
  const STALE_HOURS = 3;

  // When the pipeline last read its sources, in UTC: data-source and data-field name the time stamp in the first row.
  function drawAsof(node) {
    const d = dash.data(node.dataset.source);
    const row = d.status === 'ok' && Array.isArray(d.data) ? d.data[0] : null;
    const t = row && row[node.dataset.field] ? new Date(String(row[node.dataset.field])) : null;
    if (d.status !== 'loading') node.classList.remove('dash-skeleton');
    if (!t || isNaN(t)) { node.textContent = '—'; node.classList.remove('cdf-stale'); return; }
    const hours = Math.floor((Date.now() - t) / 3600e3);
    node.textContent = stampFmt(t) + (hours >= STALE_HOURS ? ' (' + hours + ' hours ago)' : '');
    node.classList.toggle('cdf-stale', hours >= STALE_HOURS);
  }
  // The age changes while a page stays open, so the stamp is redrawn every minute as well as when the data changes.
  dash.draw('asof', {
    mount: (node) => setInterval(() => drawAsof(node), 60e3),
    update: (node) => drawAsof(node),
    unmount: (node, timer) => clearInterval(timer),
  });

  // ---------- Headline bar: committed vs paid ----------

  // The paid share of all committed CC as a filling bar: the amount paid on the fill, the share and the amount
  // committed at the right end.
  dash.draw('progress', (box) => {
    const d = dash.data('totals');
    if (!ready(box, d)) return;
    const t = d.data[0];
    box.replaceChildren();
    const track = el('div', 'cdf-progress-track');
    track.setAttribute('role', 'img');
    track.setAttribute('aria-label', FMT.pct1(t.paid_share) + ' of the committed CC has been paid');
    const fill = el('div', 'cdf-progress-fill');
    fill.style.width = Math.max(0, Math.min(100, (Number(t.paid_share) || 0) * 100)) + '%';
    const val = el('span', 'cdf-progress-val');
    val.append(el('span', null, FMT.cc(t.paid)), document.createTextNode(' CC'));
    fill.append(val);
    const pct = el('div', 'cdf-progress-pct');
    const ofWrap = el('span', 'cdf-progress-of');
    ofWrap.append(document.createTextNode('of '), el('span', null, FMT.cc(t.committed)), document.createTextNode(' committed'));
    pct.append(el('span', null, FMT.pct1(t.paid_share)), ofWrap);
    track.append(fill, pct);
    box.append(track);
    // The fill keeps its true width; when it is too short for its label and padding (a phone, or little paid),
    // the label sits just past its end.
    fill.classList.toggle('cdf-out', val.offsetWidth + 24 > fill.offsetWidth);
  });

  // ---------- Share bars ----------

  // Committed CC split by how far each grant's milestones have got (the 'budget' calculation).
  dash.draw('budget-bar', (box) => {
    const d = dash.data('budget');
    if (!ready(box, d)) return;
    if (!d.data.some((r) => Number(r.amount) > 0)) { nothingYet(box); return; }
    const cls = { paid: 'paid', accepted_unpaid: 'approved', in_vote: 'vote', vote_failed: 'failed', not_delivered: 'track' };
    shareBar(box, d.data.map((r) => ({ label: r.label, value: Number(r.amount) || 0, cls: cls[r.part] || 'track' })), {
      inline: FMT.cc, full: (v) => FMT.full(v) + ' CC', totalLabel: 'committed',
      aria: 'Committed CC split into paid, approved but unpaid, in a vote, vote failed and not yet delivered',
    });
  });

  // Every proposal submitted, split by outcome: funded, still open, closed without funding.
  dash.draw('proposals-bar', (box) => {
    const d = dash.data('proposals');
    if (!ready(box, d)) return;
    const parts = [
      { label: 'Approved and funded', value: measure(d.data, 'approved'), cls: 'committed' },
      { label: 'Still open', value: measure(d.data, 'open'), cls: 'approved' },
      { label: 'Closed without funding', value: measure(d.data, 'closed_unfunded'), cls: 'track' },
    ];
    if (!parts.some((p) => p.value > 0)) { nothingYet(box); return; }
    shareBar(box, parts, {
      inline: (v) => FMT.num(v), full: (v) => FMT.num(v) + ' proposals', totalLabel: 'submitted',
      aria: 'Proposals by outcome: approved, still open, closed without funding',
    });
  });

  // ---------- Line charts ----------

  // The frame of a line chart: the value axis at `leftM`, with grid lines across the plot (`innerW` wide), and under
  // the plot, at `base`, the month axis. `ticks` is about how many values the value axis shows and `format` their
  // format (d3's own when not given); `months` is how many months apart the month labels are.
  function lineAxes(svg, x, y, { leftM, innerW, base, ticks, format, months }) {
    svg.append('g').attr('transform', `translate(${leftM},0)`)
      .call(d3.axisLeft(y).ticks(ticks).tickSize(-innerW).tickFormat(format))
      .call((g) => g.select('.domain').remove());
    svg.append('g').attr('transform', `translate(0,${base})`)
      .call(d3.axisBottom(x).ticks(d3.utcMonth.every(months)).tickFormat(axisMonth).tickSizeOuter(0));
  }

  // Draws field `key` of the rows ({date, ...}) as a line in `color`.
  function drawLine(svg, rows, x, y, key, color) {
    svg.append('path').datum(rows).attr('fill', 'none').style('stroke', color).attr('stroke-width', 2)
      .attr('stroke-linejoin', 'round').attr('d', d3.line().x((r) => x(r.date)).y((r) => y(r[key])));
  }

  // A dot that marks the picked point on a line; hidden until a point is picked.
  const hoverDot = (svg, color) => svg.append('circle').attr('r', 4).style('fill', color)
    .style('stroke', 'var(--panel)').attr('stroke-width', 2).style('display', 'none');

  // Labels each line at its end: texts[i] beside series[i]'s value in `last`, the latest row. When two labels would
  // sit closer than 14px they are pushed apart around their middle, the first one above (its line is never below
  // the second's).
  function endLabels(svg, series, texts, last, x, y) {
    const ys = series.map((s) => y(last[s.key]));
    if (ys.length === 2 && Math.abs(ys[0] - ys[1]) < 14) { const mid = (ys[0] + ys[1]) / 2; ys[0] = mid - 7; ys[1] = mid + 7; }
    series.forEach((s, i) => {
      svg.append('text').attr('class', 'cdf-vl').attr('x', x(last.date) + 6).attr('y', ys[i]).attr('dy', '0.32em').text(texts[i]);
    });
  }

  // The markers of a chart with several lines: a crosshair from `top` to `base` and a dot on each line, hidden until
  // a row is picked. Returns lineFocus's mark and unmark for them.
  function lineMarkers(svg, series, x, y, top, base) {
    const cross = svg.append('line').attr('class', 'cdf-cross').attr('y1', top).attr('y2', base).style('display', 'none');
    const dots = series.map((s) => hoverDot(svg, s.color));
    return {
      mark: (r) => {
        cross.attr('x1', x(r.date)).attr('x2', x(r.date)).style('display', null);
        dots.forEach((c, i) => c.attr('cx', x(r.date)).attr('cy', y(r[series[i].key])).style('display', null));
        return dots[0].node();
      },
      unmark: () => { cross.style('display', 'none'); dots.forEach((c) => c.style('display', 'none')); },
    };
  }

  // Makes `rect`, a transparent layer over a line chart's plot, the way to read its points: the pointer, a tap or the
  // arrow keys (Home and End too) pick the row nearest in time, and `tip` shows it. To assistive tech the layer is a
  // slider whose value names the point it is on. The rows are {date, ...}, oldest first, and `x` is the time scale.
  // opts.mark(r) moves the chart's markers to row r and returns the node a keyboard-opened tooltip sits on;
  // opts.unmark() hides them; opts.title(r) and opts.lines(r) fill the tooltip; opts.say(r) is the slider's value.
  function lineFocus(rect, rows, x, tip, opts) {
    const bis = d3.bisector((r) => r.date).center;
    let cur = rows.length - 1;
    // Moves to row i (kept within the rows): updates the slider's value, the markers and the tooltip, which follows the
    // pointer event `ev` or, without one, sits on the marked point.
    const pick = (i, ev) => {
      cur = Math.max(0, Math.min(rows.length - 1, i));
      const r = rows[cur];
      rect.attr('aria-valuenow', cur).attr('aria-valuetext', opts.say(r));
      const anchor = opts.mark(r);
      if (ev) tip.show(ev, opts.title(r), opts.lines(r)); else tip.showAt(anchor, opts.title(r), opts.lines(r));
    };
    // Hides the markers and the tooltip.
    const hide = () => { opts.unmark(); tip.hide(); };
    rect.attr('class', 'cdf-hit').attr('tabindex', 0)
      .attr('role', 'slider').attr('aria-valuemin', 0).attr('aria-valuemax', rows.length - 1)
      .attr('aria-valuenow', cur).attr('aria-valuetext', opts.say(rows[cur]))
      .on('pointermove pointerdown', (ev) => pick(bis(rows, x.invert(d3.pointer(ev)[0])), ev))
      .on('pointerleave', (ev) => { if (ev.pointerType !== 'touch') hide(); })
      .on('pointercancel', hide)
      .on('focus', () => pick(cur))
      .on('blur', hide)
      .on('keydown', (ev) => {
        if (ev.key === 'Escape') { hide(); return; }
        const to = { ArrowLeft: cur - 1, ArrowDown: cur - 1, ArrowRight: cur + 1, ArrowUp: cur + 1, Home: 0, End: rows.length - 1 }[ev.key];
        if (to === undefined) return;
        ev.preventDefault();
        pick(to);
      });
  }

  // Running totals of committed and paid CC, week by week, each line labelled with its latest value at its end.
  dash.draw('over-time', (box) => {
    const d = dash.data('weekly');
    if (!ready(box, d)) return;
    box.replaceChildren();
    const rows = d.data.map((r) => ({ date: parseDay(r.week), committed: Number(r.committed) || 0, paid: Number(r.paid) || 0 }));
    const W = Math.max(260, box.clientWidth);
    const H = 260;
    const base = H - 26; // the plot's bottom; the month labels go under it
    const svg = svgIn(box, H, 'Running totals of committed and paid CC by week');
    const series = [
      { key: 'committed', label: 'Committed', color: 'var(--c-committed)' },
      { key: 'paid', label: 'Paid', color: 'var(--c-paid)' },
    ];
    const last = rows[rows.length - 1];
    const labels = series.map((s) => s.label + ' ' + FMT.cc(last[s.key]));
    // The margins fit the widest end label on the right and the widest value tick on the left.
    const rightM = Math.max(...labels.map((t) => textWidth(svg, t, 'cdf-vl'))) + 10;
    const yMax = d3.max(rows, (r) => Math.max(r.committed, r.paid)) || 1;
    const y = d3.scaleLinear([0, yMax], [base, 10]).nice(5);
    const leftM = Math.max(...y.ticks(5).map((t) => textWidth(svg, fmtTick(t), 'cdf-tk'))) + 10;
    const x = d3.scaleUtc(d3.extent(rows, (r) => r.date), [leftM, W - rightM]);
    const innerW = W - rightM - leftM;
    // A label every month, or every second or third where they would crowd.
    lineAxes(svg, x, y, { leftM, innerW, base, ticks: 5, format: fmtTick, months: innerW < 260 ? 3 : innerW < 420 ? 2 : 1 });
    series.forEach((s) => drawLine(svg, rows, x, y, s.key, s.color));
    endLabels(svg, series, labels, last, x, y); // committed is never below paid
    const tip = makeTip(box);
    const markers = lineMarkers(svg, series, x, y, 10, base);
    const rect = svg.append('rect').attr('x', leftM).attr('y', 0).attr('width', innerW).attr('height', base).attr('fill', 'transparent')
      .attr('aria-label', 'Committed and paid CC, week by week');
    lineFocus(rect, rows, x, tip, {
      ...markers,
      title: (r) => 'As of ' + dayFmt(r.date),
      lines: (r) => ['Committed ' + FMT.full(r.committed) + ' CC', 'Paid ' + FMT.full(r.paid) + ' CC'],
      say: (r) => 'As of ' + dayFmt(r.date) + ': committed ' + FMT.full(r.committed) + ' CC, paid ' + FMT.full(r.paid) + ' CC',
    });
  });

  // How many teams had an approved grant at each month end, and on the latest day of data: all of them, and those with
  // two or more grants. Data from before the second count existed draws the first line only.
  dash.draw('teams-growth', (box) => {
    const d = dash.data('teams_over_time');
    if (!ready(box, d)) return;
    box.replaceChildren();
    const rows = d.data.map((r) => ({ date: parseDay(r.month_end), teams: Number(r.teams) || 0, repeat: Number(r.teams_2plus) || 0 }));
    const series = [
      { key: 'teams', color: 'var(--c-committed)', end: (n) => n + ' teams', tip: (n) => n + ' teams funded' },
      { key: 'repeat', color: 'var(--c-repeat)', end: (n) => n + ' with 2+ grants', tip: (n) => n + ' with 2+ grants' },
    ].filter((s) => s.key !== 'repeat' || d.data.every((r) => r.teams_2plus != null));
    const W = Math.max(240, box.clientWidth);
    const H = 240;
    const base = H - 26; // the plot's bottom; the month labels go under it
    const svg = svgIn(box, H, 'Number of teams with an approved grant, and with two or more, at each month end');
    const y = d3.scaleLinear([0, d3.max(rows, (r) => r.teams) || 1], [base, 12]).nice(4);
    const leftM = Math.max(...y.ticks(4).map((t) => textWidth(svg, String(t), 'cdf-tk'))) + 10;
    const last = rows[rows.length - 1];
    const labels = series.map((s) => s.end(last[s.key]));
    const rightM = Math.max(...labels.map((t) => textWidth(svg, t, 'cdf-vl'))) + 10;
    const x = d3.scaleUtc(d3.extent(rows, (r) => r.date), [leftM, W - rightM]);
    const innerW = W - leftM - rightM;
    lineAxes(svg, x, y, { leftM, innerW, base, ticks: 4, months: innerW < 300 ? 3 : 2 });
    series.forEach((s) => drawLine(svg, rows, x, y, s.key, s.color));
    endLabels(svg, series, labels, last, x, y); // all teams are never fewer than those with 2+ grants
    const tip = makeTip(box);
    const markers = lineMarkers(svg, series, x, y, 12, base);
    const rect = svg.append('rect').attr('x', leftM).attr('width', innerW).attr('height', base).attr('fill', 'transparent')
      .attr('aria-label', 'Teams funded, month by month');
    // Month ends are named by month; the last point is the latest day of data.
    const title = (r) => (isMonthEnd(r.date) ? monthYearFmt(r.date) : 'As of ' + dayFmt(r.date));
    lineFocus(rect, rows, x, tip, {
      ...markers,
      title,
      lines: (r) => series.map((s) => s.tip(r[s.key])),
      say: (r) => title(r) + ': ' + series.map((s) => s.tip(r[s.key])).join(', '),
    });
  });

  // ---------- Column charts ----------

  // Columns with their value on top and their label under them; hovering or focusing a column opens its tooltip.
  // rows: [{key, label, value}], in order. opts: gradId, top and bottom (the columns' gradient: its id and colours),
  // height (240 by default), valueCls (the value labels' class), aria (the chart's label), valueLabel(r),
  // tipTitle(r) and tipRows(r).
  function columns(box, rows, opts) {
    box.replaceChildren();
    const W = Math.max(220, box.clientWidth);
    const H = opts.height || 240;
    const base = H - 24; // the columns' baseline; their labels go under it
    const svg = svgIn(box, H, opts.aria);
    const grad = svg.append('defs').append('linearGradient').attr('id', opts.gradId).attr('x1', 0).attr('y1', 0).attr('x2', 0).attr('y2', 1);
    grad.append('stop').attr('offset', 0).style('stop-color', opts.top);
    grad.append('stop').attr('offset', 1).style('stop-color', opts.bottom);
    const x = d3.scaleBand(rows.map((r) => r.key), [0, W]).paddingInner(0.22).paddingOuter(0.08);
    const y = d3.scaleLinear([0, d3.max(rows, (r) => r.value) || 1], [base, 22]); // 22px above for the tallest value
    const bw = Math.min(70, x.bandwidth()); // columns are at most 70px wide
    // Where the labels would touch, every second (or third) one is shown, counting back from the latest.
    const every = Math.max(1, Math.ceil((d3.max(rows, (r) => textWidth(svg, r.label, 'cdf-tk')) + 10) / x.step()));
    const tip = makeTip(box);
    svg.append('line').attr('x1', 0).attr('x2', W).attr('y1', base).attr('y2', base).style('stroke', 'var(--axis)');
    const g = svg.append('g').selectAll('g').data(rows).join('g');
    // A column is at least 4px tall, so a month with little paid still shows one.
    g.append('path').attr('fill', `url(#${opts.gradId})`)
      .attr('d', (r) => vbarPath(x(r.key) + (x.bandwidth() - bw) / 2, y(r.value), bw, Math.max(4, base - y(r.value)), 8));
    g.append('text').attr('class', opts.valueCls).attr('text-anchor', 'middle')
      .attr('x', (r) => x(r.key) + x.bandwidth() / 2).attr('y', (r) => y(r.value) - 7).text((r) => opts.valueLabel(r));
    g.append('text').attr('class', 'cdf-tk').attr('text-anchor', 'middle')
      .attr('x', (r) => x(r.key) + x.bandwidth() / 2).attr('y', H - 6)
      .text((r, i) => ((rows.length - 1 - i) % every ? '' : r.label));
    // Each column's whole band, top to baseline, opens its tooltip.
    const hit = g.append('rect').attr('x', (r) => x(r.key)).attr('width', x.bandwidth()).attr('y', 0).attr('height', base).attr('fill', 'transparent');
    tipTarget(hit, tip, opts.tipTitle, opts.tipRows);
  }

  // CC paid out in each calendar month, with the number of payments in the tooltip.
  dash.draw('monthly', (box) => {
    const d = dash.data('monthly_paid');
    if (!ready(box, d)) return;
    const rows = d.data.map((r) => {
      const date = parseDay(r.month + '-01');
      return { key: r.month, date, label: String(r.month), value: Number(r.paid) || 0, n: Number(r.payments) || 0 };
    });
    columns(box, rows, {
      gradId: 'cdf-grad-paid', top: 'var(--c-paid)', bottom: 'var(--c-paid)', valueCls: 'cdf-vl cdf-vl-g',
      aria: 'CC paid out in each calendar month',
      valueLabel: (r) => FMT.cc(r.value),
      tipTitle: (r) => monthYearFmt(r.date),
      tipRows: (r) => [FMT.full(r.value) + ' CC paid', plural(r.n, 'payment')],
    });
  });

  // Median days from submission to approval, by the quarter a grant was approved.
  dash.draw('speed', (box) => {
    const d = dash.data('approval_speed');
    if (!ready(box, d)) return;
    const rows = d.data.map((r) => ({ key: r.quarter, label: r.quarter, value: Number(r.median_days) || 0, n: Number(r.approved) || 0 }));
    columns(box, rows, {
      gradId: 'cdf-grad-days', top: 'var(--c-committed-2)', bottom: 'var(--c-committed)', valueCls: 'cdf-vl cdf-vl-p', height: 190,
      aria: 'Median days from submission to approval, by the quarter a grant was approved',
      valueLabel: (r) => r.value + ' days',
      tipTitle: (r) => r.label,
      tipRows: (r) => ['Median ' + r.value + ' days to approval', r.n + ' grants approved'],
    });
  });

  // ---------- Horizontal bars ----------

  // One bar per row, its label on the left (shortened with "…" to fit) and its value label just past its end.
  // rows: [{label, value, valueLabel, color, tipTitle, tipRows}], plus inner and innerColor for a thinner bar drawn
  // over it (paid within committed). opts: aria (the chart's label) and, to make each bar a button, onClick(row)
  // with clickHint (how its label says what a click does).
  function hbars(box, rows, opts) {
    box.replaceChildren();
    const rowH = 30; // px per bar, with the space around it
    const barH = 14;
    const W = Math.max(240, box.clientWidth);
    const H = rows.length * rowH + 4;
    const svg = svgIn(box, H, opts.aria);
    // The labels take what they need, up to 42% of the width, and keep 12px from their bars.
    const leftM = Math.min(W * 0.42, Math.max(...rows.map((r) => textWidth(svg, r.label, 'cdf-lb'))) + 14);
    const rightM = Math.max(...rows.map((r) => textWidth(svg, r.valueLabel, 'cdf-vl'))) + 10;
    const x = d3.scaleLinear([0, d3.max(rows, (r) => Math.max(r.value, r.inner || 0)) || 1], [0, W - leftM - rightM]);
    const tip = makeTip(box);
    const g = svg.append('g').selectAll('g').data(rows).join('g')
      .attr('transform', (r, i) => `translate(0,${i * rowH})`)
      .attr('class', opts.onClick ? 'cdf-click' : null);
    g.append('text').attr('class', 'cdf-lb').attr('x', leftM - 12).attr('y', rowH / 2).attr('dy', '0.32em')
      .attr('text-anchor', 'end').text((r) => r.label)
      .each(function () {
        const t = d3.select(this);
        let s = t.text();
        while (this.getComputedTextLength() > leftM - 12.5 && s.length > 4) { s = s.slice(0, -2); t.text(s + '…'); }
      });
    g.append('path').style('fill', (r) => r.color).attr('d', (r) => hbarPath(leftM, (rowH - barH) / 2, x(r.value), barH));
    // The inner bar is 6px tall, centred on its bar and outlined in the panel's colour so it stands apart.
    g.filter((r) => r.inner > 0).append('path').style('fill', (r) => r.innerColor)
      .style('stroke', 'var(--panel)').attr('stroke-width', 2).attr('paint-order', 'stroke')
      .attr('d', (r) => hbarPath(leftM, rowH / 2 - 3, x(r.inner), 6, 3));
    g.append('text').attr('class', 'cdf-vl').attr('x', (r) => leftM + x(Math.max(r.value, r.inner || 0)) + 6)
      .attr('y', rowH / 2).attr('dy', '0.32em').text((r) => r.valueLabel);
    // The whole row, label included, opens the tooltip.
    const hit = g.append('rect').attr('width', W).attr('height', rowH).attr('fill', 'transparent');
    tipTarget(hit, tip, (r) => r.tipTitle, (r) => r.tipRows, opts.onClick ? { fn: opts.onClick, hint: opts.clickHint } : null);
  }

  // How many milestones are in each status (statuses with none are left out).
  dash.draw('ms-status', (box) => {
    const d = dash.data('ms_status');
    if (!ready(box, d)) return;
    const rows = d.data.filter((r) => Number(r.milestones) > 0).map((r) => {
      const m = MS[r.status] || MS.open;
      const n = Number(r.milestones) || 0;
      return {
        label: m.icon + '  ' + r.label, value: n, valueLabel: FMT.num(n), color: m.mark,
        tipTitle: r.label, tipRows: [FMT.num(n) + ' milestones', FMT.full(Number(r.amount) || 0) + ' CC where an amount is given'],
      };
    });
    if (!rows.length) { nothingYet(box); return; }
    hbars(box, rows, { aria: 'Number of milestones in each status' });
  });

  // How many teams the team chart shows (the panel's note says the same).
  const TOP_TEAMS = 10;
  // The ledger's search box: a click on a team bar writes the team into it.
  const ledgerSearch = document.getElementById('ledger-search');

  // Committed and paid CC of the teams with the most committed. A click on a team lists its grants in the ledger.
  dash.draw('teams', (box) => {
    const d = dash.data('teams');
    if (!ready(box, d)) return;
    const rows = d.data.slice(0, TOP_TEAMS).map((r) => {
      const c = Number(r.committed) || 0;
      const p = Number(r.paid) || 0;
      const paidPct = FMT.pct(c ? p / c : 0);
      return {
        team: r.team, label: r.team, value: c, inner: p, valueLabel: FMT.cc(c) + ' · ' + paidPct + ' paid',
        color: 'var(--c-committed)', innerColor: 'var(--c-paid)',
        tipTitle: r.team,
        tipRows: ['Committed ' + FMT.full(c) + ' CC', 'Paid ' + FMT.full(p) + ' CC (' + paidPct + ')',
          plural(r.grants, 'grant') + (r.joint ? ', ' + r.joint + ' shared with another team' : '')],
      };
    });
    hbars(box, rows, {
      aria: 'Committed and paid CC for the ' + TOP_TEAMS + ' teams with the most committed',
      clickHint: 'Shows its grants in the ledger',
      onClick: (r) => {
        // The ledger lists the grants that pay this team, joint ones included: the same grants the bar adds up.
        state.q = r.team;
        state.team = r.team;
        if (ledgerSearch) ledgerSearch.value = r.team;
        // Keyboard focus goes with the page: the ledger drawing focuses this team's first grant.
        const gd = dash.data('grants');
        const first = gd.status === 'ok' ? filteredGrants(gd.data)[0] : null;
        if (first) state.refocus = String(first.pr);
        redrawLedger();
        const target = document.getElementById('ledger');
        if (target) target.scrollIntoView({ behavior: scrollMode(), block: 'start' });
      },
    });
  });

  // ---------- Tables ----------

  // Like ready() for a table body: true when its rows can be drawn. Otherwise it empties the body and, once the data
  // has failed or is missing, says so in a row across all `ncols` columns.
  function tableReady(tbody, d, ncols) {
    if (d.status === 'ok' && Array.isArray(d.data)) return true;
    tbody.replaceChildren();
    if (d.status !== 'loading') emptyRow(tbody, ncols, d.status === 'error' ? 'This table didn’t load.' : '—');
    return false;
  }

  // Adds a row across all `ncols` columns that says why the table has nothing to list.
  function emptyRow(tbody, ncols, text) {
    const tr = el('tr');
    const td = el('td', 'cdf-notx', text);
    td.colSpan = ncols;
    tr.append(td);
    tbody.append(tr);
  }

  // A table row carrying its record's key (data-key), so the host can put keyboard focus back in the same row when
  // the table is drawn again.
  function tableRow(key, cls) {
    const tr = el('tr', cls);
    tr.dataset.key = encodeURIComponent(String(key));
    return tr;
  }

  // A grant's name over its team, as the waiting and payments tables show them. A payment of a joint grant names the
  // team it went to.
  const grantNames = (r) => [el('div', 'cdf-org', String(r.grant || '')), el('div', 'cdf-nm', String(r.to || r.team || ''))];

  // A thin bar filled `width` percent (0 to 100) from the left.
  function miniBar(width) {
    const bar = el('div', 'cdf-minibar');
    const fill = el('span');
    fill.style.width = width + '%';
    bar.append(fill);
    return bar;
  }

  // ---------- Tables on phones and touch screens ----------

  // Where a table would not fit its card, the styles show each row as a card of its own (see dashboard.css). On a phone
  // or a touch screen no table scrolls inside the page, where a swipe down the page would catch on it: each lists its
  // first FOLD rows, with a button under it for the rest.
  const FOLD = 5;

  // Gives each cell of a table's rows its column heading as data-label; on a card the styles show it above the values
  // that would not say what they are on their own (the amounts). A row of another shape (a detail row, or the row
  // that says the table is loading or empty) is left as it is.
  function labelCells(tbody) {
    const table = tbody.closest('table');
    const heads = table ? [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim()) : [];
    [...tbody.rows].forEach((tr) => {
      if (tr.cells.length !== heads.length) return;
      [...tr.cells].forEach((td, i) => { if (heads[i]) td.dataset.label = heads[i]; });
    });
  }

  // The button under the table drawn as `name` (its data-fold), which says how many rows are folded away.
  const foldButton = (name) => document.querySelector('.cdf-fold[data-fold="' + name + '"]');

  // Marks a table's rows past the first FOLD with cdf-past (an expanded row's detail row goes with it), and notes on
  // its button how many rows that is. The styles hide those rows only on a phone or a touch screen, and only while
  // the table's wrapper is cdf-folded (see showFold).
  function foldRows(tbody, name) {
    let n = 0;
    [...tbody.rows].forEach((tr) => {
      if (!tr.classList.contains('cdf-detailrow')) n++;
      tr.classList.toggle('cdf-past', n > FOLD);
    });
    const btn = foldButton(name);
    if (btn) btn.dataset.more = String(Math.max(0, n - FOLD));
    showFold(name);
  }

  // Folds or unfolds the table drawn as `name`, as state.unfolded says, and words its button: "Show 23 more RFPs",
  // then "Show fewer". The button is hidden while the table has no more than FOLD rows.
  function showFold(name) {
    const btn = foldButton(name);
    const tbody = document.querySelector('tbody[data-draw="' + name + '"]');
    const wrap = tbody && tbody.closest('.cdf-table-wrap');
    const more = btn ? Number(btn.dataset.more) || 0 : 0;
    const open = state.unfolded.has(name);
    if (wrap) wrap.classList.toggle('cdf-folded', more > 0 && !open);
    if (!btn) return;
    btn.hidden = more === 0;
    btn.textContent = open ? 'Show fewer' : 'Show ' + plural(more, 'more ' + btn.dataset.noun);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // A table's drawing for dash.draw: `fn` draws its rows; then, if `label` is set, its cells get their column
  // headings (labelCells), and its rows are marked for folding (foldRows).
  const tableDraw = (name, label, fn) => (tbody) => {
    fn(tbody);
    if (label) labelCells(tbody);
    foldRows(tbody, name);
  };

  // "Show N more" and "Show fewer". After "Show fewer" the rows above the button are gone, so if the table's panel now
  // starts above the window, the page scrolls back to its top.
  document.querySelectorAll('.cdf-fold').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.fold;
      if (state.unfolded.has(name)) state.unfolded.delete(name); else state.unfolded.add(name);
      showFold(name);
      const panel = btn.closest('.cdf-panel');
      if (!state.unfolded.has(name) && panel && panel.getBoundingClientRect().top < 0) {
        panel.scrollIntoView({ behavior: scrollMode(), block: 'start' });
      }
    });
  });

  // Milestones approved but unpaid, then those in a vote; the largest amount first in each.
  dash.draw('waiting-table', tableDraw('waiting-table', true, (tbody) => {
    const d = dash.data('milestones');
    if (!tableReady(tbody, d, 4)) return;
    const order = { accepted: 0, voting: 1 };
    const rows = d.data.filter((m) => m.status === 'accepted' || m.status === 'voting')
      .sort((a, b) => order[a.status] - order[b.status] || (Number(b.amount) || 0) - (Number(a.amount) || 0));
    tbody.replaceChildren(...rows.map((m) => {
      const tr = tableRow(m.id);
      const grant = el('td');
      grant.append(...grantNames(m));
      const ms = el('td');
      ms.append(link(String(m.milestone || ''), m.url));
      const st = el('td');
      st.append(pill(MS[m.status]));
      const amt = el('td', 'cdf-num c', m.amount == null ? 'not given' : FMT.full(Number(m.amount)));
      tr.append(grant, ms, st, amt);
      return tr;
    }));
    if (!rows.length) emptyRow(tbody, 4, 'Nothing is waiting.');
  }));

  // How many payments the payments table lists until "Show all payments" is pressed (its other button says 12 too).
  const LATEST_PAYMENTS = 12;
  // The payments table's buttons, "Show all payments" and "Show the latest 12".
  const payMore = document.getElementById('pay-more');
  const payLess = document.getElementById('pay-less');
  // Shows the one button that changes what the payments table lists, if it has more payments than it lists at first.
  function showPayButtons(many) {
    if (payMore) payMore.hidden = !many || state.allPay;
    if (payLess) payLess.hidden = !many || !state.allPay;
  }
  // A payment's mint time where the row has it, else its day: a test transfer
  // sorts before the payment it checks the wallet for.
  const payAt = (p) => String(p.at || p.date || '');
  // Orders payments oldest first.
  const byPayAt = (a, b) => (payAt(a) < payAt(b) ? -1 : payAt(a) > payAt(b) ? 1 : 0);
  // What a payment was for, as the text of a link to its issue: "M2 · #123 ↗", "Issue #123 ↗", or '' when unknown.
  const paymentRef = (p) => (p.milestone != null && p.milestone !== '' ? 'M' + p.milestone + ' · #' + p.issue + ' ↗'
    : p.issue ? 'Issue #' + p.issue + ' ↗' : '');

  // Adds a link to the payment's coupon on Lighthouse at the end of `node`, when the payment has one.
  function addProof(node, p) {
    if (!safeUrl(p.lighthouse_url)) return;
    const proof = link('On-chain ↗', p.lighthouse_url, 'cdf-txsrc');
    proof.title = 'This payment’s coupon on Lighthouse, the on-chain record';
    node.append(document.createTextNode(' '), proof);
  }

  // The latest payments, newest first, or all of them after "Show all payments".
  dash.draw('payments-table', tableDraw('payments-table', true, (tbody) => {
    const d = dash.data('payments');
    if (!tableReady(tbody, d, 4)) return;
    const all = d.data.slice().sort((a, b) => byPayAt(b, a));
    const rows = state.allPay ? all : all.slice(0, LATEST_PAYMENTS);
    tbody.replaceChildren(...rows.map((p) => {
      const tr = tableRow(p.id);
      const grant = el('td');
      if (p.grant_pr == null) grant.append(el('div', 'cdf-nm', 'Not tied to a grant yet'));
      else grant.append(...grantNames(p));
      const ms = el('td');
      const a = link(paymentRef(p) || '—', p.issue_url, 'cdf-txsrc');
      if (p.label) a.title = String(p.label);
      ms.append(a);
      addProof(ms, p);
      // The small transfer sent first to check the grantee's wallet; it counts toward the milestone.
      if (p.test === true) ms.append(el('div', 'cdf-nm', 'Test transfer'));
      tr.append(el('td', 'cdf-date', isoDay(p.date)), grant, ms, el('td', 'cdf-num d', FMT.full(Number(p.amount))));
      return tr;
    }));
    if (!rows.length) emptyRow(tbody, 4, 'No payments yet.');
    showPayButtons(all.length > LATEST_PAYMENTS);
  }));

  // "Show all payments" and "Show the latest 12": only one of the two shows at a time.
  [payMore, payLess].filter(Boolean).forEach((b) => {
    // Focus moves to the partner button after a press, so a held key must not press that one too.
    b.addEventListener('keydown', (ev) => { if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) ev.preventDefault(); });
    b.addEventListener('click', () => {
      state.allPay = b === payMore;
      showPayButtons(true);
      dash.draw('payments-table');
      // The pressed button is now hidden, so keyboard focus moves to its partner.
      const next = state.allPay ? payLess : payMore;
      if (next && !next.hidden) next.focus();
    });
  });

  // A proposal's title without the "Proposal:" its author put in front ("Proposal: X", "docs: Proposal - X", ...).
  const bareTitle = (t) => String(t || '').replace(/^\s*(docs:\s*)?(add\s+)?prop[a-z]*sal\s*[:\-–—]\s*/i, '') || String(t || '');

  // The row under an expanded RFP: its open proposals, each with its author, when it was opened, any other RFPs it
  // is labelled with and whether it is being voted on; then its grants, each with its team and what it committed.
  // `others` maps a PR number to the RFPs that list it; `grantBy` and `voteBy` map a PR number to its grant row and
  // to its proposal vote in progress.
  function rfpDetailRow(r, others, grantBy, voteBy) {
    const tr = el('tr', 'cdf-detailrow');
    const td = el('td');
    td.colSpan = 6;
    const wrap = el('div', 'cdf-detailwrap');
    const props = r.proposals || [];
    const gprs = r.grant_prs || [];
    // One line: the PR link, a title over a smaller line, and what sits at the right.
    const line = (pr, url, title, sub, end) => {
      const row = el('div', 'cdf-rprow');
      const t = el('div');
      t.append(el('div', 'cdf-org', title), el('div', 'cdf-nm', sub));
      row.append(link('#' + pr + ' ↗', url, 'cdf-pr'), t, end);
      return row;
    };
    if (props.length) {
      wrap.append(el('div', 'cdf-dtitle', 'Open proposals · ' + props.length));
      props.forEach((p) => {
        const also = (others.get(String(p.pr)) || []).filter((n) => n !== Number(r.n));
        const sub = [p.author, 'opened ' + isoDay(p.opened), also.length ? 'also RFP ' + also.join(', ') : ''].filter(Boolean).join(' · ');
        const end = el('div', 'cdf-rpend');
        const v = voteBy.get(String(p.pr));
        if (v) {
          end.append(pill({ cls: 'vote', icon: '⚖' }, 'In vote')); // as the votes table marks a vote in progress
          if (v.closes_by) end.append(el('div', 'cdf-nm', 'closes by ' + isoDay(v.closes_by)));
        } else {
          end.append(pill({ cls: 'approved', icon: '◷' }, 'In review'));
        }
        wrap.append(line(p.pr, p.url, bareTitle(p.title), sub, end));
      });
    }
    if (gprs.length) {
      wrap.append(el('div', 'cdf-dtitle', 'Grants · ' + gprs.length));
      gprs.forEach((n) => {
        const g = grantBy.get(String(n));
        const end = el('div', 'cdf-rpend');
        if (g) {
          end.append(el('div', 'cdf-num', FMT.full(Number(g.committed)) + ' CC'),
            el('div', 'cdf-nm', FMT.pct(Number(g.paid_share) || 0) + ' paid'));
        }
        wrap.append(line(n, g ? g.url : 'https://github.com/canton-foundation/canton-dev-fund/pull/' + n,
          g ? String(g.name || '') : 'Grant #' + n, g ? String(g.team || '') + ' · approved ' + isoDay(g.approved) : '', end));
      });
    }
    td.append(wrap);
    tr.append(td);
    return tr;
  }

  // Every RFP in number order, with the proposals open against it and the grants it has produced. A row with any
  // opens onto its detail row by click, Enter or Space; data from before the lists were added draws plain rows.
  dash.draw('rfp-table', tableDraw('rfp-table', true, (tbody) => {
    const d = dash.data('rfps');
    if (!tableReady(tbody, d, 6)) return;
    const gd = dash.data('grants');
    const vd = dash.data('votes');
    const grantBy = new Map((gd.status === 'ok' ? gd.data : []).map((g) => [String(g.pr), g]));
    const voteBy = new Map((vd.status === 'ok' ? vd.data : [])
      .filter((v) => v.kind === 'proposal' && v.status === 'in_progress').map((v) => [String(v.pr), v]));
    const rows = d.data.slice().sort((a, b) => Number(a.n) - Number(b.n));
    // The RFPs each open proposal is listed under.
    const others = new Map();
    rows.forEach((r) => (r.proposals || []).forEach((p) => {
      const k = String(p.pr);
      others.set(k, (others.get(k) || []).concat(Number(r.n)));
    }));
    const out = [];
    rows.forEach((r) => {
      const key = String(r.n);
      const open = Number(r.open_proposals) || 0;
      const got = Number(r.approved_grants) || 0;
      const lists = Array.isArray(r.proposals) && Array.isArray(r.grant_prs) && (r.proposals.length + r.grant_prs.length) > 0;
      const isOpen = lists && state.rfpOpen.has(key);
      const tr = tableRow(key, lists ? 'cdf-grow' : null);
      if (lists) {
        tr.tabIndex = 0;
        tr.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        // Opens or closes this row's detail row, keeping keyboard focus on the row.
        const toggle = () => {
          if (state.rfpOpen.has(key)) state.rfpOpen.delete(key); else state.rfpOpen.add(key);
          state.rfpRefocus = key;
          dash.draw('rfp-table');
        };
        tr.addEventListener('click', toggle);
        // Only keys pressed on the row itself: Enter on the RFP's link opens the board.
        tr.addEventListener('keydown', (ev) => {
          if (ev.target !== tr) return;
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); if (!ev.repeat) toggle(); }
        });
      }
      const st = el('td');
      if (got > 0) st.append(pill({ cls: 'paid', icon: '✓' }, 'Funded'));
      else if (open > 0) st.append(pill({ cls: 'approved', icon: '◷' }, 'In review'));
      else st.append(pill({ cls: 'vote', icon: '!' }, 'None open or funded'));
      // The name opens the Foundation's Proposal Lifecycle Board, filtered to this RFP's label.
      const nm = el('td', 'cdf-org');
      const go = link(String(r.name || '') + (safeUrl(r.board_url) ? ' ↗' : ''), r.board_url);
      if (r.label && safeUrl(r.board_url)) go.title = 'Proposals labelled ' + r.label + ' on the Foundation’s Proposal Lifecycle Board';
      go.addEventListener('click', (ev) => ev.stopPropagation()); // the link opens the board without expanding the row
      if (lists) nm.append(el('span', 'cdf-caret', isOpen ? '▾' : '▸'));
      nm.append(go);
      tr.append(el('td', 'cdf-num z', String(r.n)), nm, el('td', 'cdf-nm', String(r.area || '')),
        el('td', 'cdf-num', FMT.num(open)), el('td', 'cdf-num', FMT.num(got)), st);
      out.push(tr);
      if (isOpen) out.push(rfpDetailRow(r, others, grantBy, voteBy));
    });
    tbody.replaceChildren(...out);
    if (!rows.length) emptyRow(tbody, 6, 'No RFPs yet.');
    // A row that was just opened or closed keeps keyboard focus through the redraw.
    if (state.rfpRefocus != null) {
      const k = encodeURIComponent(state.rfpRefocus);
      state.rfpRefocus = null;
      const back = [...tbody.querySelectorAll('tr.cdf-grow')].find((x) => x.dataset.key === k);
      if (back) back.focus({ preventScroll: true });
    }
  }));

  // ---------- Per-grant ledger (rows expand) ----------

  // The grants the ledger lists, in its sort order (state.sort): by approval, the newest first; by organization, A to Z;
  // by any other field, the largest first.
  function filteredGrants(rows) {
    const q = (state.q || '').trim().toLowerCase();
    // After a team bar click: exactly the grants that pay that team, joint ones included. Otherwise a text search over
    // organization and proposal.
    const byTeam = state.team && q === String(state.team).toLowerCase();
    const out = byTeam ? rows.filter((g) => sharesOf(g).some((s) => s.team === state.team))
      : q ? rows.filter((g) => (String(g.team) + ' ' + String(g.name)).toLowerCase().includes(q)) : rows.slice();
    const key = state.sort;
    out.sort((a, b) => {
      if (key === 'approved') return String(b.approved || '').localeCompare(String(a.approved || ''));
      if (key === 'team') return String(a.team || '').localeCompare(String(b.team || ''));
      return (Number(b[key]) || 0) - (Number(a[key]) || 0);
    });
    return out;
  }

  // Draws the ledger and its count again, after its search or team changes.
  function redrawLedger() {
    dash.draw('ledger');
    dash.draw('grants-count');
  }

  // A joint grant's split: each team's committed CC and what it has been paid, then where the split comes from when
  // the proposal gives no amount per team (split 'paid': what each team has been paid, evenly before the first
  // payment), and why recipients the proposal doesn't name aren't counted as teams. Nothing for a grant that pays one
  // team.
  function splitPart(g) {
    const shares = sharesOf(g);
    if (shares.length < 2) return [];
    const unnamed = shares.filter((s) => s.unnamed).map((s) => String(s.team));
    const list = el('div', 'cdf-split');
    shares.forEach((s) => {
      const paid = Number(s.paid) || 0;
      const row = el('div', 'cdf-splitrow');
      const amt = el('span', paid ? 'cdf-amt' : 'cdf-nm');
      amt.append(el('span', null, FMT.full(paid)), document.createTextNode(' CC paid'));
      row.append(el('span', 'cdf-org', String(s.team)), el('span', 'cdf-nm', FMT.full(Number(s.committed) || 0) + ' CC committed'), amt);
      list.append(row);
    });
    const out = [el('div', 'cdf-dtitle', 'Split between ' + shares.length + (unnamed.length ? ' recipients' : ' teams')), list];
    // The names are plural ("Third-party auditors"), so one wording fits all of them.
    if (unnamed.length) {
      out.push(el('div', 'cdf-notx cdf-splitnote',
        unnamed.join(' and ') + ' aren’t named in the proposal, so they aren’t counted as a team.'));
    }
    if (g.split === 'paid') {
      out.push(el('div', 'cdf-notx cdf-splitnote', Number(g.paid) > 0
        ? 'The proposal gives no amount for each team, so the split follows what each team has been paid.'
        : 'The proposal gives no amount for each team, so the grant is shown split evenly until its first payment.'));
    }
    if (g.split === 'even_unchecked') out.push(el('div', 'cdf-notx cdf-splitnote', 'Each team’s amount isn’t recorded here yet, so the grant is shown split evenly.'));
    return out;
  }

  // The row under an expanded grant: its approval date, term, team and proposal link, a joint grant's split, its
  // milestone issues with their statuses, and its payment history. msStatus and payStatus are the status of the
  // milestones and payments data, so that data that didn't load says so rather than looking like none.
  function detailRow(g, milestones, payments, msStatus, payStatus) {
    const tr = el('tr', 'cdf-detailrow');
    const td = el('td');
    td.colSpan = 8;
    const wrap = el('div', 'cdf-detailwrap');
    const meta = el('div', 'cdf-dmeta');
    // A "label value" pair, the value in bold.
    const item = (label, value) => { const s = el('span', null, label + ' '); s.append(el('b', null, value)); return s; };
    meta.append(item('Approved', isoDay(g.approved)));
    if (g.term) meta.append(item('Term', String(g.term)));
    meta.append(item('Team', String(g.team || '')));
    if (g.recurring) meta.append(item('Funding', 'monthly'));
    const links = el('div', 'cdf-links');
    links.append(link('Proposal PR #' + g.pr + ' ↗', g.url, 'cdf-linkbtn cdf-primary'));
    wrap.append(meta, links, ...splitPart(g));

    if (msStatus === 'error') wrap.append(el('div', 'cdf-notx', 'Milestones didn’t load.'));
    else if (milestones.length) {
      wrap.append(el('div', 'cdf-dtitle', 'Milestone issues · ' + milestones.length));
      const chips = el('div', 'cdf-mslinks');
      // In milestone order; monthly milestones that share a number follow their issue order, which is the order of the months.
      milestones.slice().sort((a, b) => (Number(a.n) || 0) - (Number(b.n) || 0) || (Number(a.issue) || 0) - (Number(b.issue) || 0)).forEach((m) => {
        const text = (m.n != null ? 'Milestone ' + m.n : 'Monthly milestone') + (m.month ? ' · ' + m.month : '') + (m.issue ? ' · #' + m.issue : '');
        const chip = link(text, m.url, 'cdf-mslink');
        if (m.milestone) chip.title = String(m.milestone);
        chip.append(pill(MS[m.status] || MS.open));
        chips.append(chip);
      });
      wrap.append(chips);
    }

    if (payStatus !== 'ok') {
      if (payStatus === 'error') wrap.append(el('div', 'cdf-notx', 'Payment history didn’t load.'));
    } else if (payments.length) {
      const head = el('div', 'cdf-dtitle', 'Payment history · ' + plural(payments.length, 'payment') + ' · ');
      head.append(el('span', 'cdf-lh', '✦ ' + payments.length + ' Lighthouse-verified on-chain'));
      wrap.append(head);
      payments.slice().sort(byPayAt).forEach((p) => {
        const row = el('div', 'cdf-txrow');
        const amt = el('span', 'cdf-amt');
        amt.append(el('span', null, FMT.full(Number(p.amount))), document.createTextNode(' CC'));
        const ref = paymentRef(p);
        const right = el('span');
        if (ref) right.append(link(ref, p.issue_url, 'cdf-txsrc'));
        addProof(right, p);
        // A joint grant's payment names the team it went to first.
        const text = [p.to, p.label].filter(Boolean).map(String).join(' · ');
        const lab = el('span', 'cdf-txlabel', text);
        if (text) lab.title = text;
        row.append(el('span', 'cdf-date', isoDay(p.date)), lab, amt, right);
        wrap.append(row);
      });
    } else {
      wrap.append(el('div', 'cdf-notx', 'No payments recorded yet.'));
    }
    td.append(wrap);
    tr.append(td);
    return tr;
  }

  // Every grant (or those the search or a team bar picked), each row opening onto its detail row by click, Enter or Space.
  dash.draw('ledger', tableDraw('ledger', true, (tbody) => {
    const d = dash.data('grants');
    if (!tableReady(tbody, d, 8)) return;
    const md = dash.data('milestones');
    const pd = dash.data('payments');
    const msBy = d3.group(md.status === 'ok' ? md.data : [], (m) => String(m.grant_pr));
    const payBy = d3.group(pd.status === 'ok' ? pd.data : [], (p) => String(p.grant_pr));
    const rows = filteredGrants(d.data);
    const out = [];
    rows.forEach((g) => {
      const key = String(g.pr);
      const isOpen = state.open.has(key);
      const tr = tableRow(key, 'cdf-grow');
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      // Opens or closes this row's detail row, keeping keyboard focus on the row.
      const toggle = () => {
        if (state.open.has(key)) state.open.delete(key); else state.open.add(key);
        state.refocus = key;
        dash.draw('ledger');
      };
      tr.addEventListener('click', toggle);
      // Only keys pressed on the row itself: Enter on the row's PR link opens the PR.
      // A held key repeats: only its first press toggles, and the repeats are still cancelled so Space doesn't scroll.
      tr.addEventListener('keydown', (ev) => {
        if (ev.target !== tr) return;
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); if (!ev.repeat) toggle(); }
      });

      const first = el('td');
      first.append(el('span', 'cdf-caret', isOpen ? '▾' : '▸'), el('span', 'cdf-org', String(g.team || '')), el('div', 'cdf-nm', String(g.name || '')));
      const prCell = el('td');
      const pr = link('#' + g.pr + ' ↗', g.url, 'cdf-pr');
      pr.addEventListener('click', (ev) => ev.stopPropagation()); // the link opens the PR without expanding the row
      prCell.append(pr);
      const paid = Number(g.paid) || 0;
      const share = Number(g.paid_share) || 0;
      const pct = el('td', 'cdf-pctcell');
      pct.append(el('span', 'cdf-lbl', FMT.pct(share) + ' paid'), miniBar(Math.min(100, share * 100)));
      const waiting = Number(g.milestones_waiting) || 0;
      tr.append(
        first,
        prCell,
        el('td', 'cdf-nm cdf-date', isoDay(g.approved)),
        el('td', 'cdf-num c', FMT.full(Number(g.committed))),
        el('td', paid ? 'cdf-num d' : 'cdf-num z', FMT.full(paid)),
        el('td', 'cdf-num r', FMT.full(Number(g.remaining))),
        pct,
        el('td', waiting ? 'cdf-num r' : 'cdf-num z', FMT.num(waiting)),
      );
      out.push(tr);
      if (isOpen) out.push(detailRow(g, msBy.get(key) || [], payBy.get(key) || [], md.status, pd.status));
    });
    tbody.replaceChildren(...out);
    if (!rows.length) emptyRow(tbody, 8, d.data.length ? 'No organization or proposal matches that search.' : 'No grants yet.');
    // A row that was just opened or closed keeps keyboard focus through the redraw.
    if (state.refocus != null) {
      const k = encodeURIComponent(state.refocus);
      state.refocus = null;
      const back = [...tbody.querySelectorAll('tr.cdf-grow')].find((x) => x.dataset.key === k);
      if (back) back.focus({ preventScroll: true });
    }
  }));

  // How many grants the ledger lists, out of all of them.
  dash.draw('grants-count', (node) => {
    const d = dash.data('grants');
    if (d.status !== 'ok') { node.textContent = '—'; return; }
    const n = filteredGrants(d.data).length;
    node.textContent = n === d.data.length ? d.data.length + ' grants' : 'Showing ' + n + ' of ' + d.data.length + ' grants';
  });

  // The ledger's controls. Each first shows the state, so a value the browser restored into it (going back to the page,
  // say) does not disagree with what the ledger lists.
  if (ledgerSearch) {
    ledgerSearch.value = state.q;
    ledgerSearch.addEventListener('input', () => {
      state.q = ledgerSearch.value;
      state.team = null; // typing goes back to a text search
      redrawLedger();
    });
  }
  const ledgerSort = document.getElementById('ledger-sort');
  if (ledgerSort) {
    ledgerSort.value = state.sort;
    ledgerSort.addEventListener('change', () => {
      state.sort = ledgerSort.value;
      dash.draw('ledger');
    });
  }

  // ---------- Votes ----------

  // A vote's result: the pill's word, colour class and icon, and its place in the table's order.
  const VOTE = {
    in_progress: { label: 'In progress', cls: 'vote', icon: '⚖', order: 0 },
    passed: { label: 'Passed', cls: 'paid', icon: '✓', order: 1 },
    failed: { label: 'Did not pass', cls: 'failed', icon: '✕', order: 2 },
  };
  // The tag before a vote's title, by what was voted on.
  const VOTE_KIND = { proposal: 'Proposal', milestone: 'Milestone', issue: 'Vote' };

  // The votes that match the search and filters (state.vq, state.vstatus, state.vkind): votes in progress
  // first, then passed, then not passed; the newest issue or PR first in each. The search matches a title, or a
  // number given on its own (with or without '#') matches the issue or PR.
  function filteredVotes(rows) {
    const q = (state.vq || '').trim().toLowerCase();
    const num = /^#?\d+$/.test(q) ? q.replace(/^#/, '') : ''; // an issue or PR number, with or without '#'
    const rank = (v) => (VOTE[v.status] ? VOTE[v.status].order : 3);
    return rows.filter((v) => (state.vstatus === 'all' || v.status === state.vstatus)
        && (state.vkind === 'all' || v.kind === state.vkind)
        && (!q || String(v.title || '').toLowerCase().includes(q) || (num !== '' && (String(v.number) === num || String(v.pr) === num))))
      .sort((a, b) => rank(a) - rank(b) || (Number(b.number) || 0) - (Number(a.number) || 0));
  }

  // Who cast a vote's counted votes, then who voted without a binding vote, as GitVote lists them.
  // Each list is a comma-separated string of GitHub logins.
  const logins = (s) => String(s || '').split(', ').filter(Boolean).map((u) => '@' + u);
  const voterList = (binding, other) => [...logins(binding), ...logins(other).map((u) => u + ' (non-binding)')];

  // The votes table's tooltip sits on its panel, outside the scrolling table, so nothing clips it.
  // One per panel; scrolling the table closes it, since it would no longer sit on its count.
  const voteTips = new WeakMap();
  function voteTip(box) {
    if (!voteTips.has(box)) {
      const tip = makeTip(box);
      voteTips.set(box, tip);
      box.querySelectorAll('.cdf-table-wrap').forEach((w) => w.addEventListener('scroll', () => tip.hide(), { passive: true }));
    }
    return voteTips.get(box);
  }

  // One row per proposal or milestone put to a vote: what was voted on, its result, the share in favour against the
  // threshold, the counts (naming the voters on hover or focus) and the date of GitVote's latest comment.
  dash.draw('votes-table', tableDraw('votes-table', false, (tbody) => {
    const d = dash.data('votes');
    if (!tableReady(tbody, d, 8)) return;
    const rows = filteredVotes(d.data);
    const box = tbody.closest('.cdf-panel');
    const tip = box ? voteTip(box) : null;
    if (tip) tip.hide();
    // On a phone each vote is a card, and its counts are labelled with the column headings above them.
    const table = tbody.closest('table');
    const heads = table ? [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim()) : [];
    tbody.replaceChildren(...rows.map((v) => {
      const tr = tableRow(v.id);
      const st = VOTE[v.status] || { label: String(v.status || ''), cls: 'open', icon: '○' };

      // What was voted on: its type, its title (opens the issue or PR the vote is held on) and where it sits.
      const what = el('td', 'cdf-vote');
      const head = el('div');
      head.append(el('span', 'cdf-kind', VOTE_KIND[v.kind] || 'Vote'),
        link(String(v.title || '') + (safeUrl(v.url) ? ' ↗' : ''), v.url, 'cdf-vtitle'));
      // A milestone vote names its grant's PR and its own issue; a monthly milestone has no number to name.
      let ref = v.kind === 'milestone' && v.pr != null
        ? (v.milestone != null ? 'Milestone ' + v.milestone + ' · ' : '') + 'PR #' + v.pr + ' · issue #' + v.number
        : v.pr != null ? 'PR #' + v.pr : 'Issue #' + v.number;
      // One row per issue or PR, showing its latest vote; earlier votes on it are named.
      if (Number(v.round) > 1) ref += ' · latest of ' + v.round + ' votes' + (v.earlier ? ' (earlier: ' + v.earlier + ')' : '');
      what.append(head, el('div', 'cdf-nm', ref));

      const res = el('td', 'cdf-vres');
      res.append(pill(st, st.label));

      // GitVote posts no tally while a vote is open, so an open vote without one shows when it closes.
      // A vote that gives no threshold is shown as needing 51%.
      const favor = el('td', 'cdf-tallycell');
      const closes = v.status === 'in_progress' && v.closes_by ? 'closes by ' + isoDay(v.closes_by) : '';
      const threshold = Number(v.threshold_pct) || 51;
      const thresholdPct = FMT.of100r(threshold) + '%';
      const needs = 'needs ' + thresholdPct;
      if (v.status === 'in_progress' && v.votes_for == null && !Number(v.favor_pct) && !Number(v.against_pct)) {
        favor.append(el('div', 'cdf-vopen', 'Voting open'), el('div', 'cdf-nm', [closes, needs].filter(Boolean).join(' · ')));
      } else {
        const f = Number(v.favor_pct) || 0;
        const share = el('span', 'cdf-lbl');
        share.append(el('span', null, FMT.of100(f)), document.createTextNode('% in favour'));
        favor.append(share);
        // The share in favour as a bar, with a tick where the threshold sits.
        const tally = el('div', 'cdf-tally');
        tally.setAttribute('role', 'img');
        tally.setAttribute('aria-label', FMT.of100r(f) + '% in favour, ' + thresholdPct + ' needed to pass');
        tally.title = thresholdPct + ' needed to pass';
        const tick = el('i', 'cdf-thresh');
        tick.style.left = Math.max(0, Math.min(100, threshold)) + '%';
        tally.append(miniBar(Math.max(0, Math.min(100, f))), tick);
        favor.append(tally);
        const sub = [v.eligible != null ? 'of ' + FMT.num(Number(v.eligible)) + ' eligible' : '', needs, closes].filter(Boolean).join(' · ');
        favor.append(el('div', 'cdf-nm', sub));
      }

      // A count `x` in column `col`, coloured by `cls` when it is not zero. Counts not given yet are left off a
      // phone's card. Hovering, tapping or focusing a count names who cast those votes (`names`, the votes `stance`),
      // once GitVote has listed them.
      const countCell = (x, cls, col, names, stance) => {
        const td = el('td', x == null ? 'cdf-num z cdf-nil' : !Number(x) ? 'cdf-num z' : 'cdf-num ' + cls);
        if (heads[col]) td.dataset.label = heads[col];
        const text = x == null ? '—' : FMT.num(Number(x));
        if (x == null || !tip || !names || !names.length) { td.textContent = text; return td; }
        const n = el('span', null, text);
        tipTarget(d3.select(n), tip, () => text + ' ' + stance, () => names);
        n.classList.add('cdf-who');
        td.append(n);
        return td;
      };
      // The date links to GitVote's latest comment on the vote.
      const date = el('td', 'cdf-date');
      if (heads[7]) date.dataset.label = heads[7];
      const when = link(isoDay(v.date), v.comment_url);
      if (safeUrl(v.comment_url)) when.title = 'GitVote’s latest comment on this vote';
      date.append(when);
      tr.append(what, res, favor,
        countCell(v.votes_for, 'd', 3, voterList(v.voters_for, v.nonbinding_for), 'in favour'),
        countCell(v.votes_against, 'x', 4, voterList(v.voters_against, v.nonbinding_against), 'against'),
        countCell(v.votes_abstain, 'v', 5, voterList(v.voters_abstain, v.nonbinding_abstain), 'abstaining'),
        countCell(v.not_voted, 'z', 6), date);
      return tr;
    }));
    if (!rows.length) emptyRow(tbody, 8, d.data.length ? 'No votes match.' : 'No votes yet.');
  }));

  // How many votes the table lists, out of all of them.
  dash.draw('votes-count', (node) => {
    const d = dash.data('votes');
    if (d.status !== 'ok' || !Array.isArray(d.data)) { node.textContent = '—'; return; }
    node.textContent = filteredVotes(d.data).length + ' of ' + d.data.length + ' shown';
  });

  // Draws the votes table and its count again, after its search or a filter changes.
  function redrawVotes() {
    dash.draw('votes-table');
    dash.draw('votes-count');
  }

  // The votes table's controls, each tied to its field of the state; like the ledger's, each first shows the state.
  [['votes-search', 'vq', 'input'], ['votes-status', 'vstatus', 'change'], ['votes-kind', 'vkind', 'change']].forEach(([id, key, ev]) => {
    const control = document.getElementById(id);
    if (!control) return;
    control.value = state[key];
    control.addEventListener(ev, () => { state[key] = control.value; redrawVotes(); });
  });

  // ---------- Colour theme: dark or light ----------

  // site/theme.js chooses the theme, applies it before the page first paints and keeps the reader's choice (its opening
  // comment says how). This runs the switch in the header and follows the device's setting when it changes. Every colour
  // on the page is a style variable, so the styles do the rest and nothing needs drawing again.
  const themes = window.cdfTheme;
  const themeButtons = [...document.querySelectorAll('.cdf-theme button')];

  // Shows `theme` ("dark" or "light"), and marks its button in the switch as pressed.
  function showTheme(theme) {
    themes.show(theme);
    themeButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.value === theme)));
  }

  if (themes) {
    showTheme(themes.kept() || themes.device());
    themeButtons.forEach((b) => {
      b.addEventListener('click', () => {
        themes.keep(b.value === themes.device() ? null : b.value);
        showTheme(b.value);
      });
    });
    // With no kept choice, the page follows the device as its setting changes (one that turns dark at dusk, say).
    if (themes.media && themes.media.addEventListener) {
      themes.media.addEventListener('change', () => { if (!themes.kept()) showTheme(themes.device()); });
    }
  } else {
    // site/theme.js did not load: the page stays dark, and the switch, which could do nothing, is hidden.
    document.querySelectorAll('.cdf-theme').forEach((x) => { x.style.display = 'none'; });
  }

  // ---------- The bar: its menu marks the section in view ----------

  // The bar's menu links to sections of this page, in page order. The link of the last section whose top has come up
  // under the bar is marked as current (aria-current="location"), as the Canton Foundation's other sites mark the page
  // shown.
  const navLinks = [...document.querySelectorAll('.cdf-nav-link[href^="#"]')];
  // A section's top has come up under the bar once it is within 36px of where a link to the section stops it:
  // --nav-clear in site/dashboard.css, the room the bar takes at the top of the window.
  const underBar = (parseFloat(getComputedStyle(document.querySelector('.cdf')).getPropertyValue('--nav-clear')) || 84) + 36;
  function markSection() {
    let current = navLinks[0];
    navLinks.forEach((a) => {
      const section = document.getElementById(a.getAttribute('href').slice(1));
      if (section && section.getBoundingClientRect().top <= underBar) current = a;
    });
    navLinks.forEach((a) => {
      if (a === current) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    });
  }
  let navQueued = false;
  // On scroll, marks the section in view again, at most once per frame.
  const onNavScroll = () => {
    if (navQueued) return;
    navQueued = true;
    requestAnimationFrame(() => { navQueued = false; markSection(); });
  };
  window.addEventListener('scroll', onNavScroll, { passive: true });
  markSection();

  // ---------- Printing: the definitions print open ----------

  // Before printing, every definition opens; after, each goes back to how the reader left it. Either event can fire
  // twice, so the reader's state is saved only once and put back only once.
  const defs = [...document.querySelectorAll('.cdf-footer details')];
  let openBeforePrint = null; // each definition's open state when printing began, while printing
  window.addEventListener('beforeprint', () => {
    if (openBeforePrint) return;
    openBeforePrint = defs.map((x) => x.open);
    defs.forEach((x) => { x.open = true; });
  });
  window.addEventListener('afterprint', () => {
    if (!openBeforePrint) return;
    defs.forEach((x, i) => { x.open = openBeforePrint[i]; });
    openBeforePrint = null;
  });
})();
