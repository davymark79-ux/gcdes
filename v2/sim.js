// GCDES v2.2 — EMS "what if" planner.
// Replays recorded patients against a fleet (real or modified) and measures how fast each
// patient gets an ambulance. Pure functions, no DOM, so it can be tested on its own.
(function (root) {
  'use strict';
  const G = root.GCDES;
  const P = t => new Date(t).getTime();
  const MIN = 60000;

  function miles(aLat, aLon, bLat, bLon) {
    const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
  }

  // ---------- travel model, fitted to the game's own drive times ----------
  // seconds = base + slope(station) * straight-line miles. Each station gets its own slope
  // (its roads), pulled toward the county-wide slope when it has few samples.
  function fitTravel(rec, vehicles, buildings) {
    const vById = new Map(vehicles.map(v => [v.id, v]));
    const bById = new Map(buildings.map(b => [b.id, b]));
    const seen = new Map();
    rec.calls.forEach(c => (c.snapshots || []).forEach(s => (s.nearby || []).forEach(r => {
      if (r.fms !== 2 || !r.t || !vById.has(r.id)) return;           // only units starting from quarters
      const v = vById.get(r.id), b = bById.get(v.building_id); if (!b || !c.lat) return;
      const key = b.id + '|' + c.id; if (seen.has(key)) return;
      seen.set(key, { b: b.id, d: miles(b.latitude, b.longitude, c.lat, c.lon), t: r.t - (v.alarm_delay || 0) });
    })));
    const rows = [...seen.values()].filter(x => x.d > 0.05);
    if (rows.length < 30) return { base: 166, slope: 74, perStation: {}, n: rows.length };
    const n = rows.length, sx = rows.reduce((a, r) => a + r.d, 0), sy = rows.reduce((a, r) => a + r.t, 0);
    const sxx = rows.reduce((a, r) => a + r.d * r.d, 0), sxy = rows.reduce((a, r) => a + r.d * r.t, 0);
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), base = (sy - slope * sx) / n;
    const per = {}, byB = {};
    rows.forEach(r => (byB[r.b] = byB[r.b] || []).push(r));
    const K = 125;   // shrinkage weight toward the county-wide slope
    Object.entries(byB).forEach(([b, l]) => {
      per[b] = (l.reduce((a, r) => a + r.d * (r.t - base), 0) + K * slope) / (l.reduce((a, r) => a + r.d * r.d, 0) + K);
    });
    return { base, slope, perStation: per, n };
  }
  const travelSec = (tm, stationId, d) => tm.base + (tm.perStation[stationId] ?? tm.slope) * d;

  // ---------- demand: one job per patient ----------
  // Patients come from the call with the most patients seen (they disappear as they're treated).
  function buildJobs(rec, calls, targetSpeed) {
    const windows = G.coverageWindows(rec.polls);
    const callInfo = new Map(calls.map(c => [c.id, c]));
    const target = targetSpeed ? parseFloat(targetSpeed) : null;
    // Recorded play time, re-timed as if played at the target speed. Each recording window keeps its
    // own clock (stretched or squeezed), and windows are laid end to end with 3 quiet hours between them.
    const placed = [];
    rec.calls.forEach(raw => {
      const c = callInfo.get(raw.id); if (!c || c.guard || c.transfer || !raw.lat) return; // transfers go to Critical Care units, not modeled here
      let best = [];
      (raw.snapshots || []).forEach(s => { if ((s.patients || []).length > best.length) best = s.patients; });
      if (!best.length) return;
      const t = P(raw.created);
      let w = windows.findIndex(([a, b]) => t >= a - MIN && t <= b + MIN);
      if (w < 0) w = -1;
      let f = 1;
      if (target) { const sp = parseFloat(c.speed); if (!(sp > 0) || w < 0) return; f = sp / target; }
      placed.push({ raw, c, best, w, off: w < 0 ? 0 : (t - windows[w][0]) * f, t });
    });
    let jobsT;
    if (target) {
      const span = {}; placed.forEach(p => { span[p.w] = Math.max(span[p.w] || 0, p.off); });
      const start = {}; let clock = 0;
      Object.keys(span).map(Number).sort((a, b) => a - b).forEach(w => { start[w] = clock; clock += span[w] + 3 * 60 * MIN; });
      jobsT = p => start[p.w] + p.off;
    } else jobsT = p => p.t;
    const jobs = [];
    placed.forEach(p => {
      const major = p.best.length >= 10 || (p.c.units || []).length >= 20;
      p.best.forEach((pt, i) => jobs.push({
        callId: p.raw.id, title: p.raw.title, address: p.raw.address || '', lat: p.raw.lat, lon: p.raw.lon, t: jobsT(p),
        tier: p.c.mountain ? 'ALS' : (pt.tier || 'ALS'), n: i, major, pts: p.best.length
      }));
    });
    return jobs.sort((a, b) => a.t - b.t || a.callId - b.callId || a.n - b.n);
  }

  // ---------- fleet ----------
  // Only ambulances the response buttons can actually send: full crew + ALS/BLS custom type.
  function baseFleet(vehicles, buildings) {
    const bById = new Map(buildings.map(b => [b.id, b]));
    const crewed = v => !(v.max_personnel_override && (v.assigned_personnel_count || 0) < v.max_personnel_override);
    return vehicles.filter(v => G.emsTier(v) && crewed(v) && v.fms_real !== 6 && bById.has(v.building_id)).map(v => {
      const b = bById.get(v.building_id);
      return { id: v.id, name: v.caption, tier: G.emsTier(v), station: b.id, lat: b.latitude, lon: b.longitude };
    });
  }
  // Changes refer to sites from candidates(): an existing EMS-capable building, or a new EMS station site
  function applyChanges(fleet, changes, cands) {
    const byId = new Map(cands.map(c => [String(c.id), c]));
    const out = fleet.slice();
    (changes || []).forEach((ch, k) => {
      const c = byId.get(String(ch.station)); if (!c) return;
      if (ch.count > 0) for (let i = 0; i < ch.count; i++) out.push({ id: 'new-' + k + '-' + i, name: `New ${ch.tier} @ ${c.caption}`, tier: ch.tier, station: c.bid, lat: c.latitude, lon: c.longitude, added: true });
      if (ch.count < 0) for (let i = 0; i < -ch.count; i++) {
        const j = out.findIndex(u => u.station === c.bid && u.tier === ch.tier && !u.added); if (j >= 0) out.splice(j, 1);
      }
    });
    return out;
  }

  // ---------- the replay ----------
  // Each patient gets whichever eligible unit can reach them first (waiting if all are busy):
  //   ALS patient: ALS ambulance, or a BLS + Fly-Car pair (arrival = the later of the two)
  //   BLS patient: BLS ambulance; an ALS only if it beats the nearest BLS by 5+ minutes
  // A unit is tied up for travel + the "rest of run" time (scene, transport, return).
  function simulate(jobs, fleet, tm, opt) {
    const rest = { ALS: (opt.restALS || 45) * MIN, BLS: (opt.restBLS || 25) * MIN };
    const units = fleet.map(u => Object.assign({}, u, { freeAt: -Infinity, busy: [] }));
    const tt = (u, j) => travelSec(tm, u.station, miles(u.lat, u.lon, j.lat, j.lon)) * 1000;
    const results = [];
    jobs.forEach(j => {
      const opts = [];
      const best = tier => {
        let b = null;
        units.forEach(u => { if (u.tier !== tier) return; const start = Math.max(j.t, u.freeAt), arr = start + tt(u, j);
          if (!b || arr < b.arr) b = { u, start, arr }; });
        return b;
      };
      const als = best('ALS'), bls = best('BLS'), fly = best('FLY');
      if (j.tier === 'ALS') {
        if (als) opts.push({ arr: als.arr, units: [als], how: 'ALS' });
        if (bls && fly) opts.push({ arr: Math.max(bls.arr, fly.arr), units: [bls, fly], how: 'BLS+Fly' });
      } else {
        if (bls) opts.push({ arr: bls.arr, units: [bls], how: 'BLS' });
        if (als && (!bls || als.arr + 5 * MIN < bls.arr)) opts.push({ arr: als.arr, units: [als], how: 'ALS' });
      }
      if (!opts.length) { results.push(Object.assign({}, j, { arrive: null, wait: null, how: 'none' })); return; }
      const pick = opts.reduce((a, b) => (b.arr < a.arr ? b : a));
      const waited = pick.units.some(x => x.start > j.t);
      pick.units.forEach(x => { const end = pick.arr + rest[j.tier]; x.u.busy.push([x.start, end]); x.u.freeAt = end; });
      results.push(Object.assign({}, j, { arrive: (pick.arr - j.t) / 1000, waited, how: pick.how }));
    });
    return { results, units };
  }

  // Minutes with no ALS-capable unit free, over the replayed span
  function zeroMinutes(units, t0, t1) {
    let zero = 0, low = 0;
    for (let t = t0; t <= t1; t += MIN) {
      const free = tier => units.filter(u => u.tier === tier && !u.busy.some(([a, b]) => t >= a && t < b)).length;
      const cap = free('ALS') + Math.min(free('BLS'), free('FLY'));
      if (cap === 0) zero++; if (cap <= 2) low++;
    }
    return { zero, low };
  }

  function summarize(sim, jobs) {
    const stats = list => {
      const r = list.filter(x => x.arrive != null).map(x => x.arrive);
      return { n: list.length, median: G.median(r), p90: G.pct(r, 0.9), over15: r.filter(x => x > 900).length,
        waited: list.filter(x => x.waited).length, none: list.filter(x => x.arrive == null).length };
    };
    const R = sim.results, routine = R.filter(x => !x.major), major = R.filter(x => x.major);
    const t0 = jobs.length ? jobs[0].t : 0, t1 = jobs.length ? jobs[jobs.length - 1].t + 60 * MIN : 0;
    const zm = jobs.length ? zeroMinutes(sim.units, t0, t1) : { zero: 0, low: 0 };
    return {
      ALS: stats(routine.filter(x => x.tier === 'ALS')), BLS: stats(routine.filter(x => x.tier === 'BLS')),
      majorALS: stats(major.filter(x => x.tier === 'ALS')), majorBLS: stats(major.filter(x => x.tier === 'BLS')),
      zero: zm.zero, low: zm.low, pairs: R.filter(x => x.how === 'BLS+Fly').length, score: score(sim)
    };
  }
  // One number to compare scenarios: average patient wait, ALS patients counted 1.5x
  function score(sim) {
    let s = 0, w = 0;
    sim.results.forEach(r => { const k = r.tier === 'ALS' ? 1.5 : 1; s += k * (r.arrive == null ? 3600 : r.arrive); w += k; });
    return w ? s / w / 60 : 0;
  }

  // ---------- suggestions: try one more unit everywhere, rank by improvement ----------
  // ---------- costs ----------
  // costs = { unit: {ALS, BLS, FLY}, station: price of the next new EMS station, levels: [to L1, to L2, ... to L5] }
  // A blank (null) price makes the cost unknown. Bays = level + 1, so a station needs level (units - 1).
  const num = v => (v === '' || v == null || isNaN(+v)) ? null : +v;
  // Station price rises with the number of stations of that type (N = count after buying):
  //   base + 2 × base × log2(N − 23), so it stays at the base price up to the 24th station
  function stationPrice(n, base) {
    if (base == null) return null;
    return n - 23 <= 1 ? base : Math.round(base + 2 * base * Math.log2(n - 23));
  }
  // newBefore = new stations already opened earlier in the plan
  function marginalCost(c, addedBefore, tier, costs, newBefore) {
    if (!costs) return null;
    let total = num(costs.unit && costs.unit[tier]); if (total == null) return null;
    if (c.kind === 'new' && addedBefore === 0) {   // first vehicle comes free with a new station
      total = 0;
      const st = stationPrice((costs.emsCount || 0) + (newBefore || 0) + 1, num(costs.station)); if (st == null) return null; total += st;
    }
    const before = (c.units || 0) + addedBefore, have = Math.max(c.level || 0, before - 1), need = before;   // after adding: before+1 units → level before
    for (let L = have + 1; L <= need; L++) { const p = num((costs.levels || [])[L - 1]); if (p == null) return null; total += p; }
    return total;
  }
  // Cost of a whole plan, in order (removals cost nothing). Returns {total, unknown}
  function planCost(changes, cands, costs) {
    const byId = new Map(cands.map(c => [String(c.id), c])), added = {};
    let total = 0, unknown = 0, opened = 0;
    (changes || []).forEach(ch => {
      const c = byId.get(String(ch.station)); if (!c || !(ch.count > 0)) return;
      for (let i = 0; i < ch.count; i++) {
        const m = marginalCost(c, added[c.id] || 0, ch.tier, costs, opened);
        if (c.kind === 'new' && !added[c.id]) opened++;
        if (m == null) unknown++; else total += m;
        added[c.id] = (added[c.id] || 0) + 1;
      }
    });
    return { total, unknown };
  }

  function suggest(jobs, fleet, tm, opt, candidates, tiers, costs) {
    const baseScore = score(simulate(jobs, fleet, tm, opt));
    const out = [];
    const added = {}; fleet.forEach(u => { if (u.added) added[u.station] = (added[u.station] || 0) + 1; });
    const opened = Object.keys(added).filter(k => String(k).startsWith('n')).length;
    candidates.forEach(b => tiers.forEach(tier => {
      if (b.room != null && (added[b.bid] || 0) >= b.room) return;
      const f = fleet.concat([{ id: 'try', name: '', tier, station: b.bid, lat: b.latitude, lon: b.longitude, added: true }]);
      const gain = baseScore - score(simulate(jobs, f, tm, opt));
      const cost = marginalCost(b, added[b.bid] || 0, tier, costs, opened);
      out.push({ station: b.id, caption: b.caption, kind: b.kind, tier, gain, cost, value: cost ? gain / (cost / 10000) : null });
    }));
    return out.sort((a, b) => b.gain - a.gain);
  }

  // Where an ambulance can go:
  //  - existing: EMS stations, and fire stations that already have the Ambulance Extension
  //    (up to 6 units; bays = level + 1, so adding past that needs a level upgrade)
  //  - new: a new EMS station built near a fire station that has no EMS-capable building within 3 miles
  //    (fire stations here are small buildings with their extension slot used, so they can't add one)
  const CAP = 6;   // most units a station holds
  function candidates(buildings, vehicles) {
    const n = {}; (vehicles || []).forEach(v => { n[v.building_id] = (n[v.building_id] || 0) + 1; });
    const hasAmbExt = b => (b.extensions || []).some(e => /ambulance/i.test(e.caption) && e.enabled !== false);
    const ems = buildings.filter(b => b.building_type === 3 || (b.building_type === 0 && hasAmbExt(b)));
    const out = ems.map(b => ({ id: b.id, bid: b.id, kind: 'existing', caption: b.caption, latitude: b.latitude, longitude: b.longitude,
      full: (n[b.id] || 0) >= (b.level || 0) + 1, units: n[b.id] || 0, level: b.level || 0, room: Math.max(0, CAP - (n[b.id] || 0)) }));
    buildings.filter(b => b.building_type === 0 && !hasAmbExt(b)).forEach(b => {
      if (ems.some(e => miles(e.latitude, e.longitude, b.latitude, b.longitude) < 3)) return;
      out.push({ id: 'n' + b.id, bid: 'n' + b.id, kind: 'new', units: 0, level: 0, room: CAP, caption: 'New EMS station near ' + b.caption.replace(/ Fire Rescue Station/, ' Station'), latitude: b.latitude, longitude: b.longitude });
    });
    return out.sort((a, b) => (a.kind > b.kind ? 1 : a.kind < b.kind ? -1 : 0) || a.caption.localeCompare(b.caption, undefined, { numeric: true }));
  }
  // Greedy plan: add the single best unit, then the best next one, and so on
  // Greedy plan: add the single best unit, then the best next one, and so on.
  // mode 'gain' = biggest cut in waits; 'value' = biggest cut per 10,000 spent (options with unknown cost skipped)
  function greedy(jobs, fleet, tm, opt, cands, tiers, steps, costs, mode) {
    let f = fleet.slice(); const picks = [];
    for (let i = 0; i < steps; i++) {
      let list = suggest(jobs, f, tm, opt, cands, tiers, costs).filter(x => x.gain > 0.05);
      if (mode === 'value') list = list.filter(x => x.value != null).sort((a, b) => b.value - a.value);
      const s = list[0]; if (!s) break;
      const b = cands.find(x => x.id === s.station);
      f = f.concat([{ id: 'g' + i, name: '', tier: s.tier, station: b.bid, lat: b.latitude, lon: b.longitude, added: true }]);
      picks.push(s);
    }
    return picks;
  }

  // Measured time an ambulance stays tied up after reaching the scene (treatment, transport, hospital,
  // drive home): the median over its runs with and without a transport. From the status log, inside
  // recording windows only.
  function measuredRest(rec, vehicles) {
    const vById = new Map(vehicles.map(v => [v.id, v]));
    const win = G.coverageWindows(rec.polls), inW = t => win.some(([a, b]) => t >= a && t <= b);
    const byV = {};
    (rec.statusLog || []).forEach(([t, id, f]) => (byV[id] = byV[id] || []).push([P(t), f]));
    const out = { ALS: [], BLS: [] };
    Object.entries(byV).forEach(([id, l]) => {
      const tier = G.emsTier(vById.get(+id)); if (!out[tier]) return;
      l.sort((a, b) => a[0] - b[0]);
      let s3 = null, s4 = null;
      l.forEach(([t, f]) => {
        if (f === 3 && s3 == null) s3 = t;
        if (f === 4 && s3 != null && s4 == null) s4 = t;
        if ((f === 1 || f === 2) && s3 != null) { if (s4 && inW(s3) && inW(t)) out[tier].push((t - s4) / MIN); s3 = s4 = null; }
      });
    });
    return { ALS: out.ALS.length >= 5 ? Math.round(G.median(out.ALS)) : null, ALSn: out.ALS.length,
             BLS: out.BLS.length >= 5 ? Math.round(G.median(out.BLS)) : null, BLSn: out.BLS.length };
  }

  // Model check: on calls where the game showed a free ambulance at first look, compare its drive
  // time with the model's for the same patient (replayed with the current fleet)
  function modelCheck(sim, calls) {
    const cb = new Map(calls.map(c => [c.id, c])), out = { ALS: [[], []], BLS: [[], []] };
    sim.results.forEach(r => {
      if (r.n !== 0 || r.arrive == null) return;
      const c = cb.get(r.callId), e = c && c.eta && c.eta[r.tier];
      if (e != null) { out[r.tier][0].push(e); out[r.tier][1].push(r.arrive); }
    });
    const f = k => ({ n: out[k][0].length, game: G.median(out[k][0]), model: G.median(out[k][1]) });
    return { ALS: f('ALS'), BLS: f('BLS') };
  }

  root.GCDES_SIM = { miles, fitTravel, travelSec, buildJobs, baseFleet, applyChanges, simulate, summarize, suggest, measuredRest, score, candidates, greedy, modelCheck, marginalCost, planCost, stationPrice };
})(typeof window !== 'undefined' ? window : globalThis);
