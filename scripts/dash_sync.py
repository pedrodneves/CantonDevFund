"""Keep the Development Fund dashboard's data the same as the latest build in dash/ on main.

An hourly scheduled task runs this script one mode at a time, between its own tool calls:

  fetch   download dash/ from the main branch at one commit, and check every file against the manifest
  check   print the calls that read back every attached file this run keeps, to prove each one is there
  plan    decide what to upload and write, and print the upload calls, or NOTHING NEW
  writes  match the uploads the task read back to the plan, and print the one batch of writes
  verify  check that the batch landed, and print the lines for the task's report

The dashboard follows main: if main goes back to an older build, so does the dashboard.
It never deletes anything: a replaced file stays attached to the dashboard, unused.
Every mode first checks that this file is the one the task asked for. The dashboard's address
is read from the file the task saves in step 1.
"""
# (The docstring above is also the message printed for a missing or unknown mode,
# so it stays short. The rest of the map is here.)
#
# Between modes the task saves what the dashboard tells it under WORK, and each
# mode reads what earlier ones left there:
#
#   files/<id>.json         fetch: the build's files, each checked against the manifest
#   manifest.json           fetch: the build's manifest
#   before/datasets/        the task: every dataset document, before any change
#   before-build/           the task: the data/build document, if there is one
#   versions.json           the task: each document's version, sent back as if_version
#   check.json              check: {dataset: asset id} of the attached files this run keeps
#   current/<asset>.json    the task: each kept file, read back with the calls check printed
#   up/<id>-<sha8>.json     plan: a copy of each file to upload (sha8: its sha256's first 8 digits)
#   plan.json               plan: one step per dataset, and one for data/build
#   new/<asset>.json        the task: each uploaded file, read back
#   w/<id>.json             writes: the data of each write in the batch
#   writes.json             writes: what the batch writes, for verify
#   after/datasets/, after-build/   the task: the documents after the batch
#
# Environment: SYNC_DIR (WORK), SYNC_SUM (the checksum file) and SYNC_URL_FILE (the
# dashboard's address) default to the task's paths. SYNC_BASE (download dash/ from
# here instead of main on GitHub) and SYNC_NOW (the time taken as now) are for tests.
#
# Each mode prints its results as lines that start with a capital word (FETCHED,
# READ, UPLOAD, BATCH, SUMMARY, ...); a mode that stops prints one line that starts
# "STOP: ". The task acts on those lines, so their wording and the calls they carry
# are fixed.
import datetime
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request

REPO = "pedrodneves/CantonDevFund"
FILES = ["grants", "milestones", "payments", "weekly", "proposals", "approval_speed",
         "rfps", "teams_over_time", "votes"]  # the datasets that are attached files
CORE = ["grants", "milestones", "payments", "votes"]  # an empty one of these means a broken build
BUILD = "build"  # the build's read times, kept in the dashboard's store as the document data/build
DATASETS = FILES + [BUILD]  # every file this script copies; make_dash_data.py writes the same list
TIMES = ["data_built_at", "payments_fetched_at", "votes_built_at"]  # the fields of build.json's one row
BY = "Dev Fund data pipeline"  # the "updated.by" of every dataset this script writes
WORK = os.environ.get("SYNC_DIR", "/home/user/sync")
SUM = os.environ.get("SYNC_SUM", "/home/user/sync.sha256")
URL_FILE = os.environ.get("SYNC_URL_FILE", "/home/user/sync.url")
BLOB = re.compile(r"/_blob/([0-9a-f]{32})")  # a dataset's source url naming an attached file: its asset id
ASSET = re.compile(r"[0-9a-f]{32}")  # an asset id, as a file read back into new/ is named
MAX_UNREADABLE = 2  # more attached files than this that cannot be read back: stop, change nothing


def stop(msg):
    """Print a STOP line for the task to report, and exit with status 1."""
    print("STOP: " + msg)
    sys.exit(1)


def when(s):
    """An ISO 8601 time ("...Z" too) -> an aware datetime, UTC if it names no zone; STOP if it is not one."""
    try:
        t = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        stop(f"not a time: {s!r}")
    return t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)


def sha(p):
    """The sha256 (hex) of the file at `p`."""
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def path(*parts):
    """A path under WORK."""
    return os.path.join(WORK, *parts)


def read_json(p):
    """The JSON in the file at `p`; STOP if it is not JSON."""
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except ValueError:
        stop(f"{p} is not JSON")


