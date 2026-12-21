"""Turn data.json and votes.json into the row files the dashboard reads.

Usage: python3 scripts/make_dash_data.py data.json votes.json dash/

Writes one file per dataset (dash/<id>.json, each {"rows": [...], "meta": [...]})
and dash/manifest.json with each file's sha256 and row count and the times the
inputs were built. A file's bytes depend only on the data, never on when the
script ran, so an unchanged dataset keeps its checksum from one build to the next.

  build()   data.json + votes.json -> {dataset id: rows}
  check()   stops the run, writing nothing, if the rows disagree with the
            totals and counts in data.json and votes.json
  main()    writes the files, each one's meta naming its sources; then the manifest

The hourly GitHub build runs this after build_data.py and build_votes.py and
commits dash/ with them.
"""
import hashlib
import json
import os
import sys

# The files written, in order: dash/<id>.json for each. The page lists the same ids
# (IDS in site/runtime.js), so a new dataset has to be added in both places.
DATASETS = ["grants", "milestones", "payments", "weekly", "proposals", "approval_speed",
            "rfps", "teams_over_time", "votes", "build"]
# A grant header's "Duration" longer than this is a sentence, not a term:
# the grants rows leave it out.
MAX_TERM_CHARS = 72
BUILT_BY = {"label": "Built by", "value": "scripts/make_dash_data.py in the CantonDevFund repository"}


def exact(x):
    """An amount in CC (None counts as 0) as it is shown: whole CC as an int; a
    fraction (two coupons of 1,064,188.5) kept to the cent."""
    x = float(x or 0)
    return int(x) if x == int(x) else round(x, 2)


def voter_names(w):
    """Who cast a vote's counted votes (voters_for, ...) and who voted without a binding
    vote (nonbinding_for, ...), as GitVote lists them: GitHub logins joined by ", ".
    All null when GitVote has not named them, as while a vote is open.

    `w` is a votes.json record's "voters" (None when not named); returns the six
    row fields voters_for/against/abstain and nonbinding_for/against/abstain."""
    out = {}
    for pre, part in (("voters", "binding"), ("nonbinding", "non_binding")):
        for name, k in (("for", "favor"), ("against", "against"), ("abstain", "abstain")):
            out[f"{pre}_{name}"] = ", ".join(w[part][k]) if w else None
    return out


def milestone_issues(ms_rows):
    """Milestone issue number -> {(grant PR, milestone number)}, from the milestone rows.

    data.json places a milestone issue by fuller rules than a vote's title alone: it
    corrects titles that name the wrong proposal (TITLE_GRANT_FIXES in build_data.py),
    follows a renamed proposal to its grant, and knows monthly milestones, whose titles
    carry no milestone number. A set, so an issue placed under two grants shows as such.
    """
    out = {}
    for m in ms_rows:
        if m["issue"] is not None:
            out.setdefault(m["issue"], set()).add((m["grant_pr"], m["n"]))
    return out


def vote_place(x, ms_of_issue):
    """A votes.json record -> (kind, pr, milestone) for its dashboard row.

    A vote on an issue that data.json places under exactly one grant takes its grant
    and milestone number from there (keeping the title's number when data.json has
    none), and counts as a milestone vote. Anything else keeps what build_votes.py
    read from the title. Each change is noted on stderr.
    """
    kind, pr, milestone = x["kind"], x.get("pr"), x.get("milestone")
    places = ms_of_issue.get(x["number"]) if kind != "proposal" else None
    if not places or len(places) != 1:
        return kind, pr, milestone
    (grant_pr, n), = places
    placed = ("milestone", grant_pr, n if n is not None else milestone)
    if placed != (kind, pr, milestone):
        sys.stderr.write(f"note: vote on issue #{x['number']} is a milestone of PR #{grant_pr} "
                         f"(its title gives {kind}, PR {pr}, milestone {milestone})\n")
    return placed


