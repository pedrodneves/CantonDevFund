// ---------- Calculations (readers can open each one in Sources) ----------

dash.calc('totals', {
  inputs: ['grants', 'payments'],
  title: 'Fund totals',
  description: 'Committed and still to pay, summed over every approved grant. Paid is every payment from the fund, so it includes any payment not yet tied to a grant; still to pay counts only the payments tied to one.',
  fn: (grants, payments) => {
    const sum = (f) => grants.reduce((a, g) => a + (Number(g[f]) || 0), 0);
    const committed = sum('committed');
    const paid = payments.reduce((a, p) => a + (Number(p.amount) || 0), 0);
    const perTeam = {};
    grants.forEach((g) => { perTeam[g.lead_team] = (perTeam[g.lead_team] || 0) + 1; });
    return [{
      committed,
      paid,
      remaining: committed - sum('paid'),
      paid_share: committed ? paid / committed : 0,
      waiting_cc: sum('accepted_unpaid') + sum('in_vote'),
      grants: grants.length,
      teams: Object.keys(perTeam).length,
      repeat_teams: Object.values(perTeam).filter((n) => n > 1).length,
    }];
  },
});

dash.calc('payment_count', {
  inputs: ['payments'],
  title: 'Number of payments',
  description: 'On-chain payments from the fund that Lighthouse records.',
  fn: (payments) => payments.length,
});

dash.calc('budget', {
  inputs: ['grants'],
  title: 'Where the committed money is',
  description: 'Committed CC split into paid, approved but unpaid, in a vote, vote failed and not yet delivered.',
  fn: (grants) => {
    const sum = (f) => grants.reduce((a, g) => a + (Number(g[f]) || 0), 0);
    const committed = sum('committed');
    return [
      ['paid', 'Paid', 'paid'],
      ['accepted_unpaid', 'Approved, awaiting payment', 'accepted_unpaid'],
      ['in_vote', 'In a vote', 'in_vote'],
      ['vote_failed', 'Vote failed, to redeliver', 'vote_failed'],
      ['not_delivered', 'Not yet delivered', 'not_delivered'],
    ].map(([part, label, field]) => {
      const amount = sum(field);
      return { part, label, amount, share: committed ? amount / committed : 0 };
    });
  },
});

dash.calc('waiting', {
  inputs: ['milestones'],
  title: 'Milestones waiting on the fund',
  description: 'Milestones approved by vote but unpaid, and milestones in a vote now.',
  fn: (milestones) => {
    const accepted = milestones.filter((m) => m.status === 'accepted').length;
    const voting = milestones.filter((m) => m.status === 'voting').length;
    return [{ milestones: accepted + voting, accepted, voting }];
  },
});

dash.calc('ms_status', {
  inputs: ['milestones'],
  title: 'Milestones by status',
  description: 'How many milestones are in each status, and the CC they carry where an amount is given.',
  fn: (milestones) => [
    ['paid', 'Paid'],
    ['accepted', 'Approved, awaiting payment'],
    ['voting', 'In a vote'],
    ['failed', 'Vote failed'],
    ['open', 'Not yet delivered'],
    ['closed', 'Closed'],
  ].map(([status, label]) => {
    const rows = milestones.filter((m) => m.status === status);
    return {
      status,
      label,
      milestones: rows.length,
      amount: rows.reduce((a, m) => a + (Number(m.amount) || 0), 0),
    };
  }),
});