def load(*parts):
    """The JSON an earlier step saved under WORK; STOP if it is not there."""
    p = path(*parts)
    if not os.path.exists(p):
        stop(f"{p} is missing: an earlier step did not run")
    return read_json(p)


def save(obj, *parts):
    """Write `obj` as JSON under WORK, making its folder; returns the file's path."""
    p = path(*parts)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f)
    return p


def unchanged():
    """Stop unless this file still has the checksum the task saved in step 1."""
    try:
        with open(SUM, encoding="utf-8") as f:
            want = f.read().split()[0]
    except (OSError, IndexError):
        stop(f"there is no checksum at {SUM}")
    if sha(os.path.abspath(__file__)) != want:
        stop("this script does not match the checksum the task gave")


def dashboard():
    """The dashboard's address, from URL_FILE; STOP if it is missing or not an address."""
    try:
        with open(URL_FILE, encoding="utf-8") as f:
            url = f.read().strip()
    except OSError:
        stop(f"there is no dashboard address at {URL_FILE}")
    if not re.fullmatch(r"https://[a-z0-9.-]+/artifact/[A-Za-z0-9_-]+", url):
        stop(f"{URL_FILE} does not hold the dashboard's address")
    return url


def field(doc, name, n):
    """The object `name` (source, updated) of dataset `n`'s document `doc`: {} if it has none; STOP if not an object."""
    v = doc.get(name)
    if v is None:
        return {}
    if not isinstance(v, dict):
        stop(f"{n}: the dataset's {name} is not an object")
    return v


def datasets(where):
    """The dataset documents that the task's list of datasets saved under WORK/<where>/datasets/, by id."""
    docs = {}
    for n in DATASETS:
        p = path(where, "datasets", n + ".json")
        if os.path.exists(p):
            d = read_json(p)
            if not isinstance(d, dict):
                stop(f"{p} does not hold a dataset document")
            docs[n] = d
    return docs


def needed(docs, where):
    """STOP unless every dataset has a saved document and the build dataset reads data/build."""
    missing = [n for n in DATASETS if n not in docs]
    if missing:
        stop("no saved document for " + ", ".join(missing) + " under " + path(where, "datasets"))
    src = field(docs[BUILD], "source", BUILD)
    if src.get("kind") != "store" or src.get("path") != "data/" + BUILD:
        stop("the build dataset does not read data/build, so the page's build times would not move")


def build_doc(where):
    """The build times in the data/build document that the task's list of data saved under WORK/<where>, or None."""
    found = glob.glob(path(where, "**", "build.json"), recursive=True)
    if len(found) > 1:
        stop("more than one build.json under " + path(where))
    if not found:
        return None
    d = read_json(found[0])
    for doc in (d, d.get("data") if isinstance(d, dict) else None):
        if isinstance(doc, dict) and all(isinstance(doc.get(k), str) for k in TIMES):
            return {k: doc[k] for k in TIMES}
    stop("data/build was saved in a shape this script does not know")


