// ============================================================================
// CatalogPRO · CAMBIOS DE PRECIO DE SAGE (v341, 3-dic-2026)
// ----------------------------------------------------------------------------
// Fernando quiere saber qué laboratorios ha actualizado ya la oficina en Sage y cuáles
// no, sin depender de que se lo cuenten. Cada sincronización con Sage guarda los
// artículos cuyo PVL o PVPR ha cambiado (servidor: product_price_history, origen 'sage').
// Esta pantalla lo resume por laboratorio y deja ver el detalle artículo a artículo.
// Datos: GET /api/admin/cambios-precios, GET /api/admin/cambios-precios/proveedor/:cod,
//        PUT /api/admin/proveedores/:cod/nombre.
// ============================================================================

let _cpDias = 90;
let _cpDatos = null;
let _cpTarifas = [];

// v343: tarifas de laboratorio (Excel que manda el laboratorio, p. ej. VCS 2027).
// Regla de Fernando: si el artículo está en Sage, manda Sage; la tarifa pone precio a los
// que no están (bajo encargo) y sirve de control de lo que la oficina ya ha metido.
const _CP_ESTADOS = {
  pendiente: { txt: 'Falta meterlo en Sage', color: '#b45309', fondo: '#fef3c7' },
  cambiado:  { txt: 'Cambiado en Sage (distinto de la tarifa)', color: '#1d4ed8', fondo: '#dbeafe' },
  igual:     { txt: 'Sage ya tiene el precio de la tarifa', color: '#15803d', fondo: '#dcfce7' },
  no_sage:   { txt: 'No está en Sage (bajo encargo): precio de la tarifa', color: '#6b7280', fondo: '#f3f4f6' },
  inactivo:  { txt: 'En Sage, pero de baja o inactivo', color: '#9d174d', fondo: '#fce7f3' },
};

function _cpBloqueTarifas() {
  if (!_cpTarifas.length) return '';
  const chip = (t, est) => t[est] ? `<button class="btn-card-mini" style="background:${_CP_ESTADOS[est].fondo};color:${_CP_ESTADOS[est].color};font-weight:600;border:0;border-radius:8px;padding:3px 8px;cursor:pointer" title="${_CP_ESTADOS[est].txt}" onclick="cpVerTarifa(${t.id}, '${est}')">${t[est]}</button>` : '<span style="color:var(--gris-texto)">0</span>';
  return `
    <h3 style="margin:0 0 8px">Tarifas de laboratorio (${_cpTarifas.length}) ${ayuda('Tarifas que manda el laboratorio (por ejemplo VCS 2027). Si el artículo está en Sage, manda el precio de Sage; los que no están en Sage (bajo encargo) usan el de la tarifa. «Falta meterlo en Sage» son los que la oficina todavía no ha actualizado. Pulsa un número para ver los artículos.')}</h3>
    <div style="overflow-x:auto;margin-bottom:26px"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">Tarifa</th><th>Artículos</th><th title="${_CP_ESTADOS.pendiente.txt}">Falta en Sage</th><th title="${_CP_ESTADOS.cambiado.txt}">Cambiados</th><th title="${_CP_ESTADOS.igual.txt}">Al día</th><th title="${_CP_ESTADOS.no_sage.txt}">No en Sage</th><th title="${_CP_ESTADOS.inactivo.txt}">De baja</th><th></th></tr></thead>
      <tbody>${_cpTarifas.map(t => `<tr>
        <td><b>${escape(t.nombre)}</b><br><span style="color:var(--gris-texto);font-size:12px">${escape(t.proveedor || '')} · cargada el ${escape(_cpFecha(t.cargada_at))}</span></td>
        <td style="text-align:center">${t.lineas}</td>
        <td style="text-align:center">${chip(t, 'pendiente')}</td>
        <td style="text-align:center">${chip(t, 'cambiado')}</td>
        <td style="text-align:center">${chip(t, 'igual')}</td>
        <td style="text-align:center">${chip(t, 'no_sage')}</td>
        <td style="text-align:center">${chip(t, 'inactivo')}</td>
        <td><button class="btn btn-secondary" style="padding:4px 10px" onclick="cpVerTarifa(${t.id}, '')">Ver todo</button></td>
      </tr>`).join('')}</tbody></table></div>`;
}

