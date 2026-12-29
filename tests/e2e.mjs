/**
 * Headless end-to-end run against tests/harness.html (mocked MyGeotab API).
 * Run: node tests/e2e.mjs   (needs playwright + chromium; screenshots land in tests/shots/)
 */
import { createRequire } from "module";
import { mkdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import http from "http";
import { readFile } from "fs/promises";

const req = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = req("playwright")); }
catch { ({ chromium } = createRequire(process.env.PW_ROOT || "/opt/npm-tools/node_modules/")("playwright")); }

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
mkdirSync(join(here, "shots"), { recursive: true });

const server = http.createServer(async (rq, res) => {
    try {
        const p = join(root, decodeURIComponent(rq.url.split("?")[0]));
        const body = await readFile(p);
        res.setHeader("content-type", p.endsWith(".js") ? "text/javascript" : "text/html");
        res.end(body);
    } catch (e) { res.statusCode = 404; res.end("nope"); }
});
await new Promise(r => server.listen(0, r));
const port = server.address().port;
const log = (...a) => console.log("•", ...a);
const browser = await chromium.launch();
const errors = [];

async function newPage(query = "", seed = null, expectErrors = false) {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
    if (!expectErrors) {
        page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
        page.on("pageerror", e => errors.push(String(e)));
    }
    if (seed) await page.addInitScript(s => { window.__seedAddInData = s; }, seed);
    await page.goto(`http://127.0.0.1:${port}/tests/harness.html${query}`);
    await page.waitForFunction(() => window.__initialized);
    return page;
}

/* ===================== run 1: full flow, server supports dismiss ===================== */
const ExcelJS = (await import("exceljs")).default;
/** Export the Groups tab to Excel and read the workbook back: sheet names + the one vehicle list. */
async function groupExport(pg, tag) {
    await pg.click("text=Export ▾");
    const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("text=Excel scorecard")]);
    const path = join(here, "shots", `groups-${tag}-${dl.suggestedFilename()}`);
    await dl.saveAs(path);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const sheets = wb.worksheets.map(w => w.name);
    const ws = wb.getWorksheet("Vehicles");
    if (!ws) throw new Error("the group export should have one Vehicles sheet, got " + sheets.join(", "));
    let headerRow = 0, header = [];
    const rows = [];
    ws.eachRow((row, n) => {
        const first = String(row.getCell(1).value == null ? "" : row.getCell(1).value);
        if (first === "Vehicle") {
            if (headerRow) throw new Error("more than one table on the Vehicles sheet");
            headerRow = n;
            for (let i = 1; i <= row.cellCount; i++) header.push(String(row.getCell(i).value || ""));
        } else if (headerRow && first && first !== "No rows.") {
            const cell = name => { const i = header.indexOf(name); return i < 0 ? null : String(row.getCell(i + 1).value == null ? "" : row.getCell(i + 1).value); };
            rows.push({ vehicle: first, driver: cell("Driver"), group: cell("Group"), sub: cell("Sub-group") });
        }
    });
    if (!headerRow) throw new Error("no vehicle table on the Vehicles sheet");
    const dup = rows.map(r => r.vehicle).filter((v, i, a) => a.indexOf(v) !== i);
    if (dup.length) throw new Error("a vehicle is listed more than once: " + [...new Set(dup)].join(", "));
    return { sheets, header: header.slice(0, header.indexOf("Score")), rows };
}

let page = await newPage();

// 1) First run: no config -> Settings view opens; suggestions must total 100%.
await page.waitForSelector(".fi-settings", { timeout: 15000 });
log("settings opened on first run");
await page.click("button:has-text(\"Suggest safety rules\")");
const tracked = await page.$$eval(".fi-settings tbody tr", r => r.length);
const totalText = await page.$eval(".fi-total", e => e.textContent);
log("suggested rules:", tracked, "| weights:", totalText);
if (tracked < 6) throw new Error("expected suggestions to pick the safety rules");
if (!/^100% of 100%/.test(totalText)) throw new Error("weights should total 100 after suggest");
// break the total, make sure save refuses, then rebalance
await page.fill(".fi-settings tbody tr >> nth=0 >> input[type=number]", "50");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector("text=Weights must total 100%");
log("save refused when weights ≠ 100");
await page.click("button:has-text(\"Rebalance to 100%\")");
await page.click("button:has-text(\"Show sensitivity\")");
await page.screenshot({ path: join(here, "shots/01-settings.png"), fullPage: true });
await page.click("button:has-text(\"Save settings\")");

// 2) Dashboard renders with 0–100 scores.
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.waitForSelector(".fi-bar--current", { timeout: 60000 });
const kpis = await page.$$eval(".fi-kpi-value", els => els.map(e => e.textContent.trim()));
log("kpis:", kpis.join(" | "));
const fleetScore = parseInt(kpis[0], 10);
if (!(fleetScore >= 0 && fleetScore <= 100)) throw new Error("fleet score not on 0–100 scale");
await page.screenshot({ path: join(here, "shots/02-dashboard.png"), fullPage: true });

// "Report by" lives on the dashboard: the suggestion button picks Locations and saves it.
await page.waitForSelector(".fi-reportby");
const hint = await page.$eval(".fi-reportby", e => e.textContent);
log("report-by:", hint.trim().slice(0, 60));
await page.click(".fi-linkbtn--blue");
await page.waitForSelector(".fi-crumb--current:has-text('Locations')");
await page.waitForSelector(".fi-toast:has-text('Reporting by Locations')");
const homeRows = await page.$$eval(".fi-perf tbody tr td:first-child", tds => tds.map(t => t.textContent));
log("home rows:", homeRows.join(" | "));
if (!homeRows.some(r => /Southern California Division/.test(r)) || !homeRows.some(r => /^Unassigned vehicles/.test(r))) throw new Error("home node should list Locations divisions + Unassigned vehicles");
const crumb = await page.$eval(".fi-crumbs", e => e.textContent);
if (!/Locations/.test(crumb)) throw new Error("breadcrumb should end at Locations");
await page.click(".fi-perf tbody tr:has-text('Unassigned vehicles')");
await page.waitForSelector(".fi-chip--filter");
const unassignedCount = await page.$$eval(".fi-perf tbody tr", r => r.length);
log("unassigned vehicles listed:", unassignedCount);
if (unassignedCount !== 15) throw new Error("expected 15 unassigned vehicles (a quarter of 60)");
await page.click(".fi-chip--filter .fi-linkbtn");
// Clicking a division (leaf group) jumps straight to its vehicles; the row's "drivers" link goes to drivers.
await page.click(".fi-tab:has-text('Groups')");
await page.click(".fi-perf tbody tr:has-text('Oregon division')");
await page.waitForSelector(".fi-crumb--current:has-text('Oregon')");
const landedTab = await page.$eval(".fi-dash .fi-tab--on", e => e.textContent);
log("after clicking Oregon division:", landedTab);
if (!/Vehicles \(15\)/.test(landedTab)) throw new Error("leaf group click should land on its 15 vehicles");
await page.selectOption(".fi-locpick", "__all");
await page.click(".fi-tab:has-text('Groups')");
await page.click(".fi-perf tbody tr:has-text('Oregon division') .fi-minibtn:has-text('Drivers')");
await page.waitForSelector(".fi-crumb--current:has-text('Oregon')");
const landedTab2 = await page.$eval(".fi-dash .fi-tab--on", e => e.textContent);
log("after 'drivers' link:", landedTab2);
if (!/Drivers/.test(landedTab2)) throw new Error("drivers link should land on the Drivers tab");
await page.selectOption(".fi-locpick", "__all");
await page.click(".fi-tab:has-text('Groups')");

// Location picker: choose Southern California → scope follows, drivers are the division's members (+ unaffiliated drivers of its trucks)
await page.selectOption(".fi-locpick", "gLocSoCal");
await page.waitForSelector(".fi-crumb--current:has-text('Southern California')");
await page.click(".fi-tab:has-text('Drivers')");
const socalDrivers = await page.$$eval(".fi-perf tbody tr", r => r.map(x => x.children[1].textContent));
log("SoCal drivers:", socalDrivers.length, "| groups:", [...new Set(socalDrivers)].join(" / "));
if (socalDrivers.length === 0 || socalDrivers.length >= 25) throw new Error("location picker should narrow the driver list");
if (socalDrivers.some(g => /Northern California|Oregon/.test(g))) throw new Error("drivers who belong to another location must not appear under SoCal");
await page.selectOption(".fi-locpick", "__all");
await page.waitForSelector(".fi-crumb--current:has-text('Locations')");
await page.click(".fi-tab:has-text('Groups')");

