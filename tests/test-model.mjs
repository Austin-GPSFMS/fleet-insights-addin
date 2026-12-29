import assert from "node:assert/strict";
import {
    driversByVehicle, driverNamesText, canConfigure,
    coachingWeeks, coachingQueue, coachingThresholds, coachingEmail, coachingRecord, coachingStatus, supervisorsFor, parseEmails, isNoDriver, dayKey,
    zeroAtFor, homeGroupId, suggestSeverity, suggestWeights, weightsFromSeverity, profileGroupName, profileGroupSections, SEVERITY_FACTORS,
    profileKeyFor, configForProfile, scoreAt, profilesAt,
    resolveScope, inScope, devicesInScope, shouldIncludeOutside, buildRangePeriods, focusLabel, lastBarLabel,
    displayGroupLabel, isSystemGroupId,
    buildPeriods, bucketIndex, normalizeConfig, normalizeWeights, scoreFor, subScoreFor, rateFor, bandFor, trendPct, median,
    aggregate, sumSeries, summarize, ruleBreakdown, buildGroupTree, groupRollup, devicesUnder, breadcrumb, scorableDevices
} from "../src/model.js";

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok -", name); }

const KM_PER_MILE = 1.60934;
const mi = m => m * KM_PER_MILE;

const config = normalizeConfig({
    version: 2,
    rules: [
        { id: "r1", name: "Seatbelt", weight: 40, maxRate: 25 },   // 25 events / 1,000 mi → 0
        { id: "r2", name: "Cell phone use", weight: 60, maxRate: 5 } // 5 events / 1,000 mi → 0
    ],
    period: "week", periods: 4, unit: "miles", minDistance: 10, bands: { low: 90, medium: 75 }
});

test("periods are calendar-aligned, contiguous, oldest first; only the last is partial", () => {
    // Mon 2026-10-19 12:00 — weeks starting Monday
    const end = new Date(2026, 9, 19, 12, 0, 0);
    const p = buildPeriods(end, "week", 4, 1);
    assert.equal(p.length, 4);
    for (let i = 1; i < p.length; i++) assert.equal(p[i].start, p[i - 1].end + 1);
    assert.deepEqual(p.map(x => x.partial), [false, false, false, true]);
    // current week starts Mon Oct 19 00:00 and ends at the end of "today"
    assert.equal(new Date(p[3].start).getDate(), 19);
    assert.equal(new Date(p[3].start).getDay(), 1);
    assert.equal(new Date(p[3].end).getDate(), 19);
    // previous full weeks: Oct 12–18, Oct 5–11, Sep 28–Oct 4
    assert.equal(new Date(p[2].start).getDate(), 12);
    assert.equal(new Date(p[2].end).getDate(), 18);
    assert.equal(new Date(p[0].start).getMonth(), 8);
    assert.equal(new Date(p[0].start).getDate(), 28);
    // Sunday-start weeks: current week starts Sun Oct 18
    const ps = buildPeriods(end, "week", 2, 0);
    assert.equal(new Date(ps[1].start).getDate(), 18);
    assert.equal(new Date(ps[1].start).getDay(), 0);
    // Stability: the same completed week has identical bounds whether viewed Monday or Thursday
    const thu = buildPeriods(new Date(2026, 9, 22, 9, 0, 0), "week", 4, 1);
    assert.equal(thu[2].start, p[2].start);
    assert.equal(thu[2].end, p[2].end);
    assert.equal(thu[3].start, p[3].start); // same current week, just longer
    assert.ok(thu[3].end > p[3].end);
    // Months: Oct (to date), Sep, Aug
    const pm = buildPeriods(end, "month", 3, 1);
    assert.deepEqual(pm.map(x => new Date(x.start).getMonth()), [7, 8, 9]);
    assert.equal(new Date(pm[1].end).getDate(), 30);
    // Days
    const pd = buildPeriods(end, "day", 3, 1);
    assert.deepEqual(pd.map(x => new Date(x.start).getDate()), [17, 18, 19]);
    assert.equal(bucketIndex(p, new Date(2026, 9, 15).getTime()), 2);
    assert.equal(bucketIndex(p, new Date(2026, 8, 20).getTime()), -1);
});

test("config: weights normalize to 100, v1 points/bands migrate, clamps", () => {
    const c = normalizeConfig({ rules: [{ id: 1, points: 3 }, { id: 2, points: 1 }], period: "bogus", periods: 100, bands: { low: 10, medium: 30 } });
    assert.deepEqual(c.rules.map(r => r.weight), [75, 25]);
    assert.equal(c.rules[0].maxRate, 25); // default when name is unknown
    assert.equal(c.period, "week");
    assert.equal(c.periods, 26);
    assert.deepEqual(c.bands, { low: 90, medium: 75 }); // v1 lower-is-better bands reset
    assert.equal(c.version, 2);
    const nw = normalizeWeights([{ weight: 1 }, { weight: 1 }, { weight: 1 }]);
    assert.equal(nw.reduce((a, r) => a + r.weight, 0), 100);
    assert.deepEqual(normalizeWeights([{ weight: 0 }, { weight: 0 }]).map(r => r.weight), [50, 50]);
    const named = normalizeConfig({ version: 2, rules: [{ id: "a", name: "Cell phone use" }, { id: "b", name: "Harsh Braking" }] });
    assert.equal(named.rules[0].maxRate, 5);
    assert.equal(named.rules[1].maxRate, 40);
    assert.ok(named.rules[0].weight > named.rules[1].weight);
});

test("score: distance matters — 10 events over 100 mi vs 10,000 mi", () => {
    // 10 seatbelt events in 100 mi = 100 / 1,000 mi → far past maxRate 25 → sub 0
    assert.equal(subScoreFor(10, mi(100), config.rules[0], config), 0);
    // 10 seatbelt events in 10,000 mi = 1 / 1,000 mi → 100 × (1 − 1/25) = 96
    assert.ok(Math.abs(subScoreFor(10, mi(10000), config.rules[0], config) - 96) < 1e-9);
    assert.ok(Math.abs(rateFor(10, mi(10000), config) - 1) < 1e-9);
    // total: seatbelt sub 96 × .4 + phone (0 events → 100) × .6 = 98.4
    assert.ok(Math.abs(scoreFor({ r1: 10 }, mi(10000), config) - 98.4) < 1e-9);
    assert.equal(scoreFor({ r1: 10 }, mi(100), config), 60); // 0×.4 + 100×.6
    // one phone event in 500 mi = 2 / 1,000 → sub 60 → 36 + 40 = 76
    assert.ok(Math.abs(scoreFor({ r2: 1 }, mi(500), config) - 76) < 1e-9);
    // below minDistance → not scored
    assert.equal(scoreFor({ r2: 1 }, mi(2), config), null);
    assert.equal(scoreFor({}, mi(2), config), null);
    assert.equal(scoreFor({}, mi(50), config), 100);
    assert.equal(bandFor(95, config), "Low");
    assert.equal(bandFor(80, config), "Medium");
    assert.equal(bandFor(60, config), "High");
    assert.equal(bandFor(null, config), "Low exposure");
});

test("trend and median", () => {
    assert.equal(trendPct(110, 100), 10);
    assert.equal(trendPct(0, 0), 0);
    assert.equal(trendPct(5, 0), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 2.5);
    assert.equal(median([]), null);
});

