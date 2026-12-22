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
  // favs: [{id:'4281', name:'Av. Ciudad de Barcelona', alias:'', lines:['4','71'] }]
  let favs = store.get('favs', []);
  const saveFavs = () => store.set('favs', favs);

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
    if (view === 'home') refresh();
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

  // ---------- formato de tiempos ----------
  function fmt(secs) {
    if (!isFinite(secs)) return '—';
    if (secs >= 999999) return '+20';
    if (secs < 60) return '<1';
    return String(Math.round(secs / 60));
  }

  // ---------- vista: mis paradas ----------
  let cache = {}; // stopId -> {name, list, error}
  function renderHome() {
    $('emptyHome').hidden = favs.length > 0;
    $('favList').innerHTML = favs.map(f => {
      const c = cache[f.id];
      let body = '';
      if (!c) body = '<div class="note">Cargando…</div>';
      else if (c.error) body = `<div class="note">⚠️ ${esc(c.error)}</div>`;
      else {
        const byLine = {};
        for (const a of c.list) {
          if (f.lines && f.lines.length && !f.lines.includes(a.line)) continue;
          const k = a.line + '|' + a.dest;
          (byLine[k] = byLine[k] || { line: a.line, dest: a.dest, t: [] }).t.push(a.secs);
        }
        const rows = Object.values(byLine)
          .map(r => (r.t.sort((x, y) => x - y), r))
          .sort((a, b) => a.t[0] - b.t[0]);
        body = rows.length ? rows.map(r => {
          const m = fmt(r.t[0]);
          const soon = r.t[0] < 180;
          const next = r.t[1] != null ? `luego ${fmt(r.t[1])} min` : '';
          return `<div class="arr">
            <span class="badge${/^N/i.test(r.line) ? ' n' : ''}">${esc(r.line)}</span>
            <span class="dest">${esc(r.dest)}</span>
            <span class="times"><span class="min${soon ? ' soon' : ''}">${esc(m)}</span> <span class="next">min</span><br><span class="next">${esc(next)}</span></span>
          </div>`;
        }).join('') : '<div class="note">Sin autobuses previstos ahora mismo.</div>';
      }
      const title = f.alias || f.name || c?.name || 'Parada ' + f.id;
      const sub = (f.alias ? (f.name || '') + ' · ' : '') + 'nº ' + f.id + (f.lines?.length ? ' · líneas ' + f.lines.join(', ') : '');
      return `<article class="stop">
        <header><h2>${esc(title)}<small>${esc(sub)}</small></h2>
        <button class="edit" data-edit="${esc(f.id)}" aria-label="Editar parada">✎</button></header>
        ${body}</article>`;
    }).join('');
  }

  let busy = false, lastOk = 0;
  async function refresh() {
    if (busy || !favs.length) { renderHome(); return; }
    if (!cfg.c1) { msg($('homeMsg'), 'Primero configura tu acceso a la API de la EMT en Ajustes.'); renderHome(); return; }
    busy = true; $('refreshBtn').classList.add('spin');
    msg($('homeMsg'), '');
    renderHome();
    await Promise.all(favs.map(async f => {
      try {
        const r = await arrivals(f.id);
        cache[f.id] = r;
        if (r.name && !f.name) { f.name = r.name; saveFavs(); }
      } catch (e) { cache[f.id] = { ...(cache[f.id] || {}), error: explain(e) }; }
    }));
    lastOk = Date.now();
    $('updated').textContent = 'Actualizado ' + new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    busy = false; $('refreshBtn').classList.remove('spin');
    renderHome();
  }
  $('refreshBtn').addEventListener('click', refresh);

  // auto-actualización solo con la app visible
  let timer = null;
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden && !$('view-home').hidden) refresh(); }, (cfg.interval || 30) * 1000);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastOk > 10000 && !$('view-home').hidden) refresh();
  });

  // ---------- editar parada (líneas / alias / quitar) ----------
  let editing = null;
  $('favList').addEventListener('click', async e => {
    const b = e.target.closest('[data-edit]');
    if (!b) return;
    editing = favs.find(f => f.id === b.dataset.edit);
    if (!editing) return;
    $('linesTitle').textContent = (editing.name || 'Parada') + ' · nº ' + editing.id;
    $('aliasInput').value = editing.alias || '';
    let all = editing.allLines || [];
    const fromCache = (cache[editing.id]?.list || []).map(a => a.line);
    all = [...new Set([...all, ...fromCache, ...(editing.lines || [])])];
    if (!all.length) { try { all = (await stopDetail(editing.id)).lines; } catch {} }
    all.sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    $('linesBox').innerHTML = all.length
      ? all.map(l => `<label><input type="checkbox" value="${esc(l)}" ${editing.lines?.includes(l) ? 'checked' : ''}> ${esc(l)}</label>`).join('')
      : '<span class="muted">No se pudieron cargar las líneas.</span>';
    $('linesDialog').showModal();
  });
  $('linesDialog').addEventListener('close', () => {
    if (!editing) return;
    const v = $('linesDialog').returnValue;
    if (v === 'remove') {
      favs = favs.filter(f => f !== editing);
      delete cache[editing.id];
    } else if (v === 'ok') {
      editing.lines = [...$('linesBox').querySelectorAll('input:checked')].map(i => i.value);
      editing.alias = $('aliasInput').value.trim();
    }
    saveFavs(); editing = null; renderHome();
  });

  // ---------- vista: buscar ----------
  const isFav = id => favs.some(f => f.id === id);
  let lastNear = [];
  function renderNear() {
    $('nearList').innerHTML = lastNear.map(s => `
      <div class="near">
        <div><b>${esc(s.name)} <span class="muted">· nº ${esc(s.id)}</span></b>
        <span class="lines">${s.meters != null ? esc(Math.round(s.meters)) + ' m · ' : ''}Líneas: ${esc(s.lines.join(', ') || '—')}</span></div>
        <button data-toggle="${esc(s.id)}" aria-label="${isFav(s.id) ? 'Quitar' : 'Añadir'} parada">${isFav(s.id) ? '★' : '☆'}</button>
      </div>`).join('');
  }
  function addFav(s) {
    if (isFav(s.id)) return;
    favs.push({ id: s.id, name: s.name, alias: '', lines: [], allLines: s.lines || [] });
    saveFavs();
  }
  $('nearList').addEventListener('click', e => {
    const b = e.target.closest('[data-toggle]');
    if (!b) return;
    const s = lastNear.find(x => x.id === b.dataset.toggle);
    if (isFav(s.id)) favs = favs.filter(f => f.id !== s.id); else addFav(s);
    saveFavs(); renderNear();
  });

  $('nearBtn').addEventListener('click', () => {
    if (!cfg.c1) return msg($('searchMsg'), 'Primero configura tu acceso a la API en Ajustes.', true);
    if (!navigator.geolocation) return msg($('searchMsg'), 'Este navegador no permite la ubicación. Añade la parada por número.', true);
    msg($('searchMsg'), 'Buscando tu ubicación…');
    navigator.geolocation.getCurrentPosition(async p => {
      try {
        msg($('searchMsg'), 'Buscando paradas…');
        lastNear = await nearby(p.coords.latitude.toFixed(6), p.coords.longitude.toFixed(6), $('radius').value);
        msg($('searchMsg'), lastNear.length ? 'Toca ☆ para guardar las paradas que quieras.' : 'No hay paradas en ese radio. Prueba a ampliarlo.');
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
      addFav(s);
      $('stopIdInput').value = '';
      msg($('searchMsg'), `Añadida: ${s.name} (nº ${s.id}).`);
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
