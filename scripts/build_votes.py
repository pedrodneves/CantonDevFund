#!/usr/bin/env python3
"""
build_votes.py — Generate votes.json, the votes data behind the Canton Dev Fund dashboard.

Reads every GitVote comment in canton-foundation/canton-dev-fund and keeps one
record per issue or PR: its latest vote. Votes are held on
  - proposal PRs      (whole-grant approval votes)
  - milestone issues  (milestone completion votes)

GitVote posts a new comment at each step of a vote; it does not edit them:
  "## Vote created"    a vote opens (members vote by reacting to this comment)
  "## Vote status"     the tally so far; posted only on /check-vote, since the
                       repo's .gitvote.yml has periodic_status_check: null
  "## Vote closed"     the result: "The vote **passed**" / "**did not pass**"
  "## Vote cancelled"  the open vote was withdrawn (GitVote deletes it, and
                       its audit page no longer lists it)
So a vote that is still open usually has only its "Vote created" comment.

Around 30 Sep 2026 GitVote changed the tally line. Both forms are parsed:
  old: "`50.00%` of the users with binding vote were in favor and `0.00%`
        were against (passing threshold: `51%`)"
  new: "In favor: `80.00%` · Against: `0.00%` · Passing threshold: `51%`"
The percentages are shares of ALL binding voters (in favour + against +
abstain + not voted). When a comment has the counts table but no
percentages, the same shares are computed from the counts.

The newest vote comment on an item governs: an item put to a vote again shows
the new vote, in progress until GitVote posts its result. "round" says which
vote on the item the record is (1 = first vote, 2 = first re-vote, ...);
"earlier" lists the results of the earlier ones.

All comments are read in one pass from the repo-wide comments endpoint (about
50 requests) instead of one request per issue or PR (about 1,340).

The file, top to bottom:
  HTTP              gh() reads one GitHub REST URL, retrying rate limits, server
                    errors and dropped connections; gh_paged() follows its pages.
  GitVote comments  parse_event() turns one comment into a vote step (with
                    parse_tally() and parse_voters()); assemble_votes() turns an
                    item's steps into its votes; make_record() turns those into
                    the item's votes.json record.
  Build             collect_vote_events() reads every comment, build() joins the
                    votes to their issues and PRs, main() writes the file.

Run:
    GITHUB_TOKEN=<token> python3 scripts/build_votes.py             # writes votes.json at the repo root
    GITHUB_TOKEN=<token> python3 scripts/build_votes.py --limit 50 --out votes.test.json  # newest 50 only
    GITHUB_TOKEN=<token> python3 scripts/build_votes.py --out votes.new.json   # as the hourly build does
"""

import os
import re
import sys
import json
import time
import random
import argparse
import http.client
import urllib.request
import urllib.error
import urllib.parse
from datetime import datetime, timedelta, timezone

REPO = "canton-foundation/canton-dev-fund"
API = "https://api.github.com"

# Passing threshold (%) for a vote none of whose comments states one. Every
# GitVote comment on the repo so far states 51%.
DEFAULT_THRESHOLD = 51.0
# build() logs a note when a vote's stated share in favour and the share its
# counts give differ by more than this many percentage points.
NOTE_GAP = 0.6

# Milestone-issue title -> parent PR + milestone number: "... #97 - Milestone 4: ...",
# and older forms without "#" ("Token Standard V2 97 - Milestone 3") or with the
# typo "#67 Mileston 1". "Milestones 1-5" (several at once) is left alone.
# build_data.py reads the same titles with its own patterns and corrections, so
# a record's "pr" here can differ from the grant data.json gives the issue.
TITLE_RE = re.compile(r"(?<![\w.])#?(\d+)\s*[-–—]?\s*Mileston(?:e)?\s*(\d+)", re.I)


def log(msg):
    """Print a progress line to stderr."""
    sys.stderr.write(msg + "\n")


# ---- HTTP -------------------------------------------------------------------
# build_data.py has its own, simpler GitHub helpers (_request, gh, gh_paged):
# 3 tries, HTTP errors only, page-number paging. These also retry dropped
# connections and follow GitHub's Link headers.

