"""HTTP for the build scripts: requests that retry what is worth retrying, and GitHub's APIs.

  request(url, headers, data)       one GET (a POST when `data` is given) -> the response body as bytes
  request_json(url, headers, data)  the same -> the body parsed as JSON
  gh(path, params)                  one GitHub REST call -> its parsed JSON
  gh_paged(path, params, cap)       every item of a paged GitHub list, following its Link headers
  gh_graphql(query, variables)      one GitHub GraphQL query -> its "data"

A request is tried up to ATTEMPTS times. After a rate limit (a 429, or a 403 that GitHub marks as one) it waits as
long as the response asks, at most two minutes; after a server error (500, 502, 503, 504), a dropped connection, a
timeout or a body that is cut short, about 3, 9, 27 and then 60 seconds. Any other HTTP error, such as a plain 403 or
a 404, is raised at once, and so is the error of the last try. GITHUB_TOKEN, when set, is sent to api.github.com only.

build_data.py and build_votes.py import this file from the folder they are in.
"""
import http.client
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
USER_AGENT = "canton-devfund-dashboard-build"
TIMEOUT = 60                          # seconds for one request
ATTEMPTS = 5                          # tries per request
RETRY_HTTP = {500, 502, 503, 504}     # server errors worth another try
NEXT_RE = re.compile(r'<([^>]+)>\s*;\s*rel="next"')


def log(msg):
    """Write one line of the build log (stderr)."""
    sys.stderr.write(msg + "\n")


def _backoff(attempt):
    """Seconds to wait before retry `attempt` (1, 2, ...): about 3, 9, 27, 60."""
    return min(60, 3 ** attempt) + random.uniform(0, 1)


def _rate_limit_wait(headers):
    """Seconds GitHub asks us to wait after a rate-limit response (at most 2 minutes).

    Retry-After (a secondary limit) wins; else X-RateLimit-Reset when no requests remain (the primary limit); else a
    minute, as GitHub advises.
    """
    retry_after = (headers.get("Retry-After") or "").strip()
    if retry_after.isdigit():
        return min(int(retry_after) + 1, 120)
    reset = (headers.get("X-RateLimit-Reset") or "").strip()
    if headers.get("X-RateLimit-Remaining") == "0" and reset.isdigit():
        return min(max(5, int(reset) - int(time.time()) + 1), 120)
    return 60


def _fetch(url, headers, data=None, parse=None):
    """One request with the retries described at the top -> (body, response headers). With `parse`, the body is
    parse(bytes) instead, and a body it cannot parse (a cut-short one, say) is tried again too."""
    for attempt in range(1, ATTEMPTS + 1):
        last = attempt == ATTEMPTS
        try:
            req = urllib.request.Request(url, data=data, headers=headers)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                body = r.read()
                return (parse(body) if parse else body), r.headers
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                hdrs = e.headers if e.headers is not None else {}
                try:
                    text = e.read().decode("utf-8", "replace").lower()
                except Exception:
                    text = ""
                limited = (e.code == 429 or "rate limit" in text
                           or hdrs.get("Retry-After") or hdrs.get("X-RateLimit-Remaining") == "0")
                if last or not limited:
                    raise
                wait, why = _rate_limit_wait(hdrs), f"HTTP {e.code} (rate limited)"
            elif e.code in RETRY_HTTP and not last:
                wait, why = _backoff(attempt), f"HTTP {e.code}"
            else:
                raise
        except (OSError, http.client.HTTPException, ValueError) as e:
            # OSError covers URLError, refused and reset connections and timeouts; ValueError a body `parse` rejects.
            if last:
                raise
            wait, why = _backoff(attempt), f"{type(e).__name__}: {e}"
        log(f"  {why} on {url[:120]}; retry {attempt}/{ATTEMPTS - 1} in {wait:.0f}s")
        time.sleep(wait)
    raise RuntimeError("giving up: " + url)  # not reached


def _json(body):
    """A response body parsed as JSON."""
    return json.loads(body.decode("utf-8"))


def request(url, headers, data=None):
    """GET `url` (POST when `data` is given) with `headers` -> the response body as bytes."""
    return _fetch(url, headers, data)[0]


def request_json(url, headers, data=None):
    """Like request(), with the body parsed as JSON."""
    return _fetch(url, headers, data, parse=_json)[0]


def _gh_headers(url):
    """Headers for a GitHub API call to `url`, with GITHUB_TOKEN when it is set and the call goes to api.github.com
    (the REST API allows far more requests with a token)."""
    h = {"Accept": "application/vnd.github+json", "User-Agent": USER_AGENT, "X-GitHub-Api-Version": "2022-11-28"}
    tok = os.environ.get("GITHUB_TOKEN")
    if tok and url.startswith(API + "/"):
        h["Authorization"] = "Bearer " + tok
    return h


def _gh_url(path, params=None):
    """The URL of a GitHub REST path ("/repos/<owner>/<name>/labels") or full api.github.com URL, with `params` added
    to its query string."""
    url = path if path.startswith("https://") else API + path
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    return url


def gh(path, params=None):
    """GET one GitHub REST path, with optional query parameters -> the parsed JSON."""
    url = _gh_url(path, params)
    return _fetch(url, _gh_headers(url), parse=_json)[0]


def gh_paged(path, params=None, cap=None):
    """Yield every item of a paged GitHub REST list, following Link: rel="next".

    Asks for 100 items a page unless `params` says otherwise, and stops after `cap` items when one is given. A next
    link that leaves api.github.com is refused.
    """
    params = dict(params or {})
    params.setdefault("per_page", 100)
    url, seen = _gh_url(path, params), 0
    while url:
        data, headers = _fetch(url, _gh_headers(url), parse=_json)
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


def gh_graphql(query, variables):
    """Run a GitHub GraphQL query -> its "data". GraphQL needs a token even for public data, and reports errors in
    the body of an HTTP 200, so they are raised here."""
    if not os.environ.get("GITHUB_TOKEN"):
        raise RuntimeError("GitHub GraphQL needs GITHUB_TOKEN")
    url = API + "/graphql"
    body = json.dumps({"query": query, "variables": variables}).encode()
    out = request_json(url, {**_gh_headers(url), "Content-Type": "application/json"}, data=body)
    if out.get("errors"):
        raise RuntimeError(f"GraphQL error: {out['errors']}")
    return out["data"]