def build(d, v):
    """Return {dataset id: rows} from the two pipeline files.

    `d` is data.json and `v` is votes.json, as loaded. Amounts go through exact().
    """
    grants, ms_rows, pay_rows = [], [], []
    by_pr = {}
    for g in d["grants"]:
        by_pr[g["pr"]] = g
        b = g["budget"]
        ms = g["milestones"]
        grants.append({
            "pr": g["pr"], "name": g["name"], "team": g["org"], "lead_team": g["lead_org"] or g["org"],
            "approved": g["approved"],
            "committed": exact(g["committed"]), "paid": exact(g["disbursed"]),
            "remaining": exact(g["remaining"]),
            "paid_share": (g["disbursed"] or 0) / g["committed"] if g["committed"] else 0,
            "accepted_unpaid": exact(b["accepted"]), "in_vote": exact(b["voting"]), "vote_failed": exact(b["failed"]),
            "not_delivered": exact(b["not_yet"]),
            "milestones": len(ms), "milestones_paid": sum(1 for m in ms if m["status"] == "paid"),
            "milestones_waiting": sum(1 for m in ms if m["status"] in ("accepted", "voting")),
            "recurring": bool(g["recurring"]), "url": g["url"],
            "term": (g.get("duration") or "") if len(g.get("duration") or "") <= MAX_TERM_CHARS else "",
            # Each team the grant pays, with its share; two or more make a joint grant. unnamed marks a share for
            # recipients the proposal doesn't name (third-party auditors, say): shown in the split, but no team.
            # split says where a joint grant's split comes from: "proposal", "paid" (it states none) or
            # "even_unchecked".
            "shares": [{"team": x["org"], "committed": exact(x["committed"]), "paid": exact(x["paid"]),
                        "unnamed": bool(x.get("unnamed"))} for x in g["shares"]],
            "split": g.get("split") or "",
        })
        for i, m in enumerate(ms):
            ms_rows.append({
                "id": f'{g["pr"]}-{m["issue"] or "x"}-{i}', "grant_pr": g["pr"], "grant": g["name"], "team": g["org"],
                "milestone": m["label"] or (f'Milestone {m["n"]}' if m["n"] is not None else "Monthly milestone"),
                "status": m["status"], "amount": exact(m["amount"]) if m["amount"] is not None else None,
                "paid": exact(m["paid_cc"]), "issue": m["issue"], "url": m["url"], "vote": m["vote"] or "",
                "n": m["n"], "month": m.get("month") or "",
            })
    grants.sort(key=lambda r: -r["committed"])

    # Each grant's own payment records carry the milestone number and title more often than
    # the flat payments list does, so they fill in what it lacks.
    tx_label, tx_ms = {}, {}
    for g in d["grants"]:
        for t in g["tx"]:
            k = (g["pr"], t.get("issue"), t.get("date"), round(t.get("amt") or 0))
            tx_label[k] = t.get("label") or ""
            tx_ms[k] = t.get("ms")
    # Oldest first, in mint order: a test transfer comes before the payment it checks the wallet for.
    pays = sorted(d["payments"], key=lambda p: (p["date"], p.get("event_time") or "", p["issue"] or 0))
    for i, p in enumerate(pays):
        g = by_pr.get(p["grant"], {})
        k = (p["grant"], p["issue"], p["date"], round(p["amt"]))
        pay_rows.append({
            # From the coupon, not the row's position: stays with its payment when rows are added or reordered.
            "id": "c" + p["contract_id"][:24] if p.get("contract_id") else f"p{i + 1}",
            "date": p["date"], "at": p.get("event_time") or p["date"], "month": p["date"][:7],
            "grant_pr": p["grant"],
            "grant": g.get("name", ""), "team": g.get("org", ""), "issue": p["issue"],
            # The team of a joint grant this payment went to; "" for any other payment.
            "to": p.get("to") or "",
            "milestone": p["ms"] if p["ms"] is not None else tx_ms.get(k), "amount": exact(p["amt"]),
            "label": tx_label.get(k, ""), "test": bool(p.get("test")),
            "issue_url": f'{d["source"]}/issues/{p["issue"]}' if p["issue"] else "",
            "lighthouse_url": p.get("lighthouse_url") or "",
        })

    # Running totals by week, whole CC: data.json's timeline is [week, committed, paid] rows.
    weekly = [{"week": w, "committed": round(c), "paid": round(paid)} for w, c, paid in d["timeline"]]
    props = d["proposals"]
    proposals = [
        {"measure": "submitted", "label": "Proposals submitted", "value": props["submitted"]},
        {"measure": "approved", "label": "Approved and funded", "value": props["approved"]},
        {"measure": "open", "label": "Still open", "value": props["open"]},
        {"measure": "closed_unfunded", "label": "Closed without funding", "value": props["closed_unfunded"]},
        {"measure": "open_over_90_days", "label": "Open for more than 90 days", "value": props["open_over_90_days"]},
        {"measure": "people", "label": "People who submitted", "value": props["people"]},
        {"measure": "median_days_all", "label": "Median days from submission to approval",
         "value": props["median_days_all"]},
    ]
    speed = [{"quarter": q, "median_days": md, "approved": n} for q, md, n in props["median_days_to_approval"]]
    # Each RFP with its counts, and the lists behind them: its open proposals and its grants' PR numbers.
    rfps = [{"n": r["n"], "name": r["name"], "area": r["area"], "open_proposals": r["open"],
             "approved_grants": r["approved"], "label": r.get("label") or "",
             "board_url": r.get("board_url") or "",
             "proposals": [{"pr": p["pr"], "title": p["title"], "author": p["author"], "opened": p["opened"],
                            "url": p["url"]} for p in r["open_list"]],
             "grant_prs": list(r["grants"])} for r in d["rfps"]]
    # Teams with an approved grant, and with two or more, at each month end (two series over the same months).
    repeat = dict(d["teams"]["repeat_over_time"])
    if list(repeat) != [m for m, _ in d["teams"]["over_time"]]:
        sys.exit("make_dash_data: data.json's teams over_time and repeat_over_time cover different months")
    teams = [{"month_end": m, "teams": n, "teams_2plus": repeat[m]} for m, n in d["teams"]["over_time"]]

    # One row per proposal, milestone or issue put to a GitVote vote: its latest vote.
    labels = {"in_progress": "in progress", "passed": "passed", "failed": "did not pass"}
    ms_of_issue = milestone_issues(ms_rows)
    votes = []
    for x in v["votes"]:
        c = x.get("counts")
        kind, pr, milestone = vote_place(x, ms_of_issue)
        votes.append({
            "id": f'v{x["number"]}', "kind": kind, "title": x["title"], "number": x["number"],
            "url": x["url"], "pr": pr, "milestone": milestone,
            "status": x["status"],
            "favor_pct": x["favor"], "against_pct": x["against"], "threshold_pct": x["threshold"],
            # GitVote posts no tally while a vote is open, so the counts can be missing.
            "votes_for": c["favor"] if c else None, "votes_against": c["against"] if c else None,
            "votes_abstain": c["abstain"] if c else None, "not_voted": c["not_voted"] if c else None,
            "eligible": sum(c[k] for k in ("favor", "against", "abstain", "not_voted")) if c else None,
            **voter_names(x.get("voters")),
            "date": x.get("comment_date") or x.get("opened") or "", "comment_url": x.get("comment_url") or "",
            "opened": x.get("opened") or "", "closed": x.get("closed") or "", "closes_by": x.get("closes_by") or "",
            "round": x.get("round") or 1,
            "earlier": ", ".join(labels.get(e.get("status"), "outcome unknown") for e in x.get("earlier") or []),
        })

    # When the pipeline last read its sources: the time the figures are as of.
    build_times = [{"data_built_at": d["generated_at"], "payments_fetched_at": d.get("payments_fetched_at") or "",
                    "votes_built_at": v["generated_at"]}]

    return {"grants": grants, "milestones": ms_rows, "payments": pay_rows, "weekly": weekly,
            "proposals": proposals, "approval_speed": speed, "rfps": rfps, "teams_over_time": teams,
            "votes": votes, "build": build_times}