// Excluded device types: 60 GO9 trucks only — no battery trackers / untracked assets, no "Battery Trackers" group.
const vehTab = await page.$eval(".fi-tab:has-text('Vehicles')", e => e.textContent);
log("vehicles tab:", vehTab);
if (!/\(60\)/.test(vehTab)) throw new Error("battery trackers / untracked assets should be excluded from scoring");
const groupNames = await page.$$eval(".fi-perf tbody tr td:first-child", tds => tds.map(t => t.textContent));
if (groupNames.some(g => /Battery/.test(g))) throw new Error("Battery Trackers group should not appear");

// Calendar-aligned periods: the current bar is labelled "to date" and there is no date selector.
const curLabel = await page.$eval(".fi-dash .fi-axis--strong", e => e.textContent);
log("current bar label:", curLabel);
if (!/This week \(to date\)/.test(curLabel)) throw new Error("current period should be labelled 'This week (to date)'");
if (await page.$(".fi-periodbar")) throw new Error("date selector should be gone");

// Focus the last full week (Monday-morning "to date" data is thin). Go up to Company → worst group first → Private Assets.
await page.click("button:has-text('Show last full week')");
await page.waitForSelector(".fi-h3sub:has-text('week of')");
log("focused:", await page.$eval(".fi-h3sub", e => e.textContent));
await page.click(".fi-crumbs button:has-text('Company')");
await page.waitForSelector(".fi-perf tbody tr:has-text('Private Assets')");
const firstGroup = await page.$eval(".fi-perf tbody tr td", td => td.textContent);
log("worst group:", firstGroup);
if (!/Private Assets/.test(firstGroup)) throw new Error("expected Private Assets to rank worst");

// 3) Drill into North Division.
await page.click(".fi-perf tbody tr:has-text('North Division')");
await page.waitForSelector(".fi-crumb--current:has-text('North Division')");
const kids = await page.$$eval(".fi-perf tbody tr", r => r.map(x => x.querySelector("td").textContent));
log("north children:", kids.join(" ; "));
if (!kids.some(k => /Yard/.test(k)) || !kids.some(k => /Crews/.test(k))) throw new Error("drill-down children missing");

// 4) Vehicles tab: Group column shows the Locations sub-group (or other groups as fallback) → open worst vehicle → dismiss.
await page.click(".fi-tab:has-text('Vehicles')");
const groupCells = await page.$$eval(".fi-perf tbody tr td:nth-child(2)", tds => tds.map(t => t.textContent));
log("vehicle group labels:", [...new Set(groupCells)].join(" | "));
if (!groupCells.some(g => /division/i.test(g))) throw new Error("Group column should show Locations sub-groups");
if (groupCells.some(g => /division/i.test(g) && /,/.test(g))) throw new Error("a vehicle with a location should show only its division");
if (!groupCells.some(g => /North - (Yard|Crews)$/.test(g))) throw new Error("vehicles without a location should fall back to their other groups");
if (groupCells.some(g => /Vehicle$/.test(g) && !/division/i.test(g))) throw new Error("system group 'Vehicle' should never be shown");
await page.click(".fi-perf tbody tr >> nth=0");
await page.waitForSelector(".fi-drawer");
const before = await page.$$eval(".fi-drawer .fi-table-wrap--scroll tbody tr", r => r.length);
const scoreBefore = await page.$eval(".fi-drawer .fi-kpi-value", e => parseInt(e.textContent, 10));
log("drawer events before:", before, "score:", scoreBefore);
if (before < 1) throw new Error("expected at least one event to dismiss");
await page.click(".fi-drawer .fi-dismiss >> nth=0");
await page.click(".fi-drawer .fi-confirm--yes");
await page.waitForSelector(".fi-toast:has-text('dismissed in MyGeotab')");
await page.waitForFunction(n => document.querySelectorAll(".fi-drawer .fi-table-wrap--scroll tbody tr").length < n || document.querySelector(".fi-drawer .fi-empty"), before);
const after = await page.$$eval(".fi-drawer .fi-table-wrap--scroll tbody tr:not(:has(.fi-empty))", r => r.length);
const scoreAfter = await page.$eval(".fi-drawer .fi-kpi-value", e => parseInt(e.textContent, 10));
const sets = await page.evaluate(() => window.__mock.sets.map(s => ({ type: s.typeName, state: s.entity.state && s.entity.state.id })));
log("drawer events after:", after, "score:", scoreAfter, "| Set calls:", JSON.stringify(sets));
if (!sets.length || sets[0].state !== "ExceptionEventStateDismissedId") throw new Error("dismiss did not call Set ExceptionEvent with the Dismissed state");
if (!(after < before)) throw new Error("dismissed event still listed");
if (scoreAfter < scoreBefore) throw new Error("score should not drop after dismissing an event");
await page.screenshot({ path: join(here, "shots/03-vehicle-drawer.png"), fullPage: true });
const ruleMixBefore = await page.$eval(".fi-drawer .fi-card--flat:nth-of-type(3) tbody", e => e.textContent);
await page.click(".fi-drawer .fi-bar-group >> nth=0");
await page.waitForSelector(".fi-drawer h4:has-text('period starting')");
const kpiTitle = await page.$eval(".fi-drawer .fi-kpi-title", e => e.textContent);
const ruleMixAfter = await page.$eval(".fi-drawer .fi-card--flat:nth-of-type(3) tbody", e => e.textContent);
log("drawer period switch → kpi:", kpiTitle, "| rule mix changed:", ruleMixBefore !== ruleMixAfter);
if (!/period starting/.test(kpiTitle) || ruleMixBefore === ruleMixAfter) throw new Error("drawer KPIs / rule mix did not follow the selected period");
await page.click("button:has-text('Back to current')");
await page.waitForSelector(".fi-drawer .fi-kpi-title:has-text('to date')");
await page.keyboard.press("Escape");
await page.waitForSelector(".fi-drawer", { state: "detached" });

// 5) Drivers tab (root scope) + exports: Excel download, PDF popup, CSV download.
await page.click(".fi-crumb--reset");
await page.waitForSelector(".fi-crumb--current:has-text('Locations')");
// Group export: Summary + ONE sheet with every location's vehicles (one row each, with driver) + Scoring model
await page.click(".fi-tab:has-text('Groups')");
{
    const gx = await groupExport(page, "top");
    log("group excel sheets:", gx.sheets.join(", "), "| columns:", gx.header.join(" | "), "| vehicles:", gx.rows.length);
    if (gx.sheets.join("|") !== "Summary|Vehicles|Scoring model") throw new Error("expected Summary, Vehicles, Scoring model: " + gx.sheets.join(", "));
    // at the top level the Group column already is the exact group, so it is not repeated
    if (gx.header.join("|") !== "Vehicle|Driver|Group") throw new Error("unexpected columns: " + gx.header.join(" | "));
    if (gx.rows.length !== 60) throw new Error("every vehicle of every location should be on the one sheet: " + gx.rows.length);
    const groupsSeen = [...new Set(gx.rows.map(r => r.group))];
    if (groupsSeen.length < 3) throw new Error("the Group column should tell the locations apart: " + groupsSeen.join(", "));
    const t60 = gx.rows.find(r => r.vehicle === "Truck 060");
    if (!t60 || t60.driver !== "Unknown") throw new Error("Truck 060 never has an identified driver, so it should read Unknown: " + JSON.stringify(t60));
    if (gx.rows.some(r => !r.driver)) throw new Error("no Driver cell may be empty");
    if (gx.rows.filter(r => r.driver !== "Unknown").length < 30) throw new Error("most vehicles should name their driver");
}
// the PDF version: the summary, then one page section with the one list
await page.click("text=Export ▾");
const [gpop] = await Promise.all([page.waitForEvent("popup"), page.click("text=PDF scorecard")]);
await gpop.waitForLoadState("domcontentloaded");
const gsec = await gpop.$$eval(".section", s => s.map(x => ({ tables: x.querySelectorAll("table").length, head: [...x.querySelectorAll("thead th")].slice(0, 3).map(t => t.textContent), cells: [...x.querySelectorAll("tbody tr")].map(r => [...r.querySelectorAll("td")].slice(0, 2).map(t => t.textContent)) })));
if (gsec.length !== 1 || gsec[0].tables !== 1 || gsec[0].head.join("|") !== "Vehicle|Driver|Group") throw new Error("the PDF should hold one Vehicle | Driver | Group list: " + JSON.stringify(gsec.map(s => [s.tables, s.head])));
if (gsec[0].cells.length !== 60 || !gsec[0].cells.some(c => c[0] === "Truck 060" && c[1] === "Unknown")) throw new Error("the PDF list should hold all 60 vehicles, Truck 060 as Unknown");
log("group pdf: one list,", gsec[0].cells.length, "vehicles");
await gpop.close();
await page.click(".fi-tab:has-text('Drivers')");
const drvRows = await page.$$eval(".fi-perf tbody tr", r => r.length);
log("driver rows:", drvRows);
if (drvRows < 20) throw new Error("expected ~25 drivers");
const drvSecond = await page.$eval(".fi-perf tbody tr td", td => td.textContent);
if (!/Truck/.test(drvSecond)) throw new Error("driver row should show current vehicle");
await page.click("text=Export ▾");
const [xlsx] = await Promise.all([page.waitForEvent("download"), page.click("text=Excel scorecard")]);
log("excel download:", xlsx.suggestedFilename());
const xlsxPath = join(here, "shots", xlsx.suggestedFilename());
await xlsx.saveAs(xlsxPath);
await page.click("text=Export ▾");
const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("text=PDF scorecard")]);
await popup.waitForLoadState("domcontentloaded");
const pdfTitle = await popup.title();
const pdfRows = await popup.$$eval("tbody tr", r => r.length);
const pdfHeader = await popup.$$eval("thead th", th => th.map(t => t.textContent));
const pdfColor = await popup.evaluate(() => getComputedStyle(document.querySelector("tr.High td, tr.Medium td") || document.body).printColorAdjust || getComputedStyle(document.body).webkitPrintColorAdjust);
log("pdf header:", pdfHeader.slice(0, 4).join(" | "), "| print-color-adjust:", pdfColor);
if (pdfHeader[1] !== "Group" || pdfHeader[2] !== "Current Vehicle") throw new Error("PDF should carry Group and Current Vehicle columns for drivers");
if (pdfColor !== "exact") throw new Error("print view must force background colours");
log("pdf print view:", pdfTitle, "| rows:", pdfRows);
if (!/Scorecard/.test(pdfTitle) || pdfRows < 20) throw new Error("print view missing rows");
await popup.emulateMedia({ media: "print" });
await popup.pdf({ path: join(here, "shots/04-scorecard-print.pdf"), landscape: true, printBackground: true });
await popup.close();
await page.click("text=Export ▾");
const [csv] = await Promise.all([page.waitForEvent("download"), page.click("text=CSV (this table)")]);
log("csv download:", csv.suggestedFilename());

