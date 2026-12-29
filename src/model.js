/**
 * Pure scoring / aggregation model. No DOM, no Geotab API — unit-tested in Node.
 *
 * Score model (transparent on purpose — this is what GoAnalytics hides):
 *   rate(rule)      = events(rule) ÷ distance × 1,000           (events per 1,000 mi or km)
 *   subScore(rule)  = 100 × max(0, 1 − rate ÷ maxRate)           (0–100; maxRate = rate that scores 0)
 *   score           = Σ subScore(rule) × weight(rule) ÷ 100      (weights total 100%)
 * Higher is better; 100 = clean. A subject with less than `minDistance` of exposure in a
 * period is not scored (null) so a 2-mile trip with one event can't become a 0.
 * Bands classify a subject's CURRENT-period score: ≥ low → Low risk, ≥ medium → Medium, else High.
 */

export const ADDIN_ID = "an_qIKWbzyE09jcDpY-MtXw";

export const DEFAULT_CONFIG = Object.freeze({
    version: 2,
    rules: [],                 // [{ id, name, weight (% of 100), maxRate (events per 1,000 exposure units that scores 0) }]
    period: "week",            // "day" | "week" | "month"
    periods: 8,                // number of trailing periods to show
    unit: "miles",             // exposure + display unit: rates are per 1,000 mi or per 1,000 km
    minDistance: 10,           // minimum distance (in `unit`) in a period before a subject is scored
    bands: { low: 90, medium: 75 }, // score ≥ low → Low risk; ≥ medium → Medium; else High
    // Device types that are not driven vehicles — untracked assets (None), battery trackers
    // (GO Anywhere family), third-party and GoDrive-only devices. Editable in Settings.
    excludedDeviceTypes: ["None", "GoAnywhere", "GoAnywhereLite", "Gemini", "CustomDevice", "GoDriveDevice", "OldGeotab"],
    excludedGroups: [],        // group ids whose whole subtree is left out of scoring
    weekStart: 1,              // 0 = Sunday, 1 = Monday — first day of the scoring week
    displayGroupId: null,      // parent group whose children label each driver/vehicle (e.g. "Locations"); null = show all groups
    // Named combinations of groups, e.g. { id, name: "Civil + Fleet", include: [groupIds], exclude: [groupIds] }.
    // A vehicle is in a combined group when it is under any `include` group and under no `exclude` group.
    customGroups: [],
    // Weight profiles per group: [{ id, groupId, rules: [{ id, weight, maxRate }] }]. A vehicle under
    // `groupId` (first match wins) is scored with that profile's weights instead of the default ones.
    profiles: [],
    // Vehicles outside the Report-by group: null = auto (shown as "Unassigned" only when the group
    // covers at least 75% of the fleet), true = always show as Unassigned, false = always leave out.
    includeOutside: null,
    // How events turn into the score.
    //   "capped": each rule has its own sensitivity (maxRate) and can cost at most its weight.
    //   "volume": one sensitivity for every rule (volumeZeroAt) and no ceiling per rule — every
    //             event keeps costing points until the score reaches 0, so a high volume of one
    //             kind of event is not hidden. This is how GoAnalytics ranks.
    scoreMode: "capped",
    volumeZeroAt: 25,          // volume mode: events per 1,000 (mi|km) at which a rule has cost its whole weight
    // Coaching: a driver who reaches `warnAt` events of one tracked rule in a calendar week is due a
    // warning; at `escalateAt` their supervisor is included. `rules[ruleId]` may override the two
    // numbers or switch a rule off; `supervisors[groupId]` holds that group's supervisor email(s),
    // with "*" as the list for drivers in no listed group.
    coaching: { enabled: true, warnAt: 3, escalateAt: 5, rules: {}, supervisors: {} },
    // MyGeotab user names (lower case) allowed to open Settings. Empty = anyone who can see the
    // whole company, as before. Once it has entries, only the people listed can.
    admins: []
});

/** May this user change the shared settings? `restricted` = they cannot see the whole company. */
export function canConfigure(config, userName, restricted) {
    const admins = (config && config.admins) || [];
    if (!admins.length) return !restricted;
    return admins.includes(String(userName || "").trim().toLowerCase());
}

/** Geotab system groups have fixed ids like GroupCompanyId / GroupVehicleId / GroupAssetTypeId. */
export function isSystemGroupId(id) {
    return /^Group[A-Za-z]+Id$/.test(String(id || ""));
}

/**
 * Label a subject by the child of `config.displayGroupId` it falls under (e.g. "Southern California
 * Division" under "Locations"). Subjects outside that family fall back to all their non-system
 * group names. `groupIds` are the subject's own group memberships (device.groups / user.groups).
 */
export function displayGroupLabel(groupIds, config, tree) {
    const ids = (groupIds || []).map(g => (typeof g === "string" ? g : g && g.id)).filter(Boolean);
    const parent = config.displayGroupId;
    if (parent && tree && tree.byId.has(parent)) {
        const hits = [];
        for (const child of tree.childrenOf.get(parent) || []) {
            const sub = tree.descendants(child);
            if (ids.some(id => sub.has(id))) hits.push((tree.byId.get(child) || {}).name || child);
        }
        if (hits.length) return hits.join(", ");
    }
    const names = ids.filter(id => !isSystemGroupId(id)).map(id => (tree && tree.byId.get(id) ? tree.byId.get(id).name : null)).filter(Boolean);
    return [...new Set(names)].join(", ");
}

export function isUntrackedSerial(serial) {
    const sn = String(serial || "").trim();
    return sn === "" || /^0+(-0+)*$/.test(sn);
}

export const DEVICE_TYPE_LABELS = {
    None: "Untracked asset (no device)", GoAnywhere: "GO Anywhere (battery tracker)", GoAnywhereLite: "GO Anywhere Next Gen (battery tracker)",
    Gemini: "GO Anywhere Plus (battery tracker)", CustomDevice: "Custom / third-party device", CustomVehicleDevice: "Custom vehicle device",
    GoDriveDevice: "GoDrive mobile device", OldGeotab: "Legacy GEOTAB unit"
};

/** Devices that should be scored: not an excluded type and not in an excluded group subtree. */
export function scorableDevices(devices, config, tree) {
    const types = new Set(config.excludedDeviceTypes || []);
    const excludedGroupSet = new Set();
    for (const gid of config.excludedGroups || []) {
        if (tree && tree.byId.has(gid)) for (const x of tree.descendants(gid)) excludedGroupSet.add(x);
        else excludedGroupSet.add(gid);
    }
    return devices.filter(d => {
        // Unknown type (field missing) → keep, unless it is clearly an untracked asset (no serial).
        const type = d.deviceType != null ? String(d.deviceType) : (isUntrackedSerial(d.serialNumber) ? "None" : "Unknown");
        if (types.has(type)) return false;
        if (excludedGroupSet.size && (d.groups || []).some(g => excludedGroupSet.has(g.id))) return false;
        return true;
    });
}

export const PERIOD_DAYS = { day: 1, week: 7, month: 30 };
const KM_PER_MILE = 1.60934;
const DAY_MS = 86400000;

/** Default "events per 1,000 (mi|km) that scores 0" by rule-name keyword. */
export const MAX_RATE_SUGGESTIONS = [
    [/collision|crash|accident|impact/i, 1],
    [/phone|cell|handheld|mobile/i, 5],
    [/drows|fatigue|yawn/i, 5],
    [/distract/i, 8],
    [/smok|vap/i, 10],
    [/lens|obstruct|camera cover|tamper/i, 10],
    [/following|tailgat|headway/i, 15],
    [/seat ?belt/i, 25],
    [/speed/i, 25],
    [/stop sign|rolling stop/i, 20],
    [/lane/i, 30],
    [/harsh brak|hard brak/i, 40],
    [/harsh corner|hard corner/i, 40],
    [/harsh accel|hard accel|aggressive/i, 50]
];
/** Relative weight suggestions (normalized to 100 at suggest time). */
export const WEIGHT_SUGGESTIONS = [
    [/collision|crash|accident|impact/i, 25],
    [/phone|cell|handheld|mobile/i, 10],
    [/drows|fatigue|yawn/i, 8],
    [/distract/i, 8],
    [/seat ?belt/i, 6],
    [/following|tailgat|headway/i, 5],
    [/lens|obstruct|camera cover|tamper/i, 5],
    [/speed/i, 4],
    [/smok|vap/i, 4],
    [/stop sign|rolling stop/i, 4],
    [/harsh brak|hard brak/i, 3],
    [/harsh corner|hard corner/i, 3],
    [/lane/i, 3],
    [/harsh accel|hard accel|aggressive/i, 2]
];

