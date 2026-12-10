// ============================================================================
// AI-ZONES - Detecta productos en una lamina de catalogo y devuelve bounding
// boxes normalizadas + codigos legibles (Codigo Nacional espanol, codigo del
// fabricante, precios). Usa gpt-4o Vision (no mini) con detail=high para
// tener suficiente precision en las coordenadas del recuadro.
//
// Formato tipico de nuestro catalogo (Beter, Essity, Onevit, Lomhifar):
// - Cada producto en su recuadro claro con foto + texto abajo
// - Codigo Nacional (CN xxx xxx.x) que coincide con codigo_sage en la BD
// - Codigo del fabricante (24.xxx en Beter, etc.)
// - PVL (sin IVA) y PVPR (con IVA)
// - Descripcion bilingue
// ============================================================================
import OpenAI from 'openai';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

let _client: OpenAI | null = null;
function getClient(): OpenAI | null {
  const apiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!_client) _client = new OpenAI({ apiKey });
  return _client;
}

const PROMPT = `Eres experto en catalogos de parafarmacia y distribucion sanitaria en Espana.

Tu tarea: analizar esta imagen de una lamina de catalogo comercial y localizar cada producto individual visible.

Para CADA producto identifica:
1. **Bounding box** que lo contiene ENTERO (imagen + textos + precios asociados). Coordenadas en % del ancho/alto TOTAL de la imagen (0-100).
2. **Codigo Nacional** ("CN xxx xxx.x") si aparece. Devuelve solo los digitos SIN puntos ni espacios (ej. "239939" o "2399396").
3. **Codigo del fabricante** (ej. "24.110" en Beter). Devuelve tal cual, con puntos si los tiene.
4. **Descripcion** del producto (usa la version en espanol si la hay).
5. **Formato** (unidades por caja, ej. "6 u. / B").
6. **PVL** (precio sin IVA), como numero decimal (ej. 5.96).
7. **PVPR** (precio con IVA), como numero decimal (ej. 10.50).
8. **Tamano/medida** si aparece (ej. "9 cm").

REGLAS IMPORTANTES:
- Si algun campo NO es visible, usa null. No inventes.
- Ignora encabezados, logos de seccion (SCISSORS, MANICURA, etc.), decoraciones, numeros de pagina.
- Los iconos con dibujos esquematicos (CURVA/RECTA/ROMA) NO son productos.
- Si la lamina es una portada o separador sin productos individuales, devuelve productos: [].
- Si un producto grande "ambiental" ocupa la mayor parte de la lamina, tambien cuenta como 1 producto.

Devuelve SOLO JSON valido con este formato exacto:
{
  "productos": [
    {
      "x": 6.5, "y": 8.0, "width": 18.0, "height": 25.0,
      "codigo_nacional": "239939",
      "codigo_fabricante": "24.110",
      "descripcion": "Manicura pieles, cromada",
      "formato": "6 u. / B",
      "pvl": 5.96,
      "pvpr": 10.50,
      "tamano": "9 cm"
    }
  ]
}

Sin explicaciones, sin markdown, sin comentarios. Solo el JSON.`;

export interface ZonaDetectada {
  x: number;
  y: number;
  width: number;
  height: number;
  codigo_nacional: string | null;
  codigo_fabricante: string | null;
  descripcion: string | null;
  formato: string | null;
  pvl: number | null;
  pvpr: number | null;
  tamano: string | null;
}

// Variable global que guarda el ultimo error de la IA (para debug en el endpoint)
let _ultimoError: string | null = null;
export function ultimoErrorIA(): string | null { return _ultimoError; }

/**
 * Llama a GPT-4o Vision y extrae los productos de una lamina.
 * Devuelve array vacio si no hay productos, o null si falla la IA.
 */
