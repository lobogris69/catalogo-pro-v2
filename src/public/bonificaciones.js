// ============================================================================
// CatalogPRO · FICHA DE BONIFICACIONES (v344, 3-dic-2026)
// ----------------------------------------------------------------------------
// Los escalados por cantidad («6 uds -10 % / 12 uds -15 %», «1+1») NO están en Sage: hasta
// ahora solo vivían dibujados en la lámina. Aquí se registran por grupo de artículos, se
// revisan una vez («visto bueno») y de aquí saldrá la etiqueta de oferta de la lámina.
// Reglas de Fernando:
//  - Por defecto el escalado cuenta las unidades de CADA referencia (no se suman).
//  - Solo se suman entre referencias si el grupo es «combinable» (familia de tiritas).
//  - Un CN puede ir «sin bonificación» dentro de un grupo que sí la tiene (cosas de la casa).
//  - Pedido mínimo = caja de origen; avisar si un escalado empieza por debajo del mínimo.
// Datos: GET/POST /api/admin/bonificaciones, PUT/DELETE /api/admin/bonificaciones/:id,
//        POST /api/admin/bonificaciones/:id/revisado
// ============================================================================

let _bfProveedor = '1652';   // Essity por defecto
let _bfDatos = null;
let _bfFiltro = '';

const _bfEuro = v => (v == null || v === '') ? '—' : Number(v).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';

function _bfEscalonTxt(e) {
  if (e.regalo) return `${e.uds}+${e.regalo}`;
  return `${e.uds} uds −${String(e.dto).replace('.', ',')} %`;
}
function bfOfertaTxt(g) {
  // v352 texto libre («10+2+EXPO» de VCS): manda sobre los escalones, igual que en la etiqueta.
  if (g.texto_oferta && String(g.texto_oferta).trim()) return 'OFERTA: ' + String(g.texto_oferta).trim();
  const es = g.escalones || [];
  return es.length ? 'OFERTA: ' + es.map(_bfEscalonTxt).join(' · ') : 'Sin oferta';
}

// Avisos de un grupo: lo que conviene mirar antes de darle el visto bueno.
function _bfAvisos(g) {
  const av = [];
  const es = g.escalones || [];
  const primero = es.length ? es[0].uds : null;
  for (const c of g.cns || []) {
    if (!c.nombre) av.push(`El CN ${c.cn} no está en Sage.`);
    else if (!c.activo || c.es_baja) av.push(`El CN ${c.cn} está de baja o inactivo en Sage.`);
    if (primero && c.pedido_minimo && !c.sin_bonificacion && g.ambito !== 'combinable' && primero < c.pedido_minimo) {
      av.push(`El CN ${c.cn} tiene pedido mínimo ${c.pedido_minimo} y el escalado empieza en ${primero}.`);
    }
  }
  if (!es.length && !g.texto_oferta && !(g.cns || []).some(c => c.pedido_minimo)) av.push('No tiene escalones ni pedido mínimo.');
  return av;
}

async function renderBonificaciones() {
  const $v = document.getElementById('vista-contenido');
  if (!$v) return;
  $v.innerHTML = `<div class="contenedor"><div class="loading">Cargando bonificaciones…</div></div>`;
  try {
    _bfDatos = await api('/api/admin/bonificaciones?proveedor=' + encodeURIComponent(_bfProveedor));
  } catch (e) {
    $v.innerHTML = `<div class="contenedor"><div class="error-msg">Error: ${escape(e.message)}</div></div>`;
    return;
  }
  pintarBonificaciones();
}

