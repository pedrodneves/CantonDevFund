# CantonDevFund

The public dashboard of the Canton Development Fund, at <https://devfund.canton.foundation/>.
It shows what the fund has committed and paid, and how its proposals, milestones and votes stand. The figures are rebuilt every hour from public
GitHub data, GitVote's vote comments and the Lighthouse payment feed.

## What the page shows

- Headline figures: CC committed, paid on-chain and still to pay; grants and teams; milestones
  waiting on a vote or a payment; proposals funded; median days to approval; on-chain payments.
- Where the committed money is, committed and paid over time, and paid by month.
- Milestones by status, what happens to proposals (submitted, open, approved, closed) and how
  long approval takes.
- Teams by committed CC and teams funded over time. A joint grant, paid to two or more teams,
  counts toward each by its share; money it sets aside for recipients its proposal doesn't name
  (third-party auditors, say) shows in its split but counts toward no team.
- The milestones waiting on the fund, the latest payments and the coverage of the RFPs.
- A per-grant ledger and every proposal and milestone vote, both searchable.
- How the numbers are worked out, at the foot of the page.

## How the data flows

```
canton-foundation/canton-dev-fund on GitHub          Lighthouse (on-chain payments)
  proposals, milestone issues, pull requests,                 |
  GitVote comments                                            |
        |                                                     |
        +--> scripts/build_data.py  --> data.json  <----------+
        +--> scripts/build_votes.py --> votes.json
                         |
                         v
        scripts/make_dash_data.py --> dash/<id>.json + dash/manifest.json
                         |
                         v
        Vercel: index.html --> site/runtime.js --> site/dashboard.html + site/dashboard.js
                (+ site/index.css, site/dashboard.css)
```

1. **Hourly build.** `.github/workflows/update-data.yml` runs every hour. Each run queues the
   next one, which waits out the `hourly` environment's 55-minute timer; a cron schedule restarts
   the chain if it ever stops, and "Run workflow" builds at once.
2. **data.json.** `build_data.py` reads the approved grants, milestones, proposals and RFPs from
   GitHub and the payments from Lighthouse. `check_data.py` refuses a file with no grants, no
   Lighthouse source, nothing committed, or a fall of more than 20% in grants, committed or paid;
   nothing is committed then, and the last good files stay.
3. **votes.json.** `build_votes.py` keeps the latest GitVote vote on every proposal and milestone.
   If it fails, or `check_votes.py` refuses the file, the last good votes.json stays and data.json
   still updates.
4. **dash/.** `make_dash_data.py` turns the two files into one row file per dataset and a
   manifest with each file's size, sha256 and row count. It refuses to write files that disagree
   with the pipeline's own totals; the last files then stay.
5. **Commit.** The run commits whatever changed and pushes it to `main`. Vercel deploys every push
   to `main`, so the new files are live a minute or so later (see Hosting).
6. **The page.** `index.html` loads the styles (`site/index.css`, `site/dashboard.css`), `site/theme.js`, d3 and `site/runtime.js`. The runtime fetches the dashboard
   (`site/dashboard.html` and `site/dashboard.js`) and the data in `dash/`. It uses a data file
   only if its size, sha256 and row count match the manifest, so the figures on screen always come
   from one build. It looks for a newer build every 10 minutes and redraws only what changed.

## What is where