async function cpVerTarifa(id, estado) {
  const t = _cpTarifas.find(x => x.id === id) || {};
  const modal = document.createElement('div');
  modal.className = 'modal-bg';
  modal.innerHTML = `<div class="modal-card modal-card-ancho"><div class="modal-header">
      <h3>${escape(t.nombre || 'Tarifa')}${estado ? ' · ' + escape(_CP_ESTADOS[estado].txt) : ''}</h3>
      <button class="modal-cerrar" onclick="this.closest('.modal-bg').remove()">×</button></div>
      <div class="cp-detalle"><div class="loading">Cargando…</div></div></div>`;
  document.body.appendChild(modal);
  const $d = modal.querySelector('.cp-detalle');
  try {
    const r = await api('/api/admin/tarifas/' + id);
    const filas = (r.lineas || []).filter(l => !estado || l.estado === estado);
    $d.innerHTML = `<div style="max-height:62vh;overflow:auto"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">Artículo</th><th>PVL tarifa</th><th>PVL Sage</th><th>PVPR tarifa</th><th>Bonificación</th><th>Estado</th></tr></thead>
      <tbody>${filas.map(l => {
        const e = _CP_ESTADOS[l.estado] || {};
        return `<tr>
        <td><b>${escape(l.cn || l.ref_lab || '')}</b> ${escape(l.nombre || '')}<br><span style="color:var(--gris-texto);font-size:11px">${escape(l.seccion || '')}${l.sage_codigo && l.sage_codigo !== l.cn ? ' · en Sage como ' + escape(l.sage_codigo) : ''}</span></td>
        <td style="text-align:center;white-space:nowrap">${_cpEuro(l.pvl)}</td>
        <td style="text-align:center;white-space:nowrap">${l.sage_id ? _cpEuro(l.sage_pvl) : '—'}</td>
        <td style="text-align:center;white-space:nowrap">${_cpEuro(l.pvpr)}</td>
        <td style="text-align:center">${escape(l.bonificacion || '')}${l.n_mas_n ? ' <span title="Lo mismo + lo mismo: se factura a PVP" style="font-size:11px;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px">a PVP</span>' : ''}</td>
        <td style="text-align:center"><span style="font-size:11px;background:${e.fondo};color:${e.color};border-radius:6px;padding:2px 7px;white-space:nowrap">${escape(e.txt || l.estado)}</span></td></tr>`;
      }).join('')}</tbody></table></div>
      <p style="color:var(--gris-texto);font-size:12px;margin-top:8px">${filas.length} artículo${filas.length === 1 ? '' : 's'}.</p>`;
  } catch (e) {
    $d.innerHTML = `<div class="error-msg">Error: ${escape(e.message)}</div>`;
  }
}

const _cpEuro = v => v == null ? '—' : Number(v).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const _cpFecha = f => f ? new Date(f).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
function _cpVar(v) {
  if (v == null) return '—';
  const n = Number(v);
  const txt = (n > 0 ? '+' : '') + n.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' %';
  const color = n > 0 ? '#b45309' : n < 0 ? '#15803d' : 'inherit';
  return `<span style="color:${color};font-weight:600">${txt}</span>`;
}