ATTEMPTS = 5                          # tries per request
RETRY_HTTP = {500, 502, 503, 504}     # GitHub server errors worth retrying
NEXT_RE = re.compile(r'<([^>]+)>\s*;\s*rel="next"')


def _backoff(attempt):
    """Seconds to wait before retry `attempt` (1, 2, ...): about 3, 9, 27, 60."""
    return min(60, 3 ** attempt) + random.uniform(0, 1)


def _rate_limit_wait(headers):
    """Seconds GitHub asks us to wait after a rate-limit response (max 2 min).

    Retry-After (a secondary limit) wins; else X-RateLimit-Reset when no
    requests remain (the primary limit); else a minute, as GitHub advises.
    """
    retry_after = (headers.get("Retry-After") or "").strip()
    if retry_after.isdigit():
        return min(int(retry_after) + 1, 120)
    reset = (headers.get("X-RateLimit-Reset") or "").strip()
    if headers.get("X-RateLimit-Remaining") == "0" and reset.isdigit():
        return min(max(5, int(reset) - int(time.time()) + 1), 120)
    return 60   # GitHub: with neither header, wait at least a minute


def gh(path, params=None):
    """GET a GitHub API path (or a full api.github.com URL) -> (json, headers).

    `params` are added to the query string. Sends GITHUB_TOKEN when it is set.
    Tries up to ATTEMPTS times in all, waiting between tries: rate limits
    (a 429, or a 403 that GitHub marks as one), server errors
    (500/502/503/504) and dropped connections (RemoteDisconnected, resets,
    timeouts, truncated bodies). Any other HTTP error, such as a plain 403 or
    a 404, is raised at once; so is the error of the last try.
    """
    url = path if path.startswith("https://") else API + path
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "canton-devfund-votes",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    tok = os.environ.get("GITHUB_TOKEN")
    if tok:
        headers["Authorization"] = "Bearer " + tok
    for attempt in range(1, ATTEMPTS + 1):
        last = attempt == ATTEMPTS
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode("utf-8")), r.headers
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                hdrs = e.headers if e.headers is not None else {}
                try:
                    body = e.read().decode("utf-8", "replace").lower()
                except Exception:
                    body = ""
                limited = (e.code == 429 or "rate limit" in body
                           or hdrs.get("Retry-After")
                           or hdrs.get("X-RateLimit-Remaining") == "0")
                if last or not limited:
                    raise
                wait, why = _rate_limit_wait(hdrs), f"HTTP {e.code} (rate limited)"
            elif e.code in RETRY_HTTP and not last:
                wait, why = _backoff(attempt), f"HTTP {e.code}"
            else:
                raise
        except (OSError, http.client.HTTPException, json.JSONDecodeError) as e:
            # OSError covers URLError, RemoteDisconnected, resets and timeouts.
            if last:
                raise
            wait, why = _backoff(attempt), f"{type(e).__name__}: {e}"
        log(f"  {why} on {url}; retry {attempt}/{ATTEMPTS - 1} in {wait:.0f}s")
        time.sleep(wait)
    raise RuntimeError("giving up: " + url)   # not reached


def gh_paged(path, params=None, cap=None):
    """Yield every item of a paged list endpoint, following Link: rel="next".

    Asks for 100 items a page unless `params` says otherwise, and stops after
    `cap` items when one is given. A next link that leaves api.github.com is
    refused, so the token is never sent anywhere else.
    """
    params = dict(params or {})
    params.setdefault("per_page", 100)
    url, seen = path, 0
    while url:
        data, headers = gh(url, params)
        params = None   # the next link already carries the query string
        if not isinstance(data, list):
            raise RuntimeError(f"{path}: expected a list, got {str(data)[:200]}")
        for item in data:
            yield item
            seen += 1
            if cap and seen >= cap:
                return
        m = NEXT_RE.search(headers.get("Link") or "")
        url = m.group(1) if m else None
        if url and not url.startswith(API + "/"):
            raise RuntimeError("unexpected pagination link: " + url)


# ---- GitVote comments -------------------------------------------------------

