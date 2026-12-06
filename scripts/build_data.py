#!/usr/bin/env python3
"""
build_data.py — generate data.json for the Canton Development Fund dashboard.

Everything comes from public sources except the Lighthouse payment feed,
which needs an API key:

  1. Approved grants: the proposal files under proposals/ and rfps/ in
     canton-foundation/canton-dev-fund. Each file's header table gives the
     organization, funding request, status, PR, created and approved dates,
     and the RFPs it answers. A file whose header still says Draft or
     Submitted is approved too when the pull request that added it was
     merged with the "Approved" label.
  2. Milestones: one GitHub issue per milestone. GitVote labels say whether
     its acceptance vote is open, passed or failed. A milestone with a
     minted payment is paid, whatever its labels say.
  3. Payments: Lighthouse dev-fund coupons (on-chain). A coupon minted by its
     grantee is paid. One of 100 CC or less is a test transfer: the fund
     manager checks the wallet with 10 CC and sends the rest less those 10 CC,
     so a test transfer tied to a grant is part of its payment and counts as
     paid; one tied to no grant is listed apart ("test_transfers_unlinked"). Expired,
     withdrawn or rejected coupons went back to the fund (data.json
     "closed_unpaid"); any other state is issued, not minted yet
     ("issued_not_minted"). Every coupon is counted by status (data.json
     "lighthouse"). Payouts recorded on GitHub ("Paid via ...") are checked
     against the feed (data.json "reconciliation").
  4. Proposals: every pull request that adds a proposal file, for the
     funnel (submitted, open, approved, closed) and RFP coverage.
  5. RFPs: the numbered list in 2026-2028-strategic-roadmap.md, each with
     its upstream label and a link to the project board filtered on it.

Counting rules (shown on the dashboard too):
  - Committed is each approved proposal's "Total Funding Request". Where a
    header states a base amount, the base counts; otherwise the first amount
    ("up to" amounts count in full). A monthly grant counts its rate for
    every month since it started, including the current one.
  - A payment belongs to a milestone issue: the issue where its coupon is
    linked on GitHub, else the issue where the transaction that created it
    is linked (if that transaction created several coupons, only an issue
    the coupon's reason names), else the issue its reason names. Its grant
    is that milestone's grant, else the PR the reason names. Payments that
    match no grant are reported as unmatched.

Run:
  GITHUB_TOKEN=... LIGHTHOUSE_API_KEY=... python3 scripts/build_data.py
  # No Lighthouse key (local runs): reuse the payments of an earlier build.
  GITHUB_TOKEN=... python3 scripts/build_data.py --payments-cache data.json
"""

import argparse
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

REPO = "canton-foundation/canton-dev-fund"
OWNER, NAME = REPO.split("/")
API = "https://api.github.com"
RAW = f"https://raw.githubusercontent.com/{REPO}/main/"
UA = "canton-devfund-dashboard-build"

# Lighthouse events feed: every dev-fund coupon in its latest state,
# cursor-paginated. Its `reason` string names the PR and milestone issue.
LIGHTHOUSE_EVENTS = "https://lighthouse.cantonloop.com/api/dev-fund/grants"
# A coupon's page, as the fund manager links it on GitHub: + contract id.
LIGHTHOUSE_COUPON = "https://lighthouse.cantonloop.com/dev-fund/grant/"

# The Dev Fund project board; filtered on one RFP's label it lists that
# RFP's proposals.
PROJECT_BOARD = "https://github.com/orgs/canton-foundation/projects/3/views/1"

# Short forms used in headers -> display names. Extend as grantees appear.
ORG_CANON = {
    "DA": "Digital Asset",
    "FCS": "Finoa Consensus Services",
    "IEU": "IntellectEU",
    "Obsidian": "Obsidian Systems",
    "Moonsong": "Moonsong Labs",
    "Noders": "Noders LLC",
}

# Per-PR corrections for a grant whose header can't be parsed. Any key of a
# grant can be set here, e.g. {123: {"committed": 1_000_000, "org": "X"}}.
PR_OVERRIDES = {}

MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july",
               "august", "september", "october", "november", "december"]
MONTH_ALT = "|".join(MONTH_NAMES)


def log(msg):
    sys.stderr.write(msg + "\n")


# ---- HTTP --------------------------------------------------------------------


def _request(url, headers, data=None, retries=3):
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 429, 502, 503) and attempt < retries - 1:
                reset = e.headers.get("X-RateLimit-Reset")
                wait = max(5, int(reset) - int(time.time())) if reset and e.code in (403, 429) else 10 * (attempt + 1)
                log(f"  HTTP {e.code} on {url[:80]}, retrying in {min(wait, 90)}s")
                time.sleep(min(wait, 90))
                continue
            raise
    raise RuntimeError("giving up: " + url)


def _gh_headers():
    h = {"Accept": "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28"}
    tok = os.environ.get("GITHUB_TOKEN")
    if tok:
        h["Authorization"] = "Bearer " + tok
    return h


def gh(path, params=None):
    url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
    return json.loads(_request(url, _gh_headers()))


def gh_paged(path, params=None):
    params = dict(params or {}, per_page=100)
    page = 1
    while True:
        params["page"] = page
        data = gh(path, params)
        if not data:
            return
        yield from data
        if len(data) < 100:
            return
        page += 1


def gh_graphql(query, variables):
    if not os.environ.get("GITHUB_TOKEN"):
        raise RuntimeError("GitHub GraphQL needs GITHUB_TOKEN")
    body = json.dumps({"query": query, "variables": variables}).encode()
    out = json.loads(_request(API + "/graphql", {**_gh_headers(), "Content-Type": "application/json"}, data=body))
    if out.get("errors"):
        raise RuntimeError(f"GraphQL error: {out['errors']}")
    return out["data"]


def raw_file(path):
    return _request(RAW + urllib.parse.quote(path), {"User-Agent": UA}).decode("utf-8", "replace")


# ---- Text helpers --------------------------------------------------------------

CC_RE = re.compile(r"(\d[\d,]*(?:\.\d+)?)\s*(?:CC|Canton\s*Coin)\b", re.I)
DATE_RE = re.compile(r"\b(20\d\d-\d\d-\d\d)\b")


def plain(s):
    """Text for the dashboard: no HTML tags, angle brackets or double quotes.
    Names and labels come from upstream text their authors can edit (PR and
    issue titles), and the site puts some of them into its HTML."""
    s = re.sub(r"<[^>]*>", " ", s or "")
    return re.sub(r"\s+", " ", re.sub(r"[<>]", "", s).replace('"', "'")).strip()


def clean_md(s):
    """Markdown cell -> plain text: links keep their text, emphasis goes."""
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s or "")
    s = s.replace("**", "").replace("`", "").replace("\\", "")
    return plain(s)


def to_num(s):
    try:
        return float(s.replace(",", ""))
    except (TypeError, ValueError):
        return None


def first_date(s):
    m = DATE_RE.search(s or "")
    return m.group(1) if m else ""


def lead_org(org):
    """'Digital Asset and Obsidian Systems' -> 'Digital Asset'."""
    lead = re.split(r"\s+(?:and|&|\+)\s+|,|\s*\(|\s+in partnership", org or "")[0].strip()
    lead = re.sub(r",?\s+(?:Inc|Ltd)\.?$", "", lead).strip()
    return ORG_CANON.get(lead, lead) or "(unspecified)"


def canon_org(org):
    org = clean_md(org)
    return ORG_CANON.get(org, org)


# ---- Approved grants (proposal files) -----------------------------------------

ROW_RE = re.compile(r"^\|\s*\**\s*([^|*]+?)\s*\**\s*\|\s*([^|]*?)\s*\|\s*$")


def parse_header(body):
    """Header table of a proposal -> {lowercased field: raw value}.
    Handles `| **Status** | Approved |`, `| Status | Approved |` and the
    older inline `**Status:** Approved`."""
    fields = {}
    for line in body.split("\n")[:60]:
        m = ROW_RE.match(line.strip())
        if not m:
            continue
        key = m.group(1).strip().lower()
        if set(key) <= set("-: ") or key == "field":
            continue
        fields.setdefault(key, m.group(2).strip())
    for key in ("status", "organization", "org", "author", "approved", "created",
                "total funding request", "project duration", "pr", "rfp"):
        if not fields.get(key):
            m = re.search(r"\*\*\s*" + re.escape(key) + r"\s*:\s*\*\*\s*(.+)", body, re.I)
            if m:
                fields[key] = m.group(1).strip()
    return fields


def hfield(fields, *names):
    for n in names:
        if fields.get(n):
            return fields[n]
    return ""


def month_start(text):
    """'Ongoing (monthly from March 2026)' -> date(2026, 3, 1)."""
    m = re.search(r"from\s+(" + MONTH_ALT + r")\s+(20\d\d)", text or "", re.I)
    return date(int(m.group(2)), MONTH_NAMES.index(m.group(1).lower()) + 1, 1) if m else None


def months_through(start, today):
    return max((today.year - start.year) * 12 + today.month - start.month + 1, 0)


TERM_RE = re.compile(r"initial\s+(?:term\s+of\s+)?(\d{1,2})[\s-]*months?", re.I)