def notes(man, steps):
    """What the run's last line adds for a person: held datasets, datasets not copied, and a build on main gone old."""
    held = [s["id"] + (" (its attached file is missing or wrong)" if s.get("lost") else "")
            for s in steps if s["do"] == "hold"]
    extra = sorted(set(man.get("files") or {}) - set(DATASETS))
    now = os.environ.get("SYNC_NOW")
    now = when(now) if now else datetime.datetime.now(datetime.timezone.utc)
    hours = int((now - when(man.get("data_generated_at"))).total_seconds() // 3600)
    # Each hourly build moves data_generated_at; 3 hours means at least two builds are missing.
    return ((f"; held {', '.join(held)}: the build has no rows for them" if held else "")
            + (f"; not copied: {', '.join(extra)}, which the manifest lists and this script does not know" if extra
               else "")
            + (f"; main's build is {hours} hours old, so the hourly GitHub build may have stopped" if hours >= 3
               else ""))


def version(vers, key):
    """The version versions.json gives document `key` (a whole number, 0 or more); STOP if it gives none."""
    v = vers.get(key)
    if not isinstance(v, int) or isinstance(v, bool) or v < 0:
        stop(f"versions.json gives no version for {key}")
    return v


def fetch():
    """Mode fetch: download the build in dash/ and check it, before anything else reads it.

    Starts from an empty WORK. Reads the commit main is on (git ls-remote) and
    downloads from that commit, so every file comes from the same build. Stops
    unless the manifest lists every dataset with non-empty totals, and each file
    has the bytes, sha256 and row count the manifest gives, rows for every core
    dataset and the build times, and readable times. Prints a FETCHED line.
    """
    unchanged()
    shutil.rmtree(WORK, ignore_errors=True)  # nothing from an earlier run is reused
    os.makedirs(path("files"))
    base = os.environ.get("SYNC_BASE")
    if not base:
        try:
            ls = subprocess.run(["git", "ls-remote", f"https://github.com/{REPO}", "refs/heads/main"],
                                capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as e:
            stop(f"could not read the main branch of {REPO} ({e})")
        commit = (ls.stdout.split() or [""])[0]
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            stop("could not read the main branch of " + REPO)
        base = f"https://raw.githubusercontent.com/{REPO}/{commit}/dash/"

    def get(name):
        """The bytes of dash/<name> at the chosen commit."""
        with urllib.request.urlopen(base + name, timeout=60) as r:
            return r.read()

    try:
        man = json.loads(get("manifest.json"))
    except Exception as e:  # noqa: BLE001
        stop(f"no manifest at {base} ({e})")
    files = man.get("files") or {}
    missing = [n for n in DATASETS if n not in files]
    if missing:
        stop("the manifest does not list " + ", ".join(missing))
    t = man.get("totals") or {}
    if not (t.get("grants", 0) > 0 and t.get("payments", 0) > 0 and t.get("votes", 0) > 0):
        stop("the manifest's totals are empty")
    for n in DATASETS:
        f = files[n]
        try:
            body = get(f["file"])
        except Exception as e:  # noqa: BLE001
            stop(f"{n}: could not download {f.get('file')} ({e})")
        if len(body) != f["bytes"] or hashlib.sha256(body).hexdigest() != f["sha256"]:
            stop(f"{n}: the file does not match its checksum")
        rows = json.loads(body).get("rows")
        if not isinstance(rows, list) or len(rows) != f["rows"]:
            stop(f"{n}: the file's rows are not what the manifest says")
        if not rows and n in CORE + [BUILD]:
            stop(f"the build has no {n} rows")
        when(f["built_at"])
        with open(path("files", n + ".json"), "wb") as out:
            out.write(body)
    times = read_json(path("files", BUILD + ".json"))["rows"][0]
    for k in TIMES:
        when(times.get(k))
    when(man.get("data_generated_at"))
    when(man.get("votes_generated_at"))
    save(man, "manifest.json")
    extra = sorted(set(files) - set(DATASETS))
    if extra:
        print("NOTE the manifest also lists " + ", ".join(extra) + ", which this script does not copy")
    print(f"FETCHED {base} | data {man.get('data_generated_at')} | votes {man.get('votes_generated_at')}"
          f" | totals {json.dumps(t)}")


def keeps(man, docs):
    """The file datasets whose attached file this run keeps, held ones included: {id: asset id}."""
    out = {}
    for n in FILES:
        f, d = man["files"][n], docs[n]
        m = BLOB.fullmatch(str(field(d, "source", n).get("url") or ""))
        if m and (not f["rows"] or f["sha256"] == d.get("fileSha256")):
            out[n] = m.group(1)
    return out


def check():
    """Print one read call for every attached file this run keeps."""
    unchanged()
    url, man, docs = dashboard(), load("manifest.json"), datasets("before")
    needed(docs, "before")
    keep = keeps(man, docs)
    save(keep, "check.json")
    for aid in sorted(set(keep.values())):
        print(f"READ {', '.join(n for n in FILES if keep.get(n) == aid)}: "
              + json.dumps({"action": "read", "url": url, "path": aid, "out_dir": path("current")}))
    if not keep:
        print("CHECK NONE: this run replaces every file")


def plan():
    """Mode plan: decide one step for each dataset and one for data/build, save them, and print them.

    A file dataset is held when the build has no rows for it (it keeps the file it
    has); replaced when the build's file is new, or its attached file is missing,
    unreadable or not what the dataset says (a repair); refreshed when only its
    build time moved; else the same. data/build is set when its times differ from
    the build's. Stops, changing nothing, when more than MAX_UNREADABLE attached
    files could not be read back. Prints an UPLOAD call for each file to upload
    (after a REPAIR line for a repair) and a line for every other step, then
    NOTHING NEW when no step changes anything.
    """
    unchanged()
    url, man, docs = dashboard(), load("manifest.json"), datasets("before")
    needed(docs, "before")
    chk, vers = load("check.json"), load("versions.json")
    if chk != keeps(man, docs):
        stop("check.json does not match the saved documents")
    steps, unreadable = [], []
    for n in FILES:
        f, d = man["files"][n], docs[n]
        src = field(d, "source", n)
        if src.get("kind") != "file":
            stop(f"{n}: the dataset is not an attached file")
        had = field(d, "updated", n).get("at")
        cur = BLOB.fullmatch(str(src.get("url") or ""))
        step = {"id": n, "built_at": f["built_at"]}
        if not f["rows"]:
            got = path("current", cur.group(1) + ".json") if cur else None
            if got and not os.path.exists(got):
                unreadable.append(n)
            lost = not got or not os.path.exists(got) or sha(got) != d.get("fileSha256")
            why = f"this build has no {n} rows, so the dashboard keeps its file from {had}"
            step.update(do="hold", lost=lost,
                        why=why + (", but that file is missing or not what the dataset says" if lost else ""))
            steps.append(step)
            continue
        broken = None
        if not cur:
            broken = "its url names no attached file"
        elif f["sha256"] == d.get("fileSha256"):
            got = path("current", cur.group(1) + ".json")
            if not os.path.exists(got):
                broken = "its attached file could not be read back"
                unreadable.append(n)
            elif sha(got) != d.get("fileSha256"):
                broken = "its attached file does not hold what the dataset says"
        if f["sha256"] != d.get("fileSha256") or broken:
            up = path("up", f"{n}-{f['sha256'][:8]}.json")
            os.makedirs(os.path.dirname(up), exist_ok=True)
            shutil.copyfile(path("files", n + ".json"), up)
            step.update(do="replace", why=broken, sha256=f["sha256"], file=up, version=version(vers, n))
        elif had is None or when(had) != when(f["built_at"]):
            step.update(do="refresh", version=version(vers, n))
        else:
            step.update(do="same")
        steps.append(step)
    if len(unreadable) > MAX_UNREADABLE:
        held = [n for n in unreadable if not man["files"][n]["rows"]]
        stop(f"{len(unreadable)} attached files could not be read back ({', '.join(unreadable)}): reads may be"
             " failing in this session, or the files were deleted; nothing was changed. If they were deleted,"
             " clearing those datasets' fileSha256 makes the next run upload them again"
             + (f", except {', '.join(held)}: this build has no rows for them, so no run uploads them until a build"
                " does, and until then they count toward this limit" if held else ""))

    build_row = read_json(path("files", BUILD + ".json"))["rows"][0]
    times = {k: build_row[k] for k in TIMES}
    now = build_doc("before-build")
    if now is None and vers.get("data/build") is not None:
        stop("versions.json gives data/build a version, but no data/build document was saved")
    step = {"id": "data/build"}
    if now == times:
        step.update(do="same")
    else:
        step.update(do="set", times=times, version=None if now is None else version(vers, "data/build"))
    steps.append(step)
    save(steps, "plan.json")

    for s in steps:
        if s["do"] == "replace":
            if s["why"]:
                print(f"REPAIR {s['id']}: {s['why']}")
            print(f"UPLOAD {s['id']}: " + json.dumps({"action": "publish", "url": url, "asset": True,
                                                      "file_path": s["file"]}))
        elif s["do"] == "set":
            print("BUILD TIMES " + s["times"]["data_built_at"])
        else:
            print(f"{s['do'].upper()} {s['id']}" + (f": {s['why']}" if s.get("why") else ""))
    if not any(s["do"] in ("replace", "refresh", "set") for s in steps):
        print(f"NOTHING NEW: the dashboard is on the build of {man.get('data_generated_at')}" + notes(man, steps))


def writes():
    """Mode writes: turn the plan into one batch of writes, and print it.

    Each replaced dataset points at an uploaded file that was read back into new/
    with exactly the planned bytes (by sha256), so an upload that did not land,
    or landed wrong, stops the run before anything is written. Every write but
    a first data/build carries the version it was planned against (if_version),
    so a document changed since the plan is not overwritten. A file read back
    that no dataset needs is named UNUSED; it stays attached.
    """
    unchanged()
    url, steps = dashboard(), load("plan.json")
    found = {}  # sha256 of each file read back into new/ -> the asset ids holding it
    for p in sorted(glob.glob(path("new", "*.json"))):
        aid = os.path.basename(p)[:-len(".json")]
        if ASSET.fullmatch(aid):
            found.setdefault(sha(p), []).append(aid)
    ops, wrote, used = [], [], set()
    for s in steps:
        if s["do"] == "replace":
            ids = found.get(s["sha256"]) or []
            if not ids:
                stop(f"{s['id']}: no file read back into {path('new')} holds the new {s['id']} file")
            used.add(ids[0])
            data = {"source": {"url": "/_blob/" + ids[0]}, "updated": {"at": s["built_at"], "by": BY},
                    "fileSha256": s["sha256"]}
            op = {"op": "update", "collection": "datasets", "doc_id": s["id"]}
        elif s["do"] == "refresh":
            data = {"updated": {"at": s["built_at"], "by": BY}}
            op = {"op": "update", "collection": "datasets", "doc_id": s["id"]}
        elif s["do"] == "set":
            data = s["times"]
            op = {"op": "set", "collection": "data", "doc_id": "build"}
        else:
            continue
        op["file_path"] = save(data, "w", s["id"].replace("/", "-") + ".json")
        if s.get("version") is not None:
            op["if_version"] = s["version"]
        ops.append(op)
        wrote.append({"id": s["id"], "do": s["do"], "why": s.get("why"), "data": data})
    if not ops:
        stop("the plan has nothing to write")
    save(wrote, "writes.json")
    for a in sorted({a for ids in found.values() for a in ids} - used):
        print(f"UNUSED {a}: read back, but no dataset needs it; it stays attached")
    print("BATCH " + json.dumps({"action": "batch", "url": url, "writes": ops}))


def verify():
    """Mode verify: check every write against the documents saved after the batch, and print the report.

    Prints a PROBLEM line for each write not found as written, then a SUMMARY line
    and VERIFIED, or NOT VERIFIED when any write is not confirmed.
    """
    unchanged()
    wrote, man, steps = load("writes.json"), load("manifest.json"), load("plan.json")
    after, build = datasets("after"), build_doc("after-build")
    problems = []
    for w in wrote:
        if w["id"] == "data/build":
            if build != w["data"]:
                problems.append("data/build: the saved build times are not the ones written")
            continue
        d = after.get(w["id"])
        if d is None:
            problems.append(f"{w['id']}: no saved document under {path('after', 'datasets')}")
            continue
        at = field(d, "updated", w["id"]).get("at")
        if at != w["data"]["updated"]["at"]:
            problems.append(f"{w['id']}: updated.at is {at}, expected {w['data']['updated']['at']}")
        if "source" in w["data"] and (field(d, "source", w["id"]).get("url") != w["data"]["source"]["url"]
                                      or d.get("fileSha256") != w["data"]["fileSha256"]):
            problems.append(f"{w['id']}: its file is not the one written")
    replaced = [w["id"] for w in wrote if w["do"] == "replace"]
    repaired = [w["id"] for w in wrote if w["do"] == "replace" and w["why"]]
    refreshed = [w["id"] for w in wrote if w["do"] == "refresh"]
    times = any(w["do"] == "set" for w in wrote)
    note = notes(man, steps)
    for p in problems:
        print("PROBLEM " + p)
    if problems:  # say what was planned, not what was done: a refused batch writes nothing
        bad = sorted({p.split(":", 1)[0] for p in problems})
        print("SUMMARY " + (f"none of the {len(wrote)} writes is confirmed" if len(bad) == len(wrote)
                            else f"{len(bad)} of the {len(wrote)} writes not confirmed ({', '.join(bad)})")
              + f"; planned: replace {len(replaced)}, refresh {len(refreshed)}, build times "
              + ("to write" if times else "unchanged") + note)
        print("NOT VERIFIED")
        return
    print("SUMMARY replaced " + (", ".join(replaced) or "none")
          + (f" (repaired {', '.join(repaired)})" if repaired else "")
          + f"; refreshed {len(refreshed)}; build times {'written' if times else 'unchanged'}" + note
          + f"; data as of {man.get('data_generated_at')}, votes as of {man.get('votes_generated_at')}")
    print("VERIFIED")


if __name__ == "__main__":
    # One mode per run, named by the first argument; no mode, or an unknown one, prints the docstring as a STOP.
    modes = {"fetch": fetch, "check": check, "plan": plan, "writes": writes, "verify": verify}
    modes.get(sys.argv[1] if len(sys.argv) > 1 else "", lambda: stop(__doc__))()
