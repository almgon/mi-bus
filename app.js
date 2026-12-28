// Mi Bus — tiempos de espera en Madrid: EMT (tiempo real), Cercanías (horario + retrasos) y Metro (frecuencia estimada)
'use strict';
{
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  // ================= almacenamiento =================
  const store = {
    get(k, d) { try { const v = localStorage.getItem('mibus.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('mibus.' + k, JSON.stringify(v)); } catch {} }
  };
  const DEF = { mode: 'user', c1: '', c2: '', apiBase: '', interval: 30, pace: 5, autoPlace: true, proxy: '', hereMax: 6 };
  let cfg = { ...DEF, ...store.get('cfg', {}) };
  const uid = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // places: [{id, name, lat, lon, addr, stops:[{type:'emt'|'cer'|'metro', id, name, alias, lines, allLines, lat, lon}]}]
  let places = store.get('places', null);
  if (!places) {
    const old = store.get('groups', null) || [{ id: uid(), name: 'Casa', stops: store.get('favs', []) }, { id: uid(), name: 'Trabajo', stops: [] }];
    places = old.map(g => ({ id: g.id, name: g.name, lat: null, lon: null, addr: '', stops: (g.stops || []).map(s => ({ type: 'emt', ...s })) }));
  }
  let ui = { place: 'here', mode: 'all', ...store.get('ui', {}) };
  const save = () => { store.set('places', places); store.set('ui', ui); };
  save();
  const HERE = 'here';
  const curPlace = () => places.find(p => p.id === ui.place) || null;

  // ================= utilidades =================
  const toRad = d => d * Math.PI / 180;
  function dist(a, b) { // metros
    if (!a || !b || a.lat == null || b.lat == null) return null;
    const R = 6371000, dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const walkMin = m => m == null ? null : Math.max(1, Math.round(m * 1.3 / (cfg.pace * 1000 / 60)));
  const nowS = () => Math.floor(Date.now() / 1000);
  function fmt(secs) {
    if (!isFinite(secs)) return '—';
    if (secs >= 999999) return '+20';
    if (secs < 60) return '<1';
    return String(Math.round(secs / 60));
  }
  function msg(el, text, err) { el.hidden = !text; el.textContent = text || ''; el.classList.toggle('err', !!err); }
  function explain(e) {
    if (e instanceof TypeError) return 'No se pudo conectar. Revisa la conexión, o el proxy en Ajustes.';
    return e.message || String(e);
  }
  const stopTitle = s => s.alias || s.name || 'Parada ' + s.id;
  const KIND = { emt: '🚌', cer: '🚆', metro: 'Ⓜ️' };

  // ================= ubicación =================
  let gps = null; // {lat, lon, acc, at}
  function getPos(maxAgeMs = 30000) {
    if (gps && Date.now() - gps.at < maxAgeMs) return Promise.resolve(gps);
    return new Promise((res, rej) => {
      if (!navigator.geolocation) return rej(new Error('Este navegador no permite la ubicación.'));
      navigator.geolocation.getCurrentPosition(p => {
        gps = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() };
        res(gps);
      }, e => rej(new Error('No se pudo obtener la ubicación (' + e.message + '). Permite la ubicación para Safari.')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 20000 });
    });
  }

  // ================= API EMT =================
  const base = () => (cfg.apiBase || 'https://openapi.emtmadrid.es').replace(/\/+$/, '');
  let token = store.get('token', null);
  async function login() {
    if (!cfg.c1 || !cfg.c2) throw new Error('Falta configurar el acceso a la EMT en Ajustes.');
    const headers = cfg.mode === 'client' ? { 'X-ClientId': cfg.c1, 'passKey': cfg.c2 } : { 'email': cfg.c1, 'password': cfg.c2 };
    const r = await fetch(base() + '/v1/mobilitylabs/user/login/', { headers });
    const j = await r.json().catch(() => ({}));
    const d = j.data && j.data[0];
    if (!d || !d.accessToken) throw new Error('No se pudo iniciar sesión en la EMT: ' + (j.description || r.status));
    token = { value: d.accessToken, exp: Date.now() + ((Number(d.tokenSecExpiration) || 3600) - 120) * 1000 };
    store.set('token', token);
    return token.value;
  }
  const getToken = force => (!force && token && token.exp > Date.now()) ? Promise.resolve(token.value) : login();
  async function api(path, opts = {}, retry = true) {
    const t = await getToken();
    const r = await fetch(base() + path, {
      method: opts.method || 'GET',
      headers: { accessToken: t, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const j = await r.json().catch(() => ({}));
    if (retry && (r.status === 401 || r.status === 403 || j.code === '80' || j.code === '81')) { await getToken(true); return api(path, opts, false); }
    if (!r.ok) throw new Error('Error de la API EMT (' + r.status + ')');
    return j;
  }
  const ymd = () => { const d = new Date(); return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };
  const coords = g => (g && g.coordinates) ? { lat: Number(g.coordinates[1]), lon: Number(g.coordinates[0]) } : {};

  async function emtArrivals(stopId) {
    const j = await api(`/v2/transport/busemtmad/stops/${encodeURIComponent(stopId)}/arrives/`, {
      method: 'POST',
      body: { cultureInfo: 'ES', Text_StopRequired_YN: 'Y', Text_EstimationsRequired_YN: 'Y', Text_IncidencesRequired_YN: 'N', DateTime_Referenced_Incidencies_YYYYMMDD: ymd() }
    });
    const d = (j.data && j.data[0]) || {};
    const info = (d.StopInfo && d.StopInfo[0]) || {};
    return {
      name: info.stopName || info.Description || '', ...coords(info.geometry),
      list: (d.Arrive || []).map(a => ({ line: String(a.line), dest: a.destination || '', secs: Number(a.estimateArrive) }))
    };
  }
  async function emtNearby(lat, lon, radius) {
    const j = await api(`/v2/transport/busemtmad/stops/arroundxy/${lon.toFixed(6)}/${lat.toFixed(6)}/${radius}/`);
    return (j.data || []).map(s => ({
      type: 'emt', id: String(s.stopId), name: s.stopName || '', ...coords(s.geometry), meters: s.metersToPoint,
      lines: [...new Set((s.lines || []).map(l => String(l.label || l.line)))]
    }));
  }
  async function emtDetail(id) {
    const j = await api(`/v2/transport/busemtmad/stops/${encodeURIComponent(id)}/detail/`);
    const s = j.data && j.data[0] && j.data[0].stops && j.data[0].stops[0];
    if (!s) throw new Error('No existe la parada EMT ' + id);
    return { type: 'emt', id: String(s.stop || id), name: s.name || '', ...coords(s.geometry), lines: [...new Set((s.dataLine || []).map(l => String(l.label || l.line)))] };
  }

  // ================= datos de Cercanías y Metro (generados por la GitHub Action) =================
  let stations = null;
  async function getStations() {
    if (stations) return stations;
    try {
      const r = await fetch('data/stations.json', { cache: 'no-cache' });
      stations = r.ok ? await r.json() : [];
    } catch { stations = []; }
    return stations;
  }
  const fileId = id => encodeURIComponent(String(id).replace(/\//g, '_'));
  const fileCache = {}; // key -> {day, data}
  async function staticFile(kind, id) {
    const key = kind + ':' + id, today = ymd();
    if (fileCache[key] && fileCache[key].day === today) return fileCache[key].data;
    const r = await fetch(`data/${kind}/${fileId(id)}.json`, { cache: 'no-cache' });
    if (!r.ok) throw new Error('Sin horarios para esta estación (¿se ha ejecutado la actualización de datos?)');
    const data = await r.json();
    fileCache[key] = { day: today, data };
    return data;
  }
  let delays = { at: 0, map: null, err: null };
  async function renfeDelays() {
    if (!cfg.proxy) return null;
    if (Date.now() - delays.at < 20000) return delays.map;
    try {
      const r = await fetch(cfg.proxy.replace(/\/+$/, '') + '/renfe/delays');
      const j = await r.json();
      delays = { at: Date.now(), map: j.delays || {}, err: null };
    } catch (e) { delays = { at: Date.now(), map: null, err: e }; }
    return delays.map;
  }
  async function cerArrivals(id) {
    const [deps, dl] = await Promise.all([staticFile('cer', id), renfeDelays()]);
    const now = nowS(), list = [];
    for (const d of deps) {
      const delay = dl ? (dl[d.trip] ?? null) : null;
      const t = d.t + (delay || 0);
      if (t < now - 30) continue;
      if (t > now + 3 * 3600) break;
      list.push({ line: d.line, dest: d.dest, secs: t - now, rt: delay != null, delay });
    }
    return { list, rt: !!dl };
  }
  async function metroArrivals(id) {
    const groups = await staticFile('metro', id);
    const now = nowS(), list = [];
    const best = {};
    for (const g of groups) {
      const sod = now - g.midnight; // segundos desde la medianoche de ese día de servicio
      let pick = null;
      for (const [a, b, h] of g.w) {
        if (sod >= a && sod <= b) { pick = { head: h, wait: h / 2 }; break; }
        if (a > sod) { pick = { head: h, wait: a - sod, first: true }; break; }
      }
      if (!pick || pick.wait > 6 * 3600) continue;
      const k = g.line + '|' + g.dest;
      if (!best[k] || pick.wait < best[k].wait) best[k] = { ...pick, line: g.line, dest: g.dest, color: g.color };
    }
    for (const b of Object.values(best)) list.push({ line: b.line, dest: b.dest, secs: b.wait, est: true, head: b.head, first: b.first, color: b.color });
    return { list };
  }

  // ================= navegación =================
  function go(view) {
    for (const v of ['home', 'search', 'settings']) $('view-' + v).hidden = v !== view;
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.go === view));
    if (view === 'home') { renderGroups(); refresh(); }
    if (view === 'search') { renderTargets(); renderNear(); }
    if (view === 'settings') showDataInfo();
  }
  document.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) go(b.dataset.go); });

  // ================= barra de lugares =================
  function renderGroups() {
    const chip = (id, label) => `<button role="tab" data-group="${esc(id)}" class="${id === ui.place ? 'on' : ''}" aria-selected="${id === ui.place}">${label}${id === ui.place && id !== HERE ? '<span class="pen" aria-label="Editar lugar">✎</span>' : ''}</button>`;
    $('groupBar').innerHTML = chip(HERE, '📍 Aquí') + places.map(p => chip(p.id, esc(p.name))).join('') +
      '<button class="add" data-newgroup aria-label="Nuevo lugar">＋</button>';
    $('modeAll').classList.toggle('on', ui.mode === 'all');
    $('modeStop').classList.toggle('on', ui.mode !== 'all');
  }
  $('groupBar').addEventListener('click', e => {
    if (e.target.closest('[data-newgroup]')) return openPlaceDialog(null);
    const b = e.target.closest('[data-group]');
    if (!b) return;
    if (b.dataset.group === ui.place && ui.place !== HERE) return openPlaceDialog(curPlace());
    ui.place = b.dataset.group; save();
    renderGroups(); refresh(true);
  });
  $('modeAll').addEventListener('click', () => { ui.mode = 'all'; save(); renderGroups(); renderHome(); });
  $('modeStop').addEventListener('click', () => { ui.mode = 'stop'; save(); renderGroups(); renderHome(); });

  // ---------- diálogo de lugar ----------
  let placeEditing = null, placeDraft = null;
  function showPlaceLoc() {
    $('placeLoc').textContent = placeDraft.lat != null
      ? '✓ Ubicación: ' + (placeDraft.addr || `${placeDraft.lat.toFixed(5)}, ${placeDraft.lon.toFixed(5)}`)
      : 'Sin ubicación: el tiempo andando se calculará desde donde estés.';
  }
  function openPlaceDialog(p) {
    placeEditing = p;
    placeDraft = p ? { lat: p.lat, lon: p.lon, addr: p.addr } : { lat: null, lon: null, addr: '' };
    $('groupTitle').textContent = p ? 'Editar lugar' : 'Nuevo lugar';
    $('groupName').value = p ? p.name : '';
    $('addrInput').value = '';
    $('addrResults').innerHTML = '';
    $('groupDelete').hidden = !p;
    showPlaceLoc();
    $('groupDialog').showModal();
  }
  async function searchAddress() {
    const q = $('addrInput').value.trim();
    if (!q) return;
    $('addrResults').innerHTML = '<p class="muted small">Buscando…</p>';
    try {
      const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=es&viewbox=-4.1,40.75,-3.3,40.2&q=' + encodeURIComponent(q);
      const r = await fetch(url, { headers: { 'Accept-Language': 'es' } });
      const list = await r.json();
      $('addrResults').innerHTML = list.length ? list.map((a, i) =>
        `<button type="button" class="addr" data-i="${i}">${esc(a.display_name)}</button>`).join('') : '<p class="muted small">No encontrada. Prueba con calle, número y "Madrid".</p>';
      $('addrResults').onclick = e => {
        const b = e.target.closest('[data-i]');
        if (!b) return;
        const a = list[b.dataset.i];
        placeDraft = { lat: Number(a.lat), lon: Number(a.lon), addr: a.display_name.split(',').slice(0, 3).join(',') };
        $('addrResults').innerHTML = '';
        showPlaceLoc();
      };
    } catch (e) { $('addrResults').innerHTML = `<p class="muted small">${esc(explain(e))}</p>`; }
  }
  $('addrBtn').addEventListener('click', searchAddress);
  $('addrInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); searchAddress(); } });
  $('hereBtn').addEventListener('click', async () => {
    $('placeLoc').textContent = 'Obteniendo ubicación…';
    try { const g = await getPos(0); placeDraft = { lat: g.lat, lon: g.lon, addr: 'mi ubicación al guardarlo' }; showPlaceLoc(); }
    catch (e) { $('placeLoc').textContent = explain(e); }
  });
  $('groupDialog').addEventListener('close', () => {
    const v = $('groupDialog').returnValue, name = $('groupName').value.trim();
    if (v === 'ok' && name) {
      if (placeEditing) Object.assign(placeEditing, { name, ...placeDraft });
      else { const p = { id: uid(), name, ...placeDraft, stops: [] }; places.push(p); ui.place = p.id; }
    } else if (v === 'delete' && placeEditing) {
      places = places.filter(p => p !== placeEditing);
      ui.place = HERE;
    }
    placeEditing = null; save(); renderGroups(); refresh(true);
  });

  // ================= origen y paradas del lugar actual =================
  // Devuelve {origin:{lat,lon}|null, label, stops:[...]}
  let hereCache = { key: '', at: 0, stops: [] };
  async function context() {
    const p = curPlace();
    if (!p) { // Aquí
      const g = await getPos();
      const key = g.lat.toFixed(3) + ',' + g.lon.toFixed(3);
      if (hereCache.key !== key || Date.now() - hereCache.at > 300000) {
        const radius = 500;
        const [emt, st] = await Promise.all([
          cfg.c1 ? emtNearby(g.lat, g.lon, radius).catch(() => []) : [],
          getStations()
        ]);
        const rail = st.filter(s => (dist(g, s) ?? 1e9) <= 900).map(s => ({ ...s }));
        const all = [...emt, ...rail].map(s => ({ ...s, m: dist(g, s) ?? s.meters ?? 1e9 })).sort((a, b) => a.m - b.m);
        // las más cercanas, pero siempre incluye la estación de tren/metro más próxima si existe
        const picked = all.slice(0, cfg.hereMax);
        for (const t of ['metro', 'cer']) {
          const near = all.find(s => s.type === t);
          if (near && !picked.includes(near)) picked.push(near);
        }
        hereCache = { key, at: Date.now(), stops: picked };
      }
      return { origin: g, label: `Desde tu ubicación (±${Math.round(g.acc)} m)`, stops: hereCache.stops };
    }
    let origin = null, label = '';
    let g = null;
    try { g = await getPos(); } catch {}
    if (p.lat != null) {
      const d = g ? dist(g, p) : null;
      if (d != null && d < 300) { origin = g; label = `Estás en ${p.name}: tiempo andando desde tu ubicación`; }
      else { origin = { lat: p.lat, lon: p.lon }; label = `Tiempo andando desde ${p.name}${p.addr ? ' (' + p.addr + ')' : ''}`; }
    } else if (g) { origin = g; label = `Tiempo andando desde tu ubicación (${p.name} no tiene dirección)`; }
    else label = `Añade una dirección a ${p.name} para ver el tiempo andando`;
    return { origin, label, stops: p.stops };
  }

  // ================= carga de llegadas =================
  let cache = {}; // type:id -> {list, error, ...}
  const ck = s => s.type + ':' + s.id;
  async function load(s) {
    try {
      let r;
      if (s.type === 'emt') {
        r = await emtArrivals(s.id);
        if (r.name && !s.name) s.name = r.name;
        if (r.lat && s.lat == null) { s.lat = r.lat; s.lon = r.lon; }
      } else if (s.type === 'cer') r = await cerArrivals(s.id);
      else r = await metroArrivals(s.id);
      cache[ck(s)] = r;
    } catch (e) { cache[ck(s)] = { ...(cache[ck(s)] || {}), error: explain(e) }; }
  }

  // agrupa por línea+destino y calcula si llegas andando
  function rowsFor(s, origin) {
    const c = cache[ck(s)];
    if (!c || !c.list) return [];
    const walk = walkMin(dist(origin, s));
    const by = {};
    for (const a of c.list) {
      if (s.lines && s.lines.length && !s.lines.includes(a.line)) continue;
      const k = a.line + '|' + a.dest;
      (by[k] = by[k] || { ...a, t: [], stop: s, walk }).t.push(a.secs);
    }
    return Object.values(by).map(r => {
      r.t.sort((x, y) => x - y);
      if (r.est) { // metro: tiempo estimado hasta subir = andar + espera media
        r.catchAt = (walk || 0) * 60 + (r.first ? Math.max(0, r.secs - (walk || 0) * 60) : r.head / 2);
        return r;
      }
      if (walk == null) { r.status = null; r.catchAt = r.t[0]; return r; }
      const ok = r.t.findIndex(t => t < 999999 && t / 60 - walk >= 0);
      const margin = r.t[0] / 60 - walk;
      r.status = r.t[0] >= 999999 ? 'far' : margin >= 2 ? 'ok' : margin >= 0 ? 'tight' : 'miss';
      r.nextOk = ok > 0 ? r.t[ok] : null;
      r.catchAt = ok >= 0 ? r.t[ok] : Infinity;
      return r;
    });
  }

  function badge(r, type) {
    const color = r.color ? '#' + r.color.replace('#', '') : '';
    const cls = type === 'emt' ? (/^N/i.test(r.line) ? 'n' : 'emt') : type;
    return `<span class="badge ${cls}"${color ? ` style="background:${esc(color)}"` : ''}>${type === 'metro' ? 'L' : ''}${esc(r.line)}</span>`;
  }
  function rowHtml(r, showStop, best) {
    const type = r.stop.type;
    let main, sub = '';
    if (r.est) {
      main = r.first ? `<span class="min est">~${esc(fmt(r.secs))}</span> <span class="next">min</span>`
                     : `<span class="min est">~${esc(Math.round(r.head / 60))}</span> <span class="next">min</span>`;
      sub = r.first ? 'primer tren (horario)' : `cada ~${Math.round(r.head / 60)} min`;
    } else {
      const soon = r.t[0] < 180;
      main = `<span class="min${soon ? ' soon' : ''}">${esc(fmt(r.t[0]))}</span> <span class="next">min</span>`;
      const tag = type === 'cer' ? (r.rt ? (r.delay > 59 ? ` · +${Math.round(r.delay / 60)} retraso` : ' · en hora') : ' · programado') : '';
      if (r.status === 'ok') sub = '🟢 llegas' + tag;
      else if (r.status === 'tight') sub = '🟡 justo' + tag;
      else if (r.status === 'miss') sub = '🔴 no llegas' + (r.nextOk ? ` · sig. ${fmt(r.nextOk)} min` : '') + tag;
      else sub = (r.t[1] != null ? `luego ${fmt(r.t[1])} min` : '') + tag;
    }
    const walk = r.walk != null ? ` · 🚶 ${r.walk} min` : '';
    return `<div class="arr${best ? ' best' : ''}${r.status === 'miss' && !r.nextOk ? ' dim' : ''}">
      ${badge(r, type)}
      <span class="dest">${esc(r.dest)}</span>
      <span class="times">${main}<br><span class="next">${esc(sub)}</span></span>
      <span class="where">${showStop ? `${KIND[type]} ${esc(stopTitle(r.stop))}` : ''}${esc(walk)}</span>
    </div>`;
  }

  let ctx = null;
  function renderHome() {
    const stops = ctx ? ctx.stops : [];
    $('originLine').textContent = ctx ? ctx.label : '';
    const p = curPlace();
    $('emptyHome').hidden = !(p && !stops.length);
    if (!stops.length) { $('favList').innerHTML = ''; return; }
    const origin = ctx.origin;

    if (ui.mode === 'all') {
      const rows = stops.flatMap(s => rowsFor(s, origin)).sort((a, b) => a.catchAt - b.catchAt);
      const errs = stops.filter(s => cache[ck(s)]?.error);
      const loading = stops.some(s => !cache[ck(s)]);
      const edits = p ? stops.map(s => `<button class="chip" data-edit="${esc(ck(s))}">✎ ${KIND[s.type]} ${esc(stopTitle(s))}</button>`).join('') : '';
      const title = p ? p.name : 'Cerca de ti';
      $('favList').innerHTML = `<article class="stop">
        <header><h2>${esc(title)}<small>${stops.length} paradas · arriba, el primero que puedes coger</small></h2></header>
        ${rows.length ? rows.map((r, i) => rowHtml(r, true, i === 0 && isFinite(r.catchAt))).join('')
          : `<div class="note">${loading ? 'Cargando…' : 'Sin servicios previstos ahora mismo.'}</div>`}
        ${errs.map(s => `<div class="note">⚠️ ${esc(stopTitle(s))}: ${esc(cache[ck(s)].error)}</div>`).join('')}
      </article>
      ${p ? `<div class="chips">${edits}</div>` : '<p class="muted small">Para guardar paradas de aquí, usa Buscar.</p>'}`;
      return;
    }
    $('favList').innerHTML = stops.map(s => {
      const c = cache[ck(s)];
      let body;
      if (!c) body = '<div class="note">Cargando…</div>';
      else if (c.error) body = `<div class="note">⚠️ ${esc(c.error)}</div>`;
      else {
        const rows = rowsFor(s, origin).sort((a, b) => a.catchAt - b.catchAt);
        body = rows.length ? rows.map(r => rowHtml(r, false)).join('') : '<div class="note">Sin servicios previstos ahora mismo.</div>';
      }
      const w = walkMin(dist(origin, s));
      const sub = (s.type === 'emt' ? 'nº ' + s.id : s.type === 'cer' ? 'Cercanías' : 'Metro') + (w != null ? ` · 🚶 ${w} min` : '') + (s.lines?.length && p ? ' · líneas ' + s.lines.join(', ') : '');
      return `<article class="stop">
        <header><h2>${KIND[s.type]} ${esc(stopTitle(s))}<small>${esc(sub)}</small></h2>
        ${p ? `<button class="edit" data-edit="${esc(ck(s))}" aria-label="Editar parada">✎</button>` : ''}</header>
        ${body}</article>`;
    }).join('');
  }

  let busy = false, lastOk = 0;
  async function refresh(resetCtx) {
    if (busy) return;
    busy = true; $('refreshBtn').classList.add('spin');
    msg($('homeMsg'), '');
    if (resetCtx) { ctx = null; renderHome(); }
    try {
      ctx = await context();
      if (ctx.stops.some(s => s.type === 'emt') && !cfg.c1) msg($('homeMsg'), 'Configura tu acceso a la EMT en Ajustes para ver los autobuses.');
      renderHome();
      await Promise.all(ctx.stops.map(load));
      save();
      lastOk = Date.now();
      $('updated').textContent = new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (cfg.proxy && delays.err && ctx.stops.some(s => s.type === 'cer')) msg($('homeMsg'), 'No se pudieron leer los retrasos de Cercanías: se muestra el horario programado.');
    } catch (e) { msg($('homeMsg'), explain(e), true); }
    busy = false; $('refreshBtn').classList.remove('spin');
    renderHome();
  }
  $('refreshBtn').addEventListener('click', () => { gps = null; hereCache.at = 0; refresh(); });

  let timer = null;
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden && !$('view-home').hidden) refresh(); }, (cfg.interval || 30) * 1000);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastOk > 10000 && !$('view-home').hidden) { gps = null; autoSelect().then(() => refresh()); }
  });

  // al abrir: si estás junto a un lugar guardado, mostrarlo; si no, «Aquí»
  async function autoSelect() {
    if (!cfg.autoPlace) return;
    try {
      const g = await getPos();
      let best = null;
      for (const p of places) { const d = dist(g, p); if (d != null && d < 200 && (!best || d < best.d)) best = { p, d }; }
      const target = best ? best.p.id : HERE;
      if (target !== ui.place) { ui.place = target; save(); renderGroups(); ctx = null; }
    } catch {}
  }

  // ================= editar parada =================
  let editing = null;
  $('favList').addEventListener('click', async e => {
    const b = e.target.closest('[data-edit]');
    if (!b || !curPlace()) return;
    editing = curPlace().stops.find(s => ck(s) === b.dataset.edit);
    if (!editing) return;
    $('linesTitle').textContent = KIND[editing.type] + ' ' + (editing.name || 'Parada') + (editing.type === 'emt' ? ' · nº ' + editing.id : '');
    $('aliasInput').value = editing.alias || '';
    let all = [...new Set([...(editing.allLines || []), ...(cache[ck(editing)]?.list || []).map(a => a.line), ...(editing.lines || [])])];
    if (!all.length && editing.type === 'emt') { try { all = (await emtDetail(editing.id)).lines; } catch {} }
    all.sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    $('linesBox').innerHTML = all.length
      ? all.map(l => `<label><input type="checkbox" value="${esc(l)}" ${editing.lines?.includes(l) ? 'checked' : ''}> ${esc(l)}</label>`).join('')
      : '<span class="muted">No se pudieron cargar las líneas.</span>';
    $('linesDialog').showModal();
  });
  $('linesDialog').addEventListener('close', () => {
    if (!editing) return;
    const v = $('linesDialog').returnValue, p = curPlace();
    if (v === 'remove') p.stops = p.stops.filter(s => s !== editing);
    else if (v === 'ok') {
      editing.lines = [...$('linesBox').querySelectorAll('input:checked')].map(i => i.value);
      editing.alias = $('aliasInput').value.trim();
    }
    save(); editing = null; ctx = null; refresh();
  });

  // ================= buscar =================
  const target = () => places.find(p => p.id === $('targetGroup').value) || places[0];
  const inTarget = s => target() && target().stops.some(x => x.type === s.type && x.id === s.id);
  function renderTargets() {
    if (!places.length) places.push({ id: uid(), name: 'Casa', lat: null, lon: null, addr: '', stops: [] });
    const sel = places.some(p => p.id === ui.place) ? ui.place : places[0].id;
    $('targetGroup').innerHTML = places.map(p => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  }
  $('targetGroup').addEventListener('change', renderNear);

  let lastNear = [];
  function renderNear() {
    $('nearList').innerHTML = lastNear.map((s, i) => `
      <div class="near">
        <div><b>${KIND[s.type]} ${esc(s.name)} ${s.type === 'emt' ? `<span class="muted">· nº ${esc(s.id)}</span>` : ''}</b>
        <span class="lines">${s.m != null && s.m < 1e8 ? esc(Math.round(s.m)) + ' m · ' : ''}${s.type === 'metro' ? 'Metro' : s.type === 'cer' ? 'Cercanías' : 'Líneas'}: ${esc((s.lines || []).join(', ') || '—')}</span></div>
        <button data-toggle="${i}" aria-label="${inTarget(s) ? 'Quitar de' : 'Añadir a'} ${esc(target()?.name || '')}">${inTarget(s) ? '★' : '☆'}</button>
      </div>`).join('');
  }
  function addStop(s) {
    const p = target();
    if (!p || inTarget(s)) return;
    p.stops.push({ type: s.type, id: s.id, name: s.name, alias: '', lines: [], allLines: s.lines || [], lat: s.lat ?? null, lon: s.lon ?? null });
    save();
  }
  $('nearList').addEventListener('click', e => {
    const b = e.target.closest('[data-toggle]');
    if (!b) return;
    const s = lastNear[b.dataset.toggle], p = target();
    if (inTarget(s)) p.stops = p.stops.filter(x => !(x.type === s.type && x.id === s.id)); else addStop(s);
    save(); renderNear();
  });

  $('nearBtn').addEventListener('click', async () => {
    msg($('searchMsg'), 'Buscando tu ubicación…');
    try {
      const g = await getPos(0), radius = Number($('radius').value);
      msg($('searchMsg'), 'Buscando paradas…');
      const [emt, st] = await Promise.all([cfg.c1 ? emtNearby(g.lat, g.lon, radius).catch(() => []) : [], getStations()]);
      const rail = st.filter(s => (dist(g, s) ?? 1e9) <= radius * 2);
      lastNear = [...emt, ...rail].map(s => ({ ...s, m: dist(g, s) ?? s.meters })).sort((a, b) => a.m - b.m);
      msg($('searchMsg'), lastNear.length ? `Toca ☆ para guardar en «${target().name}».` + (cfg.c1 ? '' : ' (Configura la EMT en Ajustes para ver también autobuses.)') : 'No hay nada en ese radio. Prueba a ampliarlo.');
      renderNear();
    } catch (e) { msg($('searchMsg'), explain(e), true); }
  });

  $('byIdForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('stopIdInput').value.trim();
    if (!/^\d+$/.test(id)) return msg($('searchMsg'), 'Escribe solo el número de la parada (está en el poste).', true);
    if (!cfg.c1) return msg($('searchMsg'), 'Primero configura tu acceso a la EMT en Ajustes.', true);
    try {
      msg($('searchMsg'), 'Comprobando parada…');
      const s = await emtDetail(id);
      addStop(s);
      $('stopIdInput').value = '';
      msg($('searchMsg'), `Añadida a «${target().name}»: ${s.name} (nº ${s.id}).`);
      renderNear();
    } catch (e2) { msg($('searchMsg'), explain(e2), true); }
  });

  const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  $('stationSearch').addEventListener('input', async () => {
    const q = norm($('stationSearch').value.trim());
    if (q.length < 2) return;
    const st = await getStations();
    if (!st.length) return msg($('searchMsg'), 'Aún no hay datos de Metro/Cercanías. Ejecuta la actualización de datos en GitHub (ver README).', true);
    lastNear = st.filter(s => norm(s.name).includes(q)).slice(0, 15).map(s => ({ ...s, m: gps ? dist(gps, s) : null }));
    msg($('searchMsg'), lastNear.length ? '' : 'No hay estaciones con ese nombre.');
    renderNear();
  });

  // ================= ajustes =================
  function labels() {
    const client = $('authMode').value === 'client';
    $('lbl1').textContent = client ? 'X-ClientId' : 'Email';
    $('lbl2').textContent = client ? 'passKey' : 'Contraseña';
  }
  $('authMode').value = cfg.mode; $('cred1').value = cfg.c1; $('cred2').value = cfg.c2;
  $('apiBase').value = cfg.apiBase; $('interval').value = String(cfg.interval); $('pace').value = String(cfg.pace);
  $('autoPlace').checked = !!cfg.autoPlace; $('proxy').value = cfg.proxy; $('hereMax').value = String(cfg.hereMax);
  labels();
  $('authMode').addEventListener('change', labels);
  async function showDataInfo() {
    try {
      const r = await fetch('data/meta.json', { cache: 'no-cache' });
      const m = await r.json();
      $('dataInfo').textContent = `Horarios de ${m.ok.join(' y ')} actualizados el ${new Date(m.generated).toLocaleString('es-ES')}.`;
    } catch { $('dataInfo').textContent = 'Aún no hay horarios de Metro y Cercanías: lanza la actualización de datos en GitHub (ver README).'; }
  }
  $('settingsForm').addEventListener('submit', async e => {
    e.preventDefault();
    const oldCreds = cfg.c1 + cfg.c2 + cfg.apiBase;
    cfg = {
      mode: $('authMode').value, c1: $('cred1').value.trim(), c2: $('cred2').value, apiBase: $('apiBase').value.trim(),
      interval: Number($('interval').value), pace: Number($('pace').value), autoPlace: $('autoPlace').checked,
      proxy: $('proxy').value.trim(), hereMax: Number($('hereMax').value)
    };
    store.set('cfg', cfg); schedule(); hereCache.at = 0; delays.at = 0;
    if (oldCreds !== cfg.c1 + cfg.c2 + cfg.apiBase) { token = null; store.set('token', null); }
    const out = [];
    msg($('settingsMsg'), 'Probando…');
    if (cfg.c1) { try { await login(); out.push('✅ EMT conectada'); } catch (e2) { out.push('❌ EMT: ' + explain(e2)); } }
    if (cfg.proxy) { await renfeDelays(); out.push(delays.map ? `✅ Retrasos de Cercanías (${Object.keys(delays.map).length} trenes)` : '❌ Proxy: ' + explain(delays.err || new Error('sin respuesta'))); }
    msg($('settingsMsg'), out.join(' · ') || 'Guardado.', out.some(x => x.startsWith('❌')));
  });

  // ================= arranque =================
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  schedule();
  renderGroups();
  autoSelect().finally(() => go('home'));
}
