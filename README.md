# Fish Shop Dashboard

A multi-location dashboard for Fish Shop. It shows sales, discounts & comps, labor and menu items,
lets you compare locations and time periods, and controls who can see what. Data comes from the
**Toast API**, logins go through **Cloudflare Access**, and everything runs on free tiers.

| Tab | What you get |
|---|---|
| **Overview** | KPIs (net sales, orders, avg check, guests, discounts, labor $, labor %, sales per labor hour), each with change vs. the comparison period. Trend chart by day/week/month (total vs. comparison, or one line per location), plus a location summary table |
| **Forecasting** | The coming Monday–Sunday week by day and store (with an 80% range, last year's same week and what's driving each day), any day of it by the half-hour (today: booked half-hours, then forecast), this week and the fiscal year booked plus forecast, weekly actual vs forecast, and how past forecasts did. See [`forecast/`](forecast/README.md) |
| **Compare locations** | Full scorecard (net/day, avg check, per guest, discount %, voids, labor %, SPLH, OT), location-vs-location bars for any metric, average day by weekday, and average sales by hour |
| **Sales mix** | Sales category, dining option (dine in / take out / online / 3rd party) and revenue center, with share of sales by location and change vs. the comparison period |
| **Discounts & comps** | Totals, % of gross, top discounts vs. comparison, discount % by location and over time, a discount × location table, and **comps by approving manager** |
| **Labor** | Labor $, labor %, hours, OT, SPLH, labor $ per guest. Trend by location, and breakdowns by location and by job |
| **Menu items** | Top items with quantity, net sales, average price and change |
| **Admin** | Add users and choose which **locations** and **sections** (sales, discounts, labor, items) each one can see. Every change is written to an audit log |

The filters apply to every tab. **Date range** presets: today, yesterday, last 7/30/90/365 days,
week/month/quarter/year to date, last week/month/quarter/year, or a custom range. **Compare to**:
same period last year matched by weekday (the default: a Saturday is compared with a Saturday),
the same calendar dates last year, the previous period, or a custom range. You can also group by
day/week/month and pick locations from the **Locations** dropdown: *All locations* first, then
each location. Clicking a name shows only that location; tick the boxes beside names to combine
several. The tabs and filters stay at the top of the screen while you scroll; on a phone the
filters fold behind a summary button. The filters are saved in the URL, so a bookmarked or shared
link opens the same view. Every table can be sorted and exported to CSV, and its first column
stays put when a wide table scrolls sideways. Light and dark mode are both supported.

The KPI tiles are grouped into Sales, Discounts and Labor, and each has a small trend line for the
selected dates (dashed: the comparison period). On Overview and Labor, clicking a tile shows that
metric in the trend chart below it.

## Architecture (all free tier)

```
 Toast API ──(every 2h, GitHub Actions)──▶ etl/ (Node, no dependencies)
                                               │ daily aggregates
                                               ▼
 Browser ──▶ Cloudflare Access (login) ──▶ Cloudflare Worker ──▶ Cloudflare D1 (SQLite)
             email PIN / Google / MS        /api/* + permission      sales, mix, items,
                                            checks, static UI        discounts, labor, users
```

- **Cloudflare Access** (Zero Trust, free for up to 50 users) decides who can sign in.
- The **Worker** checks the Access JWT itself, then looks the email up in the `users` table to
  decide which locations and sections that person can see. These rules are enforced in the API,
  not only hidden in the UI. Someone who gets past Access but isn't in the table still gets a 403.
- **D1** stores *daily aggregates*, not raw checks. That keeps queries fast and well inside the
  free limits (5 GB storage, 5M rows read/day).
- The **ETL** runs in **GitHub Actions**, not in a Worker cron, because the Workers free plan
  only allows 10 ms of CPU per run. That isn't enough to process a day of Toast orders.