export async function detectarZonasIA(rutaImagenAbs: string): Promise<ZonaDetectada[] | null> {
  _ultimoError = null;
  const client = getClient();
  if (!client) { _ultimoError = 'OPENAI_API_KEY no configurada'; return null; }
  if (!fs.existsSync(rutaImagenAbs)) { _ultimoError = 'archivo no existe: ' + rutaImagenAbs; return null; }

  try {
    const buf = fs.readFileSync(rutaImagenAbs);
    const ext = path.extname(rutaImagenAbs).toLowerCase().replace('.', '') || 'png';
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
               : ext === 'webp' ? 'image/webp'
               : ext === 'gif' ? 'image/gif'
               : 'image/png';
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

    // Reintento interno: OpenAI puede tirar rate-limit o 500 puntual
    let resp: any = null;
    let ultimoError: any = null;
    for (let intento = 0; intento < 3; intento++) {
      try {
        resp = await client.chat.completions.create({
          model: 'gpt-4o',
          max_tokens: 16000, // subido de 4000 (algunas laminas grandes lo truncaban)
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: PROMPT },
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: { url: dataUrl, detail: 'high' }
                }
              ]
            }
          ]
        });
        break; // exito
      } catch (e: any) {
        ultimoError = e;
        const msg = String(e?.message || e);
        // No reintentar si es error de auth o modelo mal
        if (/invalid api key|401|unauthorized|model_not_found|invalid_request/i.test(msg)) {
          console.warn('[ai-zones] error no reintentable:', msg);
          return null;
        }
        // Esperar antes de reintentar (backoff exponencial)
        const espera = 1500 * Math.pow(2, intento);
        console.warn(`[ai-zones] intento ${intento + 1} fallo (${msg.substring(0, 100)}), reintento en ${espera}ms`);
        await new Promise(r => setTimeout(r, espera));
      }
    }
    if (!resp) {
      _ultimoError = String(ultimoError?.message || ultimoError || 'sin resp');
      console.warn('[ai-zones] agotados 3 reintentos:', _ultimoError);
      return null;
    }

    const texto = resp.choices?.[0]?.message?.content?.trim() || '';
    let parsed: any;
    try {
      parsed = JSON.parse(texto);
    } catch (e) {
      _ultimoError = 'JSON invalido de OpenAI: ' + texto.substring(0, 200);
      console.warn('[ai-zones]', _ultimoError);
      return null;
    }

    const raw = Array.isArray(parsed?.productos) ? parsed.productos : [];
    // Sanear cada zona
    const zonas: ZonaDetectada[] = [];
    for (const p of raw) {
      const x = typeof p?.x === 'number' ? Math.max(0, Math.min(100, p.x)) : NaN;
      const y = typeof p?.y === 'number' ? Math.max(0, Math.min(100, p.y)) : NaN;
      const width = typeof p?.width === 'number' ? Math.max(0, Math.min(100 - (isFinite(x) ? x : 0), p.width)) : NaN;
      const height = typeof p?.height === 'number' ? Math.max(0, Math.min(100 - (isFinite(y) ? y : 0), p.height)) : NaN;
      if (!isFinite(x) || !isFinite(y) || !isFinite(width) || !isFinite(height) || width < 1 || height < 1) continue;

      // Normalizar codigo nacional: quitar CN, puntos, espacios
      let cn: string | null = null;
      if (p?.codigo_nacional) {
        cn = String(p.codigo_nacional).replace(/[^\d]/g, '');
        if (cn.length < 5) cn = null; // demasiado corto para ser CN valido
      }

      zonas.push({
        x, y, width, height,
        codigo_nacional: cn,
        codigo_fabricante: p?.codigo_fabricante ? String(p.codigo_fabricante).trim().substring(0, 30) : null,
        descripcion: p?.descripcion ? String(p.descripcion).trim().substring(0, 250) : null,
        formato: p?.formato ? String(p.formato).trim().substring(0, 50) : null,
        pvl: typeof p?.pvl === 'number' ? p.pvl : null,
        pvpr: typeof p?.pvpr === 'number' ? p.pvpr : null,
        tamano: p?.tamano ? String(p.tamano).trim().substring(0, 30) : null
      });
    }
    return zonas;
  } catch (e: any) {
    _ultimoError = String(e?.message || e);
    console.warn('[ai-zones] error llamando a OpenAI:', _ultimoError);
    return null;
  }
}

// ============================================================================
// F3 PRECIOS DINAMICOS - fidelidad "tapar y reescribir"
// ============================================================================

export interface RecuadroRefinado {
  x: number; y: number; ancho: number; alto: number; // % del ancho/alto de la imagen (caja tapa)
  color_fondo: string;   // rgb(...) muestreado -> el rectangulo tapa queda invisible
  color_texto: string;   // rgb(...) de la tinta del numero
  tam_rel: number;       // font-size como % del ANCHO de la imagen
  alinear: 'left' | 'center' | 'right';
}