def parse_committed(text, duration, approved, today, body=""):
    """Funding-request text -> (committed CC, basis, recurring or None)."""
    t = clean_md(text)
    amounts = [to_num(m.group(1)) for m in CC_RE.finditer(t)]
    amounts = [a for a in amounts if a]
    if not amounts:
        return None, "", None
    if re.search(r"per\s+month|/\s*month|monthly", t, re.I):
        rate = amounts[0]
        term = TERM_RE.search(duration or "") or TERM_RE.search(clean_md(body))
        if term:  # a fixed initial term is committed in full
            n = int(term.group(1))
            return rate * n, f"{rate:,.0f} CC a month, initial {n}-month term", \
                {"rate": rate, "start": approved[:7] + "-01" if approved else None, "term": n}
        start = month_start(duration) or (date.fromisoformat(approved).replace(day=1) if approved else None)
        if not start:
            return rate, "monthly rate; start month not stated", {"rate": rate, "start": None}
        n = months_through(start, today)
        return rate * n, f"{rate:,.0f} CC a month for {n} months since {start:%B %Y}", \
            {"rate": rate, "start": start.isoformat()}
    m = re.search(r"(\d[\d,]*(?:\.\d+)?)\s*CC\s*base", t, re.I) or \
        re.search(r"base\D{0,12}(\d[\d,]*(?:\.\d+)?)\s*CC", t, re.I)
    if m:
        return to_num(m.group(1)), "base amount", None
    basis = "up to" if re.match(r"\s*up\s+to", t, re.I) else "as requested"
    return amounts[0], basis, None


def legacy_committed(body):
    """Older files without a funding row: labelled funding line or the sum of
    a milestone table."""
    m = re.search(r"(?:Total\s+)?Funding\s+Request(?:ed)?\W{0,8}([\d,]{5,}(?:\.\d+)?)\s*CC", body, re.I)
    if m:
        return to_num(m.group(1))
    ms = re.findall(r"(?:^|\n)[|\s]*(?:Milestone\s*\d+|M\d+)\b[^\n]*?([\d,]{5,})\s*CC", body, re.I)
    total = sum(to_num(x) or 0 for x in ms)
    return total or None


MS_TABLE_RE = re.compile(r"(?:Milestone|M)\s*(\d+)\b[^\n]*?(\d[\d,]{3,}(?:\.\d+)?)\s*(?:CC|Canton\s*Coin)", re.I)

# A milestone table row: its first cell is "Milestone 2", "M2" or a bare "2"
# ("2", "2 – Title", "2. Title"), and it states an amount: "444,000 CC" or an
# explicit "0 CC", "No separate payment" (0), or a bare number under a header
# that says CC ("| Milestone | Amount (CC) |").
TABLE_SEP_CELL_RE = re.compile(r":?-{2,}:?")
MS_CELL_RE = re.compile(r"(?:Milestone|M)\s*(\d{1,2})\b|(\d{1,2})(?=\s*(?:$|[-–—:.)](?:\s|$)))", re.I)
CELL_CC_RE = re.compile(r"(\d[\d,]{3,}(?:\.\d+)?|(?<![\w.,])0)\s*(?:CC|Canton\s*Coin)", re.I)
CELL_BARE_RE = re.compile(r"(?:up\s*to\s+)?(\d[\d,]{3,}(?:\.\d+)?|0)", re.I)
CELL_NO_PAYMENT_RE = re.compile(r"no\s+(?:separate\s+)?payment\b", re.I)


def table_amounts(text):
    """[(milestone number, CC)] from the milestone rows of markdown tables, in order."""
    out, header, prev = [], [], None
    for line in (text or "").split("\n"):
        s = line.strip()
        if not s.startswith("|"):
            header, prev = [], None
            continue
        cells = [clean_md(c) for c in s.strip("|").split("|")]
        if any(cells) and all(TABLE_SEP_CELL_RE.fullmatch(c) for c in cells if c):
            header = prev or []  # the row above a separator is the header
            continue
        prev = cells
        m = MS_CELL_RE.match(cells[0])
        if not m:
            continue
        amt = None
        for i, cell in enumerate([cells[0][m.end():].strip()] + cells[1:]):
            ccs = [to_num(x) for x in CELL_CC_RE.findall(cell)]
            bare = CELL_BARE_RE.fullmatch(cell)
            if ccs:  # "0 CC + audit funding (200,000 CC)" is 200,000
                amt = next((x for x in ccs if x), 0.0)
            elif CELL_NO_PAYMENT_RE.match(cell):
                amt = 0.0
            elif bare and 0 < i < len(header) and re.search(r"\bCC\b", header[i]):
                amt = to_num(bare.group(1))
            if amt is not None:
                out.append((int(m.group(1) or m.group(2)), amt))
                break
    return out


def milestone_amounts(body):
    """{milestone number: CC} from a proposal's milestone schedule: its
    milestone table rows (table_amounts) first, then "Milestone N ... X CC"
    lines for the numbers no row gives. A table row wins because prose can
    name a milestone next to another amount ("maintenance from Milestone 2
    is ... 300,000 CC a quarter", "M3 acceleration bonus ... 273,000")."""
    out = {}
    for n, amt in table_amounts(body):
        out.setdefault(n, amt)
    for m in MS_TABLE_RE.finditer(body or ""):
        n, amt = int(m.group(1)), to_num(m.group(2))
        if amt and n not in out:
            out[n] = amt
    return out


def file_title(path):
    """'proposals/2026-03-DA-token-standard-v2.md' -> 'Token Standard V2'."""
    name = os.path.basename(path)
    name = re.sub(r"\.md$", "", name).strip()
    name = re.sub(r"^\d{4}\s*-\s*\d{2}\s*-?\s*", "", name)
    name = re.sub(r"^(?:RFP|rfp)[-_ ]?[\d-]+[-_ ]", "", name)
    name = re.sub(r"^[A-Za-z]{2,14}-", "", name, count=1)
    words = re.sub(r"[-_]+", " ", name).split()
    keep_upper = {"da", "sdk", "pqs", "bft", "oss", "ui", "ux", "api", "sv", "vm", "dex", "cip", "iss",
                  "lms", "dpm", "ai", "eu", "cc", "rfp", "rwa", "defi", "tee", "tta", "brv", "dar", "zk"}
    out = []
    for w in words:
        lw = w.lower()
        out.append(w.upper() if lw in keep_upper else ("V" + lw[1:] if re.fullmatch(r"v\d+", lw) else w[:1].upper() + w[1:]))
    return plain(" ".join(out))[:80]


def pr_title_name(title):
    """'Proposal: Rust SDK for Canton Network' -> 'Rust SDK for Canton Network'.
    Empty when the title describes the PR rather than the project."""
    t = plain(title).strip(" -–—")
    if not t or re.match(r"(?:Add|Added|Adding|Update|Updated|Create|Created)\b", t, re.I) or ".md" in t:
        return ""
    t = re.sub(r"^(?:Development\s+Fund\s+|Funding\s+)?Proposal(?:\s+by\s+[^:]+)?\s*:\s*", "", t, flags=re.I)
    t = re.sub(r"^Development\s+Fund\s+Proposal\s+(?:for\s+)?", "", t, flags=re.I)
    t = re.sub(r"^Proposing\s+", "", t, flags=re.I)
    t = re.sub(r"\s*\(RFP[\s-]*\d+\)\s*$", "", t, flags=re.I)
    t = re.sub(r"\s+proposal\s*$", "", t, flags=re.I).strip(" -–—:")
    if len(t) > 80 and re.search(r"\s[-–—]\s", t):
        t = re.split(r"\s[-–—]\s", t)[0]
    return (t[:1].upper() + t[1:]) if len(t) >= 3 else ""


def is_proposal_path(path):
    if not re.match(r"^(proposals|rfps)/.+\.md$", path):
        return False
    base = os.path.basename(path).lower()
    return not (base == "readme.md" or base.startswith("_") or base.endswith("_evidence.md"))


def grant_record(path, body, f, pr, approved, today):
    """One approved grant from its proposal file (`f` is the parsed header)."""
    created = first_date(hfield(f, "created"))
    duration = clean_md(hfield(f, "project duration", "duration"))
    funding = hfield(f, "total funding request", "funding request", "total funding", "grant amount")
    committed, basis, recurring = parse_committed(funding, duration, approved, today, body)
    if committed is None:
        committed, basis = legacy_committed(body), "from the proposal body"
    org = canon_org(hfield(f, "organization", "org", "author"))
    rfps = sorted({int(x) for x in re.findall(r"RFP\s*[-#]?\s*0*(\d{1,2})\b", clean_md(hfield(f, "rfp", "rfp / roadmap area")), re.I)})
    g = {
        "pr": pr,
        "name": file_title(path),
        "org": org or "(unspecified)",
        "lead_org": lead_org(org),
        "approved": approved,
        "created": created,
        "status": "Approved",
        "committed": committed or 0.0,
        "committed_basis": basis,
        "funding_text": clean_md(funding),
        "per_month": bool(recurring),
        "recurring": recurring,
        "duration": duration,
        "rfps": rfps,
        "file": path,
        "url": f"https://github.com/{REPO}/pull/{pr}",
        "_ms_amounts": milestone_amounts(body),
    }
    g.update(PR_OVERRIDES.get(pr, {}))
    return g