dash.calc('monthly_paid', {
  inputs: ['payments'],
  title: 'Paid by month',
  description: 'Payments summed by calendar month.',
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

dash.calc('teams', {
  inputs: ['grants'],
  title: 'Committed and paid by team',
  description: 'Grants summed by the team that leads them, largest committed first.',
  fn: (grants) => {
    const by = {};
    grants.forEach((g) => {
      const t = g.lead_team;
      by[t] = by[t] || { team: t, committed: 0, paid: 0, grants: 0 };
      by[t].committed += Number(g.committed) || 0;
      by[t].paid += Number(g.paid) || 0;
      by[t].grants += 1;
    });
    return Object.values(by).sort((a, b) => b.committed - a.committed);
  },
});

dash.calc('top3_share', {
  inputs: ['grants'],
  title: 'Share held by the top 3 teams',
  description: 'Committed CC of the three teams with the most, over all committed CC.',
  fn: (grants) => {
    const by = {};
    let total = 0;
    grants.forEach((g) => {
      const c = Number(g.committed) || 0;
      by[g.lead_team] = (by[g.lead_team] || 0) + c;
      total += c;
    });
    const top = Object.values(by).sort((a, b) => b - a).slice(0, 3).reduce((a, c) => a + c, 0);
    return total ? top / total : 0;
  },
});

dash.calc('approval_rate', {
  inputs: ['proposals'],
  title: 'Share of proposals funded',
  description: 'Approved proposals over all proposals submitted.',
  fn: (proposals) => {
    const get = (m) => Number((proposals.find((r) => r.measure === m) || {}).value) || 0;
    return get('submitted') ? get('approved') / get('submitted') : 0;
  },
});

dash.calc('votes_summary', {
  inputs: ['votes'],
  title: 'Votes by result',
  description: 'Proposals and milestones put to a GitVote vote, counted by the result of their latest vote, and every vote held on them, re-votes included.',
  fn: (votes) => [{
    total: votes.length,
    in_progress: votes.filter((v) => v.status === 'in_progress').length,
    passed: votes.filter((v) => v.status === 'passed').length,
    failed: votes.filter((v) => v.status === 'failed').length,
    rounds: votes.reduce((a, v) => a + (Number(v.round) || 1), 0),
  }],
});

// ---------- Formatting: the same rules as the Dev Fund site ----------

// Page state that survives redraws, and a rerun of this script when the page is rebuilt (after an edit or an update).
// State left by a script with another CDF_STATE is set aside, so raise CDF_STATE whenever the state's shape changes.
// `team` is set when a team bar is clicked: the ledger then lists that team's own grants.
// `vq`, `vstatus` and `vkind` are the votes table's search and filters.
const CDF_STATE = 4;
const cdf = window.cdf && window.cdf.v === CDF_STATE ? window.cdf
  : (window.cdf = { v: CDF_STATE, sort: 'committed', q: '', team: null, allPay: false, open: new Set(), refocus: null,
    vq: '', vstatus: 'all', vkind: 'all' });
cdf.refocus = null;

// Compact number: 412.2M / 520k / 900.
const fmt = (n) => {
  if (n == null || isNaN(n)) return '—';
  const a = Math.abs(n);
  if (a >= 999500) return (n / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(0) + 'k';
  return String(Math.round(n));
};
// Axis ticks drop a trailing ".0": 500M, not 500.0M.
const fmtTick = (n) => fmt(n).replace(/\.0(?=[Mk]$)/, '');
// Full number with thousands separators: 28,378,378. A coupon can carry half a
// CC (1,064,188.5), so up to two decimals show and payments add up to their total.
const fmtc = (n) => (n == null || isNaN(n) ? '—' : d3.format(',.2~f')(n));
// A payment's mint time where the row has it, else its day: a test transfer
// sorts before the payment it checks the wallet for.
const payAt = (p) => String(p.at || p.date || '');
const FMT = {
  cc: fmt,
  full: fmtc,
  num: (v) => (v == null || isNaN(v) ? '—' : d3.format(',.0f')(v)),
  pct: (v) => (v == null || isNaN(v) ? '—' : (v * 100).toFixed(0) + '%'),
  pct1: (v) => (v == null || isNaN(v) ? '—' : (v * 100).toFixed(1) + '%'),
};
const monthFmt = d3.utcFormat('%b');
const yearFmt = d3.utcFormat('%Y');
const axisMonth = (d) => (d.getUTCMonth() === 0 ? yearFmt(d) : monthFmt(d)); // a January tick shows its year
const monthYearFmt = d3.utcFormat('%B %Y');
const weekFmt = d3.utcFormat('%Y-%m-%d');
const parseDay = (s) => new Date(String(s).slice(0, 10) + 'T00:00:00Z');
const isoDay = (s) => (s ? String(s).slice(0, 10) : '—');
const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//.test(u) ? u : null);
const isMonthEnd = (d) => d3.utcDay.offset(d, 1).getUTCDate() === 1;
const scrollMode = () => (window.matchMedia('(prefers-reduced-motion: no-preference)').matches ? 'smooth' : 'auto');

const MS = {
  paid: { label: 'Paid', tag: 'Paid', icon: '✓', cls: 'paid', mark: 'var(--c-paid)' },
  accepted: { label: 'Approved, awaiting payment', tag: 'Approved', icon: '◷', cls: 'approved', mark: 'var(--c-approved)' },
  voting: { label: 'In a vote', tag: 'In vote', icon: '⚖', cls: 'vote', mark: 'var(--c-vote)' },
  failed: { label: 'Vote failed', tag: 'Failed', icon: '✕', cls: 'failed', mark: 'var(--c-failed)' },
  open: { label: 'Not yet delivered', tag: 'Open', icon: '○', cls: 'open', mark: 'var(--c-open)' },
  closed: { label: 'Closed', tag: 'Closed', icon: '–', cls: 'closed', mark: 'var(--c-closed)' },
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function link(text, url, cls) {
  const u = safeUrl(url);
  if (!u) return el('span', cls || null, text);
  const a = el('a', cls || null, text);
  a.href = u;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

function mark(node, source, field, where) {
  node.dataset.source = source;
  node.dataset.field = field;
  if (where) node.dataset.where = where;
  return node;
}

function pill(meta, text) {
  const s = el('span', 'cdf-pill cdf-pill-' + meta.cls);
  const i = el('span', null, meta.icon);
  i.setAttribute('aria-hidden', 'true');
  s.append(i, document.createTextNode(text || meta.tag));
  return s;
}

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

function nothingYet(box) {
  box.replaceChildren(el('p', 'cdf-empty', 'Nothing to show yet.'));
}

function tableReady(tbody, d, ncols) {
  if (d.status === 'ok' && Array.isArray(d.data)) return true;
  tbody.replaceChildren();
  if (d.status === 'loading') return false;
  const tr = el('tr');
  const td = el('td', 'cdf-notx', d.status === 'error' ? 'This table didn’t load.' : '—');
  td.colSpan = ncols;
  tr.append(td);
  tbody.append(tr);
  return false;
}

function emptyRow(tbody, ncols, text) {
  const tr = el('tr');
  const td = el('td', 'cdf-notx', text);
  td.colSpan = ncols;
  tr.append(td);
  tbody.append(tr);
}

// A tooltip kept inside its chart's drawing. show() follows the pointer; showAt() sits on a focused mark.
function makeTip(box) {
  const t = el('div', 'cdf-tip');
  t.hidden = true;
  box.append(t);
  const fill = (title, rows) => {
    t.replaceChildren(el('div', 'cdf-tip-t', title), ...rows.map((r) => el('div', 'cdf-tip-r', r)));
    t.hidden = false;
  };
  const place = (mx, my) => {
    const w = t.offsetWidth;
    const cw = box.clientWidth;
    let left = mx + 14;
    if (left + w > cw) left = Math.max(0, mx - 14 - w);
    t.style.left = left + 'px';
    t.style.top = Math.max(0, my + 14) + 'px';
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

// Hover, a tap and keyboard focus all open the same tooltip, so no value needs a mouse.
// With `click`, the mark is also a button: a click, Enter or Space runs click.fn.
function tipTarget(sel, tip, title, rows, click) {
  sel.attr('class', 'cdf-hit').attr('tabindex', 0).attr('role', click ? 'button' : 'img')
    .attr('aria-label', (r) => title(r) + ': ' + rows(r).join(', ') + (click ? '. ' + click.hint : ''))
    .on('pointermove pointerdown', (ev, r) => tip.show(ev, title(r), rows(r)))
    .on('pointerleave', (ev) => { if (ev.pointerType !== 'touch') tip.hide(); })
    .on('pointercancel', () => tip.hide()) // a finger that scrolls, not a tap
    .on('focus', function (ev, r) { tip.showAt(this, title(r), rows(r)); })
    .on('blur', () => tip.hide())
    .on('keydown.esc', (ev) => { if (ev.key === 'Escape') tip.hide(); });
  if (click) {
    sel.on('click', (ev, r) => click.fn(r))
      .on('keydown', (ev, r) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); click.fn(r); } });
  }
}

function textWidth(svg, text, cls) {
  const t = svg.append('text').attr('class', cls).text(text);
  const w = t.node().getComputedTextLength();
  t.remove();
  return w;
}

// Bars with a rounded data end: the right end for horizontal bars, the top for columns.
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

// Every chart's marks can take focus, so its <svg> is a labelled group of labelled marks.
function svgIn(box, height, label) {
  return d3.select(box).append('svg').attr('height', height).attr('viewBox', `0 0 ${Math.max(200, box.clientWidth)} ${height}`)
    .attr('role', 'group').attr('aria-label', label);
}

// One bar split into parts, like the site's share bar: labels inside parts wider than 5%.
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
    const show = (ev) => tip.show(ev, p.label, rows);
    s.addEventListener('pointermove', show);
    s.addEventListener('pointerdown', show);
    s.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'touch') tip.hide(); });
    s.addEventListener('pointercancel', () => tip.hide());
    s.addEventListener('focus', () => tip.showAt(s, p.label, rows));
    s.addEventListener('blur', () => tip.hide());
    s.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') tip.hide(); });
    bar.append(s);
  });
}

// ---------- Single numbers ----------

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