/**
 * Analiza un recorte y separa TINTA de FONDO sin asumir NADA de colores ni de polaridad.
 * Son 350+ laminas, cada una con su paleta: hay precio oscuro sobre claro, pero tambien
 * texto claro sobre fondo oscuro (cabeceras). Por eso:
 *  - El FONDO se estima con el BORDE del recorte (el texto siempre va en el centro).
 *  - La TINTA es lo que MAS SE ALEJA del fondo en luminancia, sea mas claro o mas oscuro.
 * Devuelve null si no hay contraste suficiente (ahi no hay texto).
 */
function _analizarCrop(data: Buffer | Uint8Array, cw: number, ch: number, C: number) {
  const n = cw * ch;
  const L = new Float64Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.299 * data[i * C] + 0.587 * data[i * C + 1] + 0.114 * data[i * C + 2];
  // Fondo = MODA del histograma (el tono mas repetido del recorte). Es lo mas fiable:
  // el fondo siempre domina en area y funciona igual con texto oscuro sobre claro que
  // con texto claro sobre oscuro. (Usar el borde fallaba en recortes que cortan letras.)
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[Math.min(255, Math.max(0, Math.round(L[i])))]++;
  let bgL = 0, mejor = -1;
  for (let v = 0; v < 256; v++) if (hist[v] > mejor) { mejor = hist[v]; bgL = v; }
  const D = new Float64Array(n);
  for (let i = 0; i < n; i++) D[i] = Math.abs(L[i] - bgL);
  const ord = Array.from(D).sort((a, b) => a - b);
  const dMax = ord[Math.floor(ord.length * 0.98)];
  if (dMax < 25) return null; // sin contraste real -> no hay texto
  return { L, D, bgL, umbral: dMax * 0.5, umbralNucleo: dMax * 0.75 };
}

/**
 * MANUAL: el usuario ha dibujado la caja sobre el precio -> su caja MANDA. Solo la
 * ajustamos a la tinta que hay dentro y muestreamos los colores reales.
 * Polaridad y colores se deducen de la propia lamina (ver _analizarCrop).
 */
async function _refinarManual(
  img: sharp.Sharp,
  W: number, H: number,
  cajaPct: { x: number; y: number; ancho: number; alto: number }
): Promise<RecuadroRefinado | null> {
  let cx = Math.max(0, Math.round(cajaPct.x * W / 100));
  let cy = Math.max(0, Math.round(cajaPct.y * H / 100));
  let cw = Math.min(W - cx, Math.round(cajaPct.ancho * W / 100));
  let ch = Math.min(H - cy, Math.round(cajaPct.alto * H / 100));
  if (cw < 3 || ch < 3) return null;
  const { data, info } = await img.extract({ left: cx, top: cy, width: cw, height: ch })
    .raw().toBuffer({ resolveWithObject: true });
  const C = info.channels;
  const a = _analizarCrop(data, cw, ch, C);
  if (!a) return null;
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, n = 0;
  let tr = 0, tg = 0, tb = 0, tn = 0, br = 0, bg = 0, bb = 0, bn = 0;
  for (let py = 0; py < ch; py++) for (let px = 0; px < cw; px++) {
    const k = py * cw + px, i = k * C, d = a.D[k];
    if (d > a.umbral) {                       // TINTA (mas clara u oscura que el fondo)
      if (px < minX) minX = px; if (px > maxX) maxX = px;
      if (py < minY) minY = py; if (py > maxY) maxY = py;
      n++;
      if (d > a.umbralNucleo) { tr += data[i]; tg += data[i + 1]; tb += data[i + 2]; tn++; }
    } else if (d < a.umbral * 0.15) {         // FONDO PURO (excluye el antialiasing del
      br += data[i]; bg += data[i + 1]; bb += data[i + 2]; bn++;  // borde de las letras, que
    }                                         // ensuciaba el color de la tapa)
  }
  if (n < 4 || maxX < minX) return null;
  const pad = 2;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(cw - 1, maxX + pad); maxY = Math.min(ch - 1, maxY + pad);
  const tw = maxX - minX + 1, th = maxY - minY + 1;
  return {
    x: +((cx + minX) / W * 100).toFixed(3),
    y: +((cy + minY) / H * 100).toFixed(3),
    ancho: +(tw / W * 100).toFixed(3),
    alto: +(th / H * 100).toFixed(3),
    color_fondo: bn ? `rgb(${Math.round(br / bn)},${Math.round(bg / bn)},${Math.round(bb / bn)})` : 'rgb(255,255,255)',
    color_texto: tn ? `rgb(${Math.round(tr / tn)},${Math.round(tg / tn)},${Math.round(tb / tn)})` : 'rgb(43,42,41)',
    tam_rel: +((th * 1.29) / W * 100).toFixed(3),
    alinear: 'left',
  };
}

