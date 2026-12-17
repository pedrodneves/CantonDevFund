"""Check a freshly built votes.json before the hourly build commits it.

Usage: python3 scripts/check_votes.py votes.new.json votes.json

Prints the counts for the run's log, then refuses votes that look broken:
  - no votes
  - a vote whose status is not in_progress, passed or failed
  - totals (n_votes, n_in_progress, n_passed, n_failed) that do not match the votes listed
  - a record without a title, url, number, or numeric favor, against and threshold
  - votes in favour but 0% in favour (GitVote changed its wording again)
  - fewer votes than the last good file, the second argument, by more than 20%
    (this check is skipped when that file does not exist)
A refusal prints a GitHub Actions ::error:: line and exits with status 1. The workflow
then keeps the last good votes.json, and data.json still updates.
"""
import json
import os
import sys

STATUSES = ("in_progress", "passed", "failed")
# A sudden fall usually means a format or API change, not real data.
MAX_FALL = 0.2


def refuse(msg):
    """Stop with `msg` as the run's error."""
    print(f"::error::votes.json: {msg} - keeping the last good votes.json")
    sys.exit(1)


def main():
    """Command line: check the new file against the rules above and the last good file."""
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    new_path, old_path = sys.argv[1:]
    with open(new_path, encoding="utf-8") as f:
        d = json.load(f)
    print("generated_at:", d.get("generated_at"))
    print("total:", d.get("n_votes"), "| in progress:", d.get("n_in_progress"), "| passed:", d.get("n_passed"),
          "| failed:", d.get("n_failed"), "| votes held incl. re-votes:", d.get("n_rounds"))

    votes = d.get("votes")
    if not isinstance(votes, list) or not votes:
        refuse("no votes")
    n = len(votes)
    by = {s: sum(1 for v in votes if v.get("status") == s) for s in STATUSES}
    if sum(by.values()) != n:
        refuse("a vote has an unknown status")
    if [d.get(k) for k in ("n_votes", "n_in_progress", "n_passed", "n_failed")] != \
            [n, by["in_progress"], by["passed"], by["failed"]]:
        refuse("the totals do not match the votes listed")
    for v in votes:
        if not (v.get("title") and v.get("url") and isinstance(v.get("number"), int)
                and all(isinstance(v.get(k), (int, float)) for k in ("favor", "against", "threshold"))):
            refuse(f"malformed record for #{v.get('number')}")
    zero = [v["number"] for v in votes if (v.get("counts") or {}).get("favor", 0) > 0 and not v["favor"] > 0]
    if zero:
        refuse(f"{len(zero)} votes show votes in favour but 0% in favour: {zero[:20]}")
    if os.path.exists(old_path):
        with open(old_path, encoding="utf-8") as f:
            was = json.load(f).get("n_votes") or 0
        if was and n < was * (1 - MAX_FALL):
            refuse(f"vote count fell from {was} to {n} (more than {MAX_FALL:.0%})")
    print(f"OK: {n} votes ({by['in_progress']} in progress, {by['passed']} passed, {by['failed']} failed)")


if __name__ == "__main__":
    main()