async function renderCambiosPrecios() {
  const $v = document.getElementById('vista-contenido');
  if (!$v) return;
  $v.innerHTML = `<div class="contenedor"><div class="loading">Cargando cambios de precio…</div></div>`;
  try {
    const [d, t] = await Promise.all([
      api('/api/admin/cambios-precios?dias=' + _cpDias),
      api('/api/admin/tarifas').catch(() => ({ tarifas: [] })),
    ]);
    _cpDatos = d;
    _cpTarifas = t.tarifas || [];
  } catch (e) {
    $v.innerHTML = `<div class="contenedor"><div class="error-msg">Error: ${escape(e.message)}</div></div>`;
    return;
  }
  pintarCambiosPrecios();
}

function pintarCambiosPrecios() {
  const $v = document.getElementById('vista-contenido');
  if (!$v || !_cpDatos) return;
  const provs = _cpDatos.proveedores || [];
  const cambiados = provs.filter(p => p.articulos_cambiados > 0);
  const pendientes = provs.filter(p => !(p.articulos_cambiados > 0) && p.articulos_catalogo > 0);
  const desde = _cpDatos.registro_desde;
  const nombre = p => escape(p.nombre || 'Proveedor') + ` <span style="color:var(--gris-texto);font-size:12px">(${escape(p.codigo_proveedor)})</span>`;
  const btnNombre = p => `<button class="btn-card-mini" title="Poner nombre a este proveedor" onclick="cpPonerNombre('${escape(p.codigo_proveedor)}', '${escape((p.nombre || '').replace(/'/g, ''))}')">✏️</button>`;

  $v.innerHTML = `
  <div class="contenedor">
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:6px">
      <h2 style="margin:0">Cambios de precio de Sage ${ayuda('Cada vez que llegan los precios de Sage, la app compara artículo a artículo y guarda los que han cambiado (PVL o PVPR). Así sabes qué laboratorios ha actualizado ya la oficina y cuáles faltan, sin que nadie tenga que contártelo.')}</h2>
      <select onchange="_cpDias=Number(this.value);renderCambiosPrecios()" style="margin-left:auto;padding:6px 10px;border-radius:8px">
        ${[30, 90, 180, 365].map(d => `<option value="${d}" ${d === _cpDias ? 'selected' : ''}>Últimos ${d} días</option>`).join('')}
      </select>
    </div>
    <p style="color:var(--gris-texto);margin:0 0 18px">${desde
      ? `Registro activo desde el ${escape(_cpFecha(desde))}.`
      : 'El registro acaba de ponerse en marcha: aparecerán aquí los cambios a partir de la próxima vez que la oficina modifique precios en Sage.'}</p>

    ${_cpBloqueTarifas()}

    <h3 style="margin:0 0 8px">Han cambiado precios (${cambiados.length})</h3>
    ${cambiados.length ? `
    <div style="overflow-x:auto"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">Laboratorio / proveedor</th><th>Artículos cambiados</th><th>PVL, cambio medio</th><th>Último cambio</th><th></th></tr></thead>
      <tbody>${cambiados.map(p => `
        <tr>
          <td>${nombre(p)} ${btnNombre(p)}</td>
          <td style="text-align:center">${p.articulos_cambiados}${p.articulos_catalogo ? ` <span style="color:var(--gris-texto);font-size:12px">de ${p.articulos_catalogo} en catálogo</span>` : ''}</td>
          <td style="text-align:center">${_cpVar(p.var_pvl)}</td>
          <td style="text-align:center">${escape(_cpFecha(p.ultimo_en_periodo))}</td>
          <td><button class="btn btn-secondary" style="padding:4px 10px" onclick="cpVerDetalle('${escape(p.codigo_proveedor)}')">Ver artículos</button></td>
        </tr>`).join('')}
      </tbody></table></div>` : `<p style="color:var(--gris-texto)">Ningún cambio de precio en este periodo.</p>`}

    <h3 style="margin:26px 0 8px">Sin cambios en el periodo (${pendientes.length}) ${ayuda('Laboratorios con artículos en los catálogos cuyos precios no han cambiado en Sage en el periodo elegido. Si un laboratorio ha mandado tarifa nueva y sigue aquí, la oficina aún no la ha metido.')}</h3>
    ${pendientes.length ? `
    <div style="overflow-x:auto"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">Laboratorio / proveedor</th><th>Artículos en catálogo</th><th>Último cambio registrado</th></tr></thead>
      <tbody>${pendientes.map(p => `
        <tr>
          <td>${nombre(p)} ${btnNombre(p)}</td>
          <td style="text-align:center">${p.articulos_catalogo}</td>
          <td style="text-align:center">${p.ultimo_cambio ? escape(_cpFecha(p.ultimo_cambio)) : '<span style="color:var(--gris-texto)">ninguno registrado</span>'}</td>
        </tr>`).join('')}
      </tbody></table></div>` : `<p style="color:var(--gris-texto)">Todos los laboratorios del catálogo han cambiado precios en este periodo.</p>`}
  </div>`;
}