/**
 * Dada una caja APROXIMADA (en %) donde hay un precio impreso, muestrea el PNG real
 * y devuelve la caja AJUSTADA + color de fondo + color de tinta + tamano de fuente,
 * para tapar el numero viejo y reescribir el actual de forma indistinguible.
 * Es la generalizacion del prototipo validado sobre la lamina 47.
 */
export async function refinarRecuadroPrecio(
  rutaImagenAbs: string,
  cajaPct: { x: number; y: number; ancho: number; alto: number },
  clipPct?: { x: number; y: number; ancho: number; alto: number }, // limite (zona del producto): el crop NUNCA lo excede
  modo: 'ia' | 'manual' = 'ia'
): Promise<RecuadroRefinado | null> {
  try {
    if (!fs.existsSync(rutaImagenAbs)) return null;
    const img = sharp(rutaImagenAbs).ensureAlpha();
    const meta = await img.metadata();
    const W = meta.width || 0, H = meta.height || 0;
    if (!W || !H) return null;

    // MANUAL: la caja que ha dibujado el usuario MANDA. Solo la ajustamos a la tinta que
    // hay DENTRO y muestreamos colores; nada de ampliar ni de elegir bloques (con "0,07 €"
    // el € va separado y la heuristica de "bloque mas a la derecha" dejaba la caja diminuta).
    if (modo === 'manual') return await _refinarManual(img, W, H, cajaPct);

    // Caja aproximada -> px, con un margen para no perder digitos si la IA se queda corta
    const padX = Math.max(6, cajaPct.ancho * W / 100 * 0.35);
    const padY = Math.max(6, cajaPct.alto * H / 100 * 0.45);
    let cx = Math.round(cajaPct.x * W / 100 - padX);
    let cy = Math.round(cajaPct.y * H / 100 - padY);
    let cw = Math.round(cajaPct.ancho * W / 100 + padX * 2);
    let ch = Math.round(cajaPct.alto * H / 100 + padY * 2);
    // Recortar el crop al CLIP (zona del producto) para no muestrear texto de vecinos.
    if (clipPct) {
      const lx0 = Math.floor(clipPct.x * W / 100), ly0 = Math.floor(clipPct.y * H / 100);
      const lx1 = Math.ceil((clipPct.x + clipPct.ancho) * W / 100), ly1 = Math.ceil((clipPct.y + clipPct.alto) * H / 100);
      const nx0 = Math.max(cx, lx0), ny0 = Math.max(cy, ly0);
      const nx1 = Math.min(cx + cw, lx1), ny1 = Math.min(cy + ch, ly1);
      cx = nx0; cy = ny0; cw = nx1 - nx0; ch = ny1 - ny0;
    }
    cx = Math.max(0, cx); cy = Math.max(0, cy);
    cw = Math.min(W - cx, Math.max(4, cw)); ch = Math.min(H - cy, Math.max(4, ch));
    if (cw < 4 || ch < 4) return null;

    const { data, info } = await img.extract({ left: cx, top: cy, width: cw, height: ch })
      .raw().toBuffer({ resolveWithObject: true });
    const C = info.channels;
    const lum = (px: number, py: number) => {
      const i = (py * cw + px) * C;
      return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    };
    // Sin umbrales fijos ni suposicion de polaridad: cada lamina tiene su paleta y puede
    // haber texto claro sobre fondo oscuro. _analizarCrop deduce fondo y tinta del recorte.
    const an = _analizarCrop(data, cw, ch, C);
    if (!an) return null;
    const esTinta = (px: number, py: number) => an.D[py * cw + px] > an.umbral;
    let br = 0, bg = 0, bb = 0, bn = 0;
    // Cuenta de pixeles CON TINTA por FILA -> para segmentar en LINEAS de texto y
    // no fundir dos precios contiguos (P.V.L. y P.V.P.R.) en un unico recuadro gigante.
    const rowDark = new Array(ch).fill(0);
    for (let py = 0; py < ch; py++) for (let px = 0; px < cw; px++) {
      const k = py * cw + px, i = k * C;
      if (an.D[k] > an.umbral) rowDark[py]++;
      // Fondo PURO: excluye el antialiasing del borde de las letras (ensuciaba la tapa).
      else if (an.D[k] < an.umbral * 0.15) { br += data[i]; bg += data[i + 1]; bb += data[i + 2]; bn++; }
    }
    // Umbral de fila "con tinta": al menos 2px o 2% del ancho del crop
    const rowMin = Math.max(2, Math.floor(cw * 0.02));
    // Bandas = tramos consecutivos de filas con tinta (permitiendo huecos de 1px)
    const bandas: { y0: number; y1: number; peso: number }[] = [];
    let by0 = -1, hueco = 0, peso = 0;
    for (let py = 0; py < ch; py++) {
      if (rowDark[py] >= rowMin) {
        if (by0 < 0) { by0 = py; peso = 0; }
        peso += rowDark[py]; hueco = 0;
      } else if (by0 >= 0) {
        if (++hueco > 1) { bandas.push({ y0: by0, y1: py - hueco, peso }); by0 = -1; }
      }
    }
    if (by0 >= 0) bandas.push({ y0: by0, y1: ch - 1, peso });
    if (!bandas.length) return null;
    // Elegir la banda cuyo centro este mas cerca del centro de la caja que dio la IA;
    // si no hay pista fiable, la de mas tinta.
    const hintCy = (cajaPct.y + cajaPct.alto / 2) * H / 100 - cy;
    let banda = bandas[0];
    if (Number.isFinite(hintCy) && hintCy >= 0 && hintCy <= ch) {
      let bestD = 1e9;
      for (const b of bandas) { const c = (b.y0 + b.y1) / 2; const d = Math.abs(c - hintCy); if (d < bestD) { bestD = d; banda = b; } }
    } else {
      for (const b of bandas) if (b.peso > banda.peso) banda = b;
    }
    // Dentro de la banda: segmentar en CLUSTERS por columna (hueco grande = separacion
    // entre la ETIQUETA "P.V.L." y el NUMERO). Elegimos el cluster mas cercano al centro-x
    // de la caja de la IA para tapar SOLO el numero y NO pisar la etiqueta.
    const bandH = banda.y1 - banda.y0 + 1;
    const colDark = new Array(cw).fill(0);
    for (let px = 0; px < cw; px++) { let c = 0; for (let py = banda.y0; py <= banda.y1; py++) if (esTinta(px, py)) c++; colDark[px] = c; }
    const gapMax = Math.max(2, Math.round(bandH * 0.35)); // huecos entre digitos se fusionan; el de la etiqueta (mas ancho) separa
    const clusters: { x0: number; x1: number; peso: number }[] = [];
    let cx0 = -1, chueco = 0, cpeso = 0;
    for (let px = 0; px < cw; px++) {
      if (colDark[px] > 0) { if (cx0 < 0) { cx0 = px; cpeso = 0; } cpeso += colDark[px]; chueco = 0; }
      else if (cx0 >= 0) { if (++chueco > gapMax) { clusters.push({ x0: cx0, x1: px - chueco, peso: cpeso }); cx0 = -1; } }
    }
    if (cx0 >= 0) clusters.push({ x0: cx0, x1: cw - 1, peso: cpeso });
    if (!clusters.length) return null;
    // En "P.V.L.  5,96EUR" el NUMERO es SIEMPRE el ultimo bloque de la linea (tras la
    // etiqueta). Elegimos el cluster MAS A LA DERECHA -> nunca tapamos la etiqueta.
    // (padX limitado ya evita que el crop se extienda mas alla del numero por la derecha.)
    let clus = clusters[0];
    for (const cc of clusters) if (cc.x1 > clus.x1) clus = cc;
    // bbox final: cluster elegido (x) x banda (y), + color de tinta dentro de esa caja
    let minX = clus.x0, maxX = clus.x1, minY = banda.y1, maxY = banda.y0, dark = 0;
    let tr = 0, tg = 0, tb = 0, tn = 0;
    for (let py = banda.y0; py <= banda.y1; py++) for (let px = clus.x0; px <= clus.x1; px++) {
      const k = py * cw + px, i = k * C;
      if (an.D[k] > an.umbral) {
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        dark++;
        if (an.D[k] > an.umbralNucleo) { tr += data[i]; tg += data[i + 1]; tb += data[i + 2]; tn++; }
      }
    }
    if (dark < 4 || minX > maxX || minY > maxY) return null; // no encontramos texto
    // Ajuste fino: pequeno padding alrededor del texto detectado (2px) sin salir del crop
    const pad2 = 2;
    minX = Math.max(0, minX - pad2); minY = Math.max(0, minY - pad2);
    maxX = Math.min(cw - 1, maxX + pad2); maxY = Math.min(ch - 1, maxY + pad2);
    const tightW = maxX - minX + 1, tightH = maxY - minY + 1;
    // De crop-coords a px absolutos y a %
    const absX = cx + minX, absY = cy + minY;
    const color_texto = tn ? `rgb(${Math.round(tr / tn)},${Math.round(tg / tn)},${Math.round(tb / tn)})` : 'rgb(43,42,41)';
    const color_fondo = bn ? `rgb(${Math.round(br / bn)},${Math.round(bg / bn)},${Math.round(bb / bn)})` : 'rgb(255,255,255)';
    // font-size ~= alto_del_texto * 1.29 (calibrado en el prototipo); en % del ANCHO de imagen
    const fontPx = tightH * 1.29;
    return {
      x: +(absX / W * 100).toFixed(3),
      y: +(absY / H * 100).toFixed(3),
      ancho: +(tightW / W * 100).toFixed(3),
      alto: +(tightH / H * 100).toFixed(3),
      color_fondo, color_texto,
      tam_rel: +(fontPx / W * 100).toFixed(3),
      alinear: 'left',
    };
  } catch (e: any) {
    console.warn('[precio-fidelidad] refinar fallo:', String(e?.message || e));
    return null;
  }
}