// When the pipeline last read its sources, in UTC. A time more than 3 hours old also says how old it is.
const stampFmt = d3.utcFormat('%Y-%m-%d %H:%M UTC');
function drawAsof(node) {
  const d = dash.data(node.dataset.source);
  const row = d.status === 'ok' && Array.isArray(d.data) ? d.data[0] : null;
  const t = row && row[node.dataset.field] ? new Date(String(row[node.dataset.field])) : null;
  if (d.status !== 'loading') node.classList.remove('dash-skeleton');
  if (!t || isNaN(t)) { node.textContent = '—'; node.classList.remove('cdf-stale'); return; }
  const hours = Math.floor((Date.now() - t) / 3600e3);
  node.textContent = stampFmt(t) + (hours >= 3 ? ' (' + hours + ' hours ago)' : '');
  node.classList.toggle('cdf-stale', hours >= 3);
}
// The age changes while a page stays open, so the stamp is redrawn every minute as well as when the data changes.
dash.draw('asof', {
  mount: (node) => setInterval(() => drawAsof(node), 60e3),
  update: (node) => drawAsof(node),
  unmount: (node, timer) => clearInterval(timer),
});

// ---------- Headline bar: committed vs paid ----------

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
  const paid = mark(el('span', null, fmt(t.paid)), 'totals', 'paid');
  paid.dataset.row = '0';
  val.append(paid, document.createTextNode(' CC'));
  fill.append(val);
  const pct = el('div', 'cdf-progress-pct');
  const share = mark(el('span', null, FMT.pct1(t.paid_share)), 'totals', 'paid_share');
  share.dataset.row = '0';
  const of = mark(el('span', null, fmt(t.committed)), 'totals', 'committed');
  of.dataset.row = '0';
  const ofWrap = el('span', 'cdf-progress-of');
  ofWrap.append(document.createTextNode('of '), of, document.createTextNode(' committed'));
  pct.append(share, ofWrap);
  track.append(fill, pct);
  box.append(track);
  // The fill keeps its true width; when it is too short for its label (a phone, or little paid), the label sits just past its end.
  fill.classList.toggle('cdf-out', val.offsetWidth + 24 > fill.offsetWidth);
});

// ---------- Share bars ----------

dash.draw('budget-bar', (box) => {
  const d = dash.data('budget');
  if (!ready(box, d)) return;
  if (!d.data.some((r) => Number(r.amount) > 0)) { nothingYet(box); return; }
  const cls = { paid: 'paid', accepted_unpaid: 'approved', in_vote: 'vote', vote_failed: 'failed', not_delivered: 'track' };
  shareBar(box, d.data.map((r) => ({ label: r.label, value: Number(r.amount) || 0, cls: cls[r.part] || 'track' })), {
    inline: fmt, full: (v) => fmtc(v) + ' CC', totalLabel: 'committed',
    aria: 'Committed CC split into paid, approved but unpaid, in a vote, vote failed and not yet delivered',
  });
});

dash.draw('proposals-bar', (box) => {
  const d = dash.data('proposals');
  if (!ready(box, d)) return;
  const get = (m) => Number((d.data.find((r) => r.measure === m) || {}).value) || 0;
  const parts = [
    { label: 'Approved and funded', value: get('approved'), cls: 'committed' },
    { label: 'Still open', value: get('open'), cls: 'approved' },
    { label: 'Closed without funding', value: get('closed_unfunded'), cls: 'track' },
  ];
  if (!parts.some((p) => p.value > 0)) { nothingYet(box); return; }
  shareBar(box, parts, {
    inline: (v) => FMT.num(v), full: (v) => FMT.num(v) + ' proposals', totalLabel: 'submitted',
    aria: 'Proposals by outcome: approved, still open, closed without funding',
  });
});

// ---------- Line charts ----------