// 6) Settings persisted & reloaded; v2 config survives.
await page.reload();
await page.waitForFunction(() => window.__initialized);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
log("config reloaded from database on refresh");

/* ---- 7) Scope: a sub-group as the Report-by anchor only reports its own vehicles ---- */
const reportBy = ".fi-reportby select";
await page.selectOption(reportBy, "gNorth");
await page.waitForSelector(".fi-crumb--current:has-text('North Division')");
const northVeh = await page.$eval(".fi-tab:has-text('Vehicles')", e => e.textContent);
const outsideNote = await page.$eval(".fi-outside", e => e.textContent);
log("report by North Division:", northVeh, "|", outsideNote.slice(0, 70));
if (!/Vehicles \(24\)/.test(northVeh)) throw new Error("North Division as the anchor must only contain its 24 vehicles");
if (!/36 vehicles outside North Division are not included/.test(outsideNote)) throw new Error("outside note missing");
await page.click(".fi-tab:has-text('Drivers')");
const northDriverVehicles = await page.$$eval(".fi-perf tbody tr td:first-child", tds => tds.map(t => t.textContent));
if (northDriverVehicles.length === 0 || northDriverVehicles.length >= 25) throw new Error("drivers should be limited to those who drove North Division vehicles");
await page.click(".fi-tab:has-text('Groups')");
await page.click(".fi-outside button");                               // include them as Unassigned
await page.waitForSelector(".fi-perf tbody tr:has-text('Unassigned vehicles')");
if (!/Vehicles \(60\)/.test(await page.$eval(".fi-tab:has-text('Vehicles')", e => e.textContent))) throw new Error("include-outside should bring the fleet back");
await page.click(".fi-outside button");                               // leave them out again
await page.waitForFunction(() => /Vehicles \(24\)/.test(document.querySelector(".fi-dash .fi-tabs").textContent));
{
    // exported from here, the one sheet holds only North Division's vehicles
    const gx = await groupExport(page, "north");
    log("group excel (North Division):", gx.header.join(" | "), "| vehicles:", gx.rows.length, "| groups:", [...new Set(gx.rows.map(r => r.sub || r.group))].join(", "));
    if (gx.rows.length !== 24) throw new Error("the North Division export should list its 24 vehicles: " + gx.rows.length);
}
await page.selectOption(reportBy, "gLoc");
await page.waitForSelector(".fi-crumb--current:has-text('Locations')");
if (!/Vehicles \(60\)/.test(await page.$eval(".fi-tab:has-text('Vehicles')", e => e.textContent))) throw new Error("Locations covers 75% of the fleet → the rest stay as Unassigned");

/* ---- 8) Combined groups: create from the picker, see it as a row, open it ---- */
await page.selectOption(".fi-locpick", "__new");
await page.waitForSelector(".fi-cg-editor");
await page.fill(".fi-cg-name", "SoCal + Oregon");
await page.check("input[aria-label='Include Locations / Southern California Division']");
await page.check("input[aria-label='Include Locations / Oregon division']");
const cgLive = await page.$eval(".fi-cg-head .fi-small", e => e.textContent);
if (!/^30 vehicles/.test(cgLive)) throw new Error("live vehicle count for the combined group should be 30, got " + cgLive);
await page.click("button:has-text('Add combined group')");
// second one: a parent minus one of its children; left un-added on purpose → Save settings must still keep it
await page.fill(".fi-cg-name", "Locations w/o NorCal");
await page.check("input[aria-label='Include Locations']");
await page.check("input[aria-label='Exclude Locations / Northern California division']");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.waitForSelector(".fi-perf tbody tr:has-text('SoCal + Oregon')");
const cgRowsText = await page.$$eval(".fi-perf tbody tr:has(.fi-tag)", r => r.map(x => x.querySelector("td").textContent));
log("combined rows:", cgRowsText.join(" | "));
if (cgRowsText.length !== 2 || !cgRowsText.every(t => /30 veh/.test(t))) throw new Error("expected two combined groups with 30 vehicles each");
{
    // combined groups repeat vehicles of the real groups — the one sheet still lists each vehicle once
    const gx = await groupExport(page, "combined");
    if (gx.rows.length !== 60) throw new Error("with combined groups on the page the export should still hold 60 vehicles once each: " + gx.rows.length);
    if (gx.rows.some(r => /SoCal \+ Oregon|w\/o NorCal/.test((r.sub || "") + (r.group || "")))) throw new Error("a combined group should not replace a vehicle's real group");
    log("group excel with combined groups on the page: 60 vehicles, once each");
}
const cgValue = await page.$$eval(".fi-locpick optgroup option", o => o.map(x => [x.value, x.textContent]));
const socalOregon = cgValue.find(([, t]) => t === "SoCal + Oregon")[0];
await page.selectOption(".fi-locpick", socalOregon);
await page.waitForSelector(".fi-crumb--current:has-text('SoCal + Oregon')");
const cgChildren = await page.$$eval(".fi-perf tbody tr td:first-child", tds => tds.map(t => t.textContent));
log("inside combined group:", cgChildren.join(" | "));
if (cgChildren.length !== 2 || !cgChildren.some(t => /Oregon/.test(t)) || !cgChildren.some(t => /Southern California/.test(t))) throw new Error("combined group should compare its two members");
await page.click(".fi-tab:has-text('Vehicles')");
const cgVeh = await page.$$eval(".fi-perf tbody tr td:nth-child(2)", tds => [...new Set(tds.map(t => t.textContent))]);
if (cgVeh.some(g => /Northern California/.test(g))) throw new Error("NorCal vehicles must not appear in SoCal + Oregon");
if (!/Vehicles \(30\)/.test(await page.$eval(".fi-dash .fi-tab--on", e => e.textContent))) throw new Error("combined group should hold 30 vehicles");