def load_grants(today):
    """-> (approved grants by PR, draft files, folded PR aliases,
    {draft path: (header, body)} for the merged-with-Approved rule)."""
    tree = gh(f"/repos/{REPO}/git/trees/main", {"recursive": "1"})
    paths = sorted(t["path"] for t in tree.get("tree", []) if t["type"] == "blob" and is_proposal_path(t["path"]))
    log(f"  {len(paths)} proposal files")
    grants, drafts, draft_docs = {}, [], {}
    for path in paths:
        body = raw_file(path)
        f = parse_header(body)
        status = clean_md(hfield(f, "status"))
        prm = re.search(r"#\s*(\d+)", hfield(f, "pr")) or re.search(r"/pull/(\d+)", body)
        if "approv" not in status.lower():
            drafts.append({"file": path, "status": status or "(none)"})
            draft_docs[path] = (f, body)
            continue
        if not prm:
            log(f"  ! approved but no PR: {path}")
            continue
        pr = int(prm.group(1))
        g = grant_record(path, body, f, pr, first_date(hfield(f, "approved")), today)
        if pr in grants:
            # Two files for one grant (e.g. a revised copy): keep the one with
            # a parsed amount and the later approval date.
            old = grants[pr]
            if (g["committed"], g["approved"]) <= (old["committed"], old["approved"]):
                old.setdefault("other_files", []).append(path)
                continue
            g["other_files"] = old.get("other_files", []) + [old["file"]]
        grants[pr] = g
    # An older copy of a grant under another PR number: no amount of its own,
    # same lead organization and approval date as a grant that has one.
    aliases = {}
    for pr, g in list(grants.items()):
        if g["committed"]:
            continue
        twin = next((o for o in grants.values() if o is not g and o["committed"]
                     and o["lead_org"] == g["lead_org"] and o["approved"] == g["approved"]), None)
        if twin:
            twin.setdefault("other_files", []).append(g["file"])
            aliases[pr] = twin["pr"]
            del grants[pr]
            log(f"  #{pr} folded into #{twin['pr']} (same grant, no amount of its own)")
    return grants, drafts, aliases, draft_docs


# ---- Payments (Lighthouse) ----------------------------------------------------

# References in a Lighthouse `reason`. Formats vary ("PR97", "PR 407", "PR-50",
# ".../pull/97", "Issue436", ".../issues/436", or an issue title with "#187"),
# so nothing here may be required for a payment to count.
LH_PR_RE = re.compile(r"(?:\bPR|\bpull\s+request|/pull/)\s*[-#:]?\s*(\d+)", re.I)
LH_ISSUE_URL_RE = re.compile(r"/issues/(\d+)")
LH_ISSUE_RE = re.compile(r"\bIssue\s*[-#:]?\s*(\d+)", re.I)
LH_HASH_RE = re.compile(r"(?<![\w/])#(\d{1,5})\b")  # a PR or an issue: resolved against the repo later
LH_MS_RE = re.compile(r"Milestone\s*(\d+)", re.I)

# A minted coupon of this many CC or less is a test transfer, whatever its
# reason says (some real payouts have "Test for" in their reason). It is paid
# when it is tied to a grant, as the first part of that grant's payment.
LH_TEST_MAX_CC = 100
# Coupon states that end without a mint (the amount goes back to the fund).
# "minted" is paid; a state in neither is issued, not minted yet.
LH_CLOSED_UNPAID = {"expired", "withdrawn", "rejected", "cancelled", "canceled", "failed"}
LH_MAX_PAGES = 300


def fetch_lighthouse_events():
    """Every event in the feed. Any page that fails, repeats or ends the
    pagination oddly stops the build: a partial feed must never be published
    as the paid total."""
    api_key = os.environ.get("LIGHTHOUSE_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("LIGHTHOUSE_API_KEY is not set. Locally, pass --payments-cache data.json.")
    headers = {"User-Agent": UA, "Accept": "application/json",
               "Authorization": api_key if api_key.lower().startswith("bearer ") else "Bearer " + api_key}
    events, seen, cursor, pages = [], set(), None, 0
    while True:
        if pages >= LH_MAX_PAGES:
            raise RuntimeError(f"Lighthouse: more than {LH_MAX_PAGES} pages; raise LH_MAX_PAGES rather than truncate.")
        url = LIGHTHOUSE_EVENTS + "?limit=100" + (f"&cursor_id={urllib.parse.quote(str(cursor))}" if cursor else "")
        data = json.loads(_request(url, headers))
        batch = data.get("events") or []
        pg = data.get("pagination") or {}
        pages += 1
        new = [e for e in batch if e.get("event_id") not in seen]
        if batch and not new:
            raise RuntimeError(f"Lighthouse: page {pages} only repeats earlier events; the cursor is not advancing.")
        seen.update(e.get("event_id") for e in new)
        events.extend(new)
        if not pg.get("has_next"):
            break
        cursor = pg.get("next_cursor_id")
        if not batch or not cursor:
            raise RuntimeError(f"Lighthouse: page {pages} says has_next but has no events or no next_cursor_id.")
    log(f"  Lighthouse: {len(events)} events over {pages} pages")
    return events, pages


def hex_id(v):
    v = str(v or "").strip().lower()
    return v if re.fullmatch(r"[0-9a-f]{20,}", v) else None


def parse_lighthouse_event(ev):
    """One Lighthouse coupon -> a record with its kind. No event is dropped
    here; the caller counts every kind:
      minted  minted by the grantee, more than 100 CC: paid
      test    minted, 100 CC or less: a test transfer, paid when it is tied
              to a grant (the first part of that payment), else listed apart
      closed  expired, withdrawn or rejected: never paid, back in the fund
      issued  any other state: issued by the fund manager, not minted yet
              (or a state this script does not know: see lighthouse.by_status)
    The reason's references are kept raw; attribute_coupons() resolves them."""
    reason = ev.get("reason", "") or ""
    status = (ev.get("status") or "").strip().lower()
    amt = to_num(str(ev.get("amount", 0))) or 0.0
    if status in LH_CLOSED_UNPAID:
        kind = "closed"
    elif status != "minted":
        kind = "issued"
    elif amt <= LH_TEST_MAX_CC:
        kind = "test"
    else:
        kind = "minted"
    prm = LH_PR_RE.search(reason)
    im = LH_ISSUE_URL_RE.search(reason) or LH_ISSUE_RE.search(reason)
    msm = LH_MS_RE.search(reason)
    hash_refs = [int(x) for x in LH_HASH_RE.findall(reason)]
    return {
        "kind": kind,
        "status": status or "(none)",
        "event_id": ev.get("event_id"),
        # Ledger ids are hex; anything else is not trusted into a link.
        "contract_id": hex_id(ev.get("contract_id")),
        "update_id": hex_id(ev.get("update_id")),
        "event_time": ev.get("event_time") or "",
        "pr_ref": int(prm.group(1)) if prm else None,
        "reason_issue": int(im.group(1)) if im else None,
        "hash_refs": hash_refs,
        # Every issue number the reason names, to pick among issues that link the coupon.
        "named": sorted({int(x) for x in LH_ISSUE_URL_RE.findall(reason) + LH_ISSUE_RE.findall(reason)} | set(hash_refs)),
        "ms": int(msm.group(1)) if msm else None,
        "amt": amt,
        "test": amt <= LH_TEST_MAX_CC,
        "date": (ev.get("event_time") or "")[:10],  # the mint (or last state) time, not a comment date
        "reason": reason[:240],
    }


def cached_coupons(d):
    """The coupons of an earlier data.json, parsed again as feed events."""
    if "payments" in d:
        rows = [dict(p, status=p.get("status") or "minted") for p in d["payments"]]
        rows += [p for p in (d.get("closed_unpaid") or []) + (d.get("issued_not_minted") or [])
                 + (d.get("test_transfers_unlinked") or []) if p.get("status")]
    else:  # data.json from the earlier generator
        rows = [{"pr_ref": g["pr"], "issue": t.get("issue"), "ms": t.get("ms"), "amt": t["amt"],
                 "date": t.get("date", ""), "status": "minted"} for g in d.get("grants", []) for t in g.get("tx", [])]
    recs = []
    for p in rows:
        r = parse_lighthouse_event({
            "event_id": p.get("event_id"), "contract_id": p.get("contract_id"), "update_id": p.get("update_id"),
            "status": p["status"], "amount": p.get("amt"), "reason": p.get("reason") or "",
            "event_time": p.get("event_time") or p.get("date") or ""})
        # An older build kept its parse but not always the reason behind it.
        for k, old in (("pr_ref", "pr_ref"), ("ms", "ms"), ("reason_issue", "issue")):
            if r[k] is None and p.get(old) is not None:
                r[k] = p[old]
        recs.append(r)
    return recs


def load_payments(cache_path):
    """-> (every coupon as a record with its kind, when Lighthouse was read,
    feed diagnostics)."""
    if cache_path:
        d = json.load(open(cache_path))
        recs = cached_coupons(d)
        kinds = Counter(r["kind"] for r in recs)
        log(f"  {kinds['minted']} payments and {kinds['test']} test transfers from cache {cache_path} "
            f"(generated {d.get('generated_at')})")
        # A data.json written before test transfers were kept as rows lists them
        # in its Lighthouse counts only, so they cannot be read back from it;
        # one from the earlier generator has paid rows only.
        counted = (((d.get("lighthouse") or {}).get("by_kind") or {}).get("test") or {}).get("n") or 0
        if "payments" not in d:
            log("  ! this cache predates the Lighthouse rows: test transfers and unpaid coupons cannot be read "
                "back from it, so paid comes out short. Build with LIGHTHOUSE_API_KEY for full figures.")
        elif counted > kinds["test"]:
            log(f"  ! this cache holds {kinds['test']} of the {counted} test transfers Lighthouse had: the "
                "missing ones are left out of paid. Build with LIGHTHOUSE_API_KEY for full figures.")
        elif not d.get("lighthouse"):
            # Every live build records its Lighthouse counts; a file without
            # them was built from an older cache and may be missing payments.
            log("  ! this cache has no Lighthouse counts to check it against: paid may come out short. "
                "Build with LIGHTHOUSE_API_KEY for full figures.")
        return recs, d.get("payments_fetched_at") or d.get("generated_at"), d.get("lighthouse")
    events, pages = fetch_lighthouse_events()
    recs = [parse_lighthouse_event(e) for e in events]
    diag = {"events": len(events), "pages": pages, "by_kind": {}, "by_status": {}}
    for r in recs:
        for key, val in (("by_kind", r["kind"]), ("by_status", r["status"])):
            b = diag[key].setdefault(val, {"n": 0, "amt": 0.0})
            b["n"] += 1
            b["amt"] = round(b["amt"] + r["amt"], 2)
    log("  Lighthouse events by status: " + "; ".join(
        f"{k}: {v['n']} ({v['amt']:,.0f} CC)" for k, v in sorted(diag["by_status"].items())))
    log("  by kind: " + "; ".join(f"{k}: {v['n']} ({v['amt']:,.0f} CC)" for k, v in sorted(diag["by_kind"].items())))
    if not any(r["kind"] == "minted" for r in recs):
        raise RuntimeError("Lighthouse returned no minted payments; refusing to build with zero disbursements.")
    return recs, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), diag