function pintarBonificaciones() {
  const $v = document.getElementById('vista-contenido');
  if (!$v || !_bfDatos) return;
  const provs = _bfDatos.proveedores || [];
  if (!provs.some(p => p.codigo_proveedor === _bfProveedor)) provs.unshift({ codigo_proveedor: _bfProveedor, nombre: 'Proveedor ' + _bfProveedor, grupos: 0 });
  const f = _bfFiltro.trim().toLowerCase();
  const grupos = (_bfDatos.grupos || []).filter(g => !f
    || g.nombre.toLowerCase().includes(f)
    || (g.cns || []).some(c => c.cn.includes(f) || (c.nombre || '').toLowerCase().includes(f)));
  const total = (_bfDatos.grupos || []).length;
  const revisados = (_bfDatos.grupos || []).filter(g => g.revisado_at).length;
  const conAviso = (_bfDatos.grupos || []).filter(g => _bfAvisos(g).length).length;

  $v.innerHTML = `
  <div class="contenedor">
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:6px">
      <h2 style="margin:0">Bonificaciones ${ayuda('Aquí se guardan los escalados por cantidad de cada laboratorio (no están en Sage). Cada grupo dice qué códigos nacionales entran, qué escalones tiene y el pedido mínimo de cada referencia. Cuando un grupo esté bien, pulsa «Dar visto bueno»: de aquí saldrá la etiqueta de oferta de la lámina. Si cambias algo, hay que volver a darle el visto bueno.')}</h2>
      <select onchange="_bfProveedor=this.value;renderBonificaciones()" style="margin-left:auto;padding:6px 10px;border-radius:8px">
        ${provs.map(p => `<option value="${escape(p.codigo_proveedor)}" ${p.codigo_proveedor === _bfProveedor ? 'selected' : ''}>${escape(p.nombre || p.codigo_proveedor)}</option>`).join('')}
      </select>
      <button class="btn btn-primary" onclick="bfEditar(null)">+ Nuevo grupo</button>
    </div>
    <p style="color:var(--gris-texto);margin:0 0 12px">${total} grupos · <b style="color:#15803d">${revisados} con visto bueno</b> · ${total - revisados} por revisar${conAviso ? ` · <b style="color:#b45309">${conAviso} con avisos</b>` : ''}</p>
    <input type="search" placeholder="Buscar por nombre o código nacional…" value="${escape(_bfFiltro)}"
      oninput="_bfFiltro=this.value;clearTimeout(window._bfT);window._bfT=setTimeout(pintarBonificaciones,250)"
      style="width:100%;max-width:420px;padding:8px 12px;border-radius:10px;border:1px solid var(--borde, #ddd);margin-bottom:16px">
    ${grupos.length ? grupos.map(_bfTarjeta).join('') : '<p style="color:var(--gris-texto)">No hay grupos todavía.</p>'}
  </div>`;
}

function _bfTarjeta(g) {
  const avisos = _bfAvisos(g);
  const comb = g.ambito === 'combinable';
  const etiqueta = (txt, fondo, color) => `<span style="font-size:11px;background:${fondo};color:${color};border-radius:6px;padding:2px 7px;white-space:nowrap">${txt}</span>`;
  return `
  <div class="card" style="padding:14px 16px;margin-bottom:12px;border-left:4px solid ${g.revisado_at ? '#16a34a' : '#f59e0b'}">
    <div style="display:flex;gap:10px;align-items:flex-start;flex-wrap:wrap">
      <div style="flex:1;min-width:220px">
        <div style="font-weight:700;font-size:16px">${escape(g.nombre)}
          ${g.lamina_ref ? `<span style="color:var(--gris-texto);font-weight:400;font-size:12px"> · lámina ${escape(g.lamina_ref)}</span>` : ''}</div>
        <div style="margin:6px 0;display:flex;gap:6px;flex-wrap:wrap">
          ${comb ? etiqueta('Se suman todas las referencias', '#ede9fe', '#5b21b6') : etiqueta('Cuenta cada referencia', '#f3f4f6', '#374151')}
          ${g.contexto === 'lote' ? etiqueta('En lote / expositor', '#e0f2fe', '#075985') : ''}
          ${g.revisado_at ? etiqueta('✓ Visto bueno · ' + escape(new Date(g.revisado_at).toLocaleDateString('es-ES')), '#dcfce7', '#15803d') : etiqueta('Por revisar', '#fef3c7', '#b45309')}
        </div>
        <div style="display:inline-block;background:#fdf2f8;color:#9d174d;border-radius:8px;padding:6px 10px;font-weight:700">${escape(bfOfertaTxt(g))}</div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn btn-secondary" style="padding:4px 10px" onclick="bfEditar(${g.id})">✏️ Editar</button>
        ${g.revisado_at
          ? `<button class="btn btn-secondary" style="padding:4px 10px" onclick="bfRevisado(${g.id}, false)">Quitar visto bueno</button>`
          : `<button class="btn btn-primary" style="padding:4px 10px" onclick="bfRevisado(${g.id}, true)">✓ Dar visto bueno</button>`}
      </div>
    </div>
    ${avisos.length ? `<div style="margin-top:8px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:6px 10px;font-size:13px;color:#92400e">⚠️ ${avisos.map(escape).join('<br>⚠️ ')}</div>` : ''}
    <div style="overflow-x:auto;margin-top:10px"><table class="stats-top-tabla" style="width:100%">
      <thead><tr><th style="text-align:left">CN</th><th style="text-align:left">Artículo (Sage)</th><th>PVL Sage</th><th>Pedido mínimo</th><th>Bonificación</th></tr></thead>
      <tbody>${(g.cns || []).map(c => `<tr>
        <td><b>${escape(c.cn)}</b></td>
        <td>${c.nombre ? escape(c.nombre) : '<span style="color:#b91c1c">no está en Sage</span>'}</td>
        <td style="text-align:center;white-space:nowrap">${_bfEuro(c.pvl)}</td>
        <td style="text-align:center">${c.pedido_minimo ? c.pedido_minimo + ' uds' : '—'}</td>
        <td style="text-align:center">${c.sin_bonificacion ? etiqueta('Sin bonificación', '#fee2e2', '#991b1b') : ((g.escalones || []).length ? 'Sí' : '—')}</td>
      </tr>`).join('')}</tbody></table></div>
    ${g.notas ? `<div style="margin-top:8px;font-size:13px;color:var(--gris-texto)">📝 ${escape(g.notas)}</div>` : ''}
  </div>`;
}

