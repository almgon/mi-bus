// Mi Bus — tiempos de espera EMT Madrid (API MobilityLabs)
'use strict';
{
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  // ---------- almacenamiento local ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('mibus.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('mibus.' + k, JSON.stringify(v)); } catch {} }
  };
  let cfg = store.get('cfg', { mode: 'user', c1: '', c2: '', apiBase: '', interval: 30 });
  // groups: [{id:'g1', name:'Casa', stops:[{id:'4281', name:'Av. ...', alias:'', lines:['4'], allLines:[...]}]}]
  const uid = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  let groups = store.get('groups', null);
  if (!groups) {
    // migración desde la versión anterior (lista única de paradas)
    groups = [{ id: uid(), name: 'Casa', stops: store.get('favs', []) }, { id: uid(), name: 'Trabajo', stops: [] }];
  }
  let ui = store.get('ui', { group: groups[0]?.id, mode: 'all' });
  if (!groups.some(g => g.id === ui.group)) ui.group = groups[0]?.id;
  const save = () => { store.set('groups', groups); store.set('ui', ui); };
  save();
  const curGroup = () => groups.find(g => g.id === ui.group) || groups[0];

  // ---------- API EMT ----------
  const base = () => (cfg.apiBase || 'https://openapi.emtmadrid.es').replace(/\/+$/, '');
  let token = store.get('token', null); // {value, exp}

  async function login() {
    if (!cfg.c1 || !cfg.c2) throw new Error('Falta configurar el acceso en Ajustes.');
    const headers = cfg.mode === 'client'
      ? { 'X-ClientId': cfg.c1, 'passKey': cfg.c2 }
      : { 'email': cfg.c1, 'password': cfg.c2 };
    const r = await fetch(base() + '/v1/mobilitylabs/user/login/', { headers });
    const j = await r.json().catch(() => ({}));
    const d = j.data && j.data[0];
    if (!d || !d.accessToken) throw new Error('No se pudo iniciar sesión en la EMT: ' + (j.description || r.status));
    const secs = Number(d.tokenSecExpiration) || 3600;
    token = { value: d.accessToken, exp: Date.now() + (secs - 120) * 1000 };
    store.set('token', token);
    return token.value;
  }
  async function getToken(force) {
    if (!force && token && token.exp > Date.now()) return token.value;
    return login();
  }
  async function api(path, opts = {}, retry = true) {
    const t = await getToken();
    const r = await fetch(base() + path, {
      method: opts.method || 'GET',
      headers: { accessToken: t, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const j = await r.json().catch(() => ({}));
    // código 80 / 401 = token caducado o inválido
    if (retry && (r.status === 401 || r.status === 403 || j.code === '80' || j.code === '81')) {
      await getToken(true);
      return api(path, opts, false);
    }
    if (!r.ok) throw new Error('Error de la API (' + r.status + ')');
    return j;
  }

  const today = () => { const d = new Date(); return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };

  async function arrivals(stopId) {
    const j = await api(`/v2/transport/busemtmad/stops/${encodeURIComponent(stopId)}/arrives/`, {
      method: 'POST',
      body: {
        cultureInfo: 'ES',
        Text_StopRequired_YN: 'Y',
        Text_EstimationsRequired_YN: 'Y',
        Text_IncidencesRequired_YN: 'N',
        DateTime_Referenced_Incidencies_YYYYMMDD: today()
      }
    });
    const d = (j.data && j.data[0]) || {};
    const info = (d.StopInfo && d.StopInfo[0]) || {};
    return {
      name: info.stopName || info.Description || '',
      list: (d.Arrive || []).map(a => ({ line: String(a.line), dest: a.destination || '', secs: Number(a.estimateArrive), dist: a.DistanceBus }))
    };
  }
  async function nearby(lat, lon, radius) {
    const j = await api(`/v2/transport/busemtmad/stops/arroundxy/${lon}/${lat}/${radius}/`);
    return (j.data || []).map(s => ({
      id: String(s.stopId),
      name: s.stopName || '',
      addr: s.address || '',
      meters: s.metersToPoint,
      lines: [...new Set((s.lines || []).map(l => String(l.label || l.line)))]
    })).sort((a, b) => (a.meters ?? 0) - (b.meters ?? 0));
  }
  async function stopDetail(id) {
    const j = await api(`/v2/transport/busemtmad/stops/${encodeURIComponent(id)}/detail/`);
    const s = j.data && j.data[0] && j.data[0].stops && j.data[0].stops[0];
    if (!s) throw new Error('No existe la parada ' + id);
    return { id: String(s.stop || id), name: s.name || '', lines: [...new Set((s.dataLine || []).map(l => String(l.label || l.line)))] };
  }

  // ---------- navegación ----------
  function go(view) {
    for (const v of ['home', 'search', 'settings']) $('view-' + v).hidden = v !== view;
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.go === view));
    if (view === 'home') { renderGroups(); refresh(); }
    if (view === 'search') { renderTargets(); renderNear(); }
  }
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-go]');
    if (b) go(b.dataset.go);
  });

  function msg(el, text, err) {
    el.hidden = !text; el.textContent = text || ''; el.classList.toggle('err', !!err);
  }
  function explain(e) {
    if (e instanceof TypeError) return 'No se pudo conectar con la API. Revisa la conexión, o configura un proxy en Ajustes › Avanzado (ver README).';
    return e.message || String(e);
  }

  function fmt(secs) {
    if (!isFinite(secs)) return '—';
    if (secs >= 999999) return '+20';
    if (secs < 60) return '<1';
    return String(Math.round(secs / 60));
  }
  const stopTitle = s => s.alias || s.name || 'Parada ' + s.id;

  // ---------- barra de apartados ----------
  function renderGroups() {
    $('groupBar').innerHTML = groups.map(g =>
      `<button role="tab" data-group="${esc(g.id)}" class="${g.id === ui.group ? 'on' : ''}" aria-selected="${g.id === ui.group}">${esc(g.name)}${g.id === ui.group ? '<span class="pen" aria-label="Editar apartado">✎</span>' : ''}</button>`
    ).join('') + '<button class="add" data-newgroup aria-label="Nuevo apartado">＋ Nuevo</button>';
    $('modeAll').classList.toggle('on', ui.mode === 'all');
    $('modeStop').classList.toggle('on', ui.mode !== 'all');
  }
  $('groupBar').addEventListener('click', e => {
    if (e.target.closest('[data-newgroup]')) return openGroupDialog(null);
    const b = e.target.closest('[data-group]');
    if (!b) return;
    if (b.dataset.group === ui.group) return openGroupDialog(curGroup()); // segundo toque = editar
    ui.group = b.dataset.group; save();
    renderGroups(); refresh();
  });
  $('modeAll').addEventListener('click', () => { ui.mode = 'all'; save(); renderGroups(); renderHome(); });
  $('modeStop').addEventListener('click', () => { ui.mode = 'stop'; save(); renderGroups(); renderHome(); });

  let groupEditing = null;
  function openGroupDialog(g) {
    groupEditing = g;
    $('groupTitle').textContent = g ? 'Editar apartado' : 'Nuevo apartado';
    $('groupName').value = g ? g.name : '';
    $('groupDelete').hidden = !g || groups.length < 2;
    $('groupDialog').showModal();
  }
  $('groupDialog').addEventListener('close', () => {
    const v = $('groupDialog').returnValue;
    const name = $('groupName').value.trim();
    if (v === 'ok' && name) {
      if (groupEditing) groupEditing.name = name;
      else { const g = { id: uid(), name, stops: [] }; groups.push(g); ui.group = g.id; }
    } else if (v === 'delete' && groupEditing && groups.length > 1) {
      groups = groups.filter(g => g !== groupEditing);
      ui.group = groups[0].id;
    }
    groupEditing = null; save(); renderGroups(); refresh();
  });

  // ---------- vista: mis paradas ----------
  let cache = {}; // stopId -> {name, list, error, at}
  function visibleArrivals(s) {
    const c = cache[s.id];
    if (!c || !c.list) return [];
    const byLine = {};
    for (const a of c.list) {
      if (s.lines && s.lines.length && !s.lines.includes(a.line)) continue;
      const k = a.line + '|' + a.dest;
      (byLine[k] = byLine[k] || { line: a.line, dest: a.dest, t: [], stop: s }).t.push(a.secs);
    }
    return Object.values(byLine).map(r => (r.t.sort((x, y) => x - y), r));
  }
  function rowHtml(r, showStop, best) {
    const soon = r.t[0] < 180;
    const next = r.t[1] != null ? `luego ${fmt(r.t[1])} min` : '';
    return `<div class="arr${best ? ' best' : ''}">
      <span class="badge${/^N/i.test(r.line) ? ' n' : ''}">${esc(r.line)}</span>
      <span class="dest">${esc(r.dest)}</span>
      <span class="times"><span class="min${soon ? ' soon' : ''}">${esc(fmt(r.t[0]))}</span> <span class="next">min</span><br><span class="next">${esc(next)}</span></span>
      ${showStop ? `<span class="where">🚏 ${esc(stopTitle(r.stop))} · nº ${esc(r.stop.id)}</span>` : ''}
    </div>`;
  }
  function renderHome() {
    const g = curGroup();
    const stops = g ? g.stops : [];
    $('emptyHome').hidden = stops.length > 0;
    if (!stops.length) { $('favList').innerHTML = ''; return; }

    if (ui.mode === 'all') {
      // todas las líneas de todas las paradas del apartado, ordenadas por llegada
      const rows = stops.flatMap(visibleArrivals).sort((a, b) => a.t[0] - b.t[0]);
      const errs = stops.filter(s => cache[s.id]?.error);
      const loading = stops.some(s => !cache[s.id]);
      const edits = stops.map(s => `<button class="chip" data-edit="${esc(s.id)}">✎ ${esc(stopTitle(s))}</button>`).join('');
      $('favList').innerHTML = `<article class="stop">
        <header><h2>${esc(g.name)}<small>${stops.length} parada${stops.length > 1 ? 's' : ''} · el primero en llegar arriba</small></h2></header>
        ${rows.length ? rows.map((r, i) => rowHtml(r, true, i === 0 && r.t[0] < 999999)).join('')
          : `<div class="note">${loading ? 'Cargando…' : 'Sin autobuses previstos ahora mismo.'}</div>`}
        ${errs.map(s => `<div class="note">⚠️ ${esc(stopTitle(s))}: ${esc(cache[s.id].error)}</div>`).join('')}
      </article>
      <div class="chips">${edits}</div>`;
      return;
    }

    $('favList').innerHTML = stops.map(s => {
      const c = cache[s.id];
      let body;
      if (!c) body = '<div class="note">Cargando…</div>';
      else if (c.error) body = `<div class="note">⚠️ ${esc(c.error)}</div>`;
      else {
        const rows = visibleArrivals(s).sort((a, b) => a.t[0] - b.t[0]);
        body = rows.length ? rows.map(r => rowHtml(r, false)).join('') : '<div class="note">Sin autobuses previstos ahora mismo.</div>';
      }
      const sub = (s.alias && s.name ? s.name + ' · ' : '') + 'nº ' + s.id + (s.lines?.length ? ' · líneas ' + s.lines.join(', ') : '');
      return `<article class="stop">
        <header><h2>${esc(stopTitle(s))}<small>${esc(sub)}</small></h2>
        <button class="edit" data-edit="${esc(s.id)}" aria-label="Editar parada">✎</button></header>
        ${body}</article>`;
    }).join('');
  }

  let busy = false, lastOk = 0;
  async function refresh() {
    const g = curGroup();
    if (busy || !g || !g.stops.length) { renderHome(); return; }
    if (!cfg.c1) { msg($('homeMsg'), 'Primero configura tu acceso a la API de la EMT en Ajustes.'); renderHome(); return; }
    busy = true; $('refreshBtn').classList.add('spin');
    msg($('homeMsg'), '');
    renderHome();
    await Promise.all(g.stops.map(async s => {
      try {
        const r = await arrivals(s.id);
        cache[s.id] = r;
        if (r.name && !s.name) { s.name = r.name; save(); }
      } catch (e) { cache[s.id] = { ...(cache[s.id] || {}), error: explain(e) }; }
    }));
    lastOk = Date.now();
    $('updated').textContent = 'Actualizado ' + new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    busy = false; $('refreshBtn').classList.remove('spin');
    renderHome();
  }
  $('refreshBtn').addEventListener('click', refresh);

  let timer = null;
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden && !$('view-home').hidden) refresh(); }, (cfg.interval || 30) * 1000);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastOk > 10000 && !$('view-home').hidden) refresh();
  });

  // ---------- editar parada dentro del apartado ----------
  let editing = null;
  $('favList').addEventListener('click', async e => {
    const b = e.target.closest('[data-edit]');
    if (!b) return;
    editing = curGroup().stops.find(s => s.id === b.dataset.edit);
    if (!editing) return;
    $('linesTitle').textContent = (editing.name || 'Parada') + ' · nº ' + editing.id;
    $('aliasInput').value = editing.alias || '';
    let all = [...new Set([...(editing.allLines || []), ...(cache[editing.id]?.list || []).map(a => a.line), ...(editing.lines || [])])];
    if (!all.length) { try { all = (await stopDetail(editing.id)).lines; } catch {} }
    all.sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    $('linesBox').innerHTML = all.length
      ? all.map(l => `<label><input type="checkbox" value="${esc(l)}" ${editing.lines?.includes(l) ? 'checked' : ''}> ${esc(l)}</label>`).join('')
      : '<span class="muted">No se pudieron cargar las líneas.</span>';
    $('linesDialog').showModal();
  });
  $('linesDialog').addEventListener('close', () => {
    if (!editing) return;
    const v = $('linesDialog').returnValue, g = curGroup();
    if (v === 'remove') g.stops = g.stops.filter(s => s !== editing);
    else if (v === 'ok') {
      editing.lines = [...$('linesBox').querySelectorAll('input:checked')].map(i => i.value);
      editing.alias = $('aliasInput').value.trim();
    }
    save(); editing = null; renderHome();
  });

  // ---------- vista: buscar ----------
  const target = () => groups.find(g => g.id === $('targetGroup').value) || curGroup();
  const inTarget = id => target().stops.some(s => s.id === id);
  function renderTargets() {
    $('targetGroup').innerHTML = groups.map(g => `<option value="${esc(g.id)}" ${g.id === ui.group ? 'selected' : ''}>${esc(g.name)}</option>`).join('');
  }
  $('targetGroup').addEventListener('change', () => { ui.group = $('targetGroup').value; save(); renderNear(); });

  let lastNear = [];
  function renderNear() {
    $('nearList').innerHTML = lastNear.map(s => `
      <div class="near">
        <div><b>${esc(s.name)} <span class="muted">· nº ${esc(s.id)}</span></b>
        <span class="lines">${s.meters != null ? esc(Math.round(s.meters)) + ' m · ' : ''}Líneas: ${esc(s.lines.join(', ') || '—')}</span></div>
        <button data-toggle="${esc(s.id)}" aria-label="${inTarget(s.id) ? 'Quitar de' : 'Añadir a'} ${esc(target().name)}">${inTarget(s.id) ? '★' : '☆'}</button>
      </div>`).join('');
  }
  function addStop(s) {
    const g = target();
    if (g.stops.some(x => x.id === s.id)) return;
    g.stops.push({ id: s.id, name: s.name, alias: '', lines: [], allLines: s.lines || [] });
    save();
  }
  $('nearList').addEventListener('click', e => {
    const b = e.target.closest('[data-toggle]');
    if (!b) return;
    const s = lastNear.find(x => x.id === b.dataset.toggle), g = target();
    if (inTarget(s.id)) g.stops = g.stops.filter(x => x.id !== s.id); else addStop(s);
    save(); renderNear();
  });

  $('nearBtn').addEventListener('click', () => {
    if (!cfg.c1) return msg($('searchMsg'), 'Primero configura tu acceso a la API en Ajustes.', true);
    if (!navigator.geolocation) return msg($('searchMsg'), 'Este navegador no permite la ubicación. Añade la parada por número.', true);
    msg($('searchMsg'), 'Buscando tu ubicación…');
    navigator.geolocation.getCurrentPosition(async p => {
      try {
        msg($('searchMsg'), 'Buscando paradas…');
        lastNear = await nearby(p.coords.latitude.toFixed(6), p.coords.longitude.toFixed(6), $('radius').value);
        msg($('searchMsg'), lastNear.length ? `Toca ☆ para guardar paradas en «${target().name}».` : 'No hay paradas en ese radio. Prueba a ampliarlo.');
        renderNear();
      } catch (e) { msg($('searchMsg'), explain(e), true); }
    }, err => msg($('searchMsg'), 'No se pudo obtener la ubicación (' + err.message + '). Permite la ubicación para Safari o añade la parada por número.', true),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });

  $('byIdForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('stopIdInput').value.trim();
    if (!/^\d+$/.test(id)) return msg($('searchMsg'), 'Escribe solo el número de la parada (está en el poste).', true);
    if (!cfg.c1) return msg($('searchMsg'), 'Primero configura tu acceso a la API en Ajustes.', true);
    try {
      msg($('searchMsg'), 'Comprobando parada…');
      const s = await stopDetail(id);
      addStop(s);
      $('stopIdInput').value = '';
      msg($('searchMsg'), `Añadida a «${target().name}»: ${s.name} (nº ${s.id}).`);
      renderNear();
    } catch (e2) { msg($('searchMsg'), explain(e2), true); }
  });

  // ---------- vista: ajustes ----------
  function labels() {
    const client = $('authMode').value === 'client';
    $('lbl1').textContent = client ? 'X-ClientId' : 'Email';
    $('lbl2').textContent = client ? 'passKey' : 'Contraseña';
  }
  $('authMode').value = cfg.mode; $('cred1').value = cfg.c1; $('cred2').value = cfg.c2;
  $('apiBase').value = cfg.apiBase; $('interval').value = String(cfg.interval || 30);
  labels();
  $('authMode').addEventListener('change', labels);
  $('settingsForm').addEventListener('submit', async e => {
    e.preventDefault();
    cfg = { mode: $('authMode').value, c1: $('cred1').value.trim(), c2: $('cred2').value, apiBase: $('apiBase').value.trim(), interval: Number($('interval').value) };
    store.set('cfg', cfg); token = null; store.set('token', null); schedule();
    msg($('settingsMsg'), 'Probando acceso…');
    try { await login(); msg($('settingsMsg'), '✅ Conectado a la EMT. Ya puedes buscar paradas.'); }
    catch (e2) { msg($('settingsMsg'), explain(e2), true); }
  });

  // ---------- arranque ----------
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  schedule();
  go(cfg.c1 ? 'home' : 'settings');
}