# The heading that starts every GitVote comment, and which step it is.
HEAD_RE = re.compile(r"\s*##\s*Vote\s+(created|status|closed|cancelled)\b", re.I)
# Each tuple holds the wordings of one figure, new form first: _first_pct()
# takes the first that matches.
FAVOR_RES = (
    re.compile(r"In\s+favou?r:\s*`?\s*([\d.]+)\s*%", re.I),          # new form
    re.compile(r"`?([\d.]+)\s*%`?\s+of\s+the\s+users\s+with\s+binding\s+votes?\s+"
               r"(?:are|were)\s+in\s+favou?r", re.I),                 # old form
)
AGAINST_RES = (
    re.compile(r"Against:\s*`?\s*([\d.]+)\s*%", re.I),
    re.compile(r"`?([\d.]+)\s*%`?\s+(?:are|were)\s+against", re.I),
)
# The threshold is worded one way in a tally and another in "Vote created".
TALLY_THRESHOLD_RES = (re.compile(r"passing\s+threshold:?\s*`?\s*([\d.]+)\s*%", re.I),)  # status / closed
CREATED_THRESHOLD_RES = (re.compile(r"pass\s+if\s+at\s+least\s*`?\s*([\d.]+)\s*%", re.I),)  # created
# The counts table: a header row ending in "Not voted", then one row of four
# numbers (in favour, against, abstain, not voted).
NOT_VOTED_RE = re.compile(r"Not\s+voted", re.I)
COUNTS_RE = re.compile(r"\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|")
DURATION_RE = re.compile(r"open\s+for\s*`([^`]+)`", re.I)
# The voter tables of a "Vote status" or "Vote closed" comment. A row is
# "| @user | In favor | <time> |" ("| user | ..." in status comments); a binding
# voter who has not voted yet shows as "| @user | *Pending* | |" and is skipped.
# A closed vote no binding voter voted in has no "Binding votes" table at all.
BINDING_RE = re.compile(r"###\s*Binding\s+votes", re.I)
NON_BINDING_RE = re.compile(r"Non-binding\s+votes", re.I)
VOTER_ROW_RE = re.compile(r"^\|\s*@?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?)\s*\|"
                          r"\s*(In\s+favou?r|Against|Abstain)\s*\|", re.M | re.I)
# Units a vote length can be given in ("21days", "1w", "36h"), in seconds; a
# plural is looked up without its "s".
UNIT_SECONDS = {"w": 604800, "week": 604800, "d": 86400, "day": 86400,
                "h": 3600, "hr": 3600, "hour": 3600, "m": 60, "min": 60, "minute": 60}


def _first_pct(regexes, text):
    """The percentage the first matching regex finds in `text`, as a float; None if none matches."""
    for rx in regexes:
        m = rx.search(text)
        if m:
            try:
                return float(m.group(1))
            except ValueError:
                pass
    return None


def _duration(body):
    """The vote length stated in a "Vote created" comment ("open for `21days`"), as a
    timedelta; None if there is none or it uses a unit not in UNIT_SECONDS."""
    m = DURATION_RE.search(body)
    if not m:
        return None
    total = 0
    for n, unit in re.findall(r"(\d+)\s*([a-z]+)", m.group(1).lower()):
        sec = UNIT_SECONDS.get(unit) or UNIT_SECONDS.get(unit.rstrip("s"))
        if not sec:
            return None
        total += int(n) * sec
    return timedelta(seconds=total) if total else None


def _parse_ts(ts):
    """A GitHub timestamp ("2026-12-08T15:30:00Z") -> a UTC datetime."""
    return datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)


def _date(ts):
    """The date ("2026-12-08") of a GitHub timestamp; None for an empty one."""
    return (ts or "")[:10] or None