// A focusable layer over a line chart: the pointer, a tap, or the arrow keys pick a point.
// To assistive tech it is a slider whose value names the point it is on.
function lineFocus(svg, rect, rows, x, tip, show, hide, say) {
  const bis = d3.bisector((r) => r.date).center;
  let cur = rows.length - 1;
  const pick = (i, ev) => {
    cur = Math.max(0, Math.min(rows.length - 1, i));
    rect.attr('aria-valuenow', cur).attr('aria-valuetext', say(rows[cur]));
    show(rows[cur], ev);
  };
  rect.attr('class', 'cdf-hit').attr('tabindex', 0)
    .attr('role', 'slider').attr('aria-valuemin', 0).attr('aria-valuemax', rows.length - 1)
    .attr('aria-valuenow', cur).attr('aria-valuetext', say(rows[cur]))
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

dash.draw('over-time', (box) => {
  const d = dash.data('weekly');
  if (!ready(box, d)) return;
  box.replaceChildren();
  const rows = d.data.map((r) => ({ date: parseDay(r.week), committed: Number(r.committed) || 0, paid: Number(r.paid) || 0 }));
  const W = Math.max(260, box.clientWidth);
  const H = 260;
  const svg = svgIn(box, H, 'Running totals of committed and paid CC by week');
  const series = [
    { key: 'committed', label: 'Committed', color: 'var(--c-committed)' },
    { key: 'paid', label: 'Paid', color: 'var(--c-paid)' },
  ];
  const last = rows[rows.length - 1];
  const endLabels = series.map((s) => s.label + ' ' + fmt(last[s.key]));
  const rightM = Math.max(...endLabels.map((t) => textWidth(svg, t, 'cdf-vl'))) + 10;
  const yMax = d3.max(rows, (r) => Math.max(r.committed, r.paid)) || 1;
  const y = d3.scaleLinear([0, yMax], [H - 26, 10]).nice(5);
  const leftM = Math.max(...y.ticks(5).map((t) => textWidth(svg, fmtTick(t), 'cdf-tk'))) + 10;
  const x = d3.scaleUtc(d3.extent(rows, (r) => r.date), [leftM, W - rightM]);
  const innerW = W - rightM - leftM;
  const step = innerW < 260 ? 3 : innerW < 420 ? 2 : 1;
  svg.append('g').attr('transform', `translate(${leftM},0)`)
    .call(d3.axisLeft(y).ticks(5).tickSize(-innerW).tickFormat(fmtTick))
    .call((g) => g.select('.domain').remove());
  svg.append('g').attr('transform', `translate(0,${H - 26})`)
    .call(d3.axisBottom(x).ticks(d3.utcMonth.every(step)).tickFormat(axisMonth).tickSizeOuter(0));
  series.forEach((s) => {
    svg.append('path').datum(rows).attr('fill', 'none').style('stroke', s.color).attr('stroke-width', 2)
      .attr('stroke-linejoin', 'round').attr('d', d3.line().x((r) => x(r.date)).y((r) => y(r[s.key])));
  });
  const ys = series.map((s) => y(last[s.key]));
  if (Math.abs(ys[0] - ys[1]) < 14) { const mid = (ys[0] + ys[1]) / 2; ys[0] = mid - 7; ys[1] = mid + 7; }
  series.forEach((s, i) => {
    svg.append('text').attr('class', 'cdf-vl').attr('x', x(last.date) + 6).attr('y', ys[i]).attr('dy', '0.32em').text(endLabels[i]);
  });
  const tip = makeTip(box);
  const cross = svg.append('line').attr('class', 'cdf-cross').attr('y1', 10).attr('y2', H - 26).style('display', 'none');
  const dots = series.map((s) => svg.append('circle').attr('r', 4).style('fill', s.color)
    .style('stroke', 'var(--panel)').attr('stroke-width', 2).style('display', 'none'));
  const rect = svg.append('rect').attr('x', leftM).attr('y', 0).attr('width', innerW).attr('height', H - 26).attr('fill', 'transparent')
    .attr('aria-label', 'Committed and paid CC, week by week');
  lineFocus(svg, rect, rows, x, tip, (r, ev) => {
    cross.attr('x1', x(r.date)).attr('x2', x(r.date)).style('display', null);
    dots.forEach((c, i) => c.attr('cx', x(r.date)).attr('cy', y(r[series[i].key])).style('display', null));
    const title = 'As of ' + weekFmt(r.date);
    const lines = ['Committed ' + fmtc(r.committed) + ' CC', 'Paid ' + fmtc(r.paid) + ' CC'];
    if (ev) tip.show(ev, title, lines); else tip.showAt(dots[0].node(), title, lines);
  }, () => { cross.style('display', 'none'); dots.forEach((c) => c.style('display', 'none')); tip.hide(); },
  (r) => 'As of ' + weekFmt(r.date) + ': committed ' + fmtc(r.committed) + ' CC, paid ' + fmtc(r.paid) + ' CC');
});

dash.draw('teams-growth', (box) => {
  const d = dash.data('teams_over_time');
  if (!ready(box, d)) return;
  box.replaceChildren();
  const rows = d.data.map((r) => ({ date: parseDay(r.month_end), teams: Number(r.teams) || 0 }));
  const W = Math.max(240, box.clientWidth);
  const H = 240;
  const svg = svgIn(box, H, 'Number of teams with an approved grant at each month end');
  const y = d3.scaleLinear([0, d3.max(rows, (r) => r.teams) || 1], [H - 26, 12]).nice(4);
  const leftM = Math.max(...y.ticks(4).map((t) => textWidth(svg, String(t), 'cdf-tk'))) + 10;
  const last = rows[rows.length - 1];
  const lastLabel = last.teams + ' teams';
  const rightM = textWidth(svg, lastLabel, 'cdf-vl') + 10;
  const x = d3.scaleUtc(d3.extent(rows, (r) => r.date), [leftM, W - rightM]);
  const innerW = W - leftM - rightM;
  svg.append('g').attr('transform', `translate(${leftM},0)`)
    .call(d3.axisLeft(y).ticks(4).tickSize(-innerW))
    .call((g) => g.select('.domain').remove());
  svg.append('g').attr('transform', `translate(0,${H - 26})`)
    .call(d3.axisBottom(x).ticks(d3.utcMonth.every(innerW < 300 ? 3 : 2)).tickFormat(axisMonth).tickSizeOuter(0));
  svg.append('path').datum(rows).attr('fill', 'none').style('stroke', 'var(--c-committed)').attr('stroke-width', 2)
    .attr('stroke-linejoin', 'round').attr('d', d3.line().x((r) => x(r.date)).y((r) => y(r.teams)));
  svg.append('text').attr('class', 'cdf-vl').attr('x', x(last.date) + 6).attr('y', y(last.teams)).attr('dy', '0.32em').text(lastLabel);
  const tip = makeTip(box);
  const dot = svg.append('circle').attr('r', 4).style('fill', 'var(--c-committed)').style('stroke', 'var(--panel)')
    .attr('stroke-width', 2).style('display', 'none');
  const rect = svg.append('rect').attr('x', leftM).attr('width', innerW).attr('height', H - 26).attr('fill', 'transparent')
    .attr('aria-label', 'Teams funded, month by month');
  lineFocus(svg, rect, rows, x, tip, (r, ev) => {
    dot.attr('cx', x(r.date)).attr('cy', y(r.teams)).style('display', null);
    // Month ends are named by month; the last point is the latest day of data.
    const title = isMonthEnd(r.date) ? monthYearFmt(r.date) : 'As of ' + weekFmt(r.date);
    const lines = [r.teams + ' teams funded'];
    if (ev) tip.show(ev, title, lines); else tip.showAt(dot.node(), title, lines);
  }, () => { dot.style('display', 'none'); tip.hide(); },
  (r) => (isMonthEnd(r.date) ? monthYearFmt(r.date) : 'As of ' + weekFmt(r.date)) + ': ' + r.teams + ' teams funded');
});

// ---------- Column charts (the site's month bars) ----------

function columns(box, rows, opts) {
  box.replaceChildren();
  const W = Math.max(220, box.clientWidth);
  const H = opts.height || 240;
  const base = H - 24;
  const svg = svgIn(box, H, opts.aria);
  const grad = svg.append('defs').append('linearGradient').attr('id', opts.gradId).attr('x1', 0).attr('y1', 0).attr('x2', 0).attr('y2', 1);
  grad.append('stop').attr('offset', 0).style('stop-color', opts.top);
  grad.append('stop').attr('offset', 1).style('stop-color', opts.bottom);
  const x = d3.scaleBand(rows.map((r) => r.key), [0, W]).paddingInner(0.22).paddingOuter(0.08);
  const y = d3.scaleLinear([0, d3.max(rows, (r) => r.value) || 1], [base, 22]);
  const bw = Math.min(70, x.bandwidth());
  // Where the labels would touch, every second (or third) one is shown, counting back from the latest.
  const every = Math.max(1, Math.ceil((d3.max(rows, (r) => textWidth(svg, r.label, 'cdf-tk')) + 10) / x.step()));
  const tip = makeTip(box);
  svg.append('line').attr('x1', 0).attr('x2', W).attr('y1', base).attr('y2', base).style('stroke', 'var(--axis)');
  const g = svg.append('g').selectAll('g').data(rows).join('g');
  g.append('path').attr('fill', `url(#${opts.gradId})`)
    .attr('d', (r) => vbarPath(x(r.key) + (x.bandwidth() - bw) / 2, y(r.value), bw, Math.max(4, base - y(r.value)), 8));
  g.append('text').attr('class', opts.valueCls).attr('text-anchor', 'middle')
    .attr('x', (r) => x(r.key) + x.bandwidth() / 2).attr('y', (r) => y(r.value) - 7).text((r) => opts.valueLabel(r));
  g.append('text').attr('class', 'cdf-tk').attr('text-anchor', 'middle')
    .attr('x', (r) => x(r.key) + x.bandwidth() / 2).attr('y', H - 6)
    .text((r, i) => ((rows.length - 1 - i) % every ? '' : r.label));
  const hit = g.append('rect').attr('x', (r) => x(r.key)).attr('width', x.bandwidth()).attr('y', 0).attr('height', base).attr('fill', 'transparent');
  tipTarget(hit, tip, opts.tipTitle, opts.tipRows);
}

dash.draw('monthly', (box) => {
  const d = dash.data('monthly_paid');
  if (!ready(box, d)) return;
  const rows = d.data.map((r) => {
    const date = parseDay(r.month + '-01');
    return { key: r.month, date, label: String(r.month), value: Number(r.paid) || 0, n: Number(r.payments) || 0 };
  });
  columns(box, rows, {
    gradId: 'cdf-grad-paid', top: 'var(--green)', bottom: 'var(--green-2)', valueCls: 'cdf-vl cdf-vl-g',
    aria: 'CC paid out in each calendar month',
    valueLabel: (r) => fmt(r.value),
    tipTitle: (r) => monthYearFmt(r.date),
    tipRows: (r) => [fmtc(r.value) + ' CC paid', r.n + (r.n === 1 ? ' payment' : ' payments')],
  });
});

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

function hbars(box, rows, opts) {
  box.replaceChildren();
  const W = Math.max(240, box.clientWidth);
  const rowH = opts.rowH || 30;
  const H = rows.length * rowH + 4;
  const svg = svgIn(box, H, opts.aria);
  const leftM = Math.min(W * 0.42, Math.max(...rows.map((r) => textWidth(svg, r.label, 'cdf-lb'))) + 14);
  const rightM = Math.max(...rows.map((r) => textWidth(svg, r.valueLabel, 'cdf-vl'))) + 10;
  const x = d3.scaleLinear([0, d3.max(rows, (r) => Math.max(r.value, r.inner || 0)) || 1], [0, W - leftM - rightM]);
  const barH = opts.barH || 14;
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
  g.filter((r) => r.inner > 0).append('path').style('fill', (r) => r.innerColor)
    .style('stroke', 'var(--panel)').attr('stroke-width', 2).attr('paint-order', 'stroke')
    .attr('d', (r) => hbarPath(leftM, rowH / 2 - 3, x(r.inner), 6, 3));
  g.append('text').attr('class', 'cdf-vl').attr('x', (r) => leftM + x(Math.max(r.value, r.inner || 0)) + 6)
    .attr('y', rowH / 2).attr('dy', '0.32em').text((r) => r.valueLabel);
  const hit = g.append('rect').attr('width', W).attr('height', rowH).attr('fill', 'transparent');
  tipTarget(hit, tip, (r) => r.tipTitle, (r) => r.tipRows, opts.onClick ? { fn: opts.onClick, hint: opts.clickHint } : null);
}

dash.draw('ms-status', (box) => {
  const d = dash.data('ms_status');
  if (!ready(box, d)) return;
  const rows = d.data.filter((r) => Number(r.milestones) > 0).map((r) => {
    const m = MS[r.status] || MS.open;
    const n = Number(r.milestones) || 0;
    return {
      label: m.icon + '  ' + r.label, value: n, valueLabel: FMT.num(n), color: m.mark,
      tipTitle: r.label, tipRows: [FMT.num(n) + ' milestones', fmtc(Number(r.amount) || 0) + ' CC where an amount is given'],
    };
  });
  if (!rows.length) { nothingYet(box); return; }
  hbars(box, rows, { aria: 'Number of milestones in each status' });
});

dash.draw('teams', (box) => {
  const d = dash.data('teams');
  if (!ready(box, d)) return;
  const rows = d.data.slice(0, 10).map((r) => {
    const c = Number(r.committed) || 0;
    const p = Number(r.paid) || 0;
    return {
      team: r.team, label: r.team, value: c, inner: p, valueLabel: fmt(c) + ' · ' + FMT.pct(c ? p / c : 0) + ' paid',
      color: 'var(--c-committed)', innerColor: 'var(--c-paid)',
      tipTitle: r.team,
      tipRows: ['Committed ' + fmtc(c) + ' CC', 'Paid ' + fmtc(p) + ' CC (' + FMT.pct(c ? p / c : 0) + ')',
        r.grants + (Number(r.grants) === 1 ? ' grant' : ' grants')],
    };
  });
  hbars(box, rows, {
    aria: 'Committed and paid CC for the 10 teams with the most committed', barH: 14,
    clickHint: 'Shows its grants in the ledger',
    onClick: (r) => {
      // The ledger lists the grants this team leads: the same grants the bar adds up.
      cdf.q = r.team;
      cdf.team = r.team;
      document.querySelectorAll('#ledger-search').forEach((i) => { i.value = r.team; });
      // Keyboard focus goes with the page: the ledger drawing focuses this team's first grant.
      const gd = dash.data('grants');
      const first = gd.status === 'ok' ? filteredGrants(gd.data)[0] : null;
      if (first) cdf.refocus = String(first.pr);
      dash.draw('ledger');
      dash.draw('grants-count');
      const target = document.getElementById('ledger');
      if (target) target.scrollIntoView({ behavior: scrollMode(), block: 'start' });
    },
  });
});

// ---------- Tables ----------

dash.draw('waiting-table', (tbody) => {
  const d = dash.data('milestones');
  if (!tableReady(tbody, d, 4)) return;
  const order = { accepted: 0, voting: 1 };
  const rows = d.data.filter((m) => m.status === 'accepted' || m.status === 'voting')
    .sort((a, b) => order[a.status] - order[b.status] || (Number(b.amount) || 0) - (Number(a.amount) || 0));
  tbody.replaceChildren(...rows.map((m) => {
    const tr = el('tr');
    tr.dataset.key = encodeURIComponent(String(m.id));
    const grant = el('td');
    grant.append(el('div', 'cdf-org', String(m.grant || '')), el('div', 'cdf-nm', String(m.team || '')));
    const ms = el('td');
    ms.append(link(String(m.milestone || ''), m.url));
    const st = el('td');
    st.append(pill(MS[m.status]));
    const amt = el('td', 'cdf-num c', m.amount == null ? 'not given' : fmtc(Number(m.amount)));
    tr.append(grant, ms, st, amt);
    return tr;
  }));
  if (!rows.length) emptyRow(tbody, 4, 'Nothing is waiting.');
});

dash.draw('payments-table', (tbody) => {
  const d = dash.data('payments');
  if (!tableReady(tbody, d, 4)) return;
  const all = d.data.slice().sort((a, b) => (payAt(a) < payAt(b) ? 1 : payAt(a) > payAt(b) ? -1 : 0));
  const rows = cdf.allPay ? all : all.slice(0, 12);
  tbody.replaceChildren(...rows.map((p) => {
    const tr = el('tr');
    tr.dataset.key = encodeURIComponent(String(p.id));
    const grant = el('td');
    if (p.grant_pr == null) grant.append(el('div', 'cdf-nm', 'Not tied to a grant yet'));
    else grant.append(el('div', 'cdf-org', String(p.grant || '')), el('div', 'cdf-nm', String(p.team || '')));
    const ms = el('td');
    const label = p.milestone != null && p.milestone !== '' ? 'M' + p.milestone + ' · #' + p.issue + ' ↗' : (p.issue ? 'Issue #' + p.issue + ' ↗' : '—');
    const a = link(label, p.issue_url, 'cdf-txsrc');
    if (p.label) a.title = String(p.label);
    ms.append(a);
    if (safeUrl(p.lighthouse_url)) {
      const proof = link('On-chain ↗', p.lighthouse_url, 'cdf-txsrc');
      proof.title = 'This payment’s coupon on Lighthouse, the on-chain record';
      ms.append(document.createTextNode(' '), proof);
    }
    // The small transfer sent first to check the grantee's wallet; it counts toward the milestone.
    if (p.test === true) ms.append(el('div', 'cdf-nm', 'Test transfer'));
    tr.append(el('td', 'cdf-date', isoDay(p.date)), grant, ms, el('td', 'cdf-num d', fmtc(Number(p.amount))));
    return tr;
  }));
  if (!rows.length) emptyRow(tbody, 4, 'No payments yet.');
  // The buttons only matter when there are more than 12 payments.
  const many = all.length > 12;
  document.querySelectorAll('#pay-more').forEach((x) => { x.hidden = !many || cdf.allPay; });
  document.querySelectorAll('#pay-less').forEach((x) => { x.hidden = !many || !cdf.allPay; });
});

document.querySelectorAll('#pay-more, #pay-less').forEach((b) => {
  // Focus moves to the partner button after a press, so a held key must not press that one too.
  b.addEventListener('keydown', (ev) => { if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) ev.preventDefault(); });
  b.addEventListener('click', () => {
    cdf.allPay = b.id === 'pay-more';
    document.querySelectorAll('#pay-more').forEach((x) => { x.hidden = cdf.allPay; });
    document.querySelectorAll('#pay-less').forEach((x) => { x.hidden = !cdf.allPay; });
    dash.draw('payments-table');
    // The pressed button is now hidden, so keyboard focus moves to its partner.
    const next = document.querySelector(cdf.allPay ? '#pay-less' : '#pay-more');
    if (next && !next.hidden) next.focus();
  });
});