# data.json fields of a payment, and of a coupon that was not paid.
PAYMENT_KEYS = ("pr_ref", "issue", "ms", "amt", "date", "reason", "grant", "contract_id", "update_id", "status",
                "test", "event_time", "lighthouse_url", "comment_url", "attributed_by")
UNPAID_KEYS = ("date", "amt", "status", "test", "issue", "grant", "pr_ref", "ms", "reason", "contract_id", "update_id",
               "event_time", "lighthouse_url", "comment_url", "attributed_by")


def coupon_out(p, keys):
    """A coupon record for data.json, with a link to its Lighthouse page."""
    p["lighthouse_url"] = LIGHTHOUSE_COUPON + p["contract_id"] if p.get("contract_id") else None
    return {k: p.get(k) for k in keys}


# ---- Lighthouse links on GitHub ----------------------------------------------------

# The fund manager records each payout on its milestone issue by linking the
# coupon ("Paid via https://lighthouse.cantonloop.com/dev-fund/grant/<contract
# id>") or, for the first payouts, the transaction that created it ("March
# payment complete via https://lighthouse.cantonloop.com/transactions/<update id>").
PAID_COMMENT_RE = re.compile(r"\b(?:paid|payment\s+(?:sent|complete|made)|full\s+payment)\b", re.I)
LH_LINK_RE = re.compile(r"https?://lighthouse\.(?:cantonloop\.com|xyz)/(dev-fund/grant|transactions)/([0-9a-f]{20,})", re.I)


def load_comments():
    """Every comment on the upstream repo's issues and pull requests."""
    return list(gh_paged(f"/repos/{REPO}/issues/comments"))


def comment_number(c):
    return int(c["issue_url"].rsplit("/", 1)[-1])


def lighthouse_links(comments, pr_numbers):
    """Lighthouse links in issue comments, whatever the wording, oldest first:
    ({contract id: [link]}, {update id: [link]}), each link a dict of issue,
    date and comment url. Pull request threads are left out: a payout is
    recorded on its milestone issue, and a PR thread only quotes links."""
    coupons, txs = defaultdict(list), defaultdict(list)
    for c in sorted(comments, key=lambda c: (c.get("created_at") or "", c.get("id") or 0)):
        n = comment_number(c)
        if n in pr_numbers:
            continue
        for kind, ident in LH_LINK_RE.findall(c.get("body") or ""):
            (coupons if kind.lower() == "dev-fund/grant" else txs)[ident.lower()].append(
                {"issue": n, "date": (c.get("created_at") or "")[:10], "url": c.get("html_url")})
    return coupons, txs


def paid_comments(comments):
    """{issue number: [payout comments]}. Test transfers, expiries and notes
    are skipped. Used only to check the feed, never as an amount."""
    out = defaultdict(list)
    for c in comments:
        body = c.get("body") or ""
        links = LH_LINK_RE.findall(body)
        if not links or not PAID_COMMENT_RE.search(body):
            continue
        first = body.strip().split("\n", 1)[0]
        if re.search(r"\btest\b", first, re.I) and not re.search(r"\bpaid\b", first, re.I):
            continue  # "Test transfer sent via ..." / "Test sent and claimed via ..."
        out[comment_number(c)].append({"date": (c.get("created_at") or "")[:10], "url": c.get("html_url"),
                                       "author": (c.get("user") or {}).get("login", ""),
                                       "links": [f"{k}/{i}" for k, i in links]})
    return out


# An issue that is not a milestone (an amendment, a monthly issue whose title
# names no month) can still name its grant: "#269" or "PR 50" or a trailing
# "... Open Source 50" in its title, "Amends: #444" or a PR link in its body.
ISSUE_TITLE_GRANT_RES = (
    re.compile(r"(?<![\w/])#\s*(\d{1,5})\b"),
    re.compile(r"\bPR\s*[-#:]?\s*(\d{1,5})\b", re.I),
    re.compile(r"/pull/(\d+)"),
)
ISSUE_TITLE_TAIL_RE = re.compile(r"(\S+)\s+(\d{1,4})\s*$")
NOT_A_PR_WORD_RE = re.compile(r"(?:milestones?|m|phase|part|tranche|month|week|step|stage|version|v|q[1-4]?|\W*)", re.I)
ISSUE_AMENDS_RE = re.compile(r"\bAmends\W{0,8}#?\s*(\d{1,5})\b", re.I)


def grant_named_by_issue(n, other_issues, resolve):
    """The one grant a non-milestone issue names, else None."""
    if n not in other_issues:
        return None
    title, body = other_issues[n]
    refs = [int(x) for rx in ISSUE_TITLE_GRANT_RES for x in rx.findall(title)]
    tail = ISSUE_TITLE_TAIL_RE.search(title)  # "... Open Source 50", not "... Milestone 10"
    if tail and not NOT_A_PR_WORD_RE.fullmatch(tail.group(1)):
        refs.append(int(tail.group(2)))
    refs += [int(x) for x in ISSUE_AMENDS_RE.findall(body)] + [int(x) for x in BODY_PR_RE.findall(body)]
    named = {resolve(r) for r in refs} - {None}
    return named.pop() if len(named) == 1 else None


def attribute_coupons(recs, coupon_links, tx_links, issue_to_pr, resolve, issue_grant, update_sizes=None,
                      report=True):
    """Each coupon -> its milestone issue and grant. The issue, in this order:
      comment      the issue whose comments link the coupon itself
                   (/dev-fund/grant/<contract id>): the fund manager's record;
      transaction  the issue whose comments link the transaction that created
                   it (/transactions/<update id>). One transaction can create
                   coupons for several milestones, so when it holds more than
                   one coupon (`update_sizes`: coupons per update id in the
                   feed) only a linking issue the coupon's reason names counts;
      reason       the issue URL, "Issue n" or "#n" (a known milestone issue)
                   in the coupon's reason, as before.
    Where several issues link one coupon or transaction, the one the reason
    names wins. The grant is the issue's milestone grant, else the PR the
    reason names ("PR n", or a "#n" that is a PR), else the grant a
    non-milestone issue names. Returns (count by rule, coupons whose GitHub
    record and reason disagree)."""
    if update_sizes is None:
        update_sizes = Counter(p["update_id"] for p in recs if p.get("update_id"))
    by_rule, disagree = Counter(), []
    for p in recs:
        r_issue, pr_ref = p["reason_issue"], p["pr_ref"]
        for n in p["hash_refs"]:  # a bare "#n" is an issue or a PR: one number sequence
            if r_issue is None and n in issue_to_pr:
                r_issue = n
            elif pr_ref is None and resolve(n):
                pr_ref = n
        issue, via, links = None, None, []
        for rule, ident, table in (("comment", p.get("contract_id"), coupon_links),
                                   ("transaction", p.get("update_id"), tx_links)):
            links = table.get(ident, []) if ident else []
            cands = list(dict.fromkeys(l["issue"] for l in links))
            named = [n for n in cands if n in p["named"]]
            if rule == "transaction" and update_sizes.get(ident, 0) > 1:
                cands = named  # a batch: the link names the transaction, not this coupon
            if len(cands) == 1:
                issue = cands[0]
            elif len(named) == 1:
                issue = named[0]
            elif cands and rule == "comment":
                issue = cands[0]  # linked on several issues, none named: the first record
                if report:
                    log(f"  ! coupon {p['contract_id'][:16]}... linked on issues {cands}, its reason names "
                        f"none of them: #{issue}")
            if issue:
                via = rule
                break
        if issue is None:
            issue, links = r_issue, []
            via = "reason" if (r_issue or pr_ref) else None
        grant = issue_to_pr.get(issue) if issue else None
        if grant is None and pr_ref:
            grant = resolve(pr_ref)
        if grant is None and issue:
            grant = issue_grant(issue)
        p.update(issue=issue, pr_ref=pr_ref, grant=grant, attributed_by=via,
                 comment_url=next((l["url"] for l in links if l["issue"] == issue), None))
        by_rule[via or "none"] += 1
        if via in ("comment", "transaction"):
            r_grant = (issue_to_pr.get(r_issue) if r_issue else None) or (resolve(pr_ref) if pr_ref else None)
            if (r_issue and r_issue != issue) or (r_grant and grant and r_grant != grant):
                disagree.append({"contract_id": p.get("contract_id"), "amt": p["amt"], "date": p["date"],
                                 "status": p["status"], "via": via, "issue": issue, "grant": grant,
                                 "reason_issue": r_issue, "reason_grant": r_grant, "reason": p["reason"][:160]})
                if report:
                    log(f"  ! {p['date']} {p['amt']:,.0f} CC: linked on #{issue} (grant {grant}) but its reason "
                        f"names #{r_issue} (grant {r_grant}); keeping #{issue}")
    return by_rule, disagree