export function suggestMaxRate(name) {
    for (const [re, v] of MAX_RATE_SUGGESTIONS) if (re.test(String(name))) return v;
    return 25;
}
export function suggestRelativeWeight(name) {
    for (const [re, v] of WEIGHT_SUGGESTIONS) if (re.test(String(name))) return v;
    return 2;
}

/* ---- suggested weights: three levels by rule name, each rule's weight is its share of 100 ---- */

export const SEVERITIES = ["high", "medium", "mild"];
export const SEVERITY_LABELS = { high: "High", medium: "Medium", mild: "Mild" };
/**
 * How much one event of each level counts relative to a Mild one. Estimated from a GoAnalytics
 * scorecard (one division, 103 drivers, 7 days): High ≈ 1.8 × Mild (80% range 1.5–2.3), Medium not
 * distinguishable from Mild (0.6–1.1, biased low because speeding goes with highway miles). The
 * scorecard has no distance column, so these are estimates, not GoAnalytics' published values.
 */
export const SEVERITY_FACTORS = { high: 2, medium: 1.5, mild: 1 };

export function severityOf(v) {
    const k = String(v || "").toLowerCase();
    return SEVERITY_FACTORS[k] ? k : null;
}

/** Level suggestion from the rule name (the levels GoAnalytics shows in its Score Breakdown). */
export function suggestSeverity(name) {
    const n = String(name || "");
    if (/collision|crash|accident|impact/i.test(n)) return "high";
    if (/seat ?belt/i.test(n)) return "mild";
    if (/harsh|hard (brak|corner|accel)|acceleration|cornering|braking|idl/i.test(n)) return "mild";
    if (/phone|cell|handheld|mobile|distract|drows|fatigue|yawn|following|tailgat|headway/i.test(n)) return "high";
    if (/speed/i.test(n)) {
        const over = /\+\s?(\d{1,3})/.exec(n);
        if ((over && Number(over[1]) >= 15) || /egregious|agregious|excessive|severe|extreme|reckless/i.test(n)) return "high";
        return "medium";
    }
    if (/lens|obstruct|camera cover|tamper|smok|vap|stop sign|rolling stop|lane/i.test(n)) return "medium";
    return "mild";
}

/** One-click weights for a rule list: levels from the rule names, weights totalling exactly 100. */
export function suggestWeights(rules) {
    return weightsFromSeverity(rules.map(r => ({ ...r, severity: suggestSeverity(r.name) }))).map(r => { const { severity, ...rest } = r; void severity; return rest; });
}

/**
 * Weights from levels. Rules with a level share whatever the rules without one leave of 100,
 * in proportion to their level's factor; whole numbers, exact total. Returns a new list.
 */
export function weightsFromSeverity(rules) {
    const tiered = rules.filter(r => severityOf(r.severity));
    if (!tiered.length) return rules;
    const manual = rules.reduce((a, r) => a + (severityOf(r.severity) ? 0 : Math.max(0, num(r.weight, 0))), 0);
    const pool = Math.max(0, 100 - manual);
    const fsum = tiered.reduce((a, r) => a + SEVERITY_FACTORS[severityOf(r.severity)], 0);
    const exactOf = k => (pool * SEVERITY_FACTORS[k]) / fsum;
    // First choice: one whole-number weight per tier (rules of the same tier always match),
    // as close to the exact shares as whole numbers allow, totalling exactly the pool.
    const tiers = SEVERITIES.filter(k => tiered.some(r => severityOf(r.severity) === k))
        .map(k => ({ k, n: tiered.filter(r => severityOf(r.severity) === k).length, e: exactOf(k) }));
    const perTier = Number.isInteger(pool) ? bestTierWeights(tiers, pool) : null;
    if (perTier) return rules.map(r => (severityOf(r.severity) ? { ...r, severity: severityOf(r.severity), weight: perTier[severityOf(r.severity)] } : r));
    // Otherwise (e.g. three High rules sharing 100): whole numbers, remainder to the largest fractions.
    const exact = new Map(tiered.map(r => [r.id, exactOf(severityOf(r.severity))]));
    const out = rules.map(r => (exact.has(r.id) ? { ...r, severity: severityOf(r.severity), weight: Math.floor(exact.get(r.id) + 1e-9) } : r));
    let rem = pool - out.reduce((a, r) => a + (exact.has(r.id) ? r.weight : 0), 0);
    const order = out.map((r, i) => i).filter(i => exact.has(out[i].id)).sort((a, b) => {
        const fa = exact.get(out[a].id) - out[a].weight, fb = exact.get(out[b].id) - out[b].weight;
        return Math.abs(fb - fa) > 1e-9 ? fb - fa : SEVERITY_FACTORS[out[b].severity] - SEVERITY_FACTORS[out[a].severity] || a - b;
    });
    for (let k = 0; rem >= 1 - 1e-9 && order.length; k = (k + 1) % order.length) { out[order[k]].weight += 1; rem -= 1; }
    if (rem > 1e-9 && order.length) out[order[0]].weight = Math.round((out[order[0]].weight + rem) * 10) / 10;
    return out;
}

/** Whole-number weight per tier ({high, medium, mild}) closest to the exact shares, or null. */
function bestTierWeights(tiers, pool) {
    if (!tiers.length) return null;
    const [top, ...rest] = tiers;   // highest tier present takes whatever the others leave
    let best = null, bestCost = Infinity;
    const range = t => { const lo = Math.max(0, Math.floor(t.e) - 3), out = []; for (let v = lo; v <= Math.ceil(t.e) + 3; v++) out.push(v); return out; };
    const walk = (idx, picked, used) => {
        if (idx === rest.length) {
            const w = (pool - used) / top.n;
            if (w < 0 || !Number.isInteger(w)) return;
            const all = [w, ...picked];
            for (let i = 1; i < all.length; i++) if (all[i] > all[i - 1]) return;   // a lower tier never outweighs a higher one
            const cost = tiers.reduce((a, t, i) => a + t.n * (all[i] - t.e) ** 2, 0);
            if (cost < bestCost - 1e-9) { bestCost = cost; best = Object.fromEntries(tiers.map((t, i) => [t.k, all[i]])); }
            return;
        }
        for (const v of range(rest[idx])) walk(idx + 1, [...picked, v], used + v * rest[idx].n);
    };
    walk(0, [], 0);
    return best;
}

/** Scale weights so they total exactly 100 (integers; remainder goes to the largest). */
export function normalizeWeights(rules) {
    const total = rules.reduce((a, r) => a + Math.max(0, num(r.weight, 0)), 0);
    if (!rules.length) return rules;
    if (total <= 0) {
        const even = Math.floor(100 / rules.length);
        const out = rules.map(r => ({ ...r, weight: even }));
        out[0].weight += 100 - even * rules.length;
        return out;
    }
    const scaled = rules.map(r => ({ ...r, weight: Math.floor((Math.max(0, num(r.weight, 0)) / total) * 100) }));
    let rem = 100 - scaled.reduce((a, r) => a + r.weight, 0);
    const order = [...scaled.keys()].sort((a, b) => scaled[b].weight - scaled[a].weight);
    for (let i = 0; rem > 0; i = (i + 1) % order.length) { scaled[order[i]].weight += 1; rem--; }
    return scaled;
}

export function weightTotal(rules) {
    return rules.reduce((a, r) => a + num(r.weight, 0), 0);
}