async function bfRevisado(id, ok) {
  try {
    await api(`/api/admin/bonificaciones/${id}/revisado`, { method: 'POST', body: { revisado: ok } });
    renderBonificaciones();
  } catch (e) { alert('No se pudo guardar: ' + e.message); }
}

// ----------------------------------------------------------------------------
// Editor de un grupo
// ----------------------------------------------------------------------------
function bfEditar(id) {
  const g = id ? (_bfDatos.grupos || []).find(x => x.id === id) : { nombre: '', ambito: 'referencia', contexto: 'suelto', escalones: [], cns: [], notas: '', lamina_ref: '' };
  if (!g) return;
  const modal = document.createElement('div');
  modal.className = 'modal-bg';
  modal.innerHTML = `<div class="modal-card modal-card-ancho"><div class="modal-header">
      <h3>${id ? 'Editar grupo' : 'Nuevo grupo de bonificación'}</h3>
      <button class="modal-cerrar" onclick="this.closest('.modal-bg').remove()">×</button></div>
    <div class="bf-form" style="max-height:70vh;overflow:auto;padding-right:4px">
      <label style="display:block;font-weight:600;margin-bottom:4px">Nombre del grupo</label>
      <input class="bf-nombre" value="${escape(g.nombre)}" style="width:100%;padding:8px;border-radius:8px;border:1px solid #ddd;margin-bottom:10px">
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <div style="flex:1;min-width:180px"><label style="display:block;font-weight:600;margin-bottom:4px">Cómo se cuentan las unidades ${ayuda('«Cada referencia»: el escalado se aplica a las unidades de cada código nacional por separado (lo normal). «Se suman»: se suman las unidades de todas las referencias del grupo y el escalado se aplica al total (familia de tiritas).')}</label>
          <select class="bf-ambito" style="width:100%;padding:8px;border-radius:8px">
            <option value="referencia" ${g.ambito !== 'combinable' ? 'selected' : ''}>Cada referencia por separado</option>
            <option value="combinable" ${g.ambito === 'combinable' ? 'selected' : ''}>Se suman todas las referencias</option>
          </select></div>
        <div style="flex:1;min-width:160px"><label style="display:block;font-weight:600;margin-bottom:4px">Dónde vale</label>
          <select class="bf-contexto" style="width:100%;padding:8px;border-radius:8px">
            <option value="suelto" ${g.contexto !== 'lote' ? 'selected' : ''}>Venta suelta (lámina)</option>
            <option value="lote" ${g.contexto === 'lote' ? 'selected' : ''}>Dentro de un lote / expositor</option>
          </select></div>
        <div style="width:140px"><label style="display:block;font-weight:600;margin-bottom:4px">Lámina</label>
          <input class="bf-lamina" value="${escape(g.lamina_ref || '')}" style="width:100%;padding:8px;border-radius:8px;border:1px solid #ddd"></div>
      </div>

      <label style="display:block;font-weight:600;margin:6px 0 4px">Escalones ${ayuda('Cada fila es un escalón: a partir de cuántas unidades y qué descuento. Para ofertas tipo 1+1, 3+3, elige «unidades de regalo».')}</label>
      <div class="bf-escalones"></div>
      <button type="button" class="btn btn-secondary" style="padding:4px 10px;margin:4px 0 12px" onclick="bfAddEscalon(this.closest('.bf-form'))">+ Añadir escalón</button>

      <label style="display:block;font-weight:600;margin:6px 0 4px">O la oferta tal cual ${ayuda('Para ofertas que no caben en escalones, como «10+2+EXPO» o «EXPOSITOR COMBINADO 20+4 + 2 TESTERS». Si escribes algo aquí, la etiqueta de la lámina pone este texto y no los escalones. Déjalo vacío para usar los escalones.')}</label>
      <input class="bf-texto" value="${escape(g.texto_oferta || '')}" maxlength="200" placeholder="Ej.: 10+2+EXPO" style="width:100%;padding:8px;border-radius:8px;border:1px solid #ddd;margin-bottom:12px">

      <label style="display:block;font-weight:600;margin:6px 0 4px">Códigos nacionales del grupo</label>
      <div class="bf-cns"></div>
      <div style="display:flex;gap:6px;align-items:center;margin:6px 0 12px;flex-wrap:wrap">
        <input class="bf-pegar" placeholder="Pega uno o varios CN separados por comas o espacios" style="flex:1;min-width:220px;padding:8px;border-radius:8px;border:1px solid #ddd">
        <button type="button" class="btn btn-secondary" style="padding:4px 10px" onclick="bfAddCns(this.closest('.bf-form'))">Añadir</button>
      </div>

      <label style="display:block;font-weight:600;margin-bottom:4px">Notas</label>
      <textarea class="bf-notas" rows="2" style="width:100%;padding:8px;border-radius:8px;border:1px solid #ddd">${escape(g.notas || '')}</textarea>
      <div style="display:inline-block;background:#fdf2f8;color:#9d174d;border-radius:8px;padding:6px 10px;font-weight:700;margin-top:10px" class="bf-preview"></div>
    </div>
    <div style="display:flex;gap:8px;justify-content:space-between;margin-top:14px;flex-wrap:wrap">
      ${id ? `<button class="btn btn-secondary" style="color:#b91c1c" onclick="bfQuitar(${id}, this)">Quitar grupo</button>` : '<span></span>'}
      <div style="display:flex;gap:8px">
        <button class="btn btn-secondary" onclick="this.closest('.modal-bg').remove()">Cancelar</button>
        <button class="btn btn-primary" onclick="bfGuardar(${id || 'null'}, this)">Guardar</button>
      </div>
    </div></div>`;
  document.body.appendChild(modal);
  const $f = modal.querySelector('.bf-form');
  (g.escalones || []).forEach(e => bfAddEscalon($f, e));
  if (!(g.escalones || []).length) bfAddEscalon($f);
  (g.cns || []).forEach(c => _bfFilaCn($f, c));
  $f.addEventListener('input', () => _bfPreview($f));
  $f.addEventListener('change', () => _bfPreview($f));
  _bfPreview($f);
}

