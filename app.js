// Mehrstopp-Routenplaner – Prototyp
// Daten: Transitous (MOTIS 2 API), Karte: OpenStreetMap via Leaflet.
{
const API = 'https://api.transitous.org/api';
const MAX_STOPS = 10;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtT = d => new Date(d).toLocaleTimeString('de-AT', {hour:'2-digit', minute:'2-digit'});
const fmtD = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m/60)} h ${String(m%60).padStart(2,'0')} min`; };
const ll = p => `${p.lat},${p.lon}`;

// ---------- Zustand ----------
let stops = [];           // {id,name,lat,lon}
let legModes = {};        // "idA>idB" -> auto|walk|transit
let plan = null;          // berechnete Abschnitte
let busy = false;
// Wie stark Gehen bevorzugt wird: Gehen gewinnt, wenn Gehzeit <= Öffi-Zeit × f (oder unter der Schwelle „Immer gehen bis“)
const PREFS = {normal: {f: 1, txt: 'Normal'}, more: {f: 1.5, txt: 'Mehr gehen'}, lots: {f: 2.5, txt: 'Viel gehen'}, only: {f: Infinity, txt: 'Nur zu Fuß'}};
let walkPref = 'normal';
let lastM = null; // Matrix-Cache (gleiche Punkte, gleiche 5 Minuten)
const maxWalkSec = () => (+$('maxWalk').value || 0) * 60;
const prefersWalk = (w, t) => isFinite(w) && (walkPref === 'only' || w <= maxWalkSec() || w <= t * PREFS[walkPref].f);
const load = () => { try { const s = JSON.parse(localStorage.getItem('msr') || '{}');
  stops = s.stops || []; legModes = s.legModes || {};
  for (const k of ['endMode','maxWalk','dwell']) if (s[k] != null) $(k).value = s[k];
  if (PREFS[s.walkPref]) walkPref = s.walkPref;
} catch {} };
const save = () => { try { localStorage.setItem('msr', JSON.stringify({stops, legModes,
  endMode:$('endMode').value, maxWalk:$('maxWalk').value, dwell:$('dwell').value, walkPref})); } catch {} };

// ---------- API ----------
async function api(path, params) {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 30000);
  try {
    const r = await fetch(u, {signal: ctl.signal});
    if (!r.ok) { let m = r.status; try { m = (await r.json()).error || m; } catch {} throw new Error(`Transitous: ${m}`); }
    return await r.json();
  } catch (e) { if (e.name === 'AbortError') throw new Error('Zeitüberschreitung bei Transitous'); throw e; }
  finally { clearTimeout(to); }
}
const planCache = new Map();
async function planLeg(a, b, time) {
  const t = new Date(Math.ceil(time / 60000) * 60000);
  const key = `${ll(a)}|${ll(b)}|${t.getTime()}`;
  if (!planCache.has(key)) planCache.set(key, api('/v6/plan', {
    fromPlace: ll(a), toPlace: ll(b), time: t.toISOString(),
    maxDirectTime: 7200, directModes: 'WALK', language: 'de', searchWindow: 1800
  }).catch(e => { planCache.delete(key); throw e; }));
  return planCache.get(key);
}

// ---------- Karte ----------
const map = L.map('map', {zoomControl: true}).setView([48.2082, 16.3738], 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}).addTo(map);
const markers = L.layerGroup().addTo(map);
const lines = L.layerGroup().addTo(map);
const pin = (n, start) => L.divIcon({className: '', iconSize: [30, 30], iconAnchor: [15, 30],
  html: `<div class="pin${start ? ' start' : ''}"><span>${n}</span></div>`});

function decode(str, precision = 6) {
  let i = 0, lat = 0, lng = 0; const f = 10 ** precision, out = [];
  while (i < str.length) {
    for (const k of [0, 1]) {
      let res = 0, sh = 0, b;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << sh; sh += 5; } while (b >= 32);
      const d = (res & 1) ? ~(res >> 1) : (res >> 1);
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / f, lng / f]);
  }
  return out;
}

map.on('click', async e => {
  if (stops.length >= MAX_STOPS) return status(`Maximal ${MAX_STOPS} Punkte im Prototyp.`, true);
  const p = {id: crypto.randomUUID?.() || String(Date.now()), lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6),
    name: `Punkt ${e.latlng.lat.toFixed(4)}, ${e.latlng.lng.toFixed(4)}`};
  addStop(p);
  try { const r = await api('/v1/reverse-geocode', {place: `${p.lat},${p.lon}`});
    if (r?.[0]) { p.name = label(r[0]); renderStops(); save(); } } catch {}
});

// ---------- Suche ----------
const label = m => [m.name, m.houseNumber && !m.name.includes(m.houseNumber) ? m.houseNumber : ''].filter(Boolean).join(' ');
const area = m => [...new Set((m.areas || []).filter(a => a.default || (a.adminLevel >= 7 && a.adminLevel <= 9)).map(a => a.name))].slice(0, 2).concat(m.country && m.country !== 'AT' ? [m.country] : []).join(', ');
let sugg = [], sel = -1, timer, seq = 0;
$('q').addEventListener('input', () => {
  clearTimeout(timer);
  const q = $('q').value.trim();
  if (q.length < 3) return hideSugg();
  timer = setTimeout(async () => {
    const my = ++seq; const c = map.getCenter();
    try {
      const r = await api('/v1/geocode', {text: q, place: `${c.lat.toFixed(4)},${c.lng.toFixed(4)}`, numResults: 6, placeBias: 3, language: 'de'});
      if (my !== seq) return;
      sugg = r; sel = -1; showSugg();
    } catch (e) { status(e.message, true); }
  }, 350);
});
$('q').addEventListener('keydown', e => {
  if ($('sugg').hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + sugg.length) % sugg.length; showSugg(); }
  if (e.key === 'Escape') hideSugg();
});
$('search').addEventListener('submit', e => { e.preventDefault(); if (sugg.length) pick(sugg[Math.max(sel, 0)]); });
function showSugg() {
  const ul = $('sugg');
  ul.innerHTML = sugg.length ? sugg.map((m, i) => `<li role="option" data-i="${i}" aria-selected="${i === sel}">${esc(label(m))}<small>${esc([m.type === 'STOP' ? 'Haltestelle' : '', area(m)].filter(Boolean).join(' · '))}</small></li>`).join('')
    : '<li>Nichts gefunden</li>';
  ul.hidden = false;
}
function hideSugg() { $('sugg').hidden = true; sugg = []; }
$('sugg').addEventListener('click', e => { const li = e.target.closest('li[data-i]'); if (li) pick(sugg[+li.dataset.i]); });
document.addEventListener('click', e => { if (!e.target.closest('#search')) $('sugg').hidden = true; });
function pick(m) {
  if (stops.length >= MAX_STOPS) return status(`Maximal ${MAX_STOPS} Punkte im Prototyp.`, true);
  addStop({id: crypto.randomUUID?.() || String(Date.now()), name: label(m), lat: m.lat, lon: m.lon});
  $('q').value = ''; hideSugg(); map.setView([m.lat, m.lon], Math.max(map.getZoom(), 14));
}
$('locate').addEventListener('click', () => {
  if (!navigator.geolocation) return status('Standort nicht verfügbar.', true);
  status('Suche Standort …');
  navigator.geolocation.getCurrentPosition(pos => {
    const p = {id: 'me-' + Date.now(), name: 'Mein Standort', lat: +pos.coords.latitude.toFixed(6), lon: +pos.coords.longitude.toFixed(6)};
    stops.unshift(p); if (stops.length > MAX_STOPS) stops.pop();
    invalidate(); map.setView([p.lat, p.lon], 15); status('');
  }, () => status('Standort wurde nicht freigegeben.', true), {enableHighAccuracy: true, timeout: 10000});
});

// ---------- Stoppliste ----------
function addStop(p) { stops.push(p); invalidate(); }
function invalidate() { plan = null; $('result').hidden = true; lines.clearLayers(); renderStops(); save(); }
function renderStops() {
  const endMode = $('endMode').value;
  $('stops').innerHTML = stops.length ? stops.map((s, i) => `<li class="${i === 0 ? 'start' : ''}">
      <span class="n">${i + 1}</span>
      <span class="name" title="${esc(s.name)}">${esc(s.name)}${i === 0 ? ' <span class="note">Start</span>' : ''}${endMode === 'last' && i === stops.length - 1 && i > 0 ? ' <span class="note">Ziel</span>' : ''}</span>
      ${i > 0 ? `<button type="button" data-up="${i}" aria-label="Nach oben">↑</button>` : ''}
      <button type="button" data-del="${i}" aria-label="Entfernen">✕</button></li>`).join('')
    : '<li class="empty">Noch keine Punkte.</li>';
  markers.clearLayers();
  stops.forEach((s, i) => L.marker([s.lat, s.lon], {icon: pin(i + 1, i === 0), title: s.name}).addTo(markers));
  $('go').disabled = stops.length < 2 || busy;
}
function renderPref() {
  $('walkPref').innerHTML = Object.entries(PREFS).map(([k, p]) => `<button type="button" data-p="${k}" aria-pressed="${k === walkPref}">${p.txt}</button>`).join('');
}
$('walkPref').addEventListener('click', e => {
  const b = e.target.closest('button[data-p]'); if (!b || busy) return;
  walkPref = b.dataset.p; renderPref(); save();
  if (plan) optimize();
});
$('stops').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.del != null) stops.splice(+b.dataset.del, 1);
  if (b.dataset.up != null) { const i = +b.dataset.up; [stops[i - 1], stops[i]] = [stops[i], stops[i - 1]]; }
  invalidate();
});
$('clear').addEventListener('click', () => { stops = []; legModes = {}; invalidate(); status(''); });
for (const id of ['endMode', 'maxWalk', 'dwell']) $(id).addEventListener('change', () => { save(); renderStops(); if (plan && id !== 'endMode') replan(); });

function status(msg, err) { $('status').textContent = msg; $('status').className = err ? 'err' : ''; }

// ---------- Optimierung ----------
const departTime = () => { const v = $('depart').value; const d = v ? new Date(v) : new Date(); return isNaN(d) ? new Date() : d; };

async function matrix(time) {
  const n = stops.length, W = [], T = [];
  const many = stops.map(s => `${s.lat};${s.lon}`);
  for (let i = 0; i < n; i++) {
    status(`Reisezeiten berechnen … ${i + 1}/${n}`);
    const r = await api('/experimental/one-to-many-intermodal', {
      one: many[i], many: many.join(','), time: time.toISOString(), maxDirectTime: 7200, maxTravelTime: 240
    });
    W[i] = r.street_durations.map(d => d?.duration ?? Infinity);
    T[i] = r.transit_durations.map(o => (o && o.length) ? Math.min(...o.map(x => x.duration)) : Infinity);
    W[i][i] = T[i][i] = 0;
  }
  return {W, T};
}

// Kosten für die Reihenfolge: bei bevorzugtem Gehen zählen Fußwege „billiger“,
// damit Reihenfolgen mit gut gehbaren Abschnitten gewinnen.
function legCost(M, i, j) {
  const w = M.W[i][j], t = M.T[i][j];
  const mode = legModes[`${stops[i].id}>${stops[j].id}`] || 'auto';
  if (mode === 'walk') return w;
  if (mode === 'transit') return isFinite(t) ? t : w;
  if (walkPref === 'only') return w;
  return prefersWalk(w, t) ? w / PREFS[walkPref].f : Math.min(w, t);
}

// Held-Karp (exakt) für bis zu 10 Punkte
function bestOrder(C, endMode) {
  const n = C.length;
  const fixedEnd = endMode === 'last' && n > 2 ? n - 1 : -1;
  const free = []; for (let i = 1; i < n; i++) if (i !== fixedEnd) free.push(i);
  const k = free.length, F = 1 << k;
  const dp = Array.from({length: F}, () => new Float64Array(k).fill(Infinity));
  const par = Array.from({length: F}, () => new Int8Array(k).fill(-1));
  for (let j = 0; j < k; j++) dp[1 << j][j] = C[0][free[j]];
  for (let m = 1; m < F; m++) for (let j = 0; j < k; j++) {
    if (!(m & (1 << j)) || dp[m][j] === Infinity) continue;
    for (let x = 0; x < k; x++) {
      if (m & (1 << x)) continue;
      const nm = m | (1 << x), v = dp[m][j] + C[free[j]][free[x]];
      if (v < dp[nm][x]) { dp[nm][x] = v; par[nm][x] = j; }
    }
  }
  const tail = j => fixedEnd >= 0 ? C[free[j]][fixedEnd] : endMode === 'round' ? C[free[j]][0] : 0;
  let best = Infinity, bj = -1;
  if (k === 0) return {order: fixedEnd >= 0 ? [0, fixedEnd] : [0], cost: fixedEnd >= 0 ? C[0][fixedEnd] : 0};
  for (let j = 0; j < k; j++) { const v = dp[F - 1][j] + tail(j); if (v < best) { best = v; bj = j; } }
  const seq = []; let m = F - 1, j = bj;
  while (j >= 0) { seq.push(free[j]); const pj = par[m][j]; m &= ~(1 << j); j = pj; }
  const order = [0, ...seq.reverse()]; if (fixedEnd >= 0) order.push(fixedEnd);
  return {order, cost: best};
}

$('go').addEventListener('click', optimize);
async function optimize() {
  if (busy || stops.length < 2) return;
  busy = true; $('go').disabled = true; $('result').hidden = true; lines.clearLayers();
  try {
    const t0 = departTime();
    const mKey = stops.map(ll).join('|') + '@' + Math.round(t0 / 300000);
    if (lastM?.key !== mKey) lastM = {key: mKey, M: await matrix(t0)};
    const M = lastM.M;
    const C = stops.map((_, i) => stops.map((_, j) => legCost(M, i, j)));
    const {order, cost} = bestOrder(C, $('endMode').value);
    if (!isFinite(cost)) {
      const bad = stops.find((s, i) => C[i].every((v, j) => j === i || !isFinite(v)));
      throw new Error(bad ? `„${bad.name}“ ist von den anderen Punkten aus nicht erreichbar (zu weit oder keine Verbindung). Bitte prüfen.`
        : 'Für mindestens einen Abschnitt wurde keine Verbindung gefunden.');
    }
    const before = stops.map(s => s.id).join();
    stops = order.map(i => stops[i]);
    const changed = before !== stops.map(s => s.id).join();
    renderStops(); save();
    await replan(changed ? 'Reihenfolge optimiert.' : 'Deine Reihenfolge ist schon die beste.');
  } catch (e) { status(e.message, true); }
  finally { busy = false; renderStops(); }
}

// Abschnitte zeitlich hintereinander mit echten Fahrplänen berechnen
async function replan(note = '') {
  const dwell = (+$('dwell').value || 0) * 60000;
  const route = $('endMode').value === 'round' && stops.length > 1 ? [...stops, stops[0]] : stops;
  let t = departTime().getTime();
  const legs = [];
  $('go').disabled = true;
  try {
    for (let i = 0; i < route.length - 1; i++) {
      const a = route[i], b = route[i + 1], key = `${a.id}>${b.id}`;
      status(`Abschnitt ${i + 1}/${route.length - 1} planen …`);
      const r = await planLeg(a, b, t);
      const walk = r.direct?.find(x => x.legs.every(l => l.mode === 'WALK'));
      const its = (r.itineraries || []).filter(x => x.legs.some(l => l.mode !== 'WALK'))
        .sort((x, y) => new Date(x.endTime) - new Date(y.endTime));
      const tr = its[0];
      const want = legModes[key] || 'auto';
      let use = want;
      if (want === 'auto') {
        const tDur = tr ? (new Date(tr.endTime) - t) / 1000 : Infinity;
        use = walk && prefersWalk(walk.duration, tDur) ? 'walk' : tr ? 'transit' : 'walk';
      }
      const it = use === 'walk' ? walk : tr;
      if (!it) throw new Error(`Keine ${use === 'walk' ? 'Fußroute (max. 2 h)' : 'Öffi-Verbindung'} von „${a.name}“ nach „${b.name}“ gefunden.`);
      const start = use === 'walk' ? t : +new Date(it.startTime);
      const end = use === 'walk' ? t + it.duration * 1000 : +new Date(it.endTime);
      legs.push({a, b, key, want, use, it, start, end, t, hasWalk: !!walk, hasTransit: !!tr,
        walkMin: walk ? walk.duration : null, trMin: tr ? (new Date(tr.endTime) - t) / 1000 : null});
      t = end + (i < route.length - 2 ? dwell : 0);
    }
    plan = {legs, start: departTime().getTime(), end: t};
    renderPlan(); status(note);
  } catch (e) { status(e.message, true); }
  finally { $('go').disabled = stops.length < 2; }
}

// ---------- Ergebnis ----------
const gmLink = (a, b, mode) => `https://www.google.com/maps/dir/?api=1&origin=${ll(a)}&destination=${ll(b)}&travelmode=${mode === 'walk' ? 'walking' : 'transit'}`;
function renderPlan() {
  const {legs} = plan;
  const total = (legs.at(-1).end - plan.start) / 1000;
  const nTr = legs.filter(l => l.use === 'transit').length;
  $('sumTitle').textContent = `${fmtD(total)} · Ankunft ${fmtT(legs.at(-1).end)}`;
  $('sumSub').textContent = `${legs.length} Abschnitte, davon ${legs.length - nTr} zu Fuß und ${nTr} mit Öffis. Abfahrt ${fmtT(plan.start)}.`;
  let html = '';
  legs.forEach((l, i) => {
    if (i === 0) html += `<li class="stop"><time>${fmtT(plan.start)}</time><span>${esc(l.a.name)}</span></li>`;
    const opt = (m, txt, ok) => `<button type="button" data-k="${esc(l.key)}" data-m="${m}" aria-pressed="${l.want === m}" ${ok ? '' : 'disabled'}>${txt}</button>`;
    const autoTxt = l.want === 'auto' ? ` (${l.use === 'walk' ? 'zu Fuß' : 'Öffis'})` : '';
    html += `<li class="leg ${l.use}"><div class="seg">${opt('auto', 'Auto' + autoTxt, true)}${opt('walk', 'Zu Fuß' + (l.walkMin ? ' ' + fmtD(l.walkMin) : ''), l.hasWalk)}${opt('transit', 'Öffis' + (l.trMin ? ' ' + fmtD(l.trMin) : ''), l.hasTransit)}<span class="dur">${fmtD((l.end - l.t) / 1000)}</span></div>`;
    html += `<ul class="steps">${l.it.legs.map(s => s.mode === 'WALK'
      ? `<li><span class="t">${fmtT(s.startTime)}</span><span>Gehen ${fmtD(s.duration)}${s.distance ? ` (${(s.distance / 1000).toFixed(1).replace('.', ',')} km)` : ''}${s.to?.name && s.to.name !== 'END' ? ` bis ${esc(s.to.name)}` : ''}</span></li>`
      : `<li><span class="t">${fmtT(s.startTime)}</span><span><span class="badge" style="${s.routeColor ? `background:#${esc(s.routeColor)};color:#${esc(s.routeTextColor || 'fff')}` : ''}">${esc(s.displayName || s.routeShortName || s.mode)}</span> ${esc(s.from.name)} → ${esc(s.to.name)}${s.headsign ? ` <span class="note">Richtung ${esc(s.headsign)}</span>` : ''} <span class="t">an ${fmtT(s.endTime)}</span></span></li>`).join('')}</ul>`;
    if (l.start > l.t + 60000 && l.use === 'transit') html += `<p class="note">Wartezeit bis zur Abfahrt eingerechnet.</p>`;
    html += `<a class="gm" href="${gmLink(l.a, l.b, l.use)}" target="_blank" rel="noopener">In Google Maps öffnen</a></li>`;
    html += `<li class="stop"><time>${fmtT(l.end)}</time><span>${esc(l.b.name)}</span></li>`;
  });
  $('legs').innerHTML = html;
  const r = legs.map(l => l.a).concat(legs.at(-1).b);
  $('gmAll').href = `https://www.google.com/maps/dir/?api=1&origin=${ll(r[0])}&destination=${ll(r.at(-1))}&travelmode=walking` +
    (r.length > 2 ? `&waypoints=${r.slice(1, -1).slice(0, 9).map(ll).join('%7C')}` : '');
  $('result').hidden = false;
  // Linien
  lines.clearLayers(); const all = [];
  for (const l of legs) for (const s of l.it.legs) {
    if (!s.legGeometry?.points) continue;
    const pts = decode(s.legGeometry.points, s.legGeometry.precision || 6); all.push(...pts);
    const walk = s.mode === 'WALK';
    L.polyline(pts, walk ? {color: '#2a6fdb', weight: 5, dashArray: '2 9', lineCap: 'round'}
      : {color: s.routeColor ? '#' + s.routeColor : '#14213d', weight: 6, opacity: .9}).addTo(lines);
  }
  if (all.length) map.fitBounds(all, {padding: [24, 24]});
}
$('legs').addEventListener('click', e => {
  const b = e.target.closest('button[data-m]'); if (!b || busy) return;
  legModes[b.dataset.k] = b.dataset.m; save(); replan();
});

// ---------- Start ----------
load(); renderPref(); renderStops();
if (stops.length) map.fitBounds(stops.map(s => [s.lat, s.lon]), {padding: [40, 40], maxZoom: 15});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
