import { useMemo, useState } from "react";
import { Button } from "@geotab/zenith/dist/button/button";
import { Banner } from "@geotab/zenith/dist/banner/banner";
import { EmptyState } from "@geotab/zenith/dist/emptyState/emptyState";
import {
    coachingWeeks, coachingQueue, coachingEmail, coachingRecord, coachingStatus, supervisorsFor, parseEmails,
    homeGroupId, ROOT_GROUP_ID, shortDate
} from "../model.js";
import { driverLabel } from "../api.js";
import { SortableTable, toCsv, downloadText } from "./Table.jsx";

/**
 * Coaching — showcase mode. Works out which drivers have reached a coaching step in a calendar
 * week (per tracked rule), shows the exact message each one would get, and keeps a record of every
 * step that is logged. Nothing is emailed from the add-in: it only runs while someone has it open.
 */
export function Coaching({ config, refData, data, loadedFrom, session, log, onLog, notify, onOpenSettings }) {
    const tree = refData.tree;
    const weeks = useMemo(() => coachingWeeks(new Date(), config.weekStart, loadedFrom), [config.weekStart, loadedFrom]);
    const [weekKey, setWeekKey] = useState(null);
    const week = weeks.find(w => w.key === weekKey) || weeks[weeks.length - 1] || null;
    const [loc, setLoc] = useState("");
    const [openKey, setOpenKey] = useState(null);
    const [busy, setBusy] = useState(false);

    const homeId = homeGroupId(config, tree);
    const divisions = useMemo(() => (tree.childrenOf.get(homeId) || []).map(id => ({ id, name: (tree.byId.get(id) || {}).name || id, sub: tree.descendants(id) }))
        .sort((a, b) => a.name.localeCompare(b.name)), [tree, homeId]);
    const divisionOf = refs => {
        const ids = (refs || []).map(g => (typeof g === "string" ? g : g && g.id));
        return divisions.find(d => ids.some(id => d.sub.has(id))) || null;
    };

    const deviceIds = useMemo(() => new Set(refData.devices.map(d => d.id)), [refData]);
    const queue = useMemo(() => (week ? coachingQueue({ exceptions: data.exceptions, week, config, deviceIds }) : { rows: [], noDriver: [] }), [data, week, config, deviceIds]);
    const vehicleName = id => { const d = refData.devicesById.get(id); return d ? (d.name || d.serialNumber || id) : "a vehicle outside your access"; };

    // One table row per driver + rule, with who they are, which division, and where the step stands.
    const rows = useMemo(() => queue.rows.map(r => {
        const user = refData.driversById.get(r.driverId);
        const lastDevice = refData.devicesById.get(r.events[r.events.length - 1].deviceId);
        const own = user ? divisionOf(user.groups) : null;
        const refs = own ? user.groups : (lastDevice ? lastDevice.groups : []);
        const division = own || divisionOf(refs);
        const supervisor = supervisorsFor(refs, config, tree);
        const driverEmail = user ? parseEmails(user.name)[0] || "" : "";
        // The supervisor step can only be logged when there is a supervisor to copy.
        const stepLevel = r.level === 2 && supervisor.emails.length ? 2 : 1;
        return { ...r, id: r.key, driverName: driverLabel(user), driverEmail, division, supervisor, stepLevel, status: coachingStatus(r, log) };
    }), [queue, refData, config, tree, log, divisions]); // eslint-disable-line react-hooks/exhaustive-deps
    const shown = useMemo(() => (loc ? rows.filter(r => (loc === "__none" ? !r.division : r.division && r.division.id === loc)) : rows), [rows, loc]);

    const open = shown.find(r => r.key === openKey) || rows.find(r => r.key === openKey) || null;
    const email = open ? coachingEmail({ row: open, level: open.stepLevel, week, driverName: open.driverName, driverEmail: open.driverEmail, supervisorEmails: open.supervisor.emails, vehicleNameOf: vehicleName }) : null;
    const alreadyLogged = open ? open.status.loggedLevel >= open.stepLevel : false;

    const doLog = async () => {
        if (!open || !email || busy) return;
        setBusy(true);
        try {
            const record = coachingRecord({
                row: open, level: open.stepLevel, week, email, driverName: open.driverName,
                vehicleNames: open.deviceIds.map(vehicleName), loggedBy: session ? session.userName || "" : "", mode: "demo"
            });
            await onLog(record);
        } finally { setBusy(false); }
    };
    const copy = async () => {
        const text = `To: ${email.to.join(", ")}\n${email.cc.length ? `Cc: ${email.cc.join(", ")}\n` : ""}Subject: ${email.subject}\n\n${email.body}`;
        try { await navigator.clipboard.writeText(text); notify && notify("Email text copied."); }
        catch (e) { notify && notify("Could not copy — select the text and copy it by hand.", "warn"); }
    };

    const stepText = lv => (lv >= 2 ? "Driver + supervisor" : "Driver warning");
    const when = iso => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const statusNode = r => {
        const last = r.status.records[0];
        if (r.status.state === "logged") return <span className="fi-coach-status fi-coach-status--done">Logged {when(last.loggedAt)}<span className="fi-tag">demo</span></span>;
        if (r.status.state === "supervisor-due") return <span className="fi-coach-status fi-coach-status--part">Driver warned {when(last.loggedAt)} · supervisor step to send</span>;
        return <span className="fi-coach-status fi-coach-status--due">To send</span>;
    };
    const columns = [
        { key: "driverName", label: "Driver", sort: r => r.driverName, render: r => <span className="fi-link">{r.driverName}</span> },
        { key: "division", label: "Division", sort: r => (r.division ? r.division.name : ""), render: r => (r.division ? r.division.name : <span className="fi-muted">—</span>) },
        { key: "ruleName", label: "Rule", sort: r => r.ruleName },
        { key: "count", label: "This week", sort: r => r.count, align: "right", render: r => <strong>{r.count}</strong> },
        { key: "level", label: "Step", sort: r => r.level, render: r => <span className={`fi-pill ${r.level >= 2 ? "fi-pill--bad" : "fi-pill--warn"}`}>{stepText(r.level)}</span> },
        { key: "status", label: "Status", sort: r => ({ due: 0, "supervisor-due": 1, logged: 2 }[r.status.state]), render: statusNode },
        { key: "act", label: "", sort: r => r.count, render: r => <button className="fi-minibtn" onClick={e => { e.stopPropagation(); setOpenKey(r.key); }}>Preview email</button> }
    ];

    const logShown = useMemo(() => (log || []).slice(0, 300), [log]);
    const logColumns = [
        { key: "loggedAt", label: "Logged", sort: r => r.loggedAt, render: r => when(r.loggedAt) },
        { key: "weekStart", label: "Week of", sort: r => r.weekStart },
        { key: "driverName", label: "Driver", sort: r => r.driverName },
        { key: "ruleName", label: "Rule", sort: r => r.ruleName },
        { key: "count", label: "Events", sort: r => r.count, align: "right" },
        { key: "level", label: "Step", sort: r => r.level, csv: r => stepText(r.level), render: r => stepText(r.level) },
        { key: "to", label: "Sent to", sort: r => [...(r.to || []), ...(r.cc || [])].join("; "), render: r => <span className="fi-coach-to">{[...(r.to || []), ...(r.cc || [])].join(", ") || "—"}</span> },
        { key: "loggedBy", label: "Logged by", sort: r => r.loggedBy || "" },
        { key: "mode", label: "Type", sort: r => r.mode, csv: r => (r.mode === "demo" ? "Demo (not emailed)" : r.mode) + (r.local ? ", this browser only" : ""),
          render: r => <><span className="fi-tag fi-tag--flat">{r.mode === "demo" ? "Demo" : r.mode}</span>{r.local ? <span className="fi-muted"> this browser only</span> : null}</> }
    ];
    const exportLog = () => downloadText(`fleet-insights_coaching-log_${new Date().toISOString().slice(0, 10)}.csv`, toCsv([
        ...logColumns.filter(c => c.key !== "to"),
        { key: "toList", label: "To", csv: r => (r.to || []).join("; ") },
        { key: "ccList", label: "Cc (supervisor)", csv: r => (r.cc || []).join("; ") },
        { key: "subject", label: "Subject", csv: r => r.subject },
        { key: "vehicles", label: "Vehicles", csv: r => (r.vehicles || []).join("; ") },
        { key: "firstEvent", label: "First event", csv: r => r.firstEvent },
        { key: "lastEvent", label: "Last event", csv: r => r.lastEvent },
        { key: "warnAt", label: "Warning at", csv: r => r.warnAt },
        { key: "escalateAt", label: "Supervisor at", csv: r => r.escalateAt }
    ], log || []));

    if (config.coaching && config.coaching.enabled === false) {
        return <EmptyState description={onOpenSettings ? "Coaching is switched off. Turn it on under Settings → Coaching." : "Coaching is switched off for this database."} />;
    }
    if (!week) {
        return <EmptyState description="Coaching works on whole calendar weeks, and the data loaded does not cover one. Show more periods in Settings, or switch the period to weekly." />;
    }

    const weekLabel = w => (w.partial ? `This week so far (from ${shortDate(w.start)})` : `${shortDate(w.start)} – ${shortDate(w.end)}`);
    const toSend = shown.filter(r => r.status.state !== "logged").length;
    const th = config.coaching;

    return (
        <div className="fi-coach">
            <Banner type="info" multiline>Showcase mode — nothing is emailed. Fleet Insights works out who has reached a coaching step and shows the exact message; “Log as sent (demo)” keeps a record of it in this database.</Banner>

            <section className="fi-kpis">
                <div className="fi-kpi"><div className="fi-kpi-title">Drivers at a coaching step</div><div className="fi-kpi-value">{new Set(shown.map(r => r.driverId)).size}</div><div className="fi-kpi-foot"><span className="fi-muted">{weekLabel(week)}</span></div></div>
                <div className="fi-kpi"><div className="fi-kpi-title">Steps to send</div><div className="fi-kpi-value">{toSend}</div><div className="fi-kpi-foot"><span className="fi-muted">driver + rule, not logged yet</span></div></div>
                <div className="fi-kpi"><div className="fi-kpi-title">Supervisor included</div><div className="fi-kpi-value">{shown.filter(r => r.level >= 2).length}</div><div className="fi-kpi-foot"><span className="fi-muted">reached the supervisor number</span></div></div>
                <div className="fi-kpi"><div className="fi-kpi-title">Logged for this week</div><div className="fi-kpi-value">{shown.filter(r => r.status.state === "logged").length}</div><div className="fi-kpi-foot"><span className="fi-muted">{(log || []).length} in the log in total</span></div></div>
            </section>

            <section className="fi-card">
                <header className="fi-card-head">
                    <div>
                        <h3>Coaching due <span className="fi-muted fi-h3sub">— {weekLabel(week)}</span></h3>
                        <p className="fi-muted">A driver is due a warning at {th.warnAt} events of the same tracked rule in one calendar week; at {th.escalateAt} their supervisor is included{Object.keys(th.rules || {}).length ? " (some rules have their own numbers)" : ""}.{onOpenSettings ? <> <button className="fi-linkbtn fi-linkbtn--blue" onClick={() => onOpenSettings("coaching")}>Change the numbers or supervisor emails</button></> : null}</p>
                    </div>
                    <div className="fi-actions">
                        <select className="fi-input fi-input--inline" value={week.key} onChange={e => setWeekKey(e.target.value)} aria-label="Coaching week">
                            {[...weeks].reverse().map(w => <option key={w.key} value={w.key}>{weekLabel(w)}</option>)}
                        </select>
                        {divisions.length > 0 && (
                            <select className="fi-input fi-input--inline" value={loc} onChange={e => setLoc(e.target.value)} aria-label="Coaching division">
                                <option value="">All{homeId !== ROOT_GROUP_ID ? ` ${(tree.byId.get(homeId) || {}).name || ""}` : " groups"}</option>
                                {divisions.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                                {rows.some(r => !r.division) && <option value="__none">No division</option>}
                            </select>
                        )}
                    </div>
                </header>
                <div className="fi-coach-queue">
                    <SortableTable columns={columns} rows={shown} defaultSort="count" defaultDir="desc" onRowClick={r => setOpenKey(r.key)}
                                   emptyText="No driver has reached a coaching step in this week." />
                </div>
                {queue.noDriver.length > 0 && (
                    <div className="fi-coach-nodriver">
                        <h4>No driver identified <span className="fi-muted">— nobody can be written to for these</span></h4>
                        <table className="fi-table fi-table--compact">
                            <thead><tr><th>Vehicle</th><th>Rule</th><th className="fi-right">This week</th></tr></thead>
                            <tbody>
                                {queue.noDriver.slice(0, 15).map(r => <tr key={r.key}><td>{vehicleName(r.deviceId)}</td><td>{r.ruleName}</td><td className="fi-right">{r.count}</td></tr>)}
                            </tbody>
                        </table>
                        {queue.noDriver.length > 15 && <p className="fi-muted fi-small">and {queue.noDriver.length - 15} more.</p>}
                    </div>
                )}
            </section>

            <section className="fi-card">
                <header className="fi-card-head">
                    <div>
                        <h3>Coaching log <span className="fi-muted fi-h3sub">— {(log || []).length} record{(log || []).length === 1 ? "" : "s"}</span></h3>
                        <p className="fi-muted">Every step that was logged: who, which rule, how many events, when, and who it was addressed to. Stored in this database with the add-in.</p>
                    </div>
                    <div className="fi-actions"><Button type="secondary" onClick={exportLog} disabled={!(log || []).length}>Export log (CSV)</Button></div>
                </header>
                <div className="fi-coach-log">
                    <SortableTable columns={logColumns} rows={logShown} rowKey={r => `${r.key}|${r.level}|${r.loggedAt}`} defaultSort="loggedAt" defaultDir="desc"
                                   emptyText="Nothing has been logged yet." />
                </div>
            </section>

            {open && email && (
                <div className="fi-drawer-backdrop" onClick={() => setOpenKey(null)}>
                    <aside className="fi-drawer fi-coach-drawer" onClick={ev => ev.stopPropagation()} role="dialog" aria-label="Coaching email preview">
                        <header className="fi-drawer-head">
                            <div>
                                <div className="fi-muted">Coaching email — preview · {stepText(open.stepLevel)}</div>
                                <h3>{open.driverName}</h3>
                            </div>
                            <div className="fi-actions"><Button type="tertiary" onClick={() => setOpenKey(null)} ariaLabel="Close">Close</Button></div>
                        </header>
                        <p className="fi-coach-note">Showcase mode — this message is <strong>not sent</strong>. Logging it records that this driver reached the step.</p>
                        {!email.to.length && <p className="fi-coach-warn">No email address on file for this driver (their MyGeotab user name is not an email address), so there is nobody to address this to.</p>}
                        {open.level >= 2 && !open.supervisor.emails.length && (
                            <p className="fi-coach-warn">This driver has reached the supervisor number ({open.escalateAt}), but no supervisor email is set{open.division ? ` for ${open.division.name}` : ""}. Only the driver warning can be logged until one is added{onOpenSettings ? <> — <button className="fi-linkbtn fi-linkbtn--blue" onClick={() => onOpenSettings("coaching")}>add it in Settings</button></> : null}.</p>
                        )}
                        <table className="fi-coach-fields">
                            <tbody>
                                <tr><th>To</th><td>{email.to.join(", ") || "—"}</td></tr>
                                {open.stepLevel >= 2 && <tr><th>Cc</th><td>{email.cc.join(", ")} <span className="fi-muted">· supervisor{open.division ? `, ${open.division.name}` : ""}</span></td></tr>}
                                <tr><th>Subject</th><td>{email.subject}</td></tr>
                            </tbody>
                        </table>
                        <div className="fi-actions fi-coach-actions">
                            <Button type="primary" onClick={doLog} disabled={busy || alreadyLogged || !email.to.length}>{alreadyLogged ? "Already logged" : busy ? "Logging…" : "Log as sent (demo)"}</Button>
                            <Button type="secondary" onClick={copy}>Copy email text</Button>
                        </div>
                        <pre className="fi-coach-body">{email.body}</pre>
                        {open.status.records.length > 0 && (
                            <div className="fi-coach-history">
                                <h4>Logged for this driver, rule and week</h4>
                                <ul>{open.status.records.map(r => <li key={`${r.level}|${r.loggedAt}`}>{stepText(r.level)} — {when(r.loggedAt)}{r.loggedBy ? ` by ${r.loggedBy}` : ""} · {r.count} events at the time · {r.mode === "demo" ? "demo, not emailed" : r.mode}</li>)}</ul>
                            </div>
                        )}
                    </aside>
                </div>
            )}
        </div>
    );
}