dash.draw('rfp-table', (tbody) => {
  const d = dash.data('rfps');
  if (!tableReady(tbody, d, 6)) return;
  const rows = d.data.slice().sort((a, b) => Number(a.n) - Number(b.n));
  tbody.replaceChildren(...rows.map((r) => {
    const tr = el('tr');
    tr.dataset.key = encodeURIComponent(String(r.n));
    const open = Number(r.open_proposals) || 0;
    const got = Number(r.approved_grants) || 0;
    const st = el('td');
    if (got > 0) st.append(pill({ cls: 'paid', icon: '✓' }, 'Funded'));
    else if (open > 0) st.append(pill({ cls: 'approved', icon: '◷' }, 'In review'));
    else st.append(pill({ cls: 'vote', icon: '!' }, 'None open or funded'));
    // The name opens the Foundation's Proposal Lifecycle Board, filtered to this RFP's label.
    const nm = el('td', 'cdf-org');
    const go = link(String(r.name || '') + (safeUrl(r.board_url) ? ' ↗' : ''), r.board_url);
    if (r.label && safeUrl(r.board_url)) go.title = 'Proposals labelled ' + r.label + ' on the Foundation’s Proposal Lifecycle Board';
    nm.append(go);
    tr.append(el('td', 'cdf-num z', String(r.n)), nm, el('td', 'cdf-nm', String(r.area || '')),
      el('td', 'cdf-num', FMT.num(open)), el('td', 'cdf-num', FMT.num(got)), st);
    return tr;
  }));
  if (!rows.length) emptyRow(tbody, 6, 'No RFPs yet.');
});