const periods = buildPeriods(new Date(2026, 9, 15), "week", 4, 1);
const t = (periodIdx, dayOffset = 1) => new Date(periods[periodIdx].start + dayOffset * 3600000).toISOString();
const exceptions = [
    { activeFrom: t(3), device: { id: "d1" }, driver: { id: "u1" }, rule: { id: "r1" } },
    { activeFrom: t(3), device: { id: "d1" }, driver: { id: "u1" }, rule: { id: "r2" } },
    { activeFrom: t(2), device: { id: "d1" }, driver: { id: "UnknownDriverId" }, rule: { id: "r1" } },
    { activeFrom: t(3), device: { id: "d2" }, rule: { id: "r1" } },
    { activeFrom: t(3), device: { id: "d3" }, rule: { id: "r1" } },          // out of scope
    { activeFrom: t(3), device: { id: "d1" }, rule: { id: "rX" } },          // untracked rule
    { activeFrom: "2020-01-01T00:00:00Z", device: { id: "d1" }, rule: { id: "r1" } } // out of range
];
const trips = [
    { start: t(3), device: { id: "d1" }, driver: { id: "u1" }, distance: mi(1000) },
    { start: t(3), device: { id: "d2" }, distance: mi(500) },
    { start: t(2), device: { id: "d1" }, distance: mi(100) },
    { start: t(3), device: { id: "d3" }, distance: 999 }
];
const scope = new Set(["d1", "d2", "d4"]);
const { byDevice, byDriver } = aggregate({ periods, config, exceptions, trips, deviceIds: scope });

test("aggregate buckets by device and driver, respects scope and rule set", () => {
    assert.equal(byDevice.size, 3);
    const d1 = byDevice.get("d1");
    assert.deepEqual(d1.counts[3], { r1: 1, r2: 1 });
    assert.deepEqual(d1.counts[2], { r1: 1 });
    assert.equal(d1.events, 3);
    assert.ok(Math.abs(d1.distanceKm[3] - mi(1000)) < 1e-9);
    assert.ok(!byDevice.has("d3"));
    assert.ok(byDevice.has("d4"));
    assert.equal(byDriver.get("u1").events, 2);
    assert.ok(!byDriver.has("UnknownDriverId"));
});

test("summarize computes current/previous/trend/band on the 0–100 scale", () => {
    const s = summarize(byDevice.get("d1"), config);
    // current: seatbelt 1/1000mi → 96×.4 = 38.4 ; phone 1/1000mi → 80×.6 = 48 → 86.4
    assert.ok(Math.abs(s.current - 86.4) < 1e-9);
    // previous: seatbelt 1 in 100 mi = 10/1000 → 60×.4 = 24 ; phone 0 → 60 → 84
    assert.ok(Math.abs(s.previous - 84) < 1e-9);
    assert.ok(s.delta > 0);
    assert.equal(s.band, "Medium");
    assert.equal(s.currentEvents, 2);
    assert.equal(s.totalEvents, 3);
    assert.equal(summarize(byDevice.get("d4"), config).current, null); // no trips → low exposure
});

test("sumSeries + ruleBreakdown (impact-sorted)", () => {
    const fleet = sumSeries([...byDevice.values()], periods.length);
    assert.deepEqual(fleet.counts[3], { r1: 2, r2: 1 });
    const br = ruleBreakdown(fleet, config);
    assert.equal(br[0].id, "r2"); // phone costs more score than seatbelt
    assert.ok(br[0].impact > br[1].impact);
    assert.equal(br[1].current, 2);
    assert.equal(br[1].previous, 1);
    assert.equal(br[1].trend, 100);
});

test("group tree rollup and drill", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gA" }, { id: "gB" }] },
        { id: "gA", name: "North", children: [{ id: "gA1" }] },
        { id: "gA1", name: "North-Yard", children: [] },
        { id: "gB", name: "South", children: [] }
    ];
    const devices = [
        { id: "d1", name: "T1", groups: [{ id: "gA1" }] },
        { id: "d2", name: "T2", groups: [{ id: "gB" }] },
        { id: "d4", name: "T4", groups: [{ id: "GroupCompanyId" }] }
    ];
    const tree = buildGroupTree(groups);
    const rows = groupRollup({ nodeId: "GroupCompanyId", tree, devices, byDevice, config, nPeriods: periods.length });
    assert.deepEqual(rows.map(r => r.name), ["North", "South", "Unassigned vehicles"]);
    assert.deepEqual(rows[2].deviceIds, ["d4"]);
    assert.ok(Math.abs(rows[0].current - 86.4) < 1e-9);
    assert.equal(rows[0].vehicles, 1);
    assert.equal(rows[0].hasChildren, true);
    // South: 1 seatbelt in 500 mi = 2/1000 → 92×.4 + 60 = 96.8
    assert.ok(Math.abs(rows[1].current - 96.8) < 1e-9);
    assert.equal(devicesUnder("gA", tree, devices).length, 1);
    assert.deepEqual(breadcrumb("gA1", tree).map(b => b.name), ["Company", "North", "North-Yard"]);
});

test("summarize / ruleBreakdown at an earlier period index", () => {
    const d1 = byDevice.get("d1");
    const s2 = summarize(d1, config, 2);        // period 2: 1 seatbelt in 100 mi → 84
    assert.ok(Math.abs(s2.current - 84) < 1e-9);
    assert.equal(s2.currentEvents, 1);
    const br2 = ruleBreakdown(d1, config, 2);
    assert.equal(br2.find(r => r.id === "r1").current, 1);
    assert.equal(br2.find(r => r.id === "r2").current, 0);
    const br3 = ruleBreakdown(d1, config, 3);
    assert.equal(br3.find(r => r.id === "r2").current, 1);
    assert.equal(br3.find(r => r.id === "r1").previous, 1);
});

test("scorableDevices drops excluded device types and group subtrees", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gA" }, { id: "gBat" }] },
        { id: "gA", name: "North", children: [{ id: "gA1" }] },
        { id: "gA1", name: "North-Yard", children: [] },
        { id: "gBat", name: "Battery Trackers", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const devs = [
        { id: "v1", deviceType: "GO9", groups: [{ id: "gA1" }] },
        { id: "v2", deviceType: "GO9B", groups: [{ id: "gA" }] },
        { id: "t1", deviceType: "GoAnywhere", groups: [{ id: "gBat" }] },
        { id: "u1", deviceType: "None", groups: [{ id: "gA" }] },
        { id: "u2", serialNumber: "", groups: [{ id: "gA" }] },          // missing type, no serial → untracked
        { id: "v3", serialNumber: "G9ABC123", groups: [{ id: "gA" }] }     // missing type, real serial → kept
    ];
    const def = normalizeConfig({ version: 2 });
    assert.deepEqual(scorableDevices(devs, def, tree).map(d => d.id), ["v1", "v2", "v3"]);
    const exclNorthYard = normalizeConfig({ version: 2, excludedDeviceTypes: [], excludedGroups: ["gA1"] });
    assert.deepEqual(scorableDevices(devs, exclNorthYard, tree).map(d => d.id), ["v2", "t1", "u1", "u2", "v3"]);
    const exclNorth = normalizeConfig({ version: 2, excludedGroups: ["gA"] });
    assert.deepEqual(scorableDevices(devs, exclNorth, tree).map(d => d.id), []);
});