/* ---- 9) Date range: applied on demand, keeps the tab, compares with the range before, and going back is instant ---- */
const d = k => { const x = new Date(); x.setDate(x.getDate() + k); const p = v => String(v).padStart(2, "0"); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; };
const tripCalls = () => page.evaluate(() => window.__mock.calls.filter(c => c.typeName === "Trip").length);
const before9 = await tripCalls();
await page.fill(".fi-range input[aria-label='From date']", d(-14));
await page.fill(".fi-range input[aria-label='To date']", d(-1));
if (await tripCalls() !== before9) throw new Error("typing dates must not fetch anything");
await page.click(".fi-range button:has-text('Apply')");
await page.waitForFunction(() => document.querySelectorAll(".fi-dash .fi-bar-group").length === 2, null, { timeout: 60000 });
const sub9 = await page.$eval(".fi-sub", e => e.textContent);
const kpi9 = await page.$eval(".fi-kpi-title", e => e.textContent);
const tab9 = await page.$eval(".fi-dash .fi-tab--on", e => e.textContent);
log("date range:", sub9.split("·").slice(0, 2).join("·").trim(), "| kpi:", kpi9, "| tab:", tab9);
if (!/Custom date range/.test(sub9)) throw new Error("header should say custom date range");
if (!/SoCal \+ Oregon score — /.test(kpi9) || /week/.test(kpi9)) throw new Error("KPI should be titled with the date range");
if (!/Vehicles \(30\)/.test(tab9)) throw new Error("tab and scope should survive applying a date range");
const fetched9 = await tripCalls();
if (!(fetched9 > before9)) throw new Error("applying a range should fetch that window");
// drawer labels use the dates, not "this week"
await page.click(".fi-perf tbody tr >> nth=0");
await page.waitForSelector(".fi-drawer");
const drawerTitle = await page.$eval(".fi-drawer .fi-kpi-title", e => e.textContent);
if (/week|period starting/.test(drawerTitle)) throw new Error("drawer should label the custom range by its dates: " + drawerTitle);
await page.keyboard.press("Escape");
await page.waitForSelector(".fi-drawer", { state: "detached" });
// range export carries the dates
await page.click("text=Export ▾");
const [popup9] = await Promise.all([page.waitForEvent("popup"), page.click("text=PDF scorecard")]);
await popup9.waitForLoadState("domcontentloaded");
const sub9pdf = await popup9.$eval(".sub", e => e.textContent);
await popup9.close();
if (!/SoCal \+ Oregon/.test(sub9pdf) || /to date/.test(sub9pdf)) throw new Error("PDF subtitle should carry the group and the plain date range: " + sub9pdf);
// too-long range is refused without fetching
await page.fill(".fi-range input[aria-label='From date']", d(-200));
await page.click(".fi-range button:has-text('Apply')");
await page.waitForSelector(".fi-toast--warn:has-text('limited to 92 days')");
// back to the weekly trend: served from cache, no new calls
await page.click("button:has-text('Back to weekly trend')");
await page.waitForFunction(() => document.querySelectorAll(".fi-dash .fi-bar-group").length === 8, null, { timeout: 60000 });
if (await tripCalls() !== fetched9) throw new Error("returning to the weekly trend should come from cache");
log("back to weekly trend from cache; trip calls unchanged at", fetched9);
// quick pick applies immediately
await page.selectOption(".fi-range select", "7");
await page.waitForFunction(() => document.querySelectorAll(".fi-dash .fi-bar-group").length === 2, null, { timeout: 60000 });
await page.screenshot({ path: join(here, "shots/06-date-range.png"), fullPage: false });
await page.click("button:has-text('Back to weekly trend')");
await page.waitForFunction(() => document.querySelectorAll(".fi-dash .fi-bar-group").length === 8, null, { timeout: 60000 });
await page.selectOption(".fi-locpick", "__all");
await page.click(".fi-tab:has-text('Groups')");

/* ---- 10) Division weights: NorCal gets its own weights; only NorCal's score moves ---- */
await page.click("button:has-text('Show last full week')");
await page.waitForSelector(".fi-h3sub:has-text('week of')");
const rowScore = async name => parseInt(await page.$eval(`.fi-perf tbody tr:has-text('${name}') .fi-hbar-label`, e => e.textContent), 10);
const norBefore = await rowScore("Northern California division"), soBefore = await rowScore("Southern California Division");
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-profilebar");
const candidates = await page.$$eval(".fi-profilebar select[aria-label='Add weights for a group'] option", o => o.map(x => x.textContent));
if (!/Northern California|Oregon|Southern California/.test(candidates[1])) throw new Error("the Report-by group's divisions should be offered first: " + candidates[1]);
await page.selectOption(".fi-profilebar select[aria-label='Add weights for a group']", "gLocNorCal");
await page.waitForSelector(".fi-profilehint:has-text('Northern California division')");
// take seat belt (the most frequent event in the mock) down to 0 without rebalancing → save must refuse and name the division
const sbRow = ".fi-settings .fi-table tbody tr:has-text('Driver Seat Belt')";
await page.fill(`${sbRow} input[type=number]`, "0");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector("text=The weights for Northern California division total");
await page.click("button:has-text(\"Rebalance to 100%\")");
if (!/^100% of 100%/.test(await page.$eval(".fi-total", e => e.textContent))) throw new Error("rebalance should bring the division weights to 100%");
// default weights are untouched
await page.selectOption(".fi-profilebar select[aria-label='Weights for']", "");
const defSb = await page.$eval(`${sbRow} input[type=number]`, e => e.value);
if (defSb === "0") throw new Error("editing a division's weights must not change the default weights");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click("button:has-text('Show last full week')");
await page.waitForSelector(".fi-h3sub:has-text('week of')");
const norAfter = await rowScore("Northern California division"), soAfter = await rowScore("Southern California Division");
const note10 = await page.$eval(".fi-weightsnote", e => e.textContent);
log("division weights → NorCal", norBefore, "→", norAfter, "| SoCal", soBefore, "→", soAfter, "|", note10.slice(0, 60));
if (!(norAfter > norBefore)) throw new Error("NorCal's score should rise once seat belt carries no weight there");
if (soAfter !== soBefore) throw new Error("SoCal's score must not change");
if (!/mixed/.test(note10)) throw new Error("the all-locations view should say the weights are mixed");
await page.click(".fi-perf tbody tr:has-text('Northern California division') .fi-minibtn:has-text('Vehicles')");
await page.waitForSelector(".fi-weightsnote:has-text('Weights: Northern California division')");
const sbWeight = await page.$eval(".fi-dash .fi-grid-2 > section:nth-child(2) tr:has-text('Driver Seat Belt') td", e => e.textContent);
if (!/· 0%/.test(sbWeight)) throw new Error("NorCal's rule list should show its own weight: " + sbWeight);
await page.selectOption(".fi-locpick", "__all");
await page.click(".fi-tab:has-text('Groups')");

/* ---- 11) "Weights for" lists the locations like the dashboard; one-click suggested weights ---- */
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-profilebar");
const addSel = ".fi-profilebar select[aria-label='Add weights for a group']";
const sections11 = await page.$$eval(`${addSel} optgroup`, g => g.map(x => ({ label: x.label, items: [...x.querySelectorAll("option")].map(o => o.textContent) })));
log("weights-for list:", sections11.map(x => `${x.label} [${x.items.join(", ")}]`).join(" | "));
const loc11 = sections11.find(x => x.label === "Locations");
if (!loc11 || !loc11.items.includes("Southern California Division") || !loc11.items.includes("Oregon division")) throw new Error("the Locations divisions should be listed by name");
if (loc11.items.includes("Northern California division")) throw new Error("a group that already has its own weights should not be offered again");
if (sections11.some(x => x.items.some(t => t.includes(" / ")))) throw new Error("the short list should show names, not full paths");
const comb11 = sections11.find(x => x.label === "Combined groups");
if (!comb11 || !comb11.items.includes("SoCal + Oregon")) throw new Error("combined groups should be offered for their own weights");
// the whole tree is one step away, and back
await page.selectOption(addSel, "__all");
await page.waitForFunction(sel => [...document.querySelectorAll(sel + " option")].some(o => o.textContent.includes(" / ")), addSel);
await page.selectOption(addSel, "__locations");
await page.waitForFunction(sel => document.querySelectorAll(sel + " optgroup").length > 0, addSel);
// a combined group can carry its own weights
const combId = await page.$eval(`${addSel} optgroup[label='Combined groups'] option`, o => o.value);
await page.selectOption(addSel, combId);
await page.waitForSelector(".fi-profilehint:has-text('SoCal + Oregon')");
if (!/combined group/.test(await page.$eval(".fi-profilehint", e => e.textContent))) throw new Error("hint should say it is a combined group");
await page.click("button:has-text('Remove these weights')");
// default weights: one click, no picking — levels come from the rule names
if (await page.$(".fi-settings select[aria-label^='Severity']")) throw new Error("there should be no severity picker");
await page.click("button:has-text('Suggest weights')");
const wOf = async name => Number(await page.$eval(`.fi-settings input[aria-label='Weight for ${name}']`, e => e.value));
const w11 = { phone: await wOf("Cell phone use"), distracted: await wOf("Distracted Driving 35+"), lens: await wOf("Lens obstruction"), speed10: await wOf("Speeding +10 Over Posted"),
    belt: await wOf("Driver Seat Belt +25 MPH"), brake: await wOf("Harsh Braking - Med/Heavy"), corner: await wOf("Harsh Cornering - Med/Heavy"), accel: await wOf("Hard Acceleration - Med/Heavy") };
