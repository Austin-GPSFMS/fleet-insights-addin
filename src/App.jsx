import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@geotab/zenith/dist/button/button";
import { Banner } from "@geotab/zenith/dist/banner/banner";
import { Waiting } from "@geotab/zenith/dist/waiting/waiting";
import { EmptyState } from "@geotab/zenith/dist/emptyState/emptyState";
import { buildPeriods, buildRangePeriods, aggregate, buildGroupTree, scorableDevices, profileKeyFor, ROOT_GROUP_ID, normalizeConfig, canConfigure } from "./model.js";
import { loadReferenceData, loadExceptions, loadTrips, loadConfig, saveConfig, loadHidden, saveHidden, dismissException, friendlyError, loadCoachingLog, addCoachingRecord, loadUserNames } from "./api.js";
import { Dashboard, periodLabel } from "./components/Dashboard.jsx";
import { Settings } from "./components/Settings.jsx";
import { Coaching } from "./components/Coaching.jsx";

export default function App({ api, groupFilter, focusNonce }) {
    const [session, setSession] = useState(null);
    const [config, setConfig] = useState(null);
    const [configMeta, setConfigMeta] = useState({ recordId: null, source: "default", serverOk: true });
    const [hidden, setHidden] = useState({ recordId: null, ids: [] });
    const [coachLog, setCoachLog] = useState([]);   // coaching records, newest first
    const [refData, setRefData] = useState(null);
    const [raw, setRaw] = useState(null);          // { exceptions, trips }
    const [view, setView] = useState("dashboard");
    const [nodeId, setNodeId] = useState(null);
    const [tab, setTab] = useState("groups");   // lives here so it survives a date-range reload
    const [loading, setLoading] = useState(false);
    const [progress, setProgress] = useState("");
    const [error, setError] = useState(null);
    const [saving, setSaving] = useState(false);
    const [saveInfo, setSaveInfo] = useState(null);
    const [asOf, setAsOf] = useState(null);
    const [toast, setToast] = useState(null);
    // Custom date range ({from, to} as YYYY-MM-DD) — a view choice, not saved. null = the regular trend.
    const [range, setRange] = useState(null);
    const [settingsSection, setSettingsSection] = useState(null);
    // View choices of a user who cannot see the whole company (Report-by, vehicles outside it).
    // They apply to that user's screen only and are never written to the shared settings.
    const [localView, setLocalView] = useState(null);
    const runId = useRef(0);
    // Fetched data per window, so switching between the trend and a date range (or back) is instant.
    const cache = useRef(new Map());

    const notify = useCallback((text, tone = "info") => {
        setToast({ text, tone });
        setTimeout(() => setToast(t => (t && t.text === text ? null : t)), 5000);
    }, []);

    const groupKey = JSON.stringify((groupFilter || []).map(g => g.id).sort());

    /* ---- session + config + hidden list ---- */
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const sess = await new Promise(res => api.getSession(s => res(s)));
                if (cancelled) return;
                setSession(sess);
                const [cfg, hid, coach] = await Promise.all([loadConfig(api, sess.database), loadHidden(api, sess.database), loadCoachingLog(api, sess.database)]);
                if (cancelled) return;
                setCoachLog(coach);
                setConfig(cfg.config);
                setConfigMeta({ recordId: cfg.recordId, source: cfg.source, serverOk: cfg.serverOk });
                setHidden(hid);
                if (!cfg.config.rules.length) setView("settings");
            } catch (e) {
                if (!cancelled) setError(friendlyError(e));
            }
        })();
        return () => { cancelled = true; };
    }, [api]);

    /* ---- reference data (re-read when the group filter changes) ---- */
    useEffect(() => {
        let cancelled = false;
        setRefData(null);
        (async () => {
            try {
                setProgress("Loading vehicles, groups and rules…");
                const ref = await loadReferenceData(api, groupFilter);
                if (cancelled) return;
                const tree = buildGroupTree(ref.groups);
                setRefData({
                    ...ref, tree,
                    devicesById: new Map(ref.devices.map(d => [d.id, d])),
                    driversById: new Map(ref.drivers.map(d => [d.id, d]))
                });
                const single = groupFilter && groupFilter.length === 1 ? groupFilter[0].id : ROOT_GROUP_ID;
                setNodeId(single !== ROOT_GROUP_ID && tree.byId.has(single) ? single : null); // null → Dashboard picks the home node
            } catch (e) {
                if (!cancelled) setError(friendlyError(e));
            } finally {
                if (!cancelled) setProgress("");
            }
        })();
        return () => { cancelled = true; };
    }, [api, groupKey, focusNonce]); // eslint-disable-line react-hooks/exhaustive-deps

    // A user whose data access is limited to some groups: the server does not give them the company group.
    const restricted = !!(refData && refData.tree.restricted);
    // Who may change the shared settings: the administrators list when it has entries, otherwise
    // anyone who can see the whole company.
    const allowed = canConfigure(config, session && session.userName, restricted);
    // Quick changes on the dashboard (Report by, vehicles outside it) are saved for everyone only by
    // an administrator who sees the whole company; for anyone else they change this view alone.
    const sharedChanges = allowed && !restricted;
    const effConfig = useMemo(() => (config && !sharedChanges && localView ? normalizeConfig({ ...config, ...localView }) : config), [config, sharedChanges, localView]);

    /* ---- scorable devices (excluded types / groups removed) ---- */
    const scopedRef = useMemo(() => {
        if (!refData || !config) return null;
        const devices = scorableDevices(refData.devices, config, refData.tree);
        return { ...refData, devices, allDevices: refData.devices, devicesById: new Map(devices.map(d => [d.id, d])) };
    }, [refData, config]);

    /* ---- events + trips ---- */
    // Calendar-aligned: completed weeks/months never shift; only the last ("to date") period grows.
    const periods = useMemo(() => {
        if (!effConfig) return [];
        if (range) {
            const from = new Date(`${range.from}T00:00:00`), to = new Date(`${range.to}T00:00:00`);
            const days = Math.round((to - from) / 86400000) + 1;
            // Comparing with the period before doubles the fetch — only do it for ranges up to a month.
            const p = buildRangePeriods(from, to, days <= 31);
            if (p.length) return p;
        }
        return buildPeriods(new Date(), effConfig.period, effConfig.periods, effConfig.weekStart);
    }, [effConfig, range]);

    const configKey = effConfig ? JSON.stringify([effConfig.rules.map(r => r.id), periods.length ? periods[0].start : 0, periods.length ? periods[periods.length - 1].end : 0, groupKey]) : "";

    const refresh = useCallback(async (force = false) => {
        if (!config || !refData || !config.rules.length || !periods.length) return;
        const myRun = ++runId.current;
        const key = configKey;
        const cached = !force && cache.current.get(key);
        const hit = cached && Date.now() - cached.asOf.getTime() < 15 * 60 * 1000 ? cached : null;   // reuse for 15 minutes
        if (hit) { setRaw({ key, exceptions: hit.exceptions, trips: hit.trips }); setAsOf(hit.asOf); setLoading(false); setProgress(""); return; }
        setLoading(true);
        setError(null);
        try {
            const from = periods[0].start, to = periods[periods.length - 1].end;
            const onProgress = (what, done, total) => { if (runId.current === myRun) setProgress(`${what}: ${done}/${total} windows`); };
            const [exceptions, trips] = await Promise.all([
                loadExceptions(api, { ruleIds: config.rules.map(r => r.id), from, to, groupFilter, onProgress }),
                loadTrips(api, { from, to, groupFilter, deviceCount: refData.devices.length, onProgress })
            ]);
            if (runId.current !== myRun) return;
            const now = new Date();
            cache.current.set(key, { exceptions, trips, asOf: now });
            while (cache.current.size > 4) cache.current.delete(cache.current.keys().next().value);
            setRaw({ key, exceptions, trips });
            setAsOf(now);
        } catch (e) {
            if (runId.current === myRun) setError(friendlyError(e));
        } finally {
            if (runId.current === myRun) { setLoading(false); setProgress(""); }
        }
    }, [api, config, refData, periods, groupFilter, configKey]);

    useEffect(() => { refresh(); }, [configKey, refData]); // eslint-disable-line react-hooks/exhaustive-deps

    /* ---- derived: aggregate (cheap; re-runs when weights, hidden list or raw data change) ---- */
    const data = useMemo(() => {
        // Only use data that was fetched for the window currently on screen.
        if (!raw || raw.key !== configKey || !scopedRef || !effConfig) return null;
        const hiddenIds = new Set(hidden.ids.map(h => h.id));
        const exceptions = hiddenIds.size ? raw.exceptions.filter(e => !hiddenIds.has(e.id)) : raw.exceptions;
        const deviceIds = new Set(scopedRef.devices.map(d => d.id));
        // Which weight profile each vehicle is scored with (its division's, when one is set up).
        const profileOf = (effConfig.profiles || []).length
            ? new Map(scopedRef.devices.map(d => [d.id, profileKeyFor(d.groups, effConfig, scopedRef.tree)]))
            : null;
        const agg = aggregate({ periods, config: effConfig, exceptions, trips: raw.trips, deviceIds, profileOf });
        return { ...agg, exceptions, trips: raw.trips };
    }, [raw, configKey, scopedRef, effConfig, periods, hidden]);

    /* ---- dismiss ---- */
    const onDismiss = useCallback(async event => {
        try {
            const r = await dismissException(api, event);
            if (r.mode === "api") {
                setRaw(prev => prev ? { ...prev, exceptions: prev.exceptions.filter(e => e.id !== event.id) } : prev);
                for (const entry of cache.current.values()) entry.exceptions = entry.exceptions.filter(e => e.id !== event.id);
                notify("Event dismissed in MyGeotab and removed from the score.");
            } else {
                const next = { ...hidden, ids: [{ id: event.id, at: Date.now() }, ...hidden.ids.filter(h => h.id !== event.id)] };
                const saved = await saveHidden(api, session.database, next.ids, hidden.recordId);
                setHidden({ recordId: saved.recordId, ids: next.ids });
                notify(`${r.reason} Hidden from Fleet Insights scoring only${saved.persisted === "browser" ? " (this browser)" : ""}.`, "warn");
            }
        } catch (e) {
            notify(`Could not dismiss: ${friendlyError(e)}`, "warn");
        }
    }, [api, hidden, session, notify]);

    const onClearHidden = useCallback(async () => {
        const saved = await saveHidden(api, session.database, [], hidden.recordId);
        setHidden({ recordId: saved.recordId, ids: [] });
        notify("All locally hidden events restored.");
    }, [api, session, hidden, notify]);

    /* ---- quick change of the display group from the dashboard (saved like any setting) ---- */
    const onSetDisplayGroup = useCallback(async id => {
        if (!config || !session) return;
        if (!sharedChanges) {
            // Shared settings belong to the administrators; this only changes this user's view.
            setLocalView({ displayGroupId: id || null, includeOutside: null });
            setNodeId(null);
            const nm = id && refData.tree.byId.get(id) ? refData.tree.byId.get(id).name : null;
            notify(nm ? `Reporting by ${nm} — for your view only.` : `Reporting by all ${restricted ? "your " : ""}groups — for your view only.`);
            return;
        }
        const clean = normalizeConfig({ ...config, displayGroupId: id || null, includeOutside: null });
        setConfig(clean);
        setNodeId(null);
        const r = await saveConfig(api, session.database, clean, configMeta.recordId);
        setConfigMeta(m => ({ ...m, recordId: r.recordId, source: r.persisted }));
        const name = id && refData && refData.tree.byId.get(id) ? refData.tree.byId.get(id).name : null;
        notify(name ? `Reporting by ${name} — saved for this database.` : "Reporting by all groups.");
    }, [api, config, session, configMeta.recordId, refData, notify, restricted, sharedChanges]);

    const onSetIncludeOutside = useCallback(async value => {
        if (!config || !session) return;
        if (!sharedChanges) { setLocalView(v => ({ ...(v || {}), includeOutside: value })); setNodeId(null); return; }
        const clean = normalizeConfig({ ...config, includeOutside: value });
        setConfig(clean);
        setNodeId(null);
        const r = await saveConfig(api, session.database, clean, configMeta.recordId);
        setConfigMeta(m => ({ ...m, recordId: r.recordId, source: r.persisted }));
    }, [api, config, session, configMeta.recordId, sharedChanges]);

    /* ---- coaching: keep a record of a step (showcase mode — nothing is emailed) ---- */
    const onLogCoaching = useCallback(async record => {
        if (!session) return;
        const r = await addCoachingRecord(api, session.database, record);
        setCoachLog(prev => [r.record, ...prev]);
        notify(r.persisted === "database"
            ? "Logged in the coaching record (demo — nothing was emailed)."
            : `The database did not accept the record (${r.error}); it is kept in this browser only.`, r.persisted === "database" ? "info" : "warn");
    }, [api, session, notify]);

    // User names in this database, fetched the first time Settings opens — only used to warn when a
    // name typed into the administrators list matches nobody.
    const [knownUsers, setKnownUsers] = useState(null);
    useEffect(() => {
        if (view !== "settings" || knownUsers) return;
        let cancelled = false;
        loadUserNames(api).then(list => { if (!cancelled) setKnownUsers(list); }).catch(() => { if (!cancelled) setKnownUsers([]); });
        return () => { cancelled = true; };
    }, [view, api]); // eslint-disable-line react-hooks/exhaustive-deps

    // Settings returns to whichever view it was opened from (Scores or Coaching).
    const [returnView, setReturnView] = useState("dashboard");
    const openSettings = useCallback(section => {
        setSaveInfo(null); setSettingsSection(section || null);
        setReturnView(view === "coaching" ? "coaching" : "dashboard");
        setView("settings");
    }, [view]);

    /* ---- settings save ---- */
    const onSave = async clean => {
        setSaving(true);
        setSaveInfo(null);
        try {
            const r = await saveConfig(api, session.database, clean, configMeta.recordId);
            setConfig(normalizeConfig(clean));
            setConfigMeta(m => ({ ...m, recordId: r.recordId, source: r.persisted }));
            if (r.persisted === "browser") {
                setSaveInfo({ type: "warning", text: `Saved in this browser only — the database rejected the write (${r.error}). Users need the AddInData clearance for shared settings.` });
            } else {
                setView(returnView);
            }
        } catch (e) {
            setSaveInfo({ type: "error", text: friendlyError(e) });
        } finally {
            setSaving(false);
        }
    };

    /* ---- render ---- */
    const rangeText = periods.length
        ? `${new Date(periods[0].start).toLocaleDateString()} – ${new Date(periods[periods.length - 1].end).toLocaleDateString()}`
        : "";

    return (
        <div className="fi-root">
            <header className="fi-header">
                <div>
                    <h2 className="fi-title">Fleet Insights <span className="fi-byline">by GPSFMS</span></h2>
                    <div className="fi-sub">
                        {effConfig && (range && periods.length && periods[periods.length - 1].custom
                            ? <span>Custom date range · {periods[periods.length - 1].label}</span>
                            : <span>{effConfig.periods} × {periodLabel(effConfig)} · {rangeText}</span>)}
                        {asOf && <span className="fi-muted"> · updated {asOf.toLocaleTimeString()}</span>}
                        {configMeta.source === "browser" && <span className="fi-muted"> · settings saved in this browser only</span>}
                        {hidden.ids.length > 0 && <span className="fi-muted"> · {hidden.ids.length} event{hidden.ids.length === 1 ? "" : "s"} hidden locally</span>}
                    </div>
                </div>
                <div className="fi-actions">
                    {view !== "settings" && config && config.rules.length > 0 && (
                        <div className="fi-tabs fi-viewtabs" role="tablist" aria-label="View">
                            <button role="tab" aria-selected={view === "dashboard"} className={`fi-tab ${view === "dashboard" ? "fi-tab--on" : ""}`} onClick={() => setView("dashboard")}>Scores</button>
                            <button role="tab" aria-selected={view === "coaching"} className={`fi-tab ${view === "coaching" ? "fi-tab--on" : ""}`} onClick={() => { setRange(null); setView("coaching"); }}>Coaching</button>
                        </div>
                    )}
                    {view !== "settings" && <Button type="secondary" onClick={() => refresh(true)} disabled={loading || !config || !config.rules.length}>Refresh</Button>}
                    {view !== "settings" && allowed
                        ? <Button type="primary" onClick={() => openSettings(null)} disabled={!config || !refData}>Settings</Button>
                        : null}
                </div>
            </header>

            {error && <Banner type="error" header="Something went wrong" multiline onClose={() => setError(null)}>{error}</Banner>}
            {!configMeta.serverOk && view === "dashboard" && (
                <Banner type="info">Shared settings could not be read from the database; using {configMeta.source} settings.</Banner>
            )}

            {(!config || !refData) && !error && <Waiting isLoading description={progress || "Loading…"} />}

            {config && refData && view === "settings" && !allowed && (
                <EmptyState description="Fleet Insights has not been set up for this database yet. An administrator of the add-in needs to open it once and choose the rules to track." />
            )}

            {config && refData && view === "settings" && allowed && (
                <Settings currentUser={session ? session.userName || "" : ""} knownUsers={knownUsers} config={config} rules={refData.rules} devices={refData.devices} groups={refData.groups} tree={refData.tree}
                          onSave={onSave} saving={saving} saveInfo={saveInfo} focusSection={settingsSection}
                          hiddenCount={hidden.ids.length} onClearHidden={onClearHidden}
                          onCancel={() => { if (config.rules.length) setView(returnView); }} />
            )}

            {config && scopedRef && view === "dashboard" && (
                config.rules.length === 0
                    ? <EmptyState description={!allowed
                        ? "Fleet Insights has not been set up for this database yet. An administrator of the add-in needs to open it once and choose the rules to track."
                        : "No rules are being tracked yet. Open Settings to choose the exception rules and their weights."} />
                    : !data
                        ? (error ? null : <Waiting isLoading description={progress || "Loading events and trips…"} />)
                        : data
                            ? <>
                                {loading && <div className="fi-progress">{progress || "Refreshing…"}</div>}
                                <Dashboard config={effConfig} periods={periods} refData={scopedRef} data={data} onSetDisplayGroup={onSetDisplayGroup}
                                           range={range} onSetRange={setRange} onOpenSettings={allowed ? openSettings : null} onSetIncludeOutside={onSetIncludeOutside}
                                           tab={tab} setTab={setTab}
                                           nodeId={nodeId} setNodeId={setNodeId} session={session} onDismiss={onDismiss} notify={notify} />
                              </>
                            : null
            )}

            {config && scopedRef && view === "coaching" && (
                !data || range
                    ? (error ? null : <Waiting isLoading description={progress || "Loading events…"} />)
                    : <>
                        {loading && <div className="fi-progress">{progress || "Refreshing…"}</div>}
                        <Coaching config={effConfig} refData={scopedRef} data={data} loadedFrom={periods.length ? periods[0].start : Date.now()} session={session}
                                  log={coachLog} onLog={onLogCoaching} notify={notify} onOpenSettings={allowed ? openSettings : null} />
                      </>
            )}

            {toast && <div className={`fi-toast ${toast.tone === "warn" ? "fi-toast--warn" : ""}`} role="status">{toast.text}</div>}
        </div>
    );
}