export function normalizeConfig(raw) {
    const c = { ...DEFAULT_CONFIG, ...(raw || {}) };
    c.rules = Array.isArray(c.rules)
        ? c.rules.filter(r => r && r.id).map(r => ({
            id: String(r.id),
            name: String(r.name || r.id),
            // v1 configs carried `points`; carry them over as relative weights.
            weight: num(r.weight, num(r.points, suggestRelativeWeight(r.name))),
            maxRate: Math.max(0.01, num(r.maxRate, suggestMaxRate(r.name)))
        }))
        : [];
    if (c.rules.length && Math.abs(weightTotal(c.rules) - 100) > 0.001) c.rules = normalizeWeights(c.rules);
    if (!PERIOD_DAYS[c.period]) c.period = "week";
    c.periods = Math.min(Math.max(Math.round(num(c.periods, 8)), 2), 26);
    if (!["miles", "km"].includes(c.unit)) c.unit = "miles";
    c.minDistance = Math.max(0, num(c.minDistance, 10));
    const rb = (raw && raw.bands) || {};
    // v1 bands were "lower is better" thresholds (e.g. 10/30); detect and reset to v2 defaults.
    const looksV1 = raw && raw.version !== 2 && num(rb.low, 90) < num(rb.medium, 75);
    c.bands = looksV1 ? { ...DEFAULT_CONFIG.bands } : { low: clamp(num(rb.low, 90), 0, 100), medium: clamp(num(rb.medium, 75), 0, 100) };
    if (c.bands.medium > c.bands.low) c.bands.medium = c.bands.low;
    c.excludedDeviceTypes = Array.isArray(c.excludedDeviceTypes) ? c.excludedDeviceTypes.map(String) : [...DEFAULT_CONFIG.excludedDeviceTypes];
    c.excludedGroups = Array.isArray(c.excludedGroups) ? c.excludedGroups.map(String) : [];
    c.weekStart = Number(c.weekStart) === 0 ? 0 : 1;
    c.displayGroupId = c.displayGroupId ? String(c.displayGroupId) : null;
    c.customGroups = Array.isArray(c.customGroups)
        ? c.customGroups.filter(g => g && String(g.name || "").trim() && Array.isArray(g.include) && g.include.length).map((g, i) => ({
            id: String(g.id || `cg${i + 1}`),
            name: String(g.name).trim(),
            include: [...new Set(g.include.map(String))],
            exclude: [...new Set((Array.isArray(g.exclude) ? g.exclude : []).map(String))]
        }))
        : [];
    c.includeOutside = c.includeOutside === true ? true : c.includeOutside === false ? false : null;
    c.coaching = normalizeCoaching(c.coaching, c.rules);
    c.admins = [...new Set((Array.isArray(c.admins) ? c.admins : []).map(x => String(x == null ? "" : x).trim().toLowerCase()).filter(Boolean))];
    c.scoreMode = c.scoreMode === "volume" ? "volume" : "capped";
    c.volumeZeroAt = Math.max(0.1, num(c.volumeZeroAt, DEFAULT_CONFIG.volumeZeroAt));
    // Profiles always carry exactly the tracked rules; missing entries inherit the default weight.
    const seenProfileGroups = new Set();
    c.profiles = Array.isArray(c.profiles)
        ? c.profiles.filter(p => p && p.groupId && profileTargetExists(String(p.groupId), c) && !seenProfileGroups.has(String(p.groupId)) && seenProfileGroups.add(String(p.groupId))).map((p, i) => {
            const own = new Map((Array.isArray(p.rules) ? p.rules : []).filter(r => r && r.id).map(r => [String(r.id), r]));
            let rules = c.rules.map(r => {
                const o = own.get(r.id) || {};
                return { id: r.id, name: r.name, weight: num(o.weight, r.weight), maxRate: Math.max(0.01, num(o.maxRate, r.maxRate)) };
            });
            if (rules.length && Math.abs(weightTotal(rules) - 100) > 0.001) rules = normalizeWeights(rules);
            return { id: String(p.id || `p${i + 1}`), groupId: String(p.groupId), rules };
        })
        : [];
    c.version = 2;
    delete c.normalization;
    return c;
}

/** Whole number ≥ 1, or the default. */
function count(v, d) {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 ? n : d;
}

function normalizeCoaching(raw, rules) {
    const r = raw && typeof raw === "object" ? raw : {};
    const warnAt = count(r.warnAt, 3);
    const escalateAt = Math.max(warnAt, count(r.escalateAt, Math.max(5, warnAt)));
    const tracked = new Set((rules || []).map(x => x.id));
    const perRule = {};
    for (const [id, v] of Object.entries(r.rules && typeof r.rules === "object" ? r.rules : {})) {
        if (!tracked.has(id) || !v || typeof v !== "object") continue;
        const o = {};
        if (v.off) o.off = true;
        if (v.warnAt != null && v.warnAt !== "") o.warnAt = count(v.warnAt, warnAt);
        if (v.escalateAt != null && v.escalateAt !== "") o.escalateAt = count(v.escalateAt, escalateAt);
        if (o.warnAt != null && o.escalateAt != null && o.escalateAt < o.warnAt) o.escalateAt = o.warnAt;
        if (Object.keys(o).length) perRule[id] = o;
    }
    const supervisors = {};
    for (const [gid, v] of Object.entries(r.supervisors && typeof r.supervisors === "object" ? r.supervisors : {})) {
        const list = parseEmails(v).join(", ");
        if (list) supervisors[String(gid)] = list;
    }
    return { enabled: r.enabled !== false, warnAt, escalateAt, rules: perRule, supervisors };
}

/** A weight profile on a combined group is dropped when that combined group no longer exists. */
function profileTargetExists(groupId, c) {
    if (!groupId.startsWith("custom:")) return true;
    return (c.customGroups || []).some(g => "custom:" + g.id === groupId);
}

function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

/* ------------------------------ periods ------------------------------ */

/**
 * Calendar-aligned periods, oldest first, ending with the period that contains `endDate`
 * (which is therefore partial — "to date"). Completed periods never move as the days pass:
 *   day   → calendar days
 *   week  → weeks starting on `weekStart` (0 = Sunday, 1 = Monday)
 *   month → calendar months
 * Each period: { start, end, label, partial }. `end` of the current period is the end of today
 * so the fetch window is right; `partial` flags it for the UI.
 */
export function buildPeriods(endDate, period, n, weekStart = 1) {
    const now = new Date(endDate);
    now.setHours(23, 59, 59, 999);
    const out = [];
    let curStart = periodStart(now, period, weekStart);
    let curEnd = now.getTime();
    for (let i = 0; i < n; i++) {
        out.unshift({ start: curStart.getTime(), end: curEnd, label: periodLabelFor(curStart, period), partial: i === 0 });
        curEnd = curStart.getTime() - 1;
        curStart = periodStart(new Date(curEnd), period, weekStart);
    }
    return out;
}

function periodStart(d, period, weekStart) {
    const s = new Date(d);
    s.setHours(0, 0, 0, 0);
    if (period === "week") {
        const diff = (s.getDay() - weekStart + 7) % 7;
        s.setDate(s.getDate() - diff);
    } else if (period === "month") {
        s.setDate(1);
    }
    return s;
}

function periodLabelFor(start, period) {
    if (period === "month") return start.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
    return shortDate(start);
}

export function shortDate(d) {
    const dt = new Date(d);
    return dt.toLocaleDateString(undefined, { month: "short", day: "2-digit" });
}

/**
 * Periods for an explicit date range (local days, inclusive): the selected range and, when
 * `withPrevious`, the equal-length range right before it (for the Change column).
 * Each period is flagged `custom` so labels read as dates rather than "week of".
 */