# ---- Milestone issues ----------------------------------------------------------

TITLE_RE = re.compile(r"#\s*(\d+)\s*[-–—:]?\s*Mileston?e?\s*(\d+)", re.I)
TITLE_NOHASH_RE = re.compile(r"\b(\d{1,4})\s*[-–—:]?\s*Mileston?e?\s*(\d+)", re.I)
# A month, with its year when the title gives one ("- March 2027").
TITLE_MONTH_RE = re.compile(r"\b(\d{1,4})\s*[-–—:]?\s*(" + MONTH_ALT + r")(?:\s+(20\d\d))?\b", re.I)
TITLE_SUFFIX_MONTH_RE = re.compile(r"[-–—(]\s*(" + MONTH_ALT + r")(?:\s+(20\d\d))?\s*\)?\s*$", re.I)
FUNDING_LINE_RE = re.compile(r"(?:^|\n)[\s*_>#-]*Funding[\s*_]*:?[\s*_]*(\d[\d,]*(?:\.\d+)?)\s*CC", re.I)
# A bot tracking issue ("PR #1000 — Milestone 1: ...") and its parent, which
# names the proposal file: "Parent: #1293" -> "Proposal: `proposals/....md`".
PARENT_ISSUE_RE = re.compile(r"^\s*Parent:\s*#(\d+)", re.I | re.M)
TRACKED_FILE_RE = re.compile(r"^\s*Proposal:\s*`([^`\n]+)`", re.I | re.M)


BODY_PR_RE = re.compile(r"(?:Proposal|PR)\W{0,20}https://github\.com/" + re.escape(REPO) + r"/pull/(\d+)", re.I)
TITLE_MS_RE = re.compile(r"\bMileston?e?\s*(\d+)", re.I)

# Milestone issues whose title names the wrong PR and whose body links none.
# Title text -> the grant's PR.
TITLE_GRANT_FIXES = {
    "Go SDKs and Python DAZL Contributions for Canton": 38,  # titles say #39, an unrelated proposal
}


def parse_milestone_title(title, body, resolve, year="", parent_grant=None):
    """Issue -> (grant pr, milestone number, month) or None. `resolve` maps a
    PR number to the grant it belongs to (or None). A month reads "March
    2027": the year in the title, else `year` (the year the issue was opened).
    `parent_grant` is the grant whose file a bot tracking issue's parent names,
    used when the title's PR (an edit of several files) resolves to none."""
    def month_of(name, y):
        return f"{name.capitalize()} {y or year}".strip()
    sm = TITLE_SUFFIX_MONTH_RE.search(title)
    month = month_of(sm.group(1), sm.group(2)) if sm else ""
    for rx in (TITLE_RE, TITLE_NOHASH_RE):
        m = rx.search(title)
        if m and resolve(int(m.group(1))):
            return resolve(int(m.group(1))), int(m.group(2)), month
    m = TITLE_MONTH_RE.search(title)  # "Maintenance of Daml Open Source 49 April", "... #48 - March 2027"
    if m and resolve(int(m.group(1))):
        return resolve(int(m.group(1))), None, month_of(m.group(2), m.group(3))
    n = TITLE_MS_RE.search(title)
    if not n:
        return None
    for text, pr in TITLE_GRANT_FIXES.items():
        if text.lower() in title.lower():
            return pr, int(n.group(1)), month
    b = BODY_PR_RE.search(body or "")  # "Proposal: https://github.com/.../pull/444"
    if b and resolve(int(b.group(1))):
        return resolve(int(b.group(1))), int(n.group(1)), month
    if parent_grant:  # "PR #1000 — Milestone 1: ..." with "Parent: #1293"
        return parent_grant, int(n.group(1)), month
    return None


def month_order(month):
    """'March 2027' -> (2027, 3), to sort months by date; '' -> (0, 0)."""
    m = re.match(r"(" + MONTH_ALT + r")\s*(\d{4})?", month or "", re.I)
    return (int(m.group(2) or 0), MONTH_NAMES.index(m.group(1).lower()) + 1) if m else (0, 0)


def issue_amount(body, n=None):
    """A milestone issue's own amount: its "Funding: X CC" line, else the row
    of its milestone table numbered n (else the first milestone row)."""
    m = FUNDING_LINE_RE.search(body or "")
    if m:
        return to_num(m.group(1))
    rows = table_amounts(body)
    return next((amt for k, amt in rows if k == n), rows[0][1] if rows else None)


def load_milestones(grants, resolve, file_grant=None):
    """-> (milestone issues, {other issue: (title, body)}). The other issues
    are kept for payments recorded on them (see grant_named_by_issue).
    `file_grant` maps a proposal file to its grant, for bot tracking issues."""
    issues = [i for i in gh_paged(f"/repos/{REPO}/issues", {"state": "all"}) if "pull_request" not in i]
    tracked = {}  # proposal-tracking issue -> the grant of the file it tracks
    for issue in issues:
        fm = TRACKED_FILE_RE.search(issue.get("body") or "")
        if fm and "proposal-tracking" in {l["name"].lower() for l in issue.get("labels", [])}:
            tracked[issue["number"]] = (file_grant or {}).get(fm.group(1).strip())
    found, others = [], {}
    for issue in issues:
        labels = {l["name"].lower() for l in issue.get("labels", [])}
        title = issue.get("title") or ""
        if "proposal-tracking" in labels:
            others[issue["number"]] = (title, issue.get("body") or "")
            continue
        pm = PARENT_ISSUE_RE.search(issue.get("body") or "")
        parsed = parse_milestone_title(title, issue.get("body"), resolve, (issue.get("created_at") or "")[:4],
                                       tracked.get(int(pm.group(1))) if pm else None)
        if not parsed:
            others[issue["number"]] = (title, issue.get("body") or "")
            continue
        pr, n, month = parsed
        heading = re.search(r"Mileston?e?\s*\d+\s*[:\-–—]?\s*(.+)$", title, re.I)
        ms_title = plain(TITLE_SUFFIX_MONTH_RE.sub("", heading.group(1))).strip(" -–—:_*") if heading else ""
        while ms_title.endswith(")") and ms_title.count(")") > ms_title.count("("):
            ms_title = ms_title[:-1].rstrip()
        amount = issue_amount(issue.get("body"), n)
        if amount is None and n is not None:
            amount = grants[pr]["_ms_amounts"].get(n)
        if amount is None and grants[pr].get("recurring"):
            amount = grants[pr]["recurring"]["rate"]
        vote = ("open" if "gitvote/open" in labels else "passed" if "gitvote/passed" in labels
                else "failed" if "gitvote/failed" in labels else "")
        label = "Milestone " + str(n) if n is not None else "Monthly milestone"
        if ms_title:
            label += ": " + ms_title
        if month:
            label += f" ({month})"
        found.append({
            "pr": pr, "n": n, "month": month, "issue": issue["number"], "url": issue.get("html_url"),
            "state": issue.get("state", ""), "vote": vote, "ms_title": ms_title, "label": label[:140],
            "amount": amount, "created": (issue.get("created_at") or "")[:10],
        })
    return found, others


# ---- Proposal pull requests ------------------------------------------------------

PR_QUERY = """
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state createdAt mergedAt closedAt
        author { login }
        labels(first: 30) { nodes { name } }
        files(first: 40) { nodes { path changeType } }
      }
    }
  }
}"""


def load_pull_requests():
    prs, after = [], None
    while True:
        data = gh_graphql(PR_QUERY, {"owner": OWNER, "name": NAME, "after": after})["repository"]["pullRequests"]
        for n in data["nodes"]:
            files = n["files"]["nodes"]
            prs.append({
                "number": n["number"], "title": n["title"], "state": n["state"],
                "created": (n["createdAt"] or "")[:10], "merged": (n["mergedAt"] or "")[:10],
                "merged_at": n["mergedAt"] or "",
                "author": (n.get("author") or {}).get("login") or "",
                "labels": [l["name"] for l in n["labels"]["nodes"]],
                "adds_proposal": any(f["changeType"] == "ADDED" and is_proposal_path(f["path"]) for f in files),
                "proposal_files": sorted({f["path"] for f in files if is_proposal_path(f["path"])}),
                "added_files": sorted({f["path"] for f in files if f["changeType"] == "ADDED" and is_proposal_path(f["path"])}),
                # New names only (GraphQL has no old name); any path, as a rename can drop ".md".
                "renamed_files": sorted({f["path"] for f in files if f["changeType"] == "RENAMED"}),
            })
        if not data["pageInfo"]["hasNextPage"]:
            return prs
        after = data["pageInfo"]["endCursor"]