def differs(a, b, raw):
    """True if two totals differ by more than the cent rounding of the amounts in `raw` explains.

    exact() keeps an amount to the cent, so each amount it rounded may move a total by up to
    half a cent. A further cent allows for adding the same amounts in another order, which
    can move a float total of hundreds of millions by a little; no real disagreement is
    smaller than a cent, since every row is kept to the cent."""
    rounded = sum(1 for x in raw if exact(x) != float(x or 0))
    return abs(a - b) > 0.005 * rounded + 0.01


def check(d, v, out):
    """Refuse to write files that disagree with the pipeline's own totals.

    `out` is build()'s rows. Checks grant, payment and vote counts, committed
    and paid totals (within differs()'s rounding allowance), unique row ids,
    votes by status, voter names against vote counts, rounds, and each RFP's
    lists against its counts and the grant rows, and each grant's shares
    against its committed and paid (and that one of them is a team). On any
    problem it exits with status 1 and lists them all, so the hourly build
    keeps the last good files.
    """
    g, p, votes = out["grants"], out["payments"], out["votes"]
    s = d["summary"]
    problems = []
    if len(g) != s["grants"]:
        problems.append(f"{len(g)} grant rows, data.json counts {s['grants']}")
    if round(sum(r["committed"] for r in g)) != round(s["committed"]):
        problems.append(f"committed {sum(r['committed'] for r in g):,.2f} vs data.json {s['committed']:,.2f}")
    # Every payment counts as paid, including one not yet tied to a grant; a grant's paid
    # counts only the payments tied to it (data.json's summary.paid_matched).
    raw_pay = [x["amt"] for x in d["payments"]]
    raw_grant = [x["disbursed"] for x in d["grants"]]
    paid_rows = sum(r["amount"] for r in p)
    paid_tied = sum(r["amount"] for r in p if r["grant_pr"] is not None)
    paid_grants = sum(r["paid"] for r in g)
    if differs(paid_rows, s["paid"], raw_pay):
        problems.append(f"payment rows add up to {paid_rows:,.2f}, data.json pays {s['paid']:,.2f}")
    if differs(paid_grants, s["paid_matched"], raw_grant):
        problems.append(f"grants paid {paid_grants:,.2f} vs data.json {s['paid_matched']:,.2f} tied to grants")
    if differs(paid_tied, paid_grants, raw_pay + raw_grant):
        problems.append(f"payment rows tied to a grant add up to {paid_tied:,.2f}, grants paid {paid_grants:,.2f}")
    if len(p) != s["payments"]:
        problems.append(f"{len(p)} payment rows, data.json counts {s['payments']}")
    # A grant's shares add up to its own committed and paid, and at least one of them is a team, not
    # recipients its proposal doesn't name.
    for r in g:
        teams = [x["team"] for x in r["shares"]]
        if not teams or len(set(teams)) != len(teams):
            problems.append(f"grant #{r['pr']} has shares for {teams}")
        elif all(x["unnamed"] for x in r["shares"]):
            problems.append(f"grant #{r['pr']} pays no team, only {teams}")
        for f in ("committed", "paid"):
            parts = [x[f] for x in r["shares"]]
            if differs(sum(parts), r[f], parts + [r[f]]):
                problems.append(f"grant #{r['pr']}'s shares add up to {sum(parts):,.2f} {f}, the grant {r[f]:,.2f}")
    paid_to = {(r["pr"], x["team"]) for r in g for x in r["shares"]}
    for r in p:
        if r["to"] and (r["grant_pr"], r["to"]) not in paid_to:
            problems.append(f"payment {r['id']} went to {r['to']!r}, not a team of grant #{r['grant_pr']}")
    for name, rows in out.items():
        ids = [r["id"] for r in rows if "id" in r]
        if len(set(ids)) != len(ids):
            problems.append(f"{name}: ids are not unique")
    if len(votes) != v["n_votes"]:
        problems.append(f"{len(votes)} vote rows, votes.json counts {v['n_votes']}")
    for status, key in (("in_progress", "n_in_progress"), ("passed", "n_passed"), ("failed", "n_failed")):
        n = sum(1 for r in votes if r["status"] == status)
        if n != v[key]:
            problems.append(f"{n} votes {status}, votes.json counts {v[key]}")
    for r in votes:
        for name, field in (("for", "votes_for"), ("against", "votes_against"), ("abstain", "votes_abstain")):
            who = r[f"voters_{name}"]
            if who is not None and len(who.split(", ") if who else []) != r[field]:
                problems.append(f"{r['id']} names {who!r} for {r[field]} votes {name}")
    for r in out["rfps"]:
        if len(r["proposals"]) != r["open_proposals"] or len(r["grant_prs"]) != r["approved_grants"]:
            problems.append(f"RFP {r['n']} lists {len(r['proposals'])} open proposals and {len(r['grant_prs'])} "
                            f"grants for counts of {r['open_proposals']} and {r['approved_grants']}")
        missing = [n for n in r["grant_prs"] if n not in {x["pr"] for x in g}]
        if missing:
            problems.append(f"RFP {r['n']} lists grants that are not in the grant rows: {missing}")
    if sum(r["round"] for r in votes) != v["n_rounds"]:
        problems.append(f"vote rounds add up to {sum(r['round'] for r in votes)}, votes.json counts {v['n_rounds']}")
    if problems:
        sys.exit("make_dash_data: refusing to write the dashboard files:\n  " + "\n  ".join(problems))