function bfAddEscalon($f, e) {
  const fila = document.createElement('div');
  fila.className = 'bf-esc';
  fila.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:6px;flex-wrap:wrap';
  const regalo = e && e.regalo;
  fila.innerHTML = `A partir de <input type="number" min="1" class="bf-uds" value="${e ? e.uds : ''}" style="width:70px;padding:6px;border-radius:8px;border:1px solid #ddd"> uds
    <select class="bf-tipo" style="padding:6px;border-radius:8px">
      <option value="dto" ${!regalo ? 'selected' : ''}>descuento %</option>
      <option value="regalo" ${regalo ? 'selected' : ''}>unidades de regalo</option>
    </select>
    <input type="text" inputmode="decimal" class="bf-valor" value="${e ? (regalo ? e.regalo : String(e.dto).replace('.', ',')) : ''}" style="width:70px;padding:6px;border-radius:8px;border:1px solid #ddd">
    <button type="button" class="btn-card-mini" title="Quitar escalón" onclick="const f=this.closest('.bf-form');this.parentElement.remove();_bfPreview(f)">🗑️</button>`;
  $f.querySelector('.bf-escalones').appendChild(fila);
}

function _bfFilaCn($f, c) {
  const fila = document.createElement('div');
  fila.className = 'bf-cn';
  fila.dataset.cn = c.cn;
  fila.style.cssText = 'display:flex;gap:8px;align-items:center;padding:4px 0;border-bottom:1px solid #f1f1f1;flex-wrap:wrap';
  fila.innerHTML = `<b style="width:64px">${escape(c.cn)}</b>
    <span style="flex:1;min-width:160px;font-size:13px">${c.nombre ? escape(c.nombre) : '<span style="color:var(--gris-texto)">(se comprobará en Sage al guardar)</span>'}</span>
    <label style="font-size:13px">Mínimo <input type="number" min="1" class="bf-min" value="${c.pedido_minimo || ''}" style="width:60px;padding:4px;border-radius:6px;border:1px solid #ddd"></label>
    <label style="font-size:13px;white-space:nowrap"><input type="checkbox" class="bf-sin" ${c.sin_bonificacion ? 'checked' : ''}> Sin bonificación</label>
    <button type="button" class="btn-card-mini" title="Quitar del grupo" onclick="this.parentElement.remove()">🗑️</button>`;
  $f.querySelector('.bf-cns').appendChild(fila);
}

