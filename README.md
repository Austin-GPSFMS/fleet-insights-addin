# Fleet Insights — MyGeotab Add-In (GPSFMS)

GPSFMS's own replacement for the GoAnalytics homepage: pick any set of MyGeotab exception
rules (telematics **and** camera rules — GO Focus / Surfsight events arrive in MyGeotab as
`ExceptionEvent`s), give each a point weight, and see whether the fleet is improving over
time — by group, drilled down to individual vehicles and drivers.

**Client-side only.** Everything runs in the browser under the logged-in user's MyGeotab
session. No proxy, no server, no data leaves Geotab. Settings are stored in the database as
`AddInData` so every user sees the same score definition.

## What it does (v0.10)

- **Score trend** — safety score **out of 100** per **calendar** period (weeks starting Monday or
  Sunday, calendar months, or days), last N periods, higher is better, band lines for Low / Medium
  risk. Completed periods never move as days pass; the last bar is the current period "to date".
  Click any bar (or "Show last full week") to focus every KPI, table and the rule list on that period. Distance-normalized by design: 10
  events over 10,000 mi scores far better than 10 events over 100 mi.
- **KPIs** — scope score + risk band, median vehicle score, events / points, distance, each with
  a vs-previous-period trend.
- **Performance table** — tabs for **Groups / Vehicles / Drivers**, sortable on every column,
  with score bar, trend, events, distance, risk band and an 8-period sparkline. Click a group to
  drill into it: a group with sub-groups shows them for comparison; a leaf group (a division) jumps
  straight to its individual vehicle scores; every group row also has **Sub-groups / Vehicles /
  Drivers** buttons in an Open column.
  Breadcrumb at the top; click a vehicle or driver for the detail drawer.