test("displayGroupLabel: sub-group of the display parent, else other non-system groups", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gLoc" }, { id: "gOps" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSoCal" }, { id: "gNorCal" }] },
        { id: "gSoCal", name: "Southern California Division", children: [{ id: "gSoCalYard" }] },
        { id: "gSoCalYard", name: "SoCal Yard", children: [] },
        { id: "gNorCal", name: "Northern California division", children: [] },
        { id: "gOps", name: "Operations", children: [] },
        { id: "GroupVehicleId", name: "Vehicle", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const cfg = normalizeConfig({ version: 2, displayGroupId: "gLoc" });
    assert.equal(displayGroupLabel([{ id: "gSoCalYard" }, { id: "GroupVehicleId" }], cfg, tree), "Southern California Division");
    assert.equal(displayGroupLabel([{ id: "gOps" }, { id: "GroupVehicleId" }], cfg, tree), "Operations"); // no location → other groups
    assert.equal(displayGroupLabel([{ id: "GroupVehicleId" }], cfg, tree), "");
    const none = normalizeConfig({ version: 2 });
    assert.equal(displayGroupLabel([{ id: "gSoCalYard" }, { id: "gOps" }], none, tree), "SoCal Yard, Operations");
    assert.ok(isSystemGroupId("GroupVehicleId") && isSystemGroupId("GroupCompanyId") && !isSystemGroupId("b2A3"));
});

test("display group as the home node: children + unassigned vehicles across the whole fleet", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gLoc" }, { id: "gOps" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSoCal" }, { id: "gNorCal" }] },
        { id: "gSoCal", name: "Southern California Division", children: [] },
        { id: "gNorCal", name: "Northern California division", children: [] },
        { id: "gOps", name: "Operations", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const devices = [
        { id: "d1", groups: [{ id: "gSoCal" }, { id: "gOps" }] },
        { id: "d2", groups: [{ id: "gNorCal" }] },
        { id: "d4", groups: [{ id: "gOps" }] } // no location
    ];
    const scope = devicesUnder("gLoc", tree, devices, ["GroupCompanyId", "gLoc"]);
    assert.equal(scope.length, 3); // whole fleet, not just Locations members
    const rows = groupRollup({ nodeId: "gLoc", tree, devices: scope, byDevice, config, nPeriods: periods.length });
    assert.deepEqual(rows.map(r => [r.name, r.vehicles]), [["Southern California Division", 1], ["Northern California division", 1], ["Unassigned vehicles", 1]]);
    assert.deepEqual(rows[2].deviceIds, ["d4"]);
});

test("scopes: a sub-group as the report anchor only contains its own vehicles; combined groups include/exclude", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gLoc" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSoCal" }, { id: "gNorCal" }] },
        { id: "gSoCal", name: "Southern California Division", children: [{ id: "gCivil" }, { id: "gElectric" }, { id: "gFleet" }] },
        { id: "gCivil", name: "Civil Underground", children: [] },
        { id: "gElectric", name: "Electric", children: [] },
        { id: "gFleet", name: "Fleet Crew", children: [] },
        { id: "gNorCal", name: "Northern California division", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const devs = [
        { id: "c1", groups: [{ id: "gCivil" }] },
        { id: "e1", groups: [{ id: "gElectric" }] },
        { id: "f1", groups: [{ id: "gFleet" }] },
        { id: "ce", groups: [{ id: "gCivil" }, { id: "gElectric" }] },   // in both → excluded when Electric is excluded
        { id: "s0", groups: [{ id: "gSoCal" }] },                         // directly in the division
        { id: "n1", groups: [{ id: "gNorCal" }] },
        { id: "x1", groups: [{ id: "GroupCompanyId" }] }
    ];
    const cfg = normalizeConfig({ version: 2, displayGroupId: "gSoCal", customGroups: [
        { id: "a", name: "Civil + Fleet", include: ["gCivil", "gFleet"] },
        { id: "b", name: "SoCal without Electric", include: ["gSoCal"], exclude: ["gElectric"] },
        { id: "bad", name: "", include: ["gCivil"] }, { id: "empty", name: "Nothing", include: [] }
    ] });
    assert.deepEqual(cfg.customGroups.map(g => g.id), ["a", "b"]);

    // the bug: SoCal as the anchor must not pull in NorCal / company vehicles
    const home = resolveScope("gSoCal", tree, cfg, "gSoCal");
    assert.deepEqual(devicesInScope(home, devs).map(d => d.id), ["c1", "e1", "f1", "ce", "s0"]);
    assert.equal(home.wholeFleet, false);
    assert.equal(resolveScope("GroupCompanyId", tree, cfg, "gSoCal").wholeFleet, true);

    const a = resolveScope("custom:a", tree, cfg, "gSoCal");
    assert.deepEqual(devicesInScope(a, devs).map(d => d.id), ["c1", "f1", "ce"]);
    assert.deepEqual(a.childIds, ["gCivil", "gFleet"]);
    assert.deepEqual(a.crumbs.map(c => c.name), ["Company", "Locations", "Southern California Division", "Civil + Fleet"]);

    const b = resolveScope("custom:b", tree, cfg, "gSoCal");
    assert.deepEqual(devicesInScope(b, devs).map(d => d.id), ["c1", "f1", "s0"]);     // e1 and ce dropped
    assert.deepEqual(b.childIds, ["gCivil", "gFleet"]);                                // children of SoCal minus Electric
    assert.equal(inScope([{ id: "gFleet" }], b), true);
    assert.equal(inScope([{ id: "gFleet" }, { id: "gElectric" }], b), false);

    // unknown / deleted combined group falls back to the home scope
    assert.equal(resolveScope("custom:gone", tree, cfg, "gSoCal").id, "gSoCal");

    // outside rule: auto = only when the anchor covers ≥ 75% of the fleet
    assert.equal(shouldIncludeOutside(cfg, 60, 909), true);     // a parent group that covers most of the fleet
    assert.equal(shouldIncludeOutside(cfg, 580, 909), false);   // one division
    assert.equal(shouldIncludeOutside(cfg, 0, 909), false);
    assert.equal(shouldIncludeOutside({ includeOutside: true }, 580, 909), true);
    assert.equal(shouldIncludeOutside({ includeOutside: false }, 60, 909), false);
});

test("date-range periods: selected range plus the equal-length range before it", () => {
    const p = buildRangePeriods(new Date(2026, 9, 1), new Date(2026, 9, 31), true);
    assert.equal(p.length, 2);
    assert.equal(p[1].days, 31);
    assert.equal(new Date(p[1].start).getDate(), 1);
    assert.equal(new Date(p[1].end).getDate(), 31);
    assert.equal(p[0].end, p[1].start - 1);
    assert.equal(new Date(p[0].start).getMonth(), 7);   // Aug 31
    assert.equal(new Date(p[0].start).getDate(), 31);
    assert.ok(p.every(x => x.custom && !x.partial));
    assert.equal(bucketIndex(p, new Date(2026, 9, 15).getTime()), 1);
    assert.equal(bucketIndex(p, new Date(2026, 8, 15).getTime()), 0);
    assert.equal(buildRangePeriods(new Date(2026, 9, 1), new Date(2026, 9, 31), false).length, 1);
    assert.equal(buildRangePeriods(new Date(2026, 9, 5), new Date(2026, 9, 1)).length, 0);
    const cfgW = normalizeConfig({ version: 2 });
    assert.equal(focusLabel(p, 1, cfgW), p[1].label);
    assert.equal(lastBarLabel(p, cfgW), p[1].label);
    const wk = buildPeriods(new Date(2026, 9, 19, 12), "week", 3, 1);
    assert.equal(focusLabel(wk, 2, cfgW), "this week to date");
    assert.match(focusLabel(wk, 1, cfgW), /^week of /);
    assert.equal(lastBarLabel(wk, cfgW), "This week (to date)");
});