def is_amendment(p):
    return "amendment" in [l.lower() for l in p["labels"]] or p["title"].lower().startswith("[amendment]")


# A header status never updated after approval (a later "Withdrawn" or
# "Rejected" is not overridden by the merge label).
HEADER_PENDING_RE = re.compile(r"draft|submitted|review|pending|proposed", re.I)


def previous_name(path, prs):
    """The name a file had before a merged pull request renamed it to `path`
    (from the REST API: GraphQL lists only the new name), or None."""
    for p in sorted((p for p in prs if p["state"] == "MERGED" and path in p["renamed_files"]),
                    key=lambda p: p["merged_at"], reverse=True):
        for f in gh_paged(f"/repos/{REPO}/pulls/{p['number']}/files"):
            if f.get("filename") == path and f.get("previous_filename"):
                return f["previous_filename"]
    return None


def merged_approved_grants(prs, grants, aliases, drafts, draft_docs, today):
    """Approved grants whose file header still says Draft or Submitted: the
    pull request that ADDED the file was merged with the "Approved" label.
    A PR that only modifies files (an amendment or an edit) never adds a
    grant here, nor does a PR labelled or titled as an amendment. The amount
    comes from the file header as for any grant. -> {pr: grant}; the files
    leave `drafts`."""
    added_by = {path for p in prs for path in p["added_files"]}
    # A draft may sit under a later name: follow its renames back to the
    # path a pull request added.
    origin = {}
    for path in draft_docs:
        cur, hops = path, 0
        while cur and cur not in added_by and hops < 10:
            cur, hops = previous_name(cur, prs), hops + 1
        if cur in added_by:
            origin[cur] = path
    taken = {f for g in grants.values() for f in [g["file"]] + g.get("other_files", [])}
    new = {}
    # Latest merge first: when a path was added twice (added, reverted,
    # added again), the file in the tree comes from the last one.
    for p in sorted(prs, key=lambda p: p["merged_at"], reverse=True):
        if (p["state"] != "MERGED" or not p["added_files"] or p["number"] in grants or p["number"] in aliases
                or "approved" not in {l.lower() for l in p["labels"]}):
            continue
        if is_amendment(p):
            log(f"  #{p['number']} merged with the Approved label but is an amendment: no new grant")
            continue
        for path in p["added_files"]:
            cur = origin.get(path)
            if not cur or cur in taken:
                continue
            f, body = draft_docs[cur]
            status = clean_md(hfield(f, "status")) or "(none)"
            if status != "(none)" and not HEADER_PENDING_RE.search(status):
                log(f"  #{p['number']} merged with the Approved label, but {cur} says {status!r}: not counted")
                continue
            g = grant_record(cur, body, f, p["number"], first_date(hfield(f, "approved")) or p["merged"], today)
            g.update(approved_by="merged with Approved label", header_status=status)
            new[p["number"]] = g
            taken.add(cur)
            log(f"  #{p['number']} approved by merge on {p['merged']} (Approved label; header says {status}): "
                f"{cur}{' (renamed from ' + path + ')' if cur != path else ''}, {g['committed']:,.0f} CC")
            break
    claimed = {g["file"] for g in new.values()}
    drafts[:] = [d for d in drafts if d["file"] not in claimed]
    return new


# ---- RFPs ------------------------------------------------------------------------


def load_rfps():
    """The numbered RFP list in the roadmap, under one '###' heading per area."""
    text = raw_file("2026-2028-strategic-roadmap.md")
    section = text.split("## Requests for Proposals", 1)[-1]
    out, area = [], None
    for line in section.split("\n"):
        if line.startswith("## "):
            break
        h = re.match(r"^###\s+(.+?)\s*$", line)
        if h:
            area = clean_md(h.group(1))
            continue
        m = re.match(r"^(\d+)\.\s+(.+?)\s*$", line)
        if m and area:
            out.append({"n": int(m.group(1)), "name": clean_md(m.group(2)), "area": area})
    # Labels (rfp-15:...) and proposal headers ("RFP 15") use the roadmap's own numbers.
    # Markdown lets a list repeat "1." on every line or restart it under each heading:
    # if most numbers repeat, number by order instead. Otherwise keep the roadmap's
    # numbers and skip a stray line whose number is 0 or already taken, so one bad
    # line cannot shift every later RFP onto its neighbour's label.
    nums = [r["n"] for r in out]
    if out and len(set(nums)) < 0.8 * len(nums):
        log("  ! the roadmap's RFP numbers mostly repeat; numbering RFPs by their order instead")
        for i, r in enumerate(out):
            r["n"] = i + 1
        return out
    kept, seen = [], set()
    for r in out:
        if r["n"] < 1 or r["n"] in seen:
            log(f"  ! skipping roadmap line {r['n']}. {r['name']!r}: its number is 0 or already taken")
            continue
        seen.add(r["n"])
        kept.append(r)
    return kept


RFP_LABEL_RE = re.compile(r"^rfp-0*(\d+)(?::|$)", re.I)  # "rfp-15:training-documentation"


def load_rfp_labels():
    """{RFP number: its label on the upstream repo}."""
    out = {}
    for lab in gh_paged(f"/repos/{REPO}/labels"):
        m = RFP_LABEL_RE.match(lab.get("name") or "")
        if not m:
            continue
        n = int(m.group(1))
        if n in out:
            log(f"  ! two labels for RFP {n}: {out[n]!r} and {lab['name']!r}; keeping the first")
            continue
        out[n] = lab["name"]
    return out


def board_url(label):
    """The project board filtered on one label."""
    q = "label:" + (f'"{label}"' if re.search(r"\s", label) else label)  # GitHub quotes names with spaces
    return PROJECT_BOARD + "?filterQuery=" + urllib.parse.quote(q, safe="")


def label_fits(label, name):
    """Does the label's slug ("training-documentation") share a word with the RFP's name?"""
    slug = label.split(":", 1)[1] if ":" in label else ""
    words = [w for w in re.split(r"[-_\s]+", slug) if len(w) >= 3]
    return not words or any(w[:4].lower() in name.lower() for w in words)


# ---- Assembly ---------------------------------------------------------------------


def quarter(d):
    return f"Q{(int(d[5:7]) - 1) // 3 + 1} {d[:4]}"