const PROMPT_PRECIOS = `Eres experto en catalogos de parafarmacia espanoles.
Analiza esta lamina y, para CADA producto con precio visible, localiza el RECUADRO EXACTO
que envuelve SOLO el NUMERO del precio (los digitos + el simbolo de moneda), NO la etiqueta
("P.V.L.", "PVP", "P.V.P.R.", etc.) ni la descripcion.

Un producto puede tener DOS precios (ej. "P.V.L. 5.96 EUR" y "P.V.P.R. 10.50 EUR"): devuelve
una caja para cada uno.

Para cada precio devuelve:
- codigo_nacional: digitos del CN del producto sin puntos/espacios (para casar con la BD). null si no se ve.
- codigo_fabricante: ej. "24.110". null si no se ve.
- tipo: "pvl" para el precio menor/sin IVA (P.V.L./PVL/PVF), "pvpr" para el mayor/con IVA (P.V.P.R./PVP/PVPR).
- valor: el numero impreso como decimal (ej. 5.96).
- sep_decimal: "." o "," segun lo que use la imagen.
- box: {x,y,width,height} en % del ancho/alto TOTAL de la imagen, envolviendo SOLO el numero+moneda.

Devuelve SOLO JSON valido:
{"precios":[{"codigo_nacional":"239939","codigo_fabricante":"24.110","tipo":"pvl","valor":5.96,"sep_decimal":".","box":{"x":11.5,"y":34.5,"width":6.5,"height":1.6}}]}
Sin markdown ni explicaciones.`;