function bfAddCns($f) {
  const $i = $f.querySelector('.bf-pegar');
  const ya = new Set([...$f.querySelectorAll('.bf-cn')].map(x => x.dataset.cn));
  for (const cn of ($i.value.match(/\d{6,7}/g) || [])) {
    const c6 = cn.slice(0, 6);
    if (!ya.has(c6)) { _bfFilaCn($f, { cn: c6 }); ya.add(c6); }
  }
  $i.value = '';
}

function _bfLeer($f) {
  return {
    codigo_proveedor: _bfProveedor,
    nombre: $f.querySelector('.bf-nombre').value,
    ambito: $f.querySelector('.bf-ambito').value,
    contexto: $f.querySelector('.bf-contexto').value,
    lamina_ref: $f.querySelector('.bf-lamina').value,
    notas: $f.querySelector('.bf-notas').value,
    texto_oferta: $f.querySelector('.bf-texto').value,
    escalones: [...$f.querySelectorAll('.bf-esc')].map(r => {
      const uds = r.querySelector('.bf-uds').value;
      const v = r.querySelector('.bf-valor').value.replace(',', '.');
      return r.querySelector('.bf-tipo').value === 'regalo' ? { uds, regalo: v } : { uds, dto: v };
    }),
    cns: [...$f.querySelectorAll('.bf-cn')].map(r => ({
      cn: r.dataset.cn,
      pedido_minimo: r.querySelector('.bf-min').value,
      sin_bonificacion: r.querySelector('.bf-sin').checked,
    })),
  };
}

function _bfPreview($f) {
  const d = _bfLeer($f);
  const es = d.escalones
    .map(e => ({ uds: parseInt(e.uds, 10), dto: Number(e.dto), regalo: parseInt(e.regalo, 10) || 0 }))
    .filter(e => e.uds > 0 && (e.regalo > 0 || (e.dto > 0 && e.dto < 100)))
    .sort((a, b) => a.uds - b.uds);
  $f.querySelector('.bf-preview').textContent = 'Así saldrá: ' + bfOfertaTxt({ escalones: es, texto_oferta: d.texto_oferta });
}

async function bfGuardar(id, btn) {
  const $f = btn.closest('.modal-card').querySelector('.bf-form');
  const d = _bfLeer($f);
  btn.disabled = true;
  try {
    await api('/api/admin/bonificaciones' + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body: d });
    btn.closest('.modal-bg').remove();
    renderBonificaciones();
  } catch (e) {
    btn.disabled = false;
    alert('No se pudo guardar: ' + e.message);
  }
}

async function bfQuitar(id, btn) {
  if (!confirm('¿Quitar este grupo de bonificación? Se guarda en el histórico, no se borra del todo.')) return;
  try {
    await api('/api/admin/bonificaciones/' + id, { method: 'DELETE' });
    btn.closest('.modal-bg').remove();
    renderBonificaciones();
  } catch (e) { alert('No se pudo quitar: ' + e.message); }
}