- **Detail drawer** — per-subject score by period (click a bar to list that period's events),
  rule mix, and the underlying exception events; "Trips in MyGeotab" deep link for vehicles.
- **Event performance** — every tracked rule with weighted points, event count vs previous
  period, and trend.
- **Dismiss** — every event in the drawer has a Dismiss button (inline confirm, no browser
  dialogs). It discovers the server's dismissed `ExceptionEventState` at runtime and calls
  `Set ExceptionEvent {id, state}`; MyGeotab then excludes the event from every report that
  doesn't opt into "Include dismissed events", and it drops out of the score. If the server has
  no dismissed state or the user lacks the clearance, the event is hidden from Fleet Insights only
  (list kept in AddInData, "Un-hide all" in Settings) and the toast says so.
- **Settings** — rule picker with search and "Suggest safety rules", **weight % per rule (must
  total 100%)** with "Rebalance to 100%", optional per-rule sensitivity ("zero at N events per
  1,000 mi/km"), period length and count, exposure unit, minimum distance to be scored, risk-band
  thresholds. The formula is shown in plain text on the settings page.
- **Export** — from the Groups tab the workbook/PDF is the full package: a **Summary** sheet with
  the group comparison, then **one Vehicles sheet** holding every compared group's vehicles in a
  single list (worst score first, filterable): **one row per vehicle**, scored as a vehicle, with a
  **Driver** column naming who drove it in the exported period (the one who drove furthest first;
  more than two are shortened to "+N more") or **Unknown** when nobody was identified, the **Group**
  column, and a **Sub-group** column naming the exact group of the comparison the vehicle is under
  (e.g. Group "Southern California Division", Sub-group "Civil"). The Sub-group column is left out
  when it would only repeat the Group column, which is the case at the top level. A vehicle in two
  compared groups is listed once with both names; a combined group names a vehicle only when no
  real group does. Then the Scoring model.
  From the Vehicles or Drivers tab it is that single table; the Vehicles export carries the same
  Driver column. **Excel scorecard** (styled like the customer's GEOTAB-SCORECARD sheet: title,
  worst-first rows banded red/orange by risk, one column per rule, frozen header, autofilter,
  plus a "Scoring model" sheet), **PDF scorecard** (branded landscape print view → Save as PDF),
  and CSV of the on-screen table.
- **Report by** — a selector in the Performance header (also in Settings): pick a parent group such
  as *Locations* — the add-in suggests one when a group is named like Locations / Division / Region. The Groups tab then opens on that group — one row per sub-group
  (Idaho division, Southern California Division, …) plus an **Unassigned vehicles** row for the
  rest of the fleet (click it to list them) — and every driver and vehicle row (on screen and in the
  Excel/PDF exports) shows which sub-group they belong to. A **location picker** beside the tabs
  pulls the Vehicles / Drivers tables and the exports for one division (or Unassigned) in a click.
  Drivers who are members of a location (User → Groups) belong to that location whatever truck
  they drove; drivers with no location follow the vehicles they drove in the period. Drivers use
  their own user group membership first, then their current vehicle's groups. Anyone outside that
  family shows their other (non-system) groups instead.
- **Scope follows the Report-by group.** Anchoring on one division (e.g. *Southern California
  Division*) reports only that division's vehicles and drivers. Vehicles outside the anchor are shown
  as "Unassigned vehicles" only when the anchor covers at least 75% of the fleet (e.g. *Locations*);
  a line under the table says how many are outside and lets you include or leave them out
  (Settings → "Vehicles outside that group": Automatic / Always include / Always leave out).
- **Combined groups** (Settings → Combined groups, or "+ New combined group…" in the location
  picker) — a named set of groups reported as one: include several groups ("Civil + Fleet"), or
  include a parent and exclude a child ("Southern California without one of its groups"). A vehicle or
  driver counts when it is in any included group and in none of the excluded ones. Combined groups
  appear in the location picker, as tagged rows in the Groups table, and get their own export sheet.
- **Date range** — next to "Show last full week": quick picks (last 7 / 14 / 30 days, this month,
  last month) or From / To + Apply. Nothing is fetched until a pick or Apply; the range is compared
  with the equal-length period before it (ranges over 31 days are shown without a comparison; the
  limit is 92 days). KPIs, tables, the drawer and exports all switch to the range; "Back to weekly
  trend" returns instantly (fetched windows are cached for 15 minutes; Refresh forces a reload).
- **Weights by division** (Settings → Tracked rules → "Weights for") — give a group its own rule
  weights and sensitivities (e.g. harsh braking counts for less in Northern California). Vehicles in
  that group and its sub-groups are scored with those weights; everything else uses the default.
  Each set must total 100%. Events and miles are filed under the weights of the vehicle they happened
  on (drivers included); totals that mix divisions are the distance-weighted average of their parts,
  and the rule list marks blended weights with "~". The export's Scoring model sheet lists every set.
- **Suggest weights** (Settings → Tracked rules) — one click sets every weight from the rule names;
  nothing to pick. Rules fall into three levels — the ones GoAnalytics shows in its Score Breakdown —
  and an event counts 2× (phone use, distraction, speeding 15+ over), 1.5× (lens obstruction, speeding
  10+ over) or 1× (seat belt, harsh driving); each rule's weight is its share of 100%, whole numbers,
  rules of one level equal (9 rules as 3 / 2 / 4 → 16 / 12 / 7). The ratio is an **estimate** fitted to a
  GoAnalytics scorecard (one division, 103 drivers, 7 days): High ≈ 1.8 × Mild (80% range 1.5–2.3), Medium
  not distinguishable from Mild. The scorecard has no distance column, so it cannot be solved exactly.
  Weights stay editable; sensitivity ("zero at") is not touched. Works for a group's own weights too.
  In the Standard method weights alone only partly reproduce GoAnalytics' ranking (per-rule ceiling and
  per-rule sensitivity); the Volume-based method below removes both differences.
- **Scoring method** (Settings → Scoring) — *Standard*: each rule has its own sensitivity and can cost
  at most its weight. *Volume-based*: one sensitivity for every rule and **no ceiling per rule** —
  `score = max(0, 100 − Σ weight × rate ÷ sensitivity)`. Every event keeps costing points until the
  score reaches 0, so a driver with a very high count of one kind of event is not hidden behind that
  rule's weight, and a rule's weight is exactly what one of its events costs relative to the others.
  This is how GoAnalytics ranks (their score is points ÷ exposure with no ceiling), so with the
  suggested weights the ranking follows theirs. Default sensitivity 25 events per 1,000 mi — a
  placeholder until it is calibrated against real distance data (target: GoAnalytics' 450 "high risk"
  line ≈ our 75). Standard stays the default; switching is one select and is saved with the settings.
- **"Weights for" lists the locations** — the group list for division weights mirrors the dashboard's
  location picker: the Report-by group's sub-groups, the groups beside it one level up (so the
  divisions stay listed while the report is anchored on one of them), then the combined groups; the
  full tree is behind "Other groups…". A combined group can have its own weights. When a vehicle is in
  two groups that both have weights, the more specific one wins (sub-group over division; a combined
  group over the division it is built from).