def main():
    """Command line: read the two inputs, build and check the rows, write dash/ and print a summary."""
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    data_path, votes_path, out_dir = sys.argv[1:]
    with open(data_path, encoding="utf-8") as f:
        d = json.load(f)
    with open(votes_path, encoding="utf-8") as f:
        v = json.load(f)
    out = build(d, v)
    check(d, v, out)

    # Where each file's rows come from, shown with the data. Every dataset but
    # votes and build is made from data.json.
    common = [
        BUILT_BY,
        {"label": "Grants & milestones from", "value": d["source"]},
        {"label": "Payments from", "value": d["disbursement_source"]},
        {"label": "Input", "value": "data.json, built by scripts/build_data.py in the CantonDevFund repository"},
    ]
    votes_meta = [
        BUILT_BY,
        {"label": "Votes from", "value": v["source"]},
        {"label": "Input", "value": "votes.json, built by scripts/build_votes.py in the CantonDevFund repository"},
        {"label": "Grant of a milestone vote", "value": "taken from data.json's milestones where they place the "
                                                         "issue, else read from the issue's title"},
    ]
    build_meta = [
        BUILT_BY,
        {"label": "Input", "value": "the generated_at times of data.json and votes.json"},
    ]

    os.makedirs(out_dir, exist_ok=True)
    files = {}
    for name in DATASETS:
        meta = {"votes": votes_meta, "build": build_meta}.get(name, common)
        body = json.dumps({"rows": out[name], "meta": meta}, separators=(",", ":")).encode("utf-8")
        with open(os.path.join(out_dir, name + ".json"), "wb") as f:
            f.write(body)
        # The page uses a file only when its bytes, sha256 and rows match this entry.
        files[name] = {"file": name + ".json", "rows": len(out[name]), "bytes": len(body),
                       "sha256": hashlib.sha256(body).hexdigest()}
        print(f"{name:16} {len(out[name]):5} rows  {len(body):7} bytes")

    manifest = {
        "data_generated_at": d["generated_at"],
        "payments_fetched_at": d.get("payments_fetched_at") or "",
        "votes_generated_at": v["generated_at"],
        "totals": {
            "grants": len(out["grants"]),
            "committed": sum(r["committed"] for r in out["grants"]),
            "paid": round(sum(r["amount"] for r in out["payments"]), 2),
            "payments": len(out["payments"]),
            "votes": len(out["votes"]),
        },
        "files": files,
    }
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1)
        f.write("\n")
    t = manifest["totals"]
    print(f"OK: {t['grants']} grants, committed {t['committed']:,.2f}, paid {t['paid']:,.2f} "
          f"in {t['payments']} payments, {t['votes']} votes")


if __name__ == "__main__":
    main()
