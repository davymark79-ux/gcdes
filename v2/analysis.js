// GCDES v2 — analysis core. Pure functions: game data + recordings in, numbers out.
// No DOM access here, so this file can be tested on its own.
(function (root) {
  'use strict';

  const OWN_ACCOUNT = 'DavyMark2';
  const BUSY = new Set([3, 4, 5, 7, 8]);      // responding, on scene, request, transporting, at hospital
  const FREE = new Set([1, 2]);               // on the air / in quarters

  const VEHICLE_TYPES = {
    0: 'Engine', 2: 'Ladder', 3: 'Battalion Chief', 4: 'Rescue', 5: 'ALS', 6: 'Mask Services',
    7: 'Tanker', 8: 'Utility', 9: 'HazMat', 10: 'Patrol', 11: 'Medical Helo', 12: 'Mobile Command', 20: 'Mass Casualty Unit', 59: 'EMS Ops Support (LSU)',
    15: 'Fly-Car', 16: 'Armored Vehicle', 17: 'ARFF', 18: 'Squad', 19: 'K9', 21: 'Heavy Rescue',
    22: 'Light Boat', 23: 'Motorcycle', 24: 'Fire Boat', 26: 'ESU Truck', 27: 'BLS', 28: 'EMS Rescue',
    29: 'EMS Chief', 31: 'Brush', 47: 'Police Sgt', 50: 'EMS HazMat', 55: 'Patrol Boat',
    56: 'Game Warden', 60: 'EMS Mobile Command', 62: 'Fire Investigator', 63: 'Fire Prevention',
    64: 'Foam', 80: 'ARFF', 83: 'Riot Van', 84: 'Riot Bus', 85: 'Riot Trailer', 87: 'Prisoner Van',
    88: 'ATV Trailer', 89: 'Police Mobile Command', 90: 'Tactical Rescue', 101: 'Traffic Control',
    105: 'Wrecker', 106: 'Flatbed', 109: 'CCTU', 113: 'Rotator', 116: 'Equipment Trailer',
    121: 'Snow Trailer', 122: 'Mtn ATV', 123: 'Mtn ATV Trailer', 124: 'Mtn Dog Unit', 125: 'Mtn Rescue'
  };
  const BUILDING_TYPES = {
    0: 'Fire Station', 1: 'Dispatch Center', 2: 'Hospital', 3: 'EMS Station', 5: 'Police Precinct',
    6: 'Helo Base', 11: 'Marine Station', 14: 'Clinic', 27: 'Tow Station', 28: 'Mountain Rescue'
  };

  const EMS_BUTTONS = new Set(['ALS', 'BLS', 'BLS + Flycar', 'Fly-Car', 'Critical Care', 'EMS Chief', 'EMS Mobile Command', 'EMS Rescue', 'Medical Helo']);
  const P = t => new Date(t).getTime();
  const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };

  // Vehicle group: type name, with spares split out from front-line engines
  function vehicleGroup(v) {
    if (!v) return 'Unknown';
    const base = VEHICLE_TYPES[v.vehicle_type] || ('Type ' + v.vehicle_type);
    return (v.vehicle_type_caption === 'Spare') ? base + ' (spare)' : base;
  }

  // ---------- merging recordings ----------
  // Several exports overlap (each export contains everything recorded so far). Merge them.
  function mergeRecordings(recs) {
    const calls = {}; const status = new Map(); const polls = new Set(); const speed = new Map();
    recs.forEach(r => {
      (r.calls || []).forEach(c => {
        const cur = calls[c.id];
        if (!cur) { calls[c.id] = JSON.parse(JSON.stringify(c)); return; }
        const seen = new Set(cur.snapshots.map(s => s.t + '|' + s.phase));
        c.snapshots.forEach(s => { if (!seen.has(s.t + '|' + s.phase)) cur.snapshots.push(s); });
        cur.snapshots.sort((a, b) => P(a.t) - P(b.t));
      });
      (r.statusLog || []).forEach(e => status.set(e.join('|'), e));
      (r.polls || []).forEach(t => polls.add(t));
      (r.speedLog || []).forEach(e => speed.set(e.join('|'), e));
    });
    const byTime = (a, b) => P(a[0]) - P(b[0]);
    return {
      calls: Object.values(calls).sort((a, b) => P(a.created) - P(b.created)),
      statusLog: [...status.values()].sort(byTime),
      polls: [...polls].sort((a, b) => P(a) - P(b)),
      speedLog: [...speed.values()].sort(byTime)
    };
  }

  // ---------- speed ----------
  function speedAt(speedLog, t) {
    let s = null; const tt = P(t);
    for (const [when, v] of speedLog) { if (P(when) <= tt) s = v; else break; }
    return s;
  }

  // ---------- per-call reading ----------
  // The "clean" reading = button ETAs when the call was first seen, before any of our units were on it.
  function cleanReading(call) {
    const snaps = call.snapshots || [];
    const hasEta = s => s && Object.values(s.buttons || {}).some(b => b.eta != null);
    // Buttons fill in one at a time, so an early snapshot can show "none" for a unit that is free.
    // Take the pre-dispatch snapshot with the most ETAs, then fill remaining gaps from the dispatch snapshot.
    const filled = x => Object.values(x.buttons || {}).filter(b => b.eta != null).length;
    const pre = snaps.filter(x => x.etaReady !== false && x.phase !== 'dispatch' && !(x.units || []).length && hasEta(x));
    const disp = snaps.find(x => x.phase === 'dispatch' && hasEta(x));
    let s = pre.reduce((best, x) => (!best || filled(x) > filled(best)) ? x : best, null);
    if (!s) return disp || null;
    if (disp) {
      const buttons = Object.assign({}, s.buttons);
      for (const k in buttons) if (buttons[k].eta == null && disp.buttons && disp.buttons[k] && disp.buttons[k].eta != null) buttons[k] = disp.buttons[k];
      s = Object.assign({}, s, { buttons });
    }
    return s;
  }

  function guardMissionIds(missions) {
    const ids = new Set();
    (missions || []).forEach(m => { if (m.additional && (m.additional.guard_mission || m.additional.duration)) ids.add(String(m.id)); });
    return ids;
  }

  function analyzeCalls(rec, ctx) {
    const guard = guardMissionIds(ctx.missions);
    // Mountain rescue missions only accept ALS (or a helicopter) for patients, whatever the code
    // Patient transfers / interfacility transports (codes ending in T) are run by Critical Care units, not ALS or BLS
    const transferIds = new Set((ctx.missions || []).filter(m => { const c = (m.additional || {}).patient_us_code_possible || []; return c.length && c.every(x => /T$/.test(x)); }).map(m => String(m.id)));
    const mountain = new Set((ctx.missions || []).filter(m => (m.mission_categories || []).includes('mountain') || (m.prerequisites || {}).main_building === 28).map(m => String(m.id)));
    return rec.calls.map(c => {
      const clean = cleanReading(c);
      const units = new Map();
      (c.snapshots || []).forEach(s => (s.units || []).forEach(u => { if (u.vehicleId) units.set(u.vehicleId, u); }));
      const mutual = [...units.values()].filter(u => u.mutualAid || (u.owner && u.owner !== OWN_ACCOUNT));
      const patients = (c.snapshots.find(s => (s.patients || []).length) || { patients: [] }).patients;
      const lastMissing = [...c.snapshots].reverse().find(s => s.missing);
      const etaMap = clean ? Object.fromEntries(Object.entries(clean.buttons).map(([k, b]) => [k, b.eta])) : null;
      // EMS-only calls (patient transfers): every fire and police button is unavailable by design
      const emsOnly = !!etaMap && ['1 Engine', '1 Truck', '1 Patrol Car'].every(k => etaMap[k] == null) && ('ALS' in etaMap || 'BLS' in etaMap) && (etaMap.ALS != null || etaMap.BLS != null);
      return {
        id: c.id, title: c.title, emsOnly, address: c.address || '', lat: c.lat, lon: c.lon,
        created: c.created, missionType: c.missionType, generatedBy: c.generatedBy,
        speed: speedAt(rec.speedLog, c.created),
        guard: guard.has(String(c.missionType)),
        eta: etaMap,
        state: clean ? Object.fromEntries(Object.entries(clean.buttons).map(([k, b]) => [k, b.state])) : null,
        nearby: (c.snapshots.find(s => (s.nearby || []).length) || {}).nearby || [],
        units: [...units.values()], mutualAid: mutual,
        patients, mountain: mountain.has(String(c.missionType)), transfer: transferIds.has(String(c.missionType)),
        als: transferIds.has(String(c.missionType)) ? 0 : mountain.has(String(c.missionType)) ? patients.length : patients.filter(p => p.tier === 'ALS').length,
        bls: transferIds.has(String(c.missionType)) || mountain.has(String(c.missionType)) ? 0 : patients.filter(p => p.tier === 'BLS').length,
        missing: lastMissing ? lastMissing.missing : ''
      };
    });
  }

  // ---------- first-due stats ----------
  function firstDueStats(calls, buttons) {
    const out = {};
    buttons.forEach(k => {
      const vals = []; let none = 0, n = 0;
      calls.forEach(c => {
        if (c.guard || !c.eta || !(k in c.eta)) return;
        if (c.emsOnly && !EMS_BUTTONS.has(k)) return;
        if (c.transfer && k !== 'Critical Care') return;
        n++;
        const e = c.eta[k];
        if (e == null) none++; else vals.push(e);
      });
      out[k] = { n, none, median: median(vals), p90: pct(vals, 0.9), max: vals.length ? Math.max(...vals) : null, values: vals };
    });
    return out;
  }

  // ---------- status log: coverage windows, busy, response, peaks ----------
  // Polling gaps (sleeping PC, frozen tab) make busy time unknowable; treat gaps > 3 min as breaks.
  function coverageWindows(polls, gapMs = 180000) {
    const w = []; let start = null, prev = null;
    polls.map(P).forEach(t => {
      if (start == null) { start = prev = t; return; }
      if (t - prev > gapMs) { w.push([start, prev]); start = t; }
      prev = t;
    });
    if (start != null) w.push([start, prev]);
    return w;
  }
  const inWindows = (w, a, b) => w.some(([s, e]) => a >= s && b <= e);

  function statusAnalysis(rec, vehiclesById) {
    const windows = coverageWindows(rec.polls);
    const state = new Map();           // id -> {fms, since}
    const episodes = [];               // {id, start, end, minutes}
    const responses = [];              // {id, minutes}
    const t3 = new Map(), busyStart = new Map();
    // concurrency per group: track timeline
    const busyNow = new Map();         // group -> count
    const peak = {};                   // group -> {max, at}
    const bump = (g, d, t) => {
      const v = (busyNow.get(g) || 0) + d; busyNow.set(g, v);
      if (!inWindows(windows, t, t)) return;            // only count peaks while the recorder was watching
      if (!peak[g] || v > peak[g].max) peak[g] = { max: v, at: t };
    };
    rec.statusLog.forEach(([when, id, fms]) => {
      const t = P(when); const v = vehiclesById.get(id); const g = vehicleGroup(v);
      const prev = state.get(id);
      const wasBusy = prev && BUSY.has(prev.fms), isBusy = BUSY.has(fms);
      if (prev && !wasBusy && isBusy) busyStart.set(id, t);
      if (prev && wasBusy && FREE.has(fms) && busyStart.has(id)) {
        const s = busyStart.get(id); busyStart.delete(id);
        if (inWindows(windows, s, t)) episodes.push({ id, start: s, end: t, minutes: (t - s) / 60000 });
      }
      if (fms === 3) t3.set(id, t);
      if (fms === 4 && t3.has(id)) {
        const s = t3.get(id); t3.delete(id);
        if (inWindows(windows, s, t)) responses.push({ id, minutes: (t - s) / 60000 });
      }
      if (prev) { if (!wasBusy && isBusy) bump(g, +1, t); else if (wasBusy && !isBusy) bump(g, -1, t); }
      else if (isBusy) bump(g, +1, t);
      state.set(id, { fms, since: t });
    });
    return { windows, episodes, responses, peak, finalState: state };
  }

  // Tag each busy stretch with the call it served: 'detail' (timed drills/events), 'emergency', or 'unknown'
  function tagEpisodes(episodes, rec, calls) {
    const guardById = new Map(calls.map(c => [c.id, c.guard]));
    const seen = new Map();   // vehicleId -> [{t, callId}]
    const add = (id, t, callId) => { if (!id) return; if (!seen.has(id)) seen.set(id, []); seen.get(id).push({ t, callId }); };
    rec.calls.forEach(c => (c.snapshots || []).forEach(s => {
      const t = P(s.t);
      (s.units || []).forEach(u => add(u.vehicleId, t, c.id));
      (s.sent || []).forEach(r => add(r.id, t, c.id));
    }));
    return episodes.map(e => {
      const hits = (seen.get(e.id) || []).filter(h => h.t >= e.start - 180000 && h.t <= e.end);
      const callId = hits.length ? hits[0].callId : null;
      return Object.assign({}, e, { callId, kind: callId == null ? 'unknown' : guardById.get(callId) ? 'detail' : 'emergency' });
    });
  }

  function groupStats(items, vehiclesById, field) {
    const g = {};
    items.forEach(it => { const k = vehicleGroup(vehiclesById.get(it.id)); (g[k] = g[k] || []).push(it[field]); });
    return Object.entries(g).map(([k, a]) => ({ group: k, n: a.length, median: median(a), p90: pct(a, 0.9), max: Math.max(...a), total: a.reduce((x, y) => x + y, 0) }))
      .sort((a, b) => b.n - a.n);
  }

  function fleetCounts(vehicles) {
    const c = {}; vehicles.forEach(v => { const k = vehicleGroup(v); c[k] = (c[k] || 0) + 1; }); return c;
  }

  // ---------- readiness ----------
  function readiness(buildings, vehicles) {
    const bById = new Map(buildings.map(b => [b.id, b]));
    const name = v => v.caption;
    const station = v => (bById.get(v.building_id) || {}).caption || '';
    return {
      outOfService: vehicles.filter(v => v.fms_real === 6).map(v => ({ id: v.id, building: v.building_id, unit: name(v), station: station(v), group: vehicleGroup(v) })),
      shortStaffed: vehicles.filter(v => v.max_personnel_override && (v.assigned_personnel_count || 0) < v.max_personnel_override)
        .map(v => ({ id: v.id, building: v.building_id, unit: name(v), station: station(v), group: vehicleGroup(v), have: v.assigned_personnel_count == null ? null : v.assigned_personnel_count, need: v.max_personnel_override })),
      extensionsOff: buildings.flatMap(b => (b.extensions || []).filter(e => !e.enabled).map(e => ({ station: b.caption, extension: e.caption }))),
      missingCustomType: vehicles.filter(v => ([5, 27, 50].includes(v.vehicle_type)) && !['ALS', 'BLS'].includes(v.vehicle_type_caption))
        .map(v => ({ unit: name(v), station: station(v), group: vehicleGroup(v) })),
      buildingsOff: buildings.filter(b => b.enabled === false).map(b => ({ station: b.caption, type: BUILDING_TYPES[b.building_type] || b.building_type }))
    };
  }

  // ---------- EMS availability ----------
  // Tier of an EMS unit. BLS + Fly-Car together can take an ALS patient.
  // Christopher's response buttons pick ambulances by his custom vehicle types ("ALS" / "BLS"),
  // so an ambulance without its custom type is never sent by the buttons.
  function emsTier(v) {
    if (!v) return null;
    const t = v.vehicle_type, cap = v.vehicle_type_caption || '';
    if (t === 5) return cap === 'ALS' ? 'ALS' : null;
    if (t === 28) return 'ALS';                       // CCTU (109) left out: interfacility only
    if (t === 27) return cap === 'BLS' ? 'BLS' : null;
    if (t === 50) return cap === 'BLS' ? 'BLS' : cap === 'ALS' ? 'ALS' : null;
    if (t === 15) return 'FLY';
    return null;
  }

  // Free EMS units at every recorder poll (status 1 or 2 = available).
  function emsTimeline(rec, vehicles) {
    // A unit without a full crew can't respond, even if the game lists it as available
    const crewed = v => !(v.max_personnel_override && (v.assigned_personnel_count || 0) < v.max_personnel_override);
    const excluded = vehicles.filter(v => emsTier(v) && !crewed(v)).map(v => v.caption);
    const vById = new Map(vehicles.filter(crewed).map(v => [v.id, v]));
    const fleet = { ALS: 0, BLS: 0, FLY: 0 };
    vById.forEach(v => { const k = emsTier(v); if (k) fleet[k]++; });
    const windows = coverageWindows(rec.polls);
    const state = new Map();
    const log = rec.statusLog; let i = 0;
    const points = [];
    rec.polls.map(P).forEach(t => {
      while (i < log.length && P(log[i][0]) <= t + 1000) { state.set(log[i][1], log[i][2]); i++; }
      const free = { ALS: 0, BLS: 0, FLY: 0 };
      state.forEach((fms, id) => { const k = emsTier(vById.get(id)); if (k && FREE.has(fms)) free[k]++; });
      points.push({ t, ALS: free.ALS, BLS: free.BLS, FLY: free.FLY, capable: free.ALS + Math.min(free.BLS, free.FLY) });
    });
    // stretches with no ALS-capable response (or no BLS-capable: BLS or ALS)
    const stretches = (test) => {
      const out = []; let s = null, prev = null;
      points.forEach(p => {
        const inWin = windows.some(([a, b]) => p.t >= a && p.t <= b);
        const contiguous = prev && (p.t - prev.t) <= 180000;
        if (test(p) && inWin) { if (s == null || !contiguous) { if (s != null) out.push([s, prev.t]); s = p.t; } }
        else if (s != null) { out.push([s, prev.t]); s = null; }
        prev = p;
      });
      if (s != null) out.push([s, prev.t]);
      return out;
    };
    return {
      fleet, windows, points, excluded,
      noALS: stretches(p => p.capable === 0),
      noBLS: stretches(p => p.BLS + p.ALS === 0)
    };
  }

  // Calls big enough to drain the county
  function majorIncidents(calls, timeline, minUnits = 20, minPatients = 10) {
    return calls.filter(c => c.units.length >= minUnits || c.patients.length >= minPatients).map(c => {
      const start = P(c.created), end = start + 3 * 3600000;
      const overlap = list => list.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, end) - Math.max(a, start)), 0) / 60000;
      const pts = timeline.points.filter(p => p.t >= start && p.t <= end);
      return {
        id: c.id, title: c.title, address: c.address, created: c.created, units: c.units.length,
        patients: c.patients.length, als: c.als, bls: c.bls,
        noAlsMin: overlap(timeline.noALS), noBlsMin: overlap(timeline.noBLS),
        lowestCapable: pts.length ? Math.min(...pts.map(p => p.capable)) : null
      };
    });
  }

  root.GCDES = {
    tagEpisodes,
    emsTier, emsTimeline, majorIncidents,
    OWN_ACCOUNT, VEHICLE_TYPES, BUILDING_TYPES, vehicleGroup, mergeRecordings, speedAt, cleanReading,
    analyzeCalls, firstDueStats, statusAnalysis, groupStats, fleetCounts, readiness, coverageWindows, median, pct
  };
})(typeof window !== 'undefined' ? window : globalThis);