- The **UI** is plain HTML/JS with [Apache ECharts](https://echarts.apache.org) (Apache-2.0),
  served locally from `public/vendor`. There's no build step.

Why not Metabase, Grafana or Superset? They all need a server you run and pay for. Metabase's
per-location row permissions ("sandboxing") are also a paid feature. This stack costs $0 and
enforces per-location permissions itself.

## Try it locally with demo data

```bash
npm install
cp .dev.vars.example .dev.vars          # AUTH_MODE=dev signs you in as DEV_USER_EMAIL
npm run db:migrate:local
npm run demo:seed                       # ~2 years of fake data for 3 demo locations
npm run dev                             # http://localhost:8787
```

To test a restricted user, change `DEV_USER_EMAIL` in `.dev.vars` to `pb.manager@example.com`
(a demo viewer who can only see Pacific Beach) and restart `npm run dev`.

## Production setup

### 1. Toast API credentials
1. In Toast Web, go to **Integrations → Toast API access** and create a *Standard API access*
   credential with **read-only** scopes for orders, labor (including employees and jobs),
   configuration and restaurants. If your account doesn't show API access, ask your Toast rep to
   enable it.
2. Note the **client ID** and **client secret**, and each location's **restaurant GUID**.
3. Copy `config/locations.example.json` and fill in one entry per location. `id` is a short code
   such as `PL` that the dashboard uses in permissions. `salariedLaborPerDay` (optional) adds
   salaried managers' daily cost to labor, because Toast time entries only cover hourly staff.

### 2. Cloudflare database and Worker
```bash
npx wrangler login
npx wrangler d1 create fishshops        # copy the database_id into wrangler.toml
npm run db:migrate:remote
```
Run `npm run deploy`, or connect the repo under *Workers & Pages → Create → Import a repository*
(deploy command `npx wrangler deploy`) so every push to `main` deploys. Then, in the Worker's
**Settings → Variables and Secrets**, add a **secret** `BOOTSTRAP_ADMINS` with your email, so you
can't lock yourself out. `keep_vars = true` in `wrangler.toml` stops deploys from erasing it.
The `Database migrations` GitHub workflow creates or updates the tables using the secrets from step 4. Wrangler prints the dashboard URL (`https://fishshops-dashboard.<you>.workers.dev`).
You can add a custom domain later under the Worker's **Settings → Domains & Routes**.

### 3. Cloudflare Access (logins)
1. In the Cloudflare dashboard, open **Zero Trust**. Pick a team name (for example `fishshop`),
   which gives you `fishshop.cloudflareaccess.com`, and choose the Free plan.
2. Under **Settings → Authentication**, add login methods. *One-time PIN* (a code sent by
   email) works for everyone; Google or Microsoft are optional.
3. Under **Access → Applications → Add an application → Self-hosted**, enter the dashboard's
   hostname. Add an **Allow** policy that lists the emails (or email domain) allowed to sign in.
   You can also turn on Access from the Worker's **Settings → Domains & Routes** page.
4. Copy the application's **Audience (AUD) tag**. In `wrangler.toml`, set `ACCESS_AUD` to that tag
   and `ACCESS_TEAM_DOMAIN = "fishshop.cloudflareaccess.com"`, then run `npm run deploy` again.

Until both values are set, the API refuses every request (it fails closed).

### 4. Scheduled sync (GitHub Actions)
Under **Settings → Secrets and variables → Actions**, add these repository secrets:

| Secret | Value |
|---|---|
| `TOAST_CLIENT_ID` / `TOAST_CLIENT_SECRET` | From step 1 |
| `LOCATIONS_JSON` | The contents of your filled-in locations JSON |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → Workers & Pages (right sidebar) |
| `CLOUDFLARE_API_TOKEN` | My Profile → API Tokens → Create token → Custom, permission **Account · D1 · Edit** |
| `D1_DATABASE_ID` | The `database_id` from step 2 |

Optional repository variables: `TOAST_API_HOST` (defaults to `https://ws-api.toasttab.com`)
and `OVERTIME_MULTIPLIER` (defaults to `1.5`).

**Test Toast first:** once the `TOAST_CLIENT_ID`, `TOAST_CLIENT_SECRET` and `LOCATIONS_JSON`
secrets are set, run *Actions → Toast connection check*. It signs in and reads one day for each
location, then reports net sales, labor and any missing Toast permissions in the run summary. It
writes nothing and doesn't need the Cloudflare secrets.

`.github/workflows/toast-sync.yml` refreshes today hourly, started by the Worker's cron trigger (see *Reliable scheduling* below). Each morning it
also re-syncs the last 7 days, so late edits and tip adjustments are picked up. **History** is
loaded by `.github/workflows/toast-backfill.yml`. Every night it works backwards from the
earliest loaded day toward its `from` date (default 2025-01-01), and stops after 60,000 D1 rows
written so it stays under the free plan's 100k/day. Once history is complete it does nothing. To
go further back, run *Actions → Toast history backfill → Run workflow* with an earlier date. A
second step re-pulls the last 14 months of hourly sales with their half-hours (recorded since
migration `0011`, for the forecast's half-hour card), 8,000 D1 rows a night until it's done
(`node etl/src/index.js --backfill --half-hours-only`); raise *half_hour_max_rows* on a paid plan. For a
one-off date range, use *Toast sync → Run workflow* with a start and end date. Tick
*revenue_centers_only* to rewrite only the revenue center numbers for that range: a few dozen D1
rows per location-day instead of several hundred, for re-pulling history after a change to how
revenue centers are assigned.

You can also run the sync by hand: `node etl/src/index.js --start 2025-01-01 --end 2025-06-30`
with the same environment variables set. Add `--out file.sql` to write SQL to a file instead of
sending it to D1.

**Reliable scheduling:** GitHub's free scheduler often skips runs, so the Worker's cron triggers
(`[triggers]` in `wrangler.toml`) start the sync instead: hourly at :17, plus 4:40am Pacific for
the 7-day recheck. They need a Worker **secret** `GITHUB_DISPATCH_TOKEN`: a fine-grained GitHub
token limited to this repository with **Actions: Read and write** permission. GitHub's own
schedule keeps only the 4:40am 7-day re-sync as a backup.

**7shifts:** the *7shifts* tab (users with the **7shifts** box ticked in Admin, for their own locations; Toast labor and sales figures follow the Labor and Sales permissions) compares scheduled labor from 7shifts with actual
labor from Toast and shows the next 14 days of schedule. Add a GitHub secret
`SEVENSHIFTS_ACCESS_TOKEN` (7shifts → Settings → Developer tools → Access tokens); each Toast sync
then also loads published shifts for the last few days and the next 14. GMs add
scheduled hours but no dollars, whatever role they work: anyone whose 7shifts user type is *employer*,
any shift in the General Manager role, and any wage above $100/hour (a salary, not an hourly rate), because Toast has no wage for GMs either. To reload past schedules, run
*Toast sync* with a start date and *sevenshifts_only* ticked. Run *Actions → 7shifts
connection check* to confirm the token and how 7shifts locations match the dashboard's (names are
matched; add `"sevenShiftsId": <id>` to a location in `LOCATIONS_JSON` to pin one). File Toast jobs
under 7shifts roles in *Admin → Category groups → Labor jobs*; the Labor and 7shifts tabs then group
jobs by role (each role expands to its jobs). The tab also has a **Log book** section with every
7shifts log book entry for the user's assigned locations, filterable by location, category and
text. Each entry and comment shows the date and time it was posted, in the location's time zone.
Each entry's **Share** button sends it as text (email, text message or copy, with a link back to that
day in the dashboard; on a computer, Gmail and Outlook open a new email in the browser too) or as a picture of the entry with its photos (the phone's share sheet; on a
computer, copy or download). It all goes through the viewer's own apps; the dashboard sends nothing.
Each sync refreshes recent days; run *Toast sync* with *logbook_all* ticked to reload all history.
Attachments open through the Worker, which needs the same token as a Worker **secret**
`SEVENSHIFTS_ACCESS_TOKEN` (Workers & Pages → fishshops-dashboard → Settings → Variables and Secrets).