export function buildRangePeriods(from, to, withPrevious = true) {
    const start = new Date(from); start.setHours(0, 0, 0, 0);
    const end = new Date(to); end.setHours(23, 59, 59, 999);
    if (!(start.getTime() <= end.getTime())) return [];
    const days = Math.round((end.getTime() + 1 - start.getTime()) / DAY_MS);
    const label = (a, b) => (sameDay(a, b) ? fullDate(a) : `${fullDate(a)} – ${fullDate(b)}`);
    const sel = { start: start.getTime(), end: end.getTime(), label: label(start, end), partial: false, custom: true, days };
    if (!withPrevious) return [sel];
    const pEnd = new Date(start.getTime() - 1);
    const pStart = new Date(start); pStart.setDate(pStart.getDate() - days); pStart.setHours(0, 0, 0, 0);
    return [{ start: pStart.getTime(), end: pEnd.getTime(), label: label(pStart, pEnd), partial: false, custom: true, days }, sel];
}
function sameDay(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
function fullDate(d) {
    const opts = { month: "short", day: "numeric" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString(undefined, opts);
}

/** Text for "which period am I looking at": "this week to date", "week of Oct 12", or a date range. */
export function focusLabel(periods, idx, config) {
    const p = periods[idx];
    if (!p) return "";
    if (p.custom) return p.label;
    if (idx === periods.length - 1 && p.partial) return `${currentPeriodLabel(config.period).toLowerCase()} to date`;
    return `${config.period === "day" ? "day" : config.period === "month" ? "month" : "week"} of ${p.label}`;
}
/** Axis label for the last bar. */
export function lastBarLabel(periods, config) {
    const p = periods[periods.length - 1];
    return p && p.custom ? p.label : `${currentPeriodLabel(config.period)} (to date)`;
}

/** "This week (to date)" style label for the partial current period. */
export function currentPeriodLabel(period) {
    return period === "day" ? "Today" : period === "month" ? "This month" : "This week";
}

/** Binary search: index of the period containing t, or -1. */
export function bucketIndex(periods, t) {
    let lo = 0, hi = periods.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const p = periods[mid];
        if (t < p.start) hi = mid - 1;
        else if (t > p.end) lo = mid + 1;
        else return mid;
    }
    return -1;
}

/* ------------------------------ weight profiles ------------------------------ */

export const DEFAULT_PROFILE = "default";

const profileCfgCache = new WeakMap();
/** The config to score with for a profile key (same settings, that profile's rule weights). */
export function configForProfile(config, key) {
    if (!key || key === DEFAULT_PROFILE || !(config.profiles || []).length) return config;
    let m = profileCfgCache.get(config);
    if (!m) { m = new Map(); profileCfgCache.set(config, m); }
    if (!m.has(key)) {
        const p = config.profiles.find(x => x.id === key);
        m.set(key, p ? { ...config, rules: p.rules, profiles: [] } : config);
    }
    return m.get(key);
}

const profileMatchCache = new WeakMap();
/**
 * For each profile: { id, rank, test(groupIds) }. `rank` is how specific the profile's group is —
 * its depth in the tree; a combined group ranks just above its deepest included group.
 */
function profileMatchers(config, tree) {
    let hit = profileMatchCache.get(config);
    if (hit && hit.tree === tree) return hit.list;
    const depth = id => { let d = 0, cur = id, guard = 0; while (tree && tree.parentOf.has(cur) && guard++ < 50) { cur = tree.parentOf.get(cur); d++; } return d; };
    const list = (config.profiles || []).map(p => {
        if (String(p.groupId).startsWith(CUSTOM_PREFIX)) {
            const cg = (config.customGroups || []).find(g => CUSTOM_PREFIX + g.id === p.groupId);
            if (!cg || !tree) return { id: p.id, rank: -1, test: () => false };
            const scope = resolveScope(p.groupId, tree, config, ROOT_GROUP_ID);
            return { id: p.id, rank: Math.max(0, ...cg.include.map(depth)) + 0.5, test: ids => inScope(ids, scope) };
        }
        const sub = tree && tree.byId.has(p.groupId) ? tree.descendants(p.groupId) : new Set([p.groupId]);
        return { id: p.id, rank: depth(p.groupId), test: ids => ids.some(id => sub.has(id)) };
    });
    profileMatchCache.set(config, { tree, list });
    return list;
}

/**
 * Which profile a vehicle is scored with. When it sits in more than one group that has its own
 * weights (a division and one of its sub-groups), the most specific group wins.
 */
export function profileKeyFor(groupRefs, config, tree) {
    if (!(config.profiles || []).length) return DEFAULT_PROFILE;
    const ids = (groupRefs || []).map(g => (typeof g === "string" ? g : g && g.id)).filter(Boolean);
    let best = DEFAULT_PROFILE, bestRank = -1;
    for (const m of profileMatchers(config, tree)) {
        if (m.rank > bestRank && m.test(ids)) { best = m.id; bestRank = m.rank; }
    }
    return best;
}

/**
 * The groups offered for their own weights, laid out like the dashboard's location picker:
 * the Report-by group's sub-groups, then the groups beside it one level up (so the divisions are
 * still listed while the report is anchored on one of them), then the combined groups.
 * Returns [{ label, items: [{ id, label }] }]; groups that already have weights are left out.
 */
export function profileGroupSections(config, tree) {
    if (!tree) return [];
    const taken = new Set((config.profiles || []).map(p => p.groupId));
    const usable = id => id !== ROOT_GROUP_ID && !isSystemGroupId(id) && tree.byId.has(id) && !taken.has(id);
    const kidsOf = id => (tree.childrenOf.get(id) || []).filter(usable)
        .map(k => ({ id: k, label: String(tree.byId.get(k).name) })).sort((a, b) => a.label.localeCompare(b.label));
    const home = homeGroupId(config, tree);
    const out = [];
    const own = kidsOf(home);
    if (own.length) out.push({ label: home === ROOT_GROUP_ID ? "Groups" : String(tree.byId.get(home).name), items: own });
    const parent = home === ROOT_GROUP_ID ? null : tree.parentOf.get(home);
    if (parent && parent !== ROOT_GROUP_ID && tree.byId.has(parent)) {
        const sib = kidsOf(parent);
        if (sib.length) out.push({ label: String(tree.byId.get(parent).name), items: sib });
    }
    const combined = (config.customGroups || []).filter(g => !taken.has(CUSTOM_PREFIX + g.id)).map(g => ({ id: CUSTOM_PREFIX + g.id, label: g.name }));
    if (combined.length) out.push({ label: "Combined groups", items: combined });
    return out;
}

/** Display name of the group a weight profile belongs to (a real group or a combined group). */
export function profileGroupName(groupId, config, tree) {
    const id = String(groupId || "");
    if (id.startsWith(CUSTOM_PREFIX)) {
        const cg = (config.customGroups || []).find(g => CUSTOM_PREFIX + g.id === id);
        return cg ? cg.name : "Combined group";
    }
    const g = tree && tree.byId.get(id);
    return g ? g.name : (tree && tree.restricted ? "A group outside your access" : id);
}

/** Parts of a series (per weight profile) that have distance in period i: [{ key, counts, km }]. */
function partsAt(series, i) {
    const out = [];
    for (const [key, part] of Object.entries(series.parts || {})) {
        const km = part.distanceKm[i] || 0;
        if (km > 0) out.push({ key, counts: part.counts[i] || {}, km });
    }
    return out;
}

/* ------------------------------ scoring ------------------------------ */

/** Exposure in the configured unit (miles or km) from km. */
export function exposureOf(distanceKm, config) {
    return config.unit === "km" ? distanceKm : distanceKm / KM_PER_MILE;
}

/** Events per 1,000 exposure units. */
export function rateFor(count, distanceKm, config) {
    const exp = exposureOf(distanceKm, config);
    return exp > 0 ? (count / exp) * 1000 : null;
}

export function isVolumeMode(config) { return !!config && config.scoreMode === "volume"; }

/** The rate at which a rule has cost its whole weight: its own sensitivity, or the shared one in volume mode. */
export function zeroAtFor(rule, config) {
    return isVolumeMode(config) ? config.volumeZeroAt : rule.maxRate;
}

/**
 * Sub-score for one rule: 100 at zero events, 0 when the rate reaches its zero-at value.
 * Capped mode stops at 0 (the rule has cost its whole weight); volume mode keeps going below 0,
 * so the rule keeps costing points — the total score is what stops at 0.
 */
export function subScoreFor(count, distanceKm, rule, config) {
    const rate = rateFor(count, distanceKm, config);
    if (rate == null) return null;
    const sub = 100 * (1 - rate / zeroAtFor(rule, config));
    return isVolumeMode(config) ? sub : Math.max(0, sub);
}

/**
 * @param counts  { ruleId: count }
 * @param distanceKm  km driven in the period
 * @returns number|null  null when exposure is below config.minDistance
 */
export function scoreFor(counts, distanceKm, config) {
    if (!config.rules.length) return null;
    if (exposureOf(distanceKm, config) < Math.max(config.minDistance, 1e-9)) return null;
    return Math.min(100, Math.max(0, weightedRaw(counts, distanceKm, config)));
}

/** Σ subScore × weight for one set of weights — no minimum-distance check, not limited to 0–100. */
function weightedRaw(counts, distanceKm, config) {
    let total = 0;
    for (const r of config.rules) {
        const sub = subScoreFor(counts[r.id] || 0, distanceKm, r, config);
        total += (sub == null ? 0 : sub) * (r.weight / 100);
    }
    return total;
}

/** Weighted "unsafe points" — Σ events × weight; context only (rank-free magnitude). */
export function pointsFor(counts, config) {
    let pts = 0;
    for (const r of config.rules) pts += (counts[r.id] || 0) * r.weight;
    return pts;
}

export function bandFor(score, config) {
    if (score == null) return "Low exposure";
    if (score >= config.bands.low) return "Low";
    if (score >= config.bands.medium) return "Medium";
    return "High";
}

export function trendPct(current, previous) {
    if (current == null || previous == null) return null;
    if (previous === 0) return current === 0 ? 0 : null;
    return ((current - previous) / previous) * 100;
}

/** Absolute change in score points (0–100 scale) — more readable than % for scores. */
export function deltaPts(current, previous) {
    if (current == null || previous == null) return null;
    return current - previous;
}

export function median(values) {
    const v = values.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function toDisplayDistance(km, unit) {
    return unit === "km" ? km : km / KM_PER_MILE;
}

/* ------------------------------ aggregation ------------------------------ */

function emptyPart(nPeriods) {
    return { counts: Array.from({ length: nPeriods }, () => ({})), distanceKm: new Array(nPeriods).fill(0) };
}
function emptySeries(nPeriods) {
    return {
        counts: Array.from({ length: nPeriods }, () => ({})),
        distanceKm: new Array(nPeriods).fill(0),
        engineHours: new Array(nPeriods).fill(0),
        events: 0,
        parts: {}     // per weight profile: { [profileKey]: { counts[], distanceKm[] } }
    };
}
function partOf(series, key) {
    return series.parts[key] || (series.parts[key] = emptyPart(series.counts.length));
}

function addCount(series, idx, ruleId, key = DEFAULT_PROFILE) {
    series.counts[idx][ruleId] = (series.counts[idx][ruleId] || 0) + 1;
    const part = partOf(series, key);
    part.counts[idx][ruleId] = (part.counts[idx][ruleId] || 0) + 1;
    series.events++;
}
function addDistance(series, idx, km, key = DEFAULT_PROFILE) {
    series.distanceKm[idx] += km;
    partOf(series, key).distanceKm[idx] += km;
}

/**
 * Aggregate raw records into per-device / per-driver series.
 *
 * @param periods     from buildPeriods
 * @param config      normalized config
 * @param exceptions  [{ activeFrom: ISO|ms, device: {id}, driver?: {id}, rule: {id} }]
 * @param trips       [{ start: ISO|ms, device: {id}, driver?: {id}, distance: km }]
 * @param deviceIds   Set of device ids in scope (others are ignored)
 * @param engineHours optional [{ device:{id}, periodIndex, hours }]
 * @param profileOf   optional Map deviceId → weight-profile key (events and miles are filed under
 *                    the profile of the vehicle they happened on, for vehicles and drivers alike)
 */
export function aggregate({ periods, config, exceptions, trips, deviceIds, engineHours = [], profileOf }) {
    const keyOf = devId => (profileOf && profileOf.get(devId)) || DEFAULT_PROFILE;
    const n = periods.length;
    const ruleIds = new Set(config.rules.map(r => r.id));
    const byDevice = new Map();
    const byDriver = new Map();
    const get = (map, id) => {
        let s = map.get(id);
        if (!s) { s = emptySeries(n); map.set(id, s); }
        return s;
    };

    for (const e of exceptions) {
        const devId = e.device && e.device.id;
        const ruleId = e.rule && e.rule.id;
        if (!devId || !ruleId || !ruleIds.has(ruleId)) continue;
        if (deviceIds && !deviceIds.has(devId)) continue;
        const idx = bucketIndex(periods, toMs(e.activeFrom));
        if (idx < 0) continue;
        addCount(get(byDevice, devId), idx, ruleId, keyOf(devId));
        const drvId = e.driver && e.driver.id;
        if (drvId && drvId !== "UnknownDriverId" && drvId !== "NoDriverId") addCount(get(byDriver, drvId), idx, ruleId, keyOf(devId));
    }

    for (const t of trips) {
        const devId = t.device && t.device.id;
        if (!devId || (deviceIds && !deviceIds.has(devId))) continue;
        const idx = bucketIndex(periods, toMs(t.start));
        if (idx < 0) continue;
        const km = Number(t.distance) || 0;
        addDistance(get(byDevice, devId), idx, km, keyOf(devId));
        const drvId = t.driver && t.driver.id;
        if (drvId && drvId !== "UnknownDriverId" && drvId !== "NoDriverId") addDistance(get(byDriver, drvId), idx, km, keyOf(devId));
    }

    for (const eh of engineHours) {
        const devId = eh.device && eh.device.id;
        if (!devId || (deviceIds && !deviceIds.has(devId))) continue;
        if (eh.periodIndex >= 0 && eh.periodIndex < n) get(byDevice, devId).engineHours[eh.periodIndex] += Number(eh.hours) || 0;
    }

    // Ensure every in-scope device has a series (zero events still counts as a subject).
    if (deviceIds) for (const id of deviceIds) get(byDevice, id);

    return { byDevice, byDriver };
}

function toMs(v) {
    return typeof v === "number" ? v : Date.parse(v);
}

/** Sum several series into one (used for groups and the fleet total). */
export function sumSeries(seriesList, nPeriods) {
    const out = emptySeries(nPeriods);
    for (const s of seriesList) {
        for (let i = 0; i < nPeriods; i++) {
            out.distanceKm[i] += s.distanceKm[i];
            out.engineHours[i] += s.engineHours[i];
            for (const [ruleId, c] of Object.entries(s.counts[i])) out.counts[i][ruleId] = (out.counts[i][ruleId] || 0) + c;
        }
        for (const [key, part] of Object.entries(s.parts || {})) {
            const op = partOf(out, key);
            for (let i = 0; i < nPeriods; i++) {
                op.distanceKm[i] += part.distanceKm[i];
                for (const [ruleId, c] of Object.entries(part.counts[i])) op.counts[i][ruleId] = (op.counts[i][ruleId] || 0) + c;
            }
        }
        out.events += s.events;
    }
    return out;
}

/**
 * Score of a series in period i. With weight profiles, each profile's share of the series is
 * scored with its own weights and the results are averaged by distance driven — so a division
 * row uses that division's weights and a mixed total stays consistent with its parts.
 */
export function scoreAt(series, i, config) {
    const counts = series.counts[i] || {}, km = series.distanceKm[i] || 0;
    if (!(config.profiles || []).length || !series.parts) return scoreFor(counts, km, config);
    if (!config.rules.length) return null;
    if (exposureOf(km, config) < Math.max(config.minDistance, 1e-9)) return null;
    const parts = partsAt(series, i);
    if (!parts.length) return scoreFor(counts, km, config);
    let acc = 0, dist = 0;
    // Average first, limit to 0–100 after: in volume mode a part can be below 0 before the limit.
    for (const p of parts) { acc += p.km * weightedRaw(p.counts, p.km, configForProfile(config, p.key)); dist += p.km; }
    return Math.min(100, Math.max(0, acc / dist));
}

/** Per-period scores for a series. */
export function scoreSeries(series, config) {
    return series.counts.map((_, i) => scoreAt(series, i, config));
}

/** Profile keys that contribute distance to a series in period i (for "which weights apply" labels). */
export function profilesAt(series, i) {
    return partsAt(series, i).map(p => p.key);
}

/** Row summary for tables: score at period `idx` (default: latest), previous, trend, band, totals. */
export function summarize(series, config, idx) {
    const scores = scoreSeries(series, config);
    const n = scores.length;
    const i = idx == null ? n - 1 : Math.min(Math.max(idx, 0), n - 1);
    const current = scores[i];
    const previous = i > 0 ? scores[i - 1] : null;
    const currentCounts = series.counts[i] || {};
    return {
        scores,
        current,
        previous,
        trend: trendPct(current, previous),
        delta: deltaPts(current, previous),
        band: bandFor(current, config),
        currentEvents: Object.values(currentCounts).reduce((a, b) => a + b, 0),
        currentPoints: pointsFor(currentCounts, config),
        currentDistanceKm: series.distanceKm[i] || 0,
        totalEvents: series.events,
        totalDistanceKm: series.distanceKm.reduce((a, b) => a + b, 0),
        totalPoints: series.counts.reduce((a, c) => a + pointsFor(c, config), 0)
    };
}

/** Per-rule totals for the current vs previous period across a set of series. */
export function ruleBreakdown(series, config, idx) {
    const n = series.counts.length;
    const i = idx == null ? n - 1 : Math.min(Math.max(idx, 0), n - 1);
    const cur = series.counts[i] || {};
    const prev = i > 0 ? series.counts[i - 1] || {} : {};
    const curKm = series.distanceKm[i] || 0;
    const prevKm = i > 0 ? series.distanceKm[i - 1] || 0 : 0;
    // With weight profiles, each profile's share contributes its own weight and sub-score,
    // averaged by distance — so the impacts still add up to (100 − score).
    const parts = (config.profiles || []).length && series.parts ? partsAt(series, i) : [];
    const partKm = parts.reduce((a, p) => a + p.km, 0);
    const mixed = new Set(parts.map(p => p.key)).size > 1;
    return config.rules.map(r => {
        const c = cur[r.id] || 0, p = prev[r.id] || 0;
        let weight = r.weight, maxRate = zeroAtFor(r, config), sub = subScoreFor(c, curKm, r, config), impact = sub == null ? 0 : (100 - sub) * (r.weight / 100);
        if (parts.length) {
            let w = 0, imp = 0;
            for (const part of parts) {
                const pr = configForProfile(config, part.key).rules.find(x => x.id === r.id) || r;
                const ps = subScoreFor(part.counts[r.id] || 0, part.km, pr, config);
                w += (part.km / partKm) * pr.weight;
                imp += (part.km / partKm) * (ps == null ? 0 : (100 - ps) * (pr.weight / 100));
                if (!mixed) maxRate = zeroAtFor(pr, config);
            }
            weight = Math.round(w * 10) / 10;
            impact = imp;
            sub = w > 0 ? (isVolumeMode(config) ? 100 - (imp * 100) / w : Math.max(0, 100 - (imp * 100) / w)) : sub;
        }
        return {
            id: r.id, name: r.name, weight, maxRate, mixed,
            current: c, previous: p, trend: trendPct(c, p),
            rate: rateFor(c, curKm, config), previousRate: rateFor(p, prevKm, config),
            subScore: sub,
            // points lost from the 100 ceiling because of this rule (what the bar shows)
            impact,
            currentPoints: c * weight,
            perPeriod: series.counts.map(cc => cc[r.id] || 0),
            total: series.counts.reduce((a, cc) => a + (cc[r.id] || 0), 0)
        };
    }).sort((a, b) => b.impact - a.impact || b.current - a.current);
}

/* ------------------------------ who drove a vehicle ------------------------------ */

/**
 * The identified drivers of each vehicle between `start` and `end`, from its trips (and, failing
 * that, its events): Map(deviceId → [driverId, …]), the one who drove furthest first. A vehicle
 * with no identified driver in that time is simply not in the map.
 */
export function driversByVehicle({ trips, exceptions, start, end }) {
    const km = new Map();   // deviceId → Map(driverId → km)
    const add = (deviceId, driverId, d) => {
        if (!deviceId || isNoDriver(driverId)) return;
        let m = km.get(deviceId);
        if (!m) { m = new Map(); km.set(deviceId, m); }
        m.set(driverId, (m.get(driverId) || 0) + d);
    };
    for (const t of trips || []) {
        const at = Date.parse(t.start);
        if (at >= start && at <= end) add(t.device && t.device.id, t.driver && t.driver.id, Number(t.distance) || 0);
    }
    for (const e of exceptions || []) {
        const at = Date.parse(e.activeFrom);
        if (at >= start && at <= end) add(e.device && e.device.id, e.driver && e.driver.id, 0);
    }
    const out = new Map();
    for (const [deviceId, m] of km) out.set(deviceId, [...m.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]));
    return out;
}

/** "Name A, Name B +2 more", or "Unknown" when nobody was identified. */
export function driverNamesText(driverIds, nameOf, max = 2) {
    const names = [...new Set((driverIds || []).map(nameOf).filter(Boolean))];
    if (!names.length) return "Unknown";
    return names.length > max ? `${names.slice(0, max).join(", ")} +${names.length - max} more` : names.join(", ");
}

/* ------------------------------ coaching ------------------------------ */

/** "a@x.com; b@x.com" (or an array) → ["a@x.com", "b@x.com"], keeping only things shaped like an address. */
export function parseEmails(v) {
    const parts = Array.isArray(v) ? v : String(v == null ? "" : v).split(/[\s,;]+/);
    return [...new Set(parts.map(x => String(x).trim()).filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)))];
}