export interface PrecioDetectado {
  codigo_nacional: string | null;
  codigo_fabricante: string | null;
  tipo: 'pvl' | 'pvpr';
  valor: number | null;
  sep_decimal: string;
  box: { x: number; y: number; width: number; height: number };
}

type Caja = { x: number; y: number; width: number; height: number };

/**
 * v381/v382 (9-dic-2026) AFINAR LA CAJA DE UN PRECIO. Mirando la lamina entera, la IA lee bien
 * el numero pero su caja puede ir desviada hasta un 8 % (VCS pag. 10: el 9,08 esta en y 92 % y
 * la IA dijo 84,5 %; con un recorte estrecho ni siquiera estaba dentro). Pedirle coordenadas en
 * un recorte tampoco basta: confunde precios de filas vecinas. Lo que si hace bien es ELEGIR
 * CASILLA en una cuadricula rotulada (A1, B2…). Dos niveles: ventana amplia (6x14 casillas) y,
 * alrededor de la casilla elegida, otra cuadricula fina (6x6). El refinado por tinta
 * (refinarRecuadroPrecio) ajusta despues el borde exacto. Devuelve % de la lamina o null.
 */
export async function afinarCajaPrecioIA(rutaImagenAbs: string, box: Caja, valor: number): Promise<Caja | null> {
  const client = getClient();
  if (!client) return null;
  try {
    const meta = await sharp(rutaImagenAbs).metadata();
    const W = meta.width || 0, H = meta.height || 0;
    if (!W || !H) return null;
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    const v1 = { x0: Math.max(0, cx - 20), x1: Math.min(100, cx + 20), y0: Math.max(0, cy - 14), y1: Math.min(100, cy + 14) };
    const c1 = await _casillaEnRejilla(client, rutaImagenAbs, W, H, v1, 6, 14, valor);
    if (!c1) return null;
    const v2 = { x0: Math.max(0, c1.x - c1.width), x1: Math.min(100, c1.x + 2 * c1.width), y0: Math.max(0, c1.y - c1.height), y1: Math.min(100, c1.y + 2 * c1.height) };
    const c2 = await _casillaEnRejilla(client, rutaImagenAbs, W, H, v2, 6, 6, valor);
    const c = c2 || c1;
    // La casilla con un poco de margen: el numero puede pisar la casilla vecina.
    return { x: Math.max(0, c.x - c.width * 0.4), y: Math.max(0, c.y - c.height * 0.3), width: c.width * 1.8, height: c.height * 1.6 };
  } catch { return null; }
}