| Path | What it is |
| --- | --- |
| `index.html` | The page the site opens with: security policy, loading note, skip links, status line. |
| `site/index.css`, `site/dashboard.css` | The styles: `index.css` for `index.html` (fonts, background, loading note), `dashboard.css` for the dashboard (theme tokens, layout, light theme, print). |
| `site/theme.js` | Applies the colour theme before the page first paints: the device's light or dark setting, unless the reader picked the other with the switch in the bar at the top. It also gives that switch, in `site/dashboard.js`, the functions to change the theme and keep the choice (`window.cdfTheme`). |
| `site/runtime.js` | Loads the dashboard and its data, checks every file against the manifest, retries failed loads, redraws on new data. |
| `site/dashboard.html`, `site/dashboard.js` | The dashboard itself: markup; calculations, charts, tables and controls. |
| `site/fonts/` | IBM Plex Sans and Plex Mono, the Canton Foundation typefaces, from the Fontsource package, with their licence (`OFL.txt`). |
| `site/d3.v7.9.2.min.js` | The d3 charting library, with its licences (`d3.LICENSE.txt`, `d3.THIRD-PARTY.txt`). |
| `Canton-Foundation-Logo-Yellow.png` | The logo on the dark theme: yellow C and white wordmark, the same file as on wallets.canton.foundation. |
| `Canton-Foundation-Logo-Dark.svg` | The logo on the light theme and in print (dark lines). |
| `favicon.png` | The Canton Foundation "CF" icon shown in the browser tab. |
| `data.json` | Grants, milestones, payments, proposals and RFPs, from `build_data.py`. |
| `votes.json` | One record per proposal or milestone vote, from `build_votes.py`. |
| `dash/` | The files the page reads: `manifest.json` and one `<id>.json` per dataset, from `make_dash_data.py`. |
| `scripts/build_data.py` | Builds `data.json`. Its opening comment sets out the sources and counting rules. |
| `scripts/build_votes.py` | Builds `votes.json`. Its opening comment explains how GitVote comments are read. |
| `scripts/make_dash_data.py` | Builds `dash/` from `data.json` and `votes.json`. |
| `scripts/fetch.py` | The HTTP requests of both build scripts: retries, GitHub's REST and GraphQL APIs. |
| `scripts/check_data.py`, `scripts/check_votes.py` | The hourly build's checks of a new `data.json` and `votes.json` before they are committed. |
| `.github/workflows/update-data.yml` | The hourly build described above. |
| `vercel.json` | Vercel's settings for the site: two security headers on every response. |
| `.vercelignore` | What Vercel leaves out of every deployment: local secrets, the build scripts, the workflow. |
| `workbook.json` | An early snapshot of the figures (August 2026). Nothing reads or updates it. |

## Hosting

- **Vercel serves the site:** the `canton-dev-fund` project on the Canton Foundation's Vercel team,
  connected to this repository. Every push to `main`, the hourly build's included, goes live at
  <https://devfund.canton.foundation/>. Other branches and pull requests get preview deployments.
  There is no build step: Vercel serves the repository's files as they are.
- **The domain:** in the Cloudflare zone of `canton.foundation`, `devfund` is a CNAME record to the
  target Vercel gives for it, `ef3c827997106688.vercel-dns-016.com`, set to DNS only so that Vercel
  serves it and issues its certificate. A TXT record on `_vercel.canton.foundation` proves to Vercel
  that the Foundation controls the name; the zone's other Vercel sites have their own TXT records there.
- **Caching:** Vercel has browsers check every file with it on each load, and clears its own cache on
  each deploy, so new data shows as soon as a deploy is live.
- **The old address,** <https://pedrodneves.github.io/CantonDevFund/>, is GitHub Pages serving the
  `pages-redirect` branch: one page that forwards every visitor to the new address.

## Running the scripts locally

The scripts need Python 3 (the workflow uses 3.12) and nothing outside the standard library.
They read their keys from environment variables:

- `GITHUB_TOKEN`: a GitHub token. Reading public repositories is enough.
- `LIGHTHOUSE_API_KEY`: the Lighthouse API key, for the payments. Without it, pass
  `--payments-cache data.json` to reuse the payments of the committed `data.json`.

Never commit a key. If you keep them in a file, use `.env.local`: git ignores every `.env*` file except `.env.example`.
The scripts do not read it themselves, so load it into your shell first
(`set -a; . ./.env.local; set +a`).

Without `--out`, the scripts overwrite the committed `data.json` and `votes.json`, so write
somewhere else when trying things out:

```sh
python3 scripts/build_data.py --payments-cache data.json --out /tmp/data.json
# or, with LIGHTHOUSE_API_KEY set:  python3 scripts/build_data.py --out /tmp/data.json
python3 scripts/build_votes.py --out /tmp/votes.json
python3 scripts/make_dash_data.py /tmp/data.json /tmp/votes.json /tmp/dash
```