def parse_tally(body):
    """Tally of a "Vote status" or "Vote closed" comment, in either format:
    {"favor": %, "against": %, "threshold": %, "counts": {"favor", "against",
    "abstain", "not_voted"} or None}. A figure the comment does not give is None."""
    counts = None
    nv = NOT_VOTED_RE.search(body)
    if nv:
        m = COUNTS_RE.search(body, nv.end())
        if m:
            counts = dict(zip(("favor", "against", "abstain", "not_voted"),
                              (int(g) for g in m.groups())))
    favor = _first_pct(FAVOR_RES, body)
    against = _first_pct(AGAINST_RES, body)
    total = sum(counts.values()) if counts else 0
    # GitVote's shares are of every binding voter, so divide by all four counts.
    if favor is None and total:
        favor = round(100.0 * counts["favor"] / total, 2)
    if against is None and total:
        against = round(100.0 * counts["against"] / total, 2)
    return {"favor": favor, "against": against,
            "threshold": _first_pct(TALLY_THRESHOLD_RES, body), "counts": counts}


def parse_voters(body):
    """Who voted what, from the voter tables of a "Vote status" or "Vote closed"
    comment: {"binding": {"favor": [...], "against": [...], "abstain": [...]},
    "non_binding": {...the same...}}, GitHub logins in the order GitVote lists them.
    The binding table runs from its heading to the non-binding heading (or the end)."""
    out = {which: {"favor": [], "against": [], "abstain": []} for which in ("binding", "non_binding")}
    b = BINDING_RE.search(body)
    nb = NON_BINDING_RE.search(body, b.end() if b else 0)
    binding = body[b.end():nb.start() if nb else len(body)] if b else ""
    non_binding = body[nb.end():] if nb else ""
    for which, text in (("binding", binding), ("non_binding", non_binding)):
        for m in VOTER_ROW_RE.finditer(text):
            opt = m.group(2).lower()
            key = "favor" if opt.startswith("in") else opt
            out[which][key].append(m.group(1))
    return out


def parse_event(c):
    """A GitVote comment -> one vote step, or None if it is not one.

    `c` is a comment from the GitHub API. Only a bot's comment counts, so a
    person quoting a GitVote comment is not a vote. A step is {"kind", "at",
    "id", "url"} plus, for "created", the threshold and duration it states;
    for "status" and "closed", the tally (parse_tally) and the voters'
    names; and for "closed", "passed" (None when the wording is not found).
    """
    body = c.get("body") or ""
    m = HEAD_RE.match(body)
    if not m:
        return None
    user = c.get("user") or {}
    if not (user.get("type") == "Bot" or (user.get("login") or "").endswith("[bot]")):
        return None   # a person quoting or imitating GitVote
    ev = {"kind": m.group(1).lower(), "at": c.get("created_at") or "",
          "id": c.get("id") or 0, "url": c.get("html_url")}
    if ev["kind"] == "created":
        ev["threshold"] = _first_pct(CREATED_THRESHOLD_RES, body)
        ev["duration"] = _duration(body)
    elif ev["kind"] in ("status", "closed"):
        ev.update(parse_tally(body))
        # The names are kept only when they add up to GitVote's own counts.
        voters, counts = parse_voters(body), ev.get("counts")
        ev["voters"] = (voters if counts and all(len(voters["binding"][k]) == counts[k]
                                                  for k in ("favor", "against", "abstain")) else None)
        if ev["kind"] == "closed":
            low = body.lower()
            ev["passed"] = (False if "did not pass" in low else
                            True if re.search(r"vote\s+\**\s*passed", low) else None)
    return ev


def _new_vote(ev):
    """A vote begun by step `ev`: in progress, no tally yet (0% for and against)."""
    return {"status": "in_progress", "favor": 0.0, "against": 0.0, "threshold": None,
            "counts": None, "voters": None, "opened": None, "closed": None, "closes_by": None,
            "last_at": ev["at"], "last_url": ev["url"]}