// ---------- Per-grant ledger (the site's ledger; rows expand) ----------

function filteredGrants(rows) {
  const q = (cdf.q || '').trim().toLowerCase();
  // After a team bar click: exactly the grants that team leads. Otherwise a text search over organization and proposal.
  const byTeam = cdf.team && q === String(cdf.team).toLowerCase();
  const out = byTeam ? rows.filter((g) => g.lead_team === cdf.team)
    : q ? rows.filter((g) => (String(g.team) + ' ' + String(g.name)).toLowerCase().includes(q)) : rows.slice();
  const key = cdf.sort;
  out.sort((a, b) => {
    if (key === 'approved') return String(b.approved || '').localeCompare(String(a.approved || ''));
    if (key === 'team') return String(a.team || '').localeCompare(String(b.team || ''));
    return (Number(b[key]) || 0) - (Number(a[key]) || 0);
  });
  return out;
}

function detailRow(g, milestones, payments, msStatus, payStatus) {
  const tr = el('tr', 'cdf-detailrow');
  const td = el('td');
  td.colSpan = 8;
  const wrap = el('div', 'cdf-detailwrap');
  const meta = el('div', 'cdf-dmeta');
  const item = (label, value) => { const s = el('span', null, label + ' '); s.append(el('b', null, value)); return s; };
  meta.append(item('Approved', isoDay(g.approved)));
  if (g.term) meta.append(item('Term', String(g.term)));
  meta.append(item('Team', String(g.team || '')));
  if (g.recurring) meta.append(item('Funding', 'monthly'));
  const links = el('div', 'cdf-links');
  links.append(link('Proposal PR #' + g.pr + ' ↗', g.url, 'cdf-linkbtn cdf-primary'));
  wrap.append(meta, links);

  if (msStatus === 'error') wrap.append(el('div', 'cdf-notx', 'Milestones didn’t load.'));
  else if (milestones.length) {
    wrap.append(el('div', 'cdf-dtitle', 'Milestone issues · ' + milestones.length));
    const chips = el('div', 'cdf-mslinks');
    // In milestone order; monthly milestones that share a number follow their issue order, which is the order of the months.
    milestones.slice().sort((a, b) => (Number(a.n) || 0) - (Number(b.n) || 0) || (Number(a.issue) || 0) - (Number(b.issue) || 0)).forEach((m) => {
      const meta2 = MS[m.status] || MS.open;
      const text = (m.n != null ? 'Milestone ' + m.n : 'Monthly milestone') + (m.month ? ' · ' + m.month : '') + (m.issue ? ' · #' + m.issue : '');
      const chip = link(text, m.url, 'cdf-mslink');
      if (m.milestone) chip.title = String(m.milestone);
      chip.append(pill(meta2));
      chips.append(chip);
    });
    wrap.append(chips);
  }

  if (payStatus !== 'ok') {
    if (payStatus === 'error') wrap.append(el('div', 'cdf-notx', 'Payment history didn’t load.'));
  } else if (payments.length) {
    const head = el('div', 'cdf-dtitle', 'Payment history · ' + payments.length + (payments.length === 1 ? ' payment · ' : ' payments · '));
    head.append(el('span', 'cdf-lh', '✦ ' + payments.length + ' Lighthouse-verified on-chain'));
    wrap.append(head);
    payments.slice().sort((a, b) => (payAt(a) < payAt(b) ? -1 : payAt(a) > payAt(b) ? 1 : 0)).forEach((p) => {
      const row = el('div', 'cdf-txrow');
      const amt = el('span', 'cdf-amt');
      amt.append(mark(el('span', null, fmtc(Number(p.amount))), 'payments', 'amount', 'id=' + encodeURIComponent(p.id)), document.createTextNode(' CC'));
      const label = p.milestone != null && p.milestone !== '' ? 'M' + p.milestone + ' · #' + p.issue + ' ↗' : (p.issue ? 'Issue #' + p.issue + ' ↗' : '');
      const right = el('span');
      if (label) right.append(link(label, p.issue_url, 'cdf-txsrc'));
      if (safeUrl(p.lighthouse_url)) {
        const proof = link('On-chain ↗', p.lighthouse_url, 'cdf-txsrc');
        proof.title = 'This payment’s coupon on Lighthouse, the on-chain record';
        right.append(document.createTextNode(' '), proof);
      }
      const lab = el('span', 'cdf-txlabel', String(p.label || ''));
      if (p.label) lab.title = String(p.label);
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

dash.draw('ledger', (tbody) => {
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
    const isOpen = cdf.open.has(key);
    const tr = el('tr', 'cdf-grow');
    tr.dataset.key = encodeURIComponent(key);
    tr.tabIndex = 0;
    tr.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    const toggle = () => {
      if (cdf.open.has(key)) cdf.open.delete(key); else cdf.open.add(key);
      cdf.refocus = key;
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
    pr.addEventListener('click', (ev) => ev.stopPropagation());
    prCell.append(pr);
    const paid = Number(g.paid) || 0;
    const share = Number(g.paid_share) || 0;
    const pct = el('td', 'cdf-pctcell');
    const bar = el('div', 'cdf-minibar');
    const fill = el('span');
    fill.style.width = Math.min(100, share * 100) + '%';
    bar.append(fill);
    pct.append(el('span', 'cdf-lbl', FMT.pct(share) + ' paid'), bar);
    const waiting = Number(g.milestones_waiting) || 0;
    tr.append(
      first,
      prCell,
      el('td', 'cdf-nm cdf-date', isoDay(g.approved)),
      el('td', 'cdf-num c', fmtc(Number(g.committed))),
      el('td', paid ? 'cdf-num d' : 'cdf-num z', fmtc(paid)),
      el('td', 'cdf-num r', fmtc(Number(g.remaining))),
      pct,
      el('td', waiting ? 'cdf-num r' : 'cdf-num z', FMT.num(waiting)),
    );
    out.push(tr);
    if (isOpen) out.push(detailRow(g, msBy.get(key) || [], payBy.get(key) || [], md.status, pd.status));
  });
  tbody.replaceChildren(...out);
  if (!rows.length) emptyRow(tbody, 8, d.data.length ? 'No organization or proposal matches that search.' : 'No grants yet.');
  // A row that was just opened or closed keeps keyboard focus through the redraw.
  if (cdf.refocus != null) {
    const k = encodeURIComponent(cdf.refocus);
    cdf.refocus = null;
    const back = [...tbody.querySelectorAll('tr.cdf-grow')].find((x) => x.dataset.key === k);
    if (back) back.focus({ preventScroll: true });
  }
});

dash.draw('grants-count', (node) => {
  const d = dash.data('grants');
  if (d.status !== 'ok') { node.textContent = '—'; return; }
  const n = filteredGrants(d.data).length;
  node.textContent = n === d.data.length ? d.data.length + ' grants' : 'Showing ' + n + ' of ' + d.data.length + ' grants';
});

document.querySelectorAll('#ledger-search').forEach((inp) => {
  inp.value = cdf.q; // after a rerun the box is new: it shows the search that is kept
  inp.addEventListener('input', () => {
    cdf.q = inp.value;
    cdf.team = null; // typing goes back to a text search
    dash.draw('ledger');
    dash.draw('grants-count');
  });
});

document.querySelectorAll('#ledger-sort').forEach((sel) => {
  sel.value = cdf.sort;
  sel.addEventListener('change', () => {
    cdf.sort = sel.value;
    dash.draw('ledger');
  });
});

// ---------- Votes (the site's Votes tab) ----------

const VOTE = {
  in_progress: { label: 'In progress', cls: 'vote', icon: '⚖', order: 0 },
  passed: { label: 'Passed', cls: 'paid', icon: '✓', order: 1 },
  failed: { label: 'Did not pass', cls: 'failed', icon: '✕', order: 2 },
};
const VOTE_KIND = { proposal: 'Proposal', milestone: 'Milestone', issue: 'Vote' };

// As on the site: votes in progress first, then passed, then not passed; the newest issue or PR first in each.
function filteredVotes(rows) {
  const q = (cdf.vq || '').trim().toLowerCase();
  const num = /^#?\d+$/.test(q) ? q.replace(/^#/, '') : ''; // an issue or PR number, with or without '#'
  const rank = (v) => (VOTE[v.status] ? VOTE[v.status].order : 3);
  return rows.filter((v) => (cdf.vstatus === 'all' || v.status === cdf.vstatus)
      && (cdf.vkind === 'all' || v.kind === cdf.vkind)
      && (!q || String(v.title || '').toLowerCase().includes(q) || (num !== '' && (String(v.number) === num || String(v.pr) === num))))
    .sort((a, b) => rank(a) - rank(b) || (Number(b.number) || 0) - (Number(a.number) || 0));
}

// Who cast a vote's counted votes, then who voted without a binding vote, as GitVote lists them.
const logins = (s) => String(s || '').split(', ').filter(Boolean).map((u) => '@' + u);
const voterList = (binding, other) => [...logins(binding), ...logins(other).map((u) => u + ' (non-binding)')];

// The votes table's tooltip sits on its panel, outside the scrolling table, so nothing clips it.
const voteTips = new WeakMap();
function voteTip(box) {
  if (!voteTips.has(box)) {
    const tip = makeTip(box);
    voteTips.set(box, tip);
    box.querySelectorAll('.cdf-table-wrap').forEach((w) => w.addEventListener('scroll', () => tip.hide(), { passive: true }));
  }
  return voteTips.get(box);
}

dash.draw('votes-table', (tbody) => {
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
    const tr = el('tr');
    tr.dataset.key = encodeURIComponent(String(v.id));
    const st = VOTE[v.status] || { label: String(v.status || ''), cls: 'open', icon: '○' };

    // What was voted on: its type, its title (opens the issue or PR the vote is held on) and where it sits.
    const what = el('td', 'cdf-vote');
    const head = el('div');
    head.append(el('span', 'cdf-kind', VOTE_KIND[v.kind] || 'Vote'),
      link(String(v.title || '') + (safeUrl(v.url) ? ' ↗' : ''), v.url, 'cdf-vtitle'));
    let ref = v.kind === 'milestone' && v.milestone != null
      ? 'Milestone ' + v.milestone + ' · PR #' + v.pr + ' · issue #' + v.number
      : v.pr != null ? 'PR #' + v.pr : 'Issue #' + v.number;
    // One row per issue or PR, showing its latest vote; earlier votes on it are named.
    if (Number(v.round) > 1) ref += ' · latest of ' + v.round + ' votes' + (v.earlier ? ' (earlier: ' + v.earlier + ')' : '');
    what.append(head, el('div', 'cdf-nm', ref));

    const res = el('td', 'cdf-vres');
    res.append(pill(st, st.label));

    // GitVote posts no tally while a vote is open, so an open vote without one shows when it closes.
    const favor = el('td', 'cdf-tallycell');
    const closes = v.status === 'in_progress' && v.closes_by ? 'closes by ' + isoDay(v.closes_by) : '';
    const th = Number(v.threshold_pct) || 51;
    const needs = 'needs ' + th.toFixed(0) + '%';
    if (v.status === 'in_progress' && v.votes_for == null && !Number(v.favor_pct) && !Number(v.against_pct)) {
      favor.append(el('div', 'cdf-vopen', 'Voting open'), el('div', 'cdf-nm', [closes, needs].filter(Boolean).join(' · ')));
    } else {
      const f = Number(v.favor_pct) || 0;
      const share = el('span', 'cdf-lbl');
      share.append(mark(el('span', null, d3.format('.2~f')(f)), 'votes', 'favor_pct', 'id=' + encodeURIComponent(String(v.id))),
        document.createTextNode('% in favour'));
      favor.append(share);
      const tally = el('div', 'cdf-tally');
      tally.setAttribute('role', 'img');
      tally.setAttribute('aria-label', f.toFixed(0) + '% in favour, ' + th.toFixed(0) + '% needed to pass');
      tally.title = th.toFixed(0) + '% needed to pass';
      const bar = el('div', 'cdf-minibar');
      const fill = el('span');
      fill.style.width = Math.max(0, Math.min(100, f)) + '%';
      bar.append(fill);
      const tick = el('i', 'cdf-thresh');
      tick.style.left = Math.max(0, Math.min(100, th)) + '%';
      tally.append(bar, tick);
      favor.append(tally);
      const sub = [v.eligible != null ? 'of ' + FMT.num(Number(v.eligible)) + ' eligible' : '', needs, closes].filter(Boolean).join(' · ');
      favor.append(el('div', 'cdf-nm', sub));
    }

    // Counts not given yet are left off a phone's card. Hovering, tapping or focusing a count
    // names who cast those votes, once GitVote has listed them.
    const count = (x, cls, col, names, what) => {
      const td = el('td', x == null ? 'cdf-num z cdf-nil' : !Number(x) ? 'cdf-num z' : 'cdf-num ' + cls);
      if (heads[col]) td.dataset.label = heads[col];
      const text = x == null ? '—' : FMT.num(Number(x));
      if (x == null || !tip || !names || !names.length) { td.textContent = text; return td; }
      const n = el('span', null, text);
      tipTarget(d3.select(n), tip, () => text + ' ' + what, () => names);
      n.classList.add('cdf-who');
      td.append(n);
      return td;
    };
    const date = el('td', 'cdf-date');
    if (heads[7]) date.dataset.label = heads[7];
    const when = link(isoDay(v.date), v.comment_url);
    if (safeUrl(v.comment_url)) when.title = 'GitVote’s latest comment on this vote';
    date.append(when);
    tr.append(what, res, favor,
      count(v.votes_for, 'd', 3, voterList(v.voters_for, v.nonbinding_for), 'in favour'),
      count(v.votes_against, 'x', 4, voterList(v.voters_against, v.nonbinding_against), 'against'),
      count(v.votes_abstain, 'v', 5, voterList(v.voters_abstain, v.nonbinding_abstain), 'abstaining'),
      count(v.not_voted, 'z', 6), date);
    return tr;
  }));
  if (!rows.length) emptyRow(tbody, 8, d.data.length ? 'No votes match.' : 'No votes yet.');
});