To look at the page, serve the repository folder over HTTP (the runtime fetches its files, so
opening `index.html` from disk does not work) and open <http://localhost:8000/>:

```sh
python3 -m http.server 8000
```

## Rules for changes

- **`data.json`, `votes.json` and `dash/` are written by the hourly job, not by hand.** Change the
  scripts instead; the next run overwrites any hand edit, and a `dash/` file that no longer
  matches its manifest is not shown.
- **The runtime and the page must work with each other's previous version.** A load normally gets
  `site/runtime.js`, the page, its script and its styles from the same deploy, but one that straddles a deploy
  can mix them. So a runtime change must keep working with the previous page, and a page change
  that needs a newer runtime must go out after that runtime.
- **Styles go in the CSS files, never in the HTML.** `site/index.css` and `site/dashboard.css`
  hold every style; no `<style>` block or `style=""` attribute in `index.html` or
  `site/dashboard.html`. The security policy in `index.html` refuses inline styles, so they would
  not apply anyway. Scripts may set an element's style properties (the charts' positions and colours).
- **`site/dashboard.js` reaches the runtime only through the `dash` object** (`calc`, `data`,
  `draw`) and d3, and `site/theme.js` only through `window.cdfTheme`; the opening comments of
  those files describe them. The page names its logos by their paths next to `index.html`; `site/index.css` names the fonts'
  files relative to itself (`fonts/`).
- **A drawing that measures its element's width needs `data-resize` on that element** in
  `site/dashboard.html`; the runtime redraws only those when a width changes.
- **No table scrolls sideways, and none scrolls inside the page on a phone or touch screen.** Where a
  table would not fit its card, each row shows as a card (votes from 1,120px down, the other tables
  from 910px down; `site/dashboard.css`). On a phone or any touch screen each table lists its first 5
  rows, with a "Show N more" button for the rest (`tableDraw` and `foldRows` in `site/dashboard.js`).
  A new table follows both: give it a card layout and draw it with `tableDraw`.
- **The look follows the Canton Foundation theme of wallets.canton.foundation:** its brand colours
  (Canton Black `#030206`, Canton White, Canton Yellow, lilac, purple), the light palette on `#F5F4EF`,
  and IBM Plex. Colours are set as tokens at the top of `site/dashboard.css` and in its
  light-theme block; change them there, not in the rules below them. The print block repeats most
  of the light values, and the page's background is also in `site/index.css` and `site/theme.js` (the
  browser's bar colour); change those with them.
- **A new joint grant needs its split in `JOINT_SPLITS`** (`scripts/build_data.py`): each team's
  CC as the funding section of its proposal gives them, or `None` for each when it gives none (the
  split then follows the payments). Look for a second team in the funding section even when the
  organization field names one. Money set aside for recipients the proposal doesn't name (auditors
  still to be chosen, say) goes in the split under a name listed in `UNNAMED_RECIPIENTS`: the grant's
  split shows it, but it is not counted as a team. The hourly build's check warns about a grant whose organization
  field names several teams but has no entry (shown split evenly), and about a payment whose
  reason names a team its grant doesn't list.
- **The dataset ids are listed twice:** `DATASETS` in `scripts/make_dash_data.py` and `IDS` in
  `site/runtime.js`. A new dataset needs both.
- **To stop the hourly builds, disable the workflow.** Cancelling a waiting run does not stop the
  chain. The `hourly` environment must keep its timer and must not be deleted or renamed.

## Where the data comes from

- **Grants, milestones, proposals and RFPs:** the
  [canton-foundation/canton-dev-fund](https://github.com/canton-foundation/canton-dev-fund)
  repository on GitHub: its proposal files, the pull requests that add them, one issue per
  milestone, and the RFP list in its strategic roadmap.
- **Votes:** GitVote's comments on the proposal pull requests and milestone issues of that
  repository.
- **Payments:** the Lighthouse feed of the fund's on-chain payments (coupons), which needs an API
  key.

The counting rules (what counts as committed, paid or waiting) are set out at the top of
`scripts/build_data.py` and at the foot of the dashboard.
