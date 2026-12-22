// GCDES v2 — user interface. Data lives in the browser (IndexedDB); analysis comes from analysis.js.
(function () {
  'use strict';
  const G = window.GCDES;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- storage (IndexedDB) ----------
  const DB_NAME = 'gcdes-v2', STORE = 'kv';
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const idb = (mode, fn) => dbp.then(db => new Promise((res, rej) => {
    const tx = db.transaction(STORE, mode); const st = tx.objectStore(STORE);
    const req = fn(st); tx.oncomplete = () => res(req && req.result); tx.onerror = () => rej(tx.error);
  }));
  const dbGet = k => idb('readonly', st => st.get(k));
  const dbSet = (k, v) => idb('readwrite', st => st.put(v, k));
  const dbClear = () => idb('readwrite', st => st.clear());

  // ---------- state ----------
  const S = { buildings: null, vehicles: null, missions: null, recording: null, meta: {} };
  let A = null;   // derived analysis

  async function loadAll() {
    for (const k of ['buildings', 'vehicles', 'missions', 'recording']) S[k] = (await dbGet(k)) || null;
    S.meta = (await dbGet('meta')) || {};
    recompute();
  }

  // ---------- file intake ----------
  function detect(json) {
    if (Array.isArray(json) && json.length) {
      const x = json[0];
      if ('building_type' in x) return 'buildings';
      if ('vehicle_type' in x) return 'vehicles';
      if ('requirements' in x && 'prerequisites' in x) return 'missions';
    }
    if (json && Array.isArray(json.calls) && Array.isArray(json.statusLog)) return 'recording';
    return null;
  }

  async function intake(files) {
    const msgs = [];
    for (const f of files) {
      let json;
      try { json = JSON.parse(await f.text()); } catch (e) { msgs.push(`${f.name}: not readable JSON`); continue; }
      const kind = detect(json);
      if (!kind) { msgs.push(`${f.name}: not recognized`); continue; }
      if (kind === 'recording') {
        S.recording = G.mergeRecordings([S.recording, json].filter(Boolean));
        await dbSet('recording', S.recording);
      } else {
        S[kind] = json; await dbSet(kind, json);
      }
      S.meta[kind] = { file: f.name, loaded: new Date().toISOString() };
      msgs.push(`${f.name}: loaded as ${kind}`);
    }
    await dbSet('meta', S.meta);
    recompute();
    alert(msgs.join('\n'));
  }

  // ---------- derived data ----------
  function recompute() {
    const vehicles = S.vehicles || [], buildings = S.buildings || [];
    const vById = new Map(vehicles.map(v => [v.id, v]));
    const bById = new Map(buildings.map(b => [b.id, b]));
    const rec = S.recording || { calls: [], statusLog: [], polls: [], speedLog: [] };
    const calls = G.analyzeCalls(rec, { missions: S.missions || [] });
    const status = G.statusAnalysis(rec, vById);
    W = null;
    A = { vById, bById, rec, calls, status, fleet: G.fleetCounts(vehicles), speedHours: speedHours(rec) };
    renderAll();
  }

  // Hours recorded at each speed (only stretches the recorder was actually polling)
  function speedHours(rec) {
    const h = {}; const polls = rec.polls.map(t => new Date(t).getTime());
    for (let i = 1; i < polls.length; i++) {
      const d = polls[i] - polls[i - 1]; if (d > 180000) continue;
      const sp = G.speedAt(rec.speedLog, new Date(polls[i - 1]).toISOString()) || 'unknown';
      h[sp] = (h[sp] || 0) + d / 3600000;
    }
    return h;
  }

  // ---------- formatting ----------
  const mmss = s => s == null ? '—' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
  const mins = m => m == null ? '—' : m.toFixed(1);
  const COLORS = { g1: '#2e9e5b', g2: '#a3c639', g3: '#f0b429', g4: '#e8743b', g5: '#c0392b', none: '#555555' };
  function etaColor(s) {   // plain hex: the map draws on a canvas, which can't read CSS variables
    if (s == null) return COLORS.none;
    const m = s / 60;
    return m <= 5 ? COLORS.g1 : m <= 8 ? COLORS.g2 : m <= 12 ? COLORS.g3 : m <= 18 ? COLORS.g4 : COLORS.g5;
  }
  const chip = s => `<span class="chip" style="background:${etaColor(s)}">${s == null ? 'none' : mmss(s)}</span>`;
  const KEY_BUTTONS = ['1 Engine', '1 Truck', '01 Battalion', '1 Rescue', 'Tanker', 'ALS', 'BLS', 'Fly-Car', '1 Patrol Car', 'Police Sgt.', 'ESU', 'HazMat'];
  const table = (el, head, rows) => { el.innerHTML = `<tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>` + (rows.length ? rows.join('') : `<tr><td colspan="${head.length}" class="muted">Nothing yet</td></tr>`); };

  function fillSpeedSelect(sel) {
    const cur = sel.value; const speeds = [...new Set(A.calls.map(c => c.speed).filter(Boolean))].sort((a, b) => parseFloat(a) - parseFloat(b));
    sel.innerHTML = '<option value="">All speeds</option>' + speeds.map(s => `<option ${s === cur ? 'selected' : ''}>${s}</option>`).join('');
  }

  // ---------- views ----------
  function renderAll() { renderStatus(); renderSummary(); renderEMS(); renderCalls(); renderUnits(); renderReadiness(); renderData(); renderWhatIf(); if (map) renderMap(); }

  function renderStatus() {
    const n = k => S[k] ? (S[k].length || 0) : 0;
    $('#dataStatus').innerHTML = `${n('buildings')} buildings<br>${n('vehicles')} vehicles<br>${n('missions')} mission types<br>${A.calls.length} calls recorded`;
  }

  function renderSummary() {
    fillSpeedSelect($('#fSpeed'));
    const sp = $('#fSpeed').value;
    const calls = A.calls.filter(c => !sp || c.speed === sp);
    const real = calls.filter(c => !c.guard);
    const hours = sp ? (A.speedHours[sp] || 0) : Object.values(A.speedHours).reduce((a, b) => a + b, 0);
    const inWin = calls.filter(c => A.status.windows.some(([s, e]) => { const t = new Date(c.created).getTime(); return t >= s && t <= e; })).length;
    const ma = calls.filter(c => c.mutualAid.length).length;
    // medical calls where ALS or BLS had nothing available at all
    const dry = real.filter(c => c.eta && c.patients.length && !c.transfer && ['ALS', 'BLS'].some(k => k in c.eta && c.eta[k] == null)).length;
    const tiles = [
      ['Calls', calls.length], ['Hours recorded', hours.toFixed(1)], ['Calls / hour', hours ? (inWin / hours).toFixed(1) : '—'],
      ['Mutual aid calls', ma, ma > 0], ['Medical calls with no ALS or BLS available', dry, dry > 0], ['Timed details', calls.length - real.length]
    ];
    $('#sumTiles').innerHTML = tiles.map(([l, v, w]) => `<div class="tile ${w ? 'warn' : ''}"><div class="v">${v}</div><div class="l">${l}</div></div>`).join('');
    $('#sumScope').textContent = sp ? `Showing calls at ${sp}` : 'Showing all recorded calls';

    const fd = G.firstDueStats(calls, KEY_BUTTONS);
    table($('#sumFirstDue'), ['Unit', 'Calls', 'Median', '90% within', 'Worst', 'None available'],
      KEY_BUTTONS.filter(k => fd[k].n).map(k => { const f = fd[k];
        return `<tr><td>${k}</td><td class="n">${f.n}</td><td>${chip(f.median)}</td><td>${chip(f.p90)}</td><td>${chip(f.max)}</td><td class="n">${f.none || ''}</td></tr>`; }));

    const peaks = Object.entries(A.status.peak).filter(([, p]) => p.max > 0).sort((a, b) => b[1].max - a[1].max);
    table($('#sumPeak'), ['Unit type', 'Peak busy', 'Fleet', 'Share'],
      peaks.map(([g, p]) => { const f = A.fleet[g] || 0; const share = f ? p.max / f : 0;
        return `<tr><td>${esc(g)}</td><td class="n">${p.max}</td><td class="n">${f}</td><td><span class="bar" style="width:${Math.round(share * 120)}px;background:${share >= .8 ? 'var(--red)' : share >= .5 ? 'var(--g3)' : 'var(--g1)'}"></span> ${f ? Math.round(share * 100) + '%' : ''}</td></tr>`; }));

    table($('#sumResp'), ['Unit type', 'Runs', 'Median min', '90% min', 'Worst'],
      G.groupStats(A.status.responses, A.vById, 'minutes').map(r => `<tr><td>${esc(r.group)}</td><td class="n">${r.n}</td><td class="n">${mins(r.median)}</td><td class="n">${mins(r.p90)}</td><td class="n">${mins(r.max)}</td></tr>`));
  }

  // ---------- EMS availability ----------
  const SERIES = [   // fixed order; validated default palette slots 1-3
    { key: 'capable', name: 'ALS-capable', color: '#257de0' },
    { key: 'BLS', name: 'BLS free', color: '#f47230' },
    { key: 'FLY', name: 'Fly-Cars free', color: '#00b894' }
  ];
  const tfmt = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dfmt = t => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });

  function renderEMS() {
    const charts = $('#emsCharts'); charts.innerHTML = '';
    if (!S.vehicles || !A.rec.polls.length) { charts.innerHTML = '<p class="muted">Load vehicles and a v0.4+ recorder export on the Data page.</p>'; $('#emsTiles').innerHTML = ''; table($('#emsMajor'), ['Call'], []); return; }
    const tl = G.emsTimeline(A.rec, S.vehicles);
    $('#emsExcluded').textContent = tl.excluded.length ? ` (${tl.excluded.join(', ')})` : '';
    const sum = l => Math.round(l.reduce((x, [a, b]) => x + (b - a), 0) / 60000);
    const inWin = tl.points.filter(p => tl.windows.some(([a, b]) => p.t >= a && p.t <= b));
    const minCap = inWin.length ? Math.min(...inWin.map(p => p.capable)) : '—';
    const tight = inWin.filter(p => p.capable <= 2).length;
    $('#emsTiles').innerHTML = [
      ['ALS ambulances (crewed)', tl.fleet.ALS], ['BLS ambulances', tl.fleet.BLS], ['Fly-Cars', tl.fleet.FLY],
      ['Lowest ALS-capable free', minCap, minCap !== '—' && minCap <= 2], ['Minutes with 2 or fewer ALS-capable', tight, tight > 0], ['Minutes with none', sum(tl.noALS), sum(tl.noALS) > 0]
    ].map(([l, v, w]) => `<div class="tile ${w ? 'warn' : ''}"><div class="v">${v}</div><div class="l">${l}</div></div>`).join('');

    const majors = G.majorIncidents(A.calls, tl);
    tl.windows.filter(([a, b]) => b - a > 10 * 60000).forEach(([a, b]) => charts.appendChild(emsChart(tl, a, b, majors)));

    table($('#emsMajor'), ['When', 'Call', 'Address', 'Units', 'Patients (ALS/BLS)', 'Lowest ALS-capable', 'Min with none'],
      majors.slice().reverse().map(m => `<tr><td>${dfmt(m.created)} ${tfmt(m.created)}</td><td>${esc(m.title)}</td><td class="wrap">${esc(m.address)}</td><td class="n">${m.units}</td>
        <td class="n">${m.patients ? m.als + ' / ' + m.bls : ''}</td><td class="n">${m.lowestCapable == null ? '<span class="muted">not recorded</span>' : m.lowestCapable}</td><td class="n">${Math.round(m.noAlsMin) || ''}</td></tr>`));
  }

  function emsChart(tl, t0, t1, majors) {
    const W = 1200, H = 260, m = { l: 34, r: 92, t: 18, b: 26 };
    const pts = tl.points.filter(p => p.t >= t0 && p.t <= t1);
    const ymax = Math.max(4, ...pts.map(p => Math.max(p.capable, p.BLS, p.FLY))) + 1;
    const x = t => m.l + (t - t0) / (t1 - t0) * (W - m.l - m.r);
    const y = v => m.t + (1 - v / ymax) * (H - m.t - m.b);
    const NS = 'http://www.w3.org/2000/svg';
    let g = '';
    // recessive grid + y labels
    const step = ymax > 20 ? 5 : ymax > 10 ? 2 : 1;
    for (let v = 0; v <= ymax; v += step) g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="#eceff3"/><text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#6b7686">${v}</text>`;
    // x labels every 15 min
    const q = 15 * 60000;
    for (let t = Math.ceil(t0 / q) * q; t <= t1; t += q) g += `<text x="${x(t)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#6b7686">${tfmt(t)}</text>`;
    // stretches with nothing ALS-capable
    tl.noALS.forEach(([a, b]) => { if (b < t0 || a > t1) return; const xa = x(Math.max(a, t0)), xb = x(Math.min(b, t1) + 60000);
      g += `<rect x="${xa}" y="${m.t}" width="${Math.max(2, xb - xa)}" height="${H - m.t - m.b}" fill="#c0392b" opacity=".10"/>`; });
    // major incidents
    majors.forEach(mj => { const t = new Date(mj.created).getTime(); if (t < t0 || t > t1) return;
      g += `<line x1="${x(t)}" x2="${x(t)}" y1="${m.t}" y2="${H - m.b}" stroke="#20262f" stroke-dasharray="3 3"/><text x="${x(t) + 4}" y="${m.t + 10}" font-size="11" fill="#20262f">${esc(mj.title)} (${mj.units} units${mj.patients ? ', ' + mj.patients + ' pts' : ''})</text>`; });
    // lines (break across gaps > 3 min)
    SERIES.forEach(sr => {
      let d = '', prev = null;
      pts.forEach(p => { d += (prev && p.t - prev.t <= 180000 ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(p[sr.key]).toFixed(1); prev = p; });
      g += `<path d="${d}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round"/>`;
    });
    // end labels, nudged apart so they never overlap
    const last = pts[pts.length - 1];
    if (last) {
      const labs = SERIES.map(sr => ({ sr, y: y(last[sr.key]) + 4 })).sort((a, b) => a.y - b.y);
      for (let i = 1; i < labs.length; i++) if (labs[i].y - labs[i - 1].y < 13) labs[i].y = labs[i - 1].y + 13;
      labs.forEach(l => g += `<text x="${W - m.r + 6}" y="${l.y}" font-size="11" fill="#1d2430">${l.sr.name} ${last[l.sr.key]}</text>`);
    }
    g += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" stroke="#20262f" stroke-width="1" visibility="hidden"/>`;
    const box = document.createElement('div'); box.className = 'chart';
    box.innerHTML = `<h3>${dfmt(t0)}, ${tfmt(t0)} – ${tfmt(t1)}</h3><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${g}</svg>
      <div class="key">${SERIES.map(s => `<span><i style="background:${s.color}"></i>${s.name}</span>`).join('')}<span><i style="background:#c0392b;opacity:.3;height:10px"></i>No ALS-capable unit</span></div><div class="tip"></div>`;
    const svg = box.querySelector('svg'), tip = box.querySelector('.tip'), xh = box.querySelector('.xh');
    svg.addEventListener('mousemove', e => {
      const r = svg.getBoundingClientRect(); const vx = (e.clientX - r.left) / r.width * W;
      const t = t0 + (vx - m.l) / (W - m.l - m.r) * (t1 - t0);
      let best = null; pts.forEach(p => { if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p; });
      if (!best) return;
      xh.setAttribute('x1', x(best.t)); xh.setAttribute('x2', x(best.t)); xh.setAttribute('visibility', 'visible');
      tip.innerHTML = `<b>${tfmt(best.t)}</b><br>ALS-capable: ${best.capable}<br>ALS ambulances: ${best.ALS}<br>BLS: ${best.BLS}<br>Fly-Cars: ${best.FLY}`;
      tip.style.display = 'block';
      const px = (x(best.t) / W) * r.width + 16; tip.style.left = (px > r.width - 160 ? px - 190 : px) + 'px'; tip.style.top = '40px';
    });
    svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; xh.setAttribute('visibility', 'hidden'); });
    return box;
  }

  function renderCalls() {
    const q = $('#cSearch').value.toLowerCase();
    const rows = A.calls.filter(c => !q || (c.title + ' ' + c.address).toLowerCase().includes(q)).slice().reverse();
    $('#cCount').textContent = `${rows.length} calls`;
    const gen = id => { const b = A.bById.get(id); return b ? b.caption.replace(/^(Greene|Columbia) County (Fire Rescue |Police )?/, '') : (id ? id : '—'); };
    const e = (c, k) => c.eta && k in c.eta && !c.transfer && !(c.emsOnly && !['ALS', 'BLS'].includes(k)) ? chip(c.eta[k]) : '';
    table($('#callsTable'), ['Created', 'Speed', 'Call', 'Address', 'Generated by', 'Engine', 'ALS', 'BLS', 'Patrol', 'Pts (ALS/BLS)', 'Units', 'Mutual aid', 'Still missing'],
      rows.map(c => `<tr><td>${new Date(c.created).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
        <td>${c.speed || ''}</td><td class="wrap">${esc(c.title)}${c.guard ? ' <span class="muted small">(detail)</span>' : ''}${c.transfer ? ' <span class="muted small">(Critical Care)</span>' : c.emsOnly ? ' <span class="muted small">(EMS only)</span>' : ''}</td><td class="wrap">${esc(c.address)}</td><td>${esc(gen(c.generatedBy))}</td>
        <td>${e(c, '1 Engine')}</td><td>${e(c, 'ALS')}</td><td>${e(c, 'BLS')}</td><td>${e(c, '1 Patrol Car')}</td>
        <td class="n">${!c.patients.length ? '' : c.transfer ? c.patients.length + ' CC' : c.als + '/' + c.bls}</td><td class="n">${c.units.length || ''}</td>
        <td>${c.mutualAid.length ? '<b style="color:var(--red)">' + c.mutualAid.length + '</b>' : ''}</td><td class="small wrap">${esc(c.missing.replace('Missing Vehicles: ', ''))}</td></tr>`));
  }

  function renderUnits() {
    const eps = G.tagEpisodes(A.status.episodes, A.rec, A.calls);
    const by = new Map();
    eps.forEach(e => {
      const r = by.get(e.id) || { emergency: { runs: 0, min: 0 }, detail: { runs: 0, min: 0 }, unknown: { runs: 0, min: 0 } };
      r[e.kind].runs++; r[e.kind].min += e.minutes; by.set(e.id, r);
    });
    // ranked by emergency workload; details (drills, events) shown separately
    const work = r => r.emergency.min + r.unknown.min;
    const rows = [...by.entries()].sort((a, b) => work(b[1]) - work(a[1])).slice(0, 80);
    const cell = x => x.runs ? `<td class="n">${x.runs}</td><td class="n">${Math.round(x.min)}</td>` : '<td></td><td></td>';
    table($('#uBusiest'), ['Unit', 'Type', 'Calls', 'Busy min', 'Untagged runs', 'Untagged min', 'Details', 'Detail min'],
      rows.map(([id, r]) => { const v = A.vById.get(id);
        return `<tr><td>${esc(v ? v.caption : id)}</td><td>${esc(G.vehicleGroup(v))}</td>${cell(r.emergency)}${cell(r.unknown)}${cell(r.detail)}</tr>`; }));
    const busy = G.groupStats(eps.filter(e => e.kind !== 'detail'), A.vById, 'minutes');
    table($('#uTypes'), ['Unit type', 'Fleet', 'Runs', 'Median run (min)', '90% run', 'Peak busy'],
      busy.map(r => `<tr><td>${esc(r.group)}</td><td class="n">${A.fleet[r.group] || ''}</td><td class="n">${r.n}</td><td class="n">${mins(r.median)}</td><td class="n">${mins(r.p90)}</td><td class="n">${(A.status.peak[r.group] || {}).max || ''}</td></tr>`));
  }

  // Readiness tags: why a unit is out, so expected outages don't look like problems
  let tags = {};
  dbGet('tags').then(t => { tags = t || {}; if (A) renderReadiness(); });
  const TAGS = ['', 'Awaiting training', 'Awaiting hire', 'On purpose'];
  function renderReadiness() {
    if (!S.vehicles || !S.buildings) { ['#rOOS', '#rStaff', '#rExt', '#rBld', '#rType', '#rExpected'].forEach(s => table($(s), ['Load vehicles and buildings on the Data page'], [])); return; }
    const r = G.readiness(S.buildings, S.vehicles);
    const hiring = id => { const b = A.bById.get(id); return b && b.hiring_phase > 0 && b.personal_count < b.personal_count_target; };
    const tagOf = x => (tags[x.id] && tags[x.id].kind) || (hiring(x.building) ? 'Awaiting hire' : '');
    const auto = x => !(tags[x.id] && tags[x.id].kind) && hiring(x.building);
    const pick = x => `<select data-tag="${x.id}">${TAGS.map(t => `<option ${t === tagOf(x) && !auto(x) ? 'selected' : ''} value="${t}">${t || (auto(x) ? '(auto: hiring)' : '—')}</option>`).join('')}</select>`;
    const note = x => `<input type="text" data-note="${x.id}" value="${esc((tags[x.id] || {}).note || '')}" placeholder="note" style="width:140px">`;
    const oos = r.outOfService.map(x => Object.assign({ why: 'Out of service' }, x));
    const staff = r.shortStaffed.map(x => Object.assign({ why: 'Short-staffed' }, x));
    const open = l => l.filter(x => !tagOf(x));
    table($('#rOOS'), ['Unit', 'Type', 'Station', 'Tag'], open(oos).map(x => `<tr><td>${esc(x.unit)}</td><td>${esc(x.group)}</td><td>${esc(x.station)}</td><td>${pick(x)}</td></tr>`));
    table($('#rStaff'), ['Unit', 'Type', 'Crew', 'Station', 'Tag'], open(staff).map(x => `<tr><td>${esc(x.unit)}</td><td>${esc(x.group)}</td><td class="n" style="color:var(--red)">${x.have == null ? '?' : x.have} / ${x.need}</td><td>${esc(x.station)}</td><td>${pick(x)}</td></tr>`));
    const seen = new Set(), expected = [];
    oos.concat(staff).forEach(x => { if (tagOf(x) && !seen.has(x.id)) { seen.add(x.id); expected.push(x); } });
    table($('#rExpected'), ['Unit', 'Type', 'Station', 'Why it\u2019s out', 'Crew', 'Tag', 'Note'], expected.map(x => {
      const st = staff.find(y => y.id === x.id), o = oos.some(y => y.id === x.id);
      return `<tr><td>${esc(x.unit)}</td><td>${esc(x.group)}</td><td>${esc(x.station)}</td><td>${[o ? 'Out of service' : '', st ? 'Short-staffed' : ''].filter(Boolean).join(', ')}</td><td class="n">${st ? (st.have == null ? '?' : st.have) + ' / ' + st.need : ''}</td><td>${pick(x)}</td><td>${note(x)}</td></tr>`;
    }));
    document.querySelectorAll('#view-readiness [data-tag]').forEach(el => el.addEventListener('change', () => {
      const id = el.dataset.tag; tags[id] = Object.assign({}, tags[id], { kind: el.value }); if (!el.value && !tags[id].note) delete tags[id];
      dbSet('tags', tags); renderReadiness();
    }));
    document.querySelectorAll('#view-readiness [data-note]').forEach(el => el.addEventListener('change', () => {
      const id = el.dataset.note; tags[id] = Object.assign({ kind: tagOf({ id, building: null }) }, tags[id], { note: el.value }); dbSet('tags', tags);
    }));
    table($('#rExt'), ['Station', 'Extension'], r.extensionsOff.map(x => `<tr><td>${esc(x.station)}</td><td>${esc(x.extension)}</td></tr>`));
    table($('#rType'), ['Unit', 'Type', 'Station'], r.missingCustomType.map(x => `<tr><td>${esc(x.unit)}</td><td>${esc(x.group)}</td><td>${esc(x.station)}</td></tr>`));
    table($('#rBld'), ['Building', 'Type'], r.buildingsOff.map(x => `<tr><td>${esc(x.station)}</td><td>${esc(x.type)}</td></tr>`));
  }

  function renderData() {
    const label = { buildings: 'Buildings (api/buildings)', vehicles: 'Vehicles (api/vehicles)', missions: 'Mission types (einsaetze.json)', recording: 'Recorder data (merged)' };
    const count = k => !S[k] ? '—' : k === 'recording' ? `${S[k].calls.length} calls · ${S[k].statusLog.length} status changes` : S[k].length;
    table($('#dataTable'), ['Data', 'Contents', 'Last file', 'Loaded'],
      Object.keys(label).map(k => `<tr><td>${label[k]}</td><td>${count(k)}</td><td>${esc((S.meta[k] || {}).file || '')}</td><td>${S.meta[k] ? new Date(S.meta[k].loaded).toLocaleString() : '<span style="color:var(--red)">not loaded</span>'}</td></tr>`));
  }

  // ---------- map ----------
  let map = null, callLayer = null, stationLayer = null;
  const STATION_COLORS = { 0: '#c0392b', 3: '#1f6fd1', 5: '#1b2a49', 28: '#7d4fb3', 11: '#0b8a8a', 27: '#8a6d3b', 2: '#e84393', 14: '#e84393', 1: '#2e9e5b', 6: '#e84393' };

  function initMap() {
    if (map) return;
    map = L.map('map', { preferCanvas: true }).setView([42.29, -74.0], 10);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
    callLayer = L.layerGroup().addTo(map); stationLayer = L.layerGroup().addTo(map);
    const btns = new Set(); A.calls.forEach(c => c.eta && Object.keys(c.eta).forEach(k => btns.add(k)));
    const order = KEY_BUTTONS.filter(k => btns.has(k)).concat([...btns].filter(k => !KEY_BUTTONS.includes(k)).sort());
    $('#mButton').innerHTML = order.map(k => `<option ${k === 'BLS' ? 'selected' : ''}>${esc(k)}</option>`).join('');
    $('#mLegend').innerHTML = [['≤5 min', 'var(--g1)'], ['≤8', 'var(--g2)'], ['≤12', 'var(--g3)'], ['≤18', 'var(--g4)'], ['>18', 'var(--g5)'], ['none', 'var(--none)']]
      .map(([t, c]) => `<span><i style="background:${c}"></i>${t}</span>`).join('');
    ['#mButton', '#mSpeed', '#mStations'].forEach(s => $(s).addEventListener('change', renderMap));
  }

  function renderMap() {
    if (!map) return;
    fillSpeedSelect($('#mSpeed'));
    const k = $('#mButton').value, sp = $('#mSpeed').value;
    callLayer.clearLayers(); stationLayer.clearLayers();
    if ($('#mStations').checked && S.buildings) {
      S.buildings.forEach(b => {
        if (!b.latitude) return;
        L.circleMarker([b.latitude, b.longitude], { radius: 5, color: '#fff', weight: 1.5, fillColor: STATION_COLORS[b.building_type] || '#666', fillOpacity: 1 })
          .bindTooltip(esc(b.caption)).addTo(stationLayer);
      });
    }
    A.calls.filter(c => c.lat && (!sp || c.speed === sp)).forEach(c => {
      const s = c.eta && k in c.eta ? c.eta[k] : undefined;
      if (s === undefined || (c.emsOnly && !['ALS', 'BLS', 'Fly-Car', 'BLS + Flycar', 'Critical Care'].includes(k))) return;
      const pop = `<div class="popup"><b>${esc(c.title)}</b><br>${esc(c.address)}<br>${new Date(c.created).toLocaleString()} ${c.speed ? '· ' + c.speed : ''}<table>` +
        ['1 Engine', 'ALS', 'BLS', '1 Patrol Car'].filter(x => c.eta && x in c.eta).map(x => `<tr><td>${x}</td><td>${chip(c.eta[x])}</td></tr>`).join('') + '</table></div>';
      L.circleMarker([c.lat, c.lon], { radius: 8, color: c.guard ? '#000' : '#fff', dashArray: c.guard ? '3' : null, weight: 2, fillColor: etaColor(s), fillOpacity: .9 })
        .bindPopup(pop).addTo(callLayer);
    });
  }


  // ---------- what if (v2.2) ----------
  const SIM = window.GCDES_SIM;
  const TIER_NAME = { ALS: 'ALS', BLS: 'BLS', FLY: 'Fly-Car' };
  let W = null;          // cached model inputs, rebuilt when data changes
  let plan = [];         // [{sign, count, tier, station}]
  dbGet('plan').then(p => { plan = p || []; });
  // Prices Christopher gave (2026-12-21). Unit prices are fixed; station and level prices rise as you build.
  const DEFAULT_COSTS = { unit: { ALS: 5000, BLS: 5000, FLY: 4000 }, station: 100000, levels: [10000, null, null, null, 100000] };   // vehicle market, 2026-12-21
  let costs = JSON.parse(JSON.stringify(DEFAULT_COSTS));
  dbGet('costs').then(c => { if (c) { costs = c; if (costs.unit.FLY == null) costs.unit.FLY = 4000; if (costs.station == null) costs.station = 100000; if (costs.levels[4] == null) costs.levels[4] = 100000; } fillCosts(); });
  const COST_FIELDS = [['cALS', c => c.unit.ALS, (c, v) => c.unit.ALS = v], ['cBLS', c => c.unit.BLS, (c, v) => c.unit.BLS = v],
    ['cFLY', c => c.unit.FLY, (c, v) => c.unit.FLY = v], ['cStation', c => c.station, (c, v) => c.station = v]]
    .concat([1, 2, 3, 4, 5].map(L => ['cL' + L, c => c.levels[L - 1], (c, v) => c.levels[L - 1] = v]));
  function fillCosts() { COST_FIELDS.forEach(([id, get]) => { const v = get(costs); $('#' + id).value = v == null ? '' : v; }); }
  COST_FIELDS.forEach(([id, , set]) => $('#' + id).addEventListener('change', e => {
    set(costs, e.target.value === '' ? null : +e.target.value); dbSet('costs', costs); renderWhatIf();
  }));
  const money = v => v == null ? '?' : v.toLocaleString();

  function whatIfModel() {
    if (W) return W;
    const V = S.vehicles || [], B = S.buildings || [];
    const tm = SIM.fitTravel(A.rec, V, B);
    const rest = SIM.measuredRest(A.rec, V);
    W = { tm, rest, fleet: SIM.baseFleet(V, B), cands: SIM.candidates(B, V), jobsBy: {} };
    return W;
  }
  function whatIfJobs(sp) {
    const key = sp || 'rec';
    return W.jobsBy[key] || (W.jobsBy[key] = SIM.buildJobs(A.rec, A.calls, sp || null));
  }

  function renderWhatIf() {
    if (!$('#view-whatif').classList.contains('active')) return;
    if (!S.vehicles || !S.buildings || !A.calls.length) { $('#wResults').innerHTML = '<tr><td class="muted">Load buildings, vehicles and a recording first (Data page).</td></tr>'; return; }
    const m = whatIfModel();
    // speed choices
    const sel = $('#wSpeed'), cur = sel.value || (sel.dataset.init ? '' : '0.5x');
    sel.dataset.init = 1;
    sel.innerHTML = [['', 'As recorded'], ['0.33x', '0.33x'], ['0.5x', '0.5x'], ['1x', '1x']].map(([v, t]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${t}</option>`).join('');
    const rA = $('#wRestALS'), rB = $('#wRestBLS');
    if (!rA.value) rA.value = m.rest.ALS || 44;
    if (!rB.value) rB.value = m.rest.BLS || 23;
    $('#wRestNote').textContent = `Measured from your status log: ALS ${m.rest.ALS ?? '—'} min (${m.rest.ALSn} runs), BLS ${m.rest.BLS ?? '—'} min (${m.rest.BLSn} runs)`;
    if (!$('#wStation').options.length)
      $('#wStation').innerHTML = `<optgroup label="Existing EMS stations">` + m.cands.filter(c => c.kind === 'existing').map(c => `<option value="${c.id}">${esc(c.caption)} (${c.units} of 6${c.room === 0 ? ', no room' : c.full ? ', needs upgrade' : ''})</option>`).join('') +
        `</optgroup><optgroup label="New EMS station sites">` + m.cands.filter(c => c.kind === 'new').map(c => `<option value="${c.id}">${esc(c.caption)}</option>`).join('') + '</optgroup>';
    const cnt = t => m.fleet.filter(u => u.tier === t).length;
    $('#wFleet').textContent = `Ambulances the response buttons can send today: ${cnt('ALS')} ALS · ${cnt('BLS')} BLS · ${cnt('FLY')} Fly-Car (crewed, custom type set, in service).`;

    const bById = A.bById;
    const addedAt = {}; let openedSoFar = 0;
    costs.emsCount = (S.buildings || []).filter(b => b.building_type === 3).length;
    table($('#wChanges'), ['Change', 'Unit', 'Station', 'Cost', ''], plan.map((ch, i) => {
      const c = m.cands.find(x => String(x.id) === String(ch.station));
      const placed = plan.slice(0, i + 1).filter(x => String(x.station) === String(ch.station) && x.count > 0).reduce((a, x) => a + x.count, 0);
      const note = !c ? ' <span class="muted small">no longer a valid site</span>' : ch.count > 0 && placed > c.room ? ' <span class="small" style="color:var(--red)">over 6 units</span>' : ch.count > 0 && c.kind === 'new' ? ' <span class="muted small">build new</span>' : ch.count > 0 && c.full ? ' <span class="muted small">needs a level upgrade</span>' : '';
      let rowCost = 0, rowUnknown = false;
      if (c && ch.count > 0) for (let k = 0; k < ch.count; k++) {
        const m = SIM.marginalCost(c, addedAt[c.id] || 0, ch.tier, costs, openedSoFar);
        if (c.kind === 'new' && !addedAt[c.id]) openedSoFar++;
        addedAt[c.id] = (addedAt[c.id] || 0) + 1;
        if (m == null) rowUnknown = true; else rowCost += m;
      }
      const costCell = ch.count > 0 && !rowUnknown ? money(rowCost) : '';
      return `<tr><td class="n">${ch.count > 0 ? '+' : '−'}${Math.abs(ch.count)}</td><td>${TIER_NAME[ch.tier]}</td><td class="wrap">${esc(c ? c.caption : ch.station)}${note}</td><td class="n">${costCell}</td><td><button class="btn x" data-del="${i}" title="Remove">×</button></td></tr>`;
    }));
    $('#wChanges').querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => { plan.splice(+b.dataset.del, 1); savePlan(); }));

    costs.emsCount = (S.buildings || []).filter(b => b.building_type === 3).length;
    const pc = SIM.planCost(plan, m.cands, costs);
    const adds = plan.filter(ch => ch.count > 0).length;
    $('#wCost').innerHTML = !adds ? '' : pc.unknown
      ? `<span class="muted">Plan cost hidden: ${pc.unknown} unit${pc.unknown > 1 ? 's need' : ' needs'} a station or upgrade price we don't know yet.</span>`
      : `<b>Plan cost: ${money(pc.total)}</b>`;
    const sp = sel.value, jobs = whatIfJobs(sp);
    const opt = { restALS: +rA.value || 44, restBLS: +rB.value || 23 };
    const fleet2 = SIM.applyChanges(m.fleet, plan, m.cands);
    const simA = SIM.simulate(jobs, m.fleet, m.tm, opt), simB = SIM.simulate(jobs, fleet2, m.tm, opt);
    const a = SIM.summarize(simA, jobs), b = SIM.summarize(simB, jobs);

    const mn = v => v == null ? '—' : (v / 60).toFixed(1);
    const diff = (x, y, unit, lowerBetter = true, f = v => v) => {
      if (x == null || y == null) return '<td></td>';
      const d = f(y) - f(x); if (Math.abs(d) < 0.05) return '<td class="n muted">same</td>';
      const good = lowerBetter ? d < 0 : d > 0;
      return `<td class="n ${good ? 'better' : 'worse'}">${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(unit ? 1 : 0)}${unit}</td>`;
    };
    const sec = t => `<tr class="sec"><td colspan="4">${t}</td></tr>`;
    const row = (label, x, y, isTime) => isTime
      ? `<tr><td>${label}</td><td class="n">${mn(x)}</td><td class="n">${mn(y)}</td>${diff(x, y, ' min', true, v => v / 60)}</tr>`
      : `<tr><td>${label}</td><td class="n">${x}</td><td class="n">${y}</td>${diff(x, y, '')}</tr>`;
    const block = (k, title) => {
      const x = a[k], y = b[k]; if (!x.n) return '';
      return sec(`${title}: ${x.n} patients`) +
        row('Median minutes to an ambulance', x.median, y.median, true) +
        row('90% reached within (min)', x.p90, y.p90, true) +
        row('Patients waiting more than 15 min', x.over15, y.over15) +
        row('Patients who had to wait for a unit to free up', x.waited, y.waited);
    };
    $('#wResults').innerHTML = `<tr><th>${sp ? 'Replayed at ' + sp : 'Replayed as recorded'}</th><th>Current fleet</th><th>With changes</th><th>Change</th></tr>` +
      block('ALS', 'Routine calls, ALS') + block('BLS', 'Routine calls, BLS') +
      block('majorALS', 'Major incidents (10+ patients or 20+ units), ALS') + block('majorBLS', 'Major incidents, BLS') +
      sec('Whole county') +
      row('Minutes with no ALS-capable unit free', a.zero, b.zero) +
      row('ALS patients handled by a BLS + Fly-Car pair', a.pairs, b.pairs).replace(/class="n (better|worse)"/, 'class="n"');
    const chk = SIM.modelCheck(sp ? SIM.simulate(whatIfJobs(''), m.fleet, m.tm, opt) : simA, A.calls);
    $('#wCheck').innerHTML = `Model check: on calls where the game showed a free ambulance when you opened them, its median drive was ALS ${mmss(chk.ALS.game)} and BLS ${mmss(chk.BLS.game)}; the model, replaying your recordings as played, gives ALS ${mmss(chk.ALS.model)} and BLS ${mmss(chk.BLS.model)}. ` +
      `It sends every patient the moment a call appears, so it is harder on the fleet than you are when you stage a big incident. Read the two columns side by side: the change is the useful part, not the absolute minutes.`;

    // per-call comparison
    const first = sim => { const o = new Map(); sim.results.forEach(r => { if (r.n === 0 && !r.major) o.set(r.callId, r); }); return o; };
    const fa = first(simA), fb = first(simB);
    const rows = [...fa.values()].map(r => ({ r, x: r.arrive, y: fb.get(r.callId).arrive, how: fb.get(r.callId).how }))
      .filter(o => Math.abs(o.x - o.y) >= 30).sort((p, q) => (q.x - q.y) - (p.x - p.y));
    table($('#wCalls'), ['Call', 'Address', 'Patients', 'First patient', 'Current fleet', 'With changes', 'Change'],
      rows.map(o => `<tr><td class="wrap">${esc(o.r.title)}</td><td class="wrap">${esc(o.r.address)}</td><td class="n">${o.r.pts}</td><td>${o.r.tier}</td><td>${chip(o.x)}</td><td>${chip(o.y)} <span class="muted small">${o.how}</span></td>${diff(o.x, o.y, ' min', true, v => v / 60)}</tr>`));
  }
  function savePlan() { dbSet('plan', plan); renderWhatIf(); }

  $('#wAdd').addEventListener('click', () => {
    plan.push({ count: (+$('#wSign').value) * Math.max(1, +$('#wCount').value || 1), tier: $('#wTier').value, station: $('#wStation').value });
    savePlan();
  });
  $('#wClear').addEventListener('click', () => { plan = []; savePlan(); });
  ['#wSpeed', '#wRestALS', '#wRestBLS'].forEach(s => $(s).addEventListener('change', renderWhatIf));
  $('#wSuggest').addEventListener('click', () => {
    const btn = $('#wSuggest'); btn.disabled = true; btn.textContent = 'Working…';
    setTimeout(() => {
      const m = whatIfModel(), jobs = whatIfJobs($('#wSpeed').value);
      const opt = { restALS: +$('#wRestALS').value || 44, restBLS: +$('#wRestBLS').value || 23 };
      const tiers = ['ALS', 'BLS', 'FLY'].filter(t => $('#wSug' + t).checked);
      const sites = m.cands.filter(c => c.kind === 'existing' || $('#wSugNew').checked);
      const mode = $('#wMode').value;
      const picks = SIM.greedy(jobs, SIM.applyChanges(m.fleet, plan, m.cands), m.tm, opt, sites, tiers, 5, costs, mode);
      picks.forEach(p => plan.push({ count: 1, tier: p.tier, station: p.station }));
      $('#wSugNote').textContent = picks.length
        ? (mode === 'value' ? 'Ranked by improvement per 10,000 spent. Options needing an upgrade price we don\u2019t know yet (past level 1) were left out. ' : '') + 'Added one at a time: each pick is the single unit, anywhere, that most cuts patient waits given the picks before it. Sites close together score almost the same, so read each pick as "this area". Adding past a station’s bays means a level upgrade; no station goes over 6 units.'
        : 'No single added unit made a meaningful difference.';
      btn.disabled = false; btn.textContent = 'Suggest the next 5 units';
      savePlan();
    }, 30);
  });

  // ---------- wiring ----------
  document.querySelectorAll('#nav button').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + b.dataset.view));
    if (b.dataset.view === 'whatif') renderWhatIf();
    if (b.dataset.view === 'map') { initMap(); setTimeout(() => { map.invalidateSize(); renderMap(); }, 50); }
  }));
  $('#fSpeed').addEventListener('change', renderSummary);
  $('#cSearch').addEventListener('input', renderCalls);
  $('#fileInput').addEventListener('change', e => intake([...e.target.files]));
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => intake([...e.dataTransfer.files]));
  $('#clearData').addEventListener('click', async () => {
    if (!confirm('Erase all data stored by GCDES v2 in this browser?')) return;
    await dbClear(); Object.assign(S, { buildings: null, vehicles: null, missions: null, recording: null, meta: {} }); recompute();
  });

  loadAll();
})();