// Pinta una cuadricula rotulada sobre la ventana v (en % de la lamina) y pregunta en que casilla
// esta el CENTRO del precio. Devuelve la casilla en % de la lamina, o null si no lo ve.
async function _casillaEnRejilla(client: any, ruta: string, W: number, H: number, v: { x0: number; x1: number; y0: number; y1: number }, COLS: number, ROWS: number, valor: number): Promise<Caja | null> {
  const ext = { left: Math.round(v.x0 / 100 * W), top: Math.round(v.y0 / 100 * H), width: Math.round((v.x1 - v.x0) / 100 * W), height: Math.round((v.y1 - v.y0) / 100 * H) };
  if (ext.width < 12 || ext.height < 12) return null;
  const ancho = 1000, alto = Math.max(200, Math.round(ext.height * ancho / ext.width));
  const base = await sharp(ruta).extract(ext).resize(ancho, alto, { fit: 'fill' }).png().toBuffer();
  const cw = ancho / COLS, ch = alto / ROWS, letras = 'ABCDEFGHIJ';
  const fs = Math.max(11, Math.min(18, Math.round(ch * 0.35)));
  let svg = `<svg width="${ancho}" height="${alto}" xmlns="http://www.w3.org/2000/svg">`;
  for (let c = 1; c < COLS; c++) svg += `<line x1="${c * cw}" y1="0" x2="${c * cw}" y2="${alto}" stroke="#00a0ff" stroke-width="2"/>`;
  for (let r = 1; r < ROWS; r++) svg += `<line x1="0" y1="${r * ch}" x2="${ancho}" y2="${r * ch}" stroke="#00a0ff" stroke-width="2"/>`;
  for (let c = 0; c < COLS; c++) for (let r = 0; r < ROWS; r++)
    svg += `<text x="${c * cw + 3}" y="${r * ch + fs}" font-family="sans-serif" font-size="${fs}" font-weight="bold" fill="#00a0ff">${letras[c]}${r + 1}</text>`;
  svg += '</svg>';
  const img = await sharp(base).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
  const txt = valor.toFixed(2), txtC = txt.replace('.', ',');
  const r = await client.chat.completions.create({
    model: 'gpt-4o', max_tokens: 100, temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: `La imagen lleva una cuadricula azul con casillas rotuladas (columnas A-${letras[COLS - 1]}, filas 1-${ROWS}; el rotulo va en la esquina superior izquierda de cada casilla). Busca el precio impreso ${txtC} (o ${txt}). OJO: puede haber otros precios cerca; tiene que ser exactamente ${txtC}. Di la casilla donde esta el CENTRO de ese numero. JSON: {"casilla":"C7"} o {"casilla":null} si no esta. Sin explicaciones.` },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + img.toString('base64'), detail: 'high' } }] }
    ]
  });
  const m = String(JSON.parse(r.choices?.[0]?.message?.content || '{}')?.casilla || '').toUpperCase().match(/^([A-J])(\d{1,2})$/);
  if (!m) return null;
  const ci = letras.indexOf(m[1]), ri = Number(m[2]) - 1;
  if (ci < 0 || ci >= COLS || ri < 0 || ri >= ROWS) return null;
  const fx = (v.x1 - v.x0) / COLS, fy = (v.y1 - v.y0) / ROWS;
  return { x: v.x0 + ci * fx, y: v.y0 + ri * fy, width: fx, height: fy };
}