log("suggested weights:", JSON.stringify(w11), "|", await page.$eval(".fi-total", e => e.textContent));
if (w11.phone !== w11.distracted || w11.lens !== w11.speed10 || new Set([w11.belt, w11.brake, w11.corner, w11.accel]).size !== 1) throw new Error("rules of one level should get the same weight");
if (!(w11.phone > w11.lens && w11.lens > w11.belt)) throw new Error("High > Medium > Mild expected");
if (Math.abs(w11.phone / w11.belt - 2) > 0.35 || Math.abs(w11.lens / w11.belt - 1.5) > 0.35) throw new Error("level ratio should be about 2 : 1.5 : 1");
if (!/^100% of 100%/.test(await page.$eval(".fi-total", e => e.textContent))) throw new Error("suggested weights must total 100%");
// still editable by hand; the total reacts and Rebalance fixes it
await page.fill(".fi-settings input[aria-label='Weight for Driver Seat Belt +25 MPH']", "20");
if (/^100% of 100%/.test(await page.$eval(".fi-total", e => e.textContent))) throw new Error("a typed weight should change the total");
await page.click("button:has-text('Suggest weights')");
if (await wOf("Driver Seat Belt +25 MPH") !== w11.belt) throw new Error("Suggest weights should restore the suggested values");
// a group's own weights get the same one-click suggestion, without touching the default
await page.selectOption(".fi-profilebar select[aria-label='Weights for']", { label: "Northern California division" });
const norBelt = await wOf("Driver Seat Belt +25 MPH");
if (norBelt !== 0) throw new Error("NorCal should still carry its own weights: " + norBelt);
await page.selectOption(".fi-profilebar select[aria-label='Weights for']", "");
await page.screenshot({ path: join(here, "shots/07-suggested-weights.png"), fullPage: false });
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-perf tbody tr:has-text('Southern California Division') .fi-minibtn:has-text('Vehicles')");
await page.waitForSelector(".fi-weightsnote:has-text('Weights: default')");
const cell11 = await page.$eval(".fi-dash .fi-grid-2 > section:nth-child(2) tr:has-text('Cell phone use') td", e => e.textContent);
if (!cell11.includes(`${w11.phone}%`)) throw new Error("dashboard should show the suggested weight: " + cell11);
log("dashboard rule list:", cell11);
// the weights survive a reload (saved in AddInData)
await page.reload();
await page.waitForFunction(() => window.__initialized);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-profilebar");
if (await wOf("Cell phone use") !== w11.phone) throw new Error("suggested weights should persist");
await page.click("button:has-text('Cancel')");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-perf tbody tr:has-text('Southern California Division') .fi-minibtn:has-text('Vehicles')");
await page.waitForSelector(".fi-weightsnote:has-text('Weights: default')");
await page.screenshot({ path: join(here, "shots/02-dashboard.png"), fullPage: false });

/* ---- 12) Volume-based scoring: one sensitivity, no ceiling per rule ---- */
const vehScores = () => page.$$eval(".fi-perf tbody tr .fi-hbar-label", els => els.map(e => parseInt(e.textContent, 10)));
const ruleImpacts = () => page.$$eval(".fi-dash .fi-grid-2 > section:nth-child(2) tbody tr", trs => trs.map(tr => ({ name: tr.children[0].textContent, impact: tr.children[1].textContent })));
const stdScores = await vehScores();
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-settings select[aria-label='Scoring method']");
if (await page.$(".fi-settings input[aria-label='Volume sensitivity']")) throw new Error("the volume sensitivity should only show in volume mode");
await page.selectOption(".fi-settings select[aria-label='Scoring method']", "volume");
await page.waitForSelector(".fi-settings input[aria-label='Volume sensitivity']");
if (await page.$eval(".fi-settings input[aria-label='Volume sensitivity']", e => e.value) !== "25") throw new Error("default volume sensitivity should be 25");
if (await page.$("button:has-text('Show sensitivity')")) throw new Error("per-rule sensitivity is not used in volume mode and should be hidden");
if (!/points lost = Σ weight × rate ÷ 25/.test(await page.$eval(".fi-formula", e => e.textContent))) throw new Error("the formula box should describe volume-based scoring");
await page.screenshot({ path: join(here, "shots/08-volume-settings.png"), fullPage: false });
await page.fill(".fi-settings input[aria-label='Volume sensitivity']", "0");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector("text=The volume-based sensitivity must be 1 or more");
await page.fill(".fi-settings input[aria-label='Volume sensitivity']", "25");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.selectOption(".fi-locpick", "gLocSoCal");
await page.click(".fi-tab:has-text('Vehicles')");
await page.waitForSelector(".fi-weightsnote:has-text('Weights: default')");
const volScores = await vehScores();
log("standard → volume-based, worst five:", stdScores.slice(0, 5).join(","), "→", volScores.slice(0, 5).join(","));
if (JSON.stringify(volScores) === JSON.stringify(stdScores)) throw new Error("switching the scoring method should change the scores");
if (volScores.some(v => !(v >= 0 && v <= 100))) throw new Error("scores must stay within 0–100");
log("volume-based rule list:", (await ruleImpacts()).slice(0, 3).map(r => `${r.name} ${r.impact}`).join(" | "));
await page.screenshot({ path: join(here, "shots/09-volume-dashboard.png"), fullPage: false });
// export still works and states the method
const [dl12] = await Promise.all([page.waitForEvent("download"), (async () => { await page.click("button:has-text('Export')"); await page.click(".fi-menu-item:has-text('Excel')"); })()]);
log("volume-mode excel:", dl12.suggestedFilename());
// the method survives a reload
await page.reload();
await page.waitForFunction(() => window.__initialized);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-settings select[aria-label='Scoring method']");
if (await page.$eval(".fi-settings select[aria-label='Scoring method']", e => e.value) !== "volume") throw new Error("scoring method should persist");
await page.close();

/* ===================== run 2: server without a Dismissed state → local hide ===================== */
page = await newPage("?nodismiss=1");
await page.waitForSelector(".fi-settings", { timeout: 15000 });
await page.click("button:has-text(\"Suggest safety rules\")");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-bar--current", { timeout: 60000 });
await page.click(".fi-tab:has-text('Vehicles')");
await page.click(".fi-perf tbody tr >> nth=0");
await page.waitForSelector(".fi-drawer .fi-dismiss");
const b2 = await page.$$eval(".fi-drawer .fi-table-wrap--scroll tbody tr", r => r.length);
await page.click(".fi-drawer .fi-dismiss >> nth=0");
await page.click(".fi-drawer .fi-confirm--yes");
await page.waitForSelector(".fi-toast--warn");
const toast = await page.$eval(".fi-toast--warn", e => e.textContent);
log("fallback toast:", toast.slice(0, 90) + "…");
await page.waitForFunction(n => document.querySelectorAll(".fi-drawer .fi-table-wrap--scroll tbody tr").length < n || document.querySelector(".fi-drawer .fi-empty"), b2);
await page.keyboard.press("Escape");
await page.waitForSelector(".fi-sub:has-text('hidden locally')");
log("hidden-locally indicator shown");
await page.reload();
await page.waitForFunction(() => window.__initialized);
await page.waitForSelector(".fi-sub:has-text('hidden locally')", { timeout: 60000 });
log("hidden list persisted via AddInData across reload");
await page.close();

/* ===================== run 3: users whose data access is limited to one group ===================== */
// The server gives such a user only their group and the groups under it — no company group, no
// "Locations" above their division. The shared settings (saved by an administrator) still point there.
const sharedSettings = [{ id: "seed1", addInId: "an_qIKWbzyE09jcDpY-MtXw", details: { type: "config", config: {
    version: 2, displayGroupId: "gLoc", period: "week", periods: 8, unit: "miles",
    rules: [{ id: "RuleSeatbeltId", name: "Driver Seat Belt +25 MPH", weight: 30, maxRate: 25 }, { id: "RuleCellPhone", name: "Cell phone use", weight: 40, maxRate: 5 }, { id: "RuleDistracted", name: "Distracted Driving 35+", weight: 30, maxRate: 8 }],
    customGroups: [{ id: "cg1", name: "SoCal + Oregon", include: ["gLocSoCal", "gLocOregon"], exclude: [] }, { id: "cg2", name: "North only", include: ["gNorth"], exclude: [] },
        { id: "cg3", name: "SoCal minus NorCal", include: ["gLocSoCal"], exclude: ["gLocNorCal"] }],
    profiles: [{ id: "p1", groupId: "gLocNorCal", rules: [{ id: "RuleSeatbeltId", weight: 10 }, { id: "RuleCellPhone", weight: 60 }, { id: "RuleDistracted", weight: 30 }] }]
} } }];
const opt = (pg, sel) => pg.$$eval(sel + " option", o => o.map(x => x.textContent));