test("weight profiles: a division scores with its own weights; mixed totals are distance-weighted", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gLoc" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gNor" }, { id: "gSo" }] },
        { id: "gNor", name: "Northern California division", children: [{ id: "gNorYard" }] },
        { id: "gNorYard", name: "NorCal Yard", children: [] },
        { id: "gSo", name: "Southern California Division", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const base = { version: 2, period: "week", periods: 2, unit: "miles", minDistance: 10, rules: [
        { id: "brake", name: "Harsh Braking", weight: 50, maxRate: 40 },
        { id: "phone", name: "Cell phone use", weight: 50, maxRate: 5 }
    ] };
    // North: harsh braking matters much less (mountain roads) and is more forgiving
    const cfg = normalizeConfig({ ...base, profiles: [
        { id: "north", groupId: "gNor", rules: [{ id: "brake", weight: 10, maxRate: 80 }, { id: "phone", weight: 90 }] },
        { id: "dup", groupId: "gNor", rules: [] },          // duplicate group → dropped
        { id: "bad", rules: [] }                             // no group → dropped
    ] });
    assert.deepEqual(cfg.profiles.map(p => p.id), ["north"]);
    assert.deepEqual(cfg.profiles[0].rules.map(r => [r.id, r.weight, r.maxRate]), [["brake", 10, 80], ["phone", 90, 5]]);   // phone inherits maxRate 5
    // a profile that doesn't total 100 is normalized; a rule missing from it inherits the default
    const fix = normalizeConfig({ ...base, profiles: [{ id: "x", groupId: "gSo", rules: [{ id: "brake", weight: 30 }] }] });
    assert.equal(fix.profiles[0].rules.reduce((a, r) => a + r.weight, 0), 100);

    assert.equal(profileKeyFor([{ id: "gNorYard" }], cfg, tree), "north");     // sub-group of the profile's group
    assert.equal(profileKeyFor([{ id: "gSo" }], cfg, tree), "default");
    assert.equal(configForProfile(cfg, "default"), cfg);
    assert.equal(configForProfile(cfg, "north").rules[0].weight, 10);

    const P = buildPeriods(new Date(2026, 9, 15), "week", 2, 1);
    const at = new Date(P[1].start + 3600000).toISOString();
    const profileOf = new Map([["n1", "north"], ["s1", "default"]]);
    // identical driving: 20 harsh brakes over 1,000 mi (rate 20/1,000)
    const exceptions = [];
    for (const dev of ["n1", "s1"]) for (let k = 0; k < 20; k++) exceptions.push({ activeFrom: at, device: { id: dev }, driver: { id: "u-" + dev }, rule: { id: "brake" } });
    const trips = [
        { start: at, device: { id: "n1" }, driver: { id: "u-n1" }, distance: mi(1000) },
        { start: at, device: { id: "s1" }, driver: { id: "u-s1" }, distance: mi(1000) }
    ];
    const agg = aggregate({ periods: P, config: cfg, exceptions, trips, deviceIds: new Set(["n1", "s1"]), profileOf });
    const north = scoreAt(agg.byDevice.get("n1"), 1, cfg);   // brake sub = 100×(1−20/80)=75 → 75×.10 + 100×.90 = 97.5
    const south = scoreAt(agg.byDevice.get("s1"), 1, cfg);   // brake sub = 100×(1−20/40)=50 → 50×.50 + 100×.50 = 75
    assert.ok(Math.abs(north - 97.5) < 1e-9, "north " + north);
    assert.ok(Math.abs(south - 75) < 1e-9, "south " + south);
    assert.ok(Math.abs(scoreAt(agg.byDriver.get("u-n1"), 1, cfg) - 97.5) < 1e-9);   // drivers follow the truck's profile
    // total of both = distance-weighted average of the parts
    const both = sumSeries([agg.byDevice.get("n1"), agg.byDevice.get("s1")], 2);
    assert.ok(Math.abs(scoreAt(both, 1, cfg) - (97.5 + 75) / 2) < 1e-9);
    assert.deepEqual(profilesAt(both, 1).sort(), ["default", "north"]);
    // impacts still add up to 100 − score, and the mixed weight is the distance-weighted average
    const br = ruleBreakdown(both, cfg, 1);
    assert.ok(Math.abs(br.reduce((a, r) => a + r.impact, 0) - (100 - 86.25)) < 1e-9);
    assert.equal(br.find(r => r.id === "brake").weight, 30);
    assert.equal(br.find(r => r.id === "brake").mixed, true);
    const brN = ruleBreakdown(agg.byDevice.get("n1"), cfg, 1);
    assert.equal(brN.find(r => r.id === "brake").weight, 10);
    assert.equal(brN.find(r => r.id === "brake").maxRate, 80);
    assert.equal(brN.find(r => r.id === "brake").mixed, false);
    // no profiles configured → identical to the plain score
    const plain = normalizeConfig(base);
    const agg2 = aggregate({ periods: P, config: plain, exceptions, trips, deviceIds: new Set(["n1", "s1"]) });
    assert.equal(scoreAt(agg2.byDevice.get("n1"), 1, plain), scoreFor({ brake: 20 }, mi(1000), plain));
});

test("suggested weights: three levels by rule name, GoAnalytics-like proportions, always total 100", () => {
    assert.deepEqual(SEVERITY_FACTORS, { high: 2, medium: 1.5, mild: 1 });
    // A typical camera + telematics rule set, with the levels GoAnalytics shows in its Score Breakdown
    const ruleSet = [
        ["Cell phone use", "high"], ["Distracted Driving 35+", "high"], ["Speeding +15 Over Posted (Egregious)", "high"],
        ["Lens obstruction", "medium"], ["Speeding +10 Over Posted", "medium"],
        ["Driver Seat Belt +25 MPH", "mild"], ["Hard Acceleration - Outside Zones", "mild"],
        ["Harsh Braking - Vehicle Type + 15 MPH", "mild"], ["Harsh Cornering - Vehicle Type + 15 MPH", "mild"]
    ];
    for (const [name, level] of ruleSet) assert.equal(suggestSeverity(name), level, name);
    const rules = suggestWeights(ruleSet.map(([name], i) => ({ id: "r" + i, name, weight: 0, maxRate: 10 + i })));
    assert.deepEqual(rules.map(r => r.weight), [16, 16, 16, 12, 12, 7, 7, 7, 7]);
    assert.deepEqual(rules.map(r => r.maxRate), ruleSet.map((x, i) => 10 + i));          // sensitivity is left alone
    assert.deepEqual(Object.keys(rules[0]), ["id", "name", "weight", "maxRate"]);     // nothing extra is stored
    // rules of one level always match when whole numbers allow it
    const odd = weightsFromSeverity([
        { id: "a", severity: "high" }, { id: "b", severity: "high" },
        { id: "c", severity: "medium" }, { id: "d", severity: "medium" },
        { id: "e", severity: "mild" }, { id: "f", severity: "mild" }, { id: "g", severity: "mild" }
    ]);
    assert.deepEqual(odd.map(r => r.weight), [20, 20, 15, 15, 10, 10, 10]);
    // when they can't be equal (three High sharing 100) the total still wins
    assert.deepEqual(weightsFromSeverity([{ id: "a", severity: "high" }, { id: "b", severity: "high" }, { id: "c", severity: "high" }]).map(r => r.weight), [34, 33, 33]);
    assert.deepEqual(weightsFromSeverity([{ id: "a", severity: "mild" }, { id: "b", severity: "mild" }]).map(r => r.weight), [50, 50]);
    // a config saved by the short-lived severity picker loads cleanly: the extra field is dropped
    const cfg = normalizeConfig({ version: 2, rules: [{ id: "x", name: "X", weight: 60, maxRate: 5, severity: "high" }, { id: "y", name: "Y", weight: 40, maxRate: 5, severity: null }],
        profiles: [{ id: "p1", groupId: "gX", rules: [{ id: "x", weight: 80, severity: "mild" }, { id: "y", weight: 20 }] }] });
    assert.deepEqual(cfg.rules.map(r => [r.weight, "severity" in r]), [[60, false], [40, false]]);
    assert.deepEqual(cfg.profiles[0].rules.map(r => [r.weight, "severity" in r]), [[80, false], [20, false]]);
});