async function cpVerDetalle(cod) {
  const p = (_cpDatos && _cpDatos.proveedores || []).find(x => String(x.codigo_proveedor) === String(cod)) || {};
  const modal = document.createElement('div');
  modal.className = 'modal-bg';
  modal.innerHTML = `<div class="modal-card modal-card-ancho"><div class="modal-header">
      <h3>${escape(p.nombre || 'Proveedor')} · cambios de precio</h3>
      <button class="modal-cerrar" onclick="this.closest('.modal-bg').remove()">×</button></div>
      <div class="cp-detalle"><div class="loading">Cargando…</div></div></div>`;
  document.body.appendChild(modal);
  const $d = modal.querySelector('.cp-detalle');
  try {
    const r = await api(`/api/admin/cambios-precios/proveedor/${encodeURIComponent(cod)}?dias=${_cpDias}`);
    const filas = r.cambios || [];
    const pct = (a, b) => (a > 0 && b > 0) ? _cpVar(((b / a) - 1) * 100) : '';
    $d.innerHTML = `<div style="max-height:60vh;overflow:auto"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">Artículo</th><th>PVL antes → ahora</th><th>PVPR antes → ahora</th><th>Fecha</th></tr></thead>
      <tbody>${filas.map(f => `<tr>
        <td><b>${escape(f.codigo)}</b> ${escape(f.nombre || '')}${f.en_catalogo ? ' <span title="Sale en alguna lámina" style="font-size:11px;background:#fce7f3;color:#9d174d;border-radius:6px;padding:1px 6px">en catálogo</span>' : ''}</td>
        <td style="text-align:center;white-space:nowrap">${_cpEuro(f.precio_pvf_old)} → <b>${_cpEuro(f.precio_pvf_new)}</b> ${pct(Number(f.precio_pvf_old), Number(f.precio_pvf_new))}</td>
        <td style="text-align:center;white-space:nowrap">${_cpEuro(f.precio_pvp_old)} → <b>${_cpEuro(f.precio_pvp_new)}</b></td>
        <td style="text-align:center;white-space:nowrap">${escape(_cpFecha(f.changed_at))}</td></tr>`).join('')}
      </tbody></table></div>
      <p style="color:var(--gris-texto);font-size:12px;margin-top:8px">${filas.length} cambio${filas.length === 1 ? '' : 's'} en los últimos ${_cpDias} días.</p>`;
  } catch (e) {
    $d.innerHTML = `<div class="error-msg">Error: ${escape(e.message)}</div>`;
  }
}

async function cpPonerNombre(cod, actual) {
  const nuevo = prompt('Nombre del laboratorio para el proveedor ' + cod + ' de Sage (déjalo vacío para quitarlo):', actual || '');
  if (nuevo === null) return;
  try {
    await api('/api/admin/proveedores/' + encodeURIComponent(cod) + '/nombre', { method: 'PUT', body: { nombre: nuevo } });
    renderCambiosPrecios();
  } catch (e) { alert('No se pudo guardar: ' + e.message); }
}