/** Vision: localiza la caja de cada NUMERO de precio en la lamina. */
export async function detectarPreciosIA(rutaImagenAbs: string): Promise<PrecioDetectado[] | null> {
  _ultimoError = null;
  const client = getClient();
  if (!client) { _ultimoError = 'OPENAI_API_KEY no configurada'; return null; }
  if (!fs.existsSync(rutaImagenAbs)) { _ultimoError = 'archivo no existe'; return null; }
  try {
    const buf = fs.readFileSync(rutaImagenAbs);
    const ext = path.extname(rutaImagenAbs).toLowerCase().replace('.', '') || 'png';
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    let resp: any = null, ultimoError: any = null;
    for (let intento = 0; intento < 3; intento++) {
      try {
        resp = await client.chat.completions.create({
          model: 'gpt-4o', max_tokens: 16000, temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: PROMPT_PRECIOS },
            { role: 'user', content: [{ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }] }
          ]
        });
        // v397 (10-dic, lámina 927 Coronation): a veces OpenAI contesta VACÍO sin error (2 de 3
        // intentos en el servidor; a mano funcionaba 3 de 3). Una respuesta vacía también se reintenta.
        if (!String(resp?.choices?.[0]?.message?.content || '').trim()) {
          ultimoError = new Error('respuesta vacía (finish=' + resp?.choices?.[0]?.finish_reason + ')');
          resp = null;
          await new Promise(r => setTimeout(r, 1500 * Math.pow(2, intento)));
          continue;
        }
        break;
      } catch (e: any) {
        ultimoError = e;
        const msg = String(e?.message || e);
        if (/invalid api key|401|unauthorized|model_not_found|invalid_request/i.test(msg)) return null;
        await new Promise(r => setTimeout(r, 1500 * Math.pow(2, intento)));
      }
    }
    if (!resp) { _ultimoError = 'La IA no contestó tras 3 intentos: ' + String(ultimoError?.message || 'sin resp'); return null; }
    const texto = resp.choices?.[0]?.message?.content?.trim() || '';
    let parsed: any;
    try { parsed = JSON.parse(texto); } catch { _ultimoError = 'JSON invalido: ' + texto.slice(0, 200); return null; }
    const raw = Array.isArray(parsed?.precios) ? parsed.precios : [];
    const out: PrecioDetectado[] = [];
    for (const p of raw) {
      const b = p?.box || {};
      const x = Math.max(0, Math.min(100, Number(b.x)));
      const y = Math.max(0, Math.min(100, Number(b.y)));
      const width = Math.max(0, Math.min(100 - x, Number(b.width)));
      const height = Math.max(0, Math.min(100 - y, Number(b.height)));
      if (![x, y, width, height].every(Number.isFinite) || width < 0.5 || height < 0.3) continue;
      const tipo = String(p?.tipo || '').toLowerCase() === 'pvpr' ? 'pvpr' : 'pvl';
      let cn: string | null = p?.codigo_nacional ? String(p.codigo_nacional).replace(/\D/g, '') : null;
      if (cn && cn.length < 5) cn = null;
      out.push({
        codigo_nacional: cn,
        codigo_fabricante: p?.codigo_fabricante ? String(p.codigo_fabricante).trim().slice(0, 30) : null,
        tipo, valor: typeof p?.valor === 'number' ? p.valor : null,
        sep_decimal: p?.sep_decimal === ',' ? ',' : (p?.sep_decimal === '.' ? '.' : ','),
        box: { x, y, width, height },
      });
    }
    return out;
  } catch (e: any) {
    _ultimoError = String(e?.message || e);
    return null;
  }
}