// 3a) a single division with no sub-groups (the case that used to end in a blank page)
page = await newPage("?scope=gLocSoCal&filter=root", sharedSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
const k3 = await page.$eval(".fi-kpi-title", e => e.textContent);
if (!/^Southern California Division score/.test(k3)) throw new Error("a one-division user should start from their division: " + k3);
if (await page.$("button:has-text('Settings')")) throw new Error("a restricted user must not get the Settings button");
const tab3 = await page.$eval(".fi-dash .fi-tab--on", e => e.textContent);
if (!/^Vehicles \(15\)/.test(tab3)) throw new Error("a division without sub-groups should open on its vehicles: " + tab3);
if (/All groups/.test(await page.$eval(".fi-crumbs", e => e.textContent))) throw new Error("the stand-in top group must not show in the path");
if ((await page.$eval(".fi-reportby select", e => e.selectedOptions[0].textContent)) !== "Southern California Division") throw new Error("Report by should show the user's division");
const loc3 = await opt(page, ".fi-locpick");
if (loc3.includes("Unassigned vehicles")) throw new Error("no 'Unassigned vehicles' entry for a division without sub-groups");
if (!loc3.includes("SoCal minus NorCal") || loc3.includes("SoCal + Oregon") || loc3.includes("North only") || loc3.some(t => /New combined group/.test(t))) throw new Error("combined groups: only the ones seen in full, and no way to create one: " + loc3.join(" | "));
await page.click(".fi-perf tbody tr >> nth=0");
await page.waitForSelector(".fi-drawer");
await page.keyboard.press("Escape");
await page.click(".fi-tab:has-text('Drivers')");
await page.waitForSelector(".fi-perf tbody tr");
log("one-division user:", k3.slice(0, 44), "|", tab3, "| location list:", loc3.join(", "));
if (await page.evaluate(() => window.__mock.settingsWrites) !== 0) throw new Error("a restricted user must not write shared settings");
await page.screenshot({ path: join(here, "shots/10-restricted-user.png"), fullPage: false });
await page.close();

// 3b) a division with sub-groups, group filter set to that division
page = await newPage("?scope=gNorth", sharedSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
const k3b = await page.$eval(".fi-kpi-title", e => e.textContent);
const rows3b = await page.$$eval(".fi-perf tbody tr", r => r.map(x => x.children[0].textContent));
if (!/^North Division score/.test(k3b) || rows3b.filter(t => /^North - /.test(t)).length !== 2 || rows3b.some(t => /SoCal/.test(t))) throw new Error("should compare the division's own sub-groups: " + k3b + " / " + rows3b.join(" | "));
if (!/^Groups \(/.test(await page.$eval(".fi-dash .fi-tab--on", e => e.textContent))) throw new Error("a division with sub-groups should open on Groups");
{
    // for this user the Group column already names the division's sub-groups, so it is not repeated
    const gx = await groupExport(page, "restricted");
    const seen = [...new Set(gx.rows.map(r => r.group))].sort();
    if (gx.header.join("|") !== "Vehicle|Driver|Group" || seen.join("|") !== "North - Crews|North - Yard" || gx.rows.length !== 24) throw new Error("restricted group export: " + gx.header.join(" | ") + " · " + seen.join(", ") + " · " + gx.rows.length);
}
const score3b = parseInt(await page.$eval(".fi-kpi-value", e => e.textContent), 10);
if (!(score3b >= 0 && score3b <= 100)) throw new Error("the division should have a score");
// changing Report by is a personal view choice for this user — nothing is saved
await page.selectOption(".fi-reportby select", "");
await page.waitForSelector(".fi-toast:has-text('for your view only')");
await page.waitForSelector(".fi-dash");
if (await page.evaluate(() => window.__mock.settingsWrites) !== 0) throw new Error("Report by must not be saved for a restricted user");
log("division with sub-groups:", k3b.slice(0, 30), "|", rows3b.join(", "), "| score", score3b, "| settings writes: 0");
await page.close();

// 3c) the whole Locations family is visible → the shared Report-by group is used as usual
page = await newPage("?scope=gLoc&filter=root", sharedSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
const rows3c = await page.$$eval(".fi-perf tbody tr", r => r.map(x => x.children[0].textContent));
if (!/^Locations score/.test(await page.$eval(".fi-kpi-title", e => e.textContent)) || !rows3c.some(t => /Northern California division/.test(t))) throw new Error("Locations should be the starting point: " + rows3c.join(" | "));
// the division with its own weights still gets them
await page.click(".fi-perf tbody tr:has-text('Northern California division') .fi-minibtn:has-text('Vehicles')");
await page.waitForSelector(".fi-weightsnote:has-text('Weights: Northern California division')");
log("Locations visible to the user:", rows3c.length, "rows; division weights applied");
await page.close();

// 3d) restricted user on a database nobody has set up yet → a plain message, no Settings form
page = await newPage("?scope=gLocSoCal");
await page.waitForSelector("text=has not been set up for this database yet", { timeout: 30000 });
if (await page.$(".fi-settings")) throw new Error("a restricted user must not be shown the Settings form");
log("not set up yet → message for the restricted user");
await page.close();

/* ===================== run 4: a drawing error shows a message, not a blank page ===================== */
page = await newPage("?poison=1", sharedSettings, true);
await page.waitForSelector(".fi-crash", { timeout: 30000 });
const crash = await page.$eval(".fi-crash", e => e.textContent);
if (!/could not display this page/.test(crash)) throw new Error("the error message should explain what happened");
log("drawing error →", crash.slice(0, 48) + "…");
await page.close();

/* ===================== run 5: coaching (showcase mode — nothing is emailed) ===================== */
const coachSettings = JSON.parse(JSON.stringify(sharedSettings));
coachSettings[0].details.config.profiles = [];
coachSettings[0].details.config.coaching = {
    enabled: true, warnAt: 3, escalateAt: 5,
    rules: { RuleSeatbeltId: { warnAt: 10, escalateAt: 20 }, RuleDistracted: { off: true } },
    supervisors: { gLocSoCal: "socal.supervisor@example.com, socal.lead@example.com" }   // no list for the other divisions
};
page = await newPage("", coachSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-viewtabs .fi-tab:has-text('Coaching')");
await page.waitForSelector(".fi-coach");
if (!/nothing is emailed/.test(await page.$eval(".fi-coach", e => e.textContent))) throw new Error("the coaching page must say that nothing is emailed");
// last full week
const weekOpts = await opt(page, "select[aria-label='Coaching week']");
if (!/^This week so far/.test(weekOpts[0]) || weekOpts.length < 3) throw new Error("week list should start with the current week: " + weekOpts.join(" | "));
await page.selectOption("select[aria-label='Coaching week']", { index: 1 });
const qRows = () => page.$$eval(".fi-coach-queue tbody tr", trs => trs.filter(t => t.children.length > 1).map(t => ({ driver: t.children[0].textContent, division: t.children[1].textContent, rule: t.children[2].textContent, count: Number(t.children[3].textContent), step: t.children[4].textContent, status: t.children[5].textContent })));
let q5 = await qRows();
log("coaching queue:", q5.length, "rows |", q5.slice(0, 3).map(r => `${r.driver} ${r.rule} ${r.count} ${r.step}`).join(" ; "));
if (!q5.length) throw new Error("the mock week should have drivers at a coaching step");
if (q5.some(r => /Distracted/.test(r.rule))) throw new Error("a rule switched off for coaching must not appear");
if (q5.some(r => /Seat Belt/.test(r.rule) && r.count < 10)) throw new Error("seat belt uses its own number (10)");
if (q5.some(r => /Seat Belt/.test(r.rule) && ((r.count >= 20) !== /supervisor/.test(r.step)))) throw new Error("seat belt: supervisor step at 20 and only at 20");
if (q5.some(r => /Cell phone/.test(r.rule) && (r.count < 3 || ((r.count >= 5) !== /supervisor/.test(r.step))))) throw new Error("other rules use 3 and 5");
if (q5.some(r => r.status !== "To send")) throw new Error("nothing is logged yet");
// division filter
await page.selectOption("select[aria-label='Coaching division']", "gLocSoCal");
const soCal = await qRows();
if (!soCal.length || soCal.some(r => r.division !== "Southern California Division")) throw new Error("division filter should keep only that division");
const clickRow = async pred => {
    const rowsNow = await qRows();
    const i = rowsNow.findIndex(pred);
    if (i < 0) return null;
    await page.click(`.fi-coach-queue tbody tr >> nth=${i} >> .fi-minibtn`);
    await page.waitForSelector(".fi-coach-drawer");
    return rowsNow[i];
};
// a) driver warning (below the supervisor number)
const warnRow = await clickRow(r => r.step === "Driver warning");
if (!warnRow) throw new Error("expected a driver-warning row in Southern California");
const fields = () => page.$$eval(".fi-coach-fields tr", trs => Object.fromEntries(trs.map(t => [t.children[0].textContent, t.children[1].textContent])));
let f5 = await fields();
if (!/^driver\d+@example\.com$/.test(f5.To) || f5.Cc !== undefined) throw new Error("a driver warning goes to the driver only: " + JSON.stringify(f5));
if (!f5.Subject.includes(`${warnRow.count} times this week`)) throw new Error("subject should carry the count: " + f5.Subject);
const body5 = await page.$eval(".fi-coach-body", e => e.textContent);
if (!body5.includes(`recorded ${warnRow.count} times`) || !/Truck \d{3}/.test(body5)) throw new Error("the message should list the count and the vehicles");
await page.click("button:has-text('Log as sent (demo)')");
await page.waitForSelector(".fi-toast:has-text('nothing was emailed')");
await page.waitForSelector(".fi-coach-drawer button:has-text('Already logged')");
await page.keyboard.press("Escape");
await page.click(".fi-coach-drawer button:has-text('Close')");
// b) supervisor step in a division that has a supervisor list
const supRow = await clickRow(r => /supervisor/.test(r.step) && r.status === "To send");
if (!supRow) throw new Error("expected a supervisor-step row in Southern California");
f5 = await fields();
if (!/socal\.supervisor@example\.com, socal\.lead@example\.com/.test(f5.Cc || "")) throw new Error("the supervisor step copies the division's supervisors: " + JSON.stringify(f5));
if (!/who is copied on this message/.test(await page.$eval(".fi-coach-body", e => e.textContent))) throw new Error("the supervisor-step wording should say the supervisor is copied");
await page.click("button:has-text('Log as sent (demo)')");
await page.waitForSelector(".fi-coach-drawer button:has-text('Already logged')");
await page.click(".fi-coach-drawer button:has-text('Close')");
// c) supervisor step in a division with no supervisor list → only the driver warning can be logged
await page.selectOption("select[aria-label='Coaching division']", "gLocNorCal");
const norRow = await clickRow(r => /supervisor/.test(r.step));
if (!norRow) throw new Error("expected a supervisor-step row in Northern California");
await page.waitForSelector(".fi-coach-warn:has-text('no supervisor email is set for Northern California division')");
if ((await fields()).Cc !== undefined) throw new Error("no Cc line without a supervisor list");
await page.click("button:has-text('Log as sent (demo)')");
await page.waitForSelector(".fi-coach-drawer button:has-text('Already logged')");
await page.screenshot({ path: join(here, "shots/12-coaching-preview.png"), fullPage: false });
await page.click(".fi-coach-drawer button:has-text('Close')");
const norAfter5 = (await qRows()).find(r => r.driver === norRow.driver && r.rule === norRow.rule);
if (!/supervisor step to send/.test(norAfter5.status)) throw new Error("the supervisor step should still be open: " + norAfter5.status);
// the log
await page.selectOption("select[aria-label='Coaching division']", "");
const logRows = async () => page.$$eval(".fi-coach-log tbody tr", trs => trs.filter(t => t.children.length > 1).map(t => [...t.children].map(c => c.textContent)));
let lg = await logRows();
if (lg.length !== 3) throw new Error("three steps were logged: " + lg.length);
if (lg.filter(r => r[5] === "Driver + supervisor").length !== 1 || lg.filter(r => r[5] === "Driver warning").length !== 2) throw new Error("log steps: " + lg.map(r => r[5]).join(" | "));
if (!lg.every(r => r[7] === "tester@example.com" && /Demo/.test(r[8]) && r[1] === lg[0][1])) throw new Error("log should carry who logged it, the week and the demo mark: " + JSON.stringify(lg[0]));
const stored = await page.evaluate(() => JSON.parse(sessionStorage.getItem("mockAddInData")).filter(r => r.details && r.details.type === "coaching").map(r => r.details));
if (stored.length !== 3 || !stored.every(r => r.mode === "demo" && r.eventIds.length && r.body && r.loggedAt && r.weekStart && r.driverId && r.ruleId)) throw new Error("each step should be its own add-in data record with the full detail");
log("coaching log:", lg.length, "records |", stored.map(r => `L${r.level} ${r.ruleName} ×${r.count} → ${[...r.to, ...r.cc].join(", ")}`).join(" ; "));
const kLogged = await page.$$eval(".fi-coach .fi-kpi-value", k => k.map(x => x.textContent));
if (kLogged[3] !== "2") throw new Error("two rows are fully logged for this week (one still has its supervisor step open): " + kLogged.join(","));
await page.screenshot({ path: join(here, "shots/11-coaching.png"), fullPage: false });
const [dl5] = await Promise.all([page.waitForEvent("download"), page.click("button:has-text('Export log (CSV)')")]);
const csv5 = await readFile(await dl5.path(), "utf8");
if (csv5.split("\n").length !== 4 || !/Cc \(supervisor\)/.test(csv5) || !/Demo \(not emailed\)/.test(csv5)) throw new Error("the log export should have a line per record");
log("coaching log export:", dl5.suggestedFilename());
// survives a reload (read back from the database)
await page.reload();
await page.waitForFunction(() => window.__initialized);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-viewtabs .fi-tab:has-text('Coaching')");
await page.waitForSelector(".fi-coach");
await page.selectOption("select[aria-label='Coaching week']", { index: 1 });
if ((await logRows()).length !== 3) throw new Error("the coaching log should be read back after a reload");
if ((await qRows()).filter(r => /^Logged/.test(r.status)).length !== 2) throw new Error("logged rows should show as logged after a reload");
// Settings → Coaching: numbers per rule and supervisor emails are editable and saved
await page.click(".fi-coach button:has-text('Change the numbers or supervisor emails')");
await page.waitForSelector(".fi-coachset");
if (await page.$eval(".fi-coachset input[aria-label='Driver warned at for Driver Seat Belt +25 MPH']", e => e.value) !== "10") throw new Error("the per-rule number should be shown");
if (await page.$eval(".fi-coachset input[aria-label='Coach Distracted Driving 35+']", e => e.checked)) throw new Error("the switched-off rule should be unticked");
await page.fill(".fi-coachset input[aria-label='Supervisor emails for Northern California division']", "norcal.supervisor@example.com, not-an-address");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector("text=is not a valid address");
await page.fill(".fi-coachset input[aria-label='Supervisor emails for Northern California division']", "norcal.supervisor@example.com");
await page.fill(".fi-coachset input[aria-label='Driver warned at for Driver Seat Belt +25 MPH']", "30");
await page.fill(".fi-coachset input[aria-label='Supervisor included at for Driver Seat Belt +25 MPH']", "40");
await page.screenshot({ path: join(here, "shots/13-coaching-settings.png"), fullPage: false });
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-coach", { timeout: 60000 });   // back on the page Settings was opened from
await page.selectOption("select[aria-label='Coaching week']", { index: 1 });
const q5b = await qRows();
if (q5b.some(r => /Seat Belt/.test(r.rule) && r.count < 30)) throw new Error("the new seat belt number (30) should apply");
log("after raising seat belt to 30/40:", q5b.length, "rows (was", q5.length + ")");
await page.close();

// 5b) the database refuses the record → kept in this browser and said so
page = await newPage("?noadd=1", coachSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-viewtabs .fi-tab:has-text('Coaching')");
await page.waitForSelector(".fi-coach");
await page.selectOption("select[aria-label='Coaching week']", { index: 1 });
await page.click(".fi-coach-queue tbody tr >> nth=0 >> .fi-minibtn");
await page.click("button:has-text('Log as sent (demo)')");
await page.waitForSelector(".fi-toast--warn:has-text('kept in this browser only')");
log("database refuses the record → kept in this browser, with a warning");
await page.close();

// 5c) a user limited to one division sees only their own drivers, and can still log
page = await newPage("?scope=gLocSoCal&filter=root", coachSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click(".fi-viewtabs .fi-tab:has-text('Coaching')");
await page.waitForSelector(".fi-coach");
await page.selectOption("select[aria-label='Coaching week']", { index: 1 });
if (await page.$(".fi-coach button:has-text('Change the numbers')")) throw new Error("a restricted user must not get the settings link");
log("restricted user: coaching rows", (await qRows()).length);
await page.close();

/* ===================== run 6: administrators — who can open Settings ===================== */
const cfgOf = pg => pg.evaluate(() => JSON.parse(sessionStorage.getItem("mockAddInData")).find(r => r.details && r.details.type === "config").details.config);
const withAdmins = list => sharedSettings.map(r => ({ ...r, details: { ...r.details, config: { ...r.details.config, admins: list } } }));

// 6a) nobody listed → as before; adding one person also keeps whoever is doing the adding
page = await newPage("", sharedSettings);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-admins");
if (!/Nobody is listed/.test(await page.$eval(".fi-admins", e => e.textContent))) throw new Error("an empty administrators list should say so");
const adminBox = ".fi-admins input[aria-label='Administrator user name']";
await page.fill(adminBox, "  Manager.One@Example.com ");
await page.click(".fi-admins button:has-text('Add administrator')");
await page.fill(adminBox, "nobody.here@example.com");
await page.press(adminBox, "Enter");
await page.waitForSelector(".fi-admins-warn");
const adminRows = () => page.$$eval(".fi-admins-list tbody tr", r => r.map(x => x.querySelector("td").textContent));
log("administrators:", (await adminRows()).join(" ; "));
const rows6 = await adminRows();
if (rows6.length !== 3 || !/^tester@example\.com · Office #1you/.test(rows6[0]) || !/^manager\.one@example\.com · Office #2$/.test(rows6[1])) throw new Error("the person adding should be kept on the list, names lower-cased: " + rows6.join(" ; "));
if (!/no MyGeotab user/.test(rows6[2])) throw new Error("a name that matches no user should be flagged");
await page.click(".fi-admins-list button[aria-label='Remove nobody.here@example.com']");
// the picker reaches every user: this database has more than 500, and one near the end can be found and picked
await page.click(adminBox);
await page.waitForSelector(".fi-admins-menu .fi-admins-opt");
const menuNote = await page.$eval(".fi-admins-menu .fi-admins-note", e => e.textContent);
if (!/Showing 100 of 6\d\d users/.test(menuNote)) throw new Error("the picker should say how many users there are: " + menuNote);
await page.fill(adminBox, "USER64");
await page.waitForFunction(() => document.querySelectorAll(".fi-admins-menu .fi-admins-opt").length === 1, null, { timeout: 5000 }).catch(() => {});
const opts6 = await page.$$eval(".fi-admins-menu .fi-admins-opt", o => o.map(x => x.textContent));
if (opts6.length !== 1 || !/^user640@example\.com/.test(opts6[0])) throw new Error("search should find the user near the end of the list: " + opts6.join(" ; "));
await page.fill(adminBox, "office #64");                                   // by the person's name, picked with the keyboard
await page.waitForFunction(() => document.querySelectorAll(".fi-admins-menu .fi-admins-opt").length === 5);
await page.press(adminBox, "ArrowDown");
await page.press(adminBox, "Enter");
const picked6 = await adminRows();
const firstByName = picked6[2] || "";
if (picked6.length !== 3 || !/^user\d\d\d@example\.com · Office #64/.test(firstByName) || /no MyGeotab user/.test(firstByName)) throw new Error("the picked user should be added: " + picked6.join(" ; "));
await page.click(`.fi-admins-list button[aria-label='Remove ${firstByName.split(" ")[0]}']`);
await page.fill(adminBox, "user640");
await page.click(".fi-admins-menu .fi-admins-opt:has-text('user640@example.com')");
if (!(await adminRows()).some(t => /^user640@example\.com/.test(t))) throw new Error("clicking a user in the list should add them");
await page.click(".fi-admins-list button[aria-label='Remove user640@example.com']");
log("administrator picker:", menuNote, "| search by user name and by name, click and keyboard");
if (await page.$(".fi-admins-list button[aria-label='Remove tester@example.com']")) throw new Error("you cannot remove yourself while others are listed");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
const saved6 = await cfgOf(page);
if (JSON.stringify(saved6.admins) !== JSON.stringify(["tester@example.com", "manager.one@example.com"])) throw new Error("saved administrators: " + JSON.stringify(saved6.admins));
if (!(await page.$("button:has-text('Settings')"))) throw new Error("a listed administrator keeps the Settings button");
log("administrators saved:", saved6.admins.join(", "));
await page.close();

// 6b) a full-access user who is not on the list: no Settings, Report by is a personal view
const adminSeed = withAdmins(["manager.one@example.com", "manager.two@example.com"]);
page = await newPage("?user=full.access%40example.com", adminSeed);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
if (await page.$("button:has-text('Settings')")) throw new Error("a user who is not listed must not get the Settings button");
if (!/^Groups/.test(await page.$eval(".fi-dash .fi-tab--on", e => e.textContent))) throw new Error("an unlisted full-access user still sees the locations");
await page.selectOption(".fi-reportby select", "");
await page.waitForSelector(".fi-toast:has-text('for your view only')");
if (await page.evaluate(() => window.__mock.settingsWrites) !== 0) throw new Error("an unlisted user must not write shared settings");
{
    // Reporting by all groups, opened on North Division: the Group column lists all of a vehicle's
    // groups, so the exact group it is compared under gets its own Sub-group column.
    await page.click(".fi-perf tbody tr:has-text('North Division') .fi-minibtn:has-text('Sub-groups')");
    await page.waitForSelector(".fi-crumb--current:has-text('North Division')");
    await page.waitForSelector(".fi-perf tbody tr:has-text('North - Crews')");
    const gx = await groupExport(page, "subgroups");
    log("group excel (sub-groups):", gx.header.join(" | "), "|", gx.rows.slice(0, 2).map(r => `${r.vehicle}: ${r.group} / ${r.sub}`).join(" ; "));
    if (gx.header.join("|") !== "Vehicle|Driver|Group|Sub-group") throw new Error("expected a Sub-group column: " + gx.header.join(" | "));
    const subs = [...new Set(gx.rows.map(r => r.sub))].sort();
    if (subs.join("|") !== "North - Crews|North - Yard") throw new Error("Sub-group should name the exact group: " + subs.join(", "));
    if (gx.rows.length !== 24) throw new Error("24 vehicles expected: " + gx.rows.length);
    await page.click(".fi-crumb--reset");
}
await page.click(".fi-viewtabs .fi-tab:has-text('Coaching')");
await page.waitForSelector(".fi-coach");
if (await page.$(".fi-coach button:has-text('Change the numbers')")) throw new Error("an unlisted user must not get the coaching settings link");
log("not listed (full access): no Settings, changes stay personal");
await page.close();

// 6c) a listed user, whatever the capitals in their sign-in name
page = await newPage("?user=Manager.One%40Example.com", adminSeed);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
if (!(await page.$("button:has-text('Settings')"))) throw new Error("a listed user should get Settings");
await page.close();

// 6d) a listed user who only sees one division: gets Settings, and saving leaves the company-wide parts alone
page = await newPage("?user=manager.two%40example.com&scope=gLocSoCal&filter=root", adminSeed);
await page.waitForSelector(".fi-dash", { timeout: 60000 });
await page.click("button:has-text('Settings')");
await page.waitForSelector(".fi-admins");
if (!/only part of the company/.test(await page.$eval(".fi-settings, .fi-page-host", e => e.textContent))) throw new Error("a division-limited administrator should be told what is kept");
await page.click("button:has-text(\"Save settings\")");
await page.waitForSelector(".fi-dash", { timeout: 60000 });
const saved6d = await cfgOf(page);
const before6d = adminSeed[0].details.config;
if (saved6d.displayGroupId !== "gLoc") throw new Error("the Report-by group must survive a save by a division-limited administrator: " + saved6d.displayGroupId);
if (JSON.stringify(saved6d.customGroups.map(g => [g.id, g.include, g.exclude])) !== JSON.stringify(before6d.customGroups.map(g => [g.id, g.include, g.exclude]))) throw new Error("combined groups changed: " + JSON.stringify(saved6d.customGroups));
if (saved6d.profiles.length !== 1 || saved6d.profiles[0].groupId !== "gLocNorCal") throw new Error("division weights changed: " + JSON.stringify(saved6d.profiles));
if (JSON.stringify(saved6d.admins) !== JSON.stringify(["manager.one@example.com", "manager.two@example.com"])) throw new Error("administrators changed: " + JSON.stringify(saved6d.admins));
if (!/^Southern California Division score/.test(await page.$eval(".fi-kpi-title", e => e.textContent))) throw new Error("the division-limited administrator should still start from their division");
log("listed + limited to one division: Settings opens, company-wide settings untouched after Save");
await page.close();

await browser.close();
server.close();
if (errors.length) { console.error("CONSOLE ERRORS:\n" + errors.join("\n")); process.exit(1); }
console.log("\nE2E OK");