def build(payments_cache=None):
    now = datetime.now(timezone.utc)
    today = now.date()

    log("Approved grants from proposal files...")
    grants, drafts, aliases, draft_docs = load_grants(today)
    folded = set(aliases)
    log(f"  {len(grants)} approved grants, {sum(g['committed'] for g in grants.values()):,.0f} CC committed")

    log("Payments...")
    coupons, payments_at, lh_diag = load_payments(payments_cache)
    tests = [p for p in coupons if p["kind"] == "test"]        # minted, 100 CC or less
    closed = [p for p in coupons if p["kind"] == "closed"]     # expired, withdrawn, rejected: back in the fund
    issued = [p for p in coupons if p["kind"] == "issued"]     # issued, not minted yet

    log("GitHub comments (payout records)...")
    comments = load_comments()
    gh_paid = paid_comments(comments)

    log("Pull requests...")
    prs = load_pull_requests()
    pr_by_num = {p["number"]: p for p in prs}

    # Approved by merge: the header still says Draft or Submitted, but the
    # PR that added the file was merged with the "Approved" label.
    by_merge = merged_approved_grants(prs, grants, aliases, drafts, draft_docs, today)
    if by_merge:
        grants.update(by_merge)
        log(f"  {len(grants)} approved grants with {len(by_merge)} approved by merge, "
            f"{sum(g['committed'] for g in grants.values()):,.0f} CC committed")

    # A later PR that edits exactly one grant's file (an update or amendment)
    # stands for that grant: milestone issues and payments sometimes name it.
    file_owner = {f: g["pr"] for g in grants.values() for f in [g["file"]] + g.get("other_files", [])}
    for p in prs:
        owners = {file_owner[f] for f in p["proposal_files"] if f in file_owner}
        if len(owners) == 1 and p["number"] not in grants and not p["adds_proposal"]:
            aliases.setdefault(p["number"], owners.pop())

    def resolve(pr):
        return pr if pr in grants else aliases.get(pr)

    log("Milestone issues...")
    found, other_issues = load_milestones(grants, resolve, file_owner)

    log("RFPs from the roadmap and their labels...")
    rfp_list = load_rfps()
    rfp_labels = load_rfp_labels()

    # -- Coupons -> milestone issues and grants: the issue where the coupon
    #    (or the transaction that created it) is linked on GitHub, else the
    #    issue or PR its reason names. See attribute_coupons().
    issue_to_pr = {m["issue"]: m["pr"] for m in found}
    coupon_links, tx_links = lighthouse_links(comments, set(pr_by_num))

    def issue_grant(n):
        return grant_named_by_issue(n, other_issues, resolve)
    log("Payments -> milestone issues...")
    update_sizes = Counter(p["update_id"] for p in coupons if p.get("update_id"))  # coupons per transaction
    attribute_coupons(coupons, coupon_links, tx_links, issue_to_pr, resolve, issue_grant, update_sizes,
                      report=False)
    # A test transfer tied to a grant is the first part of that grant's payment:
    # the fund manager checks the wallet with 10 CC, then sends the rest less
    # those 10 CC (10 + 699,990 for a 700,000 CC milestone). So it counts as
    # paid. One tied to no grant (a check of the fund's own setup) is listed
    # apart and not paid.
    payments = [p for p in coupons if p["kind"] == "minted" or (p["kind"] == "test" and p["grant"])]
    tests_unlinked = [p for p in tests if not p["grant"]]
    # The same attribution again over the payments alone (it gives the same
    # result), so the counts and warnings cover exactly what is paid.
    by_rule, disagreements = attribute_coupons(payments, coupon_links, tx_links, issue_to_pr, resolve, issue_grant,
                                               update_sizes)
    log("  payments by rule: " + ", ".join(f"{k} {v}" for k, v in sorted(by_rule.items())) +
        f"; {len(disagreements)} where the GitHub link and the reason disagree")
    for p in tests_unlinked:
        log(f"  test transfer tied to no grant, not counted as paid: {p['date']} {p['amt']:,.2f} CC "
            f"{p['reason'][:80]!r}")
    for p in payments:
        if not p["grant"]:
            log(f"  ! no grant for {p['date']} {p['amt']:,.0f} CC (issue {p['issue']}): {p['reason'][:100]!r}")
    paid_issues = defaultdict(float)
    for p in payments:
        if p["grant"] and p.get("issue"):
            paid_issues[p["issue"]] += p["amt"]
    # Only a real payment makes a milestone paid: a test transfer can come a day
    # before the rest of the payment.
    main_paid_issues = {p["issue"] for p in payments if p["grant"] and p.get("issue") and p["kind"] == "minted"}

    # -- Cross-check: payouts recorded on GitHub ("Paid via <link>") whose
    #    issue has no minted payment. Amounts are the milestone's scheduled
    #    amount, an estimate only (tranches and amendments pay less).
    minted_issues = {p["issue"] for p in payments if p.get("issue") and p["kind"] == "minted"}
    issued_issues = {p["issue"] for p in issued if p.get("issue")}
    by_coupon = {p["contract_id"]: p for p in coupons if p.get("contract_id")}
    by_update = defaultdict(list)
    for p in coupons:
        if p.get("update_id"):
            by_update[p["update_id"]].append(p)
    ms_amount = {m["issue"]: m["amount"] for m in found}
    missing = []
    for n, recs in sorted(gh_paid.items(), key=lambda kv: kv[1][0]["date"]):
        if n in minted_issues:
            continue
        states = set()
        for rec in recs:
            for link in rec["links"]:
                ident = link.rsplit("/", 1)[-1].lower()
                if link.startswith("transactions/"):
                    hits = by_update.get(ident, [])
                else:
                    hits = [by_coupon[ident]] if ident in by_coupon else []
                for h in hits:
                    states.add(f"minted, paid to #{h['issue']}" if h["kind"] == "minted" else
                               "test transfer" if h["kind"] == "test" else h["status"])
        in_feed = "issued, not minted" if n in issued_issues else "; ".join(sorted(states)) or "not found"
        missing.append({"issue": n, "grant": issue_to_pr.get(n), "date": recs[0]["date"],
                        "amount_scheduled": ms_amount.get(n), "in_feed": in_feed,
                        "comment": recs[0]["url"], "links": recs[0]["links"]})
    if missing:
        log(f"  ! {len(missing)} payouts recorded on GitHub have no minted payment in the feed "
            f"(~{sum(m['amount_scheduled'] or 0 for m in missing):,.0f} CC scheduled): "
            + ", ".join(f"#{m['issue']} ({m['in_feed']})" for m in missing))

    # -- Milestones: one per (grant, number, month); prefer the issue that
    #    carries a payment, then a vote, then the earliest. An issue with a
    #    payment or a vote of its own is never dropped: a second paid or voted
    #    issue for one milestone (a tranche) is its own row, so every paid
    #    issue and every vote shows. Only copies with neither are dropped.
    def rank(m):
        return (m["issue"] not in paid_issues, not m["vote"], m["created"], m["issue"])
    milestones, dupes = {}, []
    for m in sorted(found, key=rank):
        key = (m["pr"], m["n"], m["month"], m["ms_title"] if m["n"] is None else "")
        if key in milestones:
            if m["issue"] not in paid_issues and not m["vote"]:
                dupes.append(m["issue"])
                continue
            key += (m["issue"],)
        milestones[key] = m
    for m in milestones.values():
        m["paid"] = round(paid_issues.get(m["issue"], 0.0), 2)
        m["status"] = ("paid" if m["issue"] in main_paid_issues else "voting" if m["vote"] == "open"
                       else "accepted" if m["vote"] == "passed"
                       else "failed" if m["vote"] == "failed" else "closed" if m["state"] == "closed" else "open")

    # -- Per-grant figures
    ms_by_pr = defaultdict(list)
    for m in milestones.values():
        ms_by_pr[m["pr"]].append(m)
    pay_by_pr = defaultdict(list)
    for p in payments:
        if p["grant"]:
            pay_by_pr[p["grant"]].append(p)

    for pr, g in grants.items():
        g.pop("_ms_amounts", None)
        ms = sorted(ms_by_pr.get(pr, []),
                    key=lambda m: (m["n"] if m["n"] is not None else 99, month_order(m["month"]), m["issue"]))
        g["milestones"] = [{**{k: m[k] for k in ("n", "issue", "url", "state", "ms_title", "month", "label", "amount", "paid", "status", "vote")},
                            "paid_flag": m["status"] == "paid"} for m in ms]
        for m in g["milestones"]:
            m["paid"], m["paid_cc"] = m.pop("paid_flag"), m["paid"]
        txs = []
        # In mint order: a test transfer comes before the payment it checks the wallet for.
        for p in sorted(pay_by_pr.get(pr, []), key=lambda x: (x["date"], x.get("event_time") or "")):
            msr = next((m for m in ms if m["issue"] == p.get("issue")), None)
            url = f"https://github.com/{REPO}/issues/{p['issue']}" if p.get("issue") else None
            label = msr["label"] if msr else (f"Milestone {p['ms']}" if p.get("ms") else "On-chain payment")
            txs.append({"amt": p["amt"], "date": p["date"], "url": url, "src": "lighthouse", "issue": p.get("issue"),
                        "issue_url": url, "ms": p.get("ms") or (msr["n"] if msr else None),
                        "ms_title": msr["ms_title"] if msr else "",
                        "test": p["kind"] == "test",
                        "label": f"Test transfer · {label}" if p["kind"] == "test" else label,
                        "lighthouse_url": LIGHTHOUSE_COUPON + p["contract_id"] if p.get("contract_id") else None,
                        "comment_url": p.get("comment_url")})
        g["tx"], g["ntx"] = txs, len(txs)
        g["disbursed"] = sum(t["amt"] for t in txs)
        g["remaining"] = max(g["committed"] - g["disbursed"], 0)
        g["pct"] = round(g["disbursed"] / g["committed"] * 100, 1) if g["committed"] else 0
        g["has_lighthouse"] = bool(txs)
        # Where the unpaid part of the grant stands, by milestone state.
        # Allocated in this order and capped at the committed amount, so the
        # parts add up to committed (plus anything paid above it).
        b, rest = {"paid": g["disbursed"]}, g["committed"] - g["disbursed"]
        for st in ("accepted", "voting", "failed"):
            want = sum(max((m["amount"] or 0) - (m["paid"] or 0), 0) for m in ms if m["status"] == st)
            b[st] = min(want, max(rest, 0.0))
            rest -= b[st]
        b["not_yet"] = max(rest, 0.0)
        b["paid_over_committed"] = max(g["disbursed"] - g["committed"], 0.0)
        g["budget"] = {k: round(v, 2) for k, v in b.items()}
        g["labels"] = pr_by_num.get(pr, {}).get("labels", [])
        g["pr_title"] = pr_by_num.get(pr, {}).get("title", "")
        g["name"] = pr_title_name(g["pr_title"]) or g["name"]
        g["rfps"] = sorted(set(g["rfps"]) | {int(x) for l in g["labels"] for x in re.findall(r"^rfp-0*(\d+)", l)})

    glist = sorted(grants.values(), key=lambda g: -g["committed"])
    unmatched = [p for p in payments if not p["grant"]]
    total_comm = sum(g["committed"] for g in glist)
    total_paid = sum(p["amt"] for p in payments)
    matched_paid = total_paid - sum(p["amt"] for p in unmatched)

    # -- Budget: committed split by milestone state
    budget = {k: round(sum(g["budget"][k] for g in glist), 2)
              for k in ("paid", "accepted", "voting", "failed", "not_yet", "paid_over_committed")}
    ms_all = [m for g in glist for m in g["milestones"]]
    ms_counts = Counter(m["status"] for m in ms_all)
    ms_unknown_amt = Counter(m["status"] for m in ms_all
                             if m["status"] in ("accepted", "voting", "failed") and m["amount"] is None)
    linked = sum(p["amt"] for p in payments if p.get("issue") in issue_to_pr)

    # -- Proposal funnel. A proposal is a PR that adds a proposal file
    #    (amendments and edits only modify one), plus every approved grant.
    grant_prs = set(grants)
    proposal_prs = {p["number"]: p for p in prs
                    if p["adds_proposal"] and "amendment" not in [l.lower() for l in p["labels"]]
                    and not p["title"].lower().startswith("[amendment]")}
    for pr in grant_prs:
        if pr in pr_by_num:
            proposal_prs.setdefault(pr, pr_by_num[pr])
    for pr in folded:  # an older copy of an approved grant, not a separate proposal
        proposal_prs.pop(pr, None)
    # Merged as a draft or submission: still in review, not closed.
    pending_files = {d["file"] for d in drafts}
    in_review = {n for n, p in proposal_prs.items() if n not in grant_prs and
                 (p["state"] == "OPEN" or set(p["proposal_files"]) & pending_files)}
    stale_cut = (today - timedelta(days=90)).isoformat()
    open_prs = [proposal_prs[n] for n in sorted(in_review)]
    days = defaultdict(list)
    for g in glist:
        start = g["created"] or pr_by_num.get(g["pr"], {}).get("created", "")
        if start and g["approved"] and g["approved"] >= start:
            days[quarter(g["approved"])].append((date.fromisoformat(g["approved"]) - date.fromisoformat(start)).days)
    q_order = sorted(days, key=lambda q: (q[3:], q[:2]))
    proposals = {
        "submitted": len(set(proposal_prs) | grant_prs),
        "people": len({p["author"] for p in proposal_prs.values() if p["author"]}),
        "approved": len(grant_prs),
        "open": len(open_prs),
        "open_over_90_days": sum(1 for p in open_prs if p["created"] and p["created"] < stale_cut),
        "closed_unfunded": sum(1 for n in proposal_prs if n not in grant_prs and n not in in_review),
        "median_days_to_approval": [[q, round(statistics.median(days[q])), len(days[q])] for q in q_order],
        "median_days_all": round(statistics.median([d for v in days.values() for d in v])) if days else None,
    }

    # -- RFP coverage: open proposals by label, approved grants by label or header
    rfps = []
    for r in rfp_list:
        tag = f"rfp-{r['n']:02d}"
        o = sorted(p["number"] for p in open_prs if any(l.lower().startswith(tag + ":") or l.lower() == tag for l in p["labels"]))
        a = {g["pr"] for g in glist if r["n"] in g["rfps"]}
        named = re.fullmatch(r"Dev Fund PR (\d+)", r["name"])  # an RFP the roadmap names by a grant's PR
        if named and int(named.group(1)) in grants:
            a.add(int(named.group(1)))
            if r["n"] not in grants[int(named.group(1))]["rfps"]:
                grants[int(named.group(1))]["rfps"].append(r["n"])
            r["name"] = grants[int(named.group(1))]["name"]
        a = sorted(a)
        label = rfp_labels.get(r["n"])
        if not label:
            log(f"  ! no label for RFP {r['n']} ({r['name']})")
        elif not label_fits(label, r["name"]):
            log(f"  ! RFP {r['n']} label {label!r} does not look like its name {r['name']!r}")
        rfps.append({**r, "open": len(o), "approved": len(a), "open_prs": o, "grants": a,
                     "label": label, "board_url": board_url(label) if label else None})

    # -- Teams
    first_grant = {}
    for g in sorted(glist, key=lambda g: g["approved"] or "9999"):
        first_grant.setdefault(g["lead_org"], g["approved"])
    grants_per_team = Counter(g["lead_org"] for g in glist)
    by_org = defaultdict(lambda: {"committed": 0.0, "disbursed": 0.0, "grants": 0})
    for g in glist:
        o = by_org[g["lead_org"]]
        o["committed"] += g["committed"]
        o["disbursed"] += g["disbursed"]
        o["grants"] += 1
    org_rows = sorted(({"org": k, **v} for k, v in by_org.items()), key=lambda x: -x["committed"])
    months, d = [], date(2026, 2, 1)
    while d <= today:
        nxt = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
        end = min(nxt - timedelta(days=1), today)
        months.append([end.isoformat(), sum(1 for v in first_grant.values() if v and v <= end.isoformat())])
        d = nxt

    # -- Timeline: cumulative committed (recurring grants month by month) and paid
    approvals = sorted(g["approved"] for g in glist if g["approved"])
    timeline = []
    if approvals:
        d = date.fromisoformat(approvals[0]) - timedelta(days=date.fromisoformat(approvals[0]).weekday())
        while True:
            iso = min(d, today).isoformat()
            c = 0.0
            for g in glist:
                if g["recurring"] and g["recurring"].get("start") and not g["recurring"].get("term"):
                    start = date.fromisoformat(g["recurring"]["start"])
                    c += g["recurring"]["rate"] * months_through(start, min(d, today)) if min(d, today) >= start else 0
                elif g["approved"] and g["approved"] <= iso:
                    c += g["committed"]
            paid = sum(p["amt"] for p in payments if p["date"] and p["date"] <= iso)
            timeline.append([iso, round(c), round(paid)])
            if d >= today:
                break
            d = min(d + timedelta(days=7), today)

    by_month = defaultdict(float)
    for p in payments:
        if p["date"]:
            by_month[p["date"][:7]] += p["amt"]

    return {
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "payments_fetched_at": payments_at,
        "source": f"https://github.com/{REPO}",
        "disbursement_source": "https://lighthouse.cantonloop.com/dev-fund",
        # Accrued and available need the fund balance from Lighthouse; not in the pipeline yet.
        "fund": {"accrued": None, "available": None},
        "summary": {
            "committed": total_comm, "paid": total_paid, "paid_matched": matched_paid,
            "paid_unmatched": total_paid - matched_paid, "remaining": max(total_comm - matched_paid, 0),
            "grants": len(glist), "milestones": len(ms_all), "teams": len(first_grant),
            "teams_repeat": sum(1 for v in grants_per_team.values() if v > 1),
            "payments": len(payments), "payments_linked_share": round(linked / total_paid, 4) if total_paid else None,
            "recurring_grants": sum(1 for g in glist if g["recurring"]),
            # Minted is paid, with test transfers (100 CC or less) only when they
            # are tied to a grant. Issued coupons are released by the fund
            # manager but not minted by the grantee yet; expired, withdrawn or
            # rejected ones went back to the fund. Both are shown apart, never
            # in paid; so are test transfers tied to no grant.
            "issued_not_minted": round(sum(p["amt"] for p in issued), 2),
            "issued_not_minted_n": len(issued),
            "closed_unpaid": round(sum(p["amt"] for p in closed), 2),
            "closed_unpaid_n": len(closed),
            "test_transfers_paid": round(sum(p["amt"] for p in payments if p["kind"] == "test"), 2),
            "test_transfers_paid_n": sum(1 for p in payments if p["kind"] == "test"),
            "test_transfers_unlinked": round(sum(p["amt"] for p in tests_unlinked), 2),
            "test_transfers_unlinked_n": len(tests_unlinked),
            "github_payouts_missing_from_feed": len(missing),
        },
        "budget": budget,
        "milestone_status": {"counts": dict(ms_counts), "unknown_amounts": dict(ms_unknown_amt),
                             "duplicates_ignored": len(dupes)},
        "proposals": proposals,
        "rfps": rfps,
        "teams": {"over_time": months, "first_grant": first_grant},
        "timeline": timeline,
        "drafts": drafts,
        "payments": [coupon_out(p, PAYMENT_KEYS) for p in payments],
        # Every Lighthouse event counted by kind and status, so a filter or a
        # new status can never hide payments silently.
        "lighthouse": lh_diag,
        # How each payment found its milestone issue (attribute_coupons), and
        # the payments whose GitHub link and reason name different issues.
        "attribution": {"by_rule": dict(by_rule), "disagreements": disagreements},
        "closed_unpaid": [coupon_out(p, UNPAID_KEYS) for p in sorted(closed, key=lambda p: p["event_time"])],
        "issued_not_minted": [coupon_out(p, UNPAID_KEYS) for p in sorted(issued, key=lambda p: p["event_time"])],
        "test_transfers_unlinked": [coupon_out(p, UNPAID_KEYS)
                                    for p in sorted(tests_unlinked, key=lambda p: p["event_time"])],
        "reconciliation": {
            "github_payouts": sum(len(v) for v in gh_paid.values()),
            "github_payout_issues": len(gh_paid),
            "missing_from_feed": missing,
            "missing_amount_scheduled": sum(m["amount_scheduled"] or 0 for m in missing),
        },
        "unmatched_payments": [coupon_out(p, ("pr_ref", "issue", "ms", "amt", "date", "reason", "contract_id",
                                              "lighthouse_url")) for p in unmatched],
        # Fields the old site read; kept for anyone else who reads data.json
        "headline_committed": total_comm,
        "headline_disbursed": total_paid,
        "headline_remaining": total_comm - matched_paid,
        "total_disbursed_matched": matched_paid,
        "unassigned": total_paid - matched_paid,
        "n_grants": len(glist),
        "n_tx": len(payments),
        "n_lighthouse": len(payments),
        "by_month": dict(sorted(by_month.items())),
        "org": org_rows,
        "grants": glist,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data.json"))
    ap.add_argument("--payments-cache", help="reuse the payments in an earlier data.json instead of calling Lighthouse")
    args = ap.parse_args()
    payload = build(payments_cache=args.payments_cache)
    out = os.path.abspath(args.out)
    with open(out, "w") as f:
        json.dump(payload, f, separators=(",", ":"))
    s = payload["summary"]
    log(f"\nWrote {out}\n  {s['grants']} grants, {s['committed']:,.0f} CC committed, {s['paid']:,.0f} CC paid "
        f"in {s['payments']} payments ({s['paid_unmatched']:,.0f} unmatched), "
        f"{s['closed_unpaid']:,.0f} CC expired or withdrawn, {s['issued_not_minted']:,.0f} CC issued not minted, "
        f"{s['milestones']} milestones, {s['teams']} teams")


if __name__ == "__main__":
    main()