test("weights for a group: the most specific group wins; combined groups can have their own", () => {
    const groups = [
        { id: "GroupCompanyId", name: "Company Group", children: [{ id: "gLoc" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSo" }, { id: "gNor" }] },
        { id: "gSo", name: "Southern California Division", children: [{ id: "gCivil" }, { id: "gElec" }, { id: "gFleet" }] },
        { id: "gNor", name: "Northern California division", children: [] },
        { id: "gCivil", name: "Civil Underground", children: [] },
        { id: "gElec", name: "Electric", children: [] },
        { id: "gFleet", name: "Fleet Shop", children: [] }
    ];
    const tree = buildGroupTree(groups);
    const rules = [{ id: "a", name: "A", weight: 50, maxRate: 10 }, { id: "b", name: "B", weight: 50, maxRate: 10 }];
    const customGroups = [{ id: "cf", name: "Civil + Fleet", include: ["gSo"], exclude: ["gElec"] }];
    // listed division first, sub-group second: the order in the list must not decide
    const cfg = normalizeConfig({ version: 2, rules, customGroups, profiles: [
        { id: "so", groupId: "gSo", rules },
        { id: "elec", groupId: "gElec", rules },
        { id: "cf", groupId: "custom:cf", rules },
        { id: "gone", groupId: "custom:deleted", rules }     // its combined group no longer exists → dropped
    ] });
    assert.deepEqual(cfg.profiles.map(p => p.id), ["so", "elec", "cf"]);
    assert.equal(profileKeyFor([{ id: "gElec" }], cfg, tree), "elec");       // sub-group beats its division; excluded from the combined group
    assert.equal(profileKeyFor([{ id: "gCivil" }], cfg, tree), "cf");        // combined group beats the division it is built from
    assert.equal(profileKeyFor([{ id: "gSo" }], cfg, tree), "cf");           // directly in SoCal, not Electric
    assert.equal(profileKeyFor([{ id: "gNor" }], cfg, tree), "default");
    assert.equal(profileKeyFor([{ id: "gCivil" }, { id: "gElec" }], cfg, tree), "elec");   // in an excluded group → not in the combined group
    // a sub-group with its own weights still beats a combined group one level up
    const cfg2 = normalizeConfig({ version: 2, rules, customGroups, profiles: [{ id: "cf", groupId: "custom:cf", rules }, { id: "civil", groupId: "gCivil", rules }] });
    assert.equal(profileKeyFor([{ id: "gCivil" }], cfg2, tree), "civil");
    assert.equal(profileKeyFor([{ id: "gFleet" }], cfg2, tree), "cf");
    // The list offered in Settings mirrors the dashboard's locations, not the whole tree
    const sampleGroups = [
        { id: "GroupCompanyId", name: "Company Group", children: [{ id: "gAll" }, { id: "GroupVehicleId" }] },
        { id: "GroupVehicleId", name: "Vehicle", children: [] },
        { id: "gAll", name: "ALL ASSETS", children: [{ id: "gLoc" }, { id: "gTypes" }] },
        { id: "gTypes", name: "Vehicle Types", children: [] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSo" }, { id: "gNor" }, { id: "gId" }] },
        { id: "gId", name: "Idaho division", children: [] },
        ...groups.filter(g => !["GroupCompanyId", "gLoc"].includes(g.id))
    ];
    const sampleTree = buildGroupTree(sampleGroups);
    const flat = secs => secs.map(x => `${x.label}: ${x.items.map(i => i.label).join(", ")}`);
    // anchored on Locations: the divisions, then the level above, then combined groups
    assert.deepEqual(flat(profileGroupSections(normalizeConfig({ version: 2, rules, customGroups, displayGroupId: "gLoc" }), sampleTree)), [
        "Locations: Idaho division, Northern California division, Southern California Division",
        "ALL ASSETS: Locations, Vehicle Types",
        "Combined groups: Civil + Fleet"
    ]);
    // anchored on one division: its sub-groups first, the divisions still listed
    assert.deepEqual(flat(profileGroupSections(normalizeConfig({ version: 2, rules, displayGroupId: "gSo" }), sampleTree)), [
        "Southern California Division: Civil Underground, Electric, Fleet Shop",
        "Locations: Idaho division, Northern California division, Southern California Division"
    ]);
    // groups that already have their own weights drop out; no anchor → the top-level groups, no system groups
    assert.deepEqual(flat(profileGroupSections(normalizeConfig({ version: 2, rules, displayGroupId: "gLoc", profiles: [{ id: "n", groupId: "gNor", rules }] }), sampleTree))[0],
        "Locations: Idaho division, Southern California Division");
    assert.deepEqual(flat(profileGroupSections(normalizeConfig({ version: 2, rules }), sampleTree)), ["Groups: ALL ASSETS"]);
    assert.equal(profileGroupName("custom:cf", cfg, tree), "Civil + Fleet");
    assert.equal(profileGroupName("gElec", cfg, tree), "Electric");
});

test("volume-based scoring: one sensitivity, no ceiling per rule, total stops at 0", () => {
    const base = { version: 2, period: "week", periods: 2, unit: "miles", minDistance: 10, rules: [
        { id: "corner", name: "Harsh Cornering", weight: 10, maxRate: 40 },
        { id: "phone", name: "Cell phone use", weight: 90, maxRate: 5 }
    ] };
    const capped = normalizeConfig(base);
    const vol = normalizeConfig({ ...base, scoreMode: "volume", volumeZeroAt: 25 });
    assert.equal(capped.scoreMode, "capped");
    assert.equal(normalizeConfig({ ...base, scoreMode: "nonsense", volumeZeroAt: "x" }).volumeZeroAt, 25);
    assert.equal(zeroAtFor(vol.rules[1], vol), 25);        // the per-rule value is ignored
    assert.equal(zeroAtFor(capped.rules[1], capped), 5);
    // 100 harsh corners in 1,000 mi (rate 100): capped loses the rule's 10 points and no more…
    assert.ok(Math.abs(scoreFor({ corner: 100 }, mi(1000), capped) - 90) < 1e-9);
    // …volume-based loses 10 × 100 ÷ 25 = 40
    assert.ok(Math.abs(scoreFor({ corner: 100 }, mi(1000), vol) - 60) < 1e-9);
    // below the sensitivity both are linear; volume uses the shared 25 instead of the rule's 40
    assert.ok(Math.abs(scoreFor({ corner: 10 }, mi(1000), capped) - 97.5) < 1e-9);
    assert.ok(Math.abs(scoreFor({ corner: 10 }, mi(1000), vol) - 96) < 1e-9);
    // one event of each rule costs in proportion to the weights (90 : 10), whatever the rule
    const lossPhone = 100 - scoreFor({ phone: 1 }, mi(1000), vol), lossCorner = 100 - scoreFor({ corner: 1 }, mi(1000), vol);
    assert.ok(Math.abs(lossPhone / lossCorner - 9) < 1e-9);
    // the total never goes below 0, and no events is still 100
    assert.equal(scoreFor({ corner: 5000 }, mi(1000), vol), 0);
    assert.equal(scoreFor({}, mi(1000), vol), 100);
    // distance still matters: the same events over 10× the miles lose a tenth
    assert.ok(Math.abs((100 - scoreFor({ corner: 100 }, mi(10000), vol)) - 4) < 1e-9);
    // the breakdown shows the real loss (above the rule's weight) and the impacts add up to 100 − score
    const P = buildPeriods(new Date(2026, 9, 15), "week", 2, 1);
    const at = new Date(P[1].start + 3600000).toISOString();
    const exceptions = Array.from({ length: 100 }, () => ({ activeFrom: at, device: { id: "d" }, rule: { id: "corner" } }));
    const agg = aggregate({ periods: P, config: vol, exceptions, trips: [{ start: at, device: { id: "d" }, distance: mi(1000) }], deviceIds: new Set(["d"]) });
    const br = ruleBreakdown(agg.byDevice.get("d"), vol, 1);
    assert.ok(Math.abs(br.find(r => r.id === "corner").impact - 40) < 1e-9);
    assert.ok(Math.abs(br.reduce((a, r) => a + r.impact, 0) - (100 - scoreAt(agg.byDevice.get("d"), 1, vol))) < 1e-9);
    // a group total is the miles-weighted average of its vehicles (before the 0 floor): two trucks, one clean
    const trips2 = [{ start: at, device: { id: "d" }, distance: mi(1000) }, { start: at, device: { id: "e" }, distance: mi(1000) }];
    const agg2 = aggregate({ periods: P, config: vol, exceptions, trips: trips2, deviceIds: new Set(["d", "e"]) });
    const both = sumSeries([agg2.byDevice.get("d"), agg2.byDevice.get("e")], 2);
    assert.ok(Math.abs(scoreAt(both, 1, vol) - 80) < 1e-9);
    // with a group's own weights the parts are averaged before the 0–100 limit
    const volP = normalizeConfig({ ...base, scoreMode: "volume", volumeZeroAt: 25, profiles: [{ id: "n", groupId: "gN", rules: [{ id: "corner", weight: 50 }, { id: "phone", weight: 50 }] }] });
    const agg3 = aggregate({ periods: P, config: volP, exceptions, trips: trips2, deviceIds: new Set(["d", "e"]), profileOf: new Map([["d", "n"], ["e", "default"]]) });
    assert.equal(scoreAt(agg3.byDevice.get("d"), 1, volP), 0);                       // 50 × 100 ÷ 25 = 200 lost → 0
    const both3 = sumSeries([agg3.byDevice.get("d"), agg3.byDevice.get("e")], 2);
    assert.equal(scoreAt(both3, 1, volP), 0);                                        // (−100 + 100) ÷ 2 = 0
});

test("a user limited to some groups: no company group in the list, nothing loops, the report starts from their group", () => {
    // What the server returns to a user whose data access is one division: that group and the
    // groups under it. No company group, no "Locations" above it.
    const groups = [
        { id: "gSo", name: "Southern California Division", children: [{ id: "gCivil" }, { id: "gElec" }] },
        { id: "gCivil", name: "Civil Underground", children: [] },
        { id: "gElec", name: "Electric", children: [] },
        { id: "GroupVehicleId", name: "Vehicle", children: [] }
    ];
    const tree = buildGroupTree(groups);
    assert.equal(tree.restricted, true);
    assert.equal(tree.byId.has("GroupCompanyId"), true);                                  // a stand-in top group
    assert.deepEqual(tree.childrenOf.get("GroupCompanyId"), ["gSo"]);                     // system groups are not hung under it
    assert.equal(tree.parentOf.get("gSo"), "GroupCompanyId");
    const rules = [{ id: "a", name: "A", weight: 100, maxRate: 10 }];
    // the shared settings point at groups this user cannot see
    const cfg = normalizeConfig({ version: 2, rules, displayGroupId: "gLocations", customGroups: [{ id: "x", name: "Two divisions", include: ["gSo", "gNor"] }],
        profiles: [{ id: "p", groupId: "gNor", rules }] });
    assert.equal(homeGroupId(cfg, tree), "gSo");                                          // their one division
    // every way into resolveScope returns — this is the call that never returned and blanked the page
    const home = resolveScope(homeGroupId(cfg, tree), tree, cfg, homeGroupId(cfg, tree));
    assert.equal(home.id, "gSo");
    assert.deepEqual(home.childIds, ["gCivil", "gElec"]);
    assert.deepEqual(home.crumbs.map(c => c.name), ["Southern California Division"]);     // the stand-in group is not shown in the path
    assert.equal(resolveScope("gLocations", tree, cfg, "gLocations").wholeFleet, true);   // unknown id and unknown home → everything they can see
    assert.equal(resolveScope("nope", tree, cfg, "gSo").id, "gSo");
    assert.equal(resolveScope("GroupCompanyId", tree, cfg, "gSo").wholeFleet, true);
    assert.deepEqual(resolveScope("GroupCompanyId", tree, cfg, "gSo").childIds, ["gSo"]);
    // even a tree with no top at all (hand-built, should not happen) cannot loop
    const bare = { byId: new Map(), parentOf: new Map(), childrenOf: new Map(), descendants: id => new Set([id]), roots: [] };
    assert.equal(resolveScope("anything", bare, cfg, "gLocations").wholeFleet, true);
    // scoring helpers keep working with settings that mention unseen groups
    assert.equal(profileKeyFor([{ id: "gCivil" }], cfg, tree), "default");
    assert.deepEqual(scorableDevices([{ id: "d", groups: [{ id: "gCivil" }], deviceType: "GO9" }], cfg, tree).map(d => d.id), ["d"]);
    assert.equal(displayGroupLabel([{ id: "gCivil" }, { id: "GroupVehicleId" }, { id: "gUnseen" }], { ...cfg, displayGroupId: "gSo" }, tree), "Civil Underground");
    assert.equal(profileGroupSections(cfg, tree)[0].label, "Southern California Division");
    // two visible divisions → the report starts above them and compares the two
    const two = buildGroupTree([{ id: "gSo", name: "SoCal", children: [] }, { id: "gOr", name: "Oregon", children: [] }]);
    assert.equal(homeGroupId(cfg, two), "GroupCompanyId");
    assert.deepEqual(resolveScope(homeGroupId(cfg, two), two, cfg, homeGroupId(cfg, two)).childIds, ["gSo", "gOr"]);
    assert.deepEqual(breadcrumb("gSo", two).map(c => c.name), ["SoCal"]);
    // a user who sees the Report-by group uses it; a full-access user is not "restricted"
    const full = buildGroupTree([{ id: "GroupCompanyId", name: "Company", children: [{ id: "gLocations" }] }, { id: "gLocations", name: "Locations", children: [{ id: "gSo" }] }, ...groups.slice(0, 3)]);
    assert.equal(full.restricted, false);
    assert.equal(homeGroupId(cfg, full), "gLocations");
    assert.equal(homeGroupId(normalizeConfig({ version: 2, rules }), full), "GroupCompanyId");
    assert.deepEqual(breadcrumb("gSo", full).map(c => c.name), ["Company", "Locations", "Southern California Division"]);
});

test("coaching: 3 in a week → driver warning, 5 → supervisor included; per rule, per driver, per calendar week", () => {
    const rules = [
        { id: "speed", name: "Speeding +80", weight: 50, maxRate: 10 },
        { id: "belt", name: "Seat belt", weight: 30, maxRate: 25 },
        { id: "lens", name: "Lens obstruction", weight: 20, maxRate: 10 }
    ];
    const base = { version: 2, rules, weekStart: 1 };
    const cfg = normalizeConfig(base);
    assert.deepEqual(cfg.coaching, { enabled: true, warnAt: 3, escalateAt: 5, rules: {}, supervisors: {} });   // defaults
    // settings are cleaned up: whole numbers, supervisor number never below the warning number, unknown rules dropped
    const custom = normalizeConfig({ ...base, coaching: { warnAt: "4", escalateAt: 2, rules: { belt: { warnAt: 10, escalateAt: 20 }, lens: { off: true }, gone: { warnAt: 1 } },
        supervisors: { gSo: "boss@example.com; second@example.com, not-an-email", gNo: "  " } } });
    assert.deepEqual(custom.coaching, { enabled: true, warnAt: 4, escalateAt: 4, rules: { belt: { warnAt: 10, escalateAt: 20 }, lens: { off: true } }, supervisors: { gSo: "boss@example.com, second@example.com" } });
    assert.deepEqual(coachingThresholds(custom, "speed"), { warnAt: 4, escalateAt: 4, off: false });
    assert.deepEqual(coachingThresholds(custom, "belt"), { warnAt: 10, escalateAt: 20, off: false });
    assert.equal(coachingThresholds(custom, "lens").off, true);
    assert.equal(coachingThresholds(normalizeConfig({ ...base, coaching: { enabled: false } }), "speed").off, true);
    assert.deepEqual(parseEmails("a@x.com, b@x.com;c@x.com  nope a@x.com"), ["a@x.com", "b@x.com", "c@x.com"]);
    assert.equal(isNoDriver("UnknownDriverId"), true); assert.equal(isNoDriver("NoDriverId"), true); assert.equal(isNoDriver(undefined), true); assert.equal(isNoDriver("b12"), false);

    // weeks: calendar weeks from Monday, only those fully inside the loaded data, the last one is "so far"
    const now = new Date(2026, 11, 9, 15, 0, 0);            // Wed Dec 9, 2026
    const weeks = coachingWeeks(now, 1, new Date(2026, 10, 25).getTime());   // data loaded from Wed Nov 25
    assert.deepEqual(weeks.map(w => w.key), ["2026-11-30", "2026-12-07"]);  // the week of Nov 23 is only partly loaded → left out
    assert.equal(weeks[1].partial, true);
    const last = weeks[0], cur = weeks[1];
    const at = (d, h) => new Date(2026, 11, d, h).toISOString();
    const ev = (id, driver, rule, d, h, device = "t123") => ({ id, activeFrom: at(d, h), driver: driver ? { id: driver } : undefined, rule: { id: rule }, device: { id: device } });
    const exceptions = [
        // driver A: 3 × speeding in the week of Nov 30, in two trucks → warning
        ev("e1", "A", "speed", 1, 8), ev("e2", "A", "speed", 2, 9, "t456"), ev("e3", "A", "speed", 4, 10),
        // driver B: 5 × speeding → supervisor step; plus 2 seat belt → nothing
        ev("e4", "B", "speed", 1, 8), ev("e5", "B", "speed", 1, 9), ev("e6", "B", "speed", 2, 9), ev("e7", "B", "speed", 3, 9), ev("e8", "B", "speed", 5, 9),
        ev("e9", "B", "belt", 1, 8), ev("e10", "B", "belt", 2, 8),
        // driver C: 2 in one week and 2 in the next → never 3 in a week
        ev("e11", "C", "speed", 5, 8), ev("e12", "C", "speed", 6, 8), ev("e13", "C", "speed", 7, 8), ev("e14", "C", "speed", 8, 8),
        // nobody identified: 3 × on one truck
        ev("e15", null, "speed", 1, 8, "t789"), ev("e16", "UnknownDriverId", "speed", 2, 8, "t789"), ev("e17", "NoDriverId", "speed", 3, 8, "t789"),
        // a rule that is not tracked, and a truck that is not scored
        ev("e18", "A", "other", 1, 8), ev("e19", "D", "speed", 1, 8, "tracker"), ev("e20", "D", "speed", 1, 9, "tracker"), ev("e21", "D", "speed", 1, 10, "tracker")
    ];
    const deviceIds = new Set(["t123", "t456", "t789"]);
    const q = coachingQueue({ exceptions, week: last, config: cfg, deviceIds });
    assert.deepEqual(q.rows.map(r => [r.driverId, r.ruleId, r.count, r.level]), [["B", "speed", 5, 2], ["A", "speed", 3, 1]]);
    assert.equal(q.rows[1].key, "2026-11-30|A|speed");
    assert.deepEqual(q.rows[1].deviceIds, ["t123", "t456"]);
    assert.deepEqual(q.rows[1].events.map(e => e.id), ["e1", "e2", "e3"]);                  // oldest first
    assert.deepEqual(q.noDriver.map(r => [r.deviceId, r.count]), [["t789", 3]]);
    assert.deepEqual(coachingQueue({ exceptions, week: cur, config: cfg, deviceIds }).rows, []);   // C: 2 this week only
    // per-rule numbers: speeding stays 3/5, seat belt needs 2 → B now has a seat belt row too; a rule switched off never appears
    const tuned = normalizeConfig({ ...base, coaching: { rules: { belt: { warnAt: 2, escalateAt: 2 }, speed: { off: true } } } });
    assert.deepEqual(coachingQueue({ exceptions, week: last, config: tuned, deviceIds }).rows.map(r => [r.driverId, r.ruleId, r.count, r.level]), [["B", "belt", 2, 2]]);
    assert.deepEqual(coachingQueue({ exceptions, week: last, config: normalizeConfig({ ...base, coaching: { enabled: false } }), deviceIds }).rows, []);

    // supervisors: the most specific group's list, else the "everyone else" list
    const tree = buildGroupTree([
        { id: "GroupCompanyId", name: "Company", children: [{ id: "gLoc" }] },
        { id: "gLoc", name: "Locations", children: [{ id: "gSo" }, { id: "gNo" }] },
        { id: "gSo", name: "South", children: [{ id: "gSoYard" }] }, { id: "gSoYard", name: "South yard", children: [] }, { id: "gNo", name: "North", children: [] }
    ]);
    const sup = normalizeConfig({ ...base, coaching: { supervisors: { gSo: "south@example.com", gSoYard: "yard@example.com, lead@example.com", "*": "safety@example.com" } } });
    assert.deepEqual(supervisorsFor([{ id: "gSoYard" }], sup, tree), { groupId: "gSoYard", emails: ["yard@example.com", "lead@example.com"] });
    assert.deepEqual(supervisorsFor([{ id: "gSo" }], sup, tree).emails, ["south@example.com"]);
    assert.deepEqual(supervisorsFor([{ id: "gNo" }], sup, tree), { groupId: "*", emails: ["safety@example.com"] });
    assert.deepEqual(supervisorsFor([{ id: "gNo" }], cfg, tree), { groupId: null, emails: [] });

    // the message: driver only at the first step, supervisor copied at the second
    const names = { t123: "Truck 123", t456: "Truck 456" };
    const rowA = q.rows[1], rowB = q.rows[0];
    const m1 = coachingEmail({ row: rowA, week: last, driverName: "Driver One", driverEmail: "driver.one@example.com", supervisorEmails: ["south@example.com"], vehicleNameOf: id => names[id] });
    assert.deepEqual([m1.to, m1.cc], [["driver.one@example.com"], []]);
    assert.match(m1.subject, /Speeding \+80, 3 times this week/);
    assert.match(m1.body, /Hello Driver One,/); assert.match(m1.body, /recorded 3 times/); assert.match(m1.body, /Truck 456/); assert.match(m1.body, /At 5, the driver's supervisor is included/);
    assert.equal(m1.body.split("\n").filter(l => l.startsWith("  - ")).length, 3);
    const m2 = coachingEmail({ row: rowB, week: last, driverName: "Driver Two", driverEmail: "not an email", supervisorEmails: ["south@example.com"], vehicleNameOf: id => names[id] });
    assert.deepEqual([m2.to, m2.cc], [[], ["south@example.com"]]);                       // a user name that is not an address → nobody to write to
    assert.match(m2.body, /who is copied on this message/);
    const many = { ...rowB, count: 40, events: Array.from({ length: 40 }, (x, i) => ({ id: "x" + i, at: last.start + i * 3600000, deviceId: "t123" })) };
    assert.match(coachingEmail({ row: many, week: last, driverName: "D", driverEmail: "d@example.com", vehicleNameOf: id => names[id] }).body, /and 30 more/);

    // the record that is kept, and where a row stands against the log
    const rec1 = coachingRecord({ row: rowB, level: 1, week: last, email: m1, driverName: "Driver Two", vehicleNames: ["Truck 123"], loggedBy: "manager@example.com", now: new Date(2026, 11, 9, 16).getTime() });
    assert.deepEqual([rec1.type, rec1.mode, rec1.key, rec1.level, rec1.weekStart, rec1.weekEnd, rec1.count, rec1.warnAt, rec1.escalateAt, rec1.loggedBy],
        ["coaching", "demo", "2026-11-30|B|speed", 1, "2026-11-30", "2026-12-06", 5, 3, 5, "manager@example.com"]);
    assert.deepEqual(rec1.eventIds, ["e4", "e5", "e6", "e7", "e8"]);
    assert.ok(JSON.stringify(coachingRecord({ row: many, week: last, email: coachingEmail({ row: many, week: last, driverName: "D", driverEmail: "d@example.com" }), driverName: "D" })).length < 9000);   // fits one add-in data record
    assert.equal(coachingStatus(rowB, []).state, "due");
    assert.deepEqual([coachingStatus(rowB, [rec1]).state, coachingStatus(rowB, [rec1]).loggedLevel], ["supervisor-due", 1]);   // warned at 3, later reached 5
    assert.equal(coachingStatus(rowB, [rec1, { ...rec1, level: 2 }]).state, "logged");
    assert.equal(coachingStatus(rowA, [{ ...rec1, key: rowA.key }]).state, "logged");
    assert.equal(dayKey(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("who drove a vehicle: identified drivers by distance, otherwise Unknown", () => {
    const t = (d, h) => new Date(2026, 11, d, h).toISOString();
    const start = new Date(2026, 11, 7).getTime(), end = new Date(2026, 11, 13, 23, 59, 59).getTime();
    const trips = [
        { start: t(8, 8), device: { id: "v1" }, driver: { id: "A" }, distance: 10 },
        { start: t(9, 8), device: { id: "v1" }, driver: { id: "B" }, distance: 40 },
        { start: t(9, 9), device: { id: "v1" }, driver: { id: "A" }, distance: 5 },
        { start: t(10, 8), device: { id: "v2" }, distance: 30 },                               // nobody identified
        { start: t(10, 9), device: { id: "v2" }, driver: { id: "UnknownDriverId" }, distance: 30 },
        { start: t(2, 8), device: { id: "v3" }, driver: { id: "C" }, distance: 99 }               // the week before
    ];
    const exceptions = [{ activeFrom: t(11, 8), device: { id: "v4" }, driver: { id: "D" }, rule: { id: "r" } }];   // identified on an event only
    const m = driversByVehicle({ trips, exceptions, start, end });
    assert.deepEqual(m.get("v1"), ["B", "A"]);            // furthest first
    assert.equal(m.has("v2"), false);
    assert.equal(m.has("v3"), false);
    assert.deepEqual(m.get("v4"), ["D"]);
    const nameOf = id => ({ A: "Driver One", B: "Driver Two", D: "Driver Four", E: "Driver Five" }[id]);
    assert.equal(driverNamesText(m.get("v1"), nameOf), "Driver Two, Driver One");
    assert.equal(driverNamesText(m.get("v2"), nameOf), "Unknown");
    assert.equal(driverNamesText(["A", "B", "D", "E"], nameOf), "Driver One, Driver Two +2 more");
    assert.equal(driverNamesText(["zz"], nameOf), "Unknown");                                   // a driver this user cannot see
});

test("administrators: an empty list means anyone who sees the whole company; otherwise only the people listed", () => {
    const rules = [{ id: "a", name: "A", weight: 100, maxRate: 10 }];
    const open = normalizeConfig({ version: 2, rules });
    assert.deepEqual(open.admins, []);
    assert.equal(canConfigure(open, "anyone@example.com", false), true);
    assert.equal(canConfigure(open, "division.user@example.com", true), false);               // limited to a division → view-only, as before
    const listed = normalizeConfig({ version: 2, rules, admins: [" Manager.One@Example.com ", "manager.two@example.com", "manager.one@example.com", "", null] });
    assert.deepEqual(listed.admins, ["manager.one@example.com", "manager.two@example.com"]);  // trimmed, lower case, no repeats
    assert.equal(canConfigure(listed, "MANAGER.ONE@example.com", false), true);
    assert.equal(canConfigure(listed, "manager.two@example.com", true), true);                // listed, even if limited to a division
    assert.equal(canConfigure(listed, "full.access@example.com", false), false);              // full access but not listed
    assert.equal(canConfigure(listed, "", false), false);
    assert.equal(canConfigure(null, "x@example.com", false), true);
});

console.log(`\n${passed} tests passed`);
