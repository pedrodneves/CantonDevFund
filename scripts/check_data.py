"""Check a freshly built data.json before the hourly build commits it.

Usage: python3 scripts/check_data.py data.new.json data.json

Prints the headline figures for the run's log, then refuses data that looks broken:
  - no grants
  - no disbursement_source (the file did not come from the Lighthouse build)
  - nothing committed (the proposal headers did not parse)
  - grants, committed or paid down by more than 20% on the last good file, the
    second argument (this check is skipped when that file does not exist)
A refusal prints a GitHub Actions ::error:: line and exits with status 1: the workflow
then commits nothing, and data.json, votes.json and dash/ keep their last good files.

Payouts recorded on GitHub that the Lighthouse feed has no minted payment for, joint
grants with no split in JOINT_SPLITS (build_data.py), and payments whose reason names a
team their grant doesn't pay are shown as a ::warning:: and do not stop the build.
"""
import json
import os
import sys

# A sudden fall usually means an upstream format change, not real data. The
# figures compared, from data.json's summary, and the largest fall allowed.
FALL_CHECKED = ("grants", "committed", "paid")
MAX_FALL = 0.2


def refuse(msg):
    """Stop the build with `msg` as the run's error."""
    print(f"::error::{msg} - refusing to commit")
    sys.exit(1)


def main():
    """Command line: check the new file against the rules above and the last good file."""
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    new_path, old_path = sys.argv[1:]
    with open(new_path, encoding="utf-8") as f:
        d = json.load(f)
    s = d.get("summary") or {}
    print("generated_at:", d.get("generated_at"))
    print("disbursement_source:", d.get("disbursement_source"))
    print(f"committed: {s.get('committed') or 0:,.0f}")
    print(f"paid: {s.get('paid') or 0:,.0f}")
    print("payments:", s.get("payments"))

    n = len(d.get("grants") or [])
    if n == 0:
        refuse("the build produced 0 grants")
    if not d.get("disbursement_source"):
        refuse("data is not from the Lighthouse build (no disbursement_source)")
    if not (s.get("committed") or 0) > 0:
        refuse("committed is 0 - proposal headers did not parse")
    if os.path.exists(old_path):
        with open(old_path, encoding="utf-8") as f:
            was_s = json.load(f).get("summary") or {}
        for key in FALL_CHECKED:
            was, now = was_s.get(key) or 0, s.get(key) or 0
            if was and now < was * (1 - MAX_FALL):
                refuse(f"{key} fell from {was:,.0f} to {now:,.0f} (more than {MAX_FALL:.0%})")

    # What the feed held, and payouts recorded on GitHub that the feed has no minted payment for.
    print("Lighthouse:", json.dumps(d.get("lighthouse")))
    print(f"Issued, not minted: {s.get('issued_not_minted') or 0:,.0f} CC; "
          f"expired or withdrawn: {s.get('closed_unpaid') or 0:,.0f} CC; "
          f"payments without a grant: {len(d.get('unmatched_payments') or [])}")
    rec = d.get("reconciliation") or {}
    miss = rec.get("missing_from_feed") or []
    if miss:
        print(f"::warning::{len(miss)} payouts recorded on GitHub have no minted payment in the Lighthouse feed "
              f"(about {rec.get('missing_amount_scheduled') or 0:,.0f} CC scheduled): "
              + ", ".join(f"#{m['issue']} {m['date']} ({m['in_feed']})" for m in miss[:40]))
    # A joint grant without a JOINT_SPLITS entry is shown split evenly until its proposal's split is added.
    unchecked = [g for g in d.get("grants") or [] if g.get("split") == "even_unchecked"]
    if unchecked:
        print(f"::warning::{len(unchecked)} joint grants have no split in JOINT_SPLITS and are shown split evenly: "
              + ", ".join(f"#{g['pr']} ({g['org']})" for g in unchecked))
    # A payment to a team its grant doesn't pay: a partner may be missing from JOINT_SPLITS.
    other = d.get("payments_to_other_teams") or []
    if other:
        print(f"::warning::{len(other)} payments went to a team their grant doesn't list (add it to JOINT_SPLITS): "
              + ", ".join(f"#{x['grant']} {x['date']} {x['amt']:,.0f} CC to {x['to']}" for x in other[:20]))
    print(f"OK: {n} grants, {s.get('payments') or 0} payments, paid {s.get('paid') or 0:,.0f}")


if __name__ == "__main__":
    main()