/** The two numbers for one rule: { warnAt, escalateAt, off }. */
export function coachingThresholds(config, ruleId) {
    const c = (config && config.coaching) || DEFAULT_CONFIG.coaching;
    const o = (c.rules || {})[ruleId] || {};
    const warnAt = o.warnAt != null ? o.warnAt : c.warnAt;
    const escalateAt = Math.max(warnAt, o.escalateAt != null ? o.escalateAt : c.escalateAt);
    return { warnAt, escalateAt, off: !!o.off || c.enabled === false };
}

/** MyGeotab uses placeholder ids when nobody was identified as the driver. */
export function isNoDriver(id) {
    return !id || /^(Unknown|No)Driver/i.test(String(id));
}

/** Local calendar day as YYYY-MM-DD — the stable name of a coaching week (its first day). */
export function dayKey(t) {
    const d = new Date(t);
    const pad = v => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The calendar weeks coaching can be worked out for: weeks that lie completely inside the data
 * that was loaded ([from, to]), newest last. The last one is the current week "so far".
 */
export function coachingWeeks(now, weekStart, from, max = 8) {
    return buildPeriods(now, "week", max, weekStart).filter(w => w.start >= from).map(w => ({ ...w, key: dayKey(w.start) }));
}

/**
 * Who has reached a coaching step in one week.
 *   rows     one per driver + rule at or above the rule's warning number:
 *            { key, weekKey, driverId, ruleId, ruleName, count, level (1 = driver warning,
 *              2 = supervisor included), warnAt, escalateAt, events:[{id, at, deviceId}], deviceIds }
 *   noDriver the same count per vehicle + rule for events where no driver was identified —
 *            nobody can be written to for those.
 * `deviceIds` (a Set) limits the count to vehicles that are scored.
 */
export function coachingQueue({ exceptions, week, config, deviceIds }) {
    const names = new Map(config.rules.map(r => [r.id, r.name]));
    const byKey = new Map(), byVehicle = new Map();
    for (const e of exceptions || []) {
        const ruleId = e.rule && e.rule.id;
        if (!names.has(ruleId)) continue;
        const deviceId = e.device && e.device.id;
        if (deviceIds && !deviceIds.has(deviceId)) continue;
        const at = Date.parse(e.activeFrom);
        if (!(at >= week.start && at <= week.end)) continue;
        const th = coachingThresholds(config, ruleId);
        if (th.off) continue;
        const driverId = e.driver && e.driver.id;
        const none = isNoDriver(driverId);
        const map = none ? byVehicle : byKey;
        const k = `${none ? deviceId : driverId}|${ruleId}`;
        let row = map.get(k);
        if (!row) { row = { driverId: none ? null : driverId, deviceId: none ? deviceId : null, ruleId, ruleName: names.get(ruleId), warnAt: th.warnAt, escalateAt: th.escalateAt, events: [] }; map.set(k, row); }
        row.events.push({ id: e.id, at, deviceId });
    }
    const finish = (row, noDriver) => {
        row.events.sort((a, b) => a.at - b.at);
        row.count = row.events.length;
        row.level = row.count >= row.escalateAt ? 2 : 1;
        row.deviceIds = [...new Set(row.events.map(x => x.deviceId))];
        row.weekKey = week.key || dayKey(week.start);
        row.key = `${row.weekKey}|${noDriver ? "vehicle:" + row.deviceId : row.driverId}|${row.ruleId}`;
        return row;
    };
    const order = (a, b) => b.level - a.level || b.count - a.count || String(a.ruleName).localeCompare(String(b.ruleName));
    return {
        rows: [...byKey.values()].map(r => finish(r, false)).filter(r => r.count >= r.warnAt).sort(order),
        noDriver: [...byVehicle.values()].map(r => finish(r, true)).filter(r => r.count >= r.warnAt).sort(order)
    };
}

/**
 * Supervisor email(s) for someone in these groups: the list of the most specific group that has
 * one, else the "*" list. Returns { groupId, emails }.
 */
export function supervisorsFor(groupRefs, config, tree) {
    const lists = ((config && config.coaching) || {}).supervisors || {};
    const ids = (groupRefs || []).map(g => (typeof g === "string" ? g : g && g.id)).filter(Boolean);
    const depth = id => { let d = 0, cur = id, guard = 0; while (tree && tree.parentOf.has(cur) && guard++ < 50) { cur = tree.parentOf.get(cur); d++; } return d; };
    let best = null, bestDepth = -1;
    for (const gid of Object.keys(lists)) {
        if (gid === "*") continue;
        const sub = tree && tree.byId.has(gid) ? tree.descendants(gid) : new Set([gid]);
        if (ids.some(id => sub.has(id)) && depth(gid) > bestDepth) { best = gid; bestDepth = depth(gid); }
    }
    if (best) return { groupId: best, emails: parseEmails(lists[best]) };
    return { groupId: lists["*"] ? "*" : null, emails: parseEmails(lists["*"]) };
}

const fmtWhen = t => new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fmtDay = t => new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

/**
 * The message for one coaching step. `level` 1 goes to the driver; 2 goes to the driver with the
 * supervisor(s) copied. Returns { to, cc, subject, body } — plain text, nothing is sent from here.
 */
export function coachingEmail({ row, level, week, driverName, driverEmail, supervisorEmails = [], vehicleNameOf = id => id }) {
    const lv = level || row.level;
    const times = row.count === 1 ? "1 time" : `${row.count} times`;
    const lastDay = Math.min(week.end, Date.now());
    const span = `${fmtDay(week.start)} to ${fmtDay(lastDay)}`;
    const shown = row.events.slice(0, 10);
    const lines = shown.map(e => `  - ${fmtWhen(e.at)}, ${vehicleNameOf(e.deviceId)}`);
    if (row.events.length > shown.length) lines.push(`  - and ${row.events.length - shown.length} more`);
    const body = [
        `Hello ${driverName || "driver"},`,
        "",
        `This is a coaching notice from your fleet safety program. From ${span}, the rule "${row.ruleName}" was recorded ${times} while you were driving:`,
        "",
        ...lines,
        "",
        lv >= 2
            ? `A driver who reaches ${row.escalateAt} of the same event in one week is asked to review them with their supervisor, who is copied on this message.`
            : `A driver who reaches ${row.warnAt} of the same event in one week receives this notice. At ${row.escalateAt}, the driver's supervisor is included.`,
        "",
        "If you believe any of these events were recorded in error, tell your supervisor so they can be reviewed.",
        "",
        "This notice is kept as part of the fleet's safety coaching record."
    ].join("\n");
    return {
        to: parseEmails(driverEmail),
        cc: lv >= 2 ? parseEmails(supervisorEmails) : [],
        subject: `Safety coaching notice: ${row.ruleName}, ${times} this week`,
        body
    };
}

/** What is stored for one coaching step (one add-in data record each — records are size-limited). */
export function coachingRecord({ row, level, week, email, driverName, vehicleNames = [], loggedBy = "", mode = "demo", now = Date.now() }) {
    return {
        type: "coaching", v: 1, mode,
        key: row.key, level: level || row.level,
        weekStart: dayKey(week.start), weekEnd: dayKey(Math.min(week.end, now)),
        driverId: row.driverId, driverName: driverName || "",
        ruleId: row.ruleId, ruleName: row.ruleName,
        count: row.count, warnAt: row.warnAt, escalateAt: row.escalateAt,
        to: email.to, cc: email.cc, subject: email.subject, body: String(email.body).slice(0, 4000),
        vehicles: vehicleNames.slice(0, 20),
        eventIds: row.events.slice(0, 60).map(e => e.id),
        firstEvent: row.events.length ? new Date(row.events[0].at).toISOString() : null,
        lastEvent: row.events.length ? new Date(row.events[row.events.length - 1].at).toISOString() : null,
        loggedAt: new Date(now).toISOString(), loggedBy
    };
}

/** Where a queue row stands against the log: { state: "due" | "supervisor-due" | "logged", loggedLevel, records }. */
export function coachingStatus(row, log) {
    const records = (log || []).filter(r => r && r.key === row.key);
    const loggedLevel = records.reduce((a, r) => Math.max(a, Number(r.level) || 0), 0);
    const state = loggedLevel >= row.level ? "logged" : loggedLevel >= 1 ? "supervisor-due" : "due";
    return { state, loggedLevel, records };
}

/* ------------------------------ groups ------------------------------ */

/**
 * Build hierarchy helpers from Geotab Group records ({id, name, children:[{id}], parent?}).
 * Returns { byId, parentOf, childrenOf, descendants(id) -> Set }.
 */
export function buildGroupTree(groups) {
    const byId = new Map();
    const parentOf = new Map();
    const childrenOf = new Map();
    for (const g of groups) {
        byId.set(g.id, g);
        const kids = (g.children || []).map(c => c.id);
        childrenOf.set(g.id, kids);
        for (const k of kids) parentOf.set(k, g.id);
    }
    const cache = new Map();
    function descendants(id) {
        if (cache.has(id)) return cache.get(id);
        const set = new Set([id]);
        const stack = [...(childrenOf.get(id) || [])];
        while (stack.length) {
            const x = stack.pop();
            if (set.has(x)) continue;
            set.add(x);
            for (const k of childrenOf.get(x) || []) stack.push(k);
        }
        cache.set(id, set);
        return set;
    }
    // A user whose data access is limited to certain groups gets only those groups (and the ones
    // under them) from the server — not the company group and not the groups above their own.
    // Give the tree a stand-in root holding whatever top-level groups they can see, so every
    // "start from the top" path still has somewhere to start.
    const restricted = !byId.has(ROOT_GROUP_ID);
    if (restricted) {
        const tops = groups.filter(g => !parentOf.has(g.id) && !isSystemGroupId(g.id)).map(g => g.id);
        byId.set(ROOT_GROUP_ID, { id: ROOT_GROUP_ID, name: "All groups", children: tops.map(id => ({ id })), virtual: true });
        childrenOf.set(ROOT_GROUP_ID, tops);
        for (const k of tops) parentOf.set(k, ROOT_GROUP_ID);
    }
    const roots = [...byId.keys()].filter(id => !parentOf.has(id));
    return { byId, parentOf, childrenOf, descendants, roots, restricted };
}

/**
 * The group a report starts from: the Report-by group when this user can see it; for a user who
 * only sees one top-level group (their own division), that group; otherwise the top of the tree.
 */
export function homeGroupId(config, tree) {
    if (config && config.displayGroupId && tree.byId.has(config.displayGroupId)) return config.displayGroupId;
    if (tree.restricted) {
        const tops = tree.childrenOf.get(ROOT_GROUP_ID) || [];
        if (tops.length === 1) return tops[0];
    }
    return ROOT_GROUP_ID;
}

export const ROOT_GROUP_ID = "GroupCompanyId";

/**
 * Roll device series up to the children of `nodeId`. Devices that belong to the
 * node directly (not via any child subtree) appear under a synthetic "Direct" row.
 */
export function groupRollup({ nodeId, tree, devices, byDevice, config, nPeriods, idx, childIds: childIdsIn }) {
    const node = tree.byId.get(nodeId);
    const childIds = childIdsIn || tree.childrenOf.get(nodeId) || [];
    const rows = [];
    const assigned = new Set();
    for (const cid of childIds) {
        const subtree = tree.descendants(cid);
        const members = devices.filter(d => (d.groups || []).some(g => subtree.has(g.id)));
        for (const m of members) assigned.add(m.id);
        const series = sumSeries(members.map(m => byDevice.get(m.id)).filter(Boolean), nPeriods);
        rows.push({
            id: cid, name: (tree.byId.get(cid) || {}).name || cid, kind: "group",
            vehicles: members.length, hasChildren: (tree.childrenOf.get(cid) || []).length > 0,
            series, ...summarize(series, config, idx)
        });
    }
    // Everything in scope that is not under any child: for the company root these are devices
    // directly in the company group; for a display group such as "Locations" they are the
    // vehicles not assigned to any location.
    const unassigned = devices.filter(d => !assigned.has(d.id));
    if (unassigned.length && childIds.length) {
        const series = sumSeries(unassigned.map(m => byDevice.get(m.id)).filter(Boolean), nPeriods);
        rows.push({
            id: `${nodeId}::unassigned`, name: "Unassigned vehicles", kind: "unassigned", vehicles: unassigned.length, hasChildren: false,
            deviceIds: unassigned.map(d => d.id), series, ...summarize(series, config, idx)
        });
    }
    void node;
    return rows.filter(r => r.vehicles > 0);
}

/** Devices in the subtree of nodeId. `wholeFleetIds` are nodes that scope to every device (root, display group). */
export function devicesUnder(nodeId, tree, devices, wholeFleetIds = []) {
    if (nodeId === ROOT_GROUP_ID || wholeFleetIds.includes(nodeId)) return devices;
    const subtree = tree.descendants(nodeId);
    return devices.filter(d => (d.groups || []).some(g => subtree.has(g.id)));
}

/* ------------------------------ scopes ------------------------------ */

export const CUSTOM_PREFIX = "custom:";

function unionDescendants(ids, tree) {
    const out = new Set();
    for (const id of ids || []) {
        if (tree.byId.has(id)) for (const x of tree.descendants(id)) out.add(x);
        else out.add(id);
    }
    return out;
}

/**
 * Turn a node id — a real group id or "custom:<id>" for a combined group — into a scope:
 *   { id, name, custom, wholeFleet, include:Set, exclude:Set, childIds:[], crumbs:[{id,name}] }
 * A vehicle/driver is in scope when one of its groups is in `include` and none is in `exclude`
 * (`wholeFleet` scopes match everything). Unknown ids fall back to `homeId`.
 */
export function resolveScope(nodeId, tree, config, homeId = ROOT_GROUP_ID) {
    const id = String(nodeId || homeId);
    if (id.startsWith(CUSTOM_PREFIX)) {
        const cg = (config.customGroups || []).find(g => CUSTOM_PREFIX + g.id === id);
        if (cg) {
            const inc = cg.include.filter(g => tree.byId.has(g));
            const exclude = unionDescendants(cg.exclude, tree);
            // One included parent → compare its children (minus excluded ones); several → compare them.
            const childIds = (inc.length === 1 ? (tree.childrenOf.get(inc[0]) || []) : inc).filter(c => !exclude.has(c));
            return {
                id, name: cg.name, custom: true, wholeFleet: false,
                include: unionDescendants(inc, tree), exclude, childIds,
                crumbs: [...breadcrumb(homeId, tree), { id, name: cg.name }]
            };
        }
        return resolveScope(homeId, tree, config, homeId);
    }
    if (!tree.byId.has(id)) {
        // Never look for the top again once the top itself is missing — that loop blanked the page
        // for users without access to the company group.
        if (id === ROOT_GROUP_ID) return { id, name: "All groups", custom: false, wholeFleet: true, include: new Set(), exclude: new Set(), childIds: [], crumbs: [] };
        return id === homeId ? resolveScope(ROOT_GROUP_ID, tree, config, ROOT_GROUP_ID) : resolveScope(homeId, tree, config, homeId);
    }
    return {
        id, name: tree.byId.get(id).name, custom: false, wholeFleet: id === ROOT_GROUP_ID,
        include: tree.descendants(id), exclude: new Set(), childIds: tree.childrenOf.get(id) || [],
        crumbs: breadcrumb(id, tree)
    };
}

/** Does a subject with these group memberships fall in the scope? */
export function inScope(groupRefs, scope) {
    if (scope.wholeFleet) return true;
    let hit = false;
    for (const g of groupRefs || []) {
        const id = typeof g === "string" ? g : g && g.id;
        if (scope.exclude.has(id)) return false;
        if (scope.include.has(id)) hit = true;
    }
    return hit;
}

export function devicesInScope(scope, devices) {
    return scope.wholeFleet ? devices : devices.filter(d => inScope(d.groups, scope));
}

/**
 * Should vehicles outside the Report-by group be reported (as "Unassigned") at the home node?
 * Explicit setting wins; otherwise only when the group covers at least 75% of the fleet — i.e. it
 * is meant to hold everyone (Locations) rather than being one slice (a single division).
 */
export function shouldIncludeOutside(config, outsideCount, totalCount) {
    if (!outsideCount) return false;
    if (config.includeOutside === true) return true;
    if (config.includeOutside === false) return false;
    return totalCount > 0 && outsideCount <= totalCount * 0.25;
}

export function breadcrumb(nodeId, tree) {
    const out = [];
    let cur = nodeId;
    let guard = 0;
    while (cur && guard++ < 100) {
        const g = tree.byId.get(cur);
        // The stand-in root of a restricted user's tree is not a real group — leave it out of the path,
        // unless it is the node being shown.
        if (!(g && g.virtual) || cur === nodeId) out.unshift({ id: cur, name: g ? g.name : cur });
        cur = tree.parentOf.get(cur);
    }
    return out;
}

/* ------------------------------ formatting ------------------------------ */

export function fmtScore(v) {
    if (v == null) return "—";
    return Math.round(v).toLocaleString();
}

export function fmtPct(v) {
    if (v == null) return "—";
    const r = Math.round(v);
    return `${r > 0 ? "+" : ""}${r}%`;
}

export function fmtDistance(km, unit, precise = false) {
    const d = toDisplayDistance(km, unit);
    const u = unit === "km" ? "km" : "mi";
    if (precise || d < 10) return `${d.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: d < 10 ? 1 : 0 })} ${u}`;
    return `${Math.round(d).toLocaleString()} ${u}`;
}

export function scoreUnitLabel() {
    return "out of 100";
}

export function rateUnitLabel(config) {
    return config.unit === "km" ? "per 1,000 km" : "per 1,000 mi";
}

export function fmtRate(v) {
    if (v == null) return "—";
    return v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString();
}

export function fmtDelta(v) {
    if (v == null) return "—";
    const r = Math.round(v * 10) / 10;
    return `${r > 0 ? "+" : ""}${r.toLocaleString(undefined, { maximumFractionDigits: 1 })}`;
}