dash.draw('votes-count', (node) => {
  const d = dash.data('votes');
  if (d.status !== 'ok' || !Array.isArray(d.data)) { node.textContent = '—'; return; }
  node.textContent = filteredVotes(d.data).length + ' of ' + d.data.length + ' shown';
});

const redrawVotes = () => { dash.draw('votes-table'); dash.draw('votes-count'); };
document.querySelectorAll('#votes-search').forEach((inp) => {
  inp.value = cdf.vq;
  inp.addEventListener('input', () => { cdf.vq = inp.value; redrawVotes(); });
});
document.querySelectorAll('#votes-status').forEach((sel) => {
  sel.value = cdf.vstatus;
  sel.addEventListener('change', () => { cdf.vstatus = sel.value; redrawVotes(); });
});
document.querySelectorAll('#votes-kind').forEach((sel) => {
  sel.value = cdf.vkind;
  sel.addEventListener('change', () => { cdf.vkind = sel.value; redrawVotes(); });
});

// ---------- Printing: the definitions print open ----------

// The window outlives a rerun of this script, so a rerun takes away the listeners of the run before it.
if (window.cdfPrint) {
  window.removeEventListener('beforeprint', window.cdfPrint.before);
  window.removeEventListener('afterprint', window.cdfPrint.after);
}
// Listeners an older script left on window can't be taken away, and they run first, so the details' state at print
// time may be theirs. This keeps the reader's own state instead, and its afterprint, which runs last, puts that back.
const defs = [...document.querySelectorAll('.cdf-footer details')];
const readerOpen = new Map(defs.map((x) => [x, x.open]));
let printing = false;
defs.forEach((x) => x.addEventListener('toggle', () => { if (!printing) readerOpen.set(x, x.open); }));
const beforePrint = () => { printing = true; defs.forEach((x) => { x.open = true; }); };
const afterPrint = () => {
  if (!printing) return; // either event can fire twice
  printing = false;
  defs.forEach((x) => { x.open = readerOpen.get(x); });
};
window.addEventListener('beforeprint', beforePrint);
window.addEventListener('afterprint', afterPrint);
window.cdfPrint = { before: beforePrint, after: afterPrint };