> GitHub pauses scheduled workflows after 60 days with no activity in the repo. If that happens,
> re-enable the workflow from the Actions tab.

### 5. Give people access
Sign in as a bootstrap admin, open **Admin → Add user**, and enter the email the person will
sign in with. Then choose:
- **Role**: *Admin* sees everything and can manage users. *Viewer* sees only what's ticked.
- **Locations**: specific locations, or *All locations*, which also covers locations you add later.
- **Sections**: Sales, Discounts & comps, Labor, Menu items. A viewer without Labor never gets
  labor data from the API, and one without Discounts gets sales numbers with gross/discount/void
  fields removed.

**Category groups** (Admin tab): combine Toast sales categories, dining options, revenue
centers or discount names into reporting groups, e.g. "Draft", "Draft Beer" and "HH Draft" → "Beer". Groups are
applied when the dashboard reads data, so they cover all history immediately and never change the
stored Toast data.

People also have to be allowed by an Access policy to be sent a sign-in code; Access sends
nothing, and shows no error, to anyone else. The Admin tab keeps one policy up to date for you:
create a reusable Access policy (e.g. "Dashboard users"), attach it to the dashboard's Access
application, put its ID in `ACCESS_POLICY_ID` and your account ID in `CF_ACCOUNT_ID` in
`wrangler.toml`, and add a Worker secret `CF_ACCESS_TOKEN`: an API token (My Profile → API Tokens →
Create custom token) with the account permission **Access: Apps and Policies → Edit**. Saving,
disabling or removing a user then rewrites that policy to the active users plus `BOOTSTRAP_ADMINS`,
and the nightly cron re-applies it. Other policies on the application are left alone.

## How numbers are calculated

| Metric | Definition |
|---|---|
| Gross sales | Pre-discount price of every non-voided item. Gift card sales/reloads and house-account payments are excluded, as in Toast |
| Discounts | Item-level plus check-level discounts and comps |
| Net sales | Gross sales − discounts. Tax, tips and service charges are tracked separately |
| Voids | Value of voided items, checks and orders |
| Avg check | Net sales ÷ orders |
| Labor $ | Regular hours × wage + OT hours × wage × 1.5, from Toast time entries, plus any configured salaried cost per day |
| Labor % | Labor $ ÷ net sales |
| SPLH | Net sales ÷ labor hours |
| Hour of day | Hour the order was opened, in the location's time zone |
| Revenue center | The order's revenue center in Toast. Orders Toast saved without one (for example DoorDash orders sent in before the integration had a revenue center) go to the revenue center whose name starts their dining option's name ("DoorDash - Delivery" → DoorDash); the rest show as Unspecified |
| Item sales | Check-level discounts are spread across the items on each check, so item totals add up to net sales |

When you first connect Toast, compare one day per location against Toast's **Sales Summary**
report. If your Toast setup counts something differently (for example, service charges inside
net sales), adjust `etl/src/transform.js`.

## Project layout

```
db/migrations/     D1 schema (aggregates + users/permissions + audit log)
etl/src/           Toast client, transforms, SQL builder, sync CLI, demo-data generator
worker/src/        Cloudflare Worker: Access JWT check, permissions, JSON API, admin API
public/            Dashboard UI (HTML/CSS/JS + vendored ECharts)
.github/workflows  Scheduled Toast sync, CI tests
```

`npm test` runs unit tests for the Toast transforms, SQL escaping and Access JWT verification.