- **Coaching (showcase mode)** — a second page beside Scores. For a chosen calendar week it lists
  every driver who has reached a coaching step on a tracked rule: at 3 events of the same rule the
  driver is due a warning, at 5 the driver's supervisor is included. Both numbers can be changed for
  all rules or per rule, and a rule can be left out of coaching (Settings → Coaching). Supervisor
  emails are kept per division (the Report-by group's sub-groups), with an "All other drivers" list.
  "Preview email" shows the exact message (To, Cc, subject, text with the events and vehicles);
  "Log as sent (demo)" stores a coaching record — driver, rule, week, count, the two numbers in force,
  who it was addressed to, the message, the event ids, who logged it and when — as its own AddInData
  record, marked `demo`. A driver warned at 3 who later reaches 5 in the same week shows "supervisor
  step to send". The Coaching log lists every record and exports to CSV. Events where no driver was
  identified are listed per vehicle; nobody can be written to for those.
  **Nothing is emailed.** The add-in only runs while someone has it open, so automatic sending needs
  a scheduled job outside MyGeotab; the record format already carries what that job would write.
  A driver's address is their MyGeotab user name when it is an email address.
- **Users with limited data access** — a user whose MyGeotab access is one division (or a few
  groups) does not receive the company group or the groups above their own from the server. The
  report then starts from what they can see: their one division (its sub-groups on the Groups tab, or
  straight to its vehicles when it has none), or a comparison of their groups when they have several.
  The shared Report-by group is used whenever they can see it. These users get the dashboard, the
  drawer, Dismiss and the exports, but **not Settings**: scoring is shared by the whole database, so
  only someone who can see the whole company changes it (unless an administrators list says
  otherwise, below). Changing "Report by" works for them as a personal view and is not saved. Combined groups are offered only when they can see every group in
  them. Not handled yet: a weight set, combined group or excluded group defined on a group *above* the
  user's own is invisible to them, so their scores can differ from what a full-access user sees.
- **Administrators** — Settings → Administrators lists the MyGeotab user names allowed to open
  Settings. While the list is empty nothing changes: anyone who can see the whole company can.
  Once it has entries, **only the people listed** get the Settings button — a full-access user who
  is not listed is view-only, and a listed user who only sees one division does get Settings.
  Whoever adds the first name is added too, and the person saving is always kept on the list, so the
  list cannot lock out whoever is editing it. The box searches **every user of the database** by
  sign-in name or by the person's name (it draws 100 matches at a time and says how many there
  are), so a database with thousands of users works; a name can also be typed in full. Names are
  compared without regard to capitals; a name that matches no user in the database is flagged. A listed user limited to one division can change
  rules, weights, coaching and the list itself; settings that point at groups they cannot see (the
  Report-by group, another division's weights or combined groups) are kept as they are, and their
  quick changes on the dashboard stay personal. This decides what the add-in shows — it is not a
  MyGeotab security setting: the settings record can still be changed through the API by anyone
  whose clearance allows editing add-in data. If every listed person loses access to the database,
  the list has to be cleared in that record.
- **No blank page** — if drawing the page ever fails, a short message with the error text is shown
  instead of an empty screen.
- **Assets to score** (Settings) — device types present in the database with counts; untracked
  assets (`None`), GO Anywhere battery trackers (`GoAnywhere`, `GoAnywhereLite`, `Gemini`),
  third-party and GoDrive-only devices are excluded by default. Whole groups (with sub-groups) can be
  excluded too — e.g. a "Battery Trackers" or spares group.
- In the detail drawer, clicking an earlier period switches the KPIs, the rule mix **and** the
  event list to that period ("Back to current" returns).
- Honours the MyGeotab **group filter** in the top bar.

## Score model (transparent on purpose)

```
rate(rule)     = events(rule) ÷ distance × 1,000          events per 1,000 mi (or km)
subScore(rule) = 100 × max(0, 1 − rate ÷ zeroAt(rule))    0–100; zeroAt = rate that scores 0
score          = Σ subScore(rule) × weight(rule) ÷ 100     weights total 100%
change         = current − previous (score points)

Volume-based method (Settings → Scoring method):
score          = max(0, 100 − Σ weight(rule) × rate(rule) ÷ sensitivity)   one sensitivity, no per-rule ceiling
```

Worked example with phone use at 41% weight, zero-at 5 / 1,000 mi: one phone event in 500 mi
(2 / 1,000) gives a phone sub-score of 60 and costs 16.4 score points; the same event in 5,000 mi
(0.2 / 1,000) costs 1.6. A subject under `minDistance` (default 10 mi) in a period is not scored.
Risk bands apply to the current-period score: `≥ 90` Low, `≥ 75` Medium, else High (editable).
Default weights and zero-at values are suggested from the rule name (phone/collision/drowsy
heaviest, harsh acceleration lightest) and are all editable. v1 configs (points) migrate
automatically — points become relative weights normalized to 100.

## Data access

| Need | Call | Notes |
|---|---|---|
| Vehicles in scope | `Get Device` `{fromDate: now, groups}` | active devices only; `propertySelector` trims fields |
| Group tree | `Get Group` | client-side hierarchy, drill-down, "(direct)" row for devices on the node itself |
| Rules | `Get Rule` | all rules offered in the picker |
| Drivers | `Get User {isDriver:true}` | names only |
| Events | `Get ExceptionEvent` per tracked rule, `{ruleSearch, fromDate, toDate, deviceSearch:{groups}}` | windows that hit the 50,000 cap are split in half automatically |
| Exposure | `Get Trip` `{fromDate, toDate, deviceSearch:{groups}}` | window size adapts to fleet size; same auto-split |
| Settings | `Get/Add/Set AddInData` with `addInId an_qIKWbzyE09jcDpY-MtXw` | falls back to `localStorage` if the user lacks the clearance |
| Dismiss | `Get ExceptionEventState` (find "Dismissed") → `Set ExceptionEvent {id, state}` | falls back to a local hide list (AddInData `type: "hidden"`) |

All Gets use `propertySelector`; if the server rejects it (older MyGeotab) the call is retried
without. Same for `deviceSearch.groups`.

## Build

```bash
npm install --legacy-peer-deps
npm test          # model unit tests (node)
npm run build     # -> dist/addin.js + dist/index.html
node tests/e2e.mjs   # headless Playwright run against tests/harness.html (mocked MyGeotab)
```

`build.mjs` writes `dist/index.html` pointing at `ADDIN_BASE_URL` (default
`https://austin-gpsfms.github.io/fleet-insights-addin/dist`). For local dev:
`ADDIN_BASE_URL=http://localhost:8080/dist node build.mjs && npm run serve`, then install
`config.dev.json`.

## Deploy (GitHub Pages, same as the other GPSFMS add-ins)

1. Create repo `Austin-GPSFMS/fleet-insights-addin`, push this folder (`dist/` is committed on purpose).
2. Settings → Pages → deploy from `main` / root. Confirm
   `https://austin-gpsfms.github.io/fleet-insights-addin/dist/addin.js` loads.
3. MyGeotab → Administration → System… → System Settings → Add-Ins → New Add-In → paste
   `config.json` → Save → allow unverified add-ins if prompted → refresh. **Activity → Fleet Insights**.
   (For a top-level menu entry like GoAnalytics use `"path": "/"`.)
4. First open lands on Settings: click **Suggest safety rules**, adjust points, Save.

Updating = push to `main`; users hard-refresh (Ctrl+F5).

## Verified (mock harness, 60 vehicles / 10 weeks / 10 rules, ~70k events, ~24k trips)

Run 1: settings opens on first run → suggestions pick 8 rules totalling 100% → save refused at
125% → Rebalance → save → dashboard on the 0–100 scale, worst group first → drill-down → vehicle
drawer → Dismiss calls `Set ExceptionEvent` with the Dismissed state, the event leaves the list and
the score does not drop → drivers tab shows current vehicle → Excel, PDF print view and CSV exports
→ reload reads the saved config. Run 2 (server without a Dismissed state): dismiss falls back to a
local hide, the header shows "hidden locally", and the hide list survives a reload via AddInData.
Zero console errors. Screenshots, the .xlsx and the printed PDF land in `tests/shots/` after a run.

## Not yet (next steps, in rough priority)

- Per-engine-hour normalization for off-road / landfill equipment (model already supports it;
  needs `StatusData` engine-hours fetch).
- **Verify the dismiss API on a real server**: in the MyGeotab API Runner run
  `api.call("Get", {typeName: "ExceptionEventState"})` and confirm a Dismissed state exists and
  that `Set ExceptionEvent {id, state}` is accepted for a normal supervisor clearance.
- Rule-noise analysis (which rules over-fire on which asset types) — the "fix the rule" view.
- Coaching log (warnings, training completed) per driver in AddInData, shown on the driver's
  trend chart; manager-engagement stats.
- Camera clip links via camera-services `GET /Media/Exception/{exceptionId}` (needs a CORS
  check from an injected add-in).
- Scheduled branded PDF/Excel delivery (Python job) for managers who never log in.