def assemble_votes(events):
    """One item's vote steps (oldest first) -> its votes (oldest first).

    "Vote created" opens a vote, "Vote status" updates its tally, "Vote
    closed" gives its result and "Vote cancelled" drops it, as GitVote does.
    A status or result whose "Vote created" comment is missing still counts.
    Each vote is a _new_vote() dict filled in from its steps. Its status is
    "in_progress" (only ever the latest vote), "passed", "failed", or
    "unknown" for a vote followed by a new "Vote created" before any result.
    A vote with no stated threshold gets DEFAULT_THRESHOLD. An empty list
    means every vote was cancelled.
    """
    votes, cur = [], None
    for ev in events:
        kind = ev["kind"]
        if kind == "cancelled":
            cur = None
            continue
        if kind == "created" or cur is None:
            if cur is not None:
                # GitVote holds one vote at a time on an item, so the result
                # comment of this earlier vote is missing: outcome unknown.
                cur["status"] = "unknown"
                votes.append(cur)
            cur = _new_vote(ev)
        cur["last_at"], cur["last_url"] = ev["at"], ev["url"]
        if kind == "created":
            cur["opened"] = _date(ev["at"])
            if ev.get("threshold") is not None:
                cur["threshold"] = ev["threshold"]
            if ev.get("duration") and ev["at"]:
                # close_on_passing can end it sooner, so this is "closes by".
                cur["closes_by"] = (_parse_ts(ev["at"]) + ev["duration"]).date().isoformat()
            continue
        for k in ("favor", "against", "threshold"):
            if ev.get(k) is not None:
                cur[k] = ev[k]
        if ev.get("counts"):
            cur["counts"] = ev["counts"]
            cur["voters"] = ev.get("voters")
        if kind == "closed":
            passed = ev.get("passed")
            if passed is None:
                passed = cur["favor"] >= (cur["threshold"] or DEFAULT_THRESHOLD)
            cur["status"] = "passed" if passed else "failed"
            cur["closed"] = _date(ev["at"])
            cur["closes_by"] = None
            votes.append(cur)
            cur = None
    if cur is not None:
        votes.append(cur)
    for v in votes:
        if v["threshold"] is None:
            v["threshold"] = DEFAULT_THRESHOLD
    return votes


def make_record(item, votes):
    """votes.json record for one issue/PR: its latest vote, plus earlier results.

    `item` is the issue or PR from the GitHub API; `votes` is its votes from
    assemble_votes(), oldest first. "kind" is "proposal" for a PR, "milestone"
    for an issue whose title TITLE_RE reads, else "issue". "round" counts the
    item's votes; "earlier" holds the results of all but the latest.
    """
    v = votes[-1]
    num = item["number"]
    title = item.get("title") or ""
    is_pr = "pull_request" in item
    tm = None if is_pr else TITLE_RE.search(title)
    return {
        "kind": "proposal" if is_pr else ("milestone" if tm else "issue"),
        "title": title or (("PR #" if is_pr else "Issue #") + str(num)),
        "number": num,
        "url": item.get("html_url"),
        "pr": num if is_pr else (int(tm.group(1)) if tm else None),
        "milestone": int(tm.group(2)) if tm else None,
        "issue_state": item.get("state"),
        "status": v["status"],
        "favor": v["favor"],
        "against": v["against"],
        "threshold": v["threshold"],
        "counts": v["counts"],
        "voters": v["voters"],   # who voted what, as GitVote lists them; None if not given
        "comment_date": _date(v["last_at"]),
        "comment_url": v["last_url"],
        "opened": v["opened"],
        "closed": v["closed"],
        "closes_by": v["closes_by"],
        "round": len(votes),
        "earlier": [{"status": e["status"], "opened": e["opened"], "closed": e["closed"],
                     "favor": e["favor"], "against": e["against"]} for e in votes[:-1]],
    }


# ---- Build ------------------------------------------------------------------


def collect_vote_events():
    """Every GitVote vote step in the repo: {issue/PR number: [steps, oldest first]}.

    Reads every issue and PR comment from the repo-wide listing; a comment the
    listing returns twice is counted once. A comment's issue_url ends in its
    issue or PR number (a PR is an issue to this endpoint). Steps are put in
    order by time, then comment id. build_data.py reads the same listing again
    for its payment links.
    """
    by_item, seen, n = {}, set(), 0
    for c in gh_paged(f"/repos/{REPO}/issues/comments"):
        n += 1
        if c.get("id") in seen:
            continue
        seen.add(c.get("id"))
        ev = parse_event(c)
        if not ev:
            continue
        m = re.search(r"/issues/(\d+)$", c.get("issue_url") or "")
        if m:
            by_item.setdefault(int(m.group(1)), []).append(ev)
    for evs in by_item.values():
        evs.sort(key=lambda e: (e["at"], e["id"]))
    log(f"  {n} comments; {sum(map(len, by_item.values()))} GitVote vote comments "
        f"on {len(by_item)} issues/PRs")
    return by_item


def fetch_item(num):
    """Fetch one issue/PR that has votes but is missing from the issues listing.

    Returns the API's issue, or None if GitHub says it is gone (404 or 410);
    any other error is raised.
    """
    try:
        return gh(f"/repos/{REPO}/issues/{num}")[0]
    except urllib.error.HTTPError as e:
        if e.code in (404, 410):
            log(f"  #{num} is gone (HTTP {e.code}); skipping its votes")
            return None
        raise


def build(limit=None):
    """Read every GitVote vote in the repo and return the votes.json payload.

    One record per issue or PR with a vote (make_record), in-progress votes
    first, then passed, then failed, the newest first within each, with
    counts by status. With `limit`, only the
    newest `limit` issues/PRs are listed and votes on older ones are left out
    (every comment is still read).
    """
    log("Reading every comment for GitVote votes...")
    events = collect_vote_events()

    # The issues endpoint lists PRs too (they carry a "pull_request" key).
    log("Reading issues and PRs...")
    items = {it["number"]: it for it in
             gh_paged(f"/repos/{REPO}/issues", {"state": "all"}, cap=limit)}

    records, n_rounds = [], 0
    for num in sorted(events):
        item = items.get(num)
        if item is None:
            if limit:
                continue
            item = fetch_item(num)
            if item is None:
                continue
        rounds = assemble_votes(events[num])
        # A vote of unknown outcome is one whose result was never posted. As the latest
        # vote (one after it was cancelled) it would leave the item with no status the
        # dashboard knows, so the item shows its last known vote instead, or none.
        while rounds and rounds[-1]["status"] == "unknown":
            log(f"  note: #{num}: leaving out a vote of {rounds[-1]['opened']} whose result was never posted")
            rounds.pop()
        if not rounds:
            continue   # its only votes were cancelled, or had no result
        n_rounds += len(rounds)
        rec = make_record(item, rounds)
        # A sanity note only: the stated share is kept either way.
        c = rec["counts"]
        if c and sum(c.values()):
            share = 100.0 * c["favor"] / sum(c.values())
            if abs(share - rec["favor"]) > NOTE_GAP:
                log(f"  note: #{num} says {rec['favor']}% in favour but its counts give {share:.2f}%")
        records.append(rec)

    # Sort: in-progress first (most relevant), then by number desc.
    status_order = {"in_progress": 0, "passed": 1, "failed": 2}
    records.sort(key=lambda x: (status_order.get(x["status"], 3), -x["number"]))

    n_by_status = {"in_progress": 0, "passed": 0, "failed": 0}
    for r in records:
        n_by_status[r["status"]] = n_by_status.get(r["status"], 0) + 1

    return {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": f"https://github.com/{REPO}",
        "n_votes": len(records),               # issues/PRs with a vote: one record each
        "n_in_progress": n_by_status["in_progress"],
        "n_passed": n_by_status["passed"],
        "n_failed": n_by_status["failed"],
        "n_rounds": n_rounds,                  # every vote held, re-votes included
        "votes": records,
    }


def main():
    """Command line: build the votes and write them as compact JSON to --out."""
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=None,
                    help="only the newest N issues/PRs (quick check)")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "votes.json"))
    args = ap.parse_args()
    payload = build(limit=args.limit)
    with open(os.path.abspath(args.out), "w") as f:
        json.dump(payload, f, separators=(",", ":"))
    log(f"\nWrote votes.json: {payload['n_votes']} votes "
        f"({payload['n_in_progress']} in progress, {payload['n_passed']} passed, "
        f"{payload['n_failed']} failed); {payload['n_rounds']} votes held, re-votes included.")


if __name__ == "__main__":
    main()
