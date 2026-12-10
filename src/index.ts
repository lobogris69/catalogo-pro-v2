import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';

// multer 1.x entrega el NOMBRE del archivo leído como latin1, no UTF-8: «Promoción.png» llegaba
// como «PromociÃ³n» y ese nombre se usa de título automático de la lámina (27-nov-2026). Se
// corrige aquí, en el fileFilter, que multer llama para CADA archivo antes de guardarlo: así vale
// para todas las subidas. Si el nombre ya trae caracteres fuera de latin1, o no es UTF-8 válido,
// se deja tal cual. NFC: el Mac y algunos móviles escriben la tilde aparte («o» + «´»).
function nombreArchivoUtf8(n: string): string {
  if (!n || /[^\x00-\xff]/.test(n) || !/[\x80-\xff]/.test(n)) return (n || '').normalize('NFC');
  const d = Buffer.from(n, 'latin1').toString('utf8');
  return (d.includes('\uFFFD') ? n : d).normalize('NFC');
}
function multerUtf8(opts: multer.Options = {}) {
  const filtro = opts.fileFilter;
  return multer({
    ...opts,
    fileFilter: (req, file, cb) => {
      file.originalname = nombreArchivoUtf8(file.originalname);
      if (filtro) filtro(req, file, cb); else cb(null, true);
    },
  });
}
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import dotenv from 'dotenv';
import sharp from 'sharp';
import {
  getMegaStorage,
  ensureFolder,
  uploadFileBuffer,
  shareFolderLink,
  sanitizeName,
  nombreCarpetaCatalogo,
  nombreLaminaOrdenada,
  debugCredenciales,
  invalidarSesionMega,
  ROOT_FOLDER,
  COMERCIALES_FOLDER,
  GENERAL_FOLDER
} from './mega';
import { generarTagsIA, resolverRutaImagen } from './ai-tags';
import { detectarZonasIA, ultimoErrorIA, refinarRecuadroPrecio, detectarPreciosIA, afinarCajaPrecioIA } from './ai-zones';
import { parseExcelTabla, computarTabla, renderTablaExpositor, resumenExcel, detectarViva, vivificarTabla, cn6DeCelda, claveDeCelda } from './expositor-tablas';
import { registrarWebPublica } from './web-publica';
import { registrarAreaClientes } from './area-clientes';
import { registrarPedidoClientes } from './area-clientes-pedido';

// ============================================================================
// AI-TAGS - dispara generacion en background y hace UPDATE cuando esta listo.
// No lanza. No bloquea la respuesta HTTP.
// ============================================================================
function generarTagsBackground(sheetId: number, imagenPathAbs: string, titulo: string | null): void {
  setImmediate(async () => {
    try {
      const tags = await generarTagsIA(imagenPathAbs, titulo);
      if (!tags) return;
      // Solo escribir si la lamina sigue existiendo y no tiene tags puestos a mano
      await pool.query(
        `UPDATE sheets SET tags = $1, updated_at = NOW()
         WHERE id = $2 AND (tags IS NULL OR tags = '')`,
        [tags, sheetId]
      );
    } catch (e: any) {
      console.warn('[ai-tags-bg] fallo para sheet ' + sheetId + ':', e?.message || e);
    }
  });
}

const execAsync = promisify(exec);

dotenv.config();

// MEMORIA: sharp retiene memoria NATIVA (caché de operaciones + un hilo por núcleo) que el
// Linux del contenedor no devuelve al sistema, dejando el RSS clavado en varios GB tras
// procesar imágenes grandes. Sin caché y con 1 hilo, el colchón baja mucho; el coste es
// procesar un pelín más despacio, imperceptible aquí. (Complementa a MALLOC_ARENA_MAX=2 en
// las variables de Railway.)
sharp.cache(false);
sharp.concurrency(1);

// ============================================================================
// CONFIGURACION
// ============================================================================
const app = express();
// Railway esta detras de un proxy. Confiar en X-Forwarded-For (1 hop) para
// que req.ip devuelva la IP real del cliente (necesario para rate-limit).
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'cambia-este-secreto-en-produccion';
// Sin JWT_SECRET (o con uno corto), cualquiera que lea este código —el repo es público— podría
// fabricarse una sesión de admin con el valor por defecto. En Railway, mejor no arrancar.
if (process.env.RAILWAY_ENVIRONMENT && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  console.error('❌ Falta JWT_SECRET (mínimo 32 caracteres). No arranco en Railway sin él.');
  process.exit(1);
}
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/app/data/uploads';
const FRONTEND_DIR = path.join(__dirname, 'public');

// Crear directorio de uploads si no existe
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
// Carpeta dedicada a miniaturas (~400px WebP) generadas con sharp
const THUMBS_DIR = path.join(UPLOADS_DIR, 'thumbs');
if (!fs.existsSync(THUMBS_DIR)) {
  fs.mkdirSync(THUMBS_DIR, { recursive: true });
}

// ============================================================================
// MINIATURAS (sharp) - se usan en listas/mosaicos. El PNG original se mantiene
// intacto para el visor a pantalla completa donde se necesita maxima calidad.
// ============================================================================
// Borra un archivo de /uploads/ de forma segura (no lanza si no existe o falla).
// Acepta tanto rutas web ("/uploads/abc.jpg") como solo el filename.
function borrarUploadSeguro(rutaWeb: string | null | undefined): void {
  if (!rutaWeb) return;
  try {
    let rel = String(rutaWeb);
    if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
    else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
    const abs = path.join(UPLOADS_DIR, rel);
    // Sanity check: que el path resuelto este DENTRO de UPLOADS_DIR (evitar ../../etc/passwd)
    if (!abs.startsWith(UPLOADS_DIR)) return;
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch (e) {
    console.warn('[borrarUploadSeguro] falla borrando ' + rutaWeb + ':', (e as Error).message);
  }
}

// ============================================================================
// AUDIT LOG de laminas (no lanza si falla; nunca debe romper la operacion)
// tipo_cambio: 'created' | 'updated_image' | 'updated_meta' | 'deleted'
// ============================================================================
type TipoCambioSheet = 'created' | 'updated_image' | 'updated_meta' | 'deleted'
  | 'updated_zonas' | 'updated_precios' | 'updated_tablas' | 'updated_oculta';

async function logSheetChange(
  tipoCambio: TipoCambioSheet,
  sheetId: number | null,
  catalogId: number | null,
  titulo: string | null,
  campos: any,
  actor: { id?: number; name?: string } | null
): Promise<void> {
  try {
    // Traer nombre del catalogo para el snapshot (util cuando la lamina
    // se borra: el catalog_name queda registrado para el email de resumen).
    let catalogName: string | null = null;
    if (catalogId) {
      const c = await pool.query('SELECT name FROM catalogs WHERE id = $1', [catalogId]);
      catalogName = c.rows[0]?.name || null;
    }
    await pool.query(
      `INSERT INTO sheet_audit_log
         (sheet_id, catalog_id, catalog_name, titulo, tipo_cambio, campos_json, actor_id, actor_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        sheetId,
        catalogId,
        catalogName,
        titulo ? String(titulo).substring(0, 255) : null,
        tipoCambio,
        campos ? JSON.stringify(campos) : null,
        actor?.id || null,
        actor?.name || null
      ]
    );
  } catch (e: any) {
    console.warn('[audit-log] no se pudo registrar cambio:', e.message);
  }
}

// Trabajar las zonas de una lamina son DECENAS de peticiones (arrastrar un recuadro
// son varias, y una deteccion con IA otras tantas). Si cada una dejara su linea, el
// historial no habria quien lo leyera. Asi que los cambios del mismo tipo sobre la
// misma lamina se AGRUPAN en una sola linea mientras sigas trabajando en ella: se le
// refresca la fecha y se le suma un contador. Pasada la ventana, empieza linea nueva.
const VENTANA_AGRUPAR_MIN = 30;

async function logSheetChangeAgrupado(
  tipoCambio: 'updated_zonas' | 'updated_precios' | 'updated_tablas',
  sheetId: number,
  actor: { id?: number; name?: string } | null,
  detalle?: string
): Promise<void> {
  try {
    const s = await pool.query('SELECT catalog_id, titulo FROM sheets WHERE id = $1', [sheetId]);
    if (!s.rows.length) return;
    const previa = await pool.query(
      `SELECT id, campos_json FROM sheet_audit_log
        WHERE sheet_id = $1 AND tipo_cambio = $2
          AND created_at > NOW() - ($3 || ' minutes')::interval
        ORDER BY created_at DESC LIMIT 1`,
      [sheetId, tipoCambio, String(VENTANA_AGRUPAR_MIN)]);
    if (previa.rows.length) {
      const c = previa.rows[0].campos_json || {};
      const n = (Number(c.n) || 1) + 1;
      await pool.query(
        `UPDATE sheet_audit_log SET created_at = NOW(), campos_json = $1 WHERE id = $2`,
        [JSON.stringify({ ...c, n, ultimo: detalle || c.ultimo || null }), previa.rows[0].id]);
      return;
    }
    await logSheetChange(tipoCambio, sheetId, s.rows[0].catalog_id, s.rows[0].titulo,
      { n: 1, ultimo: detalle || null }, actor);
  } catch (e: any) {
    console.warn('[audit-log] no se pudo agrupar cambio:', e.message);
  }
}

// Reprocesa un PNG in-place para corregir colores oscuros causados por perfiles
// ICC embebidos que los navegadores interpretan distinto al visor de fotos.
// Sin perdida, misma resolucion. Solo actua en PNG con perfil.
// Devuelve true si tuvo que modificar el archivo.
async function normalizarPngColor(rutaAbs: string): Promise<boolean> {
  try {
    if (!fs.existsSync(rutaAbs)) return false;
    const ext = path.extname(rutaAbs).toLowerCase();
    if (ext !== '.png') return false;
    const meta = await sharp(rutaAbs).metadata();
    // Solo si hay perfil ICC (los PNG limpios de sRGB no necesitan procesado)
    if (!meta.hasProfile) return false;
    const buf = await sharp(rutaAbs)
      .toColorspace('srgb')
      .png({ compressionLevel: 9, palette: false, effort: 6 })
      .toBuffer();
    fs.writeFileSync(rutaAbs, buf);
    return true;
  } catch (e: any) {
    console.warn('[color-fix] falla en ' + rutaAbs + ':', e?.message || e);
    return false;
  }
}

async function generarMiniatura(rutaOriginalAbs: string, nombreOriginal: string): Promise<string | null> {
  try {
    if (!fs.existsSync(rutaOriginalAbs)) return null;
    // Nombre del thumb: mismo basename pero forzado a .webp
    const base = path.parse(nombreOriginal).name; // sin extension
    const thumbName = base + '.webp';
    const thumbAbs = path.join(THUMBS_DIR, thumbName);
    // Si ya existe (regeneracion), sobreescribimos
    await sharp(rutaOriginalAbs)
      .resize({ width: 400, height: 600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(thumbAbs);
    return '/uploads/thumbs/' + thumbName;
  } catch (e) {
    // Si sharp falla (formato raro, archivo corrupto), seguimos sin miniatura
    console.warn('[thumbs] generarMiniatura falló para ' + nombreOriginal + ':', (e as Error).message);
    return null;
  }
}

// TAMAÑO MÍNIMO DE LÁMINA — el arreglo EN ORIGEN de "unas láminas salen pequeñas"
// (incidencias #16, #26-#30). Había láminas exportadas a 96 dpi (600x960) junto a las
// normales (~1240x1754). Cada pantalla que pinta láminas (solo visor, modo sencillo,
// pantalla completa…) necesitaba su propia regla CSS para estirar las pequeñas, y la que
// no la tenía las dejaba pequeñas: se arreglaba un modo y aparecía en el siguiente.
// Ahora el servidor las agranda al subirlas, así TODAS miden lo mismo y ninguna pantalla,
// presente o futura, depende de acordarse de estirarlas. Agrandar no inventa detalle
// (se ven algo blandas hasta resubirlas a 150 dpi), pero el tamaño queda igualado.
// Zonas, recuadros de precio y tablas van en % de la lámina: no se descuadran.
const LAMINA_ALTO_MINIMO = 1500;   // por debajo, en una tablet se queda corta
const LAMINA_ALTO_OBJETIVO = 1754; // A4 a 150 dpi, el tamaño de la mayoría
async function agrandarLaminaPequena(origenAbs: string, destinoAbs: string = origenAbs): Promise<{ antes: string; despues: string } | null> {
  try {
    if (!fs.existsSync(origenAbs)) return null;
    const m = await sharp(origenAbs).metadata();
    if (!m.width || !m.height || m.height >= LAMINA_ALTO_MINIMO) return null;
    if (!['png', 'jpeg', 'webp'].includes(String(m.format))) return null;
    let s = sharp(origenAbs).resize({ height: LAMINA_ALTO_OBJETIVO, kernel: 'lanczos3' });
    if (m.format === 'jpeg') s = s.jpeg({ quality: 90, mozjpeg: true });
    else if (m.format === 'webp') s = s.webp({ quality: 90 });
    else s = s.png({ compressionLevel: 9, effort: 6 });
    const buf = await s.toBuffer();
    fs.writeFileSync(destinoAbs, buf);
    const n = await sharp(buf).metadata();
    return { antes: m.width + 'x' + m.height, despues: n.width + 'x' + n.height };
  } catch (e: any) {
    console.warn('[tamano-lamina] falla en ' + origenAbs + ':', e?.message || e);
    return null;
  }
}

// Todo lo que hay que hacerle a una imagen de lámina recién subida, en un solo sitio:
// colores (perfil ICC) y tamaño mínimo. Cualquier camino de subida llama a ESTA.
async function prepararImagenLamina(rutaAbs: string): Promise<void> {
  await normalizarPngColor(rutaAbs);
  await agrandarLaminaPequena(rutaAbs);
  await generarVista(rutaAbs);
}

// VERSIÓN "PARA MIRAR" de cada lámina (10 sep 2026). Con poca cobertura las láminas
// se dibujaban a trozos, de arriba abajo: el catálogo de un comercial pesa ~535 MB
// (1,6 MB de media, alguna de 9 MB), porque son PNG a resolución de imprenta. Para
// VERLAS en una tablet basta un WEBP de 2000 px de lado mayor, que pesa una fracción y
// se ve igual. El original NO se toca: sigue sirviendo para PDF, precios, editor e
// impresión. La vista vive en /uploads/vista/<nombre>.webp; si falta, la ruta de abajo
// la genera la primera vez que alguien la pide (y la app, si falla, cae al original).
const VISTAS_DIR = path.join(UPLOADS_DIR, 'vista');
const VISTA_LADO_MAX = 2000;
function nombreVista(nombreOriginal: string): string { return path.parse(nombreOriginal).name + '.webp'; }
// De una en una: sharp con PNG grandes dispara la memoria (ver sharp.concurrency(1)), y
// al abrir un catálogo sin vistas pueden llegar decenas de peticiones a la vez.
let _colaVistas: Promise<any> = Promise.resolve();
function generarVista(rutaOriginalAbs: string): Promise<string | null> {
  const tarea = _colaVistas.then(async () => {
    try {
      if (!fs.existsSync(rutaOriginalAbs)) return null;
      fs.mkdirSync(VISTAS_DIR, { recursive: true });
      const destino = path.join(VISTAS_DIR, nombreVista(path.basename(rutaOriginalAbs)));
      const tmp = destino + '.' + process.pid + '-' + Date.now() + '.tmp';
      await sharp(rutaOriginalAbs)
        .resize({ width: VISTA_LADO_MAX, height: VISTA_LADO_MAX, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })   // PNG con transparencia: fondo blanco, no negro
        .webp({ quality: 85 })
        .toFile(tmp);
      fs.renameSync(tmp, destino);            // escribir y renombrar: nadie lee una a medias
      return destino;
    } catch (e: any) {
      console.warn('[vista] falla en ' + rutaOriginalAbs + ':', e?.message || e);
      return null;
    }
  });
  _colaVistas = tarea.catch(() => null);
  return tarea;
}

// ============================================================================
// POSTGRES POOL (resiliente)
// - max 10 conexiones simultaneas (suficiente para nuestro trafico)
// - idle timeout 30s para soltar conexiones inactivas
// - connection timeout 10s al levantar (no se cuelga eternamente al arrancar)
// - error handler: si una conexion idle muere (red, reinicio Postgres),
//   se LOGUEA pero el proceso NO crashea. La proxima query la sustituye.
// ============================================================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});
// Sin este handler, un error en una conexion idle CRASHEA el proceso entero.
// Con el, lo logueamos y seguimos: el pool descartara esa conexion y abrira
// otra cuando la necesite. Patron oficial recomendado por node-postgres.
pool.on('error', (err) => {
  console.error('[pg-pool] error en conexion idle (no crashea):', err.message);
});

// ============================================================================
// MIDDLEWARES
// ============================================================================
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors());
// Compresion HTTP gzip/brotli para respuestas de texto (JS, CSS, JSON, HTML).
// Las imagenes ya estan comprimidas (PNG/JPG/WebP) -> filter las salta.
app.use(compression({
  threshold: 1024, // no comprimir respuestas <1KB
  filter: (req, res) => {
    const ct = res.getHeader('content-type');
    if (typeof ct === 'string' && /(image|video|application\/octet-stream|application\/pdf|application\/zip)/i.test(ct)) {
      return false;
    }
    return compression.filter(req, res);
  }
}));
// Última petición atendida. Solo sirve para que, si el proceso se cae, el log
// diga QUÉ se estaba haciendo: sin esto un 502 es imposible de rastrear.
let _ultimaPeticion = '(ninguna)';
let _ultimaPeticionAt = Date.now();
app.use((req, _res, next) => {
  if (req.path !== '/api/health') {
    _ultimaPeticion = `${req.method} ${req.path} @ ${new Date().toISOString()}`;
    _ultimaPeticionAt = Date.now();
  }
  next();
});

// RED DE SEGURIDAD DE MEMORIA. sharp/libvips + la generación de PDF dejan memoria NATIVA
// retenida (RSS) que el SO no devuelve; con el tiempo subía a ~3 GB. sharp.cache(false) y
// MALLOC_ARENA_MAX=2 lo FRENAN pero no lo topan. Aquí, si el RSS pasa del límite, se reinicia
// el proceso de forma CONTROLADA (Railway lo relanza con restartPolicy ON_FAILURE), en vez de
// arriesgar un OOM abrupto que corte peticiones. Se espera a un hueco SIN peticiones (o, como
// mucho, 15 min) para no cortar a nadie; con la copia offline el reinicio (~10-20s) apenas se
// nota. Ajustable con RSS_LIMIT_MB.
const RSS_LIMIT_MB = Number(process.env.RSS_LIMIT_MB || 2000);
let _reinicioPorMemoriaPedido = false;
setInterval(() => {
  const rss = Math.round(process.memoryUsage().rss / 1048576);
  if (rss <= RSS_LIMIT_MB) return;
  if (!_reinicioPorMemoriaPedido) {
    _reinicioPorMemoriaPedido = true;
    console.error(`[MEM] RSS ${rss}MB > ${RSS_LIMIT_MB}MB: reinicio controlado en cuanto haya un hueco sin peticiones.`);
  }
  const idleMs = Date.now() - _ultimaPeticionAt;
  const forzarYa = idleMs > 15 * 60 * 1000;   // llevamos 15 min esperando hueco: salir igual
  if (idleMs > 20 * 1000 || forzarYa) {
    console.error(`[MEM] Saliendo (RSS ${rss}MB, inactivo ${Math.round(idleMs/1000)}s). Última petición: ${_ultimaPeticion}`);
    setTimeout(() => process.exit(1), 300).unref();
  }
}, 60 * 1000).unref();

app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Servir frontend estatico
app.use(express.static(FRONTEND_DIR));
// Servir uploads con cache agresivo (los nombres incluyen timestamp/hash, son immutable)
// Una vez que el navegador descarga una lamina, no la vuelve a pedir durante 1 ano.
// Versión ligera "para mirar" (ver generarVista). Va ANTES del estático de /uploads.
// Si ya existe se sirve tal cual; si no, se genera ahora desde el original y se guarda.
app.get('/uploads/vista/:file', async (req: Request, res: Response) => {
  try {
    const file = String(req.params.file || '');
    if (path.basename(file) !== file || file.startsWith('.') || !file.toLowerCase().endsWith('.webp')) {
      res.status(404).end(); return;
    }
    const destino = path.join(VISTAS_DIR, file);
    if (!fs.existsSync(destino)) {
      const base = file.slice(0, -5);
      // '' y '.': hay originales sin extensión o acabados en punto ("…_2025.").
      const orig = ['.png', '.jpg', '.jpeg', '.webp', '.PNG', '.JPG', '.JPEG', '.', '']
        .map(ext => path.join(UPLOADS_DIR, base + ext))
        .find(p => fs.existsSync(p));
      if (!orig) { res.status(404).end(); return; }
      const hecha = await generarVista(orig);
      if (!hecha) { res.status(404).end(); return; }   // la app cae al original
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('image/webp');
    res.sendFile(destino);
  } catch (_) {
    res.status(404).end();
  }
});
app.use('/uploads', express.static(UPLOADS_DIR, {
  maxAge: '365d',
  immutable: true,
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
}));

// ============================================================================
// PARAM VALIDATION (Express app.param)
// Valida AUTOMATICAMENTE que cualquier :id, :cid, :sid, :uid, :sheetId, :zoneId,
// :versionId, :versionNumber en la ruta sea un entero positivo. Si no, responde
// 400 con mensaje limpio (evita el SQL error 500 "invalid input syntax for
// type integer: NaN" cuando alguien pide /api/clients/count u otros paths con
// texto donde la app espera un numero).
// ============================================================================
const validateNumericParam = (paramName: string) => (
  req: Request, res: Response, next: NextFunction, value: string
): void => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER) {
    res.status(400).json({ success: false, error: `Parametro ${paramName} invalido (debe ser entero positivo)` });
    return;
  }
  next();
};
['id', 'cid', 'sid', 'uid', 'sheetId', 'zoneId', 'versionId', 'versionNumber'].forEach(name => {
  app.param(name, validateNumericParam(name));
});

// ============================================================================
// AUTH MIDDLEWARE
// ============================================================================
interface AuthRequest extends Request {
  user?: { id: number; email: string; role: string; name: string; sage_commercial_code?: string };
}

function verifyToken(req: AuthRequest, res: Response, next: NextFunction): void {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'No autorizado' });
    return;
  }
  const token = auth.substring(7);
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as any;
    req.user = decoded;

    // === IMPERSONACION ===
    // Si admin envia header X-Impersonate-User, simula ser ese usuario
    // Pero el rol REAL del que pide sigue siendo admin (controlado por requireRealAdmin)
    const impersonateHeader = req.headers['x-impersonate-user'];
    if (impersonateHeader && decoded.role === 'admin') {
      const targetId = Number(impersonateHeader);
      if (targetId > 0 && targetId !== decoded.id) {
        // Cargar el usuario impersonado (sincronamente con una query rapida)
        pool.query('SELECT id, email, name, role, sage_commercial_code FROM users WHERE id = $1 AND is_active = TRUE', [targetId])
          .then(r => {
            if (r.rows.length > 0) {
              const target = r.rows[0];
              req.user = {
                id: target.id,
                email: target.email,
                name: target.name,
                role: target.role,
                sage_commercial_code: target.sage_commercial_code,
                _realAdminId: decoded.id,
                _realAdminEmail: decoded.email
              } as any;
            }
            next();
          })
          .catch(() => next());
        return;
      }
    }
    next();
  } catch (e) {
    res.status(401).json({ success: false, error: 'Token invalido o caducado' });
  }
}

// verifyTokenDescarga: como verifyToken, pero acepta ademas el token por ?token=.
// Necesario SOLO en las descargas de ficheros grandes (PDF/ZIP): para que las baje el
// propio navegador (streaming a disco, con su barra de progreso y su reanudacion) hay
// que navegar a la URL, y una navegacion no lleva cabecera Authorization. Antes se
// bajaban con fetch()+blob(), o sea metiendo 500 MB en la memoria del navegador ->
// "Failed to fetch" (incidencias #11 y #12). Se limita a estas 4 rutas para no
// esparcir tokens por URLs (quedan en logs e historial) en el resto de la API.
function verifyTokenDescarga(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.headers.authorization && typeof req.query.token === 'string' && req.query.token) {
    req.headers.authorization = 'Bearer ' + req.query.token;
  }
  verifyToken(req, res, next);
}

// requireAdmin acepta admin REAL o admin impersonando (porque solo admin puede impersonar)
function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  const u = req.user as any;
  // Es admin REAL si tiene _realAdminId (impersonando) o si su rol es admin
  if (!u) {
    res.status(403).json({ success: false, error: 'No autorizado' });
    return;
  }
  if (u._realAdminId || u.role === 'admin') {
    next();
    return;
  }
  res.status(403).json({ success: false, error: 'Solo admin' });
}

// requireRealAdmin: solo admin REAL (no impersonando). Para gestion de usuarios.
function requireRealAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  const u = req.user as any;
  if (!u) {
    res.status(403).json({ success: false, error: 'No autorizado' });
    return;
  }
  if (u._realAdminId) {
    res.status(403).json({ success: false, error: 'No permitido mientras impersonas otro usuario' });
    return;
  }
  if (u.role !== 'admin') {
    res.status(403).json({ success: false, error: 'Solo admin' });
    return;
  }
  next();
}

// Helper B5: en algunos endpoints, si el catalogo es 'express' rechazamos
// porque sus laminas vienen del maestro y no se pueden subir/editar/borrar aqui.
// Devuelve true si OK (puede continuar), false si rechazado (ya envio respuesta).
async function assertNotExpress(catalogId: number, res: Response): Promise<boolean> {
  const r = await pool.query('SELECT tipo FROM catalogs WHERE id = $1', [catalogId]);
  if (r.rows.length === 0) {
    res.status(404).json({ success: false, error: 'Catalogo no encontrado' });
    return false;
  }
  if (r.rows[0].tipo === 'express') {
    res.status(400).json({
      success: false,
      error: 'No se puede modificar laminas en un Express. Las laminas pertenecen al maestro padre. Usa los endpoints /express-sheets para anadir/quitar/reordenar referencias.'
    });
    return false;
  }
  return true;
}

// Helper B5: igual que el anterior pero buscando el catalogo desde una sheet_id.
async function assertSheetNotInExpress(sheetId: number, res: Response): Promise<boolean> {
  const r = await pool.query(
    `SELECT c.tipo FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`,
    [sheetId]
  );
  if (r.rows.length === 0) {
    res.status(404).json({ success: false, error: 'Lamina no encontrada' });
    return false;
  }
  if (r.rows[0].tipo === 'express') {
    // Nota: una sheet NUNCA deberia pertenecer a un catalog express (las sheets cuelgan del maestro).
    // Pero esto es defensa en profundidad por si en el futuro cambia algo.
    res.status(400).json({ success: false, error: 'Esta lamina pertenece a un Express, modifica desde el maestro padre' });
    return false;
  }
  return true;
}

// ============================================================================
// MULTER (subida de archivos)
// ============================================================================
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_').substring(0, 50);
    cb(null, `${Date.now()}_${safe}`);
  }
});
const upload = multerUtf8({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }
});

// ============================================================================
// INICIALIZACION BD
// ============================================================================
// Trocea un SQL en sentencias respetando comentarios --, cadenas '...' y bloques $$...$$
// o con etiqueta ($migrate$...$migrate$).
function trocearSQL(sql: string): string[] {
  const out: string[] = [];
  let cur = '', i = 0;
  let enComilla = false, enComent = false;
  let dolar = '';   // etiqueta del bloque $...$ abierto ('' = ninguno)
  while (i < sql.length) {
    const c = sql[i], d = sql.slice(i, i + 2);
    if (enComent) { cur += c; if (c === '\n') enComent = false; i++; continue; }
    if (dolar) {
      if (sql.startsWith(dolar, i)) { cur += dolar; i += dolar.length; dolar = ''; continue; }
      cur += c; i++; continue;
    }
    if (enComilla) { cur += c; if (c === "'") enComilla = false; i++; continue; }
    if (d === '--') { enComent = true; cur += d; i += 2; continue; }
    const tag = c === '$' ? /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 40)) : null;
    if (tag) { dolar = tag[0]; cur += dolar; i += dolar.length; continue; }
    if (c === "'") { enComilla = true; cur += c; i++; continue; }
    if (c === ';') { if (cur.replace(/--[^\n]*/g, '').trim()) out.push(cur.trim()); cur = ''; i++; continue; }
    cur += c; i++;
  }
  if (cur.replace(/--[^\n]*/g, '').trim()) out.push(cur.trim());
  return out;
}

// El esquema de initDB fue creciendo a trozos y NO está en orden de dependencias (p. ej.
// índices sobre «visits» y agenda_citas → visits antes de crear «visits»). Con una BD que ya
// tiene las tablas (Lomhifar) da igual, pero una BD NUEVA (restaurar copia en otro servidor) no arrancaba
// (7-nov-2026: «relation "visits" does not exist»). Primero se intenta de una vez; si falta
// una tabla o columna, se aplica sentencia a sentencia en pasadas hasta que no quede nada.
async function aplicarEsquema(sql: string): Promise<void> {
  try { await pool.query(sql); return; }
  catch (e: any) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
  let pendientes = trocearSQL(sql);
  for (let pasada = 1; pendientes.length && pasada <= 10; pasada++) {
    const fallan: string[] = [];
    let ultimoError: any = null;
    for (const st of pendientes) {
      try { await pool.query(st); }
      catch (e: any) {
        if (e.code !== '42P01' && e.code !== '42703') throw e;
        fallan.push(st); ultimoError = e;
      }
    }
    console.log(`[esquema] pasada ${pasada}: ${pendientes.length - fallan.length} aplicadas, ${fallan.length} esperan`);
    if (fallan.length === pendientes.length) throw ultimoError;   // no avanza: error de verdad
    pendientes = fallan;
  }
}

async function initDB(): Promise<void> {
  console.log('Inicializando BD...');
  try {
    // Crear todas las tablas (idempotente)
    const schemaSQL = `
      -- Busqueda difusa (trigramas): tolera erratas ("ellorca"->"llorca") y palabras
      -- en cualquier orden. pg_trgm es "trusted" en PG13+, cualquier usuario puede crearlo.
      CREATE EXTENSION IF NOT EXISTS pg_trgm;

      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY, email VARCHAR(150) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL, name VARCHAR(150) NOT NULL,
        role VARCHAR(20) NOT NULL CHECK (role IN ('admin','sales')),
        sage_commercial_code VARCHAR(20), is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

      CREATE TABLE IF NOT EXISTS clients (
        id SERIAL PRIMARY KEY, razon_social VARCHAR(255) NOT NULL,
        cif VARCHAR(20), cp VARCHAR(10), direccion VARCHAR(255),
        municipio VARCHAR(100), provincia VARCHAR(100),
        telefono VARCHAR(50), whatsapp VARCHAR(50),
        email VARCHAR(150), email_alternativo VARCHAR(150),
        numero_cuenta VARCHAR(50), sage_code VARCHAR(20) UNIQUE,
        commercial_code VARCHAR(20), categoria VARCHAR(10),
        ciclo_visita_dias INTEGER DEFAULT 90,
        ciclo_modificado_por_id INTEGER REFERENCES users(id),
        ciclo_modificado_at TIMESTAMP,
        notas_internas TEXT,
        is_new_from_visit BOOLEAN DEFAULT FALSE,
        is_active BOOLEAN DEFAULT TRUE,
        ultima_visita_at TIMESTAMP,
        latitude REAL,
        longitude REAL,
        geo_at TIMESTAMP,
        geo_status VARCHAR(20),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_clients_sage_code ON clients(sage_code);
      CREATE INDEX IF NOT EXISTS idx_clients_commercial ON clients(commercial_code);
      CREATE INDEX IF NOT EXISTS idx_clients_razon ON clients(razon_social);

      CREATE TABLE IF NOT EXISTS catalogs (
        id SERIAL PRIMARY KEY, name VARCHAR(150) NOT NULL,
        description TEXT,
        tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('maestro','clon','express')),
        parent_id INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        version INTEGER DEFAULT 1,
        estado VARCHAR(20) DEFAULT 'borrador' CHECK (estado IN ('borrador','publicado','archivado')),
        fecha_caducidad DATE,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW(),
        published_at TIMESTAMP,
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sheets (
        id SERIAL PRIMARY KEY,
        catalog_id INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        orden INTEGER NOT NULL DEFAULT 0,
        titulo VARCHAR(255), notas TEXT,
        imagen_path VARCHAR(500) NOT NULL,
        miniatura_path VARCHAR(500),
        tags TEXT,
        enlace_externo_url VARCHAR(500),
        enlace_externo_titulo VARCHAR(150),
        oculta BOOLEAN DEFAULT FALSE,
        origen_sheet_id INTEGER REFERENCES sheets(id),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_sheets_catalog ON sheets(catalog_id);
      CREATE INDEX IF NOT EXISTS idx_sheets_orden ON sheets(catalog_id, orden);
      -- Indices clave para visits y annotations (faltaban; queries de
      -- "mis visitas", "historial cliente" y "anotaciones visita" hacian
      -- full table scan).
      CREATE INDEX IF NOT EXISTS idx_visits_client ON visits(client_id);
      CREATE INDEX IF NOT EXISTS idx_visits_user ON visits(user_id);
      CREATE INDEX IF NOT EXISTS idx_visits_status ON visits(status);
      CREATE INDEX IF NOT EXISTS idx_visits_user_created ON visits(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_annotations_visit ON annotations(visit_id);
      CREATE INDEX IF NOT EXISTS idx_annotations_sheet ON annotations(sheet_id);
      -- Assignments: UNIQUE(user_id, catalog_id) ya da indice compuesto;
      -- anadir uno por catalog_id para "que comerciales tiene este catalogo"
      CREATE INDEX IF NOT EXISTS idx_assignments_catalog ON catalog_assignments(catalog_id);

      -- FASE 2.b': ZONAS CLICABLES sobre láminas (admin las dibuja, comercial las pulsa)
      -- Coordenadas en PORCENTAJE (0-100) respecto al ancho/alto de la imagen,
      -- NO en píxeles, para que la zona caiga bien en cualquier tamaño de pantalla
      -- (tablet, PC, móvil). product_id puede ser NULL al crear la zona y asignarse después.
      CREATE TABLE IF NOT EXISTS sheet_zones (
        id SERIAL PRIMARY KEY,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        x REAL NOT NULL,           -- % desde la izquierda (0-100)
        y REAL NOT NULL,           -- % desde arriba (0-100)
        ancho REAL NOT NULL,       -- % de ancho (0-100)
        alto REAL NOT NULL,        -- % de alto (0-100)
        etiqueta VARCHAR(150),     -- texto opcional que el admin puede poner a la zona
        orden INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_zones_sheet ON sheet_zones(sheet_id);
      CREATE INDEX IF NOT EXISTS idx_zones_product ON sheet_zones(product_id);

      -- ===== PAPELERA y FONDO (catalogos especiales) =====
      -- Al quitar una lamina hay dos motivos MUY distintos y se tratan aparte:
      --  * 'fondo'    = se retira del catalogo comercial pero el producto existe y puede
      --                 quedar stock -> catalogo consultable y PEDIBLE con normalidad.
      --  * 'papelera' = fue un error (duplicada, mal escaneada) -> no se ve en ningun
      --                 sitio; se recupera o se elimina definitivamente.
      -- Se implementan como CATALOGOS NORMALES para reutilizar visor/zonas/precios/pedidos
      -- sin inventar nada; 'especial' los marca para excluirlos de los listados normales.
      ALTER TABLE catalogs ADD COLUMN IF NOT EXISTS especial VARCHAR(10);
      -- Orden en que el admin quiere ver los catalogos (de arriba abajo). NULL = sin colocar:
      -- van detras, por el orden de siempre. Lo pidio Fernando el 6-nov-2026.
      ALTER TABLE catalogs ADD COLUMN IF NOT EXISTS posicion INTEGER;
      -- De donde salio la lamina, para poder devolverla a su sitio al restaurar.
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS origen_catalog_id INTEGER;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS retirada_at TIMESTAMP;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS retirada_por INTEGER;
      -- En que Express estaba la lamina al quitarla, para DEVOLVERLA a los mismos al
      -- restaurar. Sin esto, restaurar la devolvia al maestro pero los comerciales se
      -- quedaban sin ella y nadie se enteraba.
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS origen_express_ids JSONB;
      CREATE INDEX IF NOT EXISTS idx_catalogs_especial ON catalogs(especial);

      INSERT INTO catalogs (name, tipo, estado, especial, description)
        SELECT '🗑️ Papelera', 'maestro', 'borrador', 'papelera',
               'Laminas quitadas por error. No se ven en ningun catalogo: se recuperan o se eliminan definitivamente.'
        WHERE NOT EXISTS (SELECT 1 FROM catalogs WHERE especial = 'papelera');
      INSERT INTO catalogs (name, tipo, estado, especial, description)
        SELECT '📦 Fondo (retirados)', 'maestro', 'borrador', 'fondo',
               'Laminas retiradas del catalogo comercial. Se pueden consultar y seguir pidiendo mientras quede stock.'
        WHERE NOT EXISTS (SELECT 1 FROM catalogs WHERE especial = 'fondo');

      -- NUMERO FIJO de lamina: el numero que ve la gente NO puede ser la posicion, porque
      -- al reordenar se renumeraba todo y las listas que manda la socia ("cambia la 6, la
      -- 14 y la 23") dejaban de valer a la segunda modificacion. Ahora el numero es un dato
      -- de la lamina y SOLO cambia cuando el admin pulsa "Renumerar".
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS numero_fijo INTEGER;
      CREATE INDEX IF NOT EXISTS idx_sheets_numero_fijo ON sheets(catalog_id, numero_fijo);

      -- Marca cuando se paso la deteccion de zonas por IA (para no repetir)
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS zones_ia_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS idx_sheets_zones_ia ON sheets(zones_ia_at);

      -- Excluir esta lamina de los PRECIOS DINAMICOS. Para laminas complejas (expositores
      -- con muchas referencias) donde reescribir precio a precio es arriesgado y se prefiere
      -- rehacer la lamina a mano a la manera original. Excluida = se ve y exporta TAL CUAL.
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS precios_excluida BOOLEAN NOT NULL DEFAULT FALSE;

      -- Marca cuando el ADMIN ha REVISADO y APROBADO a mano las zonas de la lamina
      -- (distinto de zones_ia_at, que es solo "la IA paso por aqui"). Para saber en la
      -- rejilla que laminas estan hechas de verdad y no perder tiempo re-abriendolas.
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS zonas_aprobadas_at TIMESTAMP;

      -- Zona-FAMILIA: en vez de apuntar a un unico producto (product_id), una zona
      -- puede apuntar a una familia con variantes (gafas de presbicia: color x graduacion).
      -- familia_ref = palabra/modelo con la que resolvemos las variantes en products (ej. "verona").
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS familia_ref VARCHAR(120);
      -- familia_skus = lista CURADA a mano de product_ids que forman la familia (JSON array).
      -- Si esta presente, manda sobre familia_ref (el admin elige exactamente que codigos van).
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS familia_skus JSONB;

      -- Zona-COMISION: productos de laboratorios que Lomhifar NO factura (ej. Lainco).
      -- No estan en Sage; el pedido se anota con unidades+descuento (por linea) y
      -- almacen+num_socio (por pedido). El nombre del producto va en etiqueta.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS es_comision BOOLEAN DEFAULT FALSE;
      -- Comision con VARIANTES (lista a mano de nombres/referencias que NO estan en Sage):
      -- el comercial elige la variante en un desplegable y anota como comision. JSON array de strings.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS comision_variantes JSONB;

      -- Zona con REFERENCIAS SUELTAS: un expositor (ej. gafas) del que el cliente pide
      -- unidades sueltas que NO estan en Sage. El comercial anota cada referencia +
      -- unidades a mano durante la visita, sin dar de alta cada articulo.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS permite_sueltas BOOLEAN DEFAULT FALSE;

      -- Campos de comision en las lineas de pedido (anotaciones)
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS es_comision BOOLEAN DEFAULT FALSE;
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS descuento REAL;         -- % descuento por linea
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS almacen VARCHAR(150);   -- almacen de envio (por pedido)
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS num_socio VARCHAR(60);  -- numero de socio del cliente
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS referencia VARCHAR(120); -- referencia suelta tecleada a mano (expositor, no esta en Sage)
      -- OFERTA APLICADA A LA LINEA. Sin esto la oficina no puede facturar: veia
      -- "12 uds de X" sin saber si llevaba 3+1 o un 15%. Se congela el texto en el
      -- momento del pedido (la campana caduca, la linea del pedido no cambia).
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS bonificacion VARCHAR(60);   -- "3+1", "12+2"
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS oferta_texto VARCHAR(120);  -- etiqueta de la campana aplicada
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS nota_extra VARCHAR(300);    -- nota libre del comercial en la linea
      -- DEVOLUCIONES (tipo='devolucion'): el cliente devuelve genero durante la visita.
      -- Se guardan como anotaciones aparte para que salgan en su propio bloque del pedido.
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_estado VARCHAR(12);        -- bueno | caducado | roto
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_motivo VARCHAR(300);       -- por que se devuelve
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_resolucion VARCHAR(10);    -- mismo | otro | abono
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_cambio_producto VARCHAR(200); -- si es 'otro', por que producto
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_cambio_motivo VARCHAR(300);   -- si es 'otro', por que el cambio
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS dev_retirada BOOLEAN DEFAULT TRUE; -- mercancia retirada por el comercial
      -- REPOSICION DE EXPOSITOR DE GAFAS. El cliente repone recorriendo su expositor y
      -- canta modelo/color/graduacion en el orden que le da la vista, saltando de uno a
      -- otro. Anotarlo linea a linea obligaba a ir y volver por el catalogo. La rejilla
      -- (modelos en filas, graduaciones en columnas) permite rellenar celdas sin orden.
      -- Cada celda sigue siendo una linea normal de pedido; rep_celda solo guarda de que
      -- casilla salio ("MODELO|COLOR|+1.50") para poder REDIBUJAR la rejilla al volver.
      ALTER TABLE annotations ADD COLUMN IF NOT EXISTS rep_celda VARCHAR(160);

      -- MODO SENCILLO. Dos de los comerciales vienen del visor de fotos y el talonario
      -- de papel. Con el modo puesto, la app se reduce a un solo camino guiado:
      -- EMPEZAR VISITA -> elegir farmacia -> catalogo a pantalla completa -> tocar
      -- producto -> teclado grande de unidades -> ENVIAR PEDIDO. Nada mas.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS modo_simple BOOLEAN NOT NULL DEFAULT FALSE;
      -- SOLO VISOR: el comercial ve la app SOLO como visor de catálogos (mosaico, abrir
      -- lámina, zoom, buscar). Nada de visitas, pedidos, clientes ni administración.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS solo_visor BOOLEAN NOT NULL DEFAULT FALSE;
      -- VISITA SIN PEDIDO (fase intermedia, 4 sep 2026). Escalon entre "solo visor" y el
      -- pedido real: el comercial SI hace la visita y la agenda, y marca las ZONAS que el
      -- cliente se lleva, pero sin cantidad, sin precio y sin generar pedido ni emails.
      -- Existe porque el camino del pedido pasa por la ficha del producto (Sage, familias,
      -- variantes color x graduacion) y ahi es donde saltan los errores; esta fase lo
      -- esquiva entero escribiendo solo una anotacion contra la lamina/zona.
      -- Los tres niveles del comercial se derivan de DOS booleanos, por precedencia:
      --   solo_visor=true                        -> 👁 Solo visor
      --   solo_visor=false, visita_sin_pedido=true -> 📋 Visita sin pedido
      --   ambos false                            -> 🛒 Completo
      ALTER TABLE users ADD COLUMN IF NOT EXISTS visita_sin_pedido BOOLEAN NOT NULL DEFAULT FALSE;
      -- COPIA DE PEDIDOS: emails (separados por coma) que reciben COPIA de los pedidos de
      -- este comercial al cerrar la visita (p.ej. administracion). No es el email de login.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS copia_pedidos_email VARCHAR(300);
      -- WHATSAPP DEL COMERCIAL (28-oct-2026): móvil al que le llega el catálogo en PDF para que él lo reenvíe a
      -- sus clientes (CatalogPro va en la tablet; WhatsApp lo tienen en el móvil).
      ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp VARCHAR(20);
      -- ENVÍOS DEL CATÁLOGO AL WHATSAPP DEL COMERCIAL. CatalogPro genera el PDF (calidad 'whatsapp', < 20 MB) y
      -- deja la fila 'listo'; el Vendedor IA (que tiene el canal oficial de WhatsApp) la recoge, lo manda y la
      -- marca 'enviado'. Así no hacen falta claves nuevas entre los dos servicios: el Vendedor IA entra con su
      -- usuario de solo lectura y solo puede actualizar el ESTADO de esta tabla.
      CREATE TABLE IF NOT EXISTS envios_whatsapp (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        comercial VARCHAR(150),
        movil VARCHAR(20) NOT NULL,
        catalog_id INTEGER,
        catalogo VARCHAR(300),
        ruta VARCHAR(300),
        bytes INTEGER,
        estado VARCHAR(20) NOT NULL DEFAULT 'preparando',
        error TEXT,
        twilio_sid VARCHAR(64),
        created_at TIMESTAMP DEFAULT NOW(),
        listo_at TIMESTAMP,
        enviado_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_envios_wa_estado ON envios_whatsapp(estado);
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vendedor_ia') THEN
          GRANT SELECT, UPDATE (estado, error, twilio_sid, enviado_at) ON envios_whatsapp TO vendedor_ia;
        END IF;
      END $$;
      -- CATÁLOGOS QUE EL VENDEDOR IA PUEDE MANDAR A LOS CLIENTES (19-nov-2026, Fernando: «el de regalos de Navidad es
      -- el que usamos para enseñar los regalos a los clientes»). CatalogPro mantiene un PDF (calidad 'whatsapp') al día
      -- en una ruta pública aleatoria y aquí deja dónde está; el Vendedor IA lo lee (solo lectura) y lo manda cuando una
      -- farmacia lo pide. Se rehace solo al cambiar las láminas (firma).
      CREATE TABLE IF NOT EXISTS catalogos_pdf_publico (
        catalog_id INTEGER PRIMARY KEY,
        nombre VARCHAR(300),
        ruta VARCHAR(300),
        bytes INTEGER,
        laminas INTEGER,
        firma TEXT,
        generado_at TIMESTAMP DEFAULT NOW()
      );
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vendedor_ia') THEN
          GRANT SELECT ON catalogos_pdf_publico TO vendedor_ia;
        END IF;
      END $$;

      -- CLIENTE PENDIENTE DE ALTA. Una apertura nueva o una farmacia que aun no es
      -- cliente: el comercial la da de alta ALLI MISMO con todos los datos que necesita
      -- administracion (para que no tengan que llamar a pedirlos) y puede hacer la
      -- visita y el pedido al momento. Administracion la crea en Sage, escribe el
      -- codigo y se enlaza sola, con su visita y su pedido ya hechos.
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS pendiente_alta BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS pendiente_alta_at TIMESTAMP;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS pendiente_alta_por VARCHAR(150);
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS pendiente_alta_notas TEXT;
      CREATE INDEX IF NOT EXISTS idx_clients_pend_alta ON clients(pendiente_alta) WHERE pendiente_alta = TRUE;
      -- sage_code es UNIQUE y en un provisional aun no existe: se pone uno temporal
      -- (PENDCLI-n) que se sustituye por el real al enlazar.

      -- CLIENTE QUE NO SE VISITA. Sage asigna al comercial clientes que no son de su
      -- ruta (clubs deportivos, tiendas, academias... todos con categoria 'CLI', asi
      -- que no hay forma de distinguirlos por los datos). Se marcan a mano y
      -- desaparecen del mapa y del planning, sin borrar nada.
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS no_visitar BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS no_visitar_motivo VARCHAR(150);
      CREATE INDEX IF NOT EXISTS idx_clients_no_visitar ON clients(no_visitar) WHERE no_visitar = TRUE;

      -- CLIENTE RESERVADO A UN COMERCIAL (28-sep-2026). Solo lo ve ese comercial (y el
      -- admin), aunque el cliente caiga dentro de la zona 'todos' de otro. Caso real:
      -- ALNARPA la lleva Fernando en persona y no debe salirle a Eva pese a estar en su
      -- zona La Rioja. Es la excepcion fina que las zonas (por codigo) no cubren.
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS reservado_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_clients_reservado ON clients(reservado_user_id) WHERE reservado_user_id IS NOT NULL;

      -- CLIENTE COMPARTIDO (30-nov-2026). Lo contrario de reservado: el cliente sigue siendo
      -- de su comercial, pero ADEMÁS lo ven los comerciales de esta lista aunque su zona lo
      -- excluya. Caso real: Eva tiene Navarra «todos menos el código 2» (Fernando) y no le
      -- salían las farmacias de Andosilla y la Ribera, que también visita.
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS compartido_con INTEGER[] NOT NULL DEFAULT '{}';
      CREATE INDEX IF NOT EXISTS idx_clients_compartido ON clients USING GIN (compartido_con);

      -- VARIOS CODIGOS DE SAGE POR COMERCIAL. Un comercial puede llevar mas de una
      -- cartera (Eva lleva la suya y ademas la de otra persona en Navarra), y con un
      -- solo codigo (sage_commercial_code) se le quedaba fuera media zona.
      CREATE TABLE IF NOT EXISTS user_sage_codes (
        id         SERIAL PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        codigo     VARCHAR(20) NOT NULL,
        etiqueta   VARCHAR(80),          -- "cartera de María", para acordarse
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, codigo)
      );
      CREATE INDEX IF NOT EXISTS idx_user_sage_codes ON user_sage_codes(user_id);
      -- El codigo que ya tenia cada usuario pasa a ser el primero de su lista.
      INSERT INTO user_sage_codes (user_id, codigo, etiqueta)
        SELECT id, sage_commercial_code, 'principal' FROM users
         WHERE sage_commercial_code IS NOT NULL AND TRIM(sage_commercial_code) <> ''
        ON CONFLICT (user_id, codigo) DO NOTHING;

      -- ZONAS QUE LLEVA CADA COMERCIAL. Si se define, MANDA sobre lo que se deduzca de
      -- los clientes: cuatro clientes sueltos mal asignados en Sage no deben hacer que
      -- le aparezca una zona en la que no trabaja.
      CREATE TABLE IF NOT EXISTS user_zonas (
        id       SERIAL PRIMARY KEY,
        user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        zona_id  INTEGER NOT NULL REFERENCES zonas_venta(id) ON DELETE CASCADE,
        UNIQUE(user_id, zona_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_zonas ON user_zonas(user_id);

      -- ALCANCE de cada zona asignada. Una zona puede estar COMPARTIDA entre dos
      -- comerciales: Fernando lleva Navarra ENTERA y Eva trabaja tambien en Navarra
      -- pero solo con lo que NO es de Fernando.
      --   propios        -> en esa zona ve solo sus clientes (por sus codigos de Sage)
      --   todos          -> ve TODOS los clientes de la zona, lleven el codigo que lleven
      --   todos_excepto  -> ve todos los de la zona MENOS los codigos que se excluyan
      ALTER TABLE user_zonas ADD COLUMN IF NOT EXISTS alcance VARCHAR(16) NOT NULL DEFAULT 'propios';
      ALTER TABLE user_zonas ADD COLUMN IF NOT EXISTS excluir_codigos TEXT;   -- "2,10"
      ALTER TABLE user_zonas DROP CONSTRAINT IF EXISTS user_zonas_alcance_check;
      ALTER TABLE user_zonas ADD CONSTRAINT user_zonas_alcance_check
        CHECK (alcance IN ('propios','todos','todos_excepto'));

      -- ===== ZONAS DE VENTA =====
      -- La restriccion de "esto aqui no se puede vender" es del TERRITORIO, no del
      -- comercial: Eva lleva Navarra y Rioja, y un laboratorio puede venderse en una
      -- y en la otra no. Atarlo al comercial obligaba a elegir entre quitarselo entero
      -- o arriesgarse a que lo ofrezca donde no debe.
      CREATE TABLE IF NOT EXISTS zonas_venta (
        id           SERIAL PRIMARY KEY,
        nombre       VARCHAR(80) NOT NULL UNIQUE,
        prefijos_cp  VARCHAR(200),          -- "01" o "22,44,50": los 2 primeros digitos del CP
        color        VARCHAR(20) DEFAULT '#0369a1',
        orden        INTEGER DEFAULT 0,
        created_at   TIMESTAMP DEFAULT NOW()
      );
      INSERT INTO zonas_venta (nombre, prefijos_cp, color, orden) VALUES
        ('Álava',    '01',       '#0369a1', 1),
        ('Gipuzkoa', '20',       '#0d9488', 2),
        ('Vizcaya',  '48',       '#7c3aed', 3),
        ('Navarra',  '31',       '#ea580c', 4),
        ('Aragón',   '22,44,50', '#16a34a', 5)
      ON CONFLICT (nombre) DO NOTHING;

      -- Zona del cliente. Se deduce del CP y si no, se pregunta UNA vez al empezar la
      -- visita y queda guardada: asi los datos se completan solos con el uso.
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS zona_id INTEGER REFERENCES zonas_venta(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_clients_zona ON clients(zona_id);

      -- QUE NO SE PUEDE VENDER EN CADA ZONA. Por laboratorio (categoria) o por lamina
      -- suelta. Se declara una vez y vale para todos los comerciales, ahora y despues.
      CREATE TABLE IF NOT EXISTS zona_restricciones (
        id           SERIAL PRIMARY KEY,
        zona_id      INTEGER NOT NULL REFERENCES zonas_venta(id) ON DELETE CASCADE,
        categoria_id INTEGER REFERENCES categorias(id) ON DELETE CASCADE,
        sheet_id     INTEGER REFERENCES sheets(id) ON DELETE CASCADE,
        motivo       VARCHAR(200),
        creado_por   VARCHAR(150),
        created_at   TIMESTAMP DEFAULT NOW(),
        CHECK (categoria_id IS NOT NULL OR sheet_id IS NOT NULL)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_zona_restr_cat ON zona_restricciones(zona_id, categoria_id) WHERE categoria_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_zona_restr_sheet ON zona_restricciones(zona_id, sheet_id) WHERE sheet_id IS NOT NULL;
      -- LABORATORIO: es como se piensa de verdad la restriccion ("Beter no se vende
      -- en Alava"). No hay que etiquetar nada a mano: sale del proveedor que trae Sage
      -- en cada producto, y para los comisionistas (Lainco, Sawes) del nombre que lleva
      -- la zona de comision. La columna guarda el NOMBRE porque los proveedores vienen
      -- como texto de Sage y no tienen tabla propia.
      ALTER TABLE zona_restricciones ADD COLUMN IF NOT EXISTS laboratorio VARCHAR(150);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_zona_restr_lab ON zona_restricciones(zona_id, laboratorio) WHERE laboratorio IS NOT NULL;
      ALTER TABLE zona_restricciones DROP CONSTRAINT IF EXISTS zona_restricciones_check;

      -- ===== REPARTO DE LAMINAS A LOS EXPRESS DE CADA COMERCIAL =====
      -- Fernando sube la lamina al maestro y hasta ahora tenia que anadirla a mano en
      -- el Express de cada comercial. Dos capas:
      --  1) REGLAS por categoria/laboratorio: "todo lo de Lainco va al Express de Eva".
      --     Cubren el trabajo repetido de cada semana.
      --  2) EXCEPCIONES por lamina, que MANDAN sobre las reglas: "esta lamina en
      --     concreto no se puede vender en esa zona" (o al reves: solo en esa).
      CREATE TABLE IF NOT EXISTS reparto_reglas (
        id                 SERIAL PRIMARY KEY,
        categoria_id       INTEGER NOT NULL REFERENCES categorias(id) ON DELETE CASCADE,
        express_catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
        activa             BOOLEAN NOT NULL DEFAULT TRUE,
        created_at         TIMESTAMP DEFAULT NOW(),
        UNIQUE(categoria_id, express_catalog_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reparto_reglas_cat ON reparto_reglas(categoria_id);

      CREATE TABLE IF NOT EXISTS reparto_excepciones (
        id                 SERIAL PRIMARY KEY,
        sheet_id           INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        express_catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
        modo               VARCHAR(10) NOT NULL CHECK (modo IN ('incluir','excluir')),
        motivo             VARCHAR(200),           -- "no se puede vender en su zona"
        creado_por         VARCHAR(150),
        created_at         TIMESTAMP DEFAULT NOW(),
        UNIQUE(sheet_id, express_catalog_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reparto_exc_sheet ON reparto_excepciones(sheet_id);

      -- Marca de "esta lamina llego sola por una regla": sale destacada en el Express
      -- hasta que se valida, para que un reparto automatico nunca pase desapercibido.
      ALTER TABLE express_sheets ADD COLUMN IF NOT EXISTS auto_reparto BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE express_sheets ADD COLUMN IF NOT EXISTS validada_at TIMESTAMP;

      -- ROL 'oficina': administracion. Consulta el catalogo en su tablet/PC (solo ver,
      -- no hace visitas ni pedidos) y gestiona su parte de la coordinacion: dar de alta
      -- los codigos que pide Fernando y actualizar en Sage lo que el ha cambiado.
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','sales','oficina'));

      -- Cada aviso a administracion: "esta version del catalogo trae esto y hay que
      -- hacer esto". Cierra el circuito: ellos responden y queda registrado quien y cuando.
      CREATE TABLE IF NOT EXISTS coordinacion_avisos (
        id            SERIAL PRIMARY KEY,
        catalog_id    INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        catalog_name  VARCHAR(255),
        version_number INTEGER,
        notas         TEXT,                    -- que cambio en esta version (lo que escribe Fernando)
        n_altas       INTEGER NOT NULL DEFAULT 0,
        n_cambios     INTEGER NOT NULL DEFAULT 0,
        creado_por    VARCHAR(150),
        created_at    TIMESTAMP DEFAULT NOW(),
        visto_at      TIMESTAMP,               -- cuando administracion lo abrio
        visto_por     VARCHAR(150),
        cerrado_at    TIMESTAMP                -- cuando dieron todo por hecho
      );
      CREATE INDEX IF NOT EXISTS idx_coord_avisos_fecha ON coordinacion_avisos(created_at DESC);

      -- Codigo que administracion asigna a un producto pendiente. Se guarda aunque el
      -- producto todavia no haya llegado por la sincronizacion de Sage: en cuanto llegue,
      -- se enlaza solo. Asi Fernando no teclea codigos (que es donde entran las erratas).
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_asignado VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_asignado_at TIMESTAMP;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_asignado_por VARCHAR(150);

      -- Lamina cambiada que administracion tiene que reflejar en Sage. Se marca hecha
      -- desde su pantalla y Fernando lo ve al momento.
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS sage_actualizado_at TIMESTAMP;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS sage_actualizado_por VARCHAR(150);

      -- PRODUCTO PENDIENTE DE ALTA: Fernando hace las laminas ANTES de que administracion
      -- de de alta el producto en Sage. Sin esto habia que inventarse un producto
      -- "comercial" (que es para expositores/promos que nunca estaran en Sage) y luego
      -- cambiarlo zona por zona. El provisional guarda ya los datos que administracion
      -- necesita para el alta (PVL, PVP, coste, oferta) y se ENLAZA al real de un clic.
      ALTER TABLE products ADD COLUMN IF NOT EXISTS pendiente_alta BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_coste DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS oferta_texto VARCHAR(200);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS pendiente_desde TIMESTAMP;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS pendiente_solicitante VARCHAR(150);
      CREATE INDEX IF NOT EXISTS idx_products_pendiente ON products(pendiente_alta) WHERE pendiente_alta = TRUE;

      -- Zona con REF. DE MODELO: expositores (bisuteria, pendientes...) donde TODOS los
      -- articulos estan dados de alta en Sage como UN SOLO codigo porque valen lo mismo,
      -- pero cada modelo lleva su numero impreso en la lamina (1094, 1443...). La zona
      -- apunta al CN unico (product_id) y guarda aqui el numero del modelo, que viaja en
      -- la linea del pedido ("3 uds - 1243441 PENDIENTE MIMILO ref. 1094") para que la
      -- oficina sepa QUE servir. Campo propio y no la columna etiqueta porque esa ya esta ocupada
      -- (nombre en zonas de comision, modelo en familias, descripcion de la IA).
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS ref_modelo VARCHAR(60);

      -- LABORATORIO de una zona de comision. En comision, la columna etiqueta lleva el NOMBRE
      -- DEL PRODUCTO ("Dermovagisil 20 mg/g crema..."), no el laboratorio: por eso no
      -- se podia saber que Lainco o Sawes eran los duenos. Campo propio y explicito.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS comision_laboratorio VARCHAR(150);
      CREATE INDEX IF NOT EXISTS idx_zonas_comision_lab ON sheet_zones(comision_laboratorio) WHERE comision_laboratorio IS NOT NULL;

      -- Zona-ENLACE: en vez de un producto, una zona puede ser un enlace a OTRO catalogo
      -- (ej. desde el catalogo general saltar al especifico de BSN y volver).
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS link_catalog_id INTEGER REFERENCES catalogs(id) ON DELETE SET NULL;
      -- Pagina destino opcional (si null, abre el catalogo por la primera pagina) + texto del boton.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS link_sheet_id INTEGER REFERENCES sheets(id) ON DELETE SET NULL;
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS link_label VARCHAR(80);
      -- Pagina de REGRESO opcional (lamina del catalogo de ORIGEN): al pulsar "Volver"
      -- aterriza aqui en vez de en la pagina desde donde se salto (para saltarse las
      -- hojas restantes de ese laboratorio). Si null, vuelve a donde estaba.
      ALTER TABLE sheet_zones ADD COLUMN IF NOT EXISTS link_back_sheet_id INTEGER REFERENCES sheets(id) ON DELETE SET NULL;

      CREATE TABLE IF NOT EXISTS catalog_versions (
        id SERIAL PRIMARY KEY,
        catalog_id INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        snapshot_json JSONB NOT NULL, notas_version TEXT,
        published_by INTEGER REFERENCES users(id),
        published_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS catalog_changes (
        id SERIAL PRIMARY KEY,
        catalog_id INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        version_anterior INTEGER, version_nueva INTEGER,
        tipo_cambio VARCHAR(30) NOT NULL,
        sheet_id INTEGER, detalles_json JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS catalog_assignments (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        catalog_id INTEGER REFERENCES catalogs(id) ON DELETE CASCADE,
        assigned_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, catalog_id)
      );

      -- AGENDA DE VISITAS. Cada fila = una visita PLANIFICADA (un cliente, un dia y una
      -- hora). Es la agenda del comercial; distinta de 'visits', que es la visita YA
      -- hecha con su pedido. Cuando el comercial cierra la visita real de ese cliente,
      -- la cita del dia se marca 'realizada' y se enlaza con visit_id.
      CREATE TABLE IF NOT EXISTS agenda_citas (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        fecha DATE NOT NULL,
        hora TIME,                                   -- hora exacta (puede ser NULL = sin hora)
        duracion_min INTEGER NOT NULL DEFAULT 30,
        estado VARCHAR(12) NOT NULL DEFAULT 'pendiente',  -- pendiente | realizada | cancelada
        visit_id INTEGER REFERENCES visits(id) ON DELETE SET NULL,  -- la visita real que la cumplio
        nota TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_agenda_user_fecha ON agenda_citas(user_id, fecha);
      CREATE INDEX IF NOT EXISTS idx_agenda_cliente ON agenda_citas(client_id);

      CREATE TABLE IF NOT EXISTS visits (
        id SERIAL PRIMARY KEY,
        client_id INTEGER REFERENCES clients(id),
        user_id INTEGER REFERENCES users(id),
        catalog_id INTEGER REFERENCES catalogs(id),
        version_catalog INTEGER,
        status VARCHAR(20) DEFAULT 'draft',
        notas_generales TEXT, duracion_minutos INTEGER,
        lat NUMERIC(10,7), lng NUMERIC(10,7),
        hubo_pedido BOOLEAN DEFAULT FALSE,
        email_enviado_oficina BOOLEAN DEFAULT FALSE,
        email_enviado_cliente VARCHAR(150),
        email_enviado_comercial BOOLEAN DEFAULT FALSE,
        pdf_path VARCHAR(500),
        created_at TIMESTAMP DEFAULT NOW(),
        confirmed_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS annotations (
        id SERIAL PRIMARY KEY,
        visit_id INTEGER REFERENCES visits(id) ON DELETE CASCADE,
        sheet_id INTEGER REFERENCES sheets(id),
        orden_en_visita INTEGER NOT NULL DEFAULT 0,
        texto_libre TEXT NOT NULL,
        tipo VARCHAR(20) DEFAULT 'pedido',
        pos_x REAL,
        pos_y REAL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- B7: añadir pos_x/pos_y si la tabla ya existia sin ellas (migracion idempotente)
      -- pos_x y pos_y son porcentajes 0-1 sobre el ancho/alto de la lamina.
      -- NULL = anotacion sin posicion (asociada a la lamina entera, comportamiento anterior).
      DO $migrate$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='annotations' AND column_name='pos_x') THEN
          ALTER TABLE annotations ADD COLUMN pos_x REAL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='annotations' AND column_name='pos_y') THEN
          ALTER TABLE annotations ADD COLUMN pos_y REAL;
        END IF;
        -- Fase 2.c': anotaciones vinculadas a producto/zona
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='annotations' AND column_name='product_id') THEN
          ALTER TABLE annotations ADD COLUMN product_id INTEGER REFERENCES products(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='annotations' AND column_name='cantidad') THEN
          ALTER TABLE annotations ADD COLUMN cantidad INTEGER;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='annotations' AND column_name='zone_id') THEN
          ALTER TABLE annotations ADD COLUMN zone_id INTEGER REFERENCES sheet_zones(id) ON DELETE SET NULL;
        END IF;
        -- Notificaciones por email: comerciales reciben aviso al cerrar versión nueva
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name='users' AND column_name='recibir_notificaciones') THEN
          ALTER TABLE users ADD COLUMN recibir_notificaciones BOOLEAN DEFAULT TRUE;
        END IF;
      END$migrate$;

      -- B5: tabla de union para catalogos Express
      -- Un Express NO duplica laminas: solo guarda referencias al maestro padre.
      -- Si el maestro cambia una imagen/tag, el Express lo refleja automaticamente (espejo en vivo).
      CREATE TABLE IF NOT EXISTS express_sheets (
        id SERIAL PRIMARY KEY,
        express_catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        orden INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(express_catalog_id, sheet_id)
      );
      -- EXCLUSIONES por comercial: "esta lamina NO la quiero en mi catalogo". Se guarda
      -- como DECISION, no como simple ausencia: si solo se quitara de express_sheets, el
      -- reparto automatico o "copiar del maestro" se la devolverian sin que nadie se entere.
      CREATE TABLE IF NOT EXISTS express_excluidas (
        express_catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        motivo VARCHAR(200),
        creado_por INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (express_catalog_id, sheet_id)
      );
      CREATE INDEX IF NOT EXISTS idx_excluidas_cat ON express_excluidas(express_catalog_id);

      CREATE INDEX IF NOT EXISTS idx_express_catalog ON express_sheets(express_catalog_id);
      CREATE INDEX IF NOT EXISTS idx_express_orden ON express_sheets(express_catalog_id, orden);

      -- D: plantillas globales de anotacion (gestionadas por admin)
      CREATE TABLE IF NOT EXISTS annotation_templates (
        id SERIAL PRIMARY KEY,
        texto VARCHAR(150) NOT NULL,
        tipo VARCHAR(20) NOT NULL DEFAULT 'pedido' CHECK (tipo IN ('pedido','devolucion','nota')),
        orden INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_templates_orden ON annotation_templates(orden, id);
      -- Clase (SOLO informativa/visual) de una plantilla de PEDIDO, para distinguir de un
      -- vistazo un descuento en % de una bonificacion en genero (12+1). 'normal' = pedido
      -- corriente. No cambia el pedido en si (es texto libre); solo pinta el badge.
      ALTER TABLE annotation_templates ADD COLUMN IF NOT EXISTS clase VARCHAR(20);

      -- C: configuracion global de emails (clave-valor, gestion admin real)
      -- Permite cambiar entre modo "pruebas" (redirige a emails de test) y "produccion"
      -- (envio real a oficina + cliente + comercial)
      CREATE TABLE IF NOT EXISTS email_config (
        clave           VARCHAR(80) PRIMARY KEY,
        valor           TEXT NOT NULL DEFAULT '',
        descripcion     VARCHAR(255),
        updated_at      TIMESTAMP DEFAULT NOW()
      );

      -- C: log de emails enviados por cada visita (para auditoria/reenvio)
      CREATE TABLE IF NOT EXISTS visit_emails (
        id              SERIAL PRIMARY KEY,
        visit_id        INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
        destinatario    VARCHAR(255) NOT NULL,
        destinatario_real VARCHAR(255),
        rol             VARCHAR(20) NOT NULL CHECK (rol IN ('oficina','cliente','comercial')),
        modo            VARCHAR(20) NOT NULL CHECK (modo IN ('pruebas','produccion')),
        asunto          VARCHAR(255),
        ok              BOOLEAN NOT NULL DEFAULT FALSE,
        error           TEXT,
        message_id      VARCHAR(255),
        sent_at         TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_visit_emails_visit ON visit_emails(visit_id);

      -- Fase 1 (Productos): tabla maestra de productos
      -- tipo='sage': producto sincronizado con Sage (codigo Sage como id externo)
      -- tipo='comercial': expositores/promos creados a mano (no estan en Sage)
      CREATE TABLE IF NOT EXISTS products (
        id              SERIAL PRIMARY KEY,
        codigo          VARCHAR(50) NOT NULL UNIQUE,  -- codigo Sage o codigo interno (EXPO-XXX)
        nombre          VARCHAR(255) NOT NULL,
        descripcion     TEXT,
        ean             VARCHAR(20),                  -- codigo nacional / EAN13 (solo sage)
        precio_pvp      DECIMAL(10,2),                -- precio venta publico
        precio_pvf      DECIMAL(10,2),                -- precio venta farmacia (PVL)
        categoria       VARCHAR(100),
        familia         VARCHAR(100),
        marca           VARCHAR(100),
        tipo            VARCHAR(20) NOT NULL DEFAULT 'sage' CHECK (tipo IN ('sage','comercial')),
        notas_admin     TEXT,                         -- notas para administracion (ej: "equivale a 24 x cod 12345")
        activo          BOOLEAN NOT NULL DEFAULT TRUE,
        descatalogado_at TIMESTAMP,                   -- fecha en que se marca como descatalogado
        created_at      TIMESTAMP DEFAULT NOW(),
        updated_at      TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_products_codigo ON products(codigo);
      CREATE INDEX IF NOT EXISTS idx_products_tipo ON products(tipo);
      CREATE INDEX IF NOT EXISTS idx_products_activo ON products(activo);
      CREATE INDEX IF NOT EXISTS idx_products_nombre ON products(nombre);
      -- Indice trigram para busqueda difusa por nombre (word_similarity / % ). Acelera
      -- las erratas y el "contiene" sin ancla. Ver /api/products/search.
      CREATE INDEX IF NOT EXISTS idx_products_nombre_trgm ON products USING gin (LOWER(nombre) gin_trgm_ops);
      -- ===== Sync Sage - campos extra en products (idempotente) =====
      -- 3 tarifas PVF (sin IVA - lo que paga la farmacia)
      -- 3 tarifas PVPR (con IVA - lo que la farmacia cobra al publico)
      -- flags: obsoleto_lc (flag Sage), es_baja (prefijo "BAJA-" en descripcion)
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvf_1 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvf_2 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvf_3 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvpr_1 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvpr_2 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_pvpr_3 DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS precio_compra DECIMAL(10,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS obsoleto_lc BOOLEAN DEFAULT FALSE;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS es_baja BOOLEAN DEFAULT FALSE;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_alt_1 VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_alt_2 VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_familia VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS codigo_proveedor VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS fecha_alta_sage DATE;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_minimo INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_maximo INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS synced_from_sage_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS idx_products_alt1 ON products(codigo_alt_1);
      CREATE INDEX IF NOT EXISTS idx_products_es_baja ON products(es_baja);

      -- ============================================================================
      -- PRECIOS DINÁMICOS — FASE 0 (base de datos + config). Ver documento de diseño.
      -- ============================================================================
      -- Config global clave-valor (nº de tarifas, etc.). Multi-tarifa configurable.
      CREATE TABLE IF NOT EXISTS app_config (
        clave   VARCHAR(60) PRIMARY KEY,
        valor   TEXT,
        updated_at TIMESTAMP DEFAULT NOW()
      );
      INSERT INTO app_config (clave, valor) VALUES ('num_tarifas', '1') ON CONFLICT (clave) DO NOTHING;
      -- Horas que dura la sesion antes de pedir la contrasena otra vez. Configurable
      -- desde el panel: 8h obligaba a los comerciales a re-entrar a media jornada.
      INSERT INTO app_config (clave, valor) VALUES ('sesion_horas', '168') ON CONFLICT (clave) DO NOTHING;

      -- Relleno inicial del numero fijo: UNA SOLA VEZ (marca en app_config). A partir de
      -- ahi las laminas nuevas se quedan SIN numero hasta que el admin pulse "Renumerar"
      -- — es lo acordado: el numero no debe moverse solo nunca.
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM app_config WHERE clave = 'numero_fijo_inicializado') THEN
          UPDATE sheets s SET numero_fijo = t.pos
            FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY catalog_id ORDER BY orden, id) AS pos
                    FROM sheets) t
           WHERE s.id = t.id AND s.numero_fijo IS NULL;
          INSERT INTO app_config (clave, valor) VALUES ('numero_fijo_inicializado', '1')
            ON CONFLICT (clave) DO NOTHING;
        END IF;
      END $$;

      -- Cambios de precio PROGRAMADOS con fecha de entrada en vigor. El "precio de hoy"
      -- de un producto+tarifa = la fila con fecha_vigencia <= hoy más reciente; si no hay,
      -- se usa el precio base de products (precio_pvf_N / precio_pvpr_N). Los PVF y PVPR van
      -- juntos (cambian a la vez). 'grupo'/'lote' permiten agrupar una subida (por laboratorio/
      -- familia) para gestionarla y ponerle la misma fecha. NO se muestra hasta su día.
      CREATE TABLE IF NOT EXISTS precio_programado (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        tarifa SMALLINT NOT NULL DEFAULT 1,
        pvf DECIMAL(10,2),
        pvpr DECIMAL(10,2),
        fecha_vigencia DATE NOT NULL,
        grupo VARCHAR(80),                 -- etiqueta del grupo (ej. laboratorio/familia)
        lote VARCHAR(80),                  -- referencia de la subida/lote (para gestionarla junta)
        creado_por INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_precprog_lookup ON precio_programado(product_id, tarifa, fecha_vigencia DESC);
      CREATE INDEX IF NOT EXISTS idx_precprog_lote ON precio_programado(lote);
      CREATE INDEX IF NOT EXISTS idx_precprog_fecha ON precio_programado(fecha_vigencia);

      -- ===== F3 precios dinamicos: RECUADROS sobre la lamina (tapar y reescribir) =====
      -- Cada fila = un recuadro que TAPA un precio impreso en la imagen y lo REESCRIBE
      -- con el precio de HOY (de la BD). x/y/ancho/alto en % del ancho/alto de la imagen
      -- (igual que sheet_zones). color_fondo se muestrea del propio PNG (el rectangulo
      -- tapa queda invisible); tam_rel = tamano de fuente como % del ANCHO de la imagen
      -- (asi escala con el visor responsive/zoom). campo = que precio pinta.
      CREATE TABLE IF NOT EXISTS lamina_recuadro (
        id SERIAL PRIMARY KEY,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        zone_id INTEGER REFERENCES sheet_zones(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        campo VARCHAR(12) NOT NULL DEFAULT 'pvf',      -- pvf | pvpr | oferta
        x REAL NOT NULL, y REAL NOT NULL, ancho REAL NOT NULL, alto REAL NOT NULL,
        color_fondo VARCHAR(24) NOT NULL DEFAULT '#ffffff',
        color_texto VARCHAR(24) NOT NULL DEFAULT '#2b2a29',
        tam_rel REAL NOT NULL DEFAULT 1.8,             -- font-size como % del ancho de imagen
        alinear VARCHAR(8) NOT NULL DEFAULT 'left',    -- left | center | right
        fuente VARCHAR(80),                             -- font-family; null = default de la app
        negrita BOOLEAN NOT NULL DEFAULT TRUE,
        prefijo VARCHAR(24) DEFAULT '',
        sufijo VARCHAR(8) DEFAULT '€',
        decimales SMALLINT NOT NULL DEFAULT 2,
        sep_decimal CHAR(1) NOT NULL DEFAULT ',',      -- ',' estandar ES; '.' si la lamina lo usa
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        origen VARCHAR(12) NOT NULL DEFAULT 'manual',  -- manual | ia
        confianza SMALLINT NOT NULL DEFAULT 100,        -- 0..100 cruce de señales reales
        revisar BOOLEAN NOT NULL DEFAULT FALSE,         -- alguna señal no cuadra: revisar a mano
        nota VARCHAR(200),                              -- motivo de la revision (para el admin)
        valor_impreso DECIMAL(10,2),                    -- numero que leyo la IA en la imagen (comparar con BD)
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_recuadro_sheet ON lamina_recuadro(sheet_id);
      CREATE INDEX IF NOT EXISTS idx_recuadro_zone ON lamina_recuadro(zone_id);
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS confianza SMALLINT NOT NULL DEFAULT 100;
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS revisar BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS nota VARCHAR(200);
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS valor_impreso DECIMAL(10,2);
      -- v354 precio «de diseño» dentro de una forma (círculo rojo de la lámina 3 de Lomhifar): la
      -- tapa es la caja EXACTA con esquinas redondeadas (no se sale de la forma) y la píldora va centrada.
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS en_forma BOOLEAN NOT NULL DEFAULT FALSE;
      -- v355 precio de la UNIDAD de un expositor que no existe suelto en Sage: precio del expositor / divisor.
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS divisor INTEGER;
      -- v357 marcas que venden a PVP con bonificación n+n (SCR): Sage guarda el PVPR en el campo
      --   del PVL. La píldora toma ese número y lo rotula «PVPR».
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS rotulo_pvpr BOOLEAN NOT NULL DEFAULT FALSE;
      -- v377 precio dentro de una TABLA con la cabecera «P.V.L.» impresa: la píldora lleva solo la
      --   cifra (sin «PVL »), para que quepa en la columna con letra legible (Essity 10/12/14, 9-dic).
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS sin_rotulo BOOLEAN NOT NULL DEFAULT FALSE;
      -- v379 color propio de la píldora (VCS: PVPR en azul bajo el PVL, 9-dic). color_fondo = 'none':
      --   píldora sin tapa (va en un hueco vacío, no encima de un precio impreso).
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS color_pildora VARCHAR(20);
      -- v387 Hasta dónde puede crecer la pastilla a la derecha (en % de ancho desde x): lo mide
      -- la etiqueta automática (empieza la oferta impresa). NULL = sin límite propio.
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS ancho_max NUMERIC(7,3);
      -- v371 la píldora PVPR pinta SIEMPRE su valor_impreso, aunque Sage tenga uno mayor (precio de
      --   campaña de la lámina: Exdol Cold 8,50 €, lámina 165, decisión de Fernando 9-dic).
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS manda_impreso BOOLEAN NOT NULL DEFAULT FALSE;
      -- v389 pastilla puesta sola porque su artículo acaba de entrar en Sage: el comercial no la
      --   ve hasta que el admin la aprueba (la lámina se sigue viendo como antes).
      ALTER TABLE lamina_recuadro ADD COLUMN IF NOT EXISTS pendiente_nuevo BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS rotulo_vivo JSONB;
      -- v389 INVENTARIO de lo impreso: cada artículo que la IA lee en una lámina (C.N., ref, nombre,
      --   sitio). Los que aún no están en Sage esperan aquí: cuando entran, se les pone la pastilla.
      CREATE TABLE IF NOT EXISTS lamina_impreso (
        id SERIAL PRIMARY KEY,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        zone_id INTEGER REFERENCES sheet_zones(id) ON DELETE SET NULL,
        cn VARCHAR(20), cn6 VARCHAR(6), ref VARCHAR(40), nombre VARCHAR(200),
        x REAL, y REAL, ancho REAL, alto REAL,
        pvl_impreso DECIMAL(10,2), pvpr_impreso DECIMAL(10,2),
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        estado VARCHAR(16) NOT NULL DEFAULT 'falta',   -- falta | enlazado | nuevo
        nota VARCHAR(300),
        leido_at TIMESTAMP DEFAULT NOW(),
        enlazado_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_impreso_sheet ON lamina_impreso(sheet_id);
      CREATE INDEX IF NOT EXISTS idx_impreso_cn6 ON lamina_impreso(cn6);

      -- ===== F4 precios dinamicos: OFERTAS / CAMPANAS (ventana inicio-fin) =====
      -- La empresa define ofertas EN LA APP (no vienen de Sage). A diferencia del precio
      -- (escalon con fecha de entrada), la oferta tiene inicio+fin y CADUCA sola. Ambito:
      -- un producto, o un GRUPO (todos los de una marca/laboratorio o de una familia), o todos.
      -- tipo: descuento (% ), bonificacion (genero, texto "3+1"...), o texto libre (promo).
      CREATE TABLE IF NOT EXISTS oferta (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(120),                            -- nombre interno de la campana
        ambito VARCHAR(12) NOT NULL DEFAULT 'producto', -- producto | familia | marca | todos
        product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
        familia VARCHAR(120),
        marca VARCHAR(120),
        tipo VARCHAR(14) NOT NULL DEFAULT 'descuento',  -- descuento | bonificacion | texto
        valor DECIMAL(10,2),                            -- % si tipo=descuento
        texto VARCHAR(120),                             -- etiqueta a mostrar (bonificacion/texto)
        fecha_inicio DATE NOT NULL,
        fecha_fin DATE NOT NULL,
        prioridad SMALLINT NOT NULL DEFAULT 0,          -- desempate: mayor gana
        color VARCHAR(24) NOT NULL DEFAULT '#dc2626',   -- color de la etiqueta
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        creado_por INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_oferta_vig ON oferta(activo, fecha_inicio, fecha_fin);
      CREATE INDEX IF NOT EXISTS idx_oferta_prod ON oferta(product_id);
      CREATE INDEX IF NOT EXISTS idx_oferta_marca ON oferta(marca);
      CREATE INDEX IF NOT EXISTS idx_oferta_familia ON oferta(familia);

      -- ===== TABLAS DE EXPOSITOR (biblioteca) =====
      -- Laminas de expositor con TABLA densa de precios (Leukoplast/Essity...). El admin
      -- sube su Excel (con la estructura secciones/filas), la app calcula importes y totales
      -- y la dibuja bonita, y se asocia a la(s) lamina(s) para sustituir el bloque de precios.
      CREATE TABLE IF NOT EXISTS expositor_tabla (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(160) NOT NULL,
        datos JSONB NOT NULL,            -- { titulo, secciones:[{titulo, filas:[{producto,medidas,cn,uds,pvl,dto}]}] }
        origen VARCHAR(12) NOT NULL DEFAULT 'excel',  -- excel | manual
        archivo VARCHAR(200),            -- nombre del xlsx original (informativo)
        creado_por INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      -- Asociacion tabla -> lamina + hueco (bbox %) donde se pega la tabla dibujada.
      CREATE TABLE IF NOT EXISTS lamina_tabla (
        id SERIAL PRIMARY KEY,
        sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        tabla_id INTEGER NOT NULL REFERENCES expositor_tabla(id) ON DELETE CASCADE,
        x REAL NOT NULL DEFAULT 2, y REAL NOT NULL DEFAULT 20,
        ancho REAL NOT NULL DEFAULT 60, alto REAL NOT NULL DEFAULT 65,
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_lamina_tabla_sheet ON lamina_tabla(sheet_id);

      -- ===== CANAL DE INCIDENCIAS (comercial -> admin) =====
      -- El comercial reporta desde la propia app, con captura opcional. Se guarda
      -- la VERSION y la pantalla donde estaba: sin eso, media incidencia es
      -- adivinar. Mismo planteamiento que en las otras apps.
      CREATE TABLE IF NOT EXISTS incidencias (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        autor VARCHAR(150),                    -- nombre/email al reportar (queda aunque se borre el usuario)
        rol VARCHAR(20),
        tipo VARCHAR(20) NOT NULL DEFAULT 'incidencia',  -- incidencia | sugerencia | duda
        texto TEXT NOT NULL,
        captura_path VARCHAR(300),
        version_app VARCHAR(40),
        pantalla VARCHAR(200),                 -- dónde estaba (hash/vista)
        dispositivo VARCHAR(300),              -- user agent recortado
        estado VARCHAR(20) NOT NULL DEFAULT 'nueva',     -- nueva | vista | resuelta
        respuesta TEXT,
        respondida_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_incidencias_estado ON incidencias(estado, created_at DESC);
      -- VARIAS capturas por aviso: un fallo suele necesitar dos fotos (la pantalla y
      -- el mensaje de error) y antes solo cabia una. La columna captura_path se queda con la
      -- primera para no romper lo ya guardado ni las vistas viejas.
      ALTER TABLE incidencias ADD COLUMN IF NOT EXISTS capturas_paths JSONB;

      -- PAPELERA: borrar una tabla (o quitarla de una lamina) ya no destruye nada,
      -- solo marca la fecha. Asi se puede DESHACER, sobre todo un borrado en bloque.
      ALTER TABLE expositor_tabla ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP NULL;
      ALTER TABLE lamina_tabla   ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP NULL;

      -- ===== Sync Sage - campos extra en clients (idempotente) =====
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS tarifa_precio INTEGER;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS nombre_comercial VARCHAR(255);
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS codigo_provincia VARCHAR(10);
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS lsys_fecha_grabacion TIMESTAMP;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS fecha_alta_sage DATE;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS synced_from_sage_at TIMESTAMP;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS es_baja BOOLEAN DEFAULT FALSE;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS baja_empresa_lc BOOLEAN DEFAULT FALSE;
      CREATE INDEX IF NOT EXISTS idx_clients_lsys ON clients(lsys_fecha_grabacion);
      CREATE INDEX IF NOT EXISTS idx_clients_es_baja ON clients(es_baja);

      -- ===== Stock actual por articulo (viene del sync frecuente) =====
      CREATE TABLE IF NOT EXISTS product_stock (
        codigo_sage    VARCHAR(50) PRIMARY KEY,
        unidades       DECIMAL(12,2) DEFAULT 0,
        valor_almacen  DECIMAL(12,2) DEFAULT 0,
        updated_at     TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_stock_updated ON product_stock(updated_at DESC);

      -- ===== Historial de batches de sincronizacion Sage =====
      CREATE TABLE IF NOT EXISTS sync_batches (
        id                      SERIAL PRIMARY KEY,
        tipo                    VARCHAR(20) NOT NULL CHECK (tipo IN ('products','clients','stock')),
        batch_id                VARCHAR(100),
        generated_at            TIMESTAMP,
        received_at             TIMESTAMP DEFAULT NOW(),
        num_recibidos           INTEGER DEFAULT 0,
        num_actualizados        INTEGER DEFAULT 0,
        num_nuevos              INTEGER DEFAULT 0,
        num_sin_cambios         INTEGER DEFAULT 0,
        num_marcados_inactivos  INTEGER DEFAULT 0,
        duracion_ms             INTEGER,
        error                   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_batches_recv ON sync_batches(received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sync_batches_tipo ON sync_batches(tipo, received_at DESC);

      -- Fase 1: histórico de cambios de precio (auditoría)
      CREATE TABLE IF NOT EXISTS product_price_history (
        id              SERIAL PRIMARY KEY,
        product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        precio_pvp_old  DECIMAL(10,2),
        precio_pvp_new  DECIMAL(10,2),
        precio_pvf_old  DECIMAL(10,2),
        precio_pvf_new  DECIMAL(10,2),
        origen          VARCHAR(20),                  -- 'import_sage' | 'manual'
        changed_by_id   INTEGER REFERENCES users(id),
        changed_at      TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_pph_product ON product_price_history(product_id);
      CREATE INDEX IF NOT EXISTS idx_pph_date ON product_price_history(changed_at DESC);
      -- v341 (3-dic-2026): REGISTRO DE CAMBIOS DE PRECIO DE SAGE. La sincronizacion pisaba
      -- los precios sin guardar que cambio: la oficina mete la tarifa nueva y nadie se entera.
      -- Ahora cada sync compara precio a precio y deja aqui los cambios (origen 'sage').
      ALTER TABLE product_price_history ADD COLUMN IF NOT EXISTS batch_id VARCHAR(100);
      CREATE INDEX IF NOT EXISTS idx_pph_origen ON product_price_history(origen, changed_at DESC);
      -- Nombre legible de cada proveedor de Sage (en products solo llega el numero).
      CREATE TABLE IF NOT EXISTS proveedor_alias (
        codigo_proveedor VARCHAR(50) PRIMARY KEY,
        nombre           VARCHAR(120) NOT NULL,
        updated_at       TIMESTAMP DEFAULT NOW()
      );
      -- v343 (3-dic-2026): TARIFAS DE LABORATORIO. El Excel de tarifa que manda cada
      -- laboratorio (p. ej. VCS 2027). Sirve para (1) poner precio a los articulos que NO
      -- estan en Sage (bajo encargo) y (2) controlar que la oficina mete la tarifa en Sage.
      -- Regla de Fernando: si el articulo esta en Sage, MANDA SAGE. De la tarifa solo se usan
      -- PVF (=PVL) y PVP (=PVPR); el «PVF con bonificacion» se ignora.
      CREATE TABLE IF NOT EXISTS tarifa_lab (
        id               SERIAL PRIMARY KEY,
        codigo_proveedor VARCHAR(50),
        nombre           VARCHAR(160) NOT NULL,
        vigencia         VARCHAR(20),
        fichero          VARCHAR(255),
        activa           BOOLEAN DEFAULT TRUE,
        cargada_at       TIMESTAMP DEFAULT NOW(),
        cargada_por      VARCHAR(100)
      );
      CREATE TABLE IF NOT EXISTS tarifa_lab_linea (
        id           SERIAL PRIMARY KEY,
        tarifa_id    INTEGER NOT NULL REFERENCES tarifa_lab(id) ON DELETE CASCADE,
        orden        INTEGER,
        seccion      VARCHAR(120),
        ref_lab      VARCHAR(40),
        cn           VARCHAR(20),
        ean          VARCHAR(20),
        nombre       VARCHAR(255),
        pvl          NUMERIC(10,2),
        pvpr         NUMERIC(10,2),
        iva          NUMERIC(5,2),
        bonificacion VARCHAR(120),
        n_mas_n      BOOLEAN DEFAULT FALSE,
        product_id   INTEGER REFERENCES products(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tll_tarifa ON tarifa_lab_linea(tarifa_id);
      CREATE INDEX IF NOT EXISTS idx_tll_product ON tarifa_lab_linea(product_id);
      CREATE INDEX IF NOT EXISTS idx_products_alt1 ON products(codigo_alt_1);
      CREATE INDEX IF NOT EXISTS idx_products_alt2 ON products(codigo_alt_2);
      CREATE INDEX IF NOT EXISTS idx_products_ean ON products(ean);
      -- v345: como se empareja cada linea con Sage ('cn7' | 'cn' | 'ean'). Ver _tarifaCruzar.
      ALTER TABLE tarifa_lab_linea ADD COLUMN IF NOT EXISTS cruce VARCHAR(10);
      -- v344 (3-dic-2026): FICHA DE BONIFICACIONES. Los escalados por cantidad NO estan en
      -- Sage: hasta ahora solo vivian dibujados en la lamina. Aqui se registran por grupo.
      -- Reglas de Fernando: por defecto el escalado cuenta las unidades de CADA referencia;
      -- solo se suman entre referencias si el grupo es 'combinable' (familia de tiritas).
      -- Un CN puede estar en el grupo «sin bonificacion» (excepciones de la casa). Pedido
      -- minimo = caja de origen, por CN. Contexto 'suelto' (lamina normal) o 'lote' (expositor).
      -- escalones JSONB: [{"uds":6,"dto":10}] (descuento %) o [{"uds":1,"regalo":1}] (1+1).
      CREATE TABLE IF NOT EXISTS bonif_grupo (
        id               SERIAL PRIMARY KEY,
        codigo_proveedor VARCHAR(50),
        nombre           VARCHAR(160) NOT NULL,
        ambito           VARCHAR(20) DEFAULT 'referencia',
        contexto         VARCHAR(20) DEFAULT 'suelto',
        escalones        JSONB DEFAULT '[]'::jsonb,
        notas            TEXT,
        lamina_ref       VARCHAR(60),
        orden            INTEGER DEFAULT 0,
        activo           BOOLEAN DEFAULT TRUE,
        revisado_at      TIMESTAMP,
        revisado_por     VARCHAR(100),
        updated_at       TIMESTAMP DEFAULT NOW(),
        updated_por      VARCHAR(100)
      );
      CREATE TABLE IF NOT EXISTS bonif_cn (
        grupo_id         INTEGER NOT NULL REFERENCES bonif_grupo(id) ON DELETE CASCADE,
        cn               VARCHAR(20) NOT NULL,
        sin_bonificacion BOOLEAN DEFAULT FALSE,
        pedido_minimo    INTEGER,
        PRIMARY KEY (grupo_id, cn)
      );
      CREATE INDEX IF NOT EXISTS idx_bonif_cn_cn ON bonif_cn(cn);
      -- v352 (4-dic-2026): oferta en TEXTO LIBRE para lo que no cabe en escalones
      -- («10+2+EXPO», «EXPOSITOR COMBINADO 20+4 + 2 TESTERS» de VCS). Si esta, manda sobre
      -- los escalones en la etiqueta.
      ALTER TABLE bonif_grupo ADD COLUMN IF NOT EXISTS texto_oferta VARCHAR(200);
      -- v346 (4-dic-2026): ETIQUETA NUEVA en CATALOGOS PARALELOS. La lamina de siempre no
      -- se toca: encima se pinta una etiqueta propia con CN, PVL, PVPR, oferta e IVA sacados
      -- de Sage / tarifa / ficha de bonificaciones. Estado por catalogo: 'no' (nadie la ve),
      -- 'prueba' (solo el admin, lamina a lamina) y 'activa' (la ven todos). Revisada por lamina.
      ALTER TABLE catalogs ADD COLUMN IF NOT EXISTS etiqueta_nueva VARCHAR(12) DEFAULT 'no';
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS etiqueta_revisada_at TIMESTAMP;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS etiqueta_revisada_por VARCHAR(100);
      -- v380 (9-dic-2026): ETIQUETA AUTOMATICA de las laminas NUEVAS del maestro. Al subirla
      -- se preparan solas zonas, precios y rotulos; el comercial no la ve hasta que el admin
      -- la marca revisada. estado: pendiente | preparando | lista | error. nota = dudas (JSON).
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS etiqueta_auto_at TIMESTAMP;
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS etiqueta_auto_estado VARCHAR(20);
      ALTER TABLE sheets ADD COLUMN IF NOT EXISTS etiqueta_auto_nota TEXT;
      -- Laboratorios que solo marcan PVL (Essity): la etiqueta no lleva PVPR.
      ALTER TABLE proveedor_alias ADD COLUMN IF NOT EXISTS solo_pvl BOOLEAN DEFAULT FALSE;
      -- BLOQUE de etiqueta (formato completo: CN, PVL, PVPR, oferta, IVA) para laminas en
      -- las que el precio va en un bloque y hay que tapar tambien CN u oferta impresos.
      -- Donde no hay bloque, la etiqueta es una pildora sobre cada lamina_recuadro.
      CREATE TABLE IF NOT EXISTS lamina_etiqueta (
        id         SERIAL PRIMARY KEY,
        sheet_id   INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        x REAL NOT NULL, y REAL NOT NULL, ancho REAL NOT NULL, alto REAL NOT NULL,
        lineas     VARCHAR(80) NOT NULL DEFAULT 'cn,pvl,pvpr,oferta,iva',
        tam_rel    REAL NOT NULL DEFAULT 1.8,
        tapar      JSONB NOT NULL DEFAULT '[]'::jsonb,
        activo     BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_lam_etiq_sheet ON lamina_etiqueta(sheet_id);

      -- ====================================================================
      -- AULA DE FORMACIÓN
      -- ====================================================================
      -- Tabla principal: cada fila es una formación (archivo + metadatos)
      CREATE TABLE IF NOT EXISTS formaciones (
        id              SERIAL PRIMARY KEY,
        laboratorio     VARCHAR(150) NOT NULL,        -- 'Bayer', 'Cantabria Labs', etc.
        nombre          VARCHAR(255) NOT NULL,        -- título de la formación
        tematica        VARCHAR(150),                 -- 'Dermatología', 'Solar', etc.
        descripcion     TEXT,
        archivo_path    VARCHAR(500) NOT NULL,        -- ruta en disco
        archivo_nombre  VARCHAR(255) NOT NULL,        -- nombre original
        archivo_mime    VARCHAR(100),                 -- 'application/pdf', 'video/mp4', etc.
        archivo_size    BIGINT,                       -- tamaño en bytes
        fecha_formacion DATE,                         -- fecha que indica el material (opcional)
        publico         BOOLEAN DEFAULT TRUE,         -- TRUE = todos comerciales; FALSE = solo los de formacion_permisos
        creado_por      INTEGER REFERENCES users(id),
        created_at      TIMESTAMP DEFAULT NOW(),
        updated_at      TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_formaciones_lab ON formaciones(laboratorio);
      CREATE INDEX IF NOT EXISTS idx_formaciones_tematica ON formaciones(tematica);
      CREATE INDEX IF NOT EXISTS idx_formaciones_fecha ON formaciones(fecha_formacion DESC);

      -- Histórico de versiones: cuando se actualiza el archivo, la versión anterior
      -- queda registrada aquí para auditoría. NO se borra el archivo viejo.
      CREATE TABLE IF NOT EXISTS formacion_versions (
        id              SERIAL PRIMARY KEY,
        formacion_id    INTEGER NOT NULL REFERENCES formaciones(id) ON DELETE CASCADE,
        archivo_path    VARCHAR(500) NOT NULL,
        archivo_nombre  VARCHAR(255) NOT NULL,
        archivo_mime    VARCHAR(100),
        archivo_size    BIGINT,
        notas           TEXT,                         -- p.ej. "actualización tras feedback"
        reemplazado_por INTEGER REFERENCES users(id), -- quién subió la versión nueva (causando que esta pasase a histórico)
        archivado_at    TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_form_versions_formacion ON formacion_versions(formacion_id);

      -- Permisos: si la formación tiene publico=FALSE, solo los usuarios listados aquí la ven.
      -- Si publico=TRUE, esta tabla se ignora (todos los comerciales activos la ven).
      CREATE TABLE IF NOT EXISTS formacion_permisos (
        id              SERIAL PRIMARY KEY,
        formacion_id    INTEGER NOT NULL REFERENCES formaciones(id) ON DELETE CASCADE,
        user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at      TIMESTAMP DEFAULT NOW(),
        UNIQUE(formacion_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_form_permisos_formacion ON formacion_permisos(formacion_id);
      CREATE INDEX IF NOT EXISTS idx_form_permisos_user ON formacion_permisos(user_id);

      -- ===== CATEGORIAS / TAGS para láminas =====
      CREATE TABLE IF NOT EXISTS categorias (
        id              SERIAL PRIMARY KEY,
        nombre          VARCHAR(80) NOT NULL UNIQUE,
        color           VARCHAR(20) DEFAULT '#cc007a',
        orden           INTEGER DEFAULT 0,
        created_at      TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS sheet_categorias (
        id              SERIAL PRIMARY KEY,
        sheet_id        INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
        categoria_id    INTEGER NOT NULL REFERENCES categorias(id) ON DELETE CASCADE,
        created_at      TIMESTAMP DEFAULT NOW(),
        UNIQUE(sheet_id, categoria_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sheet_cat_sheet ON sheet_categorias(sheet_id);
      CREATE INDEX IF NOT EXISTS idx_sheet_cat_cat ON sheet_categorias(categoria_id);

      -- ===== MEGA BACKUPS (historial de respaldos subidos a MEGA) =====
      -- Cada fila representa una subida a MEGA de un catalogo hacia un destino
      -- (comercial concreto o General para todos). Se guarda el link publico
      -- generado para poder reenviarlo por email sin regenerar.
      CREATE TABLE IF NOT EXISTS mega_backups (
        id                SERIAL PRIMARY KEY,
        catalog_id        INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
        catalog_name      VARCHAR(255) NOT NULL,
        catalog_version   INTEGER NOT NULL,
        destino_tipo      VARCHAR(20) NOT NULL CHECK (destino_tipo IN ('comercial','general')),
        destino_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
        destino_user_name VARCHAR(150),
        mega_url          TEXT NOT NULL,
        mega_folder_name  VARCHAR(500) NOT NULL,
        num_laminas       INTEGER NOT NULL DEFAULT 0,
        size_mb           NUMERIC(10,2),
        email_enviado_at  TIMESTAMP,
        created_by        INTEGER REFERENCES users(id),
        created_at        TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_mega_catalog ON mega_backups(catalog_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mega_user ON mega_backups(destino_user_id, created_at DESC);

      -- ===== MEGA FOLDERS (catalogo dinamico de carpetas raiz en MEGA) =====
      -- Cada fila = una carpeta raiz existente en /CatalogPRO backup/ en MEGA.
      -- El admin comparte la carpeta manualmente en MEGA y pega el URL aqui
      -- (MEGA rate-limitea la generacion de share links via API).
      -- user_id opcional: si esta puesto, el email del backup se envia a ese
      -- comercial concreto. Si es NULL, la carpeta es "laboratorio" y el admin
      -- decide manualmente a quien enviar el link (multi-destinatario).
      CREATE TABLE IF NOT EXISTS mega_folders (
        id            SERIAL PRIMARY KEY,
        nombre        VARCHAR(200) NOT NULL UNIQUE,
        mega_url      TEXT NOT NULL DEFAULT '',
        user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
        descripcion   VARCHAR(255),
        orden         INTEGER DEFAULT 0,
        is_active     BOOLEAN DEFAULT TRUE,
        created_at    TIMESTAMP DEFAULT NOW(),
        updated_at    TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_mega_folders_orden ON mega_folders(orden, id);
      CREATE INDEX IF NOT EXISTS idx_mega_folders_user ON mega_folders(user_id);

      -- ===== AUDITORIA DE CAMBIOS EN LAMINAS =====
      -- Cada operacion sobre sheets (crear/editar/borrar) registra una fila
      -- aqui con snapshot del titulo y catalog_name (para poder mostrar la
      -- info despues incluso si la lamina se borro). Usado por el resumen
      -- semanal a oficina.
      CREATE TABLE IF NOT EXISTS sheet_audit_log (
        id            SERIAL PRIMARY KEY,
        sheet_id      INTEGER,
        catalog_id    INTEGER,
        catalog_name  VARCHAR(255),
        titulo        VARCHAR(255),
        tipo_cambio   VARCHAR(30) NOT NULL CHECK (tipo_cambio IN ('created','updated_image','updated_meta','deleted')),
        campos_json   JSONB,
        actor_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_name    VARCHAR(150),
        created_at    TIMESTAMP DEFAULT NOW()
      );
      -- Tipos nuevos (jul 2026): hasta ahora solo se registraba la imagen y los datos
      -- de la lamina, asi que "modificada" mentia si lo que tocabas eran las zonas, los
      -- cuadros de precio o las tablas. El CHECK original no los admitia.
      ALTER TABLE sheet_audit_log DROP CONSTRAINT IF EXISTS sheet_audit_log_tipo_cambio_check;
      ALTER TABLE sheet_audit_log ADD CONSTRAINT sheet_audit_log_tipo_cambio_check
        CHECK (tipo_cambio IN ('created','updated_image','updated_meta','deleted',
                               'updated_zonas','updated_precios','updated_tablas','updated_oculta'));
      CREATE INDEX IF NOT EXISTS idx_sheet_audit_catalog ON sheet_audit_log(catalog_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sheet_audit_sheet ON sheet_audit_log(sheet_id);
      CREATE INDEX IF NOT EXISTS idx_sheet_audit_created ON sheet_audit_log(created_at DESC);

      -- ===== DESTINATARIOS OFICINA (resumen a oficina) =====
      CREATE TABLE IF NOT EXISTS office_summary_recipients (
        id            SERIAL PRIMARY KEY,
        email         VARCHAR(150) NOT NULL UNIQUE,
        nombre        VARCHAR(150),
        is_active     BOOLEAN DEFAULT TRUE,
        created_at    TIMESTAMP DEFAULT NOW()
      );

      -- ===== HISTORIAL DE ENVIOS DE RESUMEN =====
      -- Cada fila = un envio del resumen. Guarda el punto de corte (fecha)
      -- y a quienes se envio. Permite saber "desde cuando calcular los
      -- cambios" para el siguiente envio.
      CREATE TABLE IF NOT EXISTS office_summary_sent (
        id                 SERIAL PRIMARY KEY,
        sent_at            TIMESTAMP DEFAULT NOW(),
        cambios_desde      TIMESTAMP NOT NULL,
        cambios_hasta      TIMESTAMP NOT NULL,
        num_nuevas         INTEGER DEFAULT 0,
        num_modificadas    INTEGER DEFAULT 0,
        num_eliminadas     INTEGER DEFAULT 0,
        destinatarios      TEXT[],
        sent_by            INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_office_summary_sent_at ON office_summary_sent(sent_at DESC);
    `;
    await aplicarEsquema(schemaSQL);

    // H: migración idempotente — añadir columnas geo a clients si no existen.
    // Hacemos cada ALTER por separado y silenciamos el error de "ya existe"
    // (PostgreSQL emite error 42701 "duplicate column" si la columna existe).
    const geoAlters = [
      `ALTER TABLE clients ADD COLUMN latitude REAL`,
      `ALTER TABLE clients ADD COLUMN longitude REAL`,
      `ALTER TABLE clients ADD COLUMN geo_at TIMESTAMP`,
      `ALTER TABLE clients ADD COLUMN geo_status VARCHAR(20)`
    ];
    for (const sql of geoAlters) {
      try {
        await pool.query(sql);
        console.log('✅ Aplicado: ' + sql);
      } catch (e: any) {
        if (e.code === '42701') {
          // Columna ya existe, OK
        } else {
          console.error('⚠️ Error en migración:', sql, e.message);
        }
      }
    }
    // Crear índice geo AHORA que las columnas existen (no antes, porque la tabla
    // ya existía sin las columnas y CREATE TABLE IF NOT EXISTS no añade columnas)
    try {
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_clients_geo ON clients(latitude, longitude)`);
    } catch (e: any) {
      console.error('⚠️ Error creando índice geo:', e.message);
    }

    // E: migración idempotente — añadir columnas pdf_path/zip_path/tamano_bytes
    // a catalog_versions si no existen.
    const versionAlters = [
      `ALTER TABLE catalog_versions ADD COLUMN pdf_path VARCHAR(500)`,
      `ALTER TABLE catalog_versions ADD COLUMN zip_path VARCHAR(500)`,
      `ALTER TABLE catalog_versions ADD COLUMN pdf_size_bytes BIGINT`,
      `ALTER TABLE catalog_versions ADD COLUMN zip_size_bytes BIGINT`,
      `ALTER TABLE catalog_versions ADD COLUMN total_laminas INTEGER`,
      `ALTER TABLE catalog_versions ADD COLUMN status VARCHAR(20) DEFAULT 'ok'`,
      `ALTER TABLE catalog_versions ADD COLUMN sin_cambios BOOLEAN DEFAULT FALSE`
    ];
    for (const sql of versionAlters) {
      try {
        await pool.query(sql);
        console.log('✅ Aplicado: ' + sql);
      } catch (e: any) {
        if (e.code === '42701') {
          // Columna ya existe
        } else {
          console.error('⚠️ Error en migración catalog_versions:', sql, e.message);
        }
      }
    }

    // FASE 1 FIX (27 may): migración idempotente — añadir campos extra del Sage real:
    // proveedor, iva_group, subfamilia. La columna 'familia' ya existe (la usaremos
    // para mapear el campo "Subfamilia" del Sage; y 'categoria' se mapeará desde "Familia").
    const productosAlters = [
      `ALTER TABLE products ADD COLUMN proveedor VARCHAR(150)`,
      `ALTER TABLE products ADD COLUMN iva_group VARCHAR(10)`,
      `ALTER TABLE products ADD COLUMN subfamilia VARCHAR(100)`
    ];
    for (const sql of productosAlters) {
      try {
        await pool.query(sql);
        console.log('✅ Aplicado: ' + sql);
      } catch (e: any) {
        if (e.code === '42701') {
          // Columna ya existe
        } else {
          console.error('⚠️ Error en migración products:', sql, e.message);
        }
      }
    }

    // Sembrar configuracion email por defecto si no existe
    const emailDefaults = [
      ['modo', 'pruebas', 'Modo actual: pruebas (redirige a emails de test) o produccion (envio real)'],
      ['oficina_emails', '', 'Emails de oficina separados por coma. Reciben resumen+PDF en modo produccion'],
      ['pruebas_email_oficina', '', 'Email donde llegan los emails "de oficina" en modo pruebas'],
      ['pruebas_email_cliente', '', 'Email donde llegan los emails "al cliente" en modo pruebas'],
      ['pruebas_email_comercial', '', 'Email donde llegan los emails "al comercial" en modo pruebas'],
      ['remitente_from', '"CatalogPRO LOMHIFAR" <f.ayllon66@gmail.com>', 'Remitente FROM de todos los emails enviados'],
      ['firma_html', '<p style="color:#888;font-size:12px">LOMHIFAR S.L. · Distribución parafarmacéutica</p>', 'Firma HTML al pie de los emails'],
      // Los importes son un dato INTERNO del comercial (valoracion del pedido y su
      // estadistica por cliente). A oficina y cliente no van nunca; aqui se decide si
      // el comercial los ve o no.
      ['importes_visibles_comercial', '1', 'El comercial ve importes (PVF/total) en su resumen y su PDF. 0 = no verlos'],
      // G - Planning/rutero
      ['planning_ciclo_default', '90', 'Ciclo de visita por defecto en días (se aplica a clientes sin ciclo propio)'],
      ['planning_ventana_proxima_dias', '15', 'Días ANTES del ciclo en que el cliente pasa a amarillo (próxima visita)'],
      ['planning_ventana_urgente_dias', '15', 'Días DESPUÉS del ciclo en que el cliente pasa a rojo (urgente)']
    ];
    for (const [k, v, d] of emailDefaults) {
      await pool.query(
        `INSERT INTO email_config (clave, valor, descripcion) VALUES ($1, $2, $3)
         ON CONFLICT (clave) DO NOTHING`,
        [k, v, d]
      );
    }

    // Sembrar plantillas iniciales solo si la tabla esta vacia (LOMHIFAR habitual)
    const tplCnt = await pool.query('SELECT COUNT(*)::int AS n FROM annotation_templates');
    if (tplCnt.rows[0].n === 0) {
      const seed = [
        ['12+1', 'pedido'],
        ['6+1 oferta', 'pedido'],
        ['Oferta -15%', 'pedido'],
        ['1 caja', 'pedido'],
        ['Reposición habitual', 'pedido'],
        ['Revisar caducidad', 'nota'],
        ['Tarifa pendiente', 'nota'],
        ['Devolver lote caducado', 'devolucion'],
        ['Devolver por mal estado', 'devolucion']
      ];
      for (let i = 0; i < seed.length; i++) {
        await pool.query(
          'INSERT INTO annotation_templates (texto, tipo, orden) VALUES ($1, $2, $3)',
          [seed[i][0], seed[i][1], i + 1]
        );
      }
      console.log('✅ Sembradas ' + seed.length + ' plantillas de anotación iniciales');
    }

    // Primer admin si no hay usuarios (solo en una BD vacía). Antes era «admin123» fijo, y el
    // repo es público: ahora la contraseña sale de ADMIN_PASSWORD o se inventa al azar y se
    // escribe UNA vez en el registro.
    const cnt = await pool.query('SELECT COUNT(*)::int AS n FROM users');
    if (cnt.rows[0].n === 0) {
      const adminEmail = String(process.env.ADMIN_EMAIL || 'f.ayllon66@gmail.com').trim().toLowerCase();
      const adminPass = process.env.ADMIN_PASSWORD || require('crypto').randomBytes(9).toString('base64url');
      const hash = await bcrypt.hash(adminPass, 10);
      await pool.query(
        'INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4)',
        [adminEmail, hash, 'Fernando Ayllon', 'admin']
      );
      console.log('✅ Usuario admin creado: ' + adminEmail +
        (process.env.ADMIN_PASSWORD ? ' (contraseña de ADMIN_PASSWORD)' : ' · contraseña provisional: ' + adminPass));
    }
    console.log('✅ BD inicializada');
  } catch (e) {
    console.error('❌ Error inicializando BD - DETALLE COMPLETO:');
    console.error('  Tipo de error:', typeof e);
    console.error('  Error JSON:', JSON.stringify(e, Object.getOwnPropertyNames(e as object)));
    console.error('  Error toString:', String(e));
    if (e instanceof Error) {
      console.error('  Mensaje:', e.message);
      console.error('  Stack:', e.stack);
    }
    console.error('  DATABASE_URL configurado:', process.env.DATABASE_URL ? 'SI (oculto)' : 'NO - FALTA!');
    throw e;
  }
}

// ============================================================================
// HEALTH
// ============================================================================
// /api/health verifica que la BD responde. Si no responde devuelve 503,
// Railway lo detecta como unhealthy y reinicia el contenedor.
// Timeout 3s para no quedarse colgado si BD esta saturada.
// Web pública lomhifar.es: módulo aparte (tablas web_*, rutas /api/web-publica y /api/web-admin/*).
registrarWebPublica(app as any, { pool, verifyToken: verifyToken as any, upload, uploadsDir: UPLOADS_DIR });
registrarAreaClientes(app as any, { pool, verifyToken: verifyToken as any, enviarCorreo: enviarEmailConRedireccion as any, adminIds: () => (process.env.WEB_ADMIN_IDS || '1,10').split(',').map((x) => Number(x.trim())).filter((n) => n > 0) });
// Zona de clientes: catálogo con precios de hoy y pedido web (destinatarios en el panel, pestaña «Pedidos web»).
registrarPedidoClientes(app as any, { pool, verifyToken: verifyToken as any, enviarCorreo: enviarEmailConRedireccion as any, adminIds: () => (process.env.WEB_ADMIN_IDS || '1,10').split(',').map((x) => Number(x.trim())).filter((n) => n > 0), recomponer: recomponerLaminaHoy });

app.get('/api/health', async (_req, res) => {
  try {
    const t0 = Date.now();
    // SELECT 1 con timeout (statement_timeout en query)
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('db timeout 3s')), 3000))
    ]);
    res.json({
      ok: true,
      version: '2.0.0',
      // Marca del build: se sube A MANO en cada cambio de BACKEND. Sin esto no hay
      // forma de saber si Railway ya sirve el codigo nuevo (el APP_VERSION del
      // frontend solo delata los cambios de app.js) y se acaba depurando a ciegas.
      build: 'v375-cuota-meses-9dic',
      service: 'CatalogPRO v2',
      db_ms: Date.now() - t0,
      uptime_s: Math.round(process.uptime()),
      memory_MB: Math.round(process.memoryUsage().rss / 1024 / 1024)
    });
  } catch (e) {
    res.status(503).json({
      ok: false,
      error: 'db_unreachable',
      detail: (e as Error).message
    });
  }
});

// ============================================================================
// AUTH
// ============================================================================
// Rate limit del login: max 10 intentos por IP cada 15 min. Para evitar
// fuerza bruta sobre el endpoint mas sensible. No bloquea a un comercial
// real (que normalmente loguea 1-2 veces por dia desde la misma IP).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Demasiados intentos de login. Espera 15 minutos.' },
  // Solo cuenta intentos fallidos (no penalizar logins legitimos repetidos)
  skipSuccessfulRequests: true
});

// GET quien soy: datos FRESCOS del usuario de la sesion. Sin esto, si el admin le
// cambia algo (p.ej. el modo sencillo) a alguien que ya esta dentro, ese alguien
// arrastra los datos viejos de localStorage hasta que vuelve a entrar.
app.get('/api/auth/me', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    // SIEMPRE el dueño del token, nunca el impersonado: si el admin esta viendo como
    // un comercial, verifyToken le ha puesto req.user del comercial. Devolver eso aqui
    // hacia que el navegador del admin guardase al comercial como su propio usuario y
    // perdiera su rol hasta volver a entrar.
    const idReal = (req.user as any)._realAdminId || req.user!.id;
    const r = await pool.query(
      'SELECT id, email, name, role, sage_commercial_code, modo_simple, solo_visor, visita_sin_pedido, is_active FROM users WHERE id = $1',
      [idReal]
    );
    if (r.rows.length === 0) { res.status(404).json({ success: false, error: 'Usuario no encontrado' }); return; }
    const u = r.rows[0];
    res.json({ success: true, user: { ...u, modo_simple: !!u.modo_simple, solo_visor: !!u.solo_visor, visita_sin_pedido: !!u.visita_sin_pedido } });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

app.post('/api/auth/login', loginLimiter, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      res.status(400).json({ success: false, error: 'Email y contrasena obligatorios' });
      return;
    }
    const r = await pool.query('SELECT * FROM users WHERE email = $1 AND is_active = TRUE', [email]);
    if (r.rows.length === 0) {
      res.status(401).json({ success: false, error: 'Email o contrasena incorrectos' });
      return;
    }
    const user = r.rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      res.status(401).json({ success: false, error: 'Email o contrasena incorrectos' });
      return;
    }
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name, sage_commercial_code: user.sage_commercial_code },
      JWT_SECRET,
      { expiresIn: (await sesionHorasConfig()) * 3600 }   // en segundos: el tipo de jwt no admite "Nh" dinámico
    );
    res.json({ success: true, token, user: { id: user.id, email: user.email, role: user.role, name: user.name, modo_simple: !!user.modo_simple, solo_visor: !!user.solo_visor, visita_sin_pedido: !!user.visita_sin_pedido } });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// USUARIOS (admin)
// ============================================================================
app.get('/api/users', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('SELECT id, email, name, role, sage_commercial_code, modo_simple, solo_visor, visita_sin_pedido, copia_pedidos_email, whatsapp, is_active, created_at FROM users ORDER BY role, name');
    res.json({ success: true, users: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ENLACE DE ACCESO DIRECTO ("mágico"): genera un token de larga duración para un usuario
// y una URL que, al abrirla, deja la sesión iniciada sin teclear nada. Para repartir a
// los comerciales en modo visor. Solo admin real.
app.get('/api/users/:id/magic-token', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const u = await pool.query('SELECT id, email, name, role, sage_commercial_code FROM users WHERE id=$1 AND is_active=TRUE', [id]);
    if (!u.rows.length) { res.status(404).json({ success: false, error: 'Usuario no encontrado o inactivo' }); return; }
    const user = u.rows[0];
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name, sage_commercial_code: user.sage_commercial_code },
      JWT_SECRET, { expiresIn: '365d' });
    res.json({ success: true, token, url: 'https://catalogo.lomhifar.net/?acceso=' + token });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// AVISOS DE USO A TELEGRAM. Reutiliza el bot de incidencias (INCIDENCIAS_BOT_TOKEN/CHAT_ID).
// La app llama a /api/uso cuando un comercial: abre la app (conexion), ve un catalogo
// (abrir_catalogo) o termina de descargarlo para offline (offline_listo). Throttle en
// memoria por usuario+evento para no inundar el chat (se reinicia en cada despliegue).
const _usoUltimoAviso: Record<string, number> = {};
async function enviarTelegramUso(text: string): Promise<void> {
  const token = process.env.INCIDENCIAS_BOT_TOKEN, chat = process.env.INCIDENCIAS_CHAT_ID;
  if (!token || !chat) return;   // aun no configurado: no pasa nada
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: 'Markdown' }),
    });
  } catch (e) { console.error('[uso] Telegram:', (e as Error).message); }
}
app.post('/api/uso', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    // Solo comerciales de verdad. Ni admins ni el admin "viendo como" un comercial.
    if (u.role !== 'sales' || (u as any)._realAdminId) { res.json({ success: true, skip: true }); return; }
    const evento = String(req.body?.evento || '').slice(0, 40);
    const detalle = String(req.body?.detalle || '').slice(0, 120);
    const nombre = u.name || ('usuario ' + u.id);

    // UN SOLO AVISO POR COMERCIAL Y DÍA.
    // Antes: 'conexion' cada 60 min y 'abrir_catalogo' cada 15 min, cada evento con su
    // propio contador. Con 6 comerciales eso son decenas de mensajes al día ("está
    // mirando un catálogo" una y otra vez). Fernando (4 sep 2026): "con que me digas una
    // vez que el comercial ha arrancado el catálogo, ya no necesito que me informes
    // continuamente cuando entra, cuando sale". Así que TODOS los eventos de uso normal
    // comparten un único aviso diario: el primero de la jornada de ese comercial.
    // La marca va en app_config y no en memoria PORQUE EL SERVIDOR SE REINICIA (guardia
    // de memoria, despliegues): con un contador en RAM, cada reinicio volvía a avisar.
    if (evento === 'offline_listo') {
      // Este sí avisa siempre: es raro y es el que de verdad quiere saber (la tablet ya
      // puede trabajar sin datos).
      await enviarTelegramUso(`📲 *${nombre}* ya tiene el catálogo descargado en la tablet (uso sin datos)${detalle ? `: ${detalle}` : ''}`);
      res.json({ success: true });
      return;
    }
    const hoy = new Date().toISOString().slice(0, 10);
    const claveDia = `uso_aviso_dia_${u.id}`;
    const yaHoy = await pool.query('SELECT valor FROM app_config WHERE clave = $1', [claveDia]);
    if (yaHoy.rows.length && String(yaHoy.rows[0].valor) === hoy) {
      res.json({ success: true, throttled: true });
      return;
    }
    await pool.query(
      `INSERT INTO app_config (clave, valor) VALUES ($1, $2)
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`,
      [claveDia, hoy]);
    await enviarTelegramUso(`🔌 *${nombre}* ha empezado a usar la app${detalle ? ` _(${detalle})_` : ''}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// OPCIÓN 3: el comercial avisa de que en una lámina falta un cuadro o una referencia.
// Llega por Telegram a Fernando y queda como incidencia en la bandeja para arreglarlo.
app.post('/api/reportar-falta-cuadro', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const u = req.user!;
    const sheetId = Number(req.body?.sheet_id) || 0;
    const catId = Number(req.body?.catalog_id) || 0;
    const laminaNum = String(req.body?.lamina_num ?? '?').slice(0, 10);
    const nota = String(req.body?.nota || '').slice(0, 300);
    const version = String(req.body?.version || '').slice(0, 30);
    let catName = '';
    try { const c = await pool.query('SELECT name FROM catalogs WHERE id=$1', [catId]); catName = c.rows[0]?.name || ''; } catch (_) { /* nada */ }
    const nombre = u.name || ('usuario ' + u.id);
    await enviarTelegramUso(`⚠️ *${nombre}* avisa: falta un cuadro/referencia en la lámina *${laminaNum}*${catName ? ` de "${catName}"` : ''}${nota ? `\n📝 ${nota}` : ''}`);
    // Queda también en la bandeja de incidencias (registro + versión + pantalla).
    try {
      await pool.query(
        `INSERT INTO incidencias (user_id, autor, rol, tipo, texto, version_app, pantalla)
         VALUES ($1,$2,$3,'incidencia',$4,$5,$6)`,
        [u.id, nombre, u.role,
         `Falta cuadro/referencia en la lámina ${laminaNum}${catName ? ' de ' + catName : ''}${nota ? ': ' + nota : ''}`,
         version, `visor/sheet/${sheetId}`]);
    } catch (e) { console.error('[falta-cuadro] no se pudo registrar incidencia:', (e as Error).message); }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/users', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { email, password, name, role, sage_commercial_code } = req.body;
    if (!email || !password || !name || !role) {
      res.status(400).json({ success: false, error: 'Faltan campos obligatorios' });
      return;
    }
    if (!['admin','sales','oficina'].includes(role)) {
      res.status(400).json({ success: false, error: 'Rol invalido' });
      return;
    }
    if (password.length < 4) {
      res.status(400).json({ success: false, error: 'La contraseña debe tener al menos 4 caracteres' });
      return;
    }
    const hash = await bcrypt.hash(password, 10);
    const r = await pool.query(
      'INSERT INTO users (email, password_hash, name, role, sage_commercial_code) VALUES ($1,$2,$3,$4,$5) RETURNING id, email, name, role, sage_commercial_code, is_active, created_at',
      [email.trim().toLowerCase(), hash, name.trim(), role, sage_commercial_code ? String(sage_commercial_code).trim() : null]
    );
    res.status(201).json({ success: true, user: r.rows[0] });
  } catch (e) {
    const msg = (e as Error).message || '';
    if (msg.includes('duplicate') || msg.includes('users_email_key')) {
      res.status(400).json({ success: false, error: 'Ya existe un usuario con ese email' });
      return;
    }
    res.status(400).json({ success: false, error: msg });
  }
});

// Editar usuario (admin) - nombre, email, rol, codigo Sage, activo
app.put('/api/users/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { name, email, role, sage_commercial_code, is_active } = req.body;
    if (!name || !email || !role) {
      res.status(400).json({ success: false, error: 'Nombre, email y rol son obligatorios' });
      return;
    }
    if (!['admin','sales','oficina'].includes(role)) {
      res.status(400).json({ success: false, error: 'Rol invalido' });
      return;
    }
    // No permitir que el admin se quite admin a si mismo
    if (id === req.user!.id && role !== 'admin') {
      res.status(400).json({ success: false, error: 'No puedes quitarte tu propio rol de admin' });
      return;
    }
    const r = await pool.query(
      `UPDATE users SET name=$1, email=$2, role=$3, sage_commercial_code=$4, is_active=$5,
              modo_simple = COALESCE($7, modo_simple),
              solo_visor = COALESCE($8, solo_visor),
              visita_sin_pedido = COALESCE($10, visita_sin_pedido),
              copia_pedidos_email = COALESCE($9, copia_pedidos_email),
              whatsapp = COALESCE($11, whatsapp)
       WHERE id=$6 RETURNING id, email, name, role, sage_commercial_code, modo_simple, solo_visor, visita_sin_pedido, is_active, copia_pedidos_email, whatsapp`,
      [name.trim(), email.trim().toLowerCase(), role, sage_commercial_code ? String(sage_commercial_code).trim() : null, is_active !== false, id,
       req.body.modo_simple === undefined ? null : !!req.body.modo_simple,
       req.body.solo_visor === undefined ? null : !!req.body.solo_visor,
       req.body.copia_pedidos_email === undefined ? null : String(req.body.copia_pedidos_email || '').trim(),
       req.body.visita_sin_pedido === undefined ? null : !!req.body.visita_sin_pedido,
       // Móvil de WhatsApp: se guardan solo los 9 dígitos (vacío = quitarlo).
       req.body.whatsapp === undefined ? null : String(req.body.whatsapp || '').replace(/\D/g, '').replace(/^34(?=\d{9}$)/, '')]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Usuario no encontrado' });
      return;
    }
    res.json({ success: true, user: r.rows[0] });
  } catch (e) {
    const msg = (e as Error).message || '';
    if (msg.includes('duplicate') || msg.includes('users_email_key')) {
      res.status(400).json({ success: false, error: 'Ya existe otro usuario con ese email' });
      return;
    }
    res.status(400).json({ success: false, error: msg });
  }
});

// Cualquier usuario: cambiar su propia contraseña (requiere la actual)
// IMPORTANTE: esta ruta /me/... DEBE ir ANTES que /:id/... porque el validador
// global de :id (entero positivo) rechaza "me" y devolveria "Parametro id invalido".
app.put('/api/users/me/password', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      res.status(400).json({ success: false, error: 'Contraseña actual y nueva son obligatorias' });
      return;
    }
    if (new_password.length < 4) {
      res.status(400).json({ success: false, error: 'La nueva contraseña debe tener al menos 4 caracteres' });
      return;
    }
    const r = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user!.id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Usuario no encontrado' });
      return;
    }
    const ok = await bcrypt.compare(current_password, r.rows[0].password_hash);
    if (!ok) {
      res.status(401).json({ success: false, error: 'La contraseña actual no es correcta' });
      return;
    }
    const hash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, req.user!.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Cualquier usuario: cambiar su propio codigo Sage
app.put('/api/users/me/sage-code', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { sage_commercial_code } = req.body;
    const valor = sage_commercial_code ? String(sage_commercial_code).trim() : null;
    await pool.query('UPDATE users SET sage_commercial_code=$1 WHERE id=$2', [valor, req.user!.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GG3: toggle simple ON/OFF para recibir notificaciones por email
app.put('/api/users/me/notificaciones', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { recibir } = req.body;
    const valor = recibir === true || recibir === 'true' || recibir === 1;
    await pool.query('UPDATE users SET recibir_notificaciones=$1 WHERE id=$2', [valor, req.user!.id]);
    res.json({ success: true, recibir_notificaciones: valor });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Admin: cambiar contraseña de cualquier usuario (va DESPUES de las rutas /me/...)
app.put('/api/users/:id/password', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { new_password } = req.body;
    if (!new_password || new_password.length < 4) {
      res.status(400).json({ success: false, error: 'La contraseña debe tener al menos 4 caracteres' });
      return;
    }
    const hash = await bcrypt.hash(new_password, 10);
    const r = await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2 RETURNING id, email', [hash, id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Usuario no encontrado' });
      return;
    }
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Devolver perfil del usuario actual (incluye preferencias)
app.get('/api/users/me', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      'SELECT id, email, name, role, sage_commercial_code, COALESCE(recibir_notificaciones, TRUE) AS recibir_notificaciones FROM users WHERE id=$1',
      [req.user!.id]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Usuario no encontrado' });
      return;
    }
    res.json({ success: true, user: r.rows[0] });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Eliminar usuario (admin)
app.delete('/api/users/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (id === req.user!.id) {
      res.status(400).json({ success: false, error: 'No puedes eliminarte a ti mismo' });
      return;
    }
    // Mejor desactivar que eliminar (porque puede tener visitas asociadas)
    const r = await pool.query('UPDATE users SET is_active=FALSE WHERE id=$1 RETURNING id', [id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Usuario no encontrado' });
      return;
    }
    res.json({ success: true, mensaje: 'Usuario desactivado (no eliminado, conserva su historial)' });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// CATALOGOS
// ============================================================================
// "ACTUALIZADO EL..." (11 sep 2026). El comercial veía siempre "CATALOGO LOMHIFAR 27 JULIO
// 2026" —el nombre FIJO de su Express— aunque el maestro cambia casi a diario: parecía que
// siempre usaba el mismo catálogo. Sin renombrar ni tocar ningún Express, se muestra la fecha
// del ÚLTIMO CAMBIO REAL (no la de la última versión cerrada: Fernando cambia más de lo que
// cierra). Un Express no tiene cambios propios: se mira su maestro (COALESCE(parent_id, id)).
const SQL_ACTUALIZADO_AT = `(SELECT MAX(a.created_at) FROM sheet_audit_log a WHERE a.catalog_id = COALESCE(c.parent_id, c.id)) AS actualizado_at`;
async function fechaActualizadoCatalogo(catalogId: number): Promise<Date | null> {
  const r = await pool.query(
    `SELECT MAX(a.created_at) AS f FROM sheet_audit_log a
      WHERE a.catalog_id = (SELECT COALESCE(parent_id, id) FROM catalogs WHERE id = $1)`, [catalogId]);
  return r.rows[0]?.f || null;
}
// Quita la fecha fija del final del nombre ("… 27 JULIO 2026", "… JULIO 2026") y pone la real.
// Misma regla que nombreCatalogoVisible() en app.js.
const RX_FECHA_FINAL_NOMBRE = /\s+(\d{1,2}\s+(de\s+)?)?(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(\s+de)?\s+\d{4}\s*$/i;
function nombreConFechaActualizado(nombre: string, fecha: Date | null): string {
  if (!fecha) return nombre;
  const base = String(nombre || '').replace(RX_FECHA_FINAL_NOMBRE, '').trim() || nombre;
  const dia = new Date(fecha).toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' }); // AAAA-MM-DD
  return base + ' actualizado ' + dia;
}

// Listar catalogos visibles por el usuario
app.get('/api/catalogs', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    // Para cada catalogo devolvemos:
    //  - sheet_count: numero de laminas (en sheets para maestro/clon, en express_sheets para express)
    //  - parent_name: nombre del maestro padre (solo si es express, NULL en otros casos)
    let r;
    if (req.user.role === 'admin') {
      // Por defecto NO se muestran los archivados; con ?archivados=1 solo salen esos.
      const soloArchivados = String(req.query.archivados || '') === '1';
      const filtroArchivado = soloArchivados ? `c.estado = 'archivado'` : `c.estado <> 'archivado'`;
      r = await pool.query(`
        SELECT c.*,
          CASE
            WHEN c.tipo = 'express' THEN (SELECT COUNT(*)::int FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id WHERE es.express_catalog_id = c.id AND s.oculta = FALSE)
            ELSE (SELECT COUNT(*)::int FROM sheets WHERE catalog_id = c.id AND oculta = FALSE)
          END AS sheet_count,
          (SELECT name FROM catalogs cp WHERE cp.id = c.parent_id) AS parent_name,
          (SELECT COUNT(*)::int FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS num_versiones,
          (SELECT MAX(published_at) FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS ultima_version_at,
          ${SQL_ACTUALIZADO_AT},
          (SELECT COUNT(*)::int FROM catalogs h WHERE h.parent_id = c.id) AS num_hijos
        FROM catalogs c
        WHERE ${filtroArchivado} AND c.especial IS NULL
        ORDER BY c.posicion ASC NULLS LAST, (CASE c.tipo WHEN 'maestro' THEN 0 WHEN 'clon' THEN 1 ELSE 2 END), c.updated_at DESC
      `);
    } else {
      r = await pool.query(`
        SELECT c.*,
          CASE
            WHEN c.tipo = 'express' THEN (SELECT COUNT(*)::int FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id WHERE es.express_catalog_id = c.id AND s.oculta = FALSE)
            ELSE (SELECT COUNT(*)::int FROM sheets WHERE catalog_id = c.id AND oculta = FALSE)
          END AS sheet_count,
          (SELECT name FROM catalogs cp WHERE cp.id = c.parent_id) AS parent_name,
          (SELECT COUNT(*)::int FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS num_versiones,
          (SELECT MAX(published_at) FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS ultima_version_at,
          ${SQL_ACTUALIZADO_AT}
        FROM catalogs c
        JOIN catalog_assignments ca ON ca.catalog_id = c.id
        WHERE ca.user_id = $1 AND c.estado != 'archivado'
        -- Incidencia #34 (9-nov): el comercial no ve el maestro sino SU versión express; la
        -- express ocupa el puesto de su maestro en el orden del admin (si no, salía al final).
        ORDER BY COALESCE((SELECT cp.posicion FROM catalogs cp WHERE cp.id = c.parent_id AND c.tipo = 'express'), c.posicion) ASC NULLS LAST,
                 c.posicion ASC NULLS LAST, c.updated_at DESC
      `, [req.user.id]);
    }
    // Administracion (rol 'oficina') consulta TODOS los catalogos vivos: no se les
    // asigna nada porque no venden, lo usan como ayuda para atender al telefono.
    if (req.user.role === 'oficina') {
      r = await pool.query(`
        SELECT c.*,
          CASE
            WHEN c.tipo = 'express' THEN (SELECT COUNT(*)::int FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id WHERE es.express_catalog_id = c.id AND s.oculta = FALSE)
            ELSE (SELECT COUNT(*)::int FROM sheets WHERE catalog_id = c.id AND oculta = FALSE)
          END AS sheet_count,
          (SELECT name FROM catalogs cp WHERE cp.id = c.parent_id) AS parent_name,
          (SELECT COUNT(*)::int FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS num_versiones,
          (SELECT MAX(published_at) FROM catalog_versions cv WHERE cv.catalog_id = c.id) AS ultima_version_at,
          ${SQL_ACTUALIZADO_AT}
        FROM catalogs c
        WHERE c.estado != 'archivado' AND (c.especial IS NULL OR c.especial = 'fondo')
        ORDER BY c.posicion ASC NULLS LAST, c.updated_at DESC
      `);
    }
    res.json({ success: true, catalogs: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ORDEN DE LOS CATÁLOGOS: el admin decide cuál sale arriba (prioridad) y cuál abajo.
// Recibe los ids en el orden deseado. NO toca updated_at: cambiar el orden no es cambiar
// el catálogo, y así las tablets no lo vuelven a descargar.
app.put('/api/catalogos-orden', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) { res.status(400).json({ success: false, error: 'Falta la lista de catálogos' }); return; }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE catalogs c SET posicion = o.pos
         FROM unnest($1::int[]) WITH ORDINALITY AS o(id, pos)
        WHERE c.id = o.id`, [ids]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// ARCHIVAR un catálogo: lo oculta de la lista (reversible). No borra nada.
app.post('/api/catalogs/:id/archivar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`UPDATE catalogs SET estado='archivado', updated_at=NOW() WHERE id=$1 RETURNING id`, [id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// DESARCHIVAR: lo devuelve a la lista como borrador.
app.post('/api/catalogs/:id/desarchivar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`UPDATE catalogs SET estado='borrador', updated_at=NOW() WHERE id=$1 RETURNING id`, [id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// BORRAR DEFINITIVAMENTE un catálogo. Solo si está ARCHIVADO. Guardas para no romper
// nada: un maestro con Express hijos se bloquea; un catálogo con láminas usadas en
// pedidos se bloquea (protege el historial). Borra versiones/láminas/asignaciones (por
// cascada de la BD) y sus ficheros de disco (PDF/ZIP de versiones + imágenes).
app.delete('/api/catalogs/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const c = await pool.query(`SELECT id, name, tipo, estado FROM catalogs WHERE id=$1`, [id]);
    if (!c.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    const cat = c.rows[0];
    if (cat.estado !== 'archivado') {
      res.status(400).json({ success: false, error: 'Primero archívalo y, cuando estés seguro, bórralo desde los archivados.' });
      return;
    }
    // Guarda 1: un maestro con Express hijos NO se borra (arrastraría los Express).
    const hijos = await pool.query(`SELECT name FROM catalogs WHERE parent_id=$1`, [id]);
    if (hijos.rows.length) {
      res.status(400).json({ success: false, error: `No se puede borrar: de este maestro cuelgan ${hijos.rows.length} catálogo(s) Express (${hijos.rows.map((h: any) => h.name).join(', ')}). Bórralos o muévelos antes.` });
      return;
    }
    // Guarda 2: si alguna lámina de este catálogo está en pedidos, no se borra.
    const enPedidos = await pool.query(
      `SELECT COUNT(*)::int AS n FROM annotations a JOIN sheets s ON s.id = a.sheet_id WHERE s.catalog_id = $1`, [id]);
    if (Number(enPedidos.rows[0].n) > 0) {
      res.status(400).json({ success: false, error: 'No se puede borrar: tiene láminas usadas en pedidos de visitas. Se perdería historial. (Puedes dejarlo archivado.)' });
      return;
    }
    // Recopilar ficheros a borrar del disco ANTES de borrar la BD.
    const fs = require('fs');
    const vers = await pool.query(`SELECT pdf_path, zip_path FROM catalog_versions WHERE catalog_id=$1`, [id]);
    const imgs = await pool.query(`SELECT imagen_path, miniatura_path FROM sheets WHERE catalog_id=$1`, [id]);
    // Borrar la fila del catálogo: la BD arrastra en cascada versiones, láminas,
    // express_sheets, asignaciones, reglas de reparto, etc.
    await pool.query(`DELETE FROM catalogs WHERE id=$1`, [id]);
    // Ficheros de disco (best-effort, no bloquea).
    for (const v of vers.rows) {
      for (const p of [v.pdf_path, v.zip_path]) {
        if (p) { try { fs.unlinkSync(p); } catch (_) {} }
      }
    }
    for (const s of imgs.rows) {
      borrarUploadSeguro(s.imagen_path);
      borrarUploadSeguro(s.miniatura_path);
    }
    res.json({ success: true, nombre: cat.name });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Crear catalogo (maestro o express, solo admin)
// Si es express, parent_id (maestro padre) es OBLIGATORIO.
app.post('/api/catalogs', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { name, description, tipo, fecha_caducidad, parent_id } = req.body;
    if (!name || !tipo) {
      res.status(400).json({ success: false, error: 'Nombre y tipo obligatorios' });
      return;
    }
    if (!['maestro','express'].includes(tipo)) {
      res.status(400).json({ success: false, error: 'Tipo invalido (maestro|express)' });
      return;
    }
    // Si es express necesitamos un maestro padre valido
    let parentIdFinal: number | null = null;
    if (tipo === 'express') {
      if (!parent_id) {
        res.status(400).json({ success: false, error: 'Un Express debe colgar de un maestro. Falta parent_id.' });
        return;
      }
      const pad = await pool.query(`SELECT id, tipo FROM catalogs WHERE id = $1`, [Number(parent_id)]);
      if (pad.rows.length === 0) {
        res.status(400).json({ success: false, error: 'El maestro padre indicado no existe' });
        return;
      }
      if (pad.rows[0].tipo !== 'maestro') {
        res.status(400).json({ success: false, error: 'Un Express solo puede colgar de un catalogo de tipo maestro' });
        return;
      }
      parentIdFinal = Number(parent_id);
    }
    const r = await pool.query(
      `INSERT INTO catalogs (name, description, tipo, fecha_caducidad, created_by, parent_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [name, description || '', tipo, fecha_caducidad || null, req.user!.id, parentIdFinal]
    );
    // Un Express para un comercial suele ser "el maestro MENOS unas pocas", no una
    // seleccion desde cero: arrancarlo vacio obligaba a marcar 350 laminas a mano.
    // Por defecto se copia el maestro ENTERO con su mismo orden y luego se quitan las
    // que sobren. Con copiar_maestro:false se crea vacio (campanas de ofertas sueltas).
    let copiadas = 0;
    if (tipo === 'express' && parentIdFinal && req.body.copiar_maestro !== false) {
      const ins = await pool.query(
        `INSERT INTO express_sheets (express_catalog_id, sheet_id, orden)
         SELECT $1, id, ROW_NUMBER() OVER (ORDER BY orden, id)
           FROM sheets WHERE catalog_id = $2 AND oculta = FALSE
         ON CONFLICT DO NOTHING
         RETURNING id`, [r.rows[0].id, parentIdFinal]);
      copiadas = ins.rowCount || 0;
    }
    res.status(201).json({ success: true, catalog: r.rows[0], laminas_copiadas: copiadas });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Ver catalogo + sus laminas
// Si es 'express', las laminas vienen del maestro padre via express_sheets (espejo en vivo).
// Si es 'maestro' o 'clon', vienen de sheets directamente como siempre.
app.get('/api/catalogs/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const c = await pool.query('SELECT * FROM catalogs WHERE id = $1', [id]);
    if (c.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Catalogo no encontrado' });
      return;
    }
    const cat = c.rows[0];

    let sheetsRows;
    if (cat.tipo === 'express') {
      // Laminas a traves de express_sheets, ordenadas por es.orden (orden DENTRO del Express)
      // Si una lamina del maestro fue borrada, la JOIN la deja fuera automaticamente.
      const r = await pool.query(`
        SELECT s.*, es.orden AS orden, es.id AS express_sheet_id
        FROM express_sheets es
        JOIN sheets s ON s.id = es.sheet_id
        WHERE es.express_catalog_id = $1
        ORDER BY es.orden, es.id
      `, [id]);
      sheetsRows = r.rows;
    } else {
      const r = await pool.query(
        'SELECT * FROM sheets WHERE catalog_id = $1 ORDER BY orden, id',
        [id]
      );
      sheetsRows = r.rows;
    }
    // Enriquecer cada lámina con sus categorías asignadas (para mostrar chips en editor admin)
    if (sheetsRows.length > 0) {
      const sheetIds = sheetsRows.map((s: any) => s.id);
      // Ultimo cambio de cada lamina (para el distintivo "cambiada tras revisarla" y el
      // filtro "cambiadas esta semana"). Una sola consulta para todas: nada de N+1.
      try {
        const camR = await pool.query(
          `SELECT sheet_id, MAX(created_at) AS ultimo_cambio,
                  (ARRAY_AGG(tipo_cambio ORDER BY created_at DESC))[1] AS ultimo_tipo
             FROM sheet_audit_log
            WHERE sheet_id = ANY($1::int[]) AND tipo_cambio NOT IN ('deleted','updated_oculta')
            GROUP BY sheet_id`, [sheetIds]);
        const mapaCam: any = {};
        camR.rows.forEach((x: any) => { mapaCam[x.sheet_id] = x; });
        sheetsRows.forEach((s: any) => {
          s.ultimo_cambio = mapaCam[s.id]?.ultimo_cambio || null;
          s.ultimo_cambio_tipo = mapaCam[s.id]?.ultimo_tipo || null;
        });
      } catch (_) { /* si falla la auditoría, la rejilla sigue funcionando igual */ }
      // ¿Cuántas zonas de cada lámina apuntan a un producto PENDIENTE DE ALTA?
      // Es lo que enciende el distintivo "⏳ falta dar de alta" en la lista.
      try {
        const pendR = await pool.query(
          `SELECT z.sheet_id, COUNT(*)::int AS n
             FROM sheet_zones z JOIN products p ON p.id = z.product_id
            WHERE z.sheet_id = ANY($1::int[]) AND p.pendiente_alta = TRUE
            GROUP BY z.sheet_id`, [sheetIds]);
        const mapaPend: any = {};
        pendR.rows.forEach((x: any) => { mapaPend[x.sheet_id] = x.n; });
        sheetsRows.forEach((s: any) => { s.num_pendientes_alta = mapaPend[s.id] || 0; });
      } catch (_) { /* idem */ }
      const catsR = await pool.query(`
        SELECT sc.sheet_id, c.id, c.nombre, c.color
        FROM sheet_categorias sc
        INNER JOIN categorias c ON c.id = sc.categoria_id
        WHERE sc.sheet_id = ANY($1::int[])
        ORDER BY c.orden ASC, c.nombre ASC
      `, [sheetIds]);
      const catsBySheet: { [key: number]: any[] } = {};
      for (const row of catsR.rows) {
        if (!catsBySheet[row.sheet_id]) catsBySheet[row.sheet_id] = [];
        catsBySheet[row.sheet_id].push({ id: row.id, nombre: row.nombre, color: row.color });
      }
      for (const s of sheetsRows) {
        s.categorias = catsBySheet[s.id] || [];
      }
      // Numero de zonas por lamina (para el distintivo de revision en la rejilla)
      const zR = await pool.query(
        `SELECT sheet_id, COUNT(*)::int AS n FROM sheet_zones WHERE sheet_id = ANY($1::int[]) GROUP BY sheet_id`,
        [sheetIds]
      );
      const zBySheet: { [key: number]: number } = {};
      for (const row of zR.rows) zBySheet[row.sheet_id] = row.n;
      // Recuadros de PRECIO por lamina (distintivo morado en la rejilla): con 350+ laminas
      // hay que ver de un vistazo cuales tienen precios asignados y cuales faltan.
      // 'pendientes' = los marcados revisar (aun no se muestran al cliente).
      const rR = await pool.query(
        `SELECT sheet_id, COUNT(*)::int AS n,
                COUNT(*) FILTER (WHERE revisar = TRUE)::int AS pend
           FROM lamina_recuadro
          WHERE sheet_id = ANY($1::int[]) AND activo = TRUE
          GROUP BY sheet_id`,
        [sheetIds]
      );
      const rBySheet: { [key: number]: { n: number; pend: number } } = {};
      for (const row of rR.rows) rBySheet[row.sheet_id] = { n: row.n, pend: row.pend };
      // Tablas de expositor asociadas por lámina (distintivo "Tabla dinámica" en la rejilla).
      const tR = await pool.query(
        `SELECT sheet_id, COUNT(*)::int AS n FROM lamina_tabla WHERE sheet_id = ANY($1::int[]) AND activo=TRUE AND deleted_at IS NULL GROUP BY sheet_id`, [sheetIds]);
      const tBySheet: { [key: number]: number } = {};
      for (const row of tR.rows) tBySheet[row.sheet_id] = row.n;
      for (const s of sheetsRows) {
        s.num_recuadros = rBySheet[s.id]?.n || 0;
        s.num_recuadros_pend = rBySheet[s.id]?.pend || 0;
        s.num_tablas = tBySheet[s.id] || 0;
      }
      for (const s of sheetsRows) {
        s.num_zonas = zBySheet[s.id] || 0;
      }
    }
    // Fecha del último cambio real (del maestro, si es Express): el título que ve el comercial.
    try { cat.actualizado_at = await fechaActualizadoCatalogo(id); } catch (_) { /* sin fecha: nombre tal cual */ }
    res.json({ success: true, catalog: cat, sheets: sheetsRows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// J - DESCARGAR COPIA LOCAL DEL CATALOGO (PDF o ZIP)
// ============================================================================
// Helper: verifica acceso a un catalogo (admin = todos, comercial = solo asignados)
// y devuelve catalog + sheets cargados, o null si no tiene acceso.
async function cargarCatalogoConAcceso(catalogId: number, req: AuthRequest):
  Promise<{ catalog: any, sheets: any[] } | { error: string, status: number } | null> {
  try {
    if (!req.user) return { error: 'Unauthorized', status: 401 };
    const userId = effectiveUserId(req);

    // Cargar catalogo
    const c = await pool.query('SELECT * FROM catalogs WHERE id = $1', [catalogId]);
    if (c.rows.length === 0) return { error: 'Catalogo no encontrado', status: 404 };
    const cat = c.rows[0];

    // Si es comercial, verificar que el catalogo está asignado a él
    if (isEffectiveSales(req)) {
      const a = await pool.query(
        'SELECT 1 FROM catalog_assignments WHERE user_id = $1 AND catalog_id = $2',
        [userId, catalogId]
      );
      if (a.rows.length === 0) {
        return { error: 'No tienes acceso a este catalogo', status: 403 };
      }
    }

    // Cargar laminas (igual que GET /api/catalogs/:id)
    let sheetsRows;
    if (cat.tipo === 'express') {
      const r = await pool.query(`
        SELECT s.*, es.orden AS orden, es.id AS express_sheet_id
        FROM express_sheets es
        JOIN sheets s ON s.id = es.sheet_id
        WHERE es.express_catalog_id = $1 AND s.oculta = FALSE
        ORDER BY es.orden, es.id
      `, [catalogId]);
      sheetsRows = r.rows;
    } else {
      const r = await pool.query(
        'SELECT * FROM sheets WHERE catalog_id = $1 AND oculta = FALSE ORDER BY orden, id',
        [catalogId]
      );
      sheetsRows = r.rows;
    }
    // Enriquecer cada lámina con sus categorías (si las tiene)
    if (sheetsRows.length > 0) {
      const sheetIds = sheetsRows.map((s: any) => s.id);
      const catsR = await pool.query(`
        SELECT sc.sheet_id, c.id, c.nombre, c.color
        FROM sheet_categorias sc
        INNER JOIN categorias c ON c.id = sc.categoria_id
        WHERE sc.sheet_id = ANY($1::int[])
        ORDER BY c.orden ASC, c.nombre ASC
      `, [sheetIds]);
      const catsBySheet: { [key: number]: any[] } = {};
      for (const row of catsR.rows) {
        if (!catsBySheet[row.sheet_id]) catsBySheet[row.sheet_id] = [];
        catsBySheet[row.sheet_id].push({ id: row.id, nombre: row.nombre, color: row.color });
      }
      for (const s of sheetsRows) {
        s.categorias = catsBySheet[s.id] || [];
      }
    }
    return { catalog: cat, sheets: sheetsRows };
  } catch (e) {
    return { error: (e as Error).message, status: 500 };
  }
}

// Helper: dado un sheet, devuelve el path local en disco de su imagen.
// Las imagenes se guardan en UPLOADS_DIR (/app/data/uploads por defecto)
function getSheetImagePath(sheet: any): string {
  const uploadsDir = process.env.UPLOADS_DIR || '/app/data/uploads';
  // sheet.imagen_path puede venir como "/uploads/abc.jpg" o "abc.jpg"
  let rel = sheet.imagen_path || '';
  if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
  else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
  const path = require('path');
  return path.join(uploadsDir, rel);
}

// Sanitizar nombre de fichero (quitar caracteres no validos)
function nombreFicheroSeguro(s: string): string {
  return String(s || 'catalogo')
    .replace(/[\/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, '_')
    .substring(0, 60);
}

// J/E: Generar PDF del catálogo a un stream cualquiera (res HTTP o fichero).
// Devuelve una promesa que resuelve cuando el PDF está completo.
// calidad: 'alta' = original sin compresión; 'pequena' = redimensionado a 1200px lado largo y JPEG 80% (apto WhatsApp/email)
// 'whatsapp' = más ligera aún (900 px, JPEG 60): el canal oficial de WhatsApp (Twilio) admite 20 MB por archivo y el
// maestro en 'pequena' pesa 37 MB. Medido 28-oct sobre 24 láminas reales: ~49 KB/lámina → maestro ≈ 16 MB, y los
// textos pequeños (CN, EAN, P.V.L.) se siguen leyendo.
async function generarPdfCatalogoStream(catalog: any, sheets: any[], destStream: any, calidad: 'alta' | 'pequena' | 'whatsapp' = 'alta', onProgress?: (hechas: number) => void, verPruebaEtiqueta = false): Promise<void> {
  const fs = require('fs');
  const sharp = require('sharp');
  const path = require('path');
  // LÁMINA A LÁMINA, ENVIANDO DESDE EL PRIMER SEGUNDO. Antes, en calidad pequeña, se
  // reducían y medían TODAS las imágenes y solo después salía el primer byte: con el
  // catálogo maestro (342 láminas) eran 50,6 s en silencio, rozando el corte de ~60 s del
  // proxy de Railway, y la descarga moría sin aviso ("no veo esa descarga"; con Essity, 15
  // láminas, 2 s, sí funcionaba — Fernando, 15-oct-2026, aviso #33). Ahora cada lámina se
  // reduce, se mide y se pinta en su página, y el PDF va saliendo mientras se hace.
  let tempDir = '';
  const reducida = calidad !== 'alta';
  const [ladoPx, jpegQ] = calidad === 'whatsapp' ? [900, 60] : [1200, 80];
  if (reducida) {
    const os = require('os');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-low-'));
  }
  const limpiarTemp = () => {
    if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {} }
  };

  const PDFDocumentLib = require('pdfkit');
  const doc = new PDFDocumentLib({ size: 'A4', margin: 0, autoFirstPage: false });
  const terminado = new Promise<void>((resolve, reject) => {
    destStream.on('finish', () => resolve());
    // 'close' sin 'finish' = el usuario canceló o cerró la app: no esperar para siempre.
    destStream.on('close', () => resolve());
    destStream.on('error', (e: any) => reject(e));
    doc.on('error', (e: any) => reject(e));
  });
  doc.pipe(destStream);
  try {
    // Página de portada
    doc.addPage({ size: 'A4', margin: 50 });
    doc.fontSize(22).fillColor('#cc007a').text('LOMHIFAR', { align: 'center' });
    doc.fontSize(10).fillColor('#666').text('Distribución de productos parafarmacéuticos', { align: 'center' });
    doc.moveDown(2);
    doc.fontSize(20).fillColor('#000').text(catalog.name, { align: 'center' });
    if (catalog.description) {
      doc.moveDown(0.5);
      doc.fontSize(11).fillColor('#666').text(catalog.description, { align: 'center' });
    }
    doc.moveDown(2);
    doc.fontSize(10).fillColor('#666').text(
      `Versión ${catalog.version || 1} · ${sheets.length} láminas`,
      { align: 'center' }
    );
    doc.fontSize(9).fillColor('#999').text(
      `Generado: ${new Date().toLocaleString('es-ES')}${reducida ? ' · Calidad reducida' : ''}`,
      { align: 'center' }
    );

    // Cada lámina en una página, ajustada al tamaño
    let _pdfHechas = 0;
    for (const sheet of sheets) {
      if (destStream.destroyed) break;   // descarga cancelada: no seguir reduciendo imágenes para nadie
      if (onProgress) { try { onProgress(++_pdfHechas); } catch (_) {} }
      const original = getSheetImagePath(sheet);
      if (!fs.existsSync(original)) {
        console.warn('[PDF] Imagen no encontrada: ' + original);
        continue;
      }
      let imgPath = original;
      if (reducida) {
        try {
          const outPath = path.join(tempDir, `s${sheet.id}.jpg`);
          // flatten ANTES de pasar a JPEG: el JPEG no tiene transparencia y los PNG con zonas
          // transparentes salían con esas zonas NEGRAS en el PDF pequeño (Fernando, 11 sep 2026,
          // "se siguen creando PDF con fondos negros").
          await sharp(original)
            .resize(ladoPx, ladoPx, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: jpegQ, mozjpeg: true })
            .toFile(outPath);
          imgPath = outPath;
        } catch (e: any) {
          console.warn('[PDF-pequena] Fallo redimensionando lámina ' + sheet.id + ':', e.message);
        }
      }
      // MEDIDAS REALES DE LA LÁMINA: la HOJA toma su forma y la lámina ocupa la página
      // entera (antes, A4 apaisado fijo con media hoja en blanco — Fernando, 2 sep 2026).
      let md: { w: number; h: number } | null = null;
      try {
        const m = await sharp(imgPath).metadata();
        if (m.width && m.height) md = { w: m.width, h: m.height };
      } catch (e: any) {
        console.warn('[PDF] No se pudo medir la lámina ' + sheet.id + ':', e.message);
      }
      try {
        // UNA LAMINA = UNA HOJA ENTERA. La pagina se crea con la MISMA proporcion que la
        // lamina y la imagen se pinta de borde a borde (0,0), asi no sobra ni un milimetro.
        // El lado LARGO se fija en 842 pt (el alto de un A4), de modo que al imprimir sale
        // del mismo tamano que un A4 normal. Es el mismo criterio que ya usaba el PDF del
        // visor (_escribirPdfHoy). Sin cabecera: no cabe si la lamina ocupa toda la hoja.
        const LARGO = 842;                       // lado mayor de la hoja, en puntos (alto A4)
        let pageW = 595, pageH = LARGO;          // por defecto A4 vertical si no pudimos medir
        if (md && md.w > 0 && md.h > 0) {
          if (md.h >= md.w) { pageH = LARGO; pageW = LARGO * md.w / md.h; }  // lamina vertical
          else { pageW = LARGO; pageH = LARGO * md.h / md.w; }               // lamina apaisada
        }
        doc.addPage({ size: [pageW, pageH], margin: 0 });
        doc.image(imgPath, 0, 0, { width: pageW, height: pageH });
        // v348: la ETIQUETA NUEVA encima, si el catálogo la tiene activa (o el admin la prueba).
        try {
          const E = await _etiquetaPdfSiToca(Number(sheet.id), verPruebaEtiqueta);
          if (E) _pintarEtiquetaPdf(doc, E, pageW, pageH);
        } catch (e: any) { console.warn('[PDF] Etiqueta de la lámina ' + sheet.id + ':', e.message); }
      } catch (err) {
        console.error('[PDF] Error añadiendo lámina ' + sheet.id + ':', (err as Error).message);
      }
      // pdfkit ya ha leído la imagen al pintarla: el temporal sobra (el disco no acumula 342).
      if (imgPath !== original) { try { fs.unlinkSync(imgPath); } catch (_) {} }
    }
    doc.end();
  } catch (e) {
    terminado.catch(() => {});
    try { doc.end(); } catch (_) {}
    limpiarTemp();
    throw e;
  }
  await terminado;
  limpiarTemp();
}

// J/E: Generar ZIP del catálogo a un stream cualquiera (res HTTP o fichero).
async function generarZipCatalogoStream(catalog: any, sheets: any[], destStream: any, onProgress?: (hechas: number) => void): Promise<void> {
  const fs = require('fs');
  const path = require('path');
  const archiver = require('archiver');
  return new Promise(async (resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    // 'entry' salta cuando archiver termina de meter cada fichero en el zip: avance REAL.
    // Descontamos los 2 ficheros de metadatos (manifiesto + README) para contar láminas.
    let _zipHechas = 0;
    if (onProgress) {
      archive.on('entry', () => { _zipHechas++; if (_zipHechas > 2) { try { onProgress(_zipHechas - 2); } catch (_) {} } });
    }
    archive.on('error', (err: any) => {
      console.error('[ZIP] Error:', err.message);
      reject(err);
    });
    destStream.on('finish', () => resolve());
    destStream.on('error', (e: any) => reject(e));
    archive.pipe(destStream);

    // Manifest
    const manifest: any = {
      catalogo: {
        id: catalog.id,
        nombre: catalog.name,
        descripcion: catalog.description,
        version: catalog.version,
        tipo: catalog.tipo,
        fecha_descarga: new Date().toISOString(),
        total_laminas: sheets.length
      },
      laminas: sheets.map((s: any) => ({
        orden: s.orden,
        titulo: s.titulo,
        notas: s.notas,
        tags: s.tags,
        fichero: `laminas/${String(s.orden || 0).padStart(3, '0')}${path.extname(s.imagen_path || '.jpg')}`
      }))
    };
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifiesto.json' });

    // README
    const readme = `CATALOGO: ${catalog.name}
Versión: ${catalog.version || 1}
Tipo: ${catalog.tipo}
Total láminas: ${sheets.length}
Fecha de descarga: ${new Date().toLocaleString('es-ES')}

CONTENIDO DEL ZIP:
- /laminas/      Las imágenes originales en alta resolución, numeradas en orden.
- manifiesto.json  Metadatos del catálogo (títulos, notas, tags).
- README.txt     Este archivo.

Generado por CatalogPRO v2 — LOMHIFAR S.L.
`;
    archive.append(readme, { name: 'README.txt' });

    // Láminas
    for (const sheet of sheets) {
      const imgPath = getSheetImagePath(sheet);
      if (!fs.existsSync(imgPath)) {
        console.warn('[ZIP] Imagen no encontrada: ' + imgPath);
        continue;
      }
      const ext = path.extname(sheet.imagen_path || '.jpg');
      const nombreEnZip = `laminas/${String(sheet.orden || 0).padStart(3, '0')}${ext}`;
      archive.file(imgPath, { name: nombreEnZip });
    }
    await archive.finalize();
  });
}

// GET descargar catalogo como PDF (todas las laminas en orden)
app.get('/api/catalogs/:id/download-pdf', verifyTokenDescarga, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const { catalog, sheets } = acceso;
    if (sheets.length === 0) {
      res.status(400).json({ success: false, error: 'Este catálogo no tiene láminas' });
      return;
    }
    const calidad = (req.query.calidad === 'pequena' || req.query.calidad === 'whatsapp') ? req.query.calidad : 'alta';
    const sufijo = calidad === 'pequena' ? '_pequeno' : calidad === 'whatsapp' ? '_whatsapp' : '';
    // PDF POR ZONA: el respaldo en papel no filtra solo. Si el comercial lleva dos
    // zonas y le damos el catalogo entero, el PDF se convierte justo en el agujero
    // por el que puede ofrecer en Aragon algo que solo se vende en Navarra.
    let laminas = sheets;
    let sufZona = '';
    const zonaId = Number(req.query.zona_id) || 0;
    if (zonaId) {
      const z = await pool.query(`SELECT nombre FROM zonas_venta WHERE id=$1`, [zonaId]);
      if (z.rows.length) {
        const veto = new Set((await laminasRestringidasEnZona(zonaId)).map(Number));
        laminas = sheets.filter((s: any) => !veto.has(Number(s.id)));
        sufZona = '_' + nombreFicheroSeguro(z.rows[0].nombre);
      }
    }
    if (!laminas.length) { res.status(400).json({ success: false, error: 'No queda ninguna lámina para esa zona' }); return; }
    // Al comercial, el fichero con la fecha del último cambio ("…_actualizado_2026-09-11"),
    // no "_v1": su Express nunca sube de versión y parecía siempre el mismo PDF. El admin,
    // como siempre (con la versión, que es con lo que él trabaja).
    const nombrePdf = req.user?.role === 'admin'
      ? `${nombreFicheroSeguro(catalog.name)}_v${catalog.version || 1}`
      : nombreFicheroSeguro(nombreConFechaActualizado(catalog.name, await fechaActualizadoCatalogo(catalog.id)));
    const filename = `${nombrePdf}${sufZona}${sufijo}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // Cabeceras YA: el navegador abre la descarga al instante (y el proxy ve respuesta),
    // aunque el PDF de un catálogo grande tarde casi un minuto en completarse.
    res.flushHeaders();
    await generarPdfCatalogoStream(catalog, laminas, res, calidad, undefined, _verPruebaEtiqueta(req));
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: (e as Error).message });
    }
  }
});

// ENVIAR EL CATÁLOGO AL WHATSAPP DEL COMERCIAL (28-oct-2026, Fernando: "que le llegue a su WhatsApp y él lo
// reenvíe a los clientes; no liarla"). CatalogPro va en la tablet y WhatsApp en el móvil, así que el PDF (calidad
// 'whatsapp', < 20 MB: el límite del canal oficial) se le manda a SU WhatsApp y desde ahí lo reenvía. Aquí se genera
// y se deja 'listo'; el envío lo hace el Vendedor IA, que tiene el canal oficial (ver tabla envios_whatsapp).
app.post('/api/catalogs/:id/enviar-whatsapp', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const uid = effectiveUserId(req);
    const u = (await pool.query('SELECT id, name, whatsapp FROM users WHERE id=$1', [uid])).rows[0];
    const movil = String(u?.whatsapp || '').replace(/\D/g, '').replace(/^34(?=\d{9}$)/, '');
    if (!/^[67]\d{8}$/.test(movil)) {
      res.status(400).json({ success: false, error: 'No tengo tu móvil de WhatsApp. Pídele a Fernando que lo ponga en tu ficha de usuario y vuelve a probar.' });
      return;
    }
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const { catalog, sheets } = acceso;
    if (!sheets.length) { res.status(400).json({ success: false, error: 'Este catálogo no tiene láminas' }); return; }
    // Doble toque (o impaciencia): si ya hay uno de este catálogo en marcha, no se genera otro.
    const ya = await pool.query(
      `SELECT id, estado FROM envios_whatsapp WHERE user_id=$1 AND catalog_id=$2 AND estado IN ('preparando','listo','enviando')
         AND created_at > NOW() - INTERVAL '15 minutes' ORDER BY id DESC LIMIT 1`, [uid, id]);
    if (ya.rows.length) { res.json({ success: true, id: ya.rows[0].id, estado: ya.rows[0].estado, movil, repetido: true }); return; }
    const nombreCat = nombreConFechaActualizado(catalog.name, await fechaActualizadoCatalogo(catalog.id));
    const envioId = (await pool.query(
      `INSERT INTO envios_whatsapp (user_id, comercial, movil, catalog_id, catalogo) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [uid, u.name, movil, id, nombreCat])).rows[0].id;
    res.json({ success: true, id: envioId, estado: 'preparando', movil });
    // En segundo plano (el maestro tarda ~40 s). Ruta con carpeta aleatoria: el enlace no se puede adivinar, y el
    // nombre del fichero es el que verá el cliente en WhatsApp.
    (async () => {
      try {
        const dirRel = 'envios/' + require('crypto').randomBytes(16).toString('hex');
        fs.mkdirSync(path.join(UPLOADS_DIR, dirRel), { recursive: true });
        const fname = nombreFicheroSeguro(nombreCat) + '.pdf';
        const abs = path.join(UPLOADS_DIR, dirRel, fname);
        await generarPdfCatalogoStream(catalog, sheets, fs.createWriteStream(abs), 'whatsapp');
        const bytes = fs.statSync(abs).size;
        if (bytes > 19.5 * 1048576) throw new Error(`El PDF pesa ${(bytes / 1048576).toFixed(1)} MB y por WhatsApp solo caben 20 MB`);
        await pool.query(`UPDATE envios_whatsapp SET estado='listo', ruta=$2, bytes=$3, listo_at=NOW() WHERE id=$1`, [envioId, dirRel + '/' + fname, bytes]);
      } catch (e) {
        console.error('[enviar-whatsapp] envío ' + envioId + ':', (e as Error).message);
        await pool.query(`UPDATE envios_whatsapp SET estado='error', error=$2 WHERE id=$1`, [envioId, (e as Error).message]).catch(() => { /* nada */ });
      }
    })();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ success: false, error: (e as Error).message });
  }
});
// Estado de un envío (la tablet pregunta hasta que pasa a 'enviado' o 'error').
app.get('/api/envios-whatsapp/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('SELECT id, user_id, estado, error, catalogo, movil, bytes FROM envios_whatsapp WHERE id=$1', [Number(req.params.id)]);
    const e = r.rows[0];
    if (!e || (e.user_id !== effectiveUserId(req) && req.user?.role !== 'admin')) { res.status(404).json({ success: false, error: 'No existe' }); return; }
    res.json({ success: true, envio: e });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// PDF PÚBLICO DE LOS CATÁLOGOS QUE EL VENDEDOR IA MANDA A LOS CLIENTES (ver tabla catalogos_pdf_publico).
// 24 = «REGALOS PROMOCIONALES NAVIDAD 2026» (Iker lo manda solo); 4 = «CATALOGO LOMHIFAR» general (solo con autorización de
// Fernando, 24-nov: lo envía Claude a mano). Para añadir otro: su id aquí (y la herramienta en el Vendedor IA).
const CATALOGOS_PDF_PUBLICO = [24, 4];
let _pdfPublicoEnMarcha = false;
async function refrescarPdfsPublicos(): Promise<void> {
  if (_pdfPublicoEnMarcha) return;
  _pdfPublicoEnMarcha = true;
  try {
    for (const id of CATALOGOS_PDF_PUBLICO) {
      try {
        const acceso = await cargarCatalogoConAcceso(id, { user: { id: 1, role: 'admin' } } as any);
        if (!acceso || 'error' in acceso || !acceso.sheets.length) continue;
        const { catalog, sheets } = acceso;
        const fecha = await fechaActualizadoCatalogo(id);
        const firma = JSON.stringify([catalog.name, fecha, sheets.map((s: any) => [s.id, s.orden, s.imagen_path, s.updated_at])]);
        const prev = (await pool.query('SELECT ruta, firma FROM catalogos_pdf_publico WHERE catalog_id=$1', [id])).rows[0];
        if (prev && prev.firma === firma && prev.ruta && fs.existsSync(path.join(UPLOADS_DIR, prev.ruta))) continue;
        const nombreCat = nombreConFechaActualizado(catalog.name, fecha);
        const dirRel = 'publicos/' + require('crypto').randomBytes(16).toString('hex');
        fs.mkdirSync(path.join(UPLOADS_DIR, dirRel), { recursive: true });
        const fname = nombreFicheroSeguro(nombreCat) + '.pdf';
        const abs = path.join(UPLOADS_DIR, dirRel, fname);
        await generarPdfCatalogoStream(catalog, sheets, fs.createWriteStream(abs), 'whatsapp');
        const bytes = fs.statSync(abs).size;
        if (bytes > 19.5 * 1048576) { fs.rmSync(path.join(UPLOADS_DIR, dirRel), { recursive: true, force: true }); throw new Error(`pesa ${(bytes / 1048576).toFixed(1)} MB (WhatsApp admite 20)`); }
        await pool.query(`INSERT INTO catalogos_pdf_publico (catalog_id, nombre, ruta, bytes, laminas, firma, generado_at) VALUES ($1,$2,$3,$4,$5,$6,NOW())
          ON CONFLICT (catalog_id) DO UPDATE SET nombre=$2, ruta=$3, bytes=$4, laminas=$5, firma=$6, generado_at=NOW()`, [id, nombreCat, dirRel + '/' + fname, bytes, sheets.length, firma]);
        // El PDF anterior se borra un rato después (por si se está enviando justo ahora).
        if (prev?.ruta) { const viejo = path.join(UPLOADS_DIR, path.dirname(prev.ruta)); setTimeout(() => { try { fs.rmSync(viejo, { recursive: true, force: true }); } catch { /* nada */ } }, 30 * 60 * 1000).unref(); }
        console.log(`[pdf-publico] catálogo ${id}: ${sheets.length} láminas, ${(bytes / 1048576).toFixed(1)} MB → ${dirRel}`);
      } catch (e) { console.error('[pdf-publico] catálogo ' + id + ':', (e as Error).message); }
    }
  } finally { _pdfPublicoEnMarcha = false; }
}
setTimeout(() => { refrescarPdfsPublicos().catch(() => {}); }, 90 * 1000).unref();
setInterval(() => { refrescarPdfsPublicos().catch(() => {}); }, 30 * 60 * 1000).unref();
// Limpieza: los PDF enviados se borran a los 3 días (cada uno pesa ~16 MB en el volumen).
setInterval(() => {
  try {
    const base = path.join(UPLOADS_DIR, 'envios');
    if (!fs.existsSync(base)) return;
    const limite = Date.now() - 3 * 24 * 3600 * 1000;
    for (const d of fs.readdirSync(base)) {
      const abs = path.join(base, d);
      if (fs.statSync(abs).mtimeMs < limite) fs.rmSync(abs, { recursive: true, force: true });
    }
  } catch (e) { console.warn('[envios-whatsapp] limpieza:', (e as Error).message); }
}, 6 * 3600 * 1000);

// GET descargar catalogo como ZIP
app.get('/api/catalogs/:id/download-zip', verifyTokenDescarga, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const { catalog, sheets } = acceso;
    if (sheets.length === 0) {
      res.status(400).json({ success: false, error: 'Este catálogo no tiene láminas' });
      return;
    }
    const filename = `${nombreFicheroSeguro(catalog.name)}_v${catalog.version || 1}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await generarZipCatalogoStream(catalog, sheets, res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: (e as Error).message });
    }
  }
});

// ============================================================================
// E - VERSIONES V1/V2/V3 CON HISTORIAL
// ============================================================================

// Helper: directorio donde se guardan los PDF/ZIP de versiones cerradas
function getVersionsDir(): string {
  const uploadsDir = process.env.UPLOADS_DIR || '/app/data/uploads';
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(uploadsDir, 'versions');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// "Firma" del contenido de un catálogo: si dos firmas coinciden, no ha cambiado nada
// relevante (láminas, orden, títulos, notas, tags, imagen). Sirve para no crear
// versiones idénticas o avisar de que se va a cerrar una copia igual.
function _firmaContenidoCatalogo(sheets: any[]): string {
  const norm = (sheets || [])
    .map((s: any) => ({
      id: s.id, orden: s.orden,
      titulo: s.titulo || '', notas: s.notas || '', tags: s.tags || '',
      imagen_path: s.imagen_path || ''
    }))
    .sort((a, b) => (a.orden - b.orden) || (a.id - b.id));
  return JSON.stringify(norm);
}
// Devuelve si el catálogo ha cambiado desde su última versión cerrada. Si no hay
// versiones cerradas, hay_versiones=false (y hay_cambios=true por convención).
async function _cambiosDesdeUltimaVersion(catalogId: number, sheets: any[]) {
  const ult = await pool.query(
    `SELECT id, version_number, published_at, snapshot_json
     FROM catalog_versions WHERE catalog_id=$1 ORDER BY version_number DESC LIMIT 1`, [catalogId]);
  if (!ult.rows.length) return { hay_versiones: false, hay_cambios: true, ultima: null };
  const row = ult.rows[0];
  let snap = row.snapshot_json;
  if (typeof snap === 'string') { try { snap = JSON.parse(snap); } catch { snap = {}; } }
  const firmaVieja = _firmaContenidoCatalogo(snap.sheets || []);
  const firmaNueva = _firmaContenidoCatalogo(sheets);
  return {
    hay_versiones: true,
    hay_cambios: firmaVieja !== firmaNueva,
    ultima: { version_number: row.version_number, published_at: row.published_at }
  };
}

// Jobs de "cerrar versión" en memoria: el cliente pide el estado y pinta la barra REAL
// (fase pdf/zip, lámina X de N). Se limpian solos a los 2 min de terminar.
type CloseVersionJob = {
  fase: 'pdf' | 'zip' | 'finalizando' | 'listo' | 'error';
  hechas: number; total: number; done: boolean;
  error: string | null;
  resultado: { version_cerrada: number; nueva_version: number } | null;
  catalog_id: number; t: number;
};
const closeVersionJobs = new Map<string, CloseVersionJob>();
function _limpiarCloseVersionJobs() {
  const ahora = Date.now();
  for (const [k, j] of closeVersionJobs) {
    if (j.done && (ahora - j.t) > 120000) closeVersionJobs.delete(k);
  }
}

// POST cerrar versión actual del catálogo (solo admin real). Devuelve un jobId al
// instante; el trabajo pesado (PDF + ZIP) corre en segundo plano informando del avance.
// Body: { notas_version: string } (opcional)
app.post('/api/catalogs/:id/close-version', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const notas = (req.body?.notas_version || '').toString().trim() || null;
    const userId = req.user?.id || null;
    const userName = req.user?.name || null;

    // Validación SÍNCRONA: los errores se devuelven de inmediato, antes de arrancar el job.
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const { catalog, sheets } = acceso;
    if (sheets.length === 0) {
      res.status(400).json({ success: false, error: 'No puedes cerrar versión de un catálogo vacío' });
      return;
    }
    const versionACerrar = catalog.version || 1;
    const yaCerrada = await pool.query(
      `SELECT id FROM catalog_versions WHERE catalog_id = $1 AND version_number = $2`,
      [id, versionACerrar]);
    if (yaCerrada.rows.length > 0) {
      res.status(400).json({ success: false, error: `La versión ${versionACerrar} ya está cerrada. Sigue editando el catálogo y vuelve a cerrar.` });
      return;
    }

    // Crear el job y responder ya con su id.
    _limpiarCloseVersionJobs();
    const jobId = `cv_${id}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const job: CloseVersionJob = {
      fase: 'pdf', hechas: 0, total: sheets.length, done: false,
      error: null, resultado: null, catalog_id: id, t: Date.now()
    };
    closeVersionJobs.set(jobId, job);
    res.json({ success: true, jobId, total: sheets.length });

    // ---- TRABAJO PESADO EN SEGUNDO PLANO (no bloquea la respuesta) ----
    (async () => {
      const fs = require('fs');
      const path = require('path');
      try {
        const versionsDir = getVersionsDir();
        const baseName = `${nombreFicheroSeguro(catalog.name)}_v${versionACerrar}_${Date.now()}`;
        const pdfFile = path.join(versionsDir, baseName + '.pdf');
        const zipFile = path.join(versionsDir, baseName + '.zip');
        const snapshot = {
          version: versionACerrar, fecha_cierre: new Date().toISOString(),
          catalog: { id: catalog.id, name: catalog.name, description: catalog.description, tipo: catalog.tipo },
          sheets: sheets.map((s: any) => ({ id: s.id, orden: s.orden, titulo: s.titulo, notas: s.notas, tags: s.tags, imagen_path: s.imagen_path }))
        };

        // Fase PDF
        job.fase = 'pdf'; job.hechas = 0;
        let pdfSize = 0;
        await generarPdfCatalogoStream(catalog, sheets, fs.createWriteStream(pdfFile), 'alta', (h) => { job.hechas = h; });
        pdfSize = fs.statSync(pdfFile).size;

        // Fase ZIP
        job.fase = 'zip'; job.hechas = 0;
        let zipSize = 0;
        try {
          await generarZipCatalogoStream(catalog, sheets, fs.createWriteStream(zipFile), (h) => { job.hechas = h; });
          zipSize = fs.statSync(zipFile).size;
        } catch (errZip) {
          console.error('[E] Error generando ZIP:', errZip); // no bloqueante
        }

        // Fase finalizando: registro + versión + avisos
        job.fase = 'finalizando'; job.hechas = job.total;
        // ¿Es idéntica a la última versión cerrada? (se marca para distinguirla).
        let sinCambios = false;
        try {
          const cmp = await _cambiosDesdeUltimaVersion(id, sheets);
          sinCambios = cmp.hay_versiones && !cmp.hay_cambios;
        } catch (_) { /* si falla la comparación, no marcamos nada */ }
        await pool.query(
          `INSERT INTO catalog_versions (catalog_id, version_number, snapshot_json, notas_version,
             published_by, pdf_path, zip_path, pdf_size_bytes, zip_size_bytes, total_laminas, status, sin_cambios)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, versionACerrar, JSON.stringify(snapshot), notas, userId, pdfFile,
           zipSize > 0 ? zipFile : null, pdfSize, zipSize > 0 ? zipSize : null, sheets.length, 'ok', sinCambios]);
        avisarAdministracionDeVersion(id, versionACerrar, notas, userName).catch(() => {});
        await pool.query(`UPDATE catalogs SET version = $1, updated_at = NOW() WHERE id = $2`, [versionACerrar + 1, id]);
        notificarComercialesNuevaVersion(id, versionACerrar, sheets.length, userId)
          .catch((e: any) => console.error('[notif] Error disparando notificación:', e.message));

        job.fase = 'listo'; job.done = true; job.t = Date.now();
        job.resultado = { version_cerrada: versionACerrar, nueva_version: versionACerrar + 1 };
      } catch (err) {
        console.error('[E] Error cerrando versión:', err);
        job.fase = 'error'; job.done = true; job.t = Date.now();
        job.error = (err as Error).message || 'Error al cerrar la versión';
      }
    })();
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ¿Ha cambiado el catálogo desde su última versión cerrada? (para avisar en el modal).
app.get('/api/catalogs/:id/cambios-desde-ultima', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const cmp = await _cambiosDesdeUltimaVersion(id, (acceso as any).sheets);
    res.json({ success: true, ...cmp });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Estado de un job de cerrar versión (para pintar la barra de progreso real).
app.get('/api/close-version-status/:jobId', verifyToken, requireRealAdmin, (req: AuthRequest, res: Response) => {
  const job = closeVersionJobs.get(req.params.jobId);
  if (!job) { res.status(404).json({ success: false, error: 'Job no encontrado (puede haber caducado)' }); return; }
  res.json({
    success: true, fase: job.fase, hechas: job.hechas, total: job.total,
    done: job.done, error: job.error, resultado: job.resultado
  });
});

// ARCHIVO DE CATÁLOGOS: vista global de todos los catálogos (maestros y express)
// con sus versiones cerradas. Solo admin real. Solo lectura.
app.get('/api/archivo', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    // Todos los catálogos con su nº de láminas vivas y el maestro padre (si express).
    const cats = await pool.query(`
      SELECT c.id, c.name, c.tipo, c.version, c.estado, c.parent_id, c.created_at, c.updated_at,
        (SELECT name FROM catalogs cp WHERE cp.id = c.parent_id) AS parent_name,
        CASE
          WHEN c.tipo = 'express' THEN (SELECT COUNT(*)::int FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id WHERE es.express_catalog_id = c.id AND s.oculta = FALSE)
          ELSE (SELECT COUNT(*)::int FROM sheets WHERE catalog_id = c.id AND oculta = FALSE)
        END AS sheet_count
      FROM catalogs c
      ORDER BY c.tipo, c.name
    `);
    // Comerciales asignados a cada catálogo (para agrupar los express por comercial).
    const asig = await pool.query(`
      SELECT ca.catalog_id, u.name AS comercial_nombre, u.id AS comercial_id
      FROM catalog_assignments ca JOIN users u ON u.id = ca.user_id
      ORDER BY u.name
    `);
    const asigPorCat: Record<number, any[]> = {};
    for (const a of asig.rows) {
      (asigPorCat[a.catalog_id] = asigPorCat[a.catalog_id] || []).push({ id: a.comercial_id, nombre: a.comercial_nombre });
    }
    // Todas las versiones cerradas, de todos los catálogos, de una vez.
    const vers = await pool.query(`
      SELECT cv.id, cv.catalog_id, cv.version_number, cv.notas_version, cv.published_at,
             cv.pdf_path IS NOT NULL AS tiene_pdf, cv.zip_path IS NOT NULL AS tiene_zip,
             cv.pdf_size_bytes, cv.zip_size_bytes, cv.total_laminas, cv.status, cv.sin_cambios,
             u.name AS published_by_name
      FROM catalog_versions cv
      LEFT JOIN users u ON u.id = cv.published_by
      ORDER BY cv.version_number DESC
    `);
    const versPorCat: Record<number, any[]> = {};
    for (const v of vers.rows) {
      (versPorCat[v.catalog_id] = versPorCat[v.catalog_id] || []).push(v);
    }
    const maestros: any[] = [], express: any[] = [];
    for (const c of cats.rows) {
      const item = {
        ...c,
        comerciales: asigPorCat[c.id] || [],
        versiones: versPorCat[c.id] || [],
        num_versiones: (versPorCat[c.id] || []).length
      };
      if (c.tipo === 'express') express.push(item); else maestros.push(item);
    }
    res.json({ success: true, maestros, express });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ARCHIVO: RECUPERAR una lámina borrada del maestro desde el ZIP de una versión.
// Saca su imagen del ZIP guardado y la vuelve a crear en el maestro (nueva lámina).
app.post('/api/catalog-versions/:vid/recuperar-lamina', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const vid = Number(req.params.vid);
    const orden = Number(req.body.orden);
    if (!Number.isFinite(orden)) { res.status(400).json({ success: false, error: 'Falta el número (orden) de la lámina' }); return; }
    const vr = await pool.query(
      `SELECT cv.zip_path, cv.snapshot_json, c.id AS catalog_id, c.tipo, c.parent_id, c.name AS catalog_name
       FROM catalog_versions cv JOIN catalogs c ON c.id = cv.catalog_id WHERE cv.id=$1`, [vid]);
    if (!vr.rows.length) { res.status(404).json({ success: false, error: 'Versión no encontrada' }); return; }
    const row = vr.rows[0];
    if (!row.zip_path) { res.status(400).json({ success: false, error: 'Esta versión no tiene ZIP guardado, no se puede recuperar la imagen.' }); return; }
    // Maestro destino: si la versión es de un express, la lámina se recrea en su maestro padre.
    const targetCatalog = (row.tipo === 'express') ? row.parent_id : row.catalog_id;
    if (!targetCatalog) { res.status(400).json({ success: false, error: 'No se pudo determinar el maestro de destino.' }); return; }
    let snap = row.snapshot_json;
    if (typeof snap === 'string') { try { snap = JSON.parse(snap); } catch { snap = {}; } }
    const snapSheet = (snap.sheets || []).find((s: any) => Number(s.orden) === orden);
    if (!snapSheet) { res.status(404).json({ success: false, error: 'Esa lámina no está en esta versión' }); return; }

    const fs = require('fs');
    const path = require('path');
    if (!fs.existsSync(row.zip_path)) { res.status(410).json({ success: false, error: 'El ZIP de esta versión ya no está en el servidor.' }); return; }
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(row.zip_path);
    const padded = String(orden).padStart(3, '0');
    const extPref = path.extname(snapSheet.imagen_path || '.jpg') || '.jpg';
    // Buscar la entrada laminas/003.png (o la extensión que sea).
    let entry = zip.getEntry('laminas/' + padded + extPref);
    if (!entry) entry = zip.getEntries().find((e: any) => e.entryName.startsWith('laminas/' + padded + '.'));
    if (!entry) { res.status(404).json({ success: false, error: 'No se encontró la imagen de esa lámina dentro del ZIP.' }); return; }
    const buf = entry.getData();
    const ext = path.extname(entry.entryName) || extPref;
    const filename = `${Date.now()}_recuperada_${padded}${ext}`;
    const absPath = path.join(UPLOADS_DIR, filename);
    fs.writeFileSync(absPath, buf);
    const imagenPath = '/uploads/' + filename;
    await prepararImagenLamina(absPath);
    const miniaturaPath = await generarMiniatura(absPath, filename);
    // Se añade al final del maestro (orden max+1) para no pisar lo que haya ahora.
    const maxR = await pool.query('SELECT COALESCE(MAX(orden),0) AS m FROM sheets WHERE catalog_id=$1', [targetCatalog]);
    const nuevoOrden = Number(maxR.rows[0].m) + 1;
    const ins = await pool.query(
      `INSERT INTO sheets (catalog_id, orden, titulo, notas, imagen_path, miniatura_path, tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [targetCatalog, nuevoOrden, (snapSheet.titulo || 'Lámina recuperada'), (snapSheet.notas || ''), imagenPath, miniaturaPath, (snapSheet.tags || '')]);
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id=$1', [targetCatalog]);
    await logSheetChange('created', ins.rows[0].id, targetCatalog, ins.rows[0].titulo,
      { recuperada_de_version: vid, orden_original: orden }, { id: req.user?.id, name: req.user?.name });
    await repartirLaminaNueva(ins.rows[0].id);   // vuelve también a los comerciales
    res.json({ success: true, sheet: ins.rows[0], target_catalog_id: targetCatalog });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ARCHIVO: RESTAURAR un Express a una versión pasada. Repone la lista y el orden de
// láminas del snapshot (solo las que sigan existiendo en el maestro). No toca el maestro.
// Consejo: cerrar antes la versión actual (lo hace el frontend) para no perder lo de ahora.
app.post('/api/catalogs/:id/restaurar-version/:vid', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const catId = Number(req.params.id);
    const vid = Number(req.params.vid);
    const cat = await client.query(`SELECT tipo FROM catalogs WHERE id=$1`, [catId]);
    if (!cat.rows.length || cat.rows[0].tipo !== 'express') {
      res.status(400).json({ success: false, error: 'De momento solo se pueden restaurar catálogos Express' });
      return;
    }
    const v = await client.query(`SELECT snapshot_json FROM catalog_versions WHERE id=$1 AND catalog_id=$2`, [vid, catId]);
    if (!v.rows.length) { res.status(404).json({ success: false, error: 'Esa versión no es de este catálogo' }); return; }
    let snap = v.rows[0].snapshot_json;
    if (typeof snap === 'string') { try { snap = JSON.parse(snap); } catch { snap = {}; } }
    const snapSheets = (snap && Array.isArray(snap.sheets)) ? snap.sheets : [];
    if (!snapSheets.length) { res.status(400).json({ success: false, error: 'Esa versión no tiene láminas guardadas' }); return; }
    await client.query('BEGIN');
    await client.query(`DELETE FROM express_sheets WHERE express_catalog_id=$1`, [catId]);
    let restauradas = 0, omitidas = 0;
    let orden = 1;
    for (const s of snapSheets) {
      // Solo si la lámina sigue existiendo en el maestro (si se borró, no se puede reponer aquí).
      const existe = await client.query(`SELECT 1 FROM sheets WHERE id=$1`, [s.id]);
      if (!existe.rows.length) { omitidas++; continue; }
      await client.query(
        `INSERT INTO express_sheets (express_catalog_id, sheet_id, orden) VALUES ($1,$2,$3)
         ON CONFLICT (express_catalog_id, sheet_id) DO NOTHING`, [catId, s.id, orden]);
      orden++; restauradas++;
    }
    await client.query('UPDATE catalogs SET updated_at = NOW() WHERE id=$1', [catId]);
    await client.query('COMMIT');
    res.json({ success: true, restauradas, omitidas });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// ARCHIVO: ver una versión POR DENTRO — devuelve las láminas tal como estaban al
// cerrarla (desde el snapshot). Solo admin real.
app.get('/api/catalog-versions/:id/sheets', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const vid = Number(req.params.id);
    const r = await pool.query(
      `SELECT cv.id, cv.version_number, cv.published_at, cv.notas_version, cv.snapshot_json,
              c.name AS catalog_name, c.tipo AS catalog_tipo, cv.catalog_id
       FROM catalog_versions cv JOIN catalogs c ON c.id = cv.catalog_id
       WHERE cv.id = $1`, [vid]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Versión no encontrada' }); return; }
    const row = r.rows[0];
    let snap = row.snapshot_json;
    if (typeof snap === 'string') { try { snap = JSON.parse(snap); } catch { snap = {}; } }
    const sheets = (snap && Array.isArray(snap.sheets)) ? snap.sheets : [];
    res.json({
      success: true,
      version: { id: row.id, version_number: row.version_number, published_at: row.published_at, notas_version: row.notas_version },
      catalog: { id: row.catalog_id, name: row.catalog_name, tipo: row.catalog_tipo },
      sheets
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ARCHIVO: buscar una lámina en TODAS las versiones guardadas (por título o tag).
// Útil para "¿en qué versión estaba esa lámina que borré?". Solo admin real.
app.get('/api/archivo/buscar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q.length < 2) { res.json({ success: true, resultados: [] }); return; }
    const vers = await pool.query(`
      SELECT cv.id AS version_id, cv.version_number, cv.published_at, cv.snapshot_json,
             c.id AS catalog_id, c.name AS catalog_name, c.tipo AS catalog_tipo
      FROM catalog_versions cv JOIN catalogs c ON c.id = cv.catalog_id
      ORDER BY cv.published_at DESC`);
    const resultados: any[] = [];
    for (const v of vers.rows) {
      let snap = v.snapshot_json;
      if (typeof snap === 'string') { try { snap = JSON.parse(snap); } catch { snap = {}; } }
      const sheets = (snap && Array.isArray(snap.sheets)) ? snap.sheets : [];
      for (const s of sheets) {
        const titulo = String(s.titulo || '').toLowerCase();
        const tags = String(s.tags || '').toLowerCase();
        if (titulo.includes(q) || tags.includes(q)) {
          resultados.push({
            version_id: v.version_id, version_number: v.version_number, published_at: v.published_at,
            catalog_id: v.catalog_id, catalog_name: v.catalog_name, catalog_tipo: v.catalog_tipo,
            sheet: { id: s.id, orden: s.orden, titulo: s.titulo, tags: s.tags, imagen_path: s.imagen_path }
          });
          if (resultados.length >= 200) break;
        }
      }
      if (resultados.length >= 200) break;
    }
    res.json({ success: true, resultados });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// GET listado de versiones cerradas de un catálogo (admin y comerciales asignados)
app.get('/api/catalogs/:id/versions', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    // Verificar acceso al catálogo
    const acceso = await cargarCatalogoConAcceso(id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    const r = await pool.query(
      `SELECT cv.id, cv.version_number, cv.notas_version, cv.published_at,
              cv.pdf_path IS NOT NULL AS tiene_pdf,
              cv.zip_path IS NOT NULL AS tiene_zip,
              cv.pdf_size_bytes, cv.zip_size_bytes, cv.total_laminas, cv.status, cv.sin_cambios,
              u.name AS published_by_name, u.email AS published_by_email
       FROM catalog_versions cv
       LEFT JOIN users u ON u.id = cv.published_by
       WHERE cv.catalog_id = $1
       ORDER BY cv.version_number DESC`,
      [id]
    );
    res.json({ success: true, versions: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET descargar PDF de una versión cerrada (admin + comerciales asignados al catálogo)
app.get('/api/catalog-versions/:id/download-pdf', verifyTokenDescarga, async (req: AuthRequest, res: Response) => {
  try {
    const versionId = Number(req.params.id);
    const r = await pool.query(
      `SELECT cv.*, c.name AS catalog_name FROM catalog_versions cv
       JOIN catalogs c ON c.id = cv.catalog_id WHERE cv.id = $1`,
      [versionId]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Versión no encontrada' });
      return;
    }
    const v = r.rows[0];
    // Verificar acceso al catálogo
    const acceso = await cargarCatalogoConAcceso(v.catalog_id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    if (!v.pdf_path) {
      res.status(404).json({ success: false, error: 'Esta versión no tiene PDF' });
      return;
    }
    const fs = require('fs');
    if (!fs.existsSync(v.pdf_path)) {
      res.status(404).json({ success: false, error: 'Archivo PDF no encontrado en disco' });
      return;
    }
    const filename = `${nombreFicheroSeguro(v.catalog_name)}_v${v.version_number}_historico.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // Content-Length: sin el, el navegador ensena "descargando..." sin decir cuanto
    // falta. Con ficheros de 500 MB eso parece que se ha colgado.
    res.setHeader('Content-Length', String(fs.statSync(v.pdf_path).size));
    fs.createReadStream(v.pdf_path).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET descargar ZIP de una versión cerrada
app.get('/api/catalog-versions/:id/download-zip', verifyTokenDescarga, async (req: AuthRequest, res: Response) => {
  try {
    const versionId = Number(req.params.id);
    const r = await pool.query(
      `SELECT cv.*, c.name AS catalog_name FROM catalog_versions cv
       JOIN catalogs c ON c.id = cv.catalog_id WHERE cv.id = $1`,
      [versionId]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Versión no encontrada' });
      return;
    }
    const v = r.rows[0];
    const acceso = await cargarCatalogoConAcceso(v.catalog_id, req);
    if (!acceso || 'error' in acceso) {
      const a = acceso as any;
      res.status(a?.status || 500).json({ success: false, error: a?.error || 'Error' });
      return;
    }
    if (!v.zip_path) {
      res.status(404).json({ success: false, error: 'Esta versión no tiene ZIP' });
      return;
    }
    const fs = require('fs');
    if (!fs.existsSync(v.zip_path)) {
      res.status(404).json({ success: false, error: 'Archivo ZIP no encontrado en disco' });
      return;
    }
    const filename = `${nombreFicheroSeguro(v.catalog_name)}_v${v.version_number}_historico.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(fs.statSync(v.zip_path).size));
    fs.createReadStream(v.zip_path).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// LAMINAS - subir una a una
// ============================================================================
app.post('/api/catalogs/:id/sheets', verifyToken, requireAdmin, upload.single('imagen'), async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    if (!(await assertNotExpress(catalogId, res))) return;
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No se ha subido ninguna imagen' });
      return;
    }
    // Sacar el orden mas alto + 1
    const maxR = await pool.query('SELECT COALESCE(MAX(orden),0) AS max_orden FROM sheets WHERE catalog_id = $1', [catalogId]);
    const orden = Number(maxR.rows[0].max_orden) + 1;

    const imagenPath = '/uploads/' + req.file.filename;
    const titulo = (req.body.titulo || '').trim() || `Lamina ${orden}`;
    const notas = (req.body.notas || '').trim();
    const tags = (req.body.tags || '').trim();

    // Corregir colores oscuros por perfil ICC embebido (solo PNG con perfil)
    await prepararImagenLamina(req.file.path);
    // Generar miniatura WebP ~400px (no bloquea si falla)
    const miniaturaPath = await generarMiniatura(req.file.path, req.file.filename);

    const r = await pool.query(
      `INSERT INTO sheets (catalog_id, orden, titulo, notas, imagen_path, miniatura_path, tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [catalogId, orden, titulo, notas, imagenPath, miniaturaPath, tags]
    );
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
    await logSheetChange('created', r.rows[0].id, catalogId, r.rows[0].titulo,
      { orden: r.rows[0].orden, imagen_path: r.rows[0].imagen_path },
      { id: req.user?.id, name: req.user?.name });
    await repartirLaminaNueva(r.rows[0].id);
    // Generar tags con IA en background (no bloquea la respuesta)
    if (!tags) generarTagsBackground(r.rows[0].id, req.file.path, r.rows[0].titulo);
    void encolarEtiquetaAuto(r.rows[0].id);   // v380 etiqueta automatica (segundo plano)
    res.status(201).json({ success: true, sheet: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// INSERTAR HOJA EN BLANCO en una posicion concreta (para añadir algo olvidado).
// Genera un PNG blanco + miniatura, desplaza el orden y crea la lamina.
// body: { after_sheet_id } -> inserta JUSTO DESPUES de esa lamina; null = al principio.
// ============================================================================
app.post('/api/catalogs/:id/sheets/insert-blank', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    if (!(await assertNotExpress(catalogId, res))) return;
    const afterSheetId = req.body?.after_sheet_id ? Number(req.body.after_sheet_id) : null;

    // Determinar el orden de la nueva hoja
    let newOrden = 0;
    if (afterSheetId) {
      const s = await pool.query('SELECT orden FROM sheets WHERE id = $1 AND catalog_id = $2', [afterSheetId, catalogId]);
      if (s.rows.length === 0) { res.status(404).json({ success: false, error: 'Lámina de referencia no encontrada' }); return; }
      newOrden = Number(s.rows[0].orden) + 1;
    }
    // Hacer hueco: desplazar +1 todo lo que va en esa posicion o despues
    await pool.query('UPDATE sheets SET orden = orden + 1 WHERE catalog_id = $1 AND orden >= $2', [catalogId, newOrden]);

    // Generar imagen blanca (A4 vertical) + miniatura
    const fname = 'blank-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.png';
    const fpath = path.join(UPLOADS_DIR, fname);
    await sharp({ create: { width: 1240, height: 1754, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png().toFile(fpath);
    const imagenPath = '/uploads/' + fname;
    const miniaturaPath = await generarMiniatura(fpath, fname);

    const r = await pool.query(
      `INSERT INTO sheets (catalog_id, orden, titulo, imagen_path, miniatura_path)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [catalogId, newOrden, '(hoja en blanco)', imagenPath, miniaturaPath]
    );
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
    await logSheetChange('created', r.rows[0].id, catalogId, r.rows[0].titulo,
      { orden: r.rows[0].orden, blank: true }, { id: req.user?.id, name: req.user?.name });
    // Insertar en medio desplaza el orden del resto -> propagar a los Express.
    // OJO: esto NO mete la hoja en los Express (solo recoloca las que ya tienen). A
    // propósito no se reparte aquí: el comercial vería una página en blanco. Se reparte
    // al ponerle la imagen (PUT /api/sheets/:id/image, si la anterior era la blanca).
    await propagarOrdenAExpress(catalogId);
    res.status(201).json({ success: true, sheet: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// SUBIDA MASIVA de láminas (multi-upload con orden secuencial por nombre)
// Acepta hasta 50 archivos por petición (límite seguro Railway).
// Frontend puede llamar varias veces si tiene >50.
// ============================================================================
const uploadMultiple = multerUtf8({
  storage,
  limits: {
    fileSize: 20 * 1024 * 1024,      // 20 MB por archivo
    files: 50                          // hasta 50 archivos por petición
  }
});

app.post('/api/catalogs/:id/sheets/bulk', verifyToken, requireAdmin,
  uploadMultiple.array('imagenes', 50),
  async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    if (!(await assertNotExpress(catalogId, res))) return;
    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) {
      res.status(400).json({ success: false, error: 'No se han subido archivos' });
      return;
    }
    // Validar todos son imágenes
    for (const f of files) {
      if (!f.mimetype.startsWith('image/')) {
        // Limpiar todos los archivos subidos
        const fs = require('fs');
        for (const fx of files) {
          try { fs.unlinkSync(fx.path); } catch (_) {}
        }
        res.status(400).json({
          success: false,
          error: `Solo se aceptan imágenes. "${f.originalname}" es ${f.mimetype}`
        });
        return;
      }
    }
    // ORDEN: alfabético por nombre original (los nombres deben venir con 001, 002...)
    files.sort((a, b) => a.originalname.localeCompare(b.originalname, 'es', { numeric: true }));

    // Obtener el siguiente orden disponible
    const maxR = await pool.query(
      'SELECT COALESCE(MAX(orden),0) AS max_orden FROM sheets WHERE catalog_id = $1',
      [catalogId]
    );
    let ordenSiguiente = Number(maxR.rows[0].max_orden) + 1;

    const insertadas: any[] = [];
    const errores: any[] = [];

    for (const f of files) {
      try {
        const imagenPath = '/uploads/' + f.filename;
        // Título: el nombre del archivo sin extensión (limpio)
        const tituloAuto = f.originalname.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim() || `Lámina ${ordenSiguiente}`;
        // Corregir colores oscuros por perfil ICC embebido (solo PNG con perfil)
        await prepararImagenLamina(f.path);
        // Generar miniatura WebP (si falla queda null y se usa imagen_path)
        const miniaturaPath = await generarMiniatura(f.path, f.filename);
        const r = await pool.query(
          `INSERT INTO sheets (catalog_id, orden, titulo, notas, imagen_path, miniatura_path, tags)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [catalogId, ordenSiguiente, tituloAuto, '', imagenPath, miniaturaPath, '']
        );
        insertadas.push(r.rows[0]);
        await logSheetChange('created', r.rows[0].id, catalogId, r.rows[0].titulo,
          { orden: r.rows[0].orden, imagen_path: r.rows[0].imagen_path, origen: 'bulk' },
          { id: req.user?.id, name: req.user?.name });
        await repartirLaminaNueva(r.rows[0].id);
        // Generar tags con IA en background (no bloquea la respuesta)
        generarTagsBackground(r.rows[0].id, f.path, r.rows[0].titulo);
        void encolarEtiquetaAuto(r.rows[0].id);   // v380
        ordenSiguiente++;
      } catch (e: any) {
        errores.push({ archivo: f.originalname, error: e.message });
        // Si falla la BD, también borrar el archivo físico
        try { require('fs').unlinkSync(f.path); } catch (_) {}
      }
    }

    if (insertadas.length > 0) {
      await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
    }

    res.json({
      success: errores.length === 0,
      total: files.length,
      insertadas: insertadas.length,
      errores: errores,
      sheets: insertadas
    });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// RENUMERAR: iguala el numero fijo a la posicion actual (1,2,3...). Es la unica via por
// la que cambian los numeros: mientras no se pulse, reordenar NO los toca, para que las
// listas de referencia ("cambia la 6, la 14 y la 23") sigan valiendo toda la sesion.
app.post('/api/catalogs/:id/renumerar', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const c = await pool.query(`SELECT tipo FROM catalogs WHERE id=$1`, [catalogId]);
    if (!c.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    if (c.rows[0].tipo === 'express') { res.status(400).json({ success: false, error: 'Los Express no tienen numeración propia: renumera el maestro' }); return; }
    const r = await pool.query(`
      UPDATE sheets s SET numero_fijo = t.pos, updated_at = NOW()
        FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY orden, id) AS pos
                FROM sheets WHERE catalog_id = $1) t
       WHERE s.id = t.id AND s.catalog_id = $1
         AND (s.numero_fijo IS DISTINCT FROM t.pos)`, [catalogId]);
    res.json({ success: true, renumeradas: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// PROPAGACION DE ORDEN maestro -> Express.
// El contenido de un Express es un espejo en vivo del maestro (misma fila de
// sheets), pero el ORDEN es propio de cada Express (express_sheets.orden). Por eso
// una lamina nueva entraba al final y, al colocarla el admin en su sitio en el
// maestro, los comerciales seguian viendola donde estaba -> "no se refleja".
// Ahora, al reordenar el maestro, los Express hijos se recolocan siguiendo ese
// orden. NO cambia el conjunto de laminas: respeta las exclusiones de cada comercial.
// ============================================================================
async function reordenarExpressComoMaestro(expressId: number): Promise<number> {
  const r = await pool.query(`
    WITH ordenados AS (
      SELECT es.sheet_id, ROW_NUMBER() OVER (ORDER BY s.orden, s.id) AS nuevo
      FROM express_sheets es
      JOIN sheets s ON s.id = es.sheet_id
      WHERE es.express_catalog_id = $1
    )
    UPDATE express_sheets es SET orden = o.nuevo
    FROM ordenados o
    WHERE es.express_catalog_id = $1 AND es.sheet_id = o.sheet_id
  `, [expressId]);
  await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
  return r.rowCount || 0;
}

// Propaga el orden de un maestro a TODOS sus Express. Nunca lanza: un fallo aqui
// no debe tumbar la operacion principal (el reorden del maestro ya se guardo).
async function propagarOrdenAExpress(masterId: number): Promise<number[]> {
  const tocados: number[] = [];
  try {
    const hijos = await pool.query(`SELECT id FROM catalogs WHERE tipo='express' AND parent_id=$1`, [masterId]);
    for (const h of hijos.rows) {
      try { await reordenarExpressComoMaestro(h.id); tocados.push(h.id); }
      catch (e) { console.warn('[orden-express] fallo en express', h.id, (e as Error).message); }
    }
  } catch (e) { console.warn('[orden-express] no se pudo propagar:', (e as Error).message); }
  return tocados;
}

// Reordenar lamina
app.put('/api/catalogs/:cid/sheets/:sid/order', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { nuevo_orden } = req.body;
    if (typeof nuevo_orden !== 'number') {
      res.status(400).json({ success: false, error: 'nuevo_orden debe ser numero' });
      return;
    }
    await pool.query('UPDATE sheets SET orden = $1 WHERE id = $2 AND catalog_id = $3',
      [nuevo_orden, Number(req.params.sid), Number(req.params.cid)]);
    const exp = await propagarOrdenAExpress(Number(req.params.cid)); // el orden llega a los comerciales
    res.json({ success: true, express_reordenados: exp.length });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Reordenar varias laminas a la vez (drag&drop)
app.put('/api/catalogs/:cid/sheets/reorder', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const catalogId = Number(req.params.cid);
    if (!(await assertNotExpress(catalogId, res))) return;
    const { sheet_ids } = req.body;
    if (!Array.isArray(sheet_ids) || sheet_ids.length === 0) {
      res.status(400).json({ success: false, error: 'sheet_ids debe ser array no vacio' });
      return;
    }
    await client.query('BEGIN');
    // Actualizar orden secuencialmente segun el array recibido
    for (let i = 0; i < sheet_ids.length; i++) {
      const sheetId = Number(sheet_ids[i]);
      await client.query(
        'UPDATE sheets SET orden = $1 WHERE id = $2 AND catalog_id = $3',
        [i + 1, sheetId, catalogId]
      );
    }
    await client.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
    await client.query('COMMIT');
    // El nuevo orden llega a los catálogos de los comerciales (Express hijos).
    const exp = await propagarOrdenAExpress(catalogId);
    res.json({ success: true, reordenadas: sheet_ids.length, express_reordenados: exp.length });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// Borrar TODAS las laminas de un catalogo (mantiene el catalogo, solo vacia)
// Si es express -> vacia la tabla express_sheets (referencias). NUNCA borra laminas reales del maestro.
// Si es maestro/clon -> borra las laminas reales y sus archivos en disco.
app.delete('/api/catalogs/:cid/sheets/all', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.cid);
    const catInfo = await pool.query('SELECT tipo FROM catalogs WHERE id = $1', [catalogId]);
    if (catInfo.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Catalogo no encontrado' });
      return;
    }
    if (catInfo.rows[0].tipo === 'express') {
      // En un Express solo quitamos las referencias, NO tocamos sheets ni archivos.
      const r = await pool.query('DELETE FROM express_sheets WHERE express_catalog_id = $1', [catalogId]);
      await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
      res.json({ success: true, eliminadas: r.rowCount, archivos_borrados: 0 });
      return;
    }
    // Maestro/clon: NO se destruye nada. Todas las láminas van a la PAPELERA, desde
    // donde se recuperan o se eliminan a conciencia. (Antes borraba filas + ficheros.)
    const papId = await idCatalogoEspecial('papelera');
    if (papId && papId !== catalogId) {
      const mov = await pool.query(
        `WITH base AS (SELECT COALESCE(MAX(orden),0) AS m FROM sheets WHERE catalog_id=$1)
         UPDATE sheets s SET catalog_id=$1,
                orden = (SELECT m FROM base) + ROW_NUMBER() OVER (ORDER BY s.orden, s.id),
                origen_catalog_id = COALESCE(s.origen_catalog_id, $2),
                retirada_at = NOW(), retirada_por = $3, updated_at = NOW()
          WHERE s.catalog_id = $2 RETURNING s.id`, [papId, catalogId, req.user?.id || null]);
      await pool.query(`DELETE FROM express_sheets WHERE sheet_id IN
        (SELECT id FROM sheets WHERE catalog_id=$1 AND origen_catalog_id=$2)`, [papId, catalogId]);
      await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id IN ($1,$2)', [catalogId, papId]);
      res.json({ success: true, eliminadas: mov.rowCount || 0, archivos_borrados: 0, movidas_a_papelera: true });
      return;
    }
    // Sin papelera disponible (caso raro): comportamiento antiguo para no dejar el catálogo a medias
    const r = await pool.query('DELETE FROM sheets WHERE catalog_id = $1 RETURNING imagen_path', [catalogId]);
    // Borrar archivos físicos
    let borrados = 0;
    for (const row of r.rows) {
      const filePath = path.join(UPLOADS_DIR, path.basename(row.imagen_path));
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          borrados++;
        }
      } catch (e) {
        console.warn('No se pudo borrar archivo:', filePath, (e as Error).message);
      }
    }
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);
    res.json({ success: true, eliminadas: r.rows.length, archivos_borrados: borrados });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// B5 - CATALOGOS EXPRESS (selecciones del maestro, espejo en vivo)
// ============================================================================

// GET laminas DISPONIBLES en el maestro padre que aun NO estan en este Express.
// Sirve para el "selector" del editor Express (panel izquierdo).
// Devuelve tambien las que ya estan, marcadas con ya_en_express=true.
app.get('/api/catalogs/:id/master-sheets', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.id);
    // Verificar que es express y obtener parent_id
    const c = await pool.query(`SELECT id, tipo, parent_id, name FROM catalogs WHERE id = $1`, [expressId]);
    if (c.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Catalogo no encontrado' });
      return;
    }
    if (c.rows[0].tipo !== 'express') {
      res.status(400).json({ success: false, error: 'Este endpoint solo aplica a catalogos Express' });
      return;
    }
    if (!c.rows[0].parent_id) {
      res.status(400).json({ success: false, error: 'Este Express no tiene maestro padre asignado' });
      return;
    }
    // Todas las laminas del maestro, con flag de si ya estan en este Express
    const r = await pool.query(`
      SELECT s.*,
        EXISTS(SELECT 1 FROM express_sheets es WHERE es.express_catalog_id = $1 AND es.sheet_id = s.id) AS ya_en_express
      FROM sheets s
      WHERE s.catalog_id = $2 AND s.oculta = FALSE
      ORDER BY s.orden, s.id
    `, [expressId, c.rows[0].parent_id]);
    res.json({ success: true, parent_id: c.rows[0].parent_id, sheets: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST anadir varias laminas del maestro al Express
// Body: { sheet_ids: [12, 34, 56] }
// Las añade al final, respetando el orden actual de express_sheets.
// ============================================================================
// ZONAS DE VENTA: que NO se puede vender en el territorio de cada cliente
// ============================================================================

// Zona del cliente, en cascada de mas fiable a menos:
//   1) la que se le haya fijado a mano (zona_id)  2) los 2 primeros digitos del CP
//   3) el nombre de la provincia
// Devuelve null si no se puede saber: entonces se pregunta al empezar la visita.
async function zonaDeCliente(clientId: number): Promise<any | null> {
  const c = await pool.query(`SELECT id, zona_id, cp, provincia FROM clients WHERE id=$1`, [clientId]);
  if (!c.rows.length) return null;
  const cli = c.rows[0];
  if (cli.zona_id) {
    const z = await pool.query(`SELECT * FROM zonas_venta WHERE id=$1`, [cli.zona_id]);
    if (z.rows.length) return { ...z.rows[0], fuente: 'fijada a mano' };
  }
  const zonas = (await pool.query(`SELECT * FROM zonas_venta ORDER BY orden, nombre`)).rows;
  const cp = String(cli.cp || '').replace(/\D/g, '');
  if (cp.length >= 4) {
    const pref = cp.padStart(5, '0').slice(0, 2);
    const z = zonas.find((x: any) => String(x.prefijos_cp || '').split(',').map((s: string) => s.trim()).includes(pref));
    if (z) return { ...z, fuente: 'código postal' };
  }
  const prov = String(cli.provincia || '').trim().toLowerCase();
  if (prov) {
    // Comparacion sin tildes: "alava" casa con "Álava", "guipuzcoa" con "Gipuzkoa" no,
    // asi que se admiten tambien las grafias castellanas mas habituales.
    const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const alias: Record<string, string> = {
      'guipuzcoa': 'gipuzkoa', 'guipuzkoa': 'gipuzkoa', 'gipuzcoa': 'gipuzkoa',
      'vizcaya': 'vizcaya', 'bizkaia': 'vizcaya', 'araba': 'alava',
      'zaragoza': 'aragon', 'huesca': 'aragon', 'teruel': 'aragon'
    };
    const buscado = alias[norm(prov)] || norm(prov);
    const z = zonas.find((x: any) => norm(x.nombre) === buscado);
    if (z) return { ...z, fuente: 'provincia' };
  }
  return null;
}

// Que NO se puede ensenar en esa zona. Devuelve DOS cosas, porque no es lo mismo una
// lamina de un solo laboratorio que una de ofertas combinadas:
//   - laminas: se ocultan enteras (todo su contenido es del laboratorio vetado)
//   - zonas:   la lamina SE VE, pero esos productos concretos quedan bloqueados
// Fernando fue tajante: "si una lamina tiene mezcla NO se restringe entera".
async function restriccionesEnZona(zonaId: number): Promise<{ laminas: number[]; zonas: number[] }> {
  const restr = await pool.query(
    `SELECT categoria_id, sheet_id, laboratorio FROM zona_restricciones WHERE zona_id = $1`, [zonaId]);
  if (!restr.rows.length) return { laminas: [], zonas: [] };

  const laminas = new Set<number>();
  const zonasBloq = new Set<number>();

  // 1) Laminas vetadas a dedo y por categoria: se ocultan enteras (es lo que se pidio).
  const sheetIds = restr.rows.map((r: any) => r.sheet_id).filter(Boolean);
  sheetIds.forEach((id: any) => laminas.add(Number(id)));
  const catIds = restr.rows.map((r: any) => r.categoria_id).filter(Boolean);
  if (catIds.length) {
    const r = await pool.query(
      `SELECT DISTINCT sheet_id FROM sheet_categorias WHERE categoria_id = ANY($1::int[])`, [catIds]);
    r.rows.forEach((x: any) => laminas.add(Number(x.sheet_id)));
  }

  // 2) Laboratorios: hay que mirar lamina a lamina si es "pura" o mixta.
  const labs = restr.rows.map((r: any) => r.laboratorio).filter(Boolean);
  if (labs.length) {
    const labsUp = labs.map((l: string) => String(l).trim().toUpperCase());
    const z = await pool.query(
      `SELECT z.id AS zone_id, z.sheet_id,
              UPPER(TRIM(COALESCE(p.proveedor, z.comision_laboratorio))) AS lab
         FROM sheet_zones z
         LEFT JOIN products p ON p.id = z.product_id
        WHERE z.sheet_id IN (
          SELECT DISTINCT z2.sheet_id FROM sheet_zones z2
          LEFT JOIN products p2 ON p2.id = z2.product_id
           WHERE UPPER(TRIM(COALESCE(p2.proveedor, z2.comision_laboratorio))) = ANY($1::text[])
        )`, [labsUp]);
    const porLamina: Record<number, { total: number; vetadas: number[] }> = {};
    z.rows.forEach((x: any) => {
      const sid = Number(x.sheet_id);
      porLamina[sid] = porLamina[sid] || { total: 0, vetadas: [] };
      if (x.lab) {           // solo cuentan las zonas de las que se sabe el laboratorio
        porLamina[sid].total++;
        if (labsUp.includes(x.lab)) porLamina[sid].vetadas.push(Number(x.zone_id));
      }
    });
    Object.entries(porLamina).forEach(([sid, d]) => {
      if (!d.vetadas.length) return;
      if (d.vetadas.length === d.total) laminas.add(Number(sid));   // pura: fuera entera
      else d.vetadas.forEach(zid => zonasBloq.add(zid));            // mixta: solo esos productos
    });
  }
  return { laminas: Array.from(laminas), zonas: Array.from(zonasBloq) };
}

// Compatibilidad con lo que ya llamaba a esta funcion (PDF por zona).
async function laminasRestringidasEnZona(zonaId: number): Promise<number[]> {
  return (await restriccionesEnZona(zonaId)).laminas;
}

// ============================================================================
// CLIENTE NUEVO DESDE LA VISITA (apertura nueva o farmacia que aun no es cliente)
// Lo crea el COMERCIAL en el momento, con todos los datos que administracion necesita
// para darlo de alta sin tener que llamarle a pedirlos. Queda provisional hasta que
// administracion le pone su codigo de Sage.
// ============================================================================
app.post('/api/clients/nuevo-desde-visita', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const razon = String(b.razon_social || '').trim();
    if (!razon) { res.status(400).json({ success: false, error: 'El nombre y apellidos son obligatorios' }); return; }
    const cif = String(b.cif || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
    const tel = String(b.telefono || '').replace(/\D/g, '') || null;

    // AVISO DE DUPLICADOS (29-sep-2026). Antes de crear: ¿ya existe? No solo por CIF/teléfono
    // exactos, también por NOMBRE PARECIDO con las mismas reglas vascas que la búsqueda
    // (iñaki/ignacio, k/c, tx/ch, orden, erratas). Así Eva ve "ya existe FARMACIA IGNACIO
    // OLARREAGA" al escribir "iñaki olarreaga" y no la duplica. Devuelve la lista de candidatos.
    if (!b.forzar) {
      const activos = await pool.query(
        `SELECT id, razon_social, sage_code, commercial_code, municipio, provincia, cif, telefono, whatsapp FROM clients WHERE is_active = TRUE`);
      const qTok = _tokensCli(razon);
      const candis: any[] = [];
      for (const cl of activos.rows) {
        if (_esBajaNombre(cl.razon_social)) continue;   // no ofrecer fichas de baja/anuladas
        let motivo = '', score = 0;
        const cifC = String(cl.cif || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (cif && cifC && cifC === cif) { motivo = 'mismo CIF'; score = 100; }
        else if (tel && (_digitos(cl.telefono) === tel || _digitos(cl.whatsapp) === tel)) { motivo = 'mismo teléfono'; score = 90; }
        else if (qTok.length) {
          const s = _scoreCliente(cl, qTok, '', '');
          if (s >= 10) { motivo = 'nombre parecido'; score = s; }
        }
        if (motivo) candis.push({ id: cl.id, razon_social: cl.razon_social, sage_code: cl.sage_code, municipio: cl.municipio, provincia: cl.provincia, commercial_code: cl.commercial_code, motivo, _s: score });
      }
      if (candis.length) {
        candis.sort((a, b2) => b2._s - a._s);
        const top = candis.slice(0, 8);
        // ¿cuáles ve el comercial? (para poder abrirlos directamente)
        const ids = top.map(c => c.id);
        const visParams: any[] = [ids];
        let visSQL = '';
        if (isEffectiveSales(req)) visSQL = await filtroClientesVisibles(effectiveUserId(req), visParams, 'c');
        const visRows = await pool.query(`SELECT id FROM clients c WHERE c.id = ANY($1::int[]) ${visSQL}`, visParams);
        const mios = new Set(visRows.rows.map((r: any) => r.id));
        top.forEach(c => { c.mio = mios.has(c.id); delete c._s; });
        res.status(409).json({ success: false, error: 'Puede que este cliente ya exista.', duplicados: top });
        return;
      }
    }

    // El comercial que lo crea: se le asigna a el (es quien lo va a visitar).
    const userId = effectiveUserId(req);
    const codigos = await codigosSageDe(userId);
    const seq = await pool.query(
      `SELECT COALESCE(MAX(SUBSTRING(sage_code FROM 9)::int), 0) + 1 AS n
         FROM clients WHERE sage_code ~ '^PENDCLI-[0-9]+$'`);
    const sageTemp = 'PENDCLI-' + seq.rows[0].n;
    const txt = (v: any, n: number) => (v ? String(v).trim().substring(0, n) : null);

    const r = await pool.query(
      `INSERT INTO clients (razon_social, cif, direccion, cp, municipio, provincia, telefono, whatsapp,
                            email, numero_cuenta, sage_code, commercial_code, is_new_from_visit,
                            pendiente_alta, pendiente_alta_at, pendiente_alta_por, pendiente_alta_notas)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE,TRUE,NOW(),$13,$14) RETURNING *`,
      [txt(razon, 255), txt(b.cif, 20), txt(b.direccion, 255), txt(b.cp, 10), txt(b.municipio, 100),
       txt(b.provincia, 100), txt(b.telefono, 50), txt(b.whatsapp, 50), txt(b.email, 150),
       txt(b.numero_cuenta, 50), sageTemp, codigos[0] || null, req.user?.name || null, txt(b.notas, 2000)]);

    // Zona: se deduce del CP para que entre en el mapa y en las reglas por territorio.
    // Se refleja en lo que se devuelve, o el frontend cree que se ha quedado sin zona.
    try {
      const z = await zonaDeCliente(Number(r.rows[0].id));
      if (z) {
        await pool.query(`UPDATE clients SET zona_id = $1 WHERE id = $2`, [z.id, r.rows[0].id]);
        r.rows[0].zona_id = z.id;
        r.rows[0].zona_nombre = z.nombre;
      }
    } catch (_) {}

    avisarCoordinacionTelegram(
      `*${req.user?.name || 'Un comercial'}* ha dado de alta un cliente NUEVO: ${razon}` +
      `\nHay que crearlo en Sage y asignarlo a su comercial.`).catch(() => {});
    res.json({ success: true, cliente: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Borrar una ficha creada por error desde la calle. Solo se permite si la creo un
// comercial (is_new_from_visit) y NO tiene visitas: asi no se puede borrar nunca un
// cliente de Sage ni perder historial. Lo normal es equivocarse al teclear y querer
// empezar de cero.
app.delete('/api/clients/:id/nuevo-desde-visita', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const c = await pool.query(
      `SELECT c.razon_social, c.is_new_from_visit, c.sage_code,
              (SELECT COUNT(*)::int FROM visits v WHERE v.client_id = c.id) AS n_visitas
         FROM clients c WHERE c.id = $1`, [id]);
    if (!c.rows.length) { res.status(404).json({ success: false, error: 'Cliente no encontrado' }); return; }
    if (!c.rows[0].is_new_from_visit) {
      res.status(400).json({ success: false, error: 'Solo se pueden borrar las fichas creadas desde una visita, no las que vienen de Sage' });
      return;
    }
    if (Number(c.rows[0].n_visitas) > 0) {
      res.status(400).json({ success: false, error: 'Tiene visitas: no se borra para no perder el historial. Márcalo como "no lo visito".' });
      return;
    }
    await pool.query(`DELETE FROM clients WHERE id = $1`, [id]);
    res.json({ success: true, borrado: c.rows[0].razon_social });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// RESERVAR un cliente a un comercial (solo admin). user_id=null lo libera.
// Un cliente reservado solo lo ve ese comercial (ver filtroClientesVisibles).
app.put('/api/clients/:id/reservado', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const uid = req.body?.user_id ? Number(req.body.user_id) : null;
    if (uid) {
      const u = await pool.query(`SELECT 1 FROM users WHERE id=$1 AND role='sales'`, [uid]);
      if (!u.rows.length) { res.status(400).json({ success: false, error: 'Ese usuario no es un comercial' }); return; }
    }
    const r = await pool.query(
      `UPDATE clients SET reservado_user_id=$1, updated_at=NOW() WHERE id=$2 RETURNING id, razon_social, reservado_user_id`,
      [uid, id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Cliente no encontrado' }); return; }
    res.json({ success: true, client: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// COMPARTIR un cliente con comerciales (solo admin). user_ids=[] lo deja solo para su zona.
// Lo ven ademas de los que ya lo veian por codigo o zona (ver filtroClientesVisibles).
app.put('/api/clients/:id/compartido', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const ids = Array.isArray(req.body?.user_ids) ? [...new Set(req.body.user_ids.map(Number).filter((n: number) => n > 0))] : [];
    if (ids.length) {
      const u = await pool.query(`SELECT COUNT(*)::int n FROM users WHERE id = ANY($1::int[]) AND role='sales'`, [ids]);
      if (u.rows[0].n !== ids.length) { res.status(400).json({ success: false, error: 'Alguno no es un comercial' }); return; }
    }
    const r = await pool.query(
      `UPDATE clients SET compartido_con=$1::int[], updated_at=NOW() WHERE id=$2 RETURNING id, razon_social, compartido_con`,
      [ids, id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Cliente no encontrado' }); return; }
    res.json({ success: true, client: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Administracion escribe el codigo de Sage del cliente nuevo -> deja de ser provisional.
app.post('/api/coordinacion/clientes/:id/codigo', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    const codigo = String(req.body?.codigo || '').trim();
    if (!codigo) { res.status(400).json({ success: false, error: 'Escribe el código de Sage' }); return; }
    const ya = await pool.query(`SELECT id, razon_social FROM clients WHERE sage_code = $1 AND id <> $2`,
      [codigo, Number(req.params.id)]);
    if (ya.rows.length) { res.status(409).json({ success: false, error: 'Ese código ya lo tiene: ' + ya.rows[0].razon_social }); return; }
    const r = await pool.query(
      `UPDATE clients SET sage_code = $1, pendiente_alta = FALSE, commercial_code = COALESCE($2, commercial_code),
              updated_at = NOW()
        WHERE id = $3 AND pendiente_alta = TRUE RETURNING razon_social`,
      [codigo, req.body?.commercial_code ? String(req.body.commercial_code).trim() : null, Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Ese cliente ya no está pendiente' }); return; }
    avisarCoordinacionTelegram(`*${req.user?.name}* ha dado de alta en Sage a ${r.rows[0].razon_social} (código ${codigo}).`).catch(() => {});
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// CLIENTES QUE NO SE VISITAN
// Sage asigna al comercial clientes que no son de su ruta. No hay nada en los datos
// que los distinga (todos tienen categoria 'CLI'), asi que se marcan a mano. Para no
// tener que revisar 2.000 fichas, la app propone los CANDIDATOS: los que no parecen
// una farmacia por el nombre. La ultima palabra siempre es del usuario.
// ============================================================================
app.put('/api/clients/:id/no-visitar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const v = req.body?.no_visitar !== false;
    const r = await pool.query(
      `UPDATE clients SET no_visitar = $1, no_visitar_motivo = $2, updated_at = NOW()
        WHERE id = $3 RETURNING razon_social`,
      [v, v ? (req.body?.motivo || '').toString().slice(0, 150) || null : null, Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Cliente no encontrado' }); return; }
    res.json({ success: true, no_visitar: v, cliente: r.rows[0].razon_social });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Candidatos a "no visitar": los que NO parecen farmacia por el nombre. Solo propone.
app.get('/api/clients/candidatos-no-visitar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const params: any[] = [];
    let filtro = '';
    if (req.query.commercial_code) {
      params.push(String(req.query.commercial_code));
      filtro = ` AND c.commercial_code = $${params.length}`;
    }
    if (req.query.zona_id) {
      params.push(Number(req.query.zona_id));
      filtro += ` AND c.zona_id = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT c.id, c.razon_social, c.municipio, c.provincia, c.commercial_code, c.no_visitar
         FROM clients c
        WHERE c.is_active = TRUE AND c.no_visitar = FALSE
          AND c.razon_social !~* '(farmacia|farmacéutic|farmaceutic|farm\\.|botica|parafarmacia|ortopedia|optica|óptica)'
          AND c.razon_social !~* '^[[:space:]]*-?[[:space:]]*(baja|anulad)'
          ${filtro}
        ORDER BY c.provincia, c.razon_social LIMIT 500`, params);
    res.json({ success: true, candidatos: r.rows, total: r.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Marcar varios de golpe (tras revisarlos).
app.post('/api/clients/no-visitar-lote', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: any) => Number(x)).filter(Boolean) : [];
    if (!ids.length) { res.status(400).json({ success: false, error: 'No has elegido ninguno' }); return; }
    const v = req.body?.no_visitar !== false;
    const r = await pool.query(
      `UPDATE clients SET no_visitar = $1, no_visitar_motivo = $2, updated_at = NOW()
        WHERE id = ANY($3::int[]) RETURNING id`,
      [v, v ? (req.body?.motivo || 'no es de mi ruta').toString().slice(0, 150) : null, ids]);
    res.json({ success: true, actualizados: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// CARTERAS Y ZONAS DE CADA COMERCIAL
// Un comercial puede llevar VARIAS carteras de Sage (la suya y la de otra persona),
// y las zonas que trabaja de verdad no siempre coinciden con lo que sale de los datos:
// cuatro clientes mal asignados no deben hacerle aparecer una zona entera.
// ============================================================================
app.get('/api/users/:id/carteras', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const uid = Number(req.params.id);
    const codigos = await pool.query(
      `SELECT id, codigo, etiqueta FROM user_sage_codes WHERE user_id = $1 ORDER BY id`, [uid]);
    const zonas = await pool.query(
      `SELECT z.id, z.nombre,
              (SELECT 1 FROM user_zonas uz WHERE uz.user_id = $1 AND uz.zona_id = z.id) AS asignada,
              (SELECT uz.alcance FROM user_zonas uz WHERE uz.user_id = $1 AND uz.zona_id = z.id) AS alcance,
              (SELECT uz.excluir_codigos FROM user_zonas uz WHERE uz.user_id = $1 AND uz.zona_id = z.id) AS excluir_codigos,
              (SELECT COUNT(*)::int FROM clients c2 WHERE c2.zona_id = z.id AND c2.is_active = TRUE) AS n_zona_total,
              (SELECT COUNT(*)::int FROM clients c
                WHERE c.zona_id = z.id AND c.is_active = TRUE
                  AND c.commercial_code = ANY(
                    SELECT codigo FROM user_sage_codes WHERE user_id = $1
                    UNION SELECT sage_commercial_code FROM users WHERE id = $1
                  )) AS n_clientes
         FROM zonas_venta z ORDER BY z.orden, z.nombre`, [uid]);
    // Todos los codigos que existen en los clientes, para elegir de una lista real.
    const disponibles = await pool.query(
      `SELECT commercial_code AS codigo, COUNT(*)::int AS n
         FROM clients WHERE is_active = TRUE AND commercial_code IS NOT NULL AND TRIM(commercial_code) <> ''
        GROUP BY commercial_code ORDER BY COUNT(*) DESC`);
    res.json({
      success: true,
      codigos: codigos.rows,
      zonas: zonas.rows.map((z: any) => ({ ...z, asignada: !!z.asignada })),
      zonas_fijadas: zonas.rows.some((z: any) => z.asignada),
      codigos_disponibles: disponibles.rows
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/users/:id/carteras', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const uid = Number(req.params.id);
    const codigo = String(req.body?.codigo || '').trim();
    if (!codigo) { res.status(400).json({ success: false, error: 'Falta el código' }); return; }
    await pool.query(
      `INSERT INTO user_sage_codes (user_id, codigo, etiqueta) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, codigo) DO UPDATE SET etiqueta = EXCLUDED.etiqueta`,
      [uid, codigo.substring(0, 20), (req.body?.etiqueta || '').toString().substring(0, 80) || null]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.delete('/api/users/carteras/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM user_sage_codes WHERE id = $1`, [Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Fijar QUE zonas ve un comercial. Lista vacia = volver a deducirlas de sus clientes.
app.put('/api/users/:id/zonas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const uid = Number(req.params.id);
    // zonas: [{zona_id, alcance, excluir_codigos}] — o zona_ids simple (todo 'propios')
    const lista: any[] = Array.isArray(req.body?.zonas)
      ? req.body.zonas
      : (Array.isArray(req.body?.zona_ids) ? req.body.zona_ids.map((z: any) => ({ zona_id: Number(z) })) : []);
    await client.query('BEGIN');
    await client.query(`DELETE FROM user_zonas WHERE user_id = $1`, [uid]);
    for (const z of lista) {
      const zid = Number(z.zona_id);
      if (!zid) continue;
      const alcance = ['propios', 'todos', 'todos_excepto'].includes(z.alcance) ? z.alcance : 'propios';
      const exc = alcance === 'todos_excepto'
        ? String(z.excluir_codigos || '').split(',').map((x: string) => x.trim()).filter(Boolean).join(',')
        : null;
      await client.query(
        `INSERT INTO user_zonas (user_id, zona_id, alcance, excluir_codigos) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, zona_id) DO UPDATE SET alcance = EXCLUDED.alcance, excluir_codigos = EXCLUDED.excluir_codigos`,
        [uid, zid, alcance, exc || null]);
    }
    await client.query('COMMIT');
    res.json({ success: true, zonas: lista.length });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    res.status(500).json({ success: false, error: (e as Error).message });
  } finally { client.release(); }
});

// LISTA DE LABORATORIOS. No hay que darlos de alta a mano: salen del proveedor que
// trae Sage en cada producto. Y ademas los COMISIONISTAS (Lainco, Sawes), que no estan
// en Sage y viven en el nombre de las zonas de comision.
app.get('/api/laboratorios', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT MIN(lab) AS lab, COUNT(DISTINCT sheet_id)::int AS n_laminas, SUM(comision)::int AS n_comision
         FROM (
           SELECT COALESCE(p.proveedor, z.comision_laboratorio) AS lab,
                  z.sheet_id, (CASE WHEN z.es_comision THEN 1 ELSE 0 END) AS comision
             FROM sheet_zones z LEFT JOIN products p ON p.id = z.product_id
         ) t
        WHERE lab IS NOT NULL AND TRIM(lab) <> ''
          AND UPPER(lab) NOT LIKE '%PRODUCTOS ELIMINADOS%'
        GROUP BY UPPER(TRIM(lab)) ORDER BY MIN(lab)`);
    res.json({ success: true, laboratorios: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.get('/api/zonas', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    // A un COMERCIAL solo le interesan las zonas donde tiene clientes asignados por su
    // codigo de Sage: enseñarle las cinco es ruido (nunca va a filtrar por una zona en
    // la que no trabaja). El admin las ve todas, y ?todas=true las fuerza para cuando
    // hay que ASIGNAR zona a una farmacia nueva.
    const soloSuyas = isEffectiveSales(req) && String(req.query.todas || '') !== 'true';
    let ccodes: string[] | null = null;
    let fijadas: number[] = [];
    if (soloSuyas) {
      const uid = effectiveUserId(req);
      ccodes = await codigosSageDe(uid);
      if (!ccodes.length) { res.json({ success: true, zonas: [] }); return; }
      // Si el admin le ha FIJADO las zonas, mandan esas: cuatro clientes mal asignados
      // en Sage no deben hacerle aparecer un territorio en el que no trabaja.
      const f = await pool.query(`SELECT zona_id FROM user_zonas WHERE user_id = $1`, [uid]);
      fijadas = f.rows.map((x: any) => Number(x.zona_id));
    }
    const z = await pool.query(
      `SELECT z.*,
              (SELECT COUNT(*)::int FROM clients c
                WHERE c.zona_id = z.id AND c.is_active = TRUE
                  AND ($1::text[] IS NULL OR c.commercial_code = ANY($1::text[]))) AS n_clientes,
              (SELECT COUNT(*)::int FROM zona_restricciones r WHERE r.zona_id = z.id) AS n_restricciones
         FROM zonas_venta z ORDER BY z.orden, z.nombre`, [ccodes]);
    const zonas = !soloSuyas ? z.rows
      : fijadas.length ? z.rows.filter((x: any) => fijadas.includes(Number(x.id)))
      : z.rows.filter((x: any) => Number(x.n_clientes) > 0);
    res.json({ success: true, zonas });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Restricciones de una zona + catalogo de categorias para el desplegable.
app.get('/api/zonas/:id/restricciones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const zonaId = Number(req.params.id);
    const r = await pool.query(
      `SELECT zr.id, zr.categoria_id, zr.sheet_id, zr.laboratorio, zr.motivo, zr.created_at,
              cat.nombre AS categoria, cat.color, s.titulo AS lamina, s.orden AS lamina_orden
         FROM zona_restricciones zr
         LEFT JOIN categorias cat ON cat.id = zr.categoria_id
         LEFT JOIN sheets s ON s.id = zr.sheet_id
        WHERE zr.zona_id = $1 ORDER BY cat.nombre NULLS LAST, s.orden`, [zonaId]);
    const cats = await pool.query(`SELECT id, nombre, color FROM categorias ORDER BY orden, nombre`);
    res.json({ success: true, restricciones: r.rows, categorias: cats.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/zonas/:id/restricciones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const zonaId = Number(req.params.id);
    const catId = req.body?.categoria_id ? Number(req.body.categoria_id) : null;
    const sheetId = req.body?.sheet_id ? Number(req.body.sheet_id) : null;
    const lab = req.body?.laboratorio ? String(req.body.laboratorio).trim().slice(0, 150) : null;
    if (!catId && !sheetId && !lab) { res.status(400).json({ success: false, error: 'Elige un laboratorio o una lámina' }); return; }
    await pool.query(
      `INSERT INTO zona_restricciones (zona_id, categoria_id, sheet_id, laboratorio, motivo, creado_por)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [zonaId, catId, sheetId, lab, (req.body?.motivo || '').toString().slice(0, 200) || null, req.user?.name || null]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.delete('/api/zonas/restricciones/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM zona_restricciones WHERE id=$1`, [Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// LO QUE USA LA VISITA: zona del cliente + laminas que hay que ocultarle.
app.get('/api/clients/:id/zona', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const clientId = Number(req.params.id);
    const zona = await zonaDeCliente(clientId);
    const r = zona ? await restriccionesEnZona(Number(zona.id)) : { laminas: [], zonas: [] };
    res.json({ success: true, zona, restringidas: r.laminas, zonas_bloqueadas: r.zonas });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Fijar la zona de un cliente (lo hace el comercial al empezar la visita si no se sabe).
app.put('/api/clients/:id/zona', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const zonaId = req.body?.zona_id ? Number(req.body.zona_id) : null;
    await pool.query(`UPDATE clients SET zona_id=$1, updated_at=NOW() WHERE id=$2`, [zonaId, Number(req.params.id)]);
    const zona = await zonaDeCliente(Number(req.params.id));
    const r = zona ? await restriccionesEnZona(Number(zona.id)) : { laminas: [], zonas: [] };
    res.json({ success: true, zona, restringidas: r.laminas, zonas_bloqueadas: r.zonas });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Rellenar zonas de golpe a partir del CP / provincia que ya tengan los clientes.
app.post('/api/zonas/deducir', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const cs = await pool.query(`SELECT id FROM clients WHERE zona_id IS NULL AND is_active = TRUE`);
    let hechos = 0;
    for (const c of cs.rows) {
      const z = await zonaDeCliente(Number(c.id));
      if (z && z.fuente !== 'fijada a mano') {
        await pool.query(`UPDATE clients SET zona_id=$1 WHERE id=$2`, [z.id, c.id]);
        hechos++;
      }
    }
    res.json({ success: true, revisados: cs.rows.length, asignados: hechos, sin_datos: cs.rows.length - hechos });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// --- Reglas por categoria/laboratorio ---
app.get('/api/reparto/reglas', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT r.id, r.categoria_id, r.express_catalog_id, r.activa,
              cat.nombre AS categoria, cat.color, c.name AS express
         FROM reparto_reglas r
         JOIN categorias cat ON cat.id = r.categoria_id
         JOIN catalogs c ON c.id = r.express_catalog_id
        ORDER BY cat.nombre, c.name`);
    const cats = await pool.query(`SELECT id, nombre, color FROM categorias ORDER BY orden, nombre`);
    const exps = await pool.query(`SELECT id, name FROM catalogs WHERE tipo='express' AND estado <> 'archivado' ORDER BY name`);
    res.json({ success: true, reglas: r.rows, categorias: cats.rows, express: exps.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/reparto/reglas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catId = Number(req.body?.categoria_id), expId = Number(req.body?.express_catalog_id);
    if (!catId || !expId) { res.status(400).json({ success: false, error: 'Elige la categoría y el catálogo' }); return; }
    const c = await pool.query(`SELECT tipo FROM catalogs WHERE id=$1`, [expId]);
    if (!c.rows.length || c.rows[0].tipo !== 'express') { res.status(400).json({ success: false, error: 'El destino debe ser un catálogo Express' }); return; }
    const r = await pool.query(
      `INSERT INTO reparto_reglas (categoria_id, express_catalog_id) VALUES ($1,$2)
       ON CONFLICT (categoria_id, express_catalog_id) DO UPDATE SET activa = TRUE RETURNING *`, [catId, expId]);
    res.json({ success: true, regla: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.delete('/api/reparto/reglas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`DELETE FROM reparto_reglas WHERE id=$1`, [Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Aplicar una regla RETROACTIVAMENTE a las laminas que ya tienen esa categoria.
app.post('/api/reparto/reglas/:id/aplicar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT categoria_id FROM reparto_reglas WHERE id=$1`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Regla no encontrada' }); return; }
    const laminas = await pool.query(
      `SELECT sc.sheet_id FROM sheet_categorias sc JOIN sheets s ON s.id = sc.sheet_id
        WHERE sc.categoria_id = $1 ORDER BY s.orden, s.id`, [r.rows[0].categoria_id]);
    let n = 0;
    for (const l of laminas.rows) { const x = await repartirLamina(Number(l.sheet_id)); n += x.anadida_en.length; }
    res.json({ success: true, laminas: laminas.rows.length, anadidas: n });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// --- Excepciones de una lamina concreta (mandan sobre las reglas) ---
app.get('/api/sheets/:id/reparto', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.id);
    const d = await destinosDeLamina(sheetId);
    const exps = await pool.query(
      `SELECT c.id, c.name,
              (SELECT 1 FROM express_sheets es WHERE es.express_catalog_id = c.id AND es.sheet_id = $1) AS dentro
         FROM catalogs c WHERE c.tipo='express' AND c.estado <> 'archivado' ORDER BY c.name`, [sheetId]);
    const exc = await pool.query(
      `SELECT express_catalog_id, modo, motivo FROM reparto_excepciones WHERE sheet_id=$1`, [sheetId]);
    res.json({
      success: true,
      express: exps.rows.map((c: any) => ({
        id: c.id, name: c.name,
        dentro: !!c.dentro,
        por_regla: d.porRegla.includes(Number(c.id)),
        excepcion: exc.rows.find((e: any) => Number(e.express_catalog_id) === Number(c.id)) || null,
        destino_final: d.destinos.includes(Number(c.id))
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/sheets/:id/reparto/excepcion', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.id);
    const expId = Number(req.body?.express_catalog_id);
    const modo = req.body?.modo;
    if (!expId) { res.status(400).json({ success: false, error: 'Falta el catálogo' }); return; }
    if (modo === null || modo === 'auto') {          // quitar la excepción: vuelve a mandar la regla
      await pool.query(`DELETE FROM reparto_excepciones WHERE sheet_id=$1 AND express_catalog_id=$2`, [sheetId, expId]);
    } else {
      if (!['incluir', 'excluir'].includes(modo)) { res.status(400).json({ success: false, error: 'Modo inválido' }); return; }
      await pool.query(
        `INSERT INTO reparto_excepciones (sheet_id, express_catalog_id, modo, motivo, creado_por)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (sheet_id, express_catalog_id)
         DO UPDATE SET modo=EXCLUDED.modo, motivo=EXCLUDED.motivo, creado_por=EXCLUDED.creado_por`,
        [sheetId, expId, modo, (req.body?.motivo || '').toString().slice(0, 200) || null, req.user?.name || null]);
      // "excluir" tiene efecto inmediato: si ya estaba dentro, se saca.
      if (modo === 'excluir') {
        await pool.query(`DELETE FROM express_sheets WHERE express_catalog_id=$1 AND sheet_id=$2`, [expId, sheetId]);
        // Marcar el Express como cambiado (igual que al añadir): si no, la tablet se queda
        // con la copia offline vieja y el comercial sigue viendo la lámina retirada.
        await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expId]);
      } else {
        await insertarEnExpressPorPosicion(expId, sheetId, false);
      }
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Repartir a mano (o volver a repartir) una lamina concreta.
app.post('/api/sheets/:id/reparto/aplicar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await repartirLamina(Number(req.params.id));
    res.json({ success: true, ...r });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// BANDEJA: laminas del maestro que no estan en NINGUN Express. La red de seguridad
// para que una lamina nueva no se quede sin llegar a nadie por un despiste.
app.get('/api/reparto/sin-repartir', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.query.catalog_id) || null;
    const r = await pool.query(
      `SELECT s.id, s.titulo, s.orden, s.catalog_id, s.created_at,
              (SELECT COUNT(*)::int FROM sheet_categorias sc WHERE sc.sheet_id = s.id) AS n_categorias
         FROM sheets s
         JOIN catalogs c ON c.id = s.catalog_id AND c.tipo = 'maestro'
        WHERE s.oculta = FALSE
          AND ($1::int IS NULL OR s.catalog_id = $1)
          AND NOT EXISTS (SELECT 1 FROM express_sheets es WHERE es.sheet_id = s.id)
          AND EXISTS (SELECT 1 FROM catalogs e WHERE e.tipo='express' AND e.parent_id = s.catalog_id)
        ORDER BY s.created_at DESC, s.orden LIMIT 200`, [catalogId]);
    res.json({ success: true, laminas: r.rows, total: r.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Validar (dar por buenas) las laminas que llegaron solas a un Express.
app.post('/api/catalogs/:id/express-sheets/validar-auto', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `UPDATE express_sheets SET auto_reparto = FALSE, validada_at = NOW()
        WHERE express_catalog_id = $1 AND auto_reparto = TRUE RETURNING id`, [Number(req.params.id)]);
    res.json({ success: true, validadas: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// REPARTO DE UNA LAMINA A LOS EXPRESS
// Destinos = los Express que casan por REGLA (categoria/laboratorio), corregidos por
// las EXCEPCIONES de esa lamina, que siempre mandan. La lamina se coloca en su sitio
// RELATIVO: justo detras del vecino que tenga delante en el maestro, porque cada
// Express lleva su propio orden y "la posicion 12 del maestro" no significa nada alli.
// ============================================================================
async function destinosDeLamina(sheetId: number): Promise<{ destinos: number[]; porRegla: number[]; excluidos: number[]; incluidos: number[] }> {
  const porReglaR = await pool.query(
    `SELECT DISTINCT r.express_catalog_id AS id
       FROM sheet_categorias sc
       JOIN reparto_reglas r ON r.categoria_id = sc.categoria_id AND r.activa = TRUE
       JOIN catalogs c ON c.id = r.express_catalog_id AND c.tipo = 'express'
      WHERE sc.sheet_id = $1`, [sheetId]);
  const porRegla = porReglaR.rows.map((x: any) => Number(x.id));
  // BASE = TODOS los Express que cuelgan del maestro de esta lamina.
  // El reparto era "opt-in": solo llegaba a quien casara por REGLA de categoria. Como no
  // habia NI UNA regla creada (0 en todo el sistema) y las laminas nuevas se suben sin
  // categoria, una lamina nueva no llegaba a NINGUN comercial y se quedaba muda en la
  // bandeja de "sin repartir" (Fernando, 2 sep 2026: subio 3 laminas al maestro y ningun
  // comercial las vio). El modelo correcto es el inverso, y es el que estaba documentado:
  // TODO lo del maestro llega a TODOS los Express, SALVO lo que se excluya a proposito
  // (express_excluidas por comercial, o una excepcion 'excluir' de esta lamina).
  const todosR = await pool.query(
    `SELECT c.id FROM catalogs c
      WHERE c.tipo = 'express'
        AND c.parent_id = (SELECT catalog_id FROM sheets WHERE id = $1)`, [sheetId]);
  const base = todosR.rows.map((x: any) => Number(x.id));
  const excR = await pool.query(
    `SELECT e.express_catalog_id AS id, e.modo FROM reparto_excepciones e
       JOIN catalogs c ON c.id = e.express_catalog_id AND c.tipo = 'express'
      WHERE e.sheet_id = $1`, [sheetId]);
  const excluidos = excR.rows.filter((x: any) => x.modo === 'excluir').map((x: any) => Number(x.id));
  const incluidos = excR.rows.filter((x: any) => x.modo === 'incluir').map((x: any) => Number(x.id));
  // (insertarEnExpressPorPosicion filtra ademas las de express_excluidas de cada comercial)
  const destinos = Array.from(new Set([...base, ...porRegla, ...incluidos])).filter(id => !excluidos.includes(id));
  return { destinos, porRegla, excluidos, incluidos };
}

// Inserta la lamina en un Express justo detras del vecino que la precede en el maestro.
async function insertarEnExpressPorPosicion(expressId: number, sheetId: number, auto: boolean): Promise<boolean> {
  const ya = await pool.query(
    `SELECT 1 FROM express_sheets WHERE express_catalog_id=$1 AND sheet_id=$2`, [expressId, sheetId]);
  if (ya.rows.length) return false;   // ya la tiene: no se toca ni su posicion
  // El comercial la tiene EXCLUIDA a proposito: no se le cuela por reparto automatico.
  const exc = await pool.query(
    `SELECT 1 FROM express_excluidas WHERE express_catalog_id=$1 AND sheet_id=$2`, [expressId, sheetId]);
  if (exc.rows.length) return false;
  // Vecino: la lamina mas cercana POR DELANTE en el maestro que tambien este en el Express.
  const vecino = await pool.query(
    `SELECT es.orden
       FROM sheets s
       JOIN express_sheets es ON es.sheet_id = s.id AND es.express_catalog_id = $1
      WHERE s.catalog_id = (SELECT catalog_id FROM sheets WHERE id = $2)
        AND (s.orden, s.id) < (SELECT orden, id FROM sheets WHERE id = $2)
      ORDER BY s.orden DESC, s.id DESC LIMIT 1`, [expressId, sheetId]);
  const ordenDestino = vecino.rows.length ? Number(vecino.rows[0].orden) + 1 : 1;
  await pool.query(
    `UPDATE express_sheets SET orden = orden + 1 WHERE express_catalog_id=$1 AND orden >= $2`,
    [expressId, ordenDestino]);
  await pool.query(
    `INSERT INTO express_sheets (express_catalog_id, sheet_id, orden, auto_reparto)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [expressId, sheetId, ordenDestino, auto]);
  // El Express ha CAMBIADO: hay que marcarlo. Las tablets deciden si vuelven a descargar la
  // copia offline comparando este updated_at; sin tocarlo, el comercial se queda con la copia
  // vieja y la lamina nueva no le aparece nunca (aunque en el servidor ya este repartida).
  await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
  return true;
}

async function repartirLamina(sheetId: number): Promise<{ anadida_en: any[]; destinos: number[] }> {
  const { destinos } = await destinosDeLamina(sheetId);
  const anadida: any[] = [];
  for (const expressId of destinos) {
    try {
      const ok = await insertarEnExpressPorPosicion(expressId, sheetId, true);
      if (ok) {
        const c = await pool.query(`SELECT name FROM catalogs WHERE id=$1`, [expressId]);
        anadida.push({ catalog_id: expressId, nombre: c.rows[0]?.name || '' });
      }
    } catch (e) { console.warn('[reparto] express ' + expressId + ':', (e as Error).message); }
  }
  return { anadida_en: anadida, destinos };
}

// TODA LÁMINA NUEVA DEL MAESTRO LLEGA A LOS COMERCIALES (11 sep 2026). Hasta ahora ningún
// camino de CREACIÓN repartía: solo asignar categorías, "repartir" a mano o el reparto por
// regla. Una lámina subida sin categoría (lo normal) se quedaba en el maestro y ningún
// comercial la veía (caso real: la 784, "genuine compresas", que Fernando no encontraba
// en su catálogo). Se llama en cada creación; la hoja en blanco, al ponerle la imagen.
// Best-effort: si falla, la lámina se crea igual y queda en la bandeja "sin repartir".
async function repartirLaminaNueva(sheetId: number): Promise<void> {
  try { await repartirLamina(sheetId); }
  catch (e) { console.warn('[reparto] lámina nueva ' + sheetId + ':', (e as Error).message); }
}

// LISTA de laminas que este comercial NO quiere llevar (con quien y cuando lo decidio).
app.get('/api/catalogs/:id/excluidas', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT e.sheet_id, e.motivo, e.created_at,
             s.titulo, s.numero_fijo, s.miniatura_path, s.imagen_path,
             u.name AS quien
        FROM express_excluidas e
        JOIN sheets s ON s.id = e.sheet_id
        LEFT JOIN users u ON u.id = e.creado_por
       WHERE e.express_catalog_id = $1
       ORDER BY s.orden, s.id`, [Number(req.params.id)]);
    res.json({ success: true, total: r.rows.length, excluidas: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// READMITIR: quitar la exclusion y devolverle la lamina a su sitio.
app.post('/api/catalogs/:id/excluidas/readmitir', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.id);
    const ids = (req.body?.sheet_ids || []).map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n));
    if (!ids.length) { res.status(400).json({ success: false, error: 'No hay láminas seleccionadas' }); return; }
    await pool.query(`DELETE FROM express_excluidas WHERE express_catalog_id=$1 AND sheet_id = ANY($2::int[])`, [expressId, ids]);
    let devueltas = 0;
    for (const id of ids) { try { if (await insertarEnExpressPorPosicion(expressId, id, false)) devueltas++; } catch (_) {} }
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id=$1', [expressId]);
    res.json({ success: true, devueltas });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Copiar TODAS las laminas del maestro a un Express que ya existe, respetando su orden.
// Para los Express creados antes de que esto fuera el comportamiento por defecto, y para
// "empezar de cero desde el maestro" si te has liado quitando laminas.
app.post('/api/catalogs/:id/express-sheets/copiar-maestro', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.id);
    const c = await pool.query(`SELECT tipo, parent_id FROM catalogs WHERE id=$1`, [expressId]);
    if (!c.rows.length || c.rows[0].tipo !== 'express') { res.status(400).json({ success: false, error: 'Solo aplicable a catálogos Express' }); return; }
    if (!c.rows[0].parent_id) { res.status(400).json({ success: false, error: 'Express sin maestro padre' }); return; }
    // reemplazar=true: se vacia antes, para recuperar exactamente el orden del maestro.
    if (req.body?.reemplazar === true) {
      await pool.query(`DELETE FROM express_sheets WHERE express_catalog_id=$1`, [expressId]);
    }
    const base = await pool.query(
      `SELECT COALESCE(MAX(orden),0) AS m FROM express_sheets WHERE express_catalog_id=$1`, [expressId]);
    const r = await pool.query(
      // RESPETA las exclusiones del comercial: lo que ha dicho que no quiere llevar no se
      // le devuelve aunque se copie el maestro entero.
      `INSERT INTO express_sheets (express_catalog_id, sheet_id, orden)
       SELECT $1, s.id, $3 + ROW_NUMBER() OVER (ORDER BY s.orden, s.id)
         FROM sheets s
        WHERE s.catalog_id = $2 AND s.oculta = FALSE
          AND NOT EXISTS (SELECT 1 FROM express_excluidas e
                           WHERE e.express_catalog_id = $1 AND e.sheet_id = s.id)
       ON CONFLICT (express_catalog_id, sheet_id) DO NOTHING
       RETURNING id`, [expressId, c.rows[0].parent_id, Number(base.rows[0].m)]);
    const nExc = await pool.query(`SELECT COUNT(*)::int AS n FROM express_excluidas WHERE express_catalog_id=$1`, [expressId]);
    res.json({ success: true, anadidas: r.rowCount || 0, excluidas_respetadas: nExc.rows[0].n });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Reordena las laminas que YA estan en el Express siguiendo el orden del maestro.
// No cambia el conjunto (respeta exclusiones), solo el orden: las que se anadieron al
// final vuelven a su sitio logico. No destructivo: el comercial puede seguir arrastrando.
app.post('/api/catalogs/:id/express-reorder-como-maestro', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.id);
    const c = await pool.query(`SELECT tipo FROM catalogs WHERE id=$1`, [expressId]);
    if (!c.rows.length || c.rows[0].tipo !== 'express') {
      res.status(400).json({ success: false, error: 'Solo aplicable a catálogos Express' });
      return;
    }
    const r = await pool.query(`
      WITH ordenados AS (
        SELECT es.sheet_id, ROW_NUMBER() OVER (ORDER BY s.orden, s.id) AS nuevo
        FROM express_sheets es
        JOIN sheets s ON s.id = es.sheet_id
        WHERE es.express_catalog_id = $1
      )
      UPDATE express_sheets es
      SET orden = o.nuevo
      FROM ordenados o
      WHERE es.express_catalog_id = $1 AND es.sheet_id = o.sheet_id
    `, [expressId]);
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
    res.json({ success: true, reordenadas: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/catalogs/:id/express-sheets', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const expressId = Number(req.params.id);
    const { sheet_ids } = req.body;
    if (!Array.isArray(sheet_ids) || sheet_ids.length === 0) {
      res.status(400).json({ success: false, error: 'sheet_ids debe ser un array no vacio' });
      return;
    }
    // Verificar que el catalogo es express
    const c = await client.query(`SELECT tipo, parent_id FROM catalogs WHERE id = $1`, [expressId]);
    if (c.rows.length === 0 || c.rows[0].tipo !== 'express') {
      res.status(400).json({ success: false, error: 'Solo aplicable a catalogos Express' });
      return;
    }
    const parentId = c.rows[0].parent_id;
    if (!parentId) {
      res.status(400).json({ success: false, error: 'Express sin maestro padre' });
      return;
    }
    // Filtrar: solo aceptamos sheet_ids que SI pertenecen al maestro padre
    const validSheets = await client.query(
      `SELECT id FROM sheets WHERE catalog_id = $1 AND id = ANY($2::int[])`,
      [parentId, sheet_ids.map((x: any) => Number(x))]
    );
    const validIds = validSheets.rows.map((r: any) => r.id);
    if (validIds.length === 0) {
      res.status(400).json({ success: false, error: 'Ninguna lamina valida del maestro padre' });
      return;
    }
    await client.query('BEGIN');
    // Si se anade a mano, es que ya NO esta excluida: se levanta la exclusion.
    await client.query(
      `DELETE FROM express_excluidas WHERE express_catalog_id=$1 AND sheet_id = ANY($2::int[])`,
      [expressId, validIds]);
    // Orden actual maximo
    const maxR = await client.query(
      `SELECT COALESCE(MAX(orden),0) AS m FROM express_sheets WHERE express_catalog_id = $1`,
      [expressId]
    );
    let nextOrden = Number(maxR.rows[0].m) + 1;
    let anadidas = 0;
    for (const sid of validIds) {
      const ins = await client.query(
        `INSERT INTO express_sheets (express_catalog_id, sheet_id, orden)
         VALUES ($1, $2, $3)
         ON CONFLICT (express_catalog_id, sheet_id) DO NOTHING`,
        [expressId, sid, nextOrden]
      );
      if (ins.rowCount && ins.rowCount > 0) {
        nextOrden++;
        anadidas++;
      }
    }
    await client.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
    await client.query('COMMIT');
    res.json({ success: true, anadidas });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// DELETE quitar una lamina del Express (NO borra la lamina real del maestro)
app.delete('/api/catalogs/:cid/express-sheets/:sid', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.cid);
    const sheetId = Number(req.params.sid);
    const r = await pool.query(
      `DELETE FROM express_sheets WHERE express_catalog_id = $1 AND sheet_id = $2 RETURNING id`,
      [expressId, sheetId]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Esta lamina no estaba en el Express' });
      return;
    }
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// QUITAR varias láminas de un Express de golpe (siguen en el maestro). Reversible.
app.post('/api/catalogs/:id/express-sheets/quitar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const expressId = Number(req.params.id);
    const ids = (req.body?.sheet_ids || []).map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n));
    if (!ids.length) { res.status(400).json({ success: false, error: 'No hay láminas seleccionadas' }); return; }
    const c = await pool.query(`SELECT tipo FROM catalogs WHERE id=$1`, [expressId]);
    if (!c.rows.length || c.rows[0].tipo !== 'express') { res.status(400).json({ success: false, error: 'Solo aplicable a catálogos Express' }); return; }
    const r = await pool.query(`DELETE FROM express_sheets WHERE express_catalog_id=$1 AND sheet_id = ANY($2::int[])`, [expressId, ids]);
    // Queda registrado como EXCLUSION: ni el reparto automatico ni "copiar del maestro"
    // se las devolveran. Se puede readmitir desde la lista de excluidas.
    if (req.body?.excluir !== false) {
      await pool.query(
        `INSERT INTO express_excluidas (express_catalog_id, sheet_id, motivo, creado_por)
         SELECT $1, x, $2, $3 FROM UNNEST($4::int[]) AS x
         ON CONFLICT (express_catalog_id, sheet_id) DO NOTHING`,
        [expressId, (req.body?.motivo || null), req.user?.id || null, ids]);
    }
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id=$1', [expressId]);
    res.json({ success: true, quitadas: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// BORRAR DE VERDAD varias láminas de un maestro (con su imagen). Bloquea las que estén
// usadas en pedidos (para no perder historial) y las informa sin tocarlas.
app.post('/api/catalogs/:id/sheets/borrar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catId = Number(req.params.id);
    const ids = (req.body?.sheet_ids || []).map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n));
    if (!ids.length) { res.status(400).json({ success: false, error: 'No hay láminas seleccionadas' }); return; }
    const c = await pool.query(`SELECT tipo FROM catalogs WHERE id=$1`, [catId]);
    if (!c.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    if (c.rows[0].tipo === 'express') { res.status(400).json({ success: false, error: 'En un Express usa "quitar del Express", no borrar.' }); return; }
    // YA NO DESTRUYE: mueve a Papelera (por defecto) o al Fondo, igual que el borrado de
    // una en una. Antes esta via SI borraba fila + imagen sin vuelta atras.
    const destino: 'papelera' | 'fondo' = String(req.body?.destino || '') === 'fondo' ? 'fondo' : 'papelera';
    const destinoId = await idCatalogoEspecial(destino);
    if (!destinoId) { res.status(500).json({ success: false, error: 'No existe el catálogo ' + destino }); return; }
    const bloqueadas: any[] = [];
    let borradas = 0;
    for (const id of ids) {
      const s = await pool.query(`SELECT titulo, catalog_id FROM sheets WHERE id=$1`, [id]);
      if (!s.rows.length || s.rows[0].catalog_id !== catId) continue; // solo láminas de este catálogo
      // Las usadas en pedidos se mueven igual: al no borrarse nada, el historial no corre
      // peligro. Solo se avisa de cuáles son para que el admin lo sepa.
      const en = await pool.query(`SELECT COUNT(*)::int AS n FROM annotations WHERE sheet_id=$1`, [id]);
      const enPedidos = Number(en.rows[0].n) > 0;
      const ordR = await pool.query(`SELECT COALESCE(MAX(orden),0)+1 AS n FROM sheets WHERE catalog_id=$1`, [destinoId]);
      await pool.query(
        `UPDATE sheets SET catalog_id=$1, orden=$2,
                origen_catalog_id = COALESCE(origen_catalog_id, $3),
                retirada_at = NOW(), retirada_por = $4, updated_at = NOW()
          WHERE id=$5`,
        [destinoId, ordR.rows[0].n, catId, req.user?.id || null, id]);
      const exR = await pool.query('SELECT express_catalog_id FROM express_sheets WHERE sheet_id=$1', [id]);
      await pool.query('UPDATE sheets SET origen_express_ids=$1 WHERE id=$2',
        [JSON.stringify(exR.rows.map((x: any) => Number(x.express_catalog_id))), id]);
      await pool.query('DELETE FROM express_sheets WHERE sheet_id=$1', [id]);
      try { await logSheetChange('deleted', id, catId, s.rows[0].titulo, { movida_a: destino }, { id: req.user?.id, name: req.user?.name }); } catch (_) {}
      borradas++;
      if (enPedidos) bloqueadas.push({ id, titulo: s.rows[0].titulo, en_pedidos: true });
    }
    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id IN ($1,$2)', [catId, destinoId]);
    res.json({ success: true, borradas, bloqueadas, destino, catalog_id: destinoId });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// PUT reordenar laminas dentro del Express (drag&drop)
// Body: { sheet_ids: [12,34,56] }  -> ese sera el orden final
app.put('/api/catalogs/:cid/express-sheets/reorder', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const expressId = Number(req.params.cid);
    const { sheet_ids } = req.body;
    if (!Array.isArray(sheet_ids)) {
      res.status(400).json({ success: false, error: 'sheet_ids debe ser un array' });
      return;
    }
    await client.query('BEGIN');
    for (let i = 0; i < sheet_ids.length; i++) {
      await client.query(
        `UPDATE express_sheets SET orden = $1 WHERE express_catalog_id = $2 AND sheet_id = $3`,
        [i + 1, expressId, Number(sheet_ids[i])]
      );
    }
    await client.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [expressId]);
    await client.query('COMMIT');
    res.json({ success: true, reordenadas: sheet_ids.length });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// Editar lamina (titulo/notas/tags - sin tocar imagen)
app.put('/api/sheets/:id', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { titulo, notas, tags, enlace_externo_url, enlace_externo_titulo } = req.body;
    // Snapshot ANTES para saber que cambio
    const antesR = await pool.query('SELECT titulo, notas, tags FROM sheets WHERE id=$1', [id]);
    const antes = antesR.rows[0] || {};
    const r = await pool.query(
      `UPDATE sheets SET titulo=$1, notas=$2, tags=$3, enlace_externo_url=$4, enlace_externo_titulo=$5, updated_at=NOW()
       WHERE id=$6 RETURNING *`,
      [titulo, notas, tags, enlace_externo_url || null, enlace_externo_titulo || null, id]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Lamina no encontrada' });
      return;
    }
    // Solo loguear si algo cambio realmente
    const cambios: any = {};
    if (antes.titulo !== r.rows[0].titulo) cambios.titulo = { antes: antes.titulo, ahora: r.rows[0].titulo };
    if (antes.notas !== r.rows[0].notas) cambios.notas = { antes: antes.notas, ahora: r.rows[0].notas };
    if (antes.tags !== r.rows[0].tags) cambios.tags = { antes: antes.tags, ahora: r.rows[0].tags };
    if (Object.keys(cambios).length > 0) {
      await logSheetChange('updated_meta', id, r.rows[0].catalog_id, r.rows[0].titulo,
        cambios, { id: req.user?.id, name: req.user?.name });
    }
    res.json({ success: true, sheet: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Sustituir imagen de lamina (sin perder orden ni datos)
app.put('/api/sheets/:id/image', verifyToken, requireAdmin, upload.single('imagen'), async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No se ha subido ninguna imagen' });
      return;
    }
    // Capturar paths antiguos para borrar tras commit
    const oldR = await pool.query('SELECT imagen_path, miniatura_path FROM sheets WHERE id=$1', [id]);
    const oldImagen = oldR.rows[0]?.imagen_path;
    const oldMini = oldR.rows[0]?.miniatura_path;

    const nuevoPath = '/uploads/' + req.file.filename;
    // Corregir colores oscuros por perfil ICC embebido
    await prepararImagenLamina(req.file.path);
    // Regenerar miniatura tras sustituir imagen
    const nuevaMini = await generarMiniatura(req.file.path, req.file.filename);

    // SI LA LAMINA NO TENIA NOMBRE PROPIO, se lo damos ahora. Caso real: insertas una
    // "hoja en blanco" y luego le subes la imagen encima. La lamina se quedaba con el
    // titulo "(hoja en blanco)" y SIN tags, asi que era INVISIBLE al buscador — ni en el
    // maestro ni en el Express. La lamina estaba ahi, pero no habia forma de encontrarla.
    const metaR = await pool.query('SELECT titulo, tags FROM sheets WHERE id=$1', [id]);
    const tituloActual = String(metaR.rows[0]?.titulo || '').trim();
    const sinNombrePropio = !tituloActual || tituloActual === '(hoja en blanco)' || /^L[áa]mina \d+$/i.test(tituloActual);
    const tituloNuevo = sinNombrePropio
      ? (req.file.originalname.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim() || tituloActual)
      : null;

    const r = tituloNuevo
      ? await pool.query(
          `UPDATE sheets SET imagen_path=$1, miniatura_path=$2, titulo=$3, updated_at=NOW() WHERE id=$4 RETURNING *`,
          [nuevoPath, nuevaMini, tituloNuevo, id])
      : await pool.query(
          `UPDATE sheets SET imagen_path=$1, miniatura_path=$2, updated_at=NOW() WHERE id=$3 RETURNING *`,
          [nuevoPath, nuevaMini, id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Lamina no encontrada' });
      return;
    }
    // Borrar archivos antiguos del disco (no bloquea respuesta si falla)
    borrarUploadSeguro(oldImagen);
    borrarUploadSeguro(oldMini);
    await logSheetChange('updated_image', id, r.rows[0].catalog_id, r.rows[0].titulo,
      { imagen_path_nueva: nuevoPath, imagen_path_anterior: oldImagen },
      { id: req.user?.id, name: req.user?.name });
    // Era una HOJA EN BLANCO que acaba de recibir su imagen: ahora sí es una lámina
    // nueva de verdad y tiene que llegar a los comerciales (ver insert-blank).
    if (String(oldImagen || '').startsWith('/uploads/blank-')) await repartirLaminaNueva(id);
    // Sin tags no se encuentra por palabras (toallitas, aqua…): se generan con IA en
    // segundo plano, igual que en una subida normal. No bloquea la respuesta.
    if (!String(metaR.rows[0]?.tags || '').trim()) {
      generarTagsBackground(id, req.file.path, r.rows[0].titulo);
    }
    // v380 Imagen nueva sin etiqueta hecha (hoja en blanco que recibe su lamina): se prepara sola.
    // Si ya tenia pastillas no se toca (encolar lo comprueba): el admin decide si la rehace.
    void encolarEtiquetaAuto(id);
    res.json({ success: true, sheet: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Eliminar lamina
// Id del catalogo especial ('papelera' | 'fondo'). Se crean solos en el arranque.
async function idCatalogoEspecial(cual: 'papelera' | 'fondo'): Promise<number | null> {
  const r = await pool.query(`SELECT id FROM catalogs WHERE especial=$1 LIMIT 1`, [cual]);
  return r.rows.length ? Number(r.rows[0].id) : null;
}

// ENLACES ENTRANTES: que zonas-enlace de OTRAS laminas apuntan a esta (como pagina de
// destino o como pagina de regreso). Los enlaces guardan el ID de la lamina, asi que
// reordenar NO los rompe; pero si la lamina se quita del catalogo, el salto se queda
// huerfano y abriria el catalogo por la primera pagina sin avisar. Esto permite
// avisar ANTES de quitarla y poder arreglarlos.
app.get('/api/sheets/:id/enlaces-entrantes', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`
      SELECT z.id AS zone_id, z.link_label,
             (z.link_sheet_id = $1) AS es_destino,
             (z.link_back_sheet_id = $1) AS es_regreso,
             s.id AS desde_sheet_id, s.titulo AS desde_titulo, s.numero_fijo AS desde_numero,
             c.id AS desde_catalog_id, c.name AS desde_catalog
        FROM sheet_zones z
        JOIN sheets s ON s.id = z.sheet_id
        JOIN catalogs c ON c.id = s.catalog_id
       WHERE z.link_sheet_id = $1 OR z.link_back_sheet_id = $1
       ORDER BY c.name, s.orden`, [id]);
    res.json({ success: true, total: r.rows.length, enlaces: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// QUITAR una lamina. YA NO BORRA NADA: la mueve a Papelera (error) o al Fondo (retirada
// del catalogo pero sigue existiendo y se puede pedir). Antes era destructivo de verdad
// —borraba la fila Y el fichero del disco— y no habia forma de recuperarla.
// ?destino=fondo para retirarla; por defecto va a la papelera.
app.delete('/api/sheets/:id', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const destino: 'papelera' | 'fondo' = String(req.query.destino || '') === 'fondo' ? 'fondo' : 'papelera';
    const antesR = await pool.query('SELECT catalog_id, titulo, tags FROM sheets WHERE id=$1', [id]);
    if (!antesR.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    const antes = antesR.rows[0];
    const destinoId = await idCatalogoEspecial(destino);
    if (!destinoId) { res.status(500).json({ success: false, error: 'No existe el catálogo ' + destino }); return; }
    if (Number(antes.catalog_id) === destinoId) { res.status(400).json({ success: false, error: 'La lámina ya está ahí' }); return; }
    const ordR = await pool.query(`SELECT COALESCE(MAX(orden),0)+1 AS n FROM sheets WHERE catalog_id=$1`, [destinoId]);
    await pool.query(
      `UPDATE sheets SET catalog_id=$1, orden=$2,
              origen_catalog_id = COALESCE(origen_catalog_id, $3),
              retirada_at = NOW(), retirada_por = $4, updated_at = NOW()
        WHERE id=$5`,
      [destinoId, ordR.rows[0].n, antes.catalog_id, req.user?.id || null, id]);
    // Guardar en QUE Express estaba y quitarla de ellos: deja de repartirse a los
    // comerciales, pero al restaurar sabremos a cuales devolverla.
    const exR = await pool.query('SELECT express_catalog_id FROM express_sheets WHERE sheet_id=$1', [id]);
    const exIds = exR.rows.map((x: any) => Number(x.express_catalog_id));
    await pool.query('UPDATE sheets SET origen_express_ids=$1 WHERE id=$2', [JSON.stringify(exIds), id]);
    await pool.query('DELETE FROM express_sheets WHERE sheet_id=$1', [id]);
    await pool.query('UPDATE catalogs SET updated_at=NOW() WHERE id IN ($1,$2)', [antes.catalog_id, destinoId]);
    await logSheetChange('deleted', id, antes.catalog_id, antes.titulo,
      { tags: antes.tags, movida_a: destino }, { id: req.user?.id, name: req.user?.name });
    res.json({ success: true, destino, catalog_id: destinoId });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// RESTAURAR: devuelve la lamina a su catalogo de origen (o al que se indique).
app.post('/api/sheets/:id/restaurar', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const s = await pool.query('SELECT catalog_id, origen_catalog_id, origen_express_ids, titulo FROM sheets WHERE id=$1', [id]);
    if (!s.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    const destinoId = Number(req.body?.catalog_id) || Number(s.rows[0].origen_catalog_id) || null;
    if (!destinoId) { res.status(400).json({ success: false, error: 'No se sabe a qué catálogo devolverla: elige uno' }); return; }
    const ok = await pool.query(`SELECT 1 FROM catalogs WHERE id=$1 AND especial IS NULL`, [destinoId]);
    if (!ok.rows.length) { res.status(400).json({ success: false, error: 'Catálogo de destino no válido' }); return; }
    const ordR = await pool.query(`SELECT COALESCE(MAX(orden),0)+1 AS n FROM sheets WHERE catalog_id=$1`, [destinoId]);
    // Devolverla tambien a los EXPRESS de los que salio: si no, vuelve al maestro pero
    // los comerciales se quedan sin ella y no se entera nadie (paso de verdad).
    const exPrev: number[] = Array.isArray(s.rows[0].origen_express_ids) ? s.rows[0].origen_express_ids : [];
    await pool.query(
      `UPDATE sheets SET catalog_id=$1, orden=$2, retirada_at=NULL, retirada_por=NULL,
              origen_catalog_id=NULL, origen_express_ids=NULL, numero_fijo=NULL, updated_at=NOW() WHERE id=$3`,
      [destinoId, ordR.rows[0].n, id]);
    const vueltos: number[] = [];
    for (const exId of exPrev) {
      try { if (await insertarEnExpressPorPosicion(Number(exId), id, false)) vueltos.push(Number(exId)); }
      catch (e) { console.warn('[restaurar] no se pudo devolver al express', exId, (e as Error).message); }
    }
    await logSheetChange('updated_meta', id, destinoId, s.rows[0].titulo,
      { restaurada: true, express: vueltos }, { id: req.user?.id, name: req.user?.name });
    res.json({ success: true, catalog_id: destinoId, express_devueltos: vueltos });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// OCULTAR / MOSTRAR una lámina (Fernando, 30-oct-2026: pulseras sin grabadora láser). A diferencia del Fondo, se queda en su
// sitio, con su número y en sus Express: al mostrarla vuelve tal cual. Se toca el updated_at de los CATÁLOGOS (para que las
// tablets actualicen su copia), no el de la lámina: vurl lo usa para la caché de la imagen, y la imagen no ha cambiado.
app.put('/api/sheets/:id/oculta', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const oculta = req.body?.oculta === true;
    const r = await pool.query('UPDATE sheets SET oculta=$1 WHERE id=$2 RETURNING catalog_id, titulo', [oculta, id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    await pool.query(
      `UPDATE catalogs SET updated_at=NOW()
        WHERE id=$1 OR id IN (SELECT express_catalog_id FROM express_sheets WHERE sheet_id=$2)`,
      [r.rows[0].catalog_id, id]);
    await logSheetChange('updated_oculta', id, r.rows[0].catalog_id, r.rows[0].titulo, { oculta },
      { id: req.user?.id, name: req.user?.name });
    res.json({ success: true, oculta });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// Ids de las láminas ocultas: las tablets marcan con esto su copia descargada, que sin cobertura no puede preguntar.
app.get('/api/sheets-ocultas', verifyToken, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('SELECT id FROM sheets WHERE oculta = TRUE');
    res.json({ success: true, ids: r.rows.map((x: any) => Number(x.id)) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ELIMINAR DEFINITIVAMENTE (solo desde la papelera). Esto SI destruye: fila + ficheros.
app.delete('/api/sheets/:id/definitivo', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const pap = await idCatalogoEspecial('papelera');
    const s = await pool.query('SELECT catalog_id, titulo, tags FROM sheets WHERE id=$1', [id]);
    if (!s.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    if (Number(s.rows[0].catalog_id) !== pap) {
      res.status(400).json({ success: false, error: 'Solo se puede eliminar definitivamente desde la papelera' }); return;
    }
    const r = await pool.query('DELETE FROM sheets WHERE id=$1 RETURNING imagen_path, miniatura_path', [id]);
    borrarUploadSeguro(r.rows[0].imagen_path);
    borrarUploadSeguro(r.rows[0].miniatura_path);
    await logSheetChange('deleted', id, s.rows[0].catalog_id, s.rows[0].titulo,
      { definitivo: true }, { id: req.user?.id, name: req.user?.name });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// VACIAR la papelera entera (definitivo). Devuelve cuantas se eliminaron.
app.delete('/api/papelera/vaciar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const pap = await idCatalogoEspecial('papelera');
    if (!pap) { res.status(500).json({ success: false, error: 'No existe la papelera' }); return; }
    const r = await pool.query('DELETE FROM sheets WHERE catalog_id=$1 RETURNING imagen_path, miniatura_path', [pap]);
    for (const f of r.rows) { borrarUploadSeguro(f.imagen_path); borrarUploadSeguro(f.miniatura_path); }
    res.json({ success: true, eliminadas: r.rowCount || 0 });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// Estado de papelera y fondo: cuantas hay y cuantas llevan mucho tiempo (recordatorio).
app.get('/api/papelera/estado', verifyToken, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT c.especial, COUNT(s.id)::int AS n, c.id AS catalog_id,
             COUNT(s.id) FILTER (WHERE s.retirada_at < NOW() - INTERVAL '6 months')::int AS antiguas
        FROM catalogs c LEFT JOIN sheets s ON s.catalog_id = c.id
       WHERE c.especial IS NOT NULL GROUP BY c.especial, c.id`);
    const out: any = {};
    r.rows.forEach((x: any) => { out[x.especial] = { catalog_id: x.catalog_id, total: x.n, antiguas: x.antiguas }; });
    res.json({ success: true, ...out });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// AI-TAGS - regenerar tags de una lamina concreta y backfill
// ============================================================================

// Regenera tags de UNA lamina (sincrono; el llamador espera unos segundos).
// Devuelve los tags generados.
app.post('/api/sheets/:id/regenerate-tags', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const s = await pool.query('SELECT id, titulo, imagen_path FROM sheets WHERE id = $1', [id]);
    if (s.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Lamina no encontrada' });
      return;
    }
    const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) {
      res.status(400).json({ success: false, error: 'La imagen no existe en disco' });
      return;
    }
    const tags = await generarTagsIA(abs, s.rows[0].titulo);
    if (!tags) {
      res.status(500).json({ success: false, error: 'La IA no devolvio tags (revisa OPENAI_API_KEY o intenta de nuevo)' });
      return;
    }
    await pool.query('UPDATE sheets SET tags = $1, updated_at = NOW() WHERE id = $2', [tags, id]);
    res.json({ success: true, tags });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Backfill: genera tags para laminas SIN tags. limit por peticion (default 20).
// Idempotente y llamable en bucle desde el frontend hasta agotar.
app.post('/api/admin/backfill-tags', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const pend = await pool.query(
      `SELECT id, titulo, imagen_path FROM sheets
       WHERE (tags IS NULL OR tags = '') AND imagen_path IS NOT NULL
       ORDER BY id
       LIMIT $1`,
      [limit]
    );
    let ok = 0, ko = 0;
    const fallos: any[] = [];
    for (const row of pend.rows) {
      const abs = resolverRutaImagen(row.imagen_path, UPLOADS_DIR);
      if (!abs || !fs.existsSync(abs)) { ko++; fallos.push({ id: row.id, motivo: 'no en disco' }); continue; }
      const tags = await generarTagsIA(abs, row.titulo);
      if (!tags) { ko++; fallos.push({ id: row.id, motivo: 'IA sin respuesta' }); continue; }
      await pool.query('UPDATE sheets SET tags = $1, updated_at = NOW() WHERE id = $2 AND (tags IS NULL OR tags = $3)', [tags, row.id, '']);
      ok++;
    }
    const restantesR = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sheets WHERE (tags IS NULL OR tags = '') AND imagen_path IS NOT NULL`
    );
    res.json({ success: true, procesadas: pend.rows.length, ok, fallidas: ko, restantes: restantesR.rows[0].n, fallos: fallos.slice(0, 10) });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ============================================================================
// Match por NOMBRE/modelo: fallback cuando la lamina no trae Codigo Nacional
// (tipico en gafas de presbicia, gafas de sol, accesorios...). La IA lee el
// modelo ("Gafas Verona") y aqui lo casamos contra products.nombre exigiendo
// que TODAS las palabras significativas aparezcan (en cualquier orden).
// Devuelve { producto, ambiguo } — ambiguo=true si el modelo tiene varias
// variantes en Sage (p.ej. +1.0..+3.0), en cuyo caso enlazamos a la 1a como
// referencia de familia pero avisamos de que hay que afinar dioptria/color.
// ============================================================================
const STOPWORDS_MATCH = new Set([
  'gafa', 'gafas', 'de', 'del', 'la', 'el', 'los', 'las', 'con', 'sin', 'para',
  'y', 'o', 'a', 'en', 'por', 'un', 'una', 'modelo', 'pack', 'unidad', 'unidades',
  'ud', 'uds', 'expositor', 'surtido', 'color', 'colores', 'talla', 'nuevo', 'nueva'
]);
async function matchProductoPorNombre(descripcion: string | null): Promise<{ producto: any; ambiguo: boolean } | null> {
  if (!descripcion) return null;
  const palabras = descripcion
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // quitar acentos
    .replace(/[^a-z0-9+\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOPWORDS_MATCH.has(w));
  if (palabras.length === 0) return null;
  // Construir condicion AND: nombre debe contener cada palabra clave
  const conds = palabras.map((_, i) => `LOWER(nombre) LIKE '%' || $${i + 1} || '%'`).join(' AND ');
  const r = await pool.query(
    `SELECT id, codigo, nombre, precio_pvf_1, precio_pvpr_1, activo
     FROM products WHERE ${conds} ORDER BY nombre LIMIT 20`,
    palabras
  );
  if (r.rows.length === 0) return null;
  return { producto: r.rows[0], ambiguo: r.rows.length > 1 };
}

// ============================================================================
// FAMILIAS con variantes (gafas de presbicia: color x graduacion).
// Dado un "ref" (modelo, ej. "verona"), busca todos sus SKUs en products y los
// descompone en ejes: graduacion (parseada del "+X.X" del nombre) y color
// (los tokens que VARIAN entre SKUs; si no varia ninguno -> sin eje color).
// Devuelve la estructura lista para pintar selectores en el visor del cliente.
// ============================================================================
const STOPWORDS_FAMILIA = new Set([
  'gafa', 'gafas', 'modelo', 'mujer', 'hombre', 'unisex', 'presbicia', 'lectura',
  'vista', 'cansada', 'de', 'para', 'con', 'sin', 'la', 'el', 'los', 'las', 'und', 'uds'
]);
const COLORES_CONOCIDOS = new Set([
  'AZUL', 'ROJO', 'ROJA', 'ROSA', 'BEIGE', 'NEGRO', 'NEGRA', 'VERDE', 'NARANJA',
  'CARNE', 'BLANCO', 'BLANCA', 'AMARILLO', 'MORADO', 'GRIS', 'MARRON', 'CAREY',
  'TRANSPARENTE', 'LILA', 'CELESTE', 'FUCSIA', 'DORADO', 'PLATA', 'VIOLETA',
  'TURQUESA', 'NUDE', 'CORAL', 'AZULES', 'GRANATE'
]);
function gradNum(g: string): number { return parseFloat(g.replace('+', '')) || 0; }

// Descompone un nombre de producto en sus EJES (formato/graduacion/talla/color)
// reconocidos por patron, y devuelve la "base" (nombre sin esos ejes) que sirve
// para agrupar SKUs de una misma familia sin mezclar productos distintos.
function extraerEjesProducto(nombreRaw: string): { ejes: Record<string, string>; base: string } {
  const nombre = (nombreRaw || '').toUpperCase();
  const ejes: Record<string, string> = {};
  let base = nombre;

  // FORMATO: expositor completo vs unidad suelta (prefijo EXP. / EXPOSITOR)
  ejes.formato = /\bEXP\.?\b|EXPOSITOR/.test(nombre) ? 'Expositor completo' : 'Suelto';
  base = base.replace(/\bEXP\.?\b|EXPOSITOR(ES)?/g, ' ');

  // GRADUACION +X.X (gafas de presbicia)
  const g = nombre.match(/\+\s?(\d)(?:[.,](\d))?/);
  if (g) { ejes.graduacion = `+${g[1]}.${g[2] || '0'}`; base = base.replace(/\+\s?\d(?:[.,]\d)?/g, ' '); }

  // TALLA: T/XX o T-XX (guantes), TALLA XX, o rango (35-40).
  // Normalizamos "T/GRD"/"T-G" etc. tal cual aparecen; el separador / o - da igual.
  const t1 = nombre.match(/\bT[\/\-]\s?([A-ZÑ0-9]+)/);
  const t2 = nombre.match(/\bTALLA\s+([A-Z0-9]+)/);
  const t3 = nombre.match(/\((\d{2,3})\s*-\s*(\d{2,3})\)/);
  if (t1) ejes.talla = t1[1];
  else if (t2) ejes.talla = t2[1];
  else if (t3) ejes.talla = `${t3[1]}-${t3[2]}`;
  if (ejes.talla) {
    base = base.replace(/\bT[\/\-]\s?[A-ZÑ0-9]+/g, ' ')
               .replace(/\bTALLA\s+[A-Z0-9]+/g, ' ')
               .replace(/\(\d{2,3}\s*-\s*\d{2,3}\)/g, ' ');
  }

  // COLOR: *XXX* entre asteriscos, o una palabra de color conocida
  const cAst = nombre.match(/\*([^*]+)\*/);
  if (cAst) { ejes.color = cAst[1].trim(); base = base.replace(/\*[^*]+\*/g, ' '); }
  else {
    const tok = nombre.replace(/[^A-ZÑ\s]/g, ' ').split(/\s+/).find(t => COLORES_CONOCIDOS.has(t));
    if (tok) { ejes.color = tok; base = base.replace(new RegExp('\\b' + tok + '\\b'), ' '); }
  }

  // BASE limpia: quitar cantidades entre parentesis, simbolos y stopwords genericas
  base = base
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^A-ZÑ0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2 && !STOPWORDS_FAMILIA.has(t.toLowerCase()))
    .join(' ')
    .trim();

  return { ejes, base };
}

// Ejes en el orden en que se muestran los selectores al cliente
const EJES_DEF: Array<{ key: string; label: string }> = [
  { key: 'color', label: 'Color' },
  { key: 'talla', label: 'Talla' },
  { key: 'graduacion', label: 'Graduación' },
  { key: 'formato', label: 'Formato' }
];

async function resolverFamilia(ref: string | null): Promise<any | null> {
  if (!ref) return null;
  const palabras = ref
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9+\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOPWORDS_FAMILIA.has(w) && !/^\+?\d/.test(w));
  if (palabras.length === 0) return null;
  // Cada palabra: subcadena O parecida por trigramas (tolera erratas "ellorca"->"llorca").
  // Igual criterio que /api/products/search. Orden de palabras ya indiferente (AND).
  const conds = palabras.map((_, i) => `(LOWER(nombre) LIKE '%' || $${i + 1} || '%' OR word_similarity($${i + 1}, LOWER(nombre)) > 0.45)`).join(' AND ');
  const r = await pool.query(
    `SELECT id, codigo, nombre, ean, precio_pvf_1, precio_pvpr_1, precio_pvf, activo
     FROM products WHERE ${conds} AND activo = TRUE ORDER BY nombre LIMIT 200`,
    palabras
  );
  if (r.rows.length === 0) return null;

  // Agrupar por BASE: productos con la misma base son la misma familia.
  // Asi NO mezclamos productos distintos de una marca (Fixotape tira nasal != venda).
  const grupos = new Map<string, any[]>();
  for (const p of r.rows) {
    const { ejes, base } = extraerEjesProducto(p.nombre);
    if (!base) continue;
    if (!grupos.has(base)) grupos.set(base, []);
    grupos.get(base)!.push({ p, ejes });
  }
  if (grupos.size === 0) return null;

  // Elegir el grupo que MEJOR casa con lo que leyo la IA (mas palabras del ref en la base),
  // desempatando por numero de variantes.
  let mejor: { base: string; items: any[] } | null = null;
  let mejorScore = -1;
  for (const [base, items] of grupos) {
    const bl = base.toLowerCase();
    const score = palabras.filter(w => bl.includes(w)).length * 1000 + items.length;
    if (score > mejorScore) { mejorScore = score; mejor = { base, items }; }
  }
  if (!mejor) return null;
  const items = mejor.items;

  const variantes = items.map(({ p, ejes }: any) => ({
    product_id: p.id,
    codigo: p.codigo,
    nombre: p.nombre,
    ean: p.ean,
    ejes,                                            // { color, talla, graduacion, formato }
    pvf: p.precio_pvf_1 ?? p.precio_pvf ?? null,
    pvpr: p.precio_pvpr_1 ?? null
  }));

  // Solo son "ejes a elegir" los que tienen MAS DE UN valor distinto
  const ejes: Array<{ key: string; label: string; valores: string[] }> = [];
  for (const def of EJES_DEF) {
    let valores = Array.from(new Set(items.map((it: any) => it.ejes[def.key]).filter(Boolean)));
    if (def.key === 'graduacion') valores = valores.sort((a, b) => gradNum(a) - gradNum(b));
    // Si lo que distingue no es un color de verdad (HOMBRE/MUJER, DEMI…), no lo llamamos
    // "Color": el comercial vería "Color: HOMBRE, MUJER" y no tendría ningún sentido.
    let label = def.label;
    if (def.key === 'color' && !valores.some((v: any) => COLORES_CONOCIDOS.has(String(v).toUpperCase()))) label = 'Variante';
    if (valores.length > 1) ejes.push({ key: def.key, label, valores });
  }

  return {
    ref,
    modelo: mejor.base,
    n_variantes: variantes.length,
    ejes,          // selectores a mostrar (0..N). Si esta vacio, es 1 solo producto.
    variantes
  };
}

// Igual que resolverFamilia pero a partir de una LISTA CONCRETA de product_ids que el
// admin ha curado a mano. Reusa la extraccion de ejes; no busca por nombre (cero adivinar).
// Deduce la VARIANTE (normalmente el color) por DIFERENCIA entre los nombres de la familia.
// COLORES_CONOCIDOS es una lista cerrada: si entra un color nuevo de Sage ("PEACH", "TEJA"...)
// no se reconocía, la mitad de la familia se quedaba sin color y el selector desaparecía
// (caso real: GAFA ESMIRNA CAREY / PEACH → solo salía Graduación y no se podía elegir color).
// Aquí: los tokens que están en TODOS los productos son el modelo; lo que queda distingue.
// Esa palabra ES la variante, se llame como se llame. Solo se aplica si el residuo parece
// un color/variante (1-2 palabras, solo letras): así no inventamos ejes con números de modelo.
function _deducirVariantePorDiferencia(variantes: any[]): void {
  if (!Array.isArray(variantes) || variantes.length < 2) return;
  const tokensDe = (nombre: string): string[] => {
    const s = (nombre || '').toUpperCase()
      .replace(/\+\s?\d(?:[.,]\d)?/g, ' ')            // graduación
      .replace(/\bT[\/\-]\s?[A-ZÑ0-9]+/g, ' ')        // talla T/XX
      .replace(/\bTALLA\s+[A-Z0-9]+/g, ' ')
      .replace(/\(\d{2,3}\s*-\s*\d{2,3}\)/g, ' ')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[^A-ZÑ0-9\s]/g, ' ');
    // OJO: aquí NO se filtran las palabras genéricas (gafa, mujer, hombre…). Para hallar la
    // diferencia no hace falta: lo genérico es común a todos y se descarta solo en el paso
    // siguiente. Filtrarlas se cargaba familias que se distinguen justo por eso
    // (PLANTILLA GEL HOMBRE / MUJER se quedaba sin selector).
    return s.split(/\s+/).filter(t => t.length >= 2);
  };
  const listas = variantes.map(v => tokensDe(v.nombre));
  if (listas.some(l => l.length === 0)) return;
  const comunes = new Set(listas[0].filter(t => listas.every(l => l.includes(t))));
  const restos = listas.map(l => Array.from(new Set(l.filter(t => !comunes.has(t)))).join(' ').trim());
  const pareceVariante = (s: string) => {
    const t = s.split(' ').filter(Boolean);
    return t.length >= 1 && t.length <= 2 && t.every(x => /^[A-ZÑ]+$/.test(x));
  };
  if (!restos.every(r => !r || pareceVariante(r))) return;   // residuo raro → no inventamos nada
  if (new Set(restos.filter(Boolean)).size < 2) return;      // no hay nada que elegir
  variantes.forEach((v, i) => {
    if (!v.ejes.color && restos[i]) v.ejes.color = restos[i];
  });
}

async function resolverFamiliaPorIds(ids: number[]): Promise<any | null> {
  const limpios = Array.from(new Set((ids || []).map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)));
  if (limpios.length === 0) return null;
  const r = await pool.query(
    `SELECT id, codigo, nombre, ean, precio_pvf_1, precio_pvpr_1, precio_pvf, activo
     FROM products WHERE id = ANY($1::int[])`,
    [limpios]
  );
  if (r.rows.length === 0) return null;
  // Mantener el orden en que el admin los guardo
  const porId = new Map<number, any>(r.rows.map((p: any) => [p.id, p]));
  const ordenados = limpios.map(id => porId.get(id)).filter(Boolean);
  const variantes = ordenados.map((p: any) => {
    const { ejes } = extraerEjesProducto(p.nombre);
    return {
      product_id: p.id, codigo: p.codigo, nombre: p.nombre, ean: p.ean,
      ejes, pvf: p.precio_pvf_1 ?? p.precio_pvf ?? null, pvpr: p.precio_pvpr_1 ?? null,
      activo: p.activo
    };
  });
  _deducirVariantePorDiferencia(variantes);   // color nuevo de Sage que no está en la lista
  const ejes: Array<{ key: string; label: string; valores: string[] }> = [];
  for (const def of EJES_DEF) {
    let valores = Array.from(new Set(variantes.map((v: any) => v.ejes[def.key]).filter(Boolean)));
    if (def.key === 'graduacion') valores = valores.sort((a, b) => gradNum(a) - gradNum(b));
    // Si lo que distingue no es un color de verdad (HOMBRE/MUJER, DEMI…), no lo llamamos
    // "Color": el comercial vería "Color: HOMBRE, MUJER" y no tendría ningún sentido.
    let label = def.label;
    if (def.key === 'color' && !valores.some((v: any) => COLORES_CONOCIDOS.has(String(v).toUpperCase()))) label = 'Variante';
    if (valores.length > 1) ejes.push({ key: def.key, label, valores });
  }
  // Modelo = base comun mas frecuente (solo etiqueta informativa)
  const bases = ordenados.map((p: any) => extraerEjesProducto(p.nombre).base);
  const modelo = bases.sort((a, b) => bases.filter(x => x === b).length - bases.filter(x => x === a).length)[0] || '';
  return { ref: null, modelo, n_variantes: variantes.length, ejes, variantes };
}

// ============================================================================
// AI-ZONES - Detecta productos en una lamina y devuelve zonas propuestas
// con product_id sugerido por match con codigo Sage. NO guarda nada en BD:
// solo devuelve el JSON para que el usuario revise y confirme.
// ============================================================================
app.post('/api/sheets/:id/detect-zones-ia', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const s = await pool.query('SELECT id, titulo, imagen_path FROM sheets WHERE id = $1', [id]);
    if (s.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Lamina no encontrada' });
      return;
    }
    const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) {
      res.status(400).json({ success: false, error: 'La imagen no existe en disco' });
      return;
    }
    const t0 = Date.now();
    const zonas = await detectarZonasIA(abs);
    if (zonas === null) {
      res.status(500).json({ success: false, error: 'La IA no respondio. Revisa OPENAI_API_KEY o reintenta.' });
      return;
    }
    // Match Sage con multiples variantes del CN (6 o 7 digitos con o sin ceros)
    const buscarProductoPorCN = async (cn: string): Promise<any> => {
      // Variantes a probar en orden de preferencia
      const variantes = new Set<string>();
      const digitos = cn.replace(/\D/g, '');
      if (!digitos) return null;
      variantes.add(digitos);                                          // 2059856
      if (digitos.length === 7) variantes.add(digitos.substring(0, 6)); // 205985 (quita digito control)
      if (digitos.length === 6) variantes.add(digitos + '0');           // 2059850 (por si faltaba control)
      variantes.add(digitos.replace(/^0+/, ''));                       // sin ceros a la izquierda
      // Rellenar con 0 a 6 y 7 digitos por si BD usa padding
      variantes.add(digitos.padStart(6, '0'));
      variantes.add(digitos.padStart(7, '0'));
      const arr = Array.from(variantes).filter(v => v.length >= 4);
      // 1) Match exacto por codigo o codigo_alt_1 con cualquiera de las variantes
      const exact = await pool.query(
        `SELECT id, codigo, nombre, precio_pvf_1, precio_pvpr_1, activo
         FROM products
         WHERE codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]) OR codigo_alt_2 = ANY($1::text[])
         LIMIT 1`,
        [arr]
      );
      if (exact.rows.length > 0) return exact.rows[0];
      // 2) Match por prefijo (LIKE) por si el CN varia en el ultimo digito
      if (digitos.length >= 5) {
        const prefijo = digitos.substring(0, 6);
        const like = await pool.query(
          `SELECT id, codigo, nombre, precio_pvf_1, precio_pvpr_1, activo
           FROM products
           WHERE codigo LIKE $1 || '%' OR codigo_alt_1 LIKE $1 || '%'
           LIMIT 1`,
          [prefijo]
        );
        if (like.rows.length > 0) return like.rows[0];
      }
      return null;
    };
    const enriquecidas = await Promise.all(zonas.map(async (z) => {
      let productoSugerido: any = null;
      if (z.codigo_nacional) {
        productoSugerido = await buscarProductoPorCN(z.codigo_nacional);
      }
      // Si no hubo match por CN, probar con codigo del fabricante como respaldo.
      // Probamos con y SIN separadores (puntos/guiones): p.ej. Beter imprime "14.302"
      // pero en Sage esta guardado como "14302". Asi mejora el match de ese laboratorio.
      if (!productoSugerido && z.codigo_fabricante) {
        const fabRaw = z.codigo_fabricante.replace(/\s/g, '');
        const fabNorm = z.codigo_fabricante.replace(/[.\s\-\/]/g, '');
        const fabVars = Array.from(new Set([fabRaw, fabNorm].filter((v: string) => v && v.length >= 3)));
        if (fabVars.length > 0) {
          const r = await pool.query(
            `SELECT id, codigo, nombre, precio_pvf_1, precio_pvpr_1, activo
             FROM products
             WHERE codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]) OR codigo_alt_2 = ANY($1::text[])
             LIMIT 1`,
            [fabVars]
          );
          if (r.rows.length > 0) productoSugerido = r.rows[0];
        }
        // Si no casó por codigo/alt, buscar la referencia DENTRO DEL NOMBRE: algunos labs
        // (Beter) imprimen la ref como "REF. 40051" pero el codigo Sage es otro (188109).
        // Solo la aceptamos si el match es INEQUIVOCO (una sola coincidencia).
        if (!productoSugerido && fabNorm && fabNorm.length >= 4) {
          const rn = await pool.query(
            `SELECT id, codigo, nombre, precio_pvf_1, precio_pvpr_1, activo
             FROM products WHERE nombre ILIKE '%' || $1 || '%' ORDER BY activo DESC LIMIT 2`,
            [fabNorm]
          );
          if (rn.rows.length === 1) productoSugerido = rn.rows[0];
        }
      }
      // Ultimo respaldo: match por NOMBRE/modelo (gafas, accesorios sin CN)
      let matchAmbiguo = false;
      let familiaRef: string | null = null;
      let familia: any = null;
      if (!productoSugerido) {
        const porNombre = await matchProductoPorNombre(z.descripcion);
        if (porNombre) { productoSugerido = porNombre.producto; matchAmbiguo = porNombre.ambiguo; }
      }
      // Si el modelo tiene VARIAS variantes (color/graduacion), es una FAMILIA:
      // en vez de fijar un SKU concreto, proponemos la familia para que el cliente elija.
      if (matchAmbiguo && z.descripcion) {
        const fam = await resolverFamilia(z.descripcion);
        if (fam && fam.variantes.length > 1) {
          familiaRef = z.descripcion;
          familia = { modelo: fam.modelo, ejes: fam.ejes, n_variantes: fam.n_variantes };
          productoSugerido = null; // la familia manda; no fijamos un SKU
        }
      }
      return { ...z, producto_sugerido: productoSugerido, match_ambiguo: matchAmbiguo, familia_ref: familiaRef, familia };
    }));
    res.json({
      success: true,
      zonas: enriquecidas,
      total_detectadas: enriquecidas.length,
      con_match_sage: enriquecidas.filter(z => z.producto_sugerido).length,
      duracion_ms: Date.now() - t0
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Guarda en lote las zonas confirmadas por el usuario. Body: { zonas: [{ x, y, ancho, alto, product_id, etiqueta }] }
// Sustituye TODAS las zonas de la lamina (borra las anteriores).
app.post('/api/sheets/:id/save-zones', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const zonas = Array.isArray(req.body?.zonas) ? req.body.zonas : [];
    const s = await pool.query('SELECT id FROM sheets WHERE id = $1', [id]);
    if (s.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Lamina no encontrada' });
      return;
    }
    // Borrar las anteriores en la misma transaccion
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM sheet_zones WHERE sheet_id = $1', [id]);
      let orden = 0;
      const insertadas: any[] = [];
      for (const z of zonas) {
        const x = Number(z.x), y = Number(z.y), ancho = Number(z.ancho), alto = Number(z.alto);
        if (!isFinite(x) || !isFinite(y) || !isFinite(ancho) || !isFinite(alto) || ancho < 0.5 || alto < 0.5) continue;
        const productId = z.product_id != null ? Number(z.product_id) : null;
        const etiqueta = z.etiqueta ? String(z.etiqueta).trim().substring(0, 150) : null;
        const familiaRef = z.familia_ref ? String(z.familia_ref).trim().substring(0, 120) : null;
        const r = await client.query(
          `INSERT INTO sheet_zones (sheet_id, product_id, x, y, ancho, alto, etiqueta, orden, familia_ref)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [id, productId, x, y, ancho, alto, etiqueta, orden++, familiaRef]
        );
        insertadas.push(r.rows[0]);
      }
      await client.query('COMMIT');
      res.json({ success: true, zonas: insertadas, total: insertadas.length });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ----------------------------------------------------------------------------
// BACKFILL de deteccion de zonas: procesa laminas que aun no han pasado por
// la IA Y no tienen ninguna zona todavia. Guarda directamente las zonas
// propuestas en sheet_zones (con product_id si hubo match Sage, o null si no).
// Idempotente: llama en bucle hasta que restantes = 0.
// ----------------------------------------------------------------------------
// Diagnostico rapido: prueba la IA con UNA lamina y devuelve el error crudo si lo hay
app.get('/api/admin/detect-zones-diag', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sid = req.query.id ? Number(req.query.id) : null;
    const r = sid
      ? await pool.query(`SELECT id, titulo, imagen_path FROM sheets WHERE id = $1`, [sid])
      : await pool.query(
          `SELECT s.id, s.titulo, s.imagen_path FROM sheets s
           WHERE s.imagen_path IS NOT NULL
           ORDER BY s.id
           LIMIT 1`
        );
    if (r.rows.length === 0) {
      res.json({ success: false, error: 'No hay laminas' });
      return;
    }
    const sh = r.rows[0];
    const abs = resolverRutaImagen(sh.imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) {
      res.json({ success: false, error: 'archivo no existe: ' + abs });
      return;
    }
    const t0 = Date.now();
    const zonas = await detectarZonasIA(abs);
    const dur = Date.now() - t0;
    const errIA = ultimoErrorIA();

    // Para cada producto detectado, mostrar que lee la IA y contra que casa (debug de match)
    const detalle: any[] = [];
    for (const z of (zonas || [])) {
      const cn = z.codigo_nacional;
      const fab = z.codigo_fabricante;
      // Que encontrariamos buscando por codigo/codigo_alt (match actual)
      const porCodigo = await pool.query(
        `SELECT id, codigo, nombre FROM products
         WHERE codigo = $1 OR codigo_alt_1 = $1 OR codigo_alt_2 = $1
            OR codigo = $2 OR codigo_alt_1 = $2 OR codigo_alt_2 = $2 LIMIT 1`,
        [cn || '', (fab || '').replace(/\s/g, '')]
      );
      // Que encontrariamos buscando el CN en EAN (donde Sage guarda el codigo nacional)
      const porEan = cn ? await pool.query(
        `SELECT id, codigo, nombre, ean FROM products WHERE ean = $1 OR ean LIKE $1 || '%' LIMIT 1`,
        [cn]
      ) : { rows: [] };
      // Que encontrariamos buscando la descripcion en el nombre del producto (gafas por modelo)
      const desc = (z.descripcion || '').trim();
      const porNombre = desc.length >= 4 ? await pool.query(
        `SELECT id, codigo, nombre FROM products WHERE LOWER(nombre) LIKE '%' || LOWER($1) || '%' LIMIT 2`,
        [desc.substring(0, 40)]
      ) : { rows: [] };
      detalle.push({
        lee: { cn, fab, descripcion: desc.substring(0, 50) },
        match_por_codigo: porCodigo.rows[0] || null,
        match_por_ean: porEan.rows[0] || null,
        match_por_nombre: porNombre.rows.map((r: any) => r.nombre)
      });
    }

    res.json({
      success: zonas !== null,
      sheet: { id: sh.id, titulo: sh.titulo },
      zonas_detectadas: zonas?.length ?? 0,
      duracion_ms: dur,
      error_ia: errIA,
      detalle,
      openai_key_configurada: !!(process.env.OPENAI_API_KEY || '').trim(),
      openai_key_len: (process.env.OPENAI_API_KEY || '').trim().length
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Debug: lista las N ultimas laminas procesadas por el backfill con su titulo y numero de zonas
app.get('/api/admin/backfill-detect-zones/stats', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const proc = await pool.query(
      `SELECT s.id, s.titulo, s.zones_ia_at,
              (SELECT COUNT(*) FROM sheet_zones z WHERE z.sheet_id = s.id) AS zonas
       FROM sheets s
       WHERE s.zones_ia_at IS NOT NULL
       ORDER BY s.zones_ia_at DESC
       LIMIT 20`
    );
    const pend = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sheets s
       WHERE s.zones_ia_at IS NULL
         AND s.imagen_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sheet_zones z WHERE z.sheet_id = s.id)`
    );
    // Numeros globales reales (verificar match Sage)
    const glob = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM sheet_zones) AS total_zonas,
         (SELECT COUNT(*)::int FROM sheet_zones WHERE product_id IS NOT NULL) AS zonas_con_producto,
         (SELECT COUNT(*)::int FROM sheet_zones WHERE familia_ref IS NOT NULL) AS zonas_con_familia,
         (SELECT COUNT(*)::int FROM sheet_zones WHERE product_id IS NULL AND familia_ref IS NULL) AS zonas_sin_nada,
         (SELECT COUNT(*)::int FROM products) AS total_productos`
    );
    // Muestra de zonas sin resolver (para entender POR QUE no casan): sus etiquetas
    const sinNada = await pool.query(
      `SELECT etiqueta, COUNT(*)::int AS n FROM sheet_zones
       WHERE product_id IS NULL AND familia_ref IS NULL AND etiqueta IS NOT NULL AND etiqueta <> ''
       GROUP BY etiqueta ORDER BY n DESC, etiqueta LIMIT 40`
    );
    res.json({
      success: true,
      procesadas_recientes: proc.rows,
      pendientes: pend.rows[0]?.n ?? 0,
      global: glob.rows[0],
      muestra_sin_resolver: sinNada.rows
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: String(e?.message || e) });
  }
});

// Re-match de FAMILIAS sobre zonas YA existentes sin producto (gafas procesadas antes
// de la feature de familias). Usa la etiqueta guardada -> resolverFamilia. SIN coste de IA.
app.post('/api/admin/rematch-familias', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const zonas = await pool.query(
      `SELECT id, etiqueta FROM sheet_zones
       WHERE familia_ref IS NULL AND product_id IS NULL AND etiqueta IS NOT NULL AND etiqueta <> ''`
    );
    let asignadas = 0, revisadas = 0;
    for (const z of zonas.rows) {
      revisadas++;
      const fam = await resolverFamilia(z.etiqueta);
      if (fam && fam.variantes.length > 1) {
        await pool.query('UPDATE sheet_zones SET familia_ref = $1, updated_at = NOW() WHERE id = $2', [z.etiqueta, z.id]);
        asignadas++;
      }
    }
    res.json({ success: true, revisadas, familias_asignadas: asignadas });
  } catch (e: any) {
    res.status(500).json({ success: false, error: String(e?.message || e) });
  }
});

// Resetea la marca zones_ia_at en laminas que fueron procesadas pero se quedaron sin zonas
// (afectadas por el bug de max_tokens truncado). Asi el backfill las volvera a intentar.
app.post('/api/admin/reset-detect-zones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const soloFallidas = String(req.query.solo_fallidas || '1') !== '0';
    let sql: string;
    if (soloFallidas) {
      // Solo las procesadas pero sin zonas guardadas (los fallos del bug)
      sql = `UPDATE sheets SET zones_ia_at = NULL
             WHERE zones_ia_at IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM sheet_zones z WHERE z.sheet_id = sheets.id)
             RETURNING id`;
    } else {
      // Reset absoluto: todas las procesadas (incluye las que si tenian zonas)
      sql = `UPDATE sheets SET zones_ia_at = NULL WHERE zones_ia_at IS NOT NULL RETURNING id`;
    }
    const r = await pool.query(sql);
    res.json({ success: true, reset: r.rowCount, solo_fallidas: soloFallidas });
  } catch (e: any) {
    console.warn('[reset-detect-zones] error:', e?.message || e);
    res.status(500).json({ success: false, error: String(e?.message || e) });
  }
});

app.post('/api/admin/backfill-detect-zones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 10));
    // Laminas sin marca IA y sin zonas
    const pend = await pool.query(
      `SELECT s.id, s.titulo, s.imagen_path FROM sheets s
       WHERE s.zones_ia_at IS NULL
         AND s.imagen_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sheet_zones z WHERE z.sheet_id = s.id)
       ORDER BY s.id
       LIMIT $1`,
      [limit]
    );

    const buscarProducto = buscarProductoDeZona;

    let procesadas = 0, zonas_creadas = 0, con_match = 0, errores = 0;
    const fallos: any[] = [];
    for (const row of pend.rows) {
      procesadas++;
      const abs = resolverRutaImagen(row.imagen_path, UPLOADS_DIR);
      if (!abs || !fs.existsSync(abs)) {
        errores++;
        fallos.push({ id: row.id, motivo: 'no existe en disco' });
        continue;
      }
      const zonas = await detectarZonasIA(abs);
      if (zonas === null) {
        errores++;
        const errIA = ultimoErrorIA();
        fallos.push({ id: row.id, titulo: row.titulo?.substring(0, 40), motivo: errIA || 'IA sin respuesta' });
        continue;
      }
      // Insertar cada zona propuesta con su producto (si hay match) o null
      let orden = 0;
      for (const z of zonas) {
        let productId = await buscarProducto(z.codigo_nacional, z.codigo_fabricante, z.descripcion);
        let familiaRef: string | null = null;
        // Si no hubo match unico por codigo, ver si es una FAMILIA (varias variantes color/graduacion)
        if (!productId && z.descripcion) {
          const fam = await resolverFamilia(z.descripcion);
          if (fam && fam.variantes.length > 1) { familiaRef = z.descripcion; productId = null; }
        }
        if (productId || familiaRef) con_match++;
        const etiqueta = z.descripcion || z.codigo_fabricante || z.codigo_nacional || null;
        await pool.query(
          `INSERT INTO sheet_zones (sheet_id, product_id, x, y, ancho, alto, etiqueta, orden, familia_ref)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [row.id, productId, z.x, z.y, z.width, z.height, etiqueta, orden++, familiaRef]
        );
        zonas_creadas++;
      }
      // Marcar la lamina como procesada por IA (aunque no haya devuelto productos)
      await pool.query('UPDATE sheets SET zones_ia_at = NOW() WHERE id = $1', [row.id]);
    }
    // Cuantas quedan
    const restR = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sheets s
       WHERE s.zones_ia_at IS NULL
         AND s.imagen_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sheet_zones z WHERE z.sheet_id = s.id)`
    );
    res.json({
      success: true,
      procesadas, zonas_creadas, con_match, errores,
      restantes: restR.rows[0].n,
      fallos: fallos.slice(0, 10)
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Match Sage por CN con variantes (mismo que detect-zones-ia) + fallback por nombre.
// v380: compartido por el backfill y por la etiqueta automatica de laminas nuevas.
async function buscarProductoDeZona(cn: string | null, fab: string | null, descripcion: string | null): Promise<number | null> {
  {
    {
      const variantes = new Set<string>();
      if (cn) {
        const d = cn.replace(/\D/g, '');
        if (d.length >= 4) {
          variantes.add(d);
          if (d.length === 7) variantes.add(d.substring(0, 6));
          if (d.length === 6) variantes.add(d + '0');
          variantes.add(d.replace(/^0+/, ''));
          variantes.add(d.padStart(6, '0'));
          variantes.add(d.padStart(7, '0'));
        }
      }
      if (fab) {
        variantes.add(String(fab).replace(/\s/g, ''));
        variantes.add(String(fab).replace(/[.\s\-\/]/g, '')); // Beter: "14.302" -> "14302"
      }
      const arr = Array.from(variantes).filter(v => v.length >= 3);
      if (arr.length > 0) {
        const r = await pool.query(
          `SELECT id FROM products
           WHERE codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]) OR codigo_alt_2 = ANY($1::text[])
           LIMIT 1`,
          [arr]
        );
        if (r.rows.length > 0) return r.rows[0].id;
      }
      // Ref dentro del NOMBRE (Beter imprime "REF. 40051" pero el codigo Sage es otro).
      // Solo si el match es inequivoco (una sola coincidencia).
      const fabNorm = fab ? String(fab).replace(/[.\s\-\/]/g, '') : '';
      if (fabNorm.length >= 4) {
        const rn = await pool.query(
          `SELECT id FROM products WHERE nombre ILIKE '%' || $1 || '%' ORDER BY activo DESC LIMIT 2`,
          [fabNorm]
        );
        if (rn.rows.length === 1) return rn.rows[0].id;
      }
      if (cn) {
        const d = cn.replace(/\D/g, '');
        if (d.length >= 5) {
          const prefijo = d.substring(0, 6);
          const like = await pool.query(
            `SELECT id FROM products WHERE codigo LIKE $1 || '%' OR codigo_alt_1 LIKE $1 || '%' LIMIT 1`,
            [prefijo]
          );
          if (like.rows.length > 0) return like.rows[0].id;
        }
      }
      // Fallback por NOMBRE/modelo (gafas y accesorios sin CN impreso)
      const porNombre = await matchProductoPorNombre(descripcion);
      if (porNombre) return porNombre.producto.id;
      return null;
    }
  }
}

// ============================================================================
// v380 (Fernando, 9-dic-2026) ETIQUETA AUTOMATICA DE LAS LAMINAS NUEVAS DEL MAESTRO
// «Al subir la lámina nueva, la app la va a detectar y va a poner todo». Al entrar una
// lamina en un catalogo maestro con la etiqueta nueva en 'prueba' o 'activa', se encola:
//   1) zonas de articulo con IA (si no tiene). Articulo que no esta en Sage pero si en la
//      tarifa del laboratorio (el Excel) -> articulo PROVISIONAL (PEND-n) con esos precios;
//   2) precios con IA (lo mismo que el boton «Detectar precios»);
//   3) rotulos segun la oferta: N+N (1+1, 3+3…) -> solo la pastilla PVPR; oferta normal ->
//      PVL y, debajo, el PVPR en AZUL (si la tarifa o Sage lo tienen);
//   4) dudas apuntadas (zona sin articulo, articulo sin precio, sin hueco…).
// El comercial NO ve la etiqueta de esa lamina hasta que el admin la marca revisada.
// La cola vive en la BD (estado 'pendiente'): si el servidor se reinicia, se retoma.
// ============================================================================
const AZUL_PVPR = '#1d4f91';
const _colaEtqAuto: number[] = [];
let _colaEtqAutoActiva = false;

async function _laminaPideEtiquetaAuto(sheetId: number): Promise<boolean> {
  const r = await pool.query(
    `SELECT s.imagen_path, c.tipo, c.especial, COALESCE(c.etiqueta_nueva,'no') AS estado
       FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
  const a = r.rows[0];
  if (!a || !a.imagen_path || String(a.imagen_path).startsWith('/uploads/blank-')) return false;
  return a.tipo !== 'express' && !a.especial && (a.estado === 'prueba' || a.estado === 'activa');
}

// Encola una lamina. forzar = rehacer aunque ya tenga recuadros (boton «Preparar de nuevo»).
async function encolarEtiquetaAuto(sheetId: number, forzar = false): Promise<boolean> {
  try {
    if (!(await _laminaPideEtiquetaAuto(sheetId))) return false;
    if (!forzar) {
      const ya = await pool.query(`SELECT 1 FROM lamina_recuadro WHERE sheet_id = $1 AND activo LIMIT 1`, [sheetId]);
      if (ya.rows.length) return false;   // ya tiene etiqueta hecha a mano: no se pisa
    }
    await pool.query(
      `UPDATE sheets SET etiqueta_auto_estado = 'pendiente', etiqueta_auto_at = NOW(), etiqueta_auto_nota = NULL,
              etiqueta_revisada_at = NULL, etiqueta_revisada_por = NULL WHERE id = $1`, [sheetId]);
    if (!_colaEtqAuto.includes(sheetId)) _colaEtqAuto.push(sheetId);
    if (!_colaEtqAutoActiva) void _procesarColaEtqAuto();
    return true;
  } catch (e) { console.warn('[etiqueta-auto] encolar ' + sheetId + ':', (e as Error).message); return false; }
}

async function _procesarColaEtqAuto(): Promise<void> {
  _colaEtqAutoActiva = true;
  try {
    while (_colaEtqAuto.length) {
      const id = _colaEtqAuto.shift()!;
      try { await prepararEtiquetaAuto(id); }
      catch (e) {
        console.warn('[etiqueta-auto] lamina ' + id + ':', (e as Error).message);
        await pool.query(`UPDATE sheets SET etiqueta_auto_estado = 'error', etiqueta_auto_nota = $2 WHERE id = $1`,
          [id, JSON.stringify(['Error: ' + (e as Error).message])]).catch(() => {});
      }
    }
  } finally { _colaEtqAutoActiva = false; }
}

// Al arrancar: retomar lo que se quedo a medias por un reinicio.
async function retomarColaEtiquetaAuto(): Promise<void> {
  try {
    const r = await pool.query(`SELECT id FROM sheets WHERE etiqueta_auto_estado IN ('pendiente','preparando') ORDER BY id`);
    r.rows.forEach((x: any) => { if (!_colaEtqAuto.includes(x.id)) _colaEtqAuto.push(x.id); });
    if (_colaEtqAuto.length && !_colaEtqAutoActiva) void _procesarColaEtqAuto();
  } catch (e) { console.warn('[etiqueta-auto] retomar:', (e as Error).message); }
}

// v381 La IA lee a veces el C.N. con dos cifras vecinas cambiadas de sitio (prueba 9-dic:
// 198935.4 por 198395.4; 198839.3 por 198389.3, que TAMBIÉN cuadra con el dígito de control).
// Si el leído no aparece, se prueban esas variantes (con 7 cifras, solo las que cuadran con su
// dígito de control) y se acepta UNA sola, y solo si su nombre comparte 2 palabras con lo leído.
// v388 Ampliado: no solo dos cifras vecinas; la IA también las reordena (198893.9 por 198389.3).
// Se prueban TODAS las reordenaciones de las 4 últimas cifras del C.N. de 6 (las 2 primeras se
// leen bien), como C.N. de 6 y con su dígito de control. El nombre decide (2 palabras).
function _cnVariantesVecinas(cn: string | null): string[] {
  const d = String(cn || '').replace(/\D/g, '');
  if (d.length !== 6 && d.length !== 7) return [];
  const d6 = d.slice(0, 6), pre = d6.slice(0, 2), resto = d6.slice(2).split('');
  const perms = new Set<string>();
  const perm = (a: string[], k: number) => {
    if (k === a.length) { perms.add(a.join('')); return; }
    for (let i = k; i < a.length; i++) { [a[k], a[i]] = [a[i], a[k]]; perm(a, k + 1); [a[k], a[i]] = [a[i], a[k]]; }
  };
  perm(resto, 0);
  const out: string[] = [];
  perms.forEach(p => { const v = pre + p; if (v !== d6) { out.push(v); const c = cnConControl(v); if (c) out.push(c); } });
  return out;
}
async function _buscarPorCnCorregido(cn: string | null, descripcion: string | null, origen: string): Promise<number | null> {
  const vs = _cnVariantesVecinas(cn);
  const pd = _palabras(String(descripcion || ''));
  if (!vs.length || pd.size < 2) return null;
  const parecido = (nombre: string) => { let n = 0; _palabras(nombre).forEach(w => { if (pd.has(w)) n++; }); return n >= 2; };
  const v6s = Array.from(new Set(vs.map(v => v.slice(0, 6))));
  // 1) Tarifa (su cruce con Sage ya comprueba nombres): manda la línea enlazada.
  const t = (await pool.query(
    `SELECT l.id, l.nombre, l.product_id, LEFT(regexp_replace(COALESCE(l.cn,''), '\\D', '', 'g'), 6) AS cn6
       FROM tarifa_lab_linea l JOIN tarifa_lab tl ON tl.id = l.tarifa_id AND tl.activa
      WHERE LEFT(regexp_replace(COALESCE(l.cn,''), '\\D', '', 'g'), 6) = ANY($1::text[])`, [v6s])).rows.filter((r: any) => parecido(r.nombre));
  const tArt = new Set(t.map((r: any) => r.product_id ? 'p' + r.product_id : 't' + r.cn6));
  // 2) Sage por código exacto (6 o 7 cifras).
  const p = (await pool.query(
    `SELECT id, nombre FROM products WHERE codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]) OR codigo_alt_2 = ANY($1::text[])`, [vs])).rows
    .filter((r: any) => parecido(r.nombre));
  const pArt = new Set(p.map((r: any) => 'p' + r.id));
  const elegir = async (k: string) => k.startsWith('p') ? Number(k.slice(1)) : _articuloDesdeTarifa(k.slice(1), null, origen);
  if (tArt.size === 1) return elegir([...tArt][0]);
  if (tArt.size > 1) return null;   // dudoso: no se inventa
  return pArt.size === 1 ? elegir([...pArt][0]) : null;
}

// Articulo que no esta en Sage: se busca en la TARIFA del laboratorio (CN o referencia).
// Si la linea ya tiene articulo, ese; si no, se crea el PROVISIONAL con sus precios.
// v386 Imagen en gris (para medir tinta).
async function _imagenGris(abs: string): Promise<{ data: Buffer; W: number; H: number }> {
  const o = await sharp(abs).flatten({ background: '#ffffff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data: o.data, W: o.info.width, H: o.info.height };
}

// v386 Tamaño de letra de las pastillas automáticas: la mediana de las ya puestas a mano en el
// MISMO catálogo (VCS 1,25; Essity 1,8; Lomhifar 2,1). Sin bastantes, la de todos los catálogos.
async function _tamPildoraCatalogo(catalogId: number): Promise<number | null> {
  const q = async (porCat: boolean) => (await pool.query(
    `SELECT count(*)::int n, percentile_cont(0.5) WITHIN GROUP (ORDER BY r.tam_rel) tam
       FROM lamina_recuadro r JOIN sheets s ON s.id = r.sheet_id
      WHERE r.activo AND r.campo IN ('pvf','pvpr') AND NOT COALESCE(r.en_forma, FALSE) AND r.color_pildora IS NULL
        AND s.etiqueta_auto_at IS NULL ${porCat ? 'AND s.catalog_id = $1' : ''}`, porCat ? [catalogId] : [])).rows[0];
  const a = await q(true);
  if (a.n >= 10 && Number(a.tam) > 0) return +Number(a.tam).toFixed(3);
  const b = await q(false);
  return b.n >= 10 && Number(b.tam) > 0 ? +Number(b.tam).toFixed(3) : null;
}

// v386 BLOQUE DE TINTA del precio alrededor de (cx, cy) en %. Columnas con tinta en una franja de
// ±0,6 % de alto; el bloque se corta en el primer hueco blanco de ≥ 0,35 % del ancho, así no se
// come la píldora de oferta de al lado. Una píldora oscura («PVP 9,08 €») es UN bloque. Devuelve
// los bordes en % o null si en ±3 % no hay tinta.
function _cajaPorTinta(m: { data: Buffer; W: number; H: number }, cx: number, cy: number): { x0: number; x1: number; y0: number; y1: number; xSig: number | null } | null {
  const { data, W, H } = m;
  const px = (x: number, y: number) => data[y * W + x];
  const yc = Math.round(cy / 100 * H), bandaY = Math.max(2, Math.round(0.006 * H));
  const ya = Math.max(0, yc - bandaY), yb = Math.min(H - 1, yc + bandaY);
  // Fondo = valor más repetido en la franja (casi siempre blanco).
  const hist = new Array(256).fill(0);
  for (let y = ya; y <= yb; y++) for (let x = 0; x < W; x += 2) hist[px(x, y)]++;
  const fondo = hist.indexOf(Math.max(...hist));
  const tinta = (x: number, y0: number, y1: number) => { for (let y = y0; y <= y1; y++) if (Math.abs(px(x, y) - fondo) > 60) return true; return false; };
  let x = Math.round(cx / 100 * W);
  if (!tinta(x, ya, yb)) {
    let hall = -1;
    for (let d = 1; d <= Math.round(0.03 * W) && hall < 0; d++) {
      if (x - d >= 0 && tinta(x - d, ya, yb)) hall = x - d; else if (x + d < W && tinta(x + d, ya, yb)) hall = x + d;
    }
    if (hall < 0) return null;
    x = hall;
  }
  const hueco = Math.max(3, Math.round(0.0035 * W));
  let x0 = x, x1 = x, blanco = 0;
  for (let i = x - 1; i >= 0; i--) { if (tinta(i, ya, yb)) { x0 = i; blanco = 0; } else if (++blanco >= hueco) break; }
  blanco = 0;
  for (let i = x + 1; i < W; i++) { if (tinta(i, ya, yb)) { x1 = i; blanco = 0; } else if (++blanco >= hueco) break; }
  // v389 «4,60 €» con el euro separado por un espacio ancho (lámina 10 de Lomhifar): si justo a la
  // derecha (≤ 1 % del ancho) hay un bloque ESTRECHO (≤ 1,6 %, el «€»), es del precio y se suma.
  // Una píldora de oferta o la columna de al lado son más anchas o están más lejos: no se suman.
  {
    let ini = -1;
    for (let i = x1 + 1; i <= Math.min(W - 1, x1 + Math.round(0.01 * W)); i++) if (tinta(i, ya, yb)) { ini = i; break; }
    if (ini > 0) {
      let fin = ini; blanco = 0;
      for (let i = ini + 1; i < W; i++) { if (tinta(i, ya, yb)) { fin = i; blanco = 0; } else if (++blanco >= hueco) break; }
      const an = fin - ini + 1;   // una raya de tabla (1-3 px) no es un «€»
      if (an <= Math.round(0.016 * W) && an >= Math.max(4, Math.round(0.004 * W))) x1 = fin;
    }
  }
  // Alto: filas con tinta dentro de esas columnas, hacia arriba y abajo desde el centro.
  const filaTinta = (y: number) => { for (let i = x0; i <= x1; i++) if (Math.abs(px(i, y) - fondo) > 60) return true; return false; };
  const huecoY = Math.max(2, Math.round(0.002 * H));
  let y0 = yc, y1 = yc; blanco = 0;
  for (let j = yc; j >= Math.max(0, yc - Math.round(0.03 * H)); j--) { if (filaTinta(j)) { y0 = j; blanco = 0; } else if (++blanco >= huecoY) break; }
  blanco = 0;
  for (let j = yc; j <= Math.min(H - 1, yc + Math.round(0.03 * H)); j++) { if (filaTinta(j)) { y1 = j; blanco = 0; } else if (++blanco >= huecoY) break; }
  // v387 Dónde empieza lo siguiente impreso a la derecha en la misma franja (la oferta): límite.
  let xSig: number | null = null;
  for (let i = x1 + 1; i < Math.min(W, x1 + Math.round(0.15 * W)); i++) if (tinta(i, ya, yb)) { xSig = i / W * 100; break; }
  const r = { x0: x0 / W * 100, x1: (x1 + 1) / W * 100, y0: y0 / H * 100, y1: (y1 + 1) / H * 100, xSig };
  if (r.x1 - r.x0 < 0.5 || r.x1 - r.x0 > 30 || r.y1 - r.y0 < 0.3 || r.y1 - r.y0 > 6) return null;
  return r;
}

// v385 ¿El artículo encontrado por código se parece a lo que la IA leyó en la lámina? Si lo
// leído no trae palabras útiles, se acepta. Basta UNA palabra en común (5 primeras letras).
async function _nombreCuadraConLeido(productId: number, descripcion: string | null): Promise<boolean> {
  const pd = _palabras(String(descripcion || ''));
  if (!pd.size) return true;
  const r = await pool.query(`SELECT nombre FROM products WHERE id = $1`, [productId]);
  let n = 0; _palabras(String(r.rows[0]?.nombre || '')).forEach(w => { if (pd.has(w)) n++; });
  return n >= 1;
}

// soloEnlazada = solo si la línea de tarifa ya está cruzada con un artículo (no crea provisional).
async function _articuloDesdeTarifa(cn: string | null, fab: string | null, origen: string, soloEnlazada = false): Promise<number | null> {
  const d = String(cn || '').replace(/\D/g, '');
  const ref = String(fab || '').replace(/[.\s\-\/]/g, '');
  if (d.length < 6 && ref.length < 3) return null;
  const r = await pool.query(
    `SELECT l.*, t.codigo_proveedor, t.nombre AS tarifa
       FROM tarifa_lab_linea l JOIN tarifa_lab t ON t.id = l.tarifa_id AND t.activa
      WHERE ($1 <> '' AND LEFT(regexp_replace(COALESCE(l.cn,''), '\\D', '', 'g'), 6) = LEFT($1, 6))
         OR ($2 <> '' AND regexp_replace(COALESCE(l.ref_lab,''), '[.\\s\\-/]', '', 'g') = $2)
      ORDER BY t.cargada_at DESC, l.id LIMIT 2`, [d.length >= 6 ? d : '', ref.length >= 3 ? ref : '']);
  if (r.rows.length !== 1) return null;   // ninguna o dudosa: no se inventa
  const l = r.rows[0];
  if (l.product_id) return Number(l.product_id);
  if (soloEnlazada || !(Number(l.pvl) > 0)) return null;
  const seq = await pool.query(`SELECT COALESCE(MAX(SUBSTRING(codigo FROM 6)::int), 0) + 1 AS n FROM products WHERE codigo ~ '^PEND-[0-9]+$'`);
  const ins = await pool.query(
    `INSERT INTO products (codigo, nombre, ean, precio_pvp, precio_pvf, tipo, notas_admin, pendiente_alta, pendiente_desde, pendiente_solicitante, codigo_proveedor)
     VALUES ($1,$2,$3,$4,$5,'comercial',$6,TRUE,NOW(),$7,$8) RETURNING id`,
    ['PEND-' + seq.rows[0].n, String(l.nombre || 'Artículo de tarifa').toUpperCase().substring(0, 200), l.ean || null,
     l.pvpr, l.pvl, `Provisional automático: no está en Sage. Precios de la tarifa «${l.tarifa}» (CN ${l.cn || 'en trámite'}, ref ${l.ref_lab || '-'})`,
     origen.substring(0, 100), l.codigo_proveedor || null]);
  await pool.query(`UPDATE tarifa_lab_linea SET product_id = $2, cruce = 'provis' WHERE id = $1`, [l.id, ins.rows[0].id]);
  return Number(ins.rows[0].id);
}

async function prepararEtiquetaAuto(sheetId: number): Promise<void> {
  const dudas: string[] = [];
  const s = await pool.query(`SELECT s.id, s.titulo, s.imagen_path, c.name AS catalogo FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
  if (!s.rows.length) return;
  const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
  if (!abs || !fs.existsSync(abs)) throw new Error('la imagen no está en disco');
  await pool.query(`UPDATE sheets SET etiqueta_auto_estado = 'preparando' WHERE id = $1`, [sheetId]);

  // 1) ZONAS. Si ya tiene (el admin las hizo o vienen de antes) se respetan.
  const zYa = await pool.query(`SELECT COUNT(*)::int n FROM sheet_zones WHERE sheet_id = $1`, [sheetId]);
  if (!zYa.rows[0].n) {
    const zonas = await detectarZonasIA(abs);
    if (zonas === null) throw new Error('la IA no respondió al buscar los artículos: ' + (ultimoErrorIA() || ''));
    await pool.query(`DELETE FROM lamina_impreso WHERE sheet_id = $1`, [sheetId]);
    let orden = 0;
    for (const z of zonas) {
      // v381 El C.N. leído puede traer dos cifras cambiadas de sitio (prueba v380: 198935.4 por
      // 198395.4). Si el dígito de control no cuadra, se prueban las variantes que sí cuadran.
      const origenProv = 'Lámina nueva: ' + String(s.rows[0].catalogo || '');
      // v385 1º la TARIFA ya cruzada (su cruce comprueba nombres): en Sage un código de 6 cifras
      // puede ser OTRO artículo (VCS: 202765 es un hair serum de baja; el Low Poo es el 180302).
      let pid: number | null = await _articuloDesdeTarifa(z.codigo_nacional, z.codigo_fabricante, origenProv, true);
      if (!pid) {
        const p = await buscarProductoDeZona(z.codigo_nacional, z.codigo_fabricante, null);
        if (p && await _nombreCuadraConLeido(p, z.descripcion)) pid = p;
      }
      if (!pid) pid = await _articuloDesdeTarifa(z.codigo_nacional, null, origenProv);
      if (!pid) pid = await _buscarPorCnCorregido(z.codigo_nacional, z.descripcion, origenProv);
      if (!pid) pid = await buscarProductoDeZona(null, z.codigo_fabricante, z.descripcion);
      let fam: string | null = null;
      if (!pid && z.descripcion) {
        const f = await resolverFamilia(z.descripcion);
        if (f && f.variantes.length > 1) fam = z.descripcion;
      }
      if (!pid && !fam) pid = await _articuloDesdeTarifa(null, z.codigo_fabricante, 'Lámina nueva: ' + String(s.rows[0].catalogo || ''));
      const etiqueta = z.descripcion || z.codigo_fabricante || z.codigo_nacional || null;
      if (!pid && !fam) dudas.push(`Artículo sin identificar: «${String(etiqueta || 'sin nombre').substring(0, 60)}»${z.codigo_nacional ? ' (CN ' + z.codigo_nacional + ')' : ''}`);
      const zIns = await pool.query(
        `INSERT INTO sheet_zones (sheet_id, product_id, x, y, ancho, alto, etiqueta, orden, familia_ref)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [sheetId, pid, z.x, z.y, z.width, z.height, etiqueta, orden++, fam]);
      // v389 Queda apuntado en el inventario: si el artículo entra en Sage más tarde, se le pone la pastilla.
      if (!fam) await _apuntarImpreso(sheetId, zIns.rows[0].id, z, pid).catch(() => {});
    }
    await pool.query('UPDATE sheets SET zones_ia_at = NOW() WHERE id = $1', [sheetId]);
  }

  // 2) PRECIOS con IA (borra solo los recuadros 'ia' anteriores).
  const pr = await detectarPreciosLamina(sheetId, true);
  if (pr.error) throw new Error(pr.error);
  if (pr.con_revisar) dudas.push(`${pr.con_revisar} precio(s) con poca seguridad de la IA: comprobar que cada pastilla está en su artículo`);

  // 3) ROTULOS por oferta + PVPR azul.
  await _aplicarRotulosAuto(sheetId, abs, dudas);

  // 4) Articulos de la lamina que se han quedado sin pastilla.
  const sin = await pool.query(
    `SELECT DISTINCT p.nombre FROM sheet_zones z JOIN products p ON p.id = z.product_id
      WHERE z.sheet_id = $1 AND NOT EXISTS (SELECT 1 FROM lamina_recuadro r WHERE r.sheet_id = z.sheet_id AND r.product_id = z.product_id AND r.activo)`, [sheetId]);
  sin.rows.forEach((x: any) => dudas.push(`Sin pastilla de precio: ${x.nombre}`));

  await pool.query(`UPDATE sheets SET etiqueta_auto_estado = 'lista', etiqueta_auto_nota = $2 WHERE id = $1`,
    [sheetId, dudas.length ? JSON.stringify(dudas.slice(0, 40)) : null]);
  console.log(`[etiqueta-auto] lámina ${sheetId} lista: ${pr.creados} precio(s), ${dudas.length} duda(s)`);
}

// Rotulo segun la oferta (ver memoria catalogpro-vcs-repaso-9dic): N+N -> solo PVPR; normal ->
// PVL arriba y PVPR azul debajo. Solo toca recuadros de origen 'ia' (lo manual no se pisa).
async function _aplicarRotulosAuto(sheetId: number, abs: string, dudas: string[], soloZonas: number[] | null = null): Promise<void> {
  const todos = (await pool.query(
    `SELECT id, zone_id, product_id, campo, origen, x::float x, y::float y, ancho::float ancho, alto::float alto, tam_rel, divisor, valor_impreso
       FROM lamina_recuadro WHERE sheet_id = $1 AND activo ORDER BY y, x`, [sheetId])).rows;
  const ia = todos.filter((r: any) => r.origen === 'ia' && (r.campo === 'pvf' || r.campo === 'pvpr') && r.product_id
    && (!soloZonas || soloZonas.includes(Number(r.zone_id))));
  if (!ia.length) return;
  const D = await datosEtiquetaNueva(Array.from(new Set(ia.map((r: any) => Number(r.product_id)))));
  const esNN = (t: any) => { const m = String(t || '').match(/(\d+)\s*\+\s*(\d+)/); return !!(m && m[1] === m[2]); };
  const porArt = new Map<string, any[]>();
  for (const r of ia) { const k = r.zone_id + ':' + r.product_id; if (!porArt.has(k)) porArt.set(k, []); porArt.get(k)!.push(r); }

  let im: { data: Buffer; W: number; H: number } | null = null;
  const imagen = async () => {
    if (!im) { const o = await sharp(abs).greyscale().raw().toBuffer({ resolveWithObject: true }); im = { data: o.data, W: o.info.width, H: o.info.height }; }
    return im;
  };
  const vacia = (m: any, x: number, y: number, w: number, h: number) => {
    const x0 = Math.round(x / 100 * m.W), y0 = Math.round(y / 100 * m.H), x1 = Math.round((x + w) / 100 * m.W), y1 = Math.round((y + h) / 100 * m.H);
    if (x0 < 0 || y0 < 0 || x1 > m.W || y1 > m.H || x1 <= x0 || y1 <= y0) return false;
    const v: number[] = []; for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) v.push(m.data[j * m.W + i]);
    const med = v.slice().sort((a, b) => a - b)[v.length >> 1];
    return v.filter(p => Math.abs(p - med) > 35).length / v.length < 0.01;
  };
  const ocupado: { x0: number; y0: number; x1: number; y1: number }[] = todos.map((r: any) =>
    ({ x0: r.x - 0.1, y0: r.y + r.alto * 0.02, x1: r.x + r.ancho * 1.2 + 0.1, y1: r.y + r.alto * 0.98 }));
  const choca = (q: any) => ocupado.some(o => !(q.x1 < o.x0 || q.x0 > o.x1 || q.y1 < o.y0 || q.y0 > o.y1));

  for (const grupo of porArt.values()) {
    grupo.sort((a, b) => a.y - b.y || a.x - b.x);
    const d = D[Number(grupo[0].product_id)] || {};
    const nombre = d.nombre || ('artículo ' + grupo[0].product_id);
    if (d.n_mas_n || esNN(d.oferta)) {
      // N+N: una sola pastilla, PVPR.
      await pool.query(`UPDATE lamina_recuadro SET campo = 'pvpr', updated_at = NOW() WHERE id = $1`, [grupo[0].id]);
      for (const r of grupo.slice(1))
        await pool.query(`UPDATE lamina_recuadro SET activo = FALSE, nota = 'Auto: oferta N+N, solo PVPR', updated_at = NOW() WHERE id = $1`, [r.id]);
      continue;
    }
    // Oferta normal: PVL arriba.
    await pool.query(`UPDATE lamina_recuadro SET campo = 'pvf', updated_at = NOW() WHERE id = $1`, [grupo[0].id]);
    if (grupo.length > 1) {
      // El PVPR ya venia impreso: su pastilla lo tapa y sale en azul.
      await pool.query(`UPDATE lamina_recuadro SET campo = 'pvpr', color_pildora = $2, updated_at = NOW() WHERE id = $1`, [grupo[1].id, AZUL_PVPR]);
      for (const r of grupo.slice(2)) await pool.query(`UPDATE lamina_recuadro SET activo = FALSE, updated_at = NOW() WHERE id = $1`, [r.id]);
      continue;
    }
    if (d.fuente_pvpr === 'solo_pvl' || d.pvpr == null) continue;   // sin PVPR que poner
    // Solo venia el PVL impreso: el PVPR azul se coloca en un hueco libre (debajo / derecha / bajando).
    const r = grupo[0]; const w = r.ancho * 1.3, h = r.alto;
    const cands: { x: number; y: number }[] = [{ x: r.x, y: r.y + r.alto * 1.18 + 0.15 }, { x: r.x + r.ancho * 1.2 + 0.6, y: r.y }];
    for (let yy = r.y + r.alto * 1.4; yy < r.y + r.alto * 4.2; yy += 0.2) {
      const cruza = todos.some((o: any) => o !== r && o.campo !== 'oferta' && o.y > r.y + 0.3 && o.y < yy + r.alto && o.x < r.x + w && o.x + o.ancho > r.x);
      if (cruza) break;
      cands.push({ x: r.x, y: +yy.toFixed(2) });
    }
    const m = await imagen();
    let ok: any = null;
    for (const k of cands) {
      const q = { x0: k.x - 0.1, y0: k.y, x1: k.x + w + 0.1, y1: k.y + h };
      if (q.x1 > 98.5 || q.y1 > 99.6 || choca(q)) continue;
      if (!vacia(m, k.x, k.y + 0.05, w, h - 0.1)) continue;
      ok = k; break;
    }
    if (!ok) { dudas.push(`Sin hueco para el PVPR azul de ${nombre}: colocarlo a mano`); continue; }
    ocupado.push({ x0: ok.x - 0.1, y0: ok.y, x1: ok.x + w + 0.1, y1: ok.y + h });
    await pool.query(
      `INSERT INTO lamina_recuadro (sheet_id, zone_id, product_id, campo, x, y, ancho, alto, tam_rel, color_fondo, color_pildora, divisor, manda_impreso, activo, origen, nota, pendiente_nuevo)
       VALUES ($1,$2,$3,'pvpr',$4,$5,$6,$7,$8,'none',$9,$10,FALSE,TRUE,'ia','Auto: PVPR bajo el PVL (oferta normal)',$11)`,
      [sheetId, r.zone_id, r.product_id, +ok.x.toFixed(3), +ok.y.toFixed(3), +w.toFixed(3), +h.toFixed(3), r.tam_rel, AZUL_PVPR, r.divisor, !!soloZonas]);
  }
}

// Laminas nuevas preparadas solas que esperan el visto bueno del admin.
app.get('/api/etiqueta-auto/por-revisar', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT s.id, s.titulo, s.orden, s.numero_fijo, s.catalog_id, c.name AS catalogo, s.etiqueta_auto_at, s.etiqueta_auto_estado, s.etiqueta_auto_nota,
              (SELECT count(*) FROM lamina_recuadro r WHERE r.sheet_id = s.id AND r.activo AND r.pendiente_nuevo)::int AS pastillas_nuevas
         FROM sheets s JOIN catalogs c ON c.id = s.catalog_id
        WHERE ((s.etiqueta_auto_at IS NOT NULL AND s.etiqueta_revisada_at IS NULL)
               OR EXISTS (SELECT 1 FROM lamina_recuadro r WHERE r.sheet_id = s.id AND r.activo AND r.pendiente_nuevo))
          AND s.retirada_at IS NULL AND c.especial IS NULL
        ORDER BY COALESCE(s.etiqueta_auto_at, NOW()) DESC LIMIT 200`);
    res.json({ success: true, laminas: r.rows.map((x: any) => ({ ...x, dudas: x.etiqueta_auto_nota ? JSON.parse(x.etiqueta_auto_nota) : [] })) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Rehacer la etiqueta automatica de una lamina (borra la IA anterior, no lo hecho a mano).
app.post('/api/sheets/:id/etiqueta-auto', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const ok = await encolarEtiquetaAuto(Number(req.params.id), true);
    if (!ok) { res.status(400).json({ success: false, error: 'Esta lámina no es de un catálogo maestro con la etiqueta nueva en prueba o activa' }); return; }
    res.json({ success: true, estado: 'pendiente' });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// v389 (Fernando, 10-dic-2026) ARTÍCULO NUEVO EN SAGE → SU PASTILLA EN LA LÁMINA
// «Si mañana se vende bálsamo oriental y se añade a la base de datos, que se le pueda poner la
// píldora también, tal como tiene la loción antipiojos» (lámina 10 del catálogo Lomhifar).
//   1) INVENTARIO (lamina_impreso): la IA lee cada lámina y apunta lo impreso (C.N., ref, nombre,
//      sitio y zona). Lo que no está en Sage queda en 'falta'. Las láminas nuevas se apuntan solas.
//   2) DETECCIÓN: tras cada sincronización de Sage se cruzan los 'falta' con los artículos (C.N.,
//      ref o línea de tarifa ya cruzada, y el nombre tiene que parecerse).
//   3) PASTILLA: se pone SOLO la de ese artículo (caja por tinta, tamaño/color de las de la
//      lámina), pendiente_nuevo: el comercial no la ve hasta que el admin la aprueba. Telegram.
// ============================================================================

// ¿Qué artículo es lo impreso? Sin crear provisionales: solo artículos que ya existen.
async function _resolverImpreso(cn: string | null, ref: string | null, nombre: string | null): Promise<number | null> {
  const d = String(cn || '').replace(/\D/g, '');
  const r = String(ref || '').replace(/[.\s\-\/]/g, '');
  if (d.length < 6 && r.length < 3) return null;
  // 1) Línea de tarifa ya cruzada con su artículo (el cruce ya comprobó el nombre).
  const t = await _articuloDesdeTarifa(d.length >= 6 ? d : null, r.length >= 3 ? r : null, 'inventario', true);
  if (t) return t;
  // 2) Sage por C.N. o referencia; el nombre tiene que parecerse a lo leído.
  const p = await buscarProductoDeZona(d.length >= 6 ? d : null, r.length >= 3 ? r : null, null);
  if (p && await _nombreCuadraConLeido(p, nombre)) return p;
  // 3) C.N. leído con cifras cambiadas de sitio: un solo artículo y 2 palabras de nombre en común.
  const vs = _cnVariantesVecinas(d);
  const pd = _palabras(String(nombre || ''));
  if (vs.length && pd.size >= 2) {
    const c = (await pool.query(
      `SELECT id, nombre FROM products WHERE codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]) OR codigo_alt_2 = ANY($1::text[])`, [vs])).rows
      .filter((x: any) => { let n = 0; _palabras(x.nombre).forEach(w => { if (pd.has(w)) n++; }); return n >= 2; });
    const ids = Array.from(new Set(c.map((x: any) => Number(x.id))));
    if (ids.length === 1) return ids[0];
  }
  return null;
}

async function _apuntarImpreso(sheetId: number, zoneId: number | null, z: any, productId: number | null): Promise<void> {
  const d = String(z.codigo_nacional || '').replace(/\D/g, '');
  const num = (v: any) => (v == null || !(Number(v) > 0)) ? null : Number(v);
  await pool.query(
    `INSERT INTO lamina_impreso (sheet_id, zone_id, cn, cn6, ref, nombre, x, y, ancho, alto, pvl_impreso, pvpr_impreso, product_id, estado, enlazado_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [sheetId, zoneId, z.codigo_nacional ? String(z.codigo_nacional).slice(0, 20) : null, d.length >= 6 ? d.slice(0, 6) : null,
     z.codigo_fabricante ? String(z.codigo_fabricante).slice(0, 40) : null, z.descripcion ? String(z.descripcion).slice(0, 200) : null,
     z.x, z.y, z.width, z.height, num(z.pvl), num(z.pvpr), productId, productId ? 'enlazado' : 'falta', productId ? new Date() : null]);
}

// Lee con la IA lo impreso en una lámina y lo apunta (sustituye lo apuntado antes).
async function inventariarLamina(sheetId: number): Promise<{ impresos: number; enlazados: number; falta: number }> {
  const s = (await pool.query(`SELECT imagen_path FROM sheets WHERE id = $1`, [sheetId])).rows[0];
  if (!s) throw new Error('lámina no encontrada');
  const abs = resolverRutaImagen(s.imagen_path, UPLOADS_DIR);
  if (!abs || !fs.existsSync(abs)) throw new Error('la imagen no está en disco');
  const leidas = await detectarZonasIA(abs);
  if (leidas === null) throw new Error('la IA no respondió: ' + (ultimoErrorIA() || ''));
  const zonas = (await pool.query(
    `SELECT id, product_id, x::float x, y::float y, ancho::float ancho, alto::float alto FROM sheet_zones WHERE sheet_id = $1`, [sheetId])).rows;
  const usadas = new Set<number>();
  await pool.query(`DELETE FROM lamina_impreso WHERE sheet_id = $1`, [sheetId]);
  let enlazados = 0, falta = 0;
  for (const z of leidas) {
    // v391 (10-dic) MANDA LO LEÍDO, no la zona. Antes el artículo salía de la zona que más se
    // solapaba y, si la IA daba cajas grandes o iguales para todas las filas de una tabla (Sawes:
    // cada fila «media página»), cada fila se quedaba con una zona cualquiera: enlaces cruzados.
    // Ahora: 1) el artículo sale del C.N./ref/nombre leídos; 2) la zona es la de ESE artículo;
    // 3) solo si no se resuelve, el de la zona solapada, y solo si su nombre cuadra con lo leído.
    let pid: number | null = await _resolverImpreso(z.codigo_nacional, z.codigo_fabricante, z.descripcion);
    let mejor: any = pid ? zonas.find((q: any) => !usadas.has(q.id) && Number(q.product_id) === pid) || null : null;
    // Una caja de más de 1/6 de la lámina no es la fila de un artículo: no sirve para elegir zona.
    if (!mejor && z.width * z.height <= 10000 / 6) {
      let mejorA = 0;
      for (const q of zonas) {
        if (usadas.has(q.id)) continue;
        if (pid && q.product_id && Number(q.product_id) !== pid) continue;   // zona de OTRO artículo
        const ix = Math.max(0, Math.min(z.x + z.width, q.x + q.ancho) - Math.max(z.x, q.x));
        const iy = Math.max(0, Math.min(z.y + z.height, q.y + q.alto) - Math.max(z.y, q.y));
        const a = (ix * iy) / Math.max(0.01, Math.min(z.width * z.height, q.ancho * q.alto));
        if (a > mejorA) { mejorA = a; mejor = q; }
      }
      if (mejorA < 0.25) mejor = null;
    }
    if (mejor) usadas.add(mejor.id);
    if (!pid && mejor && mejor.product_id && await _nombreCuadraConLeido(Number(mejor.product_id), z.descripcion)) pid = Number(mejor.product_id);
    await _apuntarImpreso(sheetId, mejor ? mejor.id : null, z, pid);
    if (pid) enlazados++; else falta++;
  }
  return { impresos: leidas.length, enlazados, falta };
}

// Pone la pastilla de los artículos recién enlazados de UNA lámina (items = filas de lamina_impreso).
async function ponerPastillasImpresos(sheetId: number, items: any[]): Promise<any> {
  const info = (await pool.query(
    `SELECT s.numero_fijo, s.orden, s.titulo, s.imagen_path, c.name AS catalogo FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId])).rows[0];
  const dudas: string[] = [];
  const zonasIds: number[] = [];
  const nombres = new Map<number, string>();
  for (const i of items) {
    const p = (await pool.query(`SELECT codigo, nombre FROM products WHERE id = $1`, [i.product_id])).rows[0];
    nombres.set(Number(i.product_id), `${p?.nombre || i.nombre} (${p?.codigo || ''})`);
    let zid: number | null = i.zone_id ? Number(i.zone_id) : null;
    if (zid) {
      const z = (await pool.query(`SELECT product_id FROM sheet_zones WHERE id = $1`, [zid])).rows[0];
      if (!z) zid = null;
      else if (z.product_id && Number(z.product_id) !== Number(i.product_id)) {
        dudas.push(`La zona de «${i.nombre}» ya era de otro artículo: no se toca, ponerla a mano`); continue;
      } else await pool.query(`UPDATE sheet_zones SET product_id = $2, etiqueta = COALESCE(etiqueta, $3), updated_at = NOW() WHERE id = $1`, [zid, i.product_id, i.nombre]);
    }
    if (!zid && i.x != null) {
      zid = (await pool.query(
        `INSERT INTO sheet_zones (sheet_id, product_id, x, y, ancho, alto, etiqueta, orden)
         VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT COALESCE(MAX(orden),0)+1 FROM sheet_zones WHERE sheet_id = $1)) RETURNING id`,
        [sheetId, i.product_id, i.x, i.y, i.ancho, i.alto, i.nombre])).rows[0].id;
      await pool.query(`UPDATE lamina_impreso SET zone_id = $2 WHERE id = $1`, [i.id, zid]);
    }
    // Si ese artículo ya tiene pastilla en la lámina (puesta a mano), no se duplica.
    const ya = await pool.query(`SELECT 1 FROM lamina_recuadro WHERE sheet_id = $1 AND product_id = $2 AND activo LIMIT 1`, [sheetId, i.product_id]);
    if (zid && !ya.rows.length) zonasIds.push(zid);
  }
  let creados = 0;
  if (zonasIds.length && await _laminaPideEtiquetaAuto(sheetId)) {
    const pr = await detectarPreciosLamina(sheetId, true, zonasIds);
    if (pr.error) dudas.push('La IA de precios falló: ' + pr.error);
    else {
      // Estilo: las pastillas ya puestas en la lámina mandan (tamaño, color, rótulo). Si no hay
      // ninguna, la regla de las láminas nuevas (N+N solo PVPR; PVL + PVPR azul).
      const modelo = (await pool.query(
        `SELECT campo, tam_rel, color_pildora, sin_rotulo, rotulo_pvpr FROM lamina_recuadro
          WHERE sheet_id = $1 AND activo AND NOT pendiente_nuevo AND campo IN ('pvf','pvpr') ORDER BY id`, [sheetId])).rows;
      if (modelo.length) {
        for (const campo of ['pvf', 'pvpr']) {
          const m = modelo.find((r: any) => r.campo === campo) || modelo[0];
          await pool.query(
            `UPDATE lamina_recuadro SET tam_rel = $3, color_pildora = $4, sin_rotulo = $5, rotulo_pvpr = $6, updated_at = NOW()
              WHERE sheet_id = $1 AND pendiente_nuevo AND campo = $2 AND zone_id = ANY($7::int[])`,
            [sheetId, campo, m.tam_rel, m.color_pildora, m.sin_rotulo, m.rotulo_pvpr, zonasIds]);
        }
      } else {
        const abs = resolverRutaImagen(info.imagen_path, UPLOADS_DIR);
        if (abs) await _aplicarRotulosAuto(sheetId, abs, dudas, zonasIds);
      }
      creados = (await pool.query(`SELECT count(*)::int n FROM lamina_recuadro WHERE sheet_id = $1 AND activo AND pendiente_nuevo AND zone_id = ANY($2::int[])`, [sheetId, zonasIds])).rows[0].n;
      if (pr.con_revisar) dudas.push(`${pr.con_revisar} precio(s) con poca seguridad de la IA`);
    }
  }
  for (const i of items) {
    const tiene = (await pool.query(`SELECT count(*)::int n FROM lamina_recuadro WHERE sheet_id = $1 AND product_id = $2 AND activo`, [sheetId, i.product_id])).rows[0].n;
    if (!tiene) dudas.push(`Sin pastilla: ${nombres.get(Number(i.product_id))}: colocarla a mano`);
    await pool.query(`UPDATE lamina_impreso SET nota = $2 WHERE id = $1`, [i.id, tiene ? `${tiene} pastilla(s) puesta(s) sola(s)` : 'enlazado, sin pastilla']);
  }
  return { sheet_id: sheetId, lamina: info.numero_fijo ?? info.orden, catalogo: info.catalogo, titulo: info.titulo,
           articulos: Array.from(nombres.values()), creados, dudas };
}

// Cruza lo impreso que aún no estaba en Sage con los artículos de hoy. Lo llama cada sincronización.
let _enlazandoImpresos = false;
async function enlazarImpresosNuevos(avisar = true): Promise<any> {
  if (_enlazandoImpresos) return { ocupado: true };
  _enlazandoImpresos = true;
  try {
    const pend = (await pool.query(
      `SELECT i.* FROM lamina_impreso i JOIN sheets s ON s.id = i.sheet_id AND s.retirada_at IS NULL
        WHERE i.product_id IS NULL AND i.estado = 'falta' AND (i.cn6 IS NOT NULL OR i.ref IS NOT NULL) ORDER BY i.sheet_id, i.id`)).rows;
    const porLam = new Map<number, any[]>();
    for (const i of pend) {
      const pid = await _resolverImpreso(i.cn, i.ref, i.nombre);
      if (!pid) continue;
      await pool.query(`UPDATE lamina_impreso SET product_id = $2, estado = 'nuevo', enlazado_at = NOW() WHERE id = $1`, [i.id, pid]);
      i.product_id = pid;
      if (!porLam.has(i.sheet_id)) porLam.set(i.sheet_id, []);
      porLam.get(i.sheet_id)!.push(i);
    }
    const laminas: any[] = [];
    for (const [sid, items] of porLam) {
      try { laminas.push(await ponerPastillasImpresos(sid, items)); }
      catch (e) { laminas.push({ sheet_id: sid, error: (e as Error).message, articulos: items.map((x: any) => x.nombre), creados: 0, dudas: [] }); }
    }
    if (avisar && laminas.length) {
      const limpio = (s: any) => String(s || '').replace(/[*_`\[\]]/g, '');
      const lineas = laminas.slice(0, 15).map((l: any) =>
        `• ${l.articulos.map(limpio).join(', ')} → ${limpio(l.catalogo)}, lámina ${l.lamina}` +
        (l.error ? ` ⚠️ error: ${limpio(l.error)}` : `: ${l.creados} pastilla(s)`) + (l.dudas && l.dudas.length ? ` · ${l.dudas.length} duda(s)` : ''));
      await enviarTelegramUso(`🆕 *Artículos nuevos en Sage que ya estaban impresos*\n${lineas.join('\n')}\n\n` +
        `Revísalas en el visor (📋 Nuevas por revisar): los comerciales no ven esas pastillas hasta que las apruebes.`);
    }
    return { revisados: pend.length, laminas };
  } finally { _enlazandoImpresos = false; }
}

// Inventario en segundo plano (todas las láminas vivas de los catálogos con la etiqueta nueva).
const _inventario = { activo: false, total: 0, hechas: 0, errores: [] as string[], inicio: null as Date | null, fin: null as Date | null };
async function _correrInventario(ids: number[]): Promise<void> {
  Object.assign(_inventario, { activo: true, total: ids.length, hechas: 0, errores: [], inicio: new Date(), fin: null });
  try {
    for (const id of ids) {
      try { await inventariarLamina(id); } catch (e) { _inventario.errores.push(`lámina ${id}: ${(e as Error).message}`); }
      _inventario.hechas++;
    }
  } finally { _inventario.activo = false; _inventario.fin = new Date(); }
}
app.post('/api/admin/inventario-impreso', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    if (_inventario.activo) { res.status(409).json({ success: false, error: 'Ya hay un inventario en marcha', ..._inventario }); return; }
    const b = req.body || {};
    let ids: number[];
    if (b.sheet_id) ids = [Number(b.sheet_id)];
    else ids = (await pool.query(
      `SELECT s.id FROM sheets s JOIN catalogs c ON c.id = s.catalog_id
        WHERE s.retirada_at IS NULL AND s.imagen_path IS NOT NULL AND s.imagen_path NOT LIKE '/uploads/blank-%'
          AND c.tipo <> 'express' AND c.especial IS NULL AND COALESCE(c.etiqueta_nueva,'no') IN ('prueba','activa')
          ${b.catalog_id ? 'AND c.id = $1' : ''}
          ${b.solo_nuevas ? 'AND NOT EXISTS (SELECT 1 FROM lamina_impreso i WHERE i.sheet_id = s.id)' : ''}
        ORDER BY c.id, s.orden`, b.catalog_id ? [Number(b.catalog_id)] : [])).rows.map((x: any) => x.id);
    if (ids.length === 1) { const r = await inventariarLamina(ids[0]); res.json({ success: true, sheet_id: ids[0], ...r }); return; }
    void _correrInventario(ids);
    res.json({ success: true, en_marcha: true, laminas: ids.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// Estado del inventario y resumen de lo apuntado.
app.get('/api/admin/inventario-impreso', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = (await pool.query(
      `SELECT count(*)::int impresos, count(DISTINCT sheet_id)::int laminas,
              count(*) FILTER (WHERE estado = 'falta')::int falta,
              count(*) FILTER (WHERE estado = 'enlazado')::int enlazados,
              count(*) FILTER (WHERE estado = 'nuevo')::int nuevos FROM lamina_impreso`)).rows[0];
    res.json({ success: true, inventario: _inventario, ...r });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// Cruzar ya (sin esperar a la próxima sincronización de Sage).
app.post('/api/admin/impresos/enlazar', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try { res.json({ success: true, ...(await enlazarImpresosNuevos()) }); }
  catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// Lo que YA está en Sage, impreso en una lámina viva, y no tiene pastilla (ponerse al día).
app.get('/api/admin/impresos/sin-pastilla', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT i.id, i.sheet_id, s.numero_fijo AS lamina, s.titulo, c.name AS catalogo, i.nombre AS impreso, i.cn, p.codigo, p.nombre
         FROM lamina_impreso i JOIN sheets s ON s.id = i.sheet_id AND s.retirada_at IS NULL AND NOT COALESCE(s.precios_excluida, FALSE)
         JOIN catalogs c ON c.id = s.catalog_id JOIN products p ON p.id = i.product_id AND p.activo AND NOT COALESCE(p.es_baja, FALSE)
        WHERE NOT EXISTS (SELECT 1 FROM lamina_recuadro r WHERE r.sheet_id = i.sheet_id AND r.product_id = i.product_id AND r.activo)
          AND NOT EXISTS (SELECT 1 FROM lamina_etiqueta e WHERE e.sheet_id = i.sheet_id AND e.product_id = i.product_id AND e.activo)
        ORDER BY c.name, s.orden, i.id`);
    res.json({ success: true, total: r.rows.length, lista: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// Poner a mano la pastilla de uno de esa lista (mismo proceso que un artículo nuevo).
app.post('/api/admin/impresos/:id/poner-pastilla', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const i = (await pool.query(`SELECT * FROM lamina_impreso WHERE id = $1 AND product_id IS NOT NULL`, [Number(req.params.id)])).rows[0];
    if (!i) { res.status(404).json({ success: false, error: 'No encontrado o sin artículo' }); return; }
    res.json({ success: true, ...(await ponerPastillasImpresos(Number(i.sheet_id), [i])) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// Aprobar (las ven los comerciales) o quitar las pastillas nuevas de una lámina.
app.post('/api/sheets/:id/pastillas-nuevas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sid = Number(req.params.id);
    const accion = String((req.body || {}).accion || '');
    if (accion === 'aprobar') {
      const r = await pool.query(`UPDATE lamina_recuadro SET pendiente_nuevo = FALSE, updated_at = NOW() WHERE sheet_id = $1 AND pendiente_nuevo RETURNING id`, [sid]);
      await pool.query(`UPDATE lamina_impreso SET estado = 'enlazado' WHERE sheet_id = $1 AND estado = 'nuevo'`, [sid]);
      res.json({ success: true, aprobadas: r.rowCount });
    } else if (accion === 'quitar') {
      const r = await pool.query(`DELETE FROM lamina_recuadro WHERE sheet_id = $1 AND pendiente_nuevo RETURNING id`, [sid]);
      await pool.query(`UPDATE lamina_impreso SET estado = 'enlazado', nota = 'pastilla quitada por el admin' WHERE sheet_id = $1 AND estado = 'nuevo'`, [sid]);
      res.json({ success: true, quitadas: r.rowCount });
    } else res.status(400).json({ success: false, error: 'accion: aprobar | quitar' });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});


// ============================================================================
// ASIGNACIONES de catalogos a comerciales
// ============================================================================

// Ver quien tiene asignado este catalogo
app.get('/api/catalogs/:id/assignments', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const r = await pool.query(`
      SELECT u.id, u.name, u.email, u.role, u.sage_commercial_code, u.is_active,
             ca.id AS assignment_id, ca.assigned_at
      FROM users u
      LEFT JOIN catalog_assignments ca ON ca.user_id = u.id AND ca.catalog_id = $1
      WHERE u.role = 'sales' OR u.role = 'admin'
      ORDER BY u.role DESC, u.name
    `, [catalogId]);
    res.json({ success: true, users: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Asignar catalogo a usuario
app.post('/api/catalogs/:id/assignments', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const { user_id } = req.body;
    if (!user_id) {
      res.status(400).json({ success: false, error: 'user_id obligatorio' });
      return;
    }
    await pool.query(
      `INSERT INTO catalog_assignments (user_id, catalog_id) VALUES ($1, $2)
       ON CONFLICT (user_id, catalog_id) DO NOTHING`,
      [Number(user_id), catalogId]
    );
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// Desasignar catalogo de usuario
app.delete('/api/catalogs/:cid/assignments/:uid', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.cid);
    const userId = Number(req.params.uid);
    await pool.query(
      'DELETE FROM catalog_assignments WHERE catalog_id = $1 AND user_id = $2',
      [catalogId, userId]
    );
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// LAMINAS - subir PDF entero y trocear en laminas
// ============================================================================
const uploadPdf = multerUtf8({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      cb(new Error('Solo se aceptan archivos PDF'));
      return;
    }
    cb(null, true);
  }
});

app.post('/api/catalogs/:id/sheets/from-pdf', verifyToken, requireAdmin, uploadPdf.single('pdf'), async (req: AuthRequest, res: Response) => {
  let pdfPath: string | null = null;
  try {
    const catalogId = Number(req.params.id);
    if (!(await assertNotExpress(catalogId, res))) return;
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No se ha subido ningun PDF' });
      return;
    }
    pdfPath = req.file.path;
    console.log(`[PDF] Procesando PDF: ${pdfPath}`);

    // Verificar que pdftoppm esta disponible
    try {
      await execAsync('which pdftoppm');
    } catch (e) {
      res.status(500).json({ success: false, error: 'pdftoppm (poppler-utils) no esta instalado en el servidor' });
      return;
    }

    // Sacar el orden actual mas alto para que las nuevas laminas vayan despues
    const maxR = await pool.query('SELECT COALESCE(MAX(orden),0) AS max_orden FROM sheets WHERE catalog_id = $1', [catalogId]);
    let ordenSiguiente = Number(maxR.rows[0].max_orden) + 1;

    // Trocear el PDF con pdftoppm
    // Sale: prefix-001.jpg, prefix-002.jpg, etc.
    const prefix = path.join(UPLOADS_DIR, `pdf_${Date.now()}`);
    const cmd = `pdftoppm -jpeg -jpegopt quality=88 -r 250 "${pdfPath}" "${prefix}"`;
    console.log(`[PDF] Ejecutando: ${cmd}`);
    await execAsync(cmd, { maxBuffer: 50 * 1024 * 1024 });

    // Buscar los JPGs generados
    const baseName = path.basename(prefix);
    const archivos = fs.readdirSync(UPLOADS_DIR)
      .filter(f => f.startsWith(baseName + '-') && f.endsWith('.jpg'))
      .sort();

    if (archivos.length === 0) {
      res.status(500).json({ success: false, error: 'No se generaron paginas del PDF. Posiblemente este corrupto.' });
      return;
    }

    console.log(`[PDF] ${archivos.length} paginas generadas`);

    // Insertar cada pagina como una lamina en BD (+ generar miniatura)
    const laminasCreadas = [];
    for (let i = 0; i < archivos.length; i++) {
      const archivo = archivos[i];
      const imagenPath = '/uploads/' + archivo;
      const titulo = `Lamina ${ordenSiguiente}`;
      const rutaAbs = path.join(UPLOADS_DIR, archivo);
      // Corregir colores oscuros por perfil ICC embebido
      await prepararImagenLamina(rutaAbs);
      const miniaturaPath = await generarMiniatura(rutaAbs, archivo);
      const r = await pool.query(
        `INSERT INTO sheets (catalog_id, orden, titulo, imagen_path, miniatura_path)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, orden, titulo, imagen_path, miniatura_path`,
        [catalogId, ordenSiguiente, titulo, imagenPath, miniaturaPath]
      );
      laminasCreadas.push(r.rows[0]);
      await logSheetChange('created', r.rows[0].id, catalogId, r.rows[0].titulo,
        { orden: r.rows[0].orden, imagen_path: r.rows[0].imagen_path, origen: 'from-pdf' },
        { id: req.user?.id, name: req.user?.name });
      await repartirLaminaNueva(r.rows[0].id);
      // Generar tags con IA en background
      generarTagsBackground(r.rows[0].id, rutaAbs, r.rows[0].titulo);
      void encolarEtiquetaAuto(r.rows[0].id);   // v380
      ordenSiguiente++;
    }

    // Borrar el PDF original (ya no nos sirve)
    try {
      if (pdfPath) fs.unlinkSync(pdfPath);
    } catch (e) {
      console.warn('No se pudo borrar PDF temporal:', (e as Error).message);
    }

    await pool.query('UPDATE catalogs SET updated_at = NOW() WHERE id = $1', [catalogId]);

    res.status(201).json({
      success: true,
      message: `${laminasCreadas.length} laminas creadas correctamente`,
      laminas_creadas: laminasCreadas.length,
      sheets: laminasCreadas
    });
  } catch (e) {
    console.error('[PDF] Error:', e);
    // Intentar borrar el PDF si quedo
    if (pdfPath) {
      try { fs.unlinkSync(pdfPath); } catch {}
    }
    res.status(500).json({ success: false, error: (e as Error).message || 'Error procesando PDF' });
  }
});

// ============================================================================
// CLIENTES
// ============================================================================
import * as XLSX from 'xlsx';

// BÚSQUEDA TOLERANTE DE CLIENTES (29-sep-2026). Somos vascos: el mismo cliente se escribe
// con k o c (Kaja/Caja), tz/tx/ts en vez de ch (Etxeberria/Echeverria), gue→ge (Aguirre/
// Agirre), con o sin acentos y ñ, y en cualquier orden de palabras. El LIKE de antes buscaba
// la FRASE entera como subcadena, así que "iñaki olarreaga" no encontraba "IGNACIO OLARREAGA
// ARANBURU" y Eva lo duplicaba (caso real 29-sep). Ahora se casa por PALABRAS con una clave
// fonética + se toleran erratas (Levenshtein). Ver [[catalogpro-busqueda-clientes-vasco]].
function foneticaCliente(s: string): string {
  let t = (s || '').toLowerCase();
  t = t.normalize('NFD').replace(/[̀-ͯ]/g, '');       // fuera acentos
  t = t.replace(/ñ/g, 'n').replace(/ç/g, 'c').replace(/[^a-z0-9\s]/g, ' ');
  t = t.replace(/tx|tz|ts|ch/g, '1');                            // Etxe/Etche/Etze -> igual
  t = t.replace(/qu/g, 'k').replace(/q/g, 'k');
  t = t.replace(/gue/g, 'ge').replace(/gui/g, 'gi');             // Aguirre = Agirre
  t = t.replace(/ge/g, 'je').replace(/gi/g, 'ji');
  t = t.replace(/ce/g, 'se').replace(/ci/g, 'si');
  t = t.replace(/c/g, 'k').replace(/z/g, 's').replace(/v/g, 'b').replace(/y/g, 'i').replace(/h/g, '').replace(/w/g, 'u');
  t = t.replace(/1/g, 'x').replace(/(.)\1+/g, '$1');             // dobles colapsadas
  return t.replace(/\s+/g, ' ').trim();
}
const _STOP_CLI = new Set(['farmacia', 'farmasia', 'de', 'del', 'la', 'el', 'los', 'las', 'y', 'e', 'cb', 'sl', 'slu', 'sa', 'sau', 'scp', 'sll', 'ortopedia', 'ortopedya', 'parafarmacia', 'baja', 'anulado', 'anulada', 'farm']);
function _tokensCli(s: string): string[] {
  return Array.from(new Set(foneticaCliente(s).split(' ').filter(t => t.length >= 2 && !_STOP_CLI.has(t))));
}
function _lev(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0]; dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[m];
}
// Nivel de coincidencia entre dos claves: 3 exacto, 2 uno contiene al otro, 1 por errata
// (Levenshtein), 0 nada. Que el exacto pese más evita que "olareaga" case con "larea" igual
// que con "olareaga" (apellido real) y ordena mejor.
function _nivelTok(qt: string, ct: string): number {
  if (qt === ct) return 3;
  if (ct.includes(qt) || qt.includes(ct)) return 2;
  const min = Math.min(qt.length, ct.length);
  return _lev(qt, ct) <= (min <= 4 ? 1 : 2) ? 1 : 0;
}
function _casaTokCli(qt: string, ct: string): boolean { return _nivelTok(qt, ct) > 0; }
const _digitos = (s: any): string => String(s || '').replace(/\D/g, '');
const _esBajaNombre = (n: string): boolean => /^[\s]*-?[\s]*(baja|anulad)/i.test(n || '');
// Puntúa cuánto casa un cliente con la búsqueda. 0 = no sale.
function _scoreCliente(cli: any, qTok: string[], qDig: string, qLow: string): number {
  let score = 0;
  if (qTok.length) {
    const cTok = _tokensCli(cli.razon_social);
    let casados = 0, sig = false, suma = 0;
    for (const qt of qTok) {
      let best = 0;
      for (const ct of cTok) { const nv = _nivelTok(qt, ct); if (nv > best) best = nv; }
      if (best > 0) { casados++; suma += best; if (qt.length >= 4) sig = true; }
    }
    // Sale si casa algún token significativo (>=4 letras) o TODOS los que escribió.
    // La suma de niveles premia el apellido exacto sobre el parecido.
    if (casados && (sig || casados === qTok.length)) {
      score = suma * 4 + (casados === qTok.length ? 5 : 0);
    }
  }
  if (qDig.length >= 6) {
    if (_digitos(cli.cif).includes(qDig)) score = Math.max(score, 60);
    if (_digitos(cli.telefono).includes(qDig) || _digitos(cli.whatsapp).includes(qDig)) score = Math.max(score, 45);
  }
  if (qLow && String(cli.sage_code || '').toLowerCase().includes(qLow)) score = Math.max(score, 70);
  return score;
}

// Listar clientes (paginado + busqueda + filtro por comercial)
app.get('/api/clients', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const commercial = String(req.query.commercial || '').trim();
    const activeOnly = req.query.active === '1' || req.query.active === 'true';

    const whereParts: string[] = [];
    const params: any[] = [];

    // Sales solo ven los suyos. OJO: ya NO vale "mi unico codigo de Sage" — un
    // comercial puede llevar VARIAS carteras y zonas compartidas, y no debe ver los
    // clientes marcados "no los visito". Eso lo resuelve filtroClientesVisibles, que
    // es el mismo criterio que usan el mapa, el planning y los informes.
    // Se calcula sobre el usuario EFECTIVO: si el admin esta viendo como un comercial,
    // tiene que ver exactamente lo que ve el comercial.
    let filtroVisibles = '';
    if (isEffectiveSales(req)) {
      filtroVisibles = await filtroClientesVisibles(effectiveUserId(req), params, 'c');
      // BAJAS: Sage no las desactiva, arrastra el estado en el NOMBRE ("- BAJA - FARMACIA X",
      // "ANULADO"). Al comercial no le sirven de nada y encima le salen las PRIMERAS de la
      // lista (empiezan por guion). Mismo criterio que el mapa.
      if (String(req.query.incluir_bajas || '') !== 'true') {
        filtroVisibles += ` AND c.razon_social !~* '^[[:space:]]*-?[[:space:]]*(baja|anulad)'`;
      }
    } else if (commercial) {
      whereParts.push(`commercial_code = $${params.length + 1}`);
      params.push(commercial);
    }

    if (activeOnly) {
      whereParts.push('is_active = TRUE');
    }

    // El filtro de visibilidad viene ya como " AND (...)", asi que si no hay nada mas
    // arrancamos de WHERE TRUE en vez de encadenar a pelo.
    const whereSQL = whereParts.length > 0
      ? 'WHERE ' + whereParts.join(' AND ') + filtroVisibles
      : (filtroVisibles ? 'WHERE TRUE' + filtroVisibles : '');

    // BÚSQUEDA TOLERANTE: cuando hay texto, NO usamos LIKE (no perdona grafías vascas ni
    // orden ni erratas). La base es pequeña (el comercial ve cientos; el admin ~3k), así que
    // traemos los visibles y casamos en memoria por clave fonética + Levenshtein. Un municipio
    // que se escriba igual también casa (va como token del nombre no; se busca aparte abajo).
    if (search) {
      const todos = await pool.query(`SELECT c.* FROM clients c ${whereSQL}`, params);
      const qTok = _tokensCli(search);
      const qDig = _digitos(search);
      const qLow = search.toLowerCase();
      const qFonMuni = foneticaCliente(search);
      const scored: { c: any; s: number }[] = [];
      for (const cli of todos.rows) {
        let s = _scoreCliente(cli, qTok, qDig, qLow);
        // Municipio: si lo que buscó casa foneticamente con el municipio, tambien vale.
        if (!s && qTok.length && cli.municipio && foneticaCliente(cli.municipio).includes(qFonMuni) && qFonMuni.length >= 3) s = 5;
        if (s > 0) scored.push({ c: cli, s });
      }
      scored.sort((a, b) => b.s - a.s || String(a.c.razon_social || '').localeCompare(String(b.c.razon_social || '')));
      const total = scored.length;
      const pageItems = scored.slice(offset, offset + limit).map(x => x.c);
      res.json({ success: true, clients: pageItems, total, page, limit, pages: Math.ceil(total / limit) });
      return;
    }

    const countR = await pool.query(`SELECT COUNT(*)::int AS total FROM clients c ${whereSQL}`, params);
    const total = countR.rows[0].total;

    const r = await pool.query(
      `SELECT c.* FROM clients c ${whereSQL} ORDER BY c.razon_social LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    res.json({ success: true, clients: r.rows, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Ver detalle de un cliente
app.get('/api/clients/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const id = Number(req.params.id);
    const r = await pool.query('SELECT * FROM clients WHERE id = $1', [id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Cliente no encontrado' });
      return;
    }
    // Historial de visitas del cliente (las ultimas 20).
    // Admin ve todas, comercial (incluido admin impersonando) solo las suyas.
    let visitasQuery, visitasParams;
    if (req.user.role === 'admin') {
      visitasQuery = `
        SELECT v.id, v.client_id, v.user_id, v.catalog_id, v.status, v.hubo_pedido,
               v.notas_generales, v.created_at, v.confirmed_at,
               u.name AS comercial_nombre,
               c.name AS catalog_nombre,
               (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id) AS num_anotaciones
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
        LEFT JOIN catalogs c ON c.id = v.catalog_id
        WHERE v.client_id = $1
        ORDER BY v.created_at DESC
        LIMIT 20
      `;
      visitasParams = [id];
    } else {
      visitasQuery = `
        SELECT v.id, v.client_id, v.user_id, v.catalog_id, v.status, v.hubo_pedido,
               v.notas_generales, v.created_at, v.confirmed_at,
               u.name AS comercial_nombre,
               c.name AS catalog_nombre,
               (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id) AS num_anotaciones
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
        LEFT JOIN catalogs c ON c.id = v.catalog_id
        WHERE v.client_id = $1 AND v.user_id = $2
        ORDER BY v.created_at DESC
        LIMIT 20
      `;
      visitasParams = [id, req.user.id];
    }
    const visitas = await pool.query(visitasQuery, visitasParams);
    res.json({ success: true, client: r.rows[0], visitas: visitas.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// ESTADÍSTICAS POR CLIENTE
// Devuelve métricas del cliente. Algunas son "solo admin" (comercial top,
// % con pedido, tendencia). Se devuelven igualmente, pero el frontend decide
// si las muestra al comercial (extra defensa: no aporta info sensible suelta).
// Modular: cada métrica es un bloque try/catch independiente, fácil de añadir
// o quitar sin tocar el resto.
// ============================================================================
app.get('/api/clients/:id/stats', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const clientId = Number(req.params.id);

    // Verificar que el cliente existe
    const clienteR = await pool.query(`SELECT id, ciclo_visita_dias FROM clients WHERE id = $1`, [clientId]);
    if (clienteR.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Cliente no encontrado' });
      return;
    }
    const ciclo = clienteR.rows[0].ciclo_visita_dias || 90;

    // Filtro de visitas según rol (admin = todas; comercial = solo suyas)
    const esAdmin = req.user.role === 'admin';
    const filtroUsuario = esAdmin ? '' : ` AND v.user_id = ${Number(req.user.id)}`;

    const stats: any = {};

    // --- 1) Total visitas confirmadas ---
    try {
      const r = await pool.query(`
        SELECT COUNT(*)::int AS n
        FROM visits v
        WHERE v.client_id = $1 AND v.status = 'confirmed' ${filtroUsuario}
      `, [clientId]);
      stats.total_visitas = r.rows[0].n;
    } catch (e) { stats.total_visitas = 0; }

    // --- 2) Última visita ---
    try {
      const r = await pool.query(`
        SELECT v.confirmed_at, v.created_at
        FROM visits v
        WHERE v.client_id = $1 AND v.status = 'confirmed' ${filtroUsuario}
        ORDER BY v.confirmed_at DESC NULLS LAST, v.created_at DESC
        LIMIT 1
      `, [clientId]);
      stats.ultima_visita = r.rows[0]?.confirmed_at || r.rows[0]?.created_at || null;
    } catch (e) { stats.ultima_visita = null; }

    // --- 3) Próxima visita estimada (última + ciclo_visita_dias) ---
    if (stats.ultima_visita) {
      const proxima = new Date(stats.ultima_visita);
      proxima.setDate(proxima.getDate() + ciclo);
      stats.proxima_visita_estimada = proxima.toISOString();
      stats.ciclo_dias = ciclo;
    } else {
      stats.proxima_visita_estimada = null;
      stats.ciclo_dias = ciclo;
    }

    // --- 4) Total pedido acumulado (suma PVF de todas las anotaciones con producto) ---
    try {
      const r = await pool.query(`
        SELECT COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total
        FROM annotations a
        JOIN visits v ON v.id = a.visit_id
        JOIN products p ON p.id = a.product_id
        WHERE v.client_id = $1 AND v.status = 'confirmed' ${filtroUsuario}
          AND a.cantidad IS NOT NULL AND p.precio_pvf IS NOT NULL
      `, [clientId]);
      stats.total_pedido_acumulado = Number(r.rows[0].total) || 0;
    } catch (e) { stats.total_pedido_acumulado = 0; }

    // --- 5) Top 5 productos más pedidos ---
    try {
      const r = await pool.query(`
        SELECT p.codigo, p.nombre, SUM(a.cantidad)::int AS cant_total,
               COUNT(DISTINCT v.id)::int AS veces
        FROM annotations a
        JOIN visits v ON v.id = a.visit_id
        JOIN products p ON p.id = a.product_id
        WHERE v.client_id = $1 AND v.status = 'confirmed' ${filtroUsuario}
          AND a.cantidad IS NOT NULL
        GROUP BY p.id, p.codigo, p.nombre
        ORDER BY cant_total DESC NULLS LAST
        LIMIT 5
      `, [clientId]);
      stats.top_productos = r.rows;
    } catch (e) { stats.top_productos = []; }

    // --- 6) Comercial que más le visita (SOLO ADMIN) ---
    if (esAdmin) {
      try {
        const r = await pool.query(`
          SELECT u.name AS comercial, COUNT(v.id)::int AS visitas
          FROM visits v
          JOIN users u ON u.id = v.user_id
          WHERE v.client_id = $1 AND v.status = 'confirmed'
          GROUP BY u.id, u.name
          ORDER BY visitas DESC
          LIMIT 1
        `, [clientId]);
        stats.comercial_top = r.rows[0] || null;
      } catch (e) { stats.comercial_top = null; }
    }

    // --- 7) % visitas con pedido vs sin pedido (SOLO ADMIN) ---
    if (esAdmin) {
      try {
        const r = await pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE hubo_pedido)::int AS con_pedido,
            COUNT(*) FILTER (WHERE NOT hubo_pedido)::int AS sin_pedido,
            COUNT(*)::int AS total
          FROM visits
          WHERE client_id = $1 AND status = 'confirmed'
        `, [clientId]);
        const t = r.rows[0].total;
        stats.pct_con_pedido = t > 0 ? Math.round((r.rows[0].con_pedido / t) * 100) : 0;
        stats.visitas_con_pedido = r.rows[0].con_pedido;
        stats.visitas_sin_pedido = r.rows[0].sin_pedido;
      } catch (e) {
        stats.pct_con_pedido = 0;
        stats.visitas_con_pedido = 0;
        stats.visitas_sin_pedido = 0;
      }
    }

    // --- 8) Tendencia: último pedido vs media (SOLO ADMIN) ---
    if (esAdmin) {
      try {
        // Calculamos el total PVF de cada visita confirmada y comparamos el último con la media
        const r = await pool.query(`
          SELECT v.id, v.confirmed_at,
                 COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total_visita
          FROM visits v
          LEFT JOIN annotations a ON a.visit_id = v.id
          LEFT JOIN products p ON p.id = a.product_id
          WHERE v.client_id = $1 AND v.status = 'confirmed'
          GROUP BY v.id, v.confirmed_at
          HAVING COALESCE(SUM(a.cantidad * p.precio_pvf), 0) > 0
          ORDER BY v.confirmed_at DESC
        `, [clientId]);
        if (r.rows.length >= 2) {
          const ultimo = Number(r.rows[0].total_visita);
          const previas = r.rows.slice(1).map((x: any) => Number(x.total_visita));
          const media = previas.reduce((s: number, v: number) => s + v, 0) / previas.length;
          const variacion = media > 0 ? Math.round(((ultimo - media) / media) * 100) : 0;
          stats.tendencia = {
            ultimo_pedido: ultimo,
            media_anteriores: Math.round(media * 100) / 100,
            variacion_pct: variacion,
            direccion: variacion > 5 ? 'sube' : variacion < -5 ? 'baja' : 'estable'
          };
        } else {
          stats.tendencia = null;
        }
      } catch (e) { stats.tendencia = null; }
    }

    res.json({ success: true, stats });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// DASHBOARD ADMIN — Fase 1 (5 widgets)
// Cada widget es un bloque try/catch independiente. Fácil añadir/quitar.
// AA1: periodo = mes actual (día 1 del mes hasta hoy)
// BB1: solo admin (requireRealAdmin)
// ============================================================================
app.get('/api/dashboard', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const data: any = {};
    // Rangos: mes actual (1º del mes a hoy) y "hoy"
    const fechaInicioMes = `DATE_TRUNC('month', CURRENT_DATE)`;
    const fechaHoy = `CURRENT_DATE`;

    // --- Widget 1: Visitas de hoy ---
    try {
      const r = await pool.query(`
        SELECT v.id, v.status, v.hubo_pedido, v.created_at, v.confirmed_at,
               c.razon_social AS cliente_nombre,
               c.municipio AS cliente_municipio,
               u.name AS comercial_nombre,
               (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id) AS num_anotaciones
        FROM visits v
        LEFT JOIN clients c ON c.id = v.client_id
        LEFT JOIN users u ON u.id = v.user_id
        WHERE v.created_at >= ${fechaHoy}
          AND v.created_at < ${fechaHoy} + INTERVAL '1 day'
        ORDER BY v.created_at DESC
        LIMIT 50
      `);
      data.visitas_hoy = r.rows;
    } catch (e) { data.visitas_hoy = []; }

    // --- Widget 2: Resumen del mes ---
    try {
      const visitasMes = await pool.query(`
        SELECT COUNT(*)::int AS total_visitas,
               COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmadas,
               COUNT(DISTINCT user_id)::int AS comerciales_activos
        FROM visits
        WHERE created_at >= ${fechaInicioMes}
      `);
      const totalPVF = await pool.query(`
        SELECT COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total
        FROM annotations a
        JOIN visits v ON v.id = a.visit_id
        JOIN products p ON p.id = a.product_id
        WHERE v.created_at >= ${fechaInicioMes}
          AND v.status = 'confirmed'
          AND a.cantidad IS NOT NULL
          AND p.precio_pvf IS NOT NULL
      `);
      data.resumen_mes = {
        total_visitas: visitasMes.rows[0].total_visitas,
        confirmadas: visitasMes.rows[0].confirmadas,
        comerciales_activos: visitasMes.rows[0].comerciales_activos,
        total_pvf: Number(totalPVF.rows[0].total) || 0
      };
    } catch (e) {
      data.resumen_mes = { total_visitas: 0, confirmadas: 0, comerciales_activos: 0, total_pvf: 0 };
    }

    // --- Widget 3: Clientes sin visitar hace X días (los más vencidos) ---
    // Se considera "vencido" si su última visita es más antigua que ciclo+30 días
    // o nunca tuvo visita y su created_at supera 60 días (cliente importado hace tiempo).
    // Devolvemos los 10 más vencidos.
    try {
      const r = await pool.query(`
        SELECT c.id, c.razon_social, c.municipio, c.ultima_visita_at,
               COALESCE(c.ciclo_visita_dias, 90) AS ciclo,
               CASE
                 WHEN c.ultima_visita_at IS NULL THEN
                   EXTRACT(DAY FROM (NOW() - c.created_at))::int
                 ELSE
                   EXTRACT(DAY FROM (NOW() - c.ultima_visita_at))::int
               END AS dias_sin_visitar
        FROM clients c
        WHERE c.is_active = TRUE
          AND (
            (c.ultima_visita_at IS NULL AND c.created_at < NOW() - INTERVAL '60 days')
            OR (c.ultima_visita_at IS NOT NULL AND c.ultima_visita_at < NOW() - (COALESCE(c.ciclo_visita_dias, 90) || ' days')::interval)
          )
        ORDER BY dias_sin_visitar DESC
        LIMIT 10
      `);
      data.sin_visitar = r.rows;
    } catch (e) { data.sin_visitar = []; }

    // --- Widget 4: Top productos del mes (más pedidos) ---
    try {
      const r = await pool.query(`
        SELECT p.id, p.codigo, p.nombre,
               SUM(a.cantidad)::int AS uds_total,
               COUNT(DISTINCT v.id)::int AS visitas,
               COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total_pvf
        FROM annotations a
        JOIN visits v ON v.id = a.visit_id
        JOIN products p ON p.id = a.product_id
        WHERE v.created_at >= ${fechaInicioMes}
          AND v.status = 'confirmed'
          AND a.cantidad IS NOT NULL
        GROUP BY p.id, p.codigo, p.nombre
        ORDER BY uds_total DESC NULLS LAST
        LIMIT 10
      `);
      data.top_productos = r.rows.map((x: any) => ({ ...x, total_pvf: Number(x.total_pvf) || 0 }));
    } catch (e) { data.top_productos = []; }

    // --- Widget 5: Top clientes del mes (los que más han pedido en PVF) ---
    try {
      const r = await pool.query(`
        SELECT c.id, c.razon_social, c.municipio,
               COUNT(DISTINCT v.id)::int AS visitas,
               COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total_pvf
        FROM visits v
        JOIN clients c ON c.id = v.client_id
        LEFT JOIN annotations a ON a.visit_id = v.id
        LEFT JOIN products p ON p.id = a.product_id AND p.precio_pvf IS NOT NULL
        WHERE v.created_at >= ${fechaInicioMes}
          AND v.status = 'confirmed'
        GROUP BY c.id, c.razon_social, c.municipio
        HAVING COALESCE(SUM(a.cantidad * p.precio_pvf), 0) > 0
        ORDER BY total_pvf DESC
        LIMIT 10
      `);
      data.top_clientes = r.rows.map((x: any) => ({ ...x, total_pvf: Number(x.total_pvf) || 0 }));
    } catch (e) { data.top_clientes = []; }

    // --- Widget 6: Comerciales del mes (ranking visitas + PVF) ---
    try {
      const r = await pool.query(`
        SELECT u.id, u.name,
               COUNT(DISTINCT v.id)::int AS visitas,
               COUNT(DISTINCT v.id) FILTER (WHERE v.hubo_pedido)::int AS con_pedido,  -- DISTINCT: tras el JOIN con annotations cada visita salía una vez por línea
               COALESCE(SUM(a.cantidad * p.precio_pvf), 0)::numeric AS total_pvf
        FROM users u
        JOIN visits v ON v.user_id = u.id
        LEFT JOIN annotations a ON a.visit_id = v.id
        LEFT JOIN products p ON p.id = a.product_id AND p.precio_pvf IS NOT NULL
        WHERE v.created_at >= DATE_TRUNC('month', CURRENT_DATE)
          AND v.status = 'confirmed'
        GROUP BY u.id, u.name
        ORDER BY visitas DESC, total_pvf DESC
        LIMIT 10
      `);
      data.ranking_comerciales = r.rows.map((x: any) => ({ ...x, total_pvf: Number(x.total_pvf) || 0 }));
    } catch (e) { data.ranking_comerciales = []; }

    // --- Widget 7: Visitas por semana (últimas 8 semanas) ---
    // Devuelve un array con {semana_inicio, visitas} para últimas 8 semanas (incluyendo la actual)
    try {
      const r = await pool.query(`
        WITH semanas AS (
          SELECT generate_series(
            DATE_TRUNC('week', CURRENT_DATE) - INTERVAL '7 weeks',
            DATE_TRUNC('week', CURRENT_DATE),
            INTERVAL '1 week'
          ) AS semana_inicio
        )
        SELECT s.semana_inicio,
               COALESCE(COUNT(v.id), 0)::int AS visitas,
               COALESCE(COUNT(v.id) FILTER (WHERE v.hubo_pedido), 0)::int AS con_pedido
        FROM semanas s
        LEFT JOIN visits v ON DATE_TRUNC('week', v.created_at) = s.semana_inicio
                           AND v.status = 'confirmed'
        GROUP BY s.semana_inicio
        ORDER BY s.semana_inicio ASC
      `);
      data.visitas_por_semana = r.rows;
    } catch (e) { data.visitas_por_semana = []; }

    // --- Widget 8: Próximas visitas previstas (ciclo vence en próximos 7 días) ---
    // Solo clientes cuya última visita + ciclo cae entre hoy y dentro de 7 días.
    // Los que YA están vencidos NO entran aquí (esos están en "Sin visitar").
    try {
      const r = await pool.query(`
        SELECT c.id, c.razon_social, c.municipio,
               c.ultima_visita_at,
               COALESCE(c.ciclo_visita_dias, 90) AS ciclo,
               (c.ultima_visita_at + (COALESCE(c.ciclo_visita_dias, 90) || ' days')::interval)::date AS fecha_prevista,
               EXTRACT(DAY FROM ((c.ultima_visita_at + (COALESCE(c.ciclo_visita_dias, 90) || ' days')::interval) - NOW()))::int AS dias_restantes
        FROM clients c
        WHERE c.is_active = TRUE
          AND c.ultima_visita_at IS NOT NULL
          AND (c.ultima_visita_at + (COALESCE(c.ciclo_visita_dias, 90) || ' days')::interval) > NOW()
          AND (c.ultima_visita_at + (COALESCE(c.ciclo_visita_dias, 90) || ' days')::interval) <= NOW() + INTERVAL '7 days'
        ORDER BY fecha_prevista ASC
        LIMIT 10
      `);
      data.proximas_previstas = r.rows;
    } catch (e) { data.proximas_previstas = []; }

    res.json({ success: true, dashboard: data });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Importar clientes desde Excel de Sage (admin)
const uploadExcel = multerUtf8({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const name = file.originalname.toLowerCase();
    if (!name.endsWith('.xlsx') && !name.endsWith('.xls')) {
      cb(new Error('Solo se aceptan archivos Excel (.xlsx o .xls)'));
      return;
    }
    cb(null, true);
  }
});

app.post('/api/clients/import-sage', verifyToken, requireAdmin, uploadExcel.single('excel'), async (req: AuthRequest, res: Response) => {
  let filePath: string | null = null;
  try {
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No se ha subido ningun Excel' });
      return;
    }
    filePath = req.file.path;
    console.log(`[IMPORT] Procesando Excel: ${filePath}`);

    const workbook = XLSX.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

    if (rows.length < 2) {
      res.status(400).json({ success: false, error: 'Excel vacio o sin datos' });
      return;
    }

    // Validar cabecera
    const header = rows[0].map((h: any) => String(h).trim().toLowerCase());
    const expectedCols = ['cód. cliente', 'razón social', 'cif/dni', 'deleg.', 'teléfono', 'municipio', 'provincia', 'comercial asig.', 'cód. contable', 'categoría', 'correo electrónico1'];
    let cabeceraOk = true;
    for (let i = 0; i < expectedCols.length; i++) {
      if (!header[i] || !header[i].includes(expectedCols[i].split('.')[0].split(' ')[0])) {
        // permisivo: si la primera palabra coincide, ok
      }
    }
    // No validamos estrictamente, solo avisamos
    console.log(`[IMPORT] Cabecera leida: ${header.join(' | ')}`);

    let nuevos = 0;
    let actualizados = 0;
    let dadosBaja = 0;
    let ignorados = 0;
    let errores = 0;
    const erroresList: string[] = [];

    // Procesar cada fila
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      try {
        const sage_code = String(row[0] || '').trim();
        const razon_social_raw = String(row[1] || '').trim();
        const cif = String(row[2] || '').trim() || null;
        // const deleg = String(row[3] || '').trim();
        const telefono = String(row[4] || '').trim() || null;
        const municipio = String(row[5] || '').trim() || null;
        const provincia = String(row[6] || '').trim() || null;
        const commercial_code = String(row[7] || '').trim() || null;
        // const cod_contable = String(row[8] || '').trim();
        const categoria = String(row[9] || '').trim() || null;
        const email = String(row[10] || '').trim() || null;

        // Ignorar filas vacias o "CLIENTES VARIOS"
        if (!sage_code || !razon_social_raw || razon_social_raw.toUpperCase().includes('CLIENTES VARIOS')) {
          ignorados++;
          continue;
        }

        // Detectar BAJA-
        let is_active = true;
        let razon_social = razon_social_raw;
        const upper = razon_social_raw.toUpperCase();
        if (upper.startsWith('BAJA-') || upper.startsWith('BAJA -') || upper.startsWith('BAJA ')) {
          is_active = false;
          razon_social = razon_social_raw.replace(/^BAJA\s*-?\s*/i, '').trim();
          dadosBaja++;
        }

        // INSERT o UPDATE (por sage_code)
        // NOTA: email_alternativo NO se incluye en UPDATE intencionalmente.
        // Si un comercial añadió un email_alternativo durante una visita
        // (caso "el cliente pide enviar a otra direccion"), debe persistir
        // entre re-importaciones del Sage. Solo se machaca con un UPDATE
        // manual o desde el endpoint resend-to-custom con guardar_en_cliente=true.
        const existe = await pool.query('SELECT id FROM clients WHERE sage_code = $1', [sage_code]);
        if (existe.rows.length > 0) {
          // UPDATE
          await pool.query(
            `UPDATE clients SET
              razon_social = $1, cif = $2, telefono = $3,
              municipio = $4, provincia = $5, commercial_code = $6,
              categoria = $7, email = $8, is_active = $9, updated_at = NOW()
             WHERE sage_code = $10`,
            [razon_social, cif, telefono, municipio, provincia, commercial_code, categoria, email, is_active, sage_code]
          );
          actualizados++;
        } else {
          // INSERT
          await pool.query(
            `INSERT INTO clients
              (sage_code, razon_social, cif, telefono, municipio, provincia, commercial_code, categoria, email, is_active)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [sage_code, razon_social, cif, telefono, municipio, provincia, commercial_code, categoria, email, is_active]
          );
          nuevos++;
        }
      } catch (e) {
        errores++;
        if (erroresList.length < 10) {
          erroresList.push(`Fila ${i + 1}: ${(e as Error).message}`);
        }
      }
    }

    // Borrar el Excel temporal
    try { if (filePath) fs.unlinkSync(filePath); } catch {}

    const total_en_bd = (await pool.query('SELECT COUNT(*)::int AS n FROM clients')).rows[0].n;

    res.json({
      success: true,
      mensaje: `Importacion completada`,
      nuevos,
      actualizados,
      dados_de_baja: dadosBaja,
      ignorados,
      errores,
      errores_detalle: erroresList,
      total_en_bd
    });
  } catch (e) {
    console.error('[IMPORT] Error:', e);
    if (filePath) { try { fs.unlinkSync(filePath); } catch {} }
    res.status(500).json({ success: false, error: (e as Error).message || 'Error importando Excel' });
  }
});

// ============================================================================
// B6 - VISITAS Y ANOTACIONES (pedidos durante visita comercial)
// ============================================================================
// Concepto: una visita es UN comercial visitando UN cliente con UN catalogo.
// Mientras dura, el comercial puede escribir anotaciones (= items pedidos / notas)
// asociadas a una lamina concreta. Cuando termina, "confirma" la visita.
//
// Reglas:
//  - Solo puede tener UNA visita en estado 'draft' por (comercial, cliente) a la vez.
//    Si ya existe, devolvemos esa misma para continuarla.
//  - Comerciales solo ven SUS propias visitas. Admin REAL ve todas. Admin
//    impersonando ve las del comercial impersonado (rol efectivo = sales).
//  - Cuando se confirma, marcamos confirmed_at y hubo_pedido segun anotaciones tipo='pedido'.

// Helper: averiguar el user_id "efectivo" (admin impersonando -> el comercial)
function effectiveUserId(req: AuthRequest): number {
  return req.user!.id;
}

// Helper: determinar si el rol efectivo es comercial
// TODOS los codigos de Sage de un comercial (puede llevar varias carteras: la suya y
// la de otra persona en otra zona). Devuelve [] si no tiene ninguno.
async function codigosSageDe(userId: number): Promise<string[]> {
  const r = await pool.query(
    `SELECT codigo FROM user_sage_codes WHERE user_id = $1
      UNION
     SELECT sage_commercial_code FROM users
      WHERE id = $1 AND sage_commercial_code IS NOT NULL AND TRIM(sage_commercial_code) <> ''`,
    [userId]);
  return r.rows.map((x: any) => String(x.codigo)).filter(Boolean);
}

// QUE CLIENTES VE UN COMERCIAL. Antes era solo "los de mi codigo de Sage"; ahora se
// suman las zonas que lleve asignadas, que pueden estar COMPARTIDAS:
//   Fernando -> Navarra 'todos'                    (toda Navarra, lleve el codigo que lleve)
//   Eva      -> Navarra 'todos_excepto' [2]        (Navarra MENOS la cartera de Fernando)
// Devuelve el trozo de SQL (" AND (...)") y va empujando en `params` lo que necesite.
async function filtroClientesVisibles(userId: number, params: any[], alias = 'c'): Promise<string> {
  const codigos = await codigosSageDe(userId);
  const zonas = await pool.query(
    `SELECT zona_id, alcance, excluir_codigos FROM user_zonas WHERE user_id = $1`, [userId]);
  const ors: string[] = [];
  if (codigos.length) {
    params.push(codigos);
    ors.push(`${alias}.commercial_code = ANY($${params.length}::text[])`);
  }
  for (const z of zonas.rows) {
    if (z.alcance === 'todos') {
      params.push(Number(z.zona_id));
      ors.push(`${alias}.zona_id = $${params.length}`);
    } else if (z.alcance === 'todos_excepto') {
      params.push(Number(z.zona_id));
      const pZona = params.length;
      const exc = String(z.excluir_codigos || '').split(',').map(x => x.trim()).filter(Boolean);
      if (exc.length) {
        params.push(exc);
        ors.push(`(${alias}.zona_id = $${pZona} AND (${alias}.commercial_code IS NULL OR ${alias}.commercial_code <> ALL($${params.length}::text[])))`);
      } else {
        ors.push(`${alias}.zona_id = $${pZona}`);
      }
    }
  }
  // CLIENTE RESERVADO: si esta reservado A OTRO comercial, no lo ve aunque sea de su
  // zona/codigo; si esta reservado A EL, lo ve SIEMPRE (aunque no sea de su codigo ni
  // zona). Sin reservar -> lo de siempre (codigos/zonas).
  params.push(userId);
  const pMe = params.length;
  const base = ors.length ? `(${ors.join(' OR ')})` : 'FALSE';
  // Los marcados "no lo visito" nunca salen: son clientes que Sage le asigna pero que
  // no son de su ruta (clubs, tiendas...).
  // CLIENTE COMPARTIDO: si está compartido con él, lo ve aunque su zona lo excluya (salvo
  // que esté reservado a otro: la reserva manda).
  return ` AND (${alias}.reservado_user_id = $${pMe} OR (${alias}.reservado_user_id IS NULL AND (${base} OR $${pMe} = ANY(${alias}.compartido_con)))) AND ${alias}.no_visitar = FALSE`;
}

function isEffectiveSales(req: AuthRequest): boolean {
  return req.user!.role === 'sales';
}

// POST iniciar visita (o continuar la existente)
// Body: { client_id, catalog_id }
app.post('/api/visits/start', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    // Admin real (sin impersonar) NO puede hacer visitas: bloqueado a nivel backend
    if (req.user?.role === 'oficina') {
      res.status(403).json({ success: false, error: 'Tu cuenta es de consulta: puedes ver los catálogos, pero no hacer visitas ni pedidos.' });
      return;
    }
    if (req.user?.role === 'admin') {
      res.status(403).json({ success: false, error: 'Como administrador no puedes hacer visitas. Usa "Ver como" o entra con cuenta comercial.' });
      return;
    }
    const { client_id, catalog_id } = req.body;
    if (!client_id || !catalog_id) {
      res.status(400).json({ success: false, error: 'client_id y catalog_id obligatorios' });
      return;
    }
    const userId = effectiveUserId(req);
    // Buscar visita draft existente para este (user, client)
    const existing = await pool.query(
      `SELECT * FROM visits WHERE user_id = $1 AND client_id = $2 AND status = 'draft' ORDER BY created_at DESC LIMIT 1`,
      [userId, Number(client_id)]
    );
    if (existing.rows.length > 0) {
      // Si el catalogo cambia, lo actualizamos (el comercial puede haber abierto otro)
      if (existing.rows[0].catalog_id !== Number(catalog_id)) {
        await pool.query(`UPDATE visits SET catalog_id = $1 WHERE id = $2`, [Number(catalog_id), existing.rows[0].id]);
        existing.rows[0].catalog_id = Number(catalog_id);
      }
      res.json({ success: true, visit: existing.rows[0], continued: true });
      return;
    }
    // ¿HAY OTRA VISITA ABIERTA CON OTRO CLIENTE? Antes se creaba una segunda en
    // silencio: el comercial se dejaba el pedido de la farmacia anterior a medias y sin
    // enviar, y no se enteraba nadie. Ahora se avisa y decide él (forzar=true).
    if (!req.body.forzar) {
      const otra = await pool.query(
        `SELECT v.id, v.client_id, v.catalog_id, v.created_at, c.razon_social,
                (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id) AS lineas
           FROM visits v LEFT JOIN clients c ON c.id = v.client_id
          WHERE v.user_id = $1 AND v.status = 'draft'
          ORDER BY v.created_at DESC LIMIT 1`, [userId]);
      if (otra.rows.length > 0) {
        res.status(409).json({
          success: false,
          error: 'Tienes una visita sin terminar en ' + (otra.rows[0].razon_social || 'otro cliente'),
          visita_abierta: otra.rows[0]
        });
        return;
      }
    }
    // Crear nueva
    const cat = await pool.query(`SELECT version FROM catalogs WHERE id = $1`, [Number(catalog_id)]);
    const versionCat = cat.rows[0]?.version || 1;
    const r = await pool.query(
      `INSERT INTO visits (client_id, user_id, catalog_id, version_catalog, status)
       VALUES ($1, $2, $3, $4, 'draft') RETURNING *`,
      [Number(client_id), userId, Number(catalog_id), versionCat]
    );
    // Actualizar ultima_visita_at del cliente
    await pool.query(`UPDATE clients SET ultima_visita_at = NOW() WHERE id = $1`, [Number(client_id)]);
    res.json({ success: true, visit: r.rows[0], continued: false });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// I.3: SINCRONIZACION de visita offline + sus anotaciones de golpe.
// Recibe: { client_id, catalog_id, created_at, confirm: bool, annotations: [{ sheet_id, texto_libre, tipo, pos_x, pos_y, orden_en_visita }] }
// Devuelve: { success: true, visit_id, annotation_ids_map: { local_id_anot: id_real } }
app.post('/api/sync/visit-batch', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = effectiveUserId(req);
    const { client_id, catalog_id, created_at, confirm, annotations, notas_generales } = req.body;

    if (!client_id || !catalog_id) {
      res.status(400).json({ success: false, error: 'client_id y catalog_id obligatorios' });
      return;
    }

    // Validar que el cliente existe (puede haber sido borrado entre que se creó offline y ahora)
    const cliCheck = await pool.query(`SELECT id FROM clients WHERE id = $1 AND is_active = TRUE`, [Number(client_id)]);
    if (cliCheck.rows.length === 0) {
      res.status(400).json({ success: false, error: 'El cliente ya no existe o está inactivo' });
      return;
    }

    // Validar catálogo
    const catCheck = await pool.query(`SELECT version FROM catalogs WHERE id = $1`, [Number(catalog_id)]);
    if (catCheck.rows.length === 0) {
      res.status(400).json({ success: false, error: 'El catálogo ya no existe' });
      return;
    }
    const versionCat = catCheck.rows[0].version || 1;

    // Crear visita con timestamp original (created_at offline) preservado
    const createdAtPg = created_at ? new Date(created_at).toISOString() : new Date().toISOString();
    const visitR = await pool.query(
      `INSERT INTO visits (client_id, user_id, catalog_id, version_catalog, status, created_at, notas_generales)
       VALUES ($1, $2, $3, $4, 'draft', $5::timestamp, $6) RETURNING *`,
      [Number(client_id), userId, Number(catalog_id), versionCat, createdAtPg, notas_generales || null]
    );
    const visitId = visitR.rows[0].id;

    // Crear anotaciones (mapeando local_id → id real)
    const annIdMap: any = {};
    let ordenContador = 1;
    if (Array.isArray(annotations)) {
      for (const ann of annotations) {
        try {
          const tipoFinal = ['pedido', 'devolucion', 'nota'].includes(ann.tipo) ? ann.tipo : 'pedido';
          // pos_x/pos_y opcionales
          let posX: number | null = null, posY: number | null = null;
          if (ann.pos_x != null && ann.pos_x !== '') {
            const px = Number(ann.pos_x);
            if (Number.isFinite(px) && px >= 0 && px <= 1) posX = px;
          }
          if (ann.pos_y != null && ann.pos_y !== '') {
            const py = Number(ann.pos_y);
            if (Number.isFinite(py) && py >= 0 && py <= 1) posY = py;
          }
          const orden = Number(ann.orden_en_visita) || ordenContador++;
          // Se guarda TODO lo de la linea, no solo el texto. Antes esta via (la de los
          // pedidos tomados sin cobertura) perdia cantidad, producto, zona y las
          // condiciones pactadas: llegaban a la oficina como texto suelto, fuera de la
          // tabla del PDF y sin importes para el comercial.
          const cantSync = (ann.cantidad !== undefined && ann.cantidad !== null && ann.cantidad !== '')
            ? Number(ann.cantidad) : null;
          const cantOk = (cantSync != null && Number.isFinite(cantSync) && cantSync > 0 && cantSync <= 99999) ? cantSync : null;
          const annR = await pool.query(
            `INSERT INTO annotations (visit_id, sheet_id, orden_en_visita, texto_libre, tipo, pos_x, pos_y,
                                      product_id, cantidad, zone_id, es_comision, descuento, almacen, num_socio,
                                      referencia, bonificacion, oferta_texto, nota_extra, rep_celda,
                                      dev_estado, dev_motivo, dev_resolucion, dev_cambio_producto, dev_cambio_motivo, dev_retirada)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
            [
              visitId,
              ann.sheet_id ? Number(ann.sheet_id) : null,
              orden,
              String(ann.texto_libre || '').trim().substring(0, 500) || '(sin texto)',
              tipoFinal,
              posX,
              posY,
              ann.product_id ? Number(ann.product_id) : null,
              cantOk,
              ann.zone_id ? Number(ann.zone_id) : null,
              !!ann.es_comision,
              (ann.descuento !== undefined && ann.descuento !== null && ann.descuento !== '') ? Number(ann.descuento) : null,
              ann.almacen ? String(ann.almacen).trim().substring(0, 150) : null,
              ann.num_socio ? String(ann.num_socio).trim().substring(0, 60) : null,
              ann.referencia ? String(ann.referencia).trim().substring(0, 120) : null,
              ann.bonificacion ? String(ann.bonificacion).trim().substring(0, 60) : null,
              ann.oferta_texto ? String(ann.oferta_texto).trim().substring(0, 120) : null,
              ann.nota_extra ? String(ann.nota_extra).trim().substring(0, 300) : null,
              ann.rep_celda ? String(ann.rep_celda).trim().substring(0, 160) : null,
              ..._devTuple(_parseDevFields(ann, tipoFinal))
            ]
          );
          if (ann.local_id) annIdMap[ann.local_id] = annR.rows[0].id;
        } catch (errAnn) {
          console.error('[SYNC] Error insertando anotación:', (errAnn as Error).message);
        }
      }
    }

    // Si confirm=true, confirmar la visita (mantiene comportamiento de POST /:id/confirm)
    let confirmed = false;
    if (confirm) {
      try {
        await pool.query(
          `UPDATE visits SET status = 'confirmed', confirmed_at = NOW() WHERE id = $1`,
          [visitId]
        );
        // ultima_visita_at del cliente
        await pool.query(`UPDATE clients SET ultima_visita_at = NOW() WHERE id = $1`, [Number(client_id)]);
        confirmed = true;
        // EMAILS. Antes no se enviaban al sincronizar por miedo a que una visita vieja
        // reventase el buzon de la oficina. Pero ahora este ES el camino normal de un
        // pedido tomado sin cobertura: si no salen, la oficina no se entera y el
        // comercial se queda tan tranquilo porque la app le dijo que se enviaba solo.
        // Termino medio: se envian si el pedido es RECIENTE (7 dias). Si es mas viejo,
        // queda confirmado y se avisa para mandarlo a mano desde el detalle.
        const dias = (Date.now() - new Date(createdAtPg).getTime()) / 86400000;
        if (dias <= 7) {
          enviarEmailsVisita(visitId).catch((err: any) =>
            console.error('[SYNC] Emails de la visita ' + visitId + ':', err.message));
        } else {
          console.warn('[SYNC] Visita ' + visitId + ' de hace ' + Math.round(dias) + ' dias: NO se envian emails automaticos');
        }
      } catch (errConf) {
        console.error('[SYNC] Error confirmando visita:', (errConf as Error).message);
      }
    }

    res.json({
      success: true,
      visit_id: visitId,
      confirmed,
      annotation_ids_map: annIdMap,
      annotations_count: Object.keys(annIdMap).length
    });
  } catch (e) {
    console.error('[SYNC/VISIT-BATCH] ERROR:', (e as Error).message);
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// I.3: descargar lista de clientes asignados al comercial para uso offline.
// Devuelve solo los campos necesarios para la ficha + alta de visita.
app.get('/api/sync/my-clients', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const userId = effectiveUserId(req);

    const params: any[] = [];
    let whereClause = `c.is_active = TRUE`;

    if (isEffectiveSales(req)) {
      // Comercial: solo sus clientes asignados (por commercial_code)
      whereClause += await filtroClientesVisibles(userId, params);
    }

    const r = await pool.query(
      `SELECT id, sage_code, razon_social, cif, cp, direccion, municipio, provincia,
              telefono, whatsapp, email, email_alternativo, commercial_code, categoria,
              latitude, longitude, ciclo_visita_dias, ultima_visita_at, notas_internas
       FROM clients c
       WHERE ${whereClause}
       ORDER BY razon_social
       LIMIT 5000`,
      params
    );

    // Planning offline: incluir la configuración del planning para que el frontend
    // pueda calcular los estados localmente cuando no haya red.
    let planningConfig = {
      ciclo_default: 90,
      ventana_proxima_dias: 15,
      ventana_urgente_dias: 15
    };
    try {
      const cfgR = await pool.query(
        `SELECT clave, valor FROM email_config WHERE clave IN
         ('planning_ciclo_default','planning_ventana_proxima_dias','planning_ventana_urgente_dias')`
      );
      cfgR.rows.forEach((row: any) => {
        if (row.clave === 'planning_ciclo_default') planningConfig.ciclo_default = Number(row.valor) || 90;
        if (row.clave === 'planning_ventana_proxima_dias') planningConfig.ventana_proxima_dias = Number(row.valor) || 15;
        if (row.clave === 'planning_ventana_urgente_dias') planningConfig.ventana_urgente_dias = Number(row.valor) || 15;
      });
    } catch (_) {}

    res.json({ success: true, clientes: r.rows, total: r.rows.length, planning_config: planningConfig });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET visita actual (draft) del usuario - si existe
app.get('/api/visits/current', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = effectiveUserId(req);
    const r = await pool.query(
      `SELECT v.*, c.razon_social AS cliente_nombre, cat.name AS catalog_nombre
       FROM visits v
       LEFT JOIN clients c ON c.id = v.client_id
       LEFT JOIN catalogs cat ON cat.id = v.catalog_id
       WHERE v.user_id = $1 AND v.status = 'draft'
       ORDER BY v.created_at DESC LIMIT 1`,
      [userId]
    );
    res.json({ success: true, visit: r.rows[0] || null });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// F: GET resumen de la ULTIMA visita CERRADA de un cliente.
// Devuelve fecha, comercial, catalogo, pedidos/devoluciones/notas, y notas generales.
// Permisos: comercial solo ve sus propias visitas con ese cliente. Admin ve todas.
// Devuelve {visit: null, annotations: []} si no hay visita cerrada con el cliente.
app.get('/api/clients/:id/last-visit-summary', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const clientId = Number(req.params.id);
    const userId = effectiveUserId(req);
    let q, params;
    if (isEffectiveSales(req)) {
      // Comercial: solo SUS visitas con este cliente
      q = `
        SELECT v.*, u.name AS comercial_nombre, cat.name AS catalog_nombre
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
        LEFT JOIN catalogs cat ON cat.id = v.catalog_id
        WHERE v.client_id = $1 AND v.user_id = $2
          AND v.status IN ('confirmed', 'sent')
        ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC
        LIMIT 1
      `;
      params = [clientId, userId];
    } else {
      // Admin: cualquier visita cerrada del cliente
      q = `
        SELECT v.*, u.name AS comercial_nombre, cat.name AS catalog_nombre
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
        LEFT JOIN catalogs cat ON cat.id = v.catalog_id
        WHERE v.client_id = $1
          AND v.status IN ('confirmed', 'sent')
        ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC
        LIMIT 1
      `;
      params = [clientId];
    }
    const r = await pool.query(q, params);
    if (r.rows.length === 0) {
      res.json({ success: true, visit: null, annotations: [] });
      return;
    }
    const visit = r.rows[0];
    // Cargar anotaciones con datos lamina
    const anots = await pool.query(`
      SELECT a.*, s.titulo AS sheet_titulo, s.orden AS sheet_orden, s.imagen_path AS sheet_imagen
      FROM annotations a
      LEFT JOIN sheets s ON s.id = a.sheet_id
      WHERE a.visit_id = $1
      ORDER BY a.orden_en_visita, a.id`, [visit.id]);
    res.json({ success: true, visit, annotations: anots.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// VISITAS ANTERIORES DE UN CLIENTE (20 sep 2026, petición de Fernando: "solo veo la
// última visita; quiero desplegar las del año y elegir cuál ver"). Los datos YA estaban
// guardados (visits + annotations): esto solo los lista para el desplegable.
// Mismos permisos que last-visit-summary: el comercial ve SOLO las suyas con ese cliente;
// el admin, las de todos (por eso va el nombre del comercial). ?meses=12 por defecto.
app.get('/api/clients/:id/visits', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const clientId = Number(req.params.id);
    const meses = Math.max(1, Math.min(60, Number(req.query.meses) || 12));
    const params: any[] = [clientId, String(meses)];
    let filtroUser = '';
    if (isEffectiveSales(req)) { params.push(effectiveUserId(req)); filtroUser = 'AND v.user_id = $3'; }
    const r = await pool.query(`
      SELECT v.id, COALESCE(v.confirmed_at, v.created_at) AS fecha, v.hubo_pedido,
             u.name AS comercial_nombre,
             (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id AND a.tipo = 'pedido') AS n_pedido,
             (SELECT COUNT(*)::int FROM annotations a WHERE a.visit_id = v.id) AS n_lineas
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
       WHERE v.client_id = $1
         AND v.status IN ('confirmed', 'sent')
         AND COALESCE(v.confirmed_at, v.created_at) >= NOW() - ($2 || ' months')::interval
         ${filtroUser}
       ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC
       LIMIT 60`, params);
    res.json({ success: true, visits: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// G - PLANNING/RUTERO
// ============================================================================
// Listado de clientes con su estado de visita (semaforo). Calculo SQL para que
// sea rapido aunque haya 3000 clientes.
// Query params (todos opcionales):
//   estado: urgente | proxima | al_dia | sin_historial | todos (default todos)
//   q: busqueda razon_social o sage_code
//   provincia: filtro provincia exacto
//   municipio: filtro municipio exacto
//   comercial: codigo_comercial (solo admin lo usa). Comerciales solo ven los suyos.
//   limit / offset (default 100 / 0)
// ============================================================================
// AGENDA DE VISITAS (citas planificadas con día y hora)
// ============================================================================

// Listar las citas de un rango de fechas del comercial (o del que impersona el admin).
app.get('/api/agenda', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = effectiveUserId(req);
    const desde = String(req.query.desde || '').trim();   // 'YYYY-MM-DD'
    const hasta = String(req.query.hasta || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
      res.status(400).json({ success: false, error: 'Fechas desde/hasta obligatorias (YYYY-MM-DD)' });
      return;
    }
    const r = await pool.query(
      `SELECT a.id, a.client_id, a.fecha::text AS fecha, to_char(a.hora,'HH24:MI') AS hora,
              a.duracion_min, a.estado, a.visit_id, a.nota,
              c.razon_social AS cliente_nombre, c.municipio, c.telefono
         FROM agenda_citas a
         JOIN clients c ON c.id = a.client_id
        WHERE a.user_id = $1 AND a.fecha BETWEEN $2::date AND $3::date
        ORDER BY a.fecha, a.hora NULLS LAST, a.id`,
      [userId, desde, hasta]);
    res.json({ success: true, citas: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Crear una cita (programar visita). El admin real sin impersonar no tiene agenda propia.
app.post('/api/agenda', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user?.role === 'admin' && !(req.user as any)._realAdminId) {
      res.status(403).json({ success: false, error: 'Como administrador no tienes agenda. Usa "Ver como" un comercial.' });
      return;
    }
    const userId = effectiveUserId(req);
    const { client_id, fecha, hora, duracion_min, nota } = req.body;
    if (!client_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || ''))) {
      res.status(400).json({ success: false, error: 'Cliente y fecha (YYYY-MM-DD) obligatorios' });
      return;
    }
    const horaOk = /^\d{2}:\d{2}$/.test(String(hora || '')) ? hora : null;
    const dur = Number(duracion_min) > 0 ? Math.min(Number(duracion_min), 600) : 30;
    const r = await pool.query(
      `INSERT INTO agenda_citas (user_id, client_id, fecha, hora, duracion_min, nota)
       VALUES ($1,$2,$3::date,$4,$5,$6) RETURNING id`,
      [userId, Number(client_id), fecha, horaOk, dur, nota ? String(nota).trim().substring(0, 300) : null]);
    res.json({ success: true, id: r.rows[0].id });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Editar una cita: mover de día/hora, cambiar nota, o marcar realizada/cancelada a mano.
app.put('/api/agenda/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const a = await pool.query('SELECT user_id FROM agenda_citas WHERE id = $1', [id]);
    if (!a.rows.length) { res.status(404).json({ success: false, error: 'Cita no encontrada' }); return; }
    if (isEffectiveSales(req) && a.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No es tu cita' });
      return;
    }
    const campos: string[] = []; const vals: any[] = [];
    const set = (col: string, v: any) => { vals.push(v); campos.push(`${col} = $${vals.length}`); };
    if (req.body.fecha !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.fecha))) set('fecha', req.body.fecha);
    if (req.body.hora !== undefined) set('hora', /^\d{2}:\d{2}$/.test(String(req.body.hora || '')) ? req.body.hora : null);
    if (req.body.duracion_min !== undefined) set('duracion_min', Math.min(Math.max(Number(req.body.duracion_min) || 30, 5), 600));
    if (req.body.nota !== undefined) set('nota', req.body.nota ? String(req.body.nota).trim().substring(0, 300) : null);
    if (req.body.estado !== undefined && ['pendiente', 'realizada', 'cancelada'].includes(req.body.estado)) set('estado', req.body.estado);
    if (!campos.length) { res.json({ success: true, sinCambios: true }); return; }
    vals.push(id);
    await pool.query(`UPDATE agenda_citas SET ${campos.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`, vals);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Borrar una cita.
app.delete('/api/agenda/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const a = await pool.query('SELECT user_id FROM agenda_citas WHERE id = $1', [id]);
    if (!a.rows.length) { res.status(404).json({ success: false, error: 'Cita no encontrada' }); return; }
    if (isEffectiveSales(req) && a.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No es tu cita' });
      return;
    }
    await pool.query('DELETE FROM agenda_citas WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

app.get('/api/planning', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const userId = effectiveUserId(req);

    // Leer config de planning de email_config (reutilizamos tabla clave-valor)
    const cfgR = await pool.query(
      `SELECT clave, valor FROM email_config WHERE clave IN
       ('planning_ciclo_default','planning_ventana_proxima_dias','planning_ventana_urgente_dias')`
    );
    const cfg: any = {};
    cfgR.rows.forEach((r: any) => { cfg[r.clave] = r.valor; });
    const cicloDefault = Number(cfg.planning_ciclo_default || 90);
    const ventanaProxima = Number(cfg.planning_ventana_proxima_dias || 15);
    const ventanaUrgente = Number(cfg.planning_ventana_urgente_dias || 15);

    // Params
    const estado = String(req.query.estado || 'todos');
    const q = String(req.query.q || '').trim().toLowerCase();
    const provincia = String(req.query.provincia || '').trim();
    const municipio = String(req.query.municipio || '').trim();
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const offset = Math.max(Number(req.query.offset || 0), 0);

    // Decidir filtro por comercial:
    //   - Admin real: si pasa ?comercial=X usa ese; si no, todos
    //   - Comercial (o admin impersonando): solo SUS clientes via sage_commercial_code
    // FIX: construimos los parametros con posiciones EXPLICITAS para evitar bugs de
    // off-by-one que tuvimos en la version anterior con paramIdx aritmetica.
    let comercialFilterClause = '';
    const params: any[] = [];

    if (isEffectiveSales(req)) {
      comercialFilterClause = await filtroClientesVisibles(userId, params);
    } else {
      const adminCom = String(req.query.comercial || '').trim();
      if (adminCom) {
        params.push(adminCom);
        comercialFilterClause = ` AND c.commercial_code = $${params.length}`;
      }
    }

    // Filtros varios - cada uno añade su parametro y captura su posicion
    let extraClauses = '';
    if (q) {
      params.push('%' + q + '%');
      const pos = params.length;
      extraClauses += ` AND (LOWER(c.razon_social) LIKE $${pos} OR LOWER(c.sage_code) LIKE $${pos})`;
    }
    if (provincia) {
      params.push(provincia);
      extraClauses += ` AND c.provincia = $${params.length}`;
    }
    if (municipio) {
      params.push(municipio);
      extraClauses += ` AND c.municipio = $${params.length}`;
    }

    // Añadir ciclo + ventanas + (estado si filtra) + limit + offset CON SUS POSICIONES
    params.push(cicloDefault);
    const posCiclo = params.length;
    params.push(ventanaProxima);
    const posProxima = params.length;
    params.push(ventanaUrgente);
    const posUrgente = params.length;
    let posEstado = 0;
    if (estado !== 'todos') {
      params.push(estado);
      posEstado = params.length;
    }
    params.push(limit);
    const posLimit = params.length;
    params.push(offset);
    const posOffset = params.length;

    // Query principal:
    // - Calculamos ciclo efectivo (cliente.ciclo_visita_dias o cicloDefault)
    // - Dias_desde_ultima_visita = NULL si nunca tuvo visita
    // - Estado: urgente / proxima / al_dia / sin_historial segun ventanas
    // - LEFT JOIN con la ultima visita confirmada del cliente para mostrar fecha y comercial
    const sql = `
      WITH ultima_visita AS (
        SELECT DISTINCT ON (v.client_id)
          v.client_id,
          COALESCE(v.confirmed_at, v.created_at) AS fecha_ultima,
          u.name AS comercial_ultima_visita,
          v.id AS visita_id
        FROM visits v
        LEFT JOIN users u ON u.id = v.user_id
        WHERE v.status IN ('confirmed','sent')
        ORDER BY v.client_id, COALESCE(v.confirmed_at, v.created_at) DESC
      ),
      base AS (
        SELECT
          c.id, c.sage_code, c.razon_social, c.cif, c.commercial_code,
          c.municipio, c.provincia, c.categoria, c.email, c.email_alternativo,
          c.telefono, c.ciclo_visita_dias,
          c.zona_id, zv.nombre AS zona_nombre, c.latitude, c.longitude, c.direccion,
          uv.fecha_ultima, uv.comercial_ultima_visita, uv.visita_id AS ultima_visita_id,
          COALESCE(c.ciclo_visita_dias, $${posCiclo}) AS ciclo_efectivo,
          CASE WHEN uv.fecha_ultima IS NULL THEN NULL
               ELSE EXTRACT(DAY FROM (NOW() - uv.fecha_ultima))::int
          END AS dias_desde_ultima
        FROM clients c
        LEFT JOIN ultima_visita uv ON uv.client_id = c.id
        LEFT JOIN zonas_venta zv ON zv.id = c.zona_id
        WHERE c.is_active = TRUE
          ${comercialFilterClause}
          ${extraClauses}
      ),
      conEstado AS (
        SELECT
          b.*,
          CASE
            WHEN b.dias_desde_ultima IS NULL THEN 'sin_historial'
            WHEN b.dias_desde_ultima > (b.ciclo_efectivo + $${posUrgente}) THEN 'urgente'
            WHEN b.dias_desde_ultima >= (b.ciclo_efectivo - $${posProxima}) THEN 'proxima'
            ELSE 'al_dia'
          END AS estado,
          CASE
            WHEN b.dias_desde_ultima IS NULL THEN 0
            ELSE (b.dias_desde_ultima - b.ciclo_efectivo)
          END AS dias_retraso
        FROM base b
      )
      SELECT * FROM conEstado
      ${posEstado ? `WHERE estado = $${posEstado}` : ''}
      ORDER BY
        CASE estado
          WHEN 'urgente' THEN 1
          WHEN 'proxima' THEN 2
          WHEN 'sin_historial' THEN 3
          WHEN 'al_dia' THEN 4
        END,
        dias_retraso DESC NULLS LAST,
        razon_social ASC
      LIMIT $${posLimit}
      OFFSET $${posOffset}
    `;

    const r = await pool.query(sql, params);
    console.log('[PLANNING] OK -', r.rows.length, 'filas (params:', params.length, ')');

    // Total para paginación (solo si limit < clientes)
    // FIX bug: la query de conteo se construye DESDE CERO con sus propios parametros
    // para no liar el indice. Si la lista trajo menos resultados que el limite, no
    // hace falta contar (ya sabemos el total).
    let total = r.rows.length;
    if (r.rows.length === limit) {
      const cParams: any[] = [];
      let cIdx = 1;
      let cComClause = '';
      let cExtraClauses = '';

      // Filtro por comercial (mismas reglas que la query principal)
      if (isEffectiveSales(req)) {
        cComClause = await filtroClientesVisibles(userId, cParams);
        cIdx = cParams.length + 1;
      } else {
        const adminCom = String(req.query.comercial || '').trim();
        if (adminCom) {
          cComClause = ` AND c.commercial_code = $${cIdx++}`;
          cParams.push(adminCom);
        }
      }
      if (q) {
        cExtraClauses += ` AND (LOWER(c.razon_social) LIKE $${cIdx} OR LOWER(c.sage_code) LIKE $${cIdx})`;
        cParams.push('%' + q + '%');
        cIdx++;
      }
      if (provincia) {
        cExtraClauses += ` AND c.provincia = $${cIdx++}`;
        cParams.push(provincia);
      }
      if (municipio) {
        cExtraClauses += ` AND c.municipio = $${cIdx++}`;
        cParams.push(municipio);
      }

      // CRITICO: SOLO añadimos a cParams los parametros que el SQL REALMENTE usa.
      // El SQL de conteo solo usa $cicloPos (en SELECT) y opcionalmente $urgPos, $proxPos,
      // $estPos (en estadoClause si filtra por estado). Si estado='todos', el estadoClause
      // esta vacio y NO se usan urg ni prox. Por eso reconstruimos los params en ESTE momento
      // según lo que realmente se referencia en el SQL.

      // Empezamos con un sub-array para poder reordenar
      const cParamsBase: any[] = [...cParams]; // los de filtros (comercial, q, provincia, municipio)
      cParams.length = 0; // reset
      cParams.push(...cParamsBase);

      const cicloPos = cParams.push(cicloDefault); // = nueva longitud = posicion 1-indexed
      let proxPos = 0, urgPos = 0, estPos = 0;
      let estadoClause = '';
      if (estado !== 'todos') {
        // Solo en este caso usamos prox/urg/estado en el SQL
        proxPos = cParams.push(ventanaProxima);
        urgPos  = cParams.push(ventanaUrgente);
        estPos  = cParams.push(estado);
        estadoClause = `WHERE CASE
            WHEN b.dias_desde_ultima IS NULL THEN 'sin_historial'
            WHEN b.dias_desde_ultima > (b.ciclo_efectivo + $${urgPos}) THEN 'urgente'
            WHEN b.dias_desde_ultima >= (b.ciclo_efectivo - $${proxPos}) THEN 'proxima'
            ELSE 'al_dia'
          END = $${estPos}`;
      }

      console.log('[PLANNING-COUNT] params:', cParams.length, 'estado:', estado, 'cicloPos:', cicloPos, 'estPos:', estPos);

      const countSql = `
        WITH ultima_visita AS (
          SELECT DISTINCT ON (v.client_id) v.client_id,
            COALESCE(v.confirmed_at, v.created_at) AS fecha_ultima
          FROM visits v
          WHERE v.status IN ('confirmed','sent')
          ORDER BY v.client_id, COALESCE(v.confirmed_at, v.created_at) DESC
        ),
        base AS (
          SELECT c.id, uv.fecha_ultima,
            COALESCE(c.ciclo_visita_dias, $${cicloPos}) AS ciclo_efectivo,
            CASE WHEN uv.fecha_ultima IS NULL THEN NULL
                 ELSE EXTRACT(DAY FROM (NOW() - uv.fecha_ultima))::int
            END AS dias_desde_ultima
          FROM clients c
          LEFT JOIN ultima_visita uv ON uv.client_id = c.id
          WHERE c.is_active = TRUE ${cComClause} ${cExtraClauses}
        )
        SELECT COUNT(*)::int AS n FROM base b
        ${estadoClause}
      `;
      const cR = await pool.query(countSql, cParams);
      total = cR.rows[0].n;
    }

    res.json({
      success: true,
      clientes: r.rows,
      total,
      config: { cicloDefault, ventanaProxima, ventanaUrgente }
    });
  } catch (e) {
    console.error('[PLANNING] ERROR:', (e as Error).message);
    console.error('[PLANNING] Stack:', (e as Error).stack);
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Endpoint sencillo para actualizar el ciclo de UN cliente individual.
// PUT /api/clients/:id/ciclo  body: { ciclo_visita_dias: 60|null }
// null = usa el default global
app.put('/api/clients/:id/ciclo', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const id = Number(req.params.id);
    const ciclo = req.body.ciclo_visita_dias;
    const val = (ciclo === null || ciclo === '' || ciclo === undefined) ? null : Number(ciclo);
    if (val !== null && (val < 1 || val > 730 || !Number.isFinite(val))) {
      res.status(400).json({ success: false, error: 'Ciclo debe estar entre 1 y 730 días, o null para usar el default' });
      return;
    }
    await pool.query(`UPDATE clients SET ciclo_visita_dias = $1, updated_at = NOW() WHERE id = $2`, [val, id]);
    res.json({ success: true, ciclo_visita_dias: val });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GET listas para filtros del planning (provincias y municipios distintos)
app.get('/api/planning/filtros', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const userId = effectiveUserId(req);
    let where = `WHERE c.is_active = TRUE`;
    const params: any[] = [];
    if (isEffectiveSales(req)) {
      where += await filtroClientesVisibles(userId, params);
    }
    const provR = await pool.query(`SELECT DISTINCT provincia FROM clients c ${where} AND provincia IS NOT NULL AND provincia <> '' ORDER BY provincia`, params);
    const muniR = await pool.query(`SELECT DISTINCT municipio FROM clients c ${where} AND municipio IS NOT NULL AND municipio <> '' ORDER BY municipio`, params);
    // Comerciales solo si admin (codigos distintos en clients)
    let comerciales: string[] = [];
    if (!isEffectiveSales(req)) {
      const comR = await pool.query(`SELECT DISTINCT commercial_code FROM clients WHERE is_active = TRUE AND commercial_code IS NOT NULL AND commercial_code <> '' ORDER BY commercial_code`);
      comerciales = comR.rows.map((r: any) => r.commercial_code);
    }
    res.json({
      success: true,
      provincias: provR.rows.map((r: any) => r.provincia),
      municipios: muniR.rows.map((r: any) => r.municipio),
      comerciales
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// G - Estado planning para un conjunto de IDs (usado por lista de Clientes
// para mostrar el semaforo 🔴🟡🟢 sin cargar el listado completo de planning)
// POST /api/clients/states-batch body: { ids: [1,2,3,...] }
app.post('/api/clients/states-batch', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      res.json({ success: true, states: {} });
      return;
    }
    // Leer config
    const cfgR = await pool.query(
      `SELECT clave, valor FROM email_config WHERE clave IN
       ('planning_ciclo_default','planning_ventana_proxima_dias','planning_ventana_urgente_dias')`
    );
    const cfg: any = {};
    cfgR.rows.forEach((r: any) => { cfg[r.clave] = r.valor; });
    const cicloDefault = Number(cfg.planning_ciclo_default || 90);
    const ventanaProxima = Number(cfg.planning_ventana_proxima_dias || 15);
    const ventanaUrgente = Number(cfg.planning_ventana_urgente_dias || 15);

    const idsInt = ids.map((x: any) => Number(x)).filter(Number.isFinite);
    if (idsInt.length === 0) { res.json({ success: true, states: {} }); return; }

    const r = await pool.query(`
      WITH ultima AS (
        SELECT DISTINCT ON (v.client_id)
          v.client_id, COALESCE(v.confirmed_at, v.created_at) AS fecha_ultima
        FROM visits v WHERE v.status IN ('confirmed','sent')
        ORDER BY v.client_id, COALESCE(v.confirmed_at, v.created_at) DESC
      )
      SELECT c.id,
        COALESCE(c.ciclo_visita_dias, $1) AS ciclo_efectivo,
        CASE WHEN u.fecha_ultima IS NULL THEN NULL
             ELSE EXTRACT(DAY FROM (NOW() - u.fecha_ultima))::int
        END AS dias,
        u.fecha_ultima
      FROM clients c
      LEFT JOIN ultima u ON u.client_id = c.id
      WHERE c.id = ANY($2::int[])
    `, [cicloDefault, idsInt]);

    const states: any = {};
    r.rows.forEach((row: any) => {
      let estado;
      if (row.dias === null) estado = 'sin_historial';
      else if (row.dias > row.ciclo_efectivo + ventanaUrgente) estado = 'urgente';
      else if (row.dias >= row.ciclo_efectivo - ventanaProxima) estado = 'proxima';
      else estado = 'al_dia';
      states[row.id] = {
        estado,
        dias: row.dias,
        ciclo: row.ciclo_efectivo,
        fecha_ultima: row.fecha_ultima
      };
    });
    res.json({ success: true, states });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// H - GEOCODING DE CLIENTES + ENDPOINTS DE MAPA
// ============================================================================

// Estado del proceso de geocoding en memoria (no persiste entre redeploys, OK
// porque el proceso es manual y se inicia desde la pantalla de configuracion)
const _geoState = {
  running: false,
  total: 0,
  procesados: 0,
  ok: 0,
  errores: 0,
  no_encontrados: 0,
  ultimoError: '',
  iniciadoPor: '',
  iniciadoAt: null as Date | null,
  cancelado: false
};

// GET estado del geocoding (para barra de progreso)
app.get('/api/geocode-status', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    // Stats de BD: cuantos clientes activos con/sin coords
    const r = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE latitude IS NOT NULL AND longitude IS NOT NULL)::int AS con_coords,
        COUNT(*) FILTER (WHERE latitude IS NULL OR longitude IS NULL)::int AS sin_coords,
        COUNT(*) FILTER (WHERE geo_status = 'no_encontrado')::int AS no_encontrados,
        COUNT(*) FILTER (WHERE geo_status = 'error')::int AS con_error
      FROM clients WHERE is_active = TRUE
    `);
    const stats = r.rows[0];
    res.json({
      success: true,
      stats,
      proceso: {
        running: _geoState.running,
        total: _geoState.total,
        procesados: _geoState.procesados,
        ok: _geoState.ok,
        errores: _geoState.errores,
        no_encontrados: _geoState.no_encontrados,
        ultimoError: _geoState.ultimoError,
        iniciadoAt: _geoState.iniciadoAt
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST iniciar proceso de geocoding (fire-and-forget). Solo admin real.
// Body: { soloFaltantes: true } - si true, solo geocodifica los que aun no tienen coords
//                                  si false, fuerza re-geocodificar TODOS los activos
app.post('/api/geocode-start', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    if (_geoState.running) {
      res.status(400).json({ success: false, error: 'Ya hay un proceso de geocoding en curso' });
      return;
    }
    const soloFaltantes = req.body.soloFaltantes !== false; // default true
    // Lanzar en background
    iniciarGeocodingBackground(req.user?.email || '?', soloFaltantes).catch(e => {
      console.error('[GEOCODE] Error fatal:', e);
      _geoState.running = false;
      _geoState.ultimoError = (e as Error).message;
    });
    res.json({ success: true, message: 'Proceso iniciado en background. Refresca el estado periódicamente.' });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST cancelar geocoding (deja lo que llevaba hecho)
app.post('/api/geocode-cancel', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  if (!_geoState.running) {
    res.status(400).json({ success: false, error: 'No hay proceso en curso' });
    return;
  }
  _geoState.cancelado = true;
  res.json({ success: true, message: 'Solicitada cancelación. Se detendrá tras el cliente actual.' });
});

// ============================================================================
// LIMPIAR DATOS DE PRUEBA (admin real, doble confirmación escribiendo BORRAR)
// ============================================================================
// Borra catálogos, láminas, visitas, anotaciones, versiones y logs de email.
// NO toca: productos, clientes, usuarios, configuración de email, plantillas.
// Pensado para que Fernando arranque de cero el catálogo cuando termine las
// pruebas, sin perder los 10.607 productos ni los clientes importados.
// Backfill de miniaturas: recorre las laminas sin miniatura_path y genera la WebP.
// Idempotente, se puede llamar las veces que haga falta. Devuelve progreso al final.
// Limit opcional (?limit=50) para procesar en lotes y no exceder el timeout HTTP.
// Backfill: corrige perfiles ICC de PNG existentes que se ven oscuros en navegador.
// Recorre laminas cuya imagen es PNG y tiene perfil ICC. Lo elimina in-place con
// sharp (sin perdida, misma resolucion) y regenera la miniatura WebP. Idempotente.
app.post('/api/admin/backfill-color-profile', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 40));
    // Consultar solo laminas con PNG y con miniatura ya generada (para no perder
    // el resto de la logica de subida). Si necesitamos otras, se procesan aparte.
    const pend = await pool.query(
      `SELECT id, imagen_path FROM sheets
       WHERE imagen_path IS NOT NULL AND imagen_path ILIKE '%.png'
       ORDER BY id
       LIMIT $1 OFFSET $2`,
      [limit, Number(req.query.offset) || 0]
    );
    let procesadas = 0, corregidas = 0, sin_perfil = 0, errores = 0;
    const fallos: any[] = [];
    for (const row of pend.rows) {
      procesadas++;
      let rel = String(row.imagen_path);
      if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
      else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
      const abs = path.join(UPLOADS_DIR, rel);
      if (!abs.startsWith(UPLOADS_DIR) || !fs.existsSync(abs)) {
        errores++;
        fallos.push({ id: row.id, motivo: 'archivo no existe en disco' });
        continue;
      }
      try {
        const modificado = await normalizarPngColor(abs);
        if (modificado) {
          corregidas++;
          await generarVista(abs);   // la vista ligera sale del original: rehacerla también
          // Regenerar miniatura tambien para que las miniaturas usen la misma correccion
          const nuevaMini = await generarMiniatura(abs, path.basename(abs));
          if (nuevaMini) {
            await pool.query('UPDATE sheets SET miniatura_path=$1, updated_at=NOW() WHERE id=$2', [nuevaMini, row.id]);
          }
        } else {
          sin_perfil++;
        }
      } catch (e: any) {
        errores++;
        fallos.push({ id: row.id, motivo: (e?.message || e).toString().substring(0, 120) });
      }
    }
    const restR = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sheets
       WHERE imagen_path IS NOT NULL AND imagen_path ILIKE '%.png'`
    );
    res.json({ success: true, procesadas, corregidas, sin_perfil, errores, total: restR.rows[0].n, fallos: fallos.slice(0, 10) });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Agranda las láminas YA SUBIDAS que se quedaron pequeñas (ver agrandarLaminaPequena).
// ?simular=1 solo lista cuáles y cuánto miden. ?limit=N procesa por tandas (timeout HTTP).
// NO sobrescribe: escribe un fichero nuevo "<nombre>-hd.<ext>" y apunta la lámina a él.
// Así (1) el original se queda en disco como copia de seguridad, y (2) la URL cambia, que
// es lo que obliga a las tablets a bajar la versión nueva: la caché de imágenes del
// service worker y la copia sin conexión van por URL/ruta y seguirían sirviendo la vieja.
// Se sube updated_at del catálogo (y de los Express que la llevan) para que la
// preparación sin conexión se entere del cambio; baja SOLO esas láminas, no todas.
app.post('/api/admin/agrandar-laminas-pequenas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const simular = req.query.simular === '1';
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const rows = (await pool.query(
      `SELECT DISTINCT imagen_path FROM sheets WHERE imagen_path LIKE '/uploads/%' ORDER BY imagen_path`)).rows;
    const lista: any[] = [];
    const fallos: any[] = [];
    let pequenas = 0;
    for (const row of rows) {
      if (!simular && lista.length >= limit) break;
      const rel = String(row.imagen_path).substring('/uploads/'.length);
      const abs = path.join(UPLOADS_DIR, rel);
      if (!abs.startsWith(UPLOADS_DIR) || !fs.existsSync(abs)) continue;
      let m: sharp.Metadata;
      try { m = await sharp(abs).metadata(); } catch (_) { continue; }
      if (!m.width || !m.height || m.height >= LAMINA_ALTO_MINIMO) continue;
      pequenas++;
      if (simular) { lista.push({ imagen_path: row.imagen_path, medida: m.width + 'x' + m.height }); continue; }
      const ext = path.extname(abs);
      const nuevoAbs = abs.slice(0, abs.length - ext.length) + '-hd' + ext;
      const r = await agrandarLaminaPequena(abs, nuevoAbs);
      if (!r) { fallos.push({ imagen_path: row.imagen_path, motivo: 'no se pudo agrandar' }); continue; }
      const nuevoPath = '/uploads/' + path.relative(UPLOADS_DIR, nuevoAbs).split(path.sep).join('/');
      const up = await pool.query(
        `UPDATE sheets SET imagen_path=$1, updated_at=NOW() WHERE imagen_path=$2 RETURNING id, catalog_id, titulo`,
        [nuevoPath, row.imagen_path]);
      const ids = up.rows.map((x: any) => x.id);
      const cats = Array.from(new Set(up.rows.map((x: any) => x.catalog_id)));
      await pool.query(
        `UPDATE catalogs SET updated_at=NOW()
          WHERE id = ANY($1::int[])
             OR id IN (SELECT express_catalog_id FROM express_sheets WHERE sheet_id = ANY($2::int[]))`,
        [cats, ids]);
      for (const s of up.rows) {
        await logSheetChange('updated_image', s.id, s.catalog_id, s.titulo,
          { imagen_path_nueva: nuevoPath, imagen_path_anterior: row.imagen_path, motivo: 'agrandada ' + r.antes + ' -> ' + r.despues },
          { id: req.user?.id, name: req.user?.name });
      }
      lista.push({ antes: row.imagen_path, despues: nuevoPath, medida: r.antes + ' -> ' + r.despues, laminas: ids });
    }
    res.json({ success: true, simular, pequenas_encontradas: pequenas, procesadas: lista.length, lista, fallos });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Genera por tandas las vistas ligeras que falten (ver generarVista). Idempotente.
// ?limit=N (por defecto 40). Devuelve cuántas quedan para saber cuándo parar.
app.post('/api/admin/generar-vistas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 40));
    const rows = (await pool.query(
      `SELECT DISTINCT imagen_path FROM sheets WHERE imagen_path LIKE '/uploads/%' ORDER BY imagen_path`)).rows;
    let hechas = 0, yaEstaban = 0, sinOriginal = 0, fallos = 0, pendientes = 0;
    let bytesOrig = 0, bytesVista = 0;
    for (const row of rows) {
      const rel = String(row.imagen_path).substring('/uploads/'.length);
      if (rel.includes('/')) continue;
      const abs = path.join(UPLOADS_DIR, rel);
      if (!fs.existsSync(abs)) { sinOriginal++; continue; }
      const vista = path.join(VISTAS_DIR, nombreVista(rel));
      if (fs.existsSync(vista)) { yaEstaban++; continue; }
      if (hechas >= limit) { pendientes++; continue; }
      const r = await generarVista(abs);
      if (r) {
        hechas++;
        try { bytesOrig += fs.statSync(abs).size; bytesVista += fs.statSync(r).size; } catch (_) {}
      } else fallos++;
    }
    res.json({ success: true, total: rows.length, hechas, ya_estaban: yaEstaban, pendientes, sin_original: sinOriginal, fallos,
      mb_originales_tanda: Math.round(bytesOrig / 1048576), mb_vistas_tanda: Math.round(bytesVista / 1048576) });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/backfill-thumbnails', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    const pending = await pool.query(
      `SELECT id, imagen_path FROM sheets
       WHERE (miniatura_path IS NULL OR miniatura_path = '')
         AND imagen_path IS NOT NULL
       ORDER BY id
       LIMIT $1`,
      [limit]
    );
    let ok = 0, ko = 0;
    const errores: any[] = [];
    for (const row of pending.rows) {
      let rel = row.imagen_path as string;
      if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
      else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
      const rutaAbs = path.join(UPLOADS_DIR, rel);
      const filename = path.basename(rel);
      const mini = await generarMiniatura(rutaAbs, filename);
      if (mini) {
        await pool.query('UPDATE sheets SET miniatura_path=$1 WHERE id=$2', [mini, row.id]);
        ok++;
      } else {
        ko++;
        errores.push({ sheet_id: row.id, imagen_path: row.imagen_path });
      }
    }
    // Cuantas quedan
    const restantesR = await pool.query(
      `SELECT COUNT(*)::int AS n FROM sheets
       WHERE (miniatura_path IS NULL OR miniatura_path = '')
         AND imagen_path IS NOT NULL`
    );
    res.json({
      success: true,
      procesadas: pending.rows.length,
      generadas: ok,
      fallidas: ko,
      restantes: restantesR.rows[0].n,
      errores: errores.slice(0, 10)
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// MEGA BACKUP - endpoint temporal de test para verificar login antes de
// codificar el flujo completo. GET /api/admin/mega-test -> intenta login,
// devuelve nombre del usuario y espacio disponible.
// ============================================================================
// ============================================================================
// MEGA BACKUP - jobs asincronos con progreso
// ============================================================================
// Los jobs viven en memoria. Un catalogo de 400 laminas puede tardar 10+ min
// en subir. El cliente hace polling a /api/admin/mega-backup/status/:jobId.
// Si el proceso reinicia (Railway redeploy), el job se pierde -> aceptable
// para MVP; el usuario simplemente relanza el backup.
type MegaJobStatus = 'running' | 'done' | 'error';
interface MegaJob {
  id: string;
  catalog_id: number;
  catalog_name: string;
  catalog_version: number;
  status: MegaJobStatus;
  fase: string;
  total_laminas: number;
  subidas: number;
  fallidas: number;
  // Destinos = carpetas MEGA seleccionadas por el admin al lanzar el backup
  destinos: Array<{
    mega_folder_id: number;
    folder_nombre: string; // nombre de la carpeta raiz en MEGA (ej: "Catalogo Lomhifar Eva 2026")
    user_id: number | null; // comercial destinatario del email si esta configurado
    user_name: string | null;
    mega_url: string; // link publico raiz (pegado por admin previamente)
    subcarpeta_creada?: string; // ruta interna dentro de la carpeta raiz
    error?: string;
    backup_id?: number;
  }>;
  error?: string;
  started_at: number;
  ended_at?: number;
  created_by: number;
  con_precios?: boolean; // F5: subir las laminas RECOMPUESTAS (precios de hoy + ofertas)
}
const megaJobs = new Map<string, MegaJob>();

function nuevoJobId(): string {
  return 'mj_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
}

// Ejecuta el backup en background (no bloquea la respuesta HTTP inicial).
// El admin selecciona previamente a que mega_folders subir (por checkbox).
async function ejecutarBackupMega(job: MegaJob): Promise<void> {
  try {
    job.fase = 'Cargando datos del catalogo...';
    const catR = await pool.query('SELECT id, name, version FROM catalogs WHERE id = $1', [job.catalog_id]);
    if (catR.rows.length === 0) throw new Error('Catalogo no encontrado');
    const cat = catR.rows[0];

    const sheetsR = await pool.query(
      'SELECT id, orden, titulo, imagen_path FROM sheets WHERE catalog_id = $1 AND oculta = FALSE ORDER BY orden, id',
      [job.catalog_id]
    );
    const sheets = sheetsR.rows;
    job.total_laminas = sheets.length;
    if (sheets.length === 0) throw new Error('El catalogo no tiene laminas');
    if (!job.destinos || job.destinos.length === 0) {
      throw new Error('No has seleccionado ninguna carpeta MEGA de destino');
    }

    // Validar que todos los destinos tienen mega_url configurado
    const sinLink = job.destinos.filter(d => !d.mega_url);
    if (sinLink.length > 0) {
      throw new Error('Carpetas sin URL configurada: ' + sinLink.map(d => d.folder_nombre).join(', ') + '. Ve a "Carpetas MEGA" y pega el link publico primero.');
    }

    job.fase = 'Conectando a MEGA...';
    const storage = await getMegaStorage();
    const rootCP = await ensureFolder(storage.root, ROOT_FOLDER);
    const carpetaCat = nombreCarpetaCatalogo(cat.name, cat.version);

    // Para cada destino: crear subcarpeta del backup dentro de la carpeta raiz
    for (const destino of job.destinos) {
      job.fase = `Preparando "${destino.folder_nombre}"...`;
      const carpetaRaiz = await ensureFolder(rootCP, destino.folder_nombre);
      const carpetaSubida = await ensureFolder(carpetaRaiz, carpetaCat);
      destino.subcarpeta_creada = carpetaCat;

      // Reset contadores por destino
      job.subidas = 0;
      job.fallidas = 0;
      let sizeTotal = 0;
      for (let i = 0; i < sheets.length; i++) {
        const s = sheets[i];
        job.fase = `[${destino.folder_nombre}] Subiendo ${i + 1}/${sheets.length}...`;
        try {
          let rel = String(s.imagen_path || '');
          if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
          else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
          const abs = path.join(UPLOADS_DIR, rel);
          if (!fs.existsSync(abs)) throw new Error('archivo no existe en disco: ' + rel);
          // F5: si el backup es "con precios de hoy", subimos la lamina RECOMPUESTA
          // (precios vigentes + ofertas horneados); si falla, la original.
          let buf: Buffer;
          if (job.con_precios) {
            const rec = await recomponerLaminaHoy(s.id, 1);
            buf = rec || fs.readFileSync(abs);
          } else {
            buf = fs.readFileSync(abs);
          }
          sizeTotal += buf.length;
          const ext = path.extname(rel) || '.png';
          const nombre = nombreLaminaOrdenada(s.orden || (i + 1), s.titulo, ext);
          await uploadFileBuffer(carpetaSubida, nombre, buf);
          job.subidas++;
        } catch (e: any) {
          console.error(`[mega-backup] lamina ${s.id} fallo:`, e.message);
          job.fallidas++;
        }
      }

      // Guardar en historial (usa mega_url ya configurado por el admin)
      try {
        const ins = await pool.query(
          `INSERT INTO mega_backups
             (catalog_id, catalog_name, catalog_version, destino_tipo, destino_user_id,
              destino_user_name, mega_url, mega_folder_name, num_laminas, size_mb, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [
            job.catalog_id, cat.name, cat.version,
            destino.user_id ? 'comercial' : 'general',
            destino.user_id, destino.user_name || destino.folder_nombre,
            destino.mega_url, destino.folder_nombre + ' / ' + carpetaCat,
            job.subidas, Number((sizeTotal / 1024 / 1024).toFixed(2)),
            job.created_by
          ]
        );
        destino.backup_id = ins.rows[0].id;
      } catch (e: any) {
        console.error('[mega-backup] insert historial fallo:', e.message);
      }
    }

    job.fase = 'Completado';
    job.status = 'done';
    job.ended_at = Date.now();
  } catch (e: any) {
    console.error('[mega-backup] job fallo:', e.message);
    job.status = 'error';
    job.error = e.message;
    job.ended_at = Date.now();
  }
}

// Iniciar backup - body: { mega_folder_ids: number[] }
app.post('/api/admin/mega-backup/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const megaFolderIds: number[] = Array.isArray(req.body?.mega_folder_ids)
      ? req.body.mega_folder_ids.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0)
      : [];
    if (megaFolderIds.length === 0) {
      res.status(400).json({ success: false, error: 'Debes seleccionar al menos una carpeta MEGA de destino' });
      return;
    }

    const catR = await pool.query('SELECT id, name, version FROM catalogs WHERE id = $1', [catalogId]);
    if (catR.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Catalogo no encontrado' });
      return;
    }
    const cat = catR.rows[0];

    // Cargar las carpetas seleccionadas (con usuario para email)
    const foldersR = await pool.query(
      `SELECT f.id, f.nombre, f.mega_url, f.user_id, u.name AS user_name
       FROM mega_folders f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.id = ANY($1::int[]) AND f.is_active = TRUE
       ORDER BY f.orden, f.id`,
      [megaFolderIds]
    );
    if (foldersR.rows.length === 0) {
      res.status(400).json({ success: false, error: 'Ninguna de las carpetas seleccionadas esta activa' });
      return;
    }

    const destinos = foldersR.rows.map((f: any) => ({
      mega_folder_id: f.id,
      folder_nombre: f.nombre,
      user_id: f.user_id,
      user_name: f.user_name,
      mega_url: f.mega_url || ''
    }));

    const job: MegaJob = {
      id: nuevoJobId(),
      catalog_id: catalogId,
      catalog_name: cat.name,
      catalog_version: cat.version,
      status: 'running',
      fase: 'Iniciando...',
      total_laminas: 0,
      subidas: 0,
      fallidas: 0,
      destinos,
      started_at: Date.now(),
      created_by: req.user!.id,
      con_precios: !!req.body?.con_precios
    };
    megaJobs.set(job.id, job);

    ejecutarBackupMega(job).catch(e => {
      console.error('[mega-backup] uncaught en job', job.id, e);
    });

    res.json({ success: true, job_id: job.id });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Polling de estado
app.get('/api/admin/mega-backup/status/:jobId', verifyToken, requireRealAdmin, (req: AuthRequest, res: Response) => {
  const job = megaJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ success: false, error: 'Job no encontrado (puede haber caducado tras reinicio del servidor)' });
    return;
  }
  res.json({
    success: true,
    job: {
      id: job.id,
      status: job.status,
      fase: job.fase,
      catalog_name: job.catalog_name,
      catalog_version: job.catalog_version,
      total_laminas: job.total_laminas,
      subidas: job.subidas,
      fallidas: job.fallidas,
      destinos: job.destinos,
      error: job.error,
      started_at: job.started_at,
      ended_at: job.ended_at,
      duracion_s: job.ended_at ? Math.round((job.ended_at - job.started_at) / 1000) : Math.round((Date.now() - job.started_at) / 1000)
    }
  });
});

// Listado del historial de backups de un catalogo
app.get('/api/admin/mega-backup/history/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const r = await pool.query(
      `SELECT id, catalog_version, destino_tipo, destino_user_id, destino_user_name,
              mega_url, mega_folder_name, num_laminas, size_mb, email_enviado_at, created_at
       FROM mega_backups
       WHERE catalog_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [catalogId]
    );
    res.json({ success: true, backups: r.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Regenera el link publico de una carpeta MEGA cuya URL fallo al crear
// (tipico caso: share() dio EAGAIN inicialmente). Encuentra la carpeta
// en MEGA por su ruta -> comercial/general -> nombre_carpeta.
// Track de operaciones de regenerar link en curso (para polling)
// NOTA: regenerate-link es LEGACY del enfoque anterior; queda para no romper
// clientes con state antiguo. En el flujo nuevo el admin pega el link manualmente.
const regenLinkJobs = new Map<number, { status: 'running' | 'done' | 'error'; mega_url?: string; error?: string; started_at: number }>();

app.post('/api/admin/mega-backup/regenerate-link/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const backupId = Number(req.params.id);
  try {
    // Si ya se completo antes, devolver directamente
    const dbCheck = await pool.query(`SELECT mega_url FROM mega_backups WHERE id = $1`, [backupId]);
    if (dbCheck.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Backup no encontrado' });
      return;
    }
    if (dbCheck.rows[0].mega_url) {
      res.json({ success: true, mega_url: dbCheck.rows[0].mega_url });
      return;
    }
    // Si hay un job en curso para este backup, esperarlo (polling)
    const existing = regenLinkJobs.get(backupId);
    if (existing && existing.status === 'running') {
      res.json({ success: false, error: 'Ya hay un intento en curso, espera unos segundos y reintenta' });
      return;
    }
    if (existing && existing.status === 'done' && existing.mega_url) {
      res.json({ success: true, mega_url: existing.mega_url });
      return;
    }
    // Arrancar en background
    regenLinkJobs.set(backupId, { status: 'running', started_at: Date.now() });
    (async () => {
      try {
        const r = await pool.query(
          `SELECT id, destino_tipo, destino_user_name, mega_folder_name FROM mega_backups WHERE id = $1`,
          [backupId]
        );
        const b = r.rows[0];
        // Sesion fresca para evitar rate-limit de session anterior
        invalidarSesionMega();
        const storage = await getMegaStorage();
        const rootCP = await ensureFolder(storage.root, ROOT_FOLDER);
        let parent;
        if (b.destino_tipo === 'general') {
          parent = await ensureFolder(rootCP, GENERAL_FOLDER);
        } else {
          const comerciales = await ensureFolder(rootCP, COMERCIALES_FOLDER);
          parent = await ensureFolder(comerciales, sanitizeName(b.destino_user_name || ''));
        }
        const carpeta = (parent.children || []).find((c: any) => c.directory && c.name === b.mega_folder_name);
        if (!carpeta) throw new Error('Carpeta ya no existe en MEGA. Vuelve a lanzar backup.');
        const url = await shareFolderLink(carpeta);
        await pool.query(`UPDATE mega_backups SET mega_url = $1 WHERE id = $2`, [url, backupId]);
        regenLinkJobs.set(backupId, { status: 'done', mega_url: url, started_at: existing?.started_at || Date.now() });
      } catch (e: any) {
        regenLinkJobs.set(backupId, { status: 'error', error: e.message, started_at: existing?.started_at || Date.now() });
        console.error('[regenerate-link] backup ' + backupId + ' fallo:', e.message);
      }
    })();
    // Responder al instante con "en curso" - cliente hace polling a GET status
    res.json({ success: false, status: 'running', error: 'Regenerando en background, haz polling a /status/' + backupId });
  } catch (e: any) {
    regenLinkJobs.set(backupId, { status: 'error', error: e.message, started_at: Date.now() });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Polling del estado del regenerate
app.get('/api/admin/mega-backup/regenerate-link/status/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const backupId = Number(req.params.id);
  // Consultar BD primero (fuente de verdad)
  const dbR = await pool.query(`SELECT mega_url FROM mega_backups WHERE id = $1`, [backupId]);
  if (dbR.rows.length === 0) {
    res.status(404).json({ success: false, error: 'Backup no encontrado' });
    return;
  }
  if (dbR.rows[0].mega_url) {
    res.json({ success: true, status: 'done', mega_url: dbR.rows[0].mega_url });
    return;
  }
  const job = regenLinkJobs.get(backupId);
  if (!job) {
    res.json({ success: false, status: 'nunca_intentado' });
    return;
  }
  res.json({
    success: job.status === 'done',
    status: job.status,
    mega_url: job.mega_url,
    error: job.error,
    duracion_s: Math.round((Date.now() - job.started_at) / 1000)
  });
});

// Enviar por email un link MEGA al comercial destinatario
app.post('/api/admin/mega-backup/send-email', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { user_id, mega_url, catalog_name, catalog_version, folder_name } = req.body || {};
    if (!user_id || !mega_url || !catalog_name) {
      res.status(400).json({ success: false, error: 'Faltan user_id / mega_url / catalog_name' });
      return;
    }
    const u = await pool.query(
      `SELECT id, email, name FROM users
       WHERE id = $1 AND role = 'sales' AND is_active = TRUE`,
      [user_id]
    );
    if (u.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Comercial no encontrado o inactivo' });
      return;
    }
    const dest = u.rows[0];
    if (!dest.email) {
      res.status(400).json({ success: false, error: 'El comercial no tiene email' });
      return;
    }
    const asunto = `☁️ Copia de seguridad del catálogo · ${catalog_name} · V${catalog_version || '?'}`;
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333">
        <div style="background:linear-gradient(135deg,#cc007a 0%,#a3005f 100%);color:#fff;padding:24px;border-radius:8px 8px 0 0">
          <h2 style="margin:0;font-size:20px">☁️ Backup en MEGA</h2>
          <p style="margin:8px 0 0 0;opacity:0.9;font-size:14px">CatalogPRO · LOMHIFAR</p>
        </div>
        <div style="background:#fff;padding:24px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px">
          <p style="margin:0 0 14px 0;font-size:14px">Hola ${escapeHtml(dest.name)},</p>
          <p style="margin:0 0 14px 0;font-size:14px">
            Tienes disponible en <b>MEGA</b> una copia de respaldo del catálogo con todas las láminas
            como fotos PNG numeradas. <b>Guarda este enlace</b> por si algún día la app falla o no tienes cobertura:
            podrás abrir esta carpeta desde el móvil y presentar el catálogo al cliente con el visor de fotos.
          </p>
          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin:14px 0">
            <div style="font-size:11px;text-transform:uppercase;color:#be185d;font-weight:700;margin-bottom:4px">📚 Nuevo backup</div>
            <div style="font-size:16px;font-weight:600;color:#111827">${escapeHtml(catalog_name)} · V${catalog_version || '?'}</div>
            ${folder_name ? `<div style="font-size:12px;color:#6b7280;margin-top:6px">📁 Entra en la subcarpeta: <b>${escapeHtml(folder_name)}</b></div>` : ''}
          </div>
          <div style="text-align:center;margin:24px 0">
            <a href="${escapeHtml(mega_url)}" style="display:inline-block;background:#cc007a;color:#fff;padding:12px 28px;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px">
              ☁️ Abrir tu carpeta en MEGA
            </a>
          </div>
          <p style="font-size:12px;color:#6b7280;margin:0 0 14px 0">
            Este enlace es <b>permanente</b> y lleva a <b>tu carpeta personal</b> en MEGA.
            Ahí verás el histórico de todos tus catálogos. Guárdalo en favoritos.
          </p>
          <p style="font-size:12px;color:#6b7280;margin:14px 0 0 0">
            Enlace directo: <a href="${escapeHtml(mega_url)}" style="color:#cc007a;word-break:break-all">${escapeHtml(mega_url)}</a>
          </p>
          <hr style="border:none;border-top:1px solid #f3f4f6;margin:20px 0">
          <p style="font-size:11px;color:#9ca3af;margin:0">
            No respondas a este correo. Es un envio automatico desde CatalogPRO.
          </p>
        </div>
      </div>
    `;
    const result = await enviarEmailConRedireccion({
      rol: 'comercial',
      destinatarioReal: dest.email,
      asunto,
      html
    });
    if (result.ok) {
      // Marcar en el ultimo backup coincidente el email como enviado
      await pool.query(
        `UPDATE mega_backups
         SET email_enviado_at = NOW()
         WHERE destino_user_id = $1 AND mega_url = $2 AND email_enviado_at IS NULL`,
        [user_id, mega_url]
      );
      res.json({ success: true, destinatario: result.destinatarioFinal, modo: result.modo });
    } else {
      res.status(500).json({ success: false, error: result.error || 'fallo enviando email' });
    }
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ============================================================================
// MEGA FOLDERS - CRUD y seed
// ============================================================================
app.get('/api/admin/mega-folders', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT f.id, f.nombre, f.mega_url, f.user_id, f.descripcion, f.orden, f.is_active,
             u.name AS user_name, u.email AS user_email
      FROM mega_folders f
      LEFT JOIN users u ON u.id = f.user_id
      ORDER BY f.orden, f.id`);
    res.json({ success: true, folders: r.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/mega-folders', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { nombre, mega_url, user_id, descripcion, orden, crear_en_mega } = req.body || {};
    if (!nombre || !String(nombre).trim()) {
      res.status(400).json({ success: false, error: 'nombre es obligatorio' });
      return;
    }
    const nombreLimpio = String(nombre).trim().substring(0, 200);
    // Crear la carpeta en MEGA (opcional) - por defecto lo hacemos
    let creadaEnMega = false;
    if (crear_en_mega !== false) {
      try {
        const storage = await getMegaStorage();
        const rootCP = await ensureFolder(storage.root, ROOT_FOLDER);
        await ensureFolder(rootCP, nombreLimpio);
        creadaEnMega = true;
      } catch (e: any) {
        console.warn('[mega-folders] no se pudo crear en MEGA:', e.message);
        // Seguimos: el admin puede crearla manual en MEGA
      }
    }
    const ins = await pool.query(
      `INSERT INTO mega_folders (nombre, mega_url, user_id, descripcion, orden, is_active)
       VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING *`,
      [
        nombreLimpio,
        String(mega_url || '').trim(),
        user_id ? Number(user_id) : null,
        descripcion ? String(descripcion).trim().substring(0, 255) : null,
        Number(orden) || 0
      ]
    );
    res.status(201).json({ success: true, folder: ins.rows[0], creada_en_mega: creadaEnMega });
  } catch (e: any) {
    if (e.code === '23505') {
      res.status(400).json({ success: false, error: 'Ya existe una carpeta con ese nombre' });
    } else {
      res.status(500).json({ success: false, error: e.message });
    }
  }
});

app.put('/api/admin/mega-folders/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    // Solo actualizar los campos que VIENEN en el body. Los que no vienen NO
    // se tocan (bug anterior: los ponia a null).
    const sets: string[] = [];
    const params: any[] = [];
    let idx = 1;
    if (Object.prototype.hasOwnProperty.call(body, 'nombre')) {
      sets.push(`nombre = $${idx++}`);
      params.push(String(body.nombre || '').trim().substring(0, 200));
    }
    if (Object.prototype.hasOwnProperty.call(body, 'mega_url')) {
      sets.push(`mega_url = $${idx++}`);
      params.push(String(body.mega_url || '').trim());
    }
    if (Object.prototype.hasOwnProperty.call(body, 'user_id')) {
      sets.push(`user_id = $${idx++}`);
      params.push(body.user_id ? Number(body.user_id) : null);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'descripcion')) {
      sets.push(`descripcion = $${idx++}`);
      params.push(body.descripcion ? String(body.descripcion).trim().substring(0, 255) : null);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'orden')) {
      sets.push(`orden = $${idx++}`);
      params.push(Number(body.orden) || 0);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'is_active')) {
      sets.push(`is_active = $${idx++}`);
      params.push(Boolean(body.is_active));
    }
    if (sets.length === 0) {
      res.status(400).json({ success: false, error: 'No hay campos que actualizar' });
      return;
    }
    sets.push(`updated_at = NOW()`);
    params.push(id);
    const r = await pool.query(
      `UPDATE mega_folders SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
      params
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Carpeta no encontrada' });
      return;
    }
    res.json({ success: true, folder: r.rows[0] });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/admin/mega-folders/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query('DELETE FROM mega_folders WHERE id = $1 RETURNING id', [id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Carpeta no encontrada' });
      return;
    }
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Seed: crea las 6 carpetas iniciales en MEGA y las inserta en BD.
// Idempotente: si ya existen se salta sin error.
app.post('/api/admin/mega-folders/seed', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    // Buscar user ids por nombre (los del sistema)
    const usersR = await pool.query(
      `SELECT id, name FROM users WHERE role = 'sales' AND is_active = TRUE`
    );
    const users = usersR.rows;
    const findUserId = (patron: string): number | null => {
      const u = users.find((x: any) => x.name.toLowerCase().includes(patron.toLowerCase()));
      return u ? u.id : null;
    };
    const evaId = findUserId('eva');
    const fernandoId = findUserId('fernando ayllon martiarena');
    const miguelId = findUserId('miguel');

    const iniciales = [
      { nombre: 'Catalogo Lomhifar Fernando 2026', user_id: fernandoId, descripcion: 'Comercial: Fernando (Sage 2)', orden: 10 },
      { nombre: 'Catalogo Lomhifar Eva 2026',       user_id: evaId,      descripcion: 'Comercial: Eva Lomillo (Sage 1)', orden: 20 },
      { nombre: 'Catalogo Lomhifar Duofarma 2026',  user_id: miguelId,   descripcion: 'Comercial: Miguel Angel (Vizcaya, Sage 6)', orden: 30 },
      { nombre: 'Catalogo Essity 2026',             user_id: null,       descripcion: 'Laboratorio Essity', orden: 40 },
      { nombre: 'Catalogo Beter 2026',              user_id: null,       descripcion: 'Laboratorio Beter', orden: 50 },
      { nombre: 'Catalogo Onevit 2026',             user_id: null,       descripcion: 'Laboratorio Onevit', orden: 60 }
    ];

    // Crear todas en MEGA
    const storage = await getMegaStorage();
    const rootCP = await ensureFolder(storage.root, ROOT_FOLDER);
    const resultados: any[] = [];
    for (const f of iniciales) {
      let creadaEnMega = false;
      try {
        await ensureFolder(rootCP, f.nombre);
        creadaEnMega = true;
      } catch (e: any) {
        console.warn('[seed] error creando en MEGA', f.nombre, ':', e.message);
      }
      // Insertar en BD si no existe
      const ins = await pool.query(
        `INSERT INTO mega_folders (nombre, mega_url, user_id, descripcion, orden, is_active)
         VALUES ($1, '', $2, $3, $4, TRUE)
         ON CONFLICT (nombre) DO NOTHING
         RETURNING *`,
        [f.nombre, f.user_id, f.descripcion, f.orden]
      );
      resultados.push({
        nombre: f.nombre,
        creada_en_mega: creadaEnMega,
        insertada_en_bd: ins.rows.length > 0,
        ya_existia: ins.rows.length === 0
      });
    }
    res.json({ success: true, resultados });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ============================================================================
// OFFICE SUMMARY - resumen a oficina de cambios en catalogos + links MEGA.
// Se envia manualmente cuando el admin termina de actualizar los catalogos.
// ============================================================================

// ---- CRUD destinatarios ----
app.get('/api/admin/office-recipients', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('SELECT * FROM office_summary_recipients ORDER BY id');
    res.json({ success: true, recipients: r.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/office-recipients', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { email, nombre } = req.body || {};
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      res.status(400).json({ success: false, error: 'Email invalido' });
      return;
    }
    const ins = await pool.query(
      `INSERT INTO office_summary_recipients (email, nombre) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET nombre = EXCLUDED.nombre, is_active = TRUE
       RETURNING *`,
      [String(email).trim().toLowerCase(), nombre ? String(nombre).trim() : null]
    );
    res.status(201).json({ success: true, recipient: ins.rows[0] });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.put('/api/admin/office-recipients/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const sets: string[] = [];
    const params: any[] = [];
    let idx = 1;
    if (Object.prototype.hasOwnProperty.call(body, 'email')) {
      sets.push(`email = $${idx++}`); params.push(String(body.email || '').trim().toLowerCase());
    }
    if (Object.prototype.hasOwnProperty.call(body, 'nombre')) {
      sets.push(`nombre = $${idx++}`); params.push(body.nombre ? String(body.nombre).trim() : null);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'is_active')) {
      sets.push(`is_active = $${idx++}`); params.push(Boolean(body.is_active));
    }
    if (sets.length === 0) {
      res.status(400).json({ success: false, error: 'Nada que actualizar' });
      return;
    }
    params.push(id);
    const r = await pool.query(`UPDATE office_summary_recipients SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`, params);
    if (r.rows.length === 0) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    res.json({ success: true, recipient: r.rows[0] });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/admin/office-recipients/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('DELETE FROM office_summary_recipients WHERE id = $1 RETURNING id', [Number(req.params.id)]);
    if (r.rows.length === 0) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Seed de los 4 emails iniciales de oficina (idempotente)
app.post('/api/admin/office-recipients/seed', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const emails = [
      { email: 'lomhifar@comercial.com',       nombre: 'Oficina Lomhifar' },
      { email: 'administracion@comercial.com', nombre: 'Administracion' },
      { email: 'comercial@lomhifar.com',       nombre: 'Comercial Lomhifar' },
      { email: 'lomhifartablet@lomhifar.com',  nombre: 'Tablet Oficina' }
    ];
    for (const e of emails) {
      await pool.query(
        `INSERT INTO office_summary_recipients (email, nombre) VALUES ($1, $2)
         ON CONFLICT (email) DO UPDATE SET nombre = EXCLUDED.nombre, is_active = TRUE`,
        [e.email, e.nombre]
      );
    }
    const r = await pool.query('SELECT * FROM office_summary_recipients ORDER BY id');
    res.json({ success: true, recipients: r.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Helper: cargar datos del resumen (cambios + links MEGA) ----
async function cargarDatosResumen(): Promise<{
  desde: Date;
  hasta: Date;
  laminas_nuevas: any[];
  laminas_modificadas: any[];
  laminas_eliminadas: any[];
  mega_carpetas: any[];
}> {
  // Punto de corte: ultima vez que se envio, o hace 30 dias si nunca
  const lastR = await pool.query('SELECT MAX(sent_at) AS last FROM office_summary_sent');
  const desde: Date = lastR.rows[0]?.last || new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const hasta = new Date();

  // Cargar cambios desde 'desde' (agrupados por tipo)
  const audR = await pool.query(
    `SELECT a.id, a.sheet_id, a.catalog_id, a.catalog_name, a.titulo,
            a.tipo_cambio, a.campos_json, a.actor_name, a.created_at
     FROM sheet_audit_log a
     WHERE a.created_at > $1
     ORDER BY a.created_at DESC`,
    [desde]
  );
  const laminas_nuevas: any[] = [];
  const laminas_modificadas: any[] = [];
  const laminas_eliminadas: any[] = [];
  // Deduplicar por sheet_id (nos quedamos con el cambio mas reciente por sheet)
  const seen = new Set<number>();
  for (const row of audR.rows) {
    if (row.sheet_id && seen.has(row.sheet_id)) continue;
    if (row.sheet_id) seen.add(row.sheet_id);
    if (row.tipo_cambio === 'created') laminas_nuevas.push(row);
    else if (row.tipo_cambio === 'deleted') laminas_eliminadas.push(row);
    else laminas_modificadas.push(row);
  }

  // Ultimo backup MEGA por carpeta (Eva + laboratorios)
  const megaR = await pool.query(`
    SELECT DISTINCT ON (f.id)
           f.id, f.nombre, f.mega_url, f.user_id, u.name AS user_name, f.descripcion,
           b.catalog_name AS ultimo_catalogo, b.catalog_version AS ultima_version,
           b.mega_folder_name AS ultima_subcarpeta, b.created_at AS ultimo_backup_at,
           b.num_laminas AS ultimas_num_laminas
    FROM mega_folders f
    LEFT JOIN users u ON u.id = f.user_id
    LEFT JOIN mega_backups b ON b.mega_url = f.mega_url
    WHERE f.is_active = TRUE AND f.mega_url <> ''
    ORDER BY f.id, b.created_at DESC NULLS LAST
  `);

  return {
    desde,
    hasta,
    laminas_nuevas,
    laminas_modificadas,
    laminas_eliminadas,
    mega_carpetas: megaR.rows
  };
}

// ---- Preview (GET) ----
app.get('/api/admin/office-summary/preview', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const datos = await cargarDatosResumen();
    const destinatariosR = await pool.query(`SELECT email, nombre FROM office_summary_recipients WHERE is_active = TRUE ORDER BY id`);
    res.json({
      success: true,
      desde: datos.desde,
      hasta: datos.hasta,
      resumen: {
        nuevas: datos.laminas_nuevas.length,
        modificadas: datos.laminas_modificadas.length,
        eliminadas: datos.laminas_eliminadas.length,
        carpetas_mega: datos.mega_carpetas.length
      },
      laminas_nuevas: datos.laminas_nuevas,
      laminas_modificadas: datos.laminas_modificadas,
      laminas_eliminadas: datos.laminas_eliminadas,
      mega_carpetas: datos.mega_carpetas,
      destinatarios: destinatariosR.rows
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Enviar (POST) ----
app.post('/api/admin/office-summary/send', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const datos = await cargarDatosResumen();
    const destR = await pool.query(`SELECT email FROM office_summary_recipients WHERE is_active = TRUE`);
    const destinatarios: string[] = destR.rows.map((r: any) => r.email);
    if (destinatarios.length === 0) {
      res.status(400).json({ success: false, error: 'No hay destinatarios de oficina configurados' });
      return;
    }

    const fmt = (d: Date) => new Date(d).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });
    const fmtFecha = (d: Date | string) => new Date(d).toLocaleDateString('es-ES', { day: '2-digit', month: 'short' });

    const seccionMega = datos.mega_carpetas.length === 0 ? '' : `
      <h3 style="color:#111827;font-size:16px;margin:20px 0 8px 0">📚 Catálogos en MEGA</h3>
      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px">
        ${datos.mega_carpetas.map((f: any) => `
          <div style="padding:8px 0;border-bottom:1px solid #f3f4f6">
            <div style="font-weight:600;font-size:13px">
              <a href="${escapeHtml(f.mega_url)}" style="color:#cc007a;text-decoration:none">☁️ ${escapeHtml(f.nombre)}</a>
            </div>
            ${f.ultimo_catalogo ? `<div style="font-size:11px;color:#6b7280;margin-top:2px">
              Último backup: <b>${escapeHtml(f.ultimo_catalogo)}</b> V${f.ultima_version} · ${f.ultimas_num_laminas} láminas · ${fmtFecha(f.ultimo_backup_at)}
            </div>` : `<div style="font-size:11px;color:#9ca3af;margin-top:2px">Sin backups todavia</div>`}
          </div>
        `).join('')}
      </div>
    `;

    const filaLamina = (l: any, tipo: string) => `
      <tr style="border-bottom:1px solid #f3f4f6">
        <td style="padding:6px 8px;font-size:12px;font-weight:600;color:#111827">${escapeHtml(l.titulo || '(sin título)')}</td>
        <td style="padding:6px 8px;font-size:11px;color:#6b7280">${escapeHtml(l.catalog_name || '')}</td>
        <td style="padding:6px 8px;font-size:11px;color:#6b7280;white-space:nowrap">${fmtFecha(l.created_at)}</td>
        <td style="padding:6px 8px;font-size:11px;color:#6b7280">${escapeHtml(l.actor_name || '')}</td>
      </tr>
    `;

    const seccionCambios = (titulo: string, color: string, items: any[]) => items.length === 0 ? '' : `
      <h3 style="color:${color};font-size:15px;margin:16px 0 8px 0">${titulo} (${items.length})</h3>
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:6px;overflow:hidden">
        <thead>
          <tr style="background:#f9fafb">
            <th style="padding:6px 8px;text-align:left;font-size:11px;color:#374151;font-weight:600">Lámina</th>
            <th style="padding:6px 8px;text-align:left;font-size:11px;color:#374151;font-weight:600">Catálogo</th>
            <th style="padding:6px 8px;text-align:left;font-size:11px;color:#374151;font-weight:600">Fecha</th>
            <th style="padding:6px 8px;text-align:left;font-size:11px;color:#374151;font-weight:600">Por</th>
          </tr>
        </thead>
        <tbody>${items.map(l => filaLamina(l, titulo)).join('')}</tbody>
      </table>
    `;

    const totalCambios = datos.laminas_nuevas.length + datos.laminas_modificadas.length + datos.laminas_eliminadas.length;
    const asunto = `[Lomhifar] Resumen catálogos · ${fmt(datos.hasta)} · ${totalCambios} cambio${totalCambios === 1 ? '' : 's'}`;
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:720px;margin:0 auto;padding:20px;color:#333">
        <div style="background:linear-gradient(135deg,#cc007a 0%,#a3005f 100%);color:#fff;padding:20px;border-radius:8px 8px 0 0">
          <h2 style="margin:0;font-size:20px">📊 Resumen catálogos Lomhifar</h2>
          <p style="margin:6px 0 0 0;opacity:0.9;font-size:13px">
            Cambios desde ${fmt(datos.desde)} · Enviado ${fmt(datos.hasta)}
          </p>
        </div>
        <div style="background:#fff;padding:20px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px">
          ${totalCambios === 0
            ? `<div style="padding:16px;background:#f0fdf4;border:1px solid #86efac;border-radius:8px;color:#166534;font-size:13px;text-align:center">
                 ✅ No ha habido cambios en láminas desde el último envío.
               </div>`
            : `<p style="margin:0 0 12px 0;font-size:14px">
                 Estos son los cambios en las láminas de los catálogos comerciales para que actualicéis
                 el <b>programa de gestión</b> (precios, altas, bajas, modificaciones).
               </p>
               ${seccionCambios('➕ Láminas nuevas', '#16a34a', datos.laminas_nuevas)}
               ${seccionCambios('✏️ Láminas modificadas', '#ca8a04', datos.laminas_modificadas)}
               ${seccionCambios('🗑️ Láminas eliminadas', '#dc2626', datos.laminas_eliminadas)}
              `
          }
          ${seccionMega}
          <hr style="border:none;border-top:1px solid #f3f4f6;margin:20px 0">
          <p style="font-size:11px;color:#9ca3af;margin:0">
            Envío manual desde CatalogPRO por el administrador. Los enlaces MEGA apuntan a la carpeta
            permanente de cada catálogo (dentro está la última versión).
          </p>
        </div>
      </div>
    `;

    // Enviar a cada destinatario (usa la misma infra que emails de visita)
    const fallos: string[] = [];
    for (const dest of destinatarios) {
      try {
        const r = await enviarEmailConRedireccion({
          rol: 'oficina',
          destinatarioReal: dest,
          asunto,
          html
        });
        if (!r.ok) fallos.push(dest + ': ' + (r.error || 'fallo'));
      } catch (e: any) {
        fallos.push(dest + ': ' + e.message);
      }
    }

    // Registrar el envio (para marcar el punto de corte)
    await pool.query(
      `INSERT INTO office_summary_sent
         (sent_at, cambios_desde, cambios_hasta, num_nuevas, num_modificadas, num_eliminadas, destinatarios, sent_by)
       VALUES (NOW(), $1, $2, $3, $4, $5, $6, $7)`,
      [
        datos.desde, datos.hasta,
        datos.laminas_nuevas.length, datos.laminas_modificadas.length, datos.laminas_eliminadas.length,
        destinatarios, req.user!.id
      ]
    );

    res.json({
      success: fallos.length === 0,
      enviados: destinatarios.length - fallos.length,
      fallos: fallos.length > 0 ? fallos : undefined,
      resumen: {
        nuevas: datos.laminas_nuevas.length,
        modificadas: datos.laminas_modificadas.length,
        eliminadas: datos.laminas_eliminadas.length
      }
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Historial de envios
app.get('/api/admin/office-summary/history', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT s.id, s.sent_at, s.cambios_desde, s.cambios_hasta,
             s.num_nuevas, s.num_modificadas, s.num_eliminadas,
             s.destinatarios, s.sent_by, u.name AS sent_by_name
      FROM office_summary_sent s
      LEFT JOIN users u ON u.id = s.sent_by
      ORDER BY s.sent_at DESC LIMIT 30`);
    res.json({ success: true, history: r.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ============================================================================
// SYNC SAGE - endpoints que reciben datos del worker de la oficina.
// Autenticacion: header X-API-Key (env var SAGE_SYNC_API_KEY).
// Formato: batches JSON con UPSERT en BD, marca inactivo los que no vienen.
// ============================================================================
function verificarSageApiKey(req: Request, res: Response): boolean {
  const expected = (process.env.SAGE_SYNC_API_KEY || '').trim();
  if (!expected) {
    res.status(500).json({ success: false, error: 'SAGE_SYNC_API_KEY no configurada en el servidor' });
    return false;
  }
  const got = String(req.headers['x-api-key'] || '').trim();
  if (!got || got !== expected) {
    res.status(401).json({ success: false, error: 'X-API-Key invalida' });
    return false;
  }
  return true;
}

// Registra un batch en el historial
async function registrarBatchSync(
  tipo: 'products' | 'clients' | 'stock',
  batchId: string | null,
  generatedAt: Date | null,
  contadores: { recibidos: number; actualizados: number; nuevos: number; sin_cambios: number; marcados_inactivos: number },
  duracionMs: number,
  error: string | null
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO sync_batches (tipo, batch_id, generated_at, num_recibidos, num_actualizados,
         num_nuevos, num_sin_cambios, num_marcados_inactivos, duracion_ms, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [tipo, batchId, generatedAt,
       contadores.recibidos, contadores.actualizados, contadores.nuevos, contadores.sin_cambios,
       contadores.marcados_inactivos, duracionMs, error]
    );
  } catch (e: any) {
    console.warn('[sync-batches] insert fallo:', e.message);
  }
}

// ----- POST /api/sync/sage/products -----
app.post('/api/sync/sage/products', async (req: Request, res: Response) => {
  if (!verificarSageApiKey(req, res)) return;
  const t0 = Date.now();
  const batchId = req.body?.batch_id ? String(req.body.batch_id) : null;
  const generatedAt = req.body?.generated_at ? new Date(req.body.generated_at) : null;
  const productos = Array.isArray(req.body?.products) ? req.body.products : [];
  if (productos.length === 0) {
    res.status(400).json({ success: false, error: 'Body debe incluir products: array' });
    return;
  }
  const contadores = { recibidos: productos.length, actualizados: 0, nuevos: 0, sin_cambios: 0, marcados_inactivos: 0 };
  const codigosVistos: string[] = [];
  // REGISTRO DE CAMBIOS (v341): foto de los precios ANTES de pisarlos, para guardar
  // que articulos ha cambiado la oficina en Sage (PVL = precio_pvf_1, PVPR = precio_pvpr_1).
  const cambiosPrecio: { id: number; pvpOld: number | null; pvpNew: number | null; pvfOld: number | null; pvfNew: number | null }[] = [];  const _r2 = (v: any): number | null => (v == null || v === '' || !Number.isFinite(Number(v))) ? null : Math.round(Number(v) * 100) / 100;
  let preciosAntes = new Map<string, any>();
  try {
    const ant = await pool.query(`SELECT codigo, precio_pvf_1, precio_pvpr_1 FROM products WHERE tipo = 'sage'`);
    preciosAntes = new Map(ant.rows.map((x: any) => [x.codigo, x]));
  } catch (e: any) { console.warn('[sync products] foto de precios fallo:', e.message); }
  try {
    for (const p of productos) {
      const codigo = String(p.codigo_sage || p.codigo || '').trim();
      if (!codigo) continue;
      codigosVistos.push(codigo);
      const nombre = String(p.nombre || p.descripcion || '').trim();
      // Detectar BAJA- en la descripcion (regla de negocio del usuario)
      const esBaja = /^BAJA[-\s]/i.test(nombre);
      const obsoleto = Boolean(p.obsoleto);
      // Activo = NO obsoleto Y NO baja
      const activo = !esBaja && !obsoleto;
      // PVL (Articulos.PrecioVenta en Sage) = el precio de lamina del laboratorio, UNICO.
      // Es el que el comercial ve como "PVF". Llega en el campo precio_pvl (nuevo).
      // Si no viene, dejamos null (mostrar "—") en vez de un precio erroneo:
      // precio_venta_1/2/3 son las TARIFAS del distribuidor, NO el PVL (confirmado por Sage).
      const pvl = p.precio_pvl != null ? Number(p.precio_pvl) : null;
      const r = await pool.query(
        `INSERT INTO products (codigo, nombre, ean, tipo,
           precio_pvf_1, precio_pvf_2, precio_pvf_3,
           precio_pvpr_1, precio_pvpr_2, precio_pvpr_3,
           precio_pvp, precio_pvf, precio_compra,
           codigo_familia, codigo_proveedor, codigo_alt_1, codigo_alt_2,
           obsoleto_lc, es_baja, activo,
           stock_minimo, stock_maximo, fecha_alta_sage,
           synced_from_sage_at, updated_at)
         VALUES ($1,$2,$3,'sage',
           $4,$5,$6,$7,$8,$9,
           $8,$4,$10,
           $11,$12,$13,$14,
           $15,$16,$17,
           $18,$19,$20,
           NOW(), NOW())
         ON CONFLICT (codigo) DO UPDATE SET
           nombre = EXCLUDED.nombre,
           ean = COALESCE(EXCLUDED.ean, products.ean),
           precio_pvf_1 = EXCLUDED.precio_pvf_1,
           precio_pvf_2 = EXCLUDED.precio_pvf_2,
           precio_pvf_3 = EXCLUDED.precio_pvf_3,
           precio_pvpr_1 = EXCLUDED.precio_pvpr_1,
           precio_pvpr_2 = EXCLUDED.precio_pvpr_2,
           precio_pvpr_3 = EXCLUDED.precio_pvpr_3,
           precio_pvp = EXCLUDED.precio_pvpr_1,
           precio_pvf = EXCLUDED.precio_pvf_1,
           precio_compra = EXCLUDED.precio_compra,
           codigo_familia = EXCLUDED.codigo_familia,
           codigo_proveedor = EXCLUDED.codigo_proveedor,
           codigo_alt_1 = EXCLUDED.codigo_alt_1,
           codigo_alt_2 = EXCLUDED.codigo_alt_2,
           obsoleto_lc = EXCLUDED.obsoleto_lc,
           es_baja = EXCLUDED.es_baja,
           activo = EXCLUDED.activo,
           stock_minimo = EXCLUDED.stock_minimo,
           stock_maximo = EXCLUDED.stock_maximo,
           fecha_alta_sage = COALESCE(EXCLUDED.fecha_alta_sage, products.fecha_alta_sage),
           synced_from_sage_at = NOW(),
           updated_at = NOW()
         RETURNING (xmax = 0) AS was_insert, id`,
        // precio_pvf_1/2/3 y precio_pvf ($4,$5,$6 y precio_pvf=$4 en el SQL) = PVL (unico).
        [codigo, nombre, p.codigo_alt_1 || null,
         pvl,
         pvl,
         pvl,
         p.precio_venta_iva_1 != null ? Number(p.precio_venta_iva_1) : null,
         p.precio_venta_iva_2 != null ? Number(p.precio_venta_iva_2) : null,
         p.precio_venta_iva_3 != null ? Number(p.precio_venta_iva_3) : null,
         p.precio_compra != null ? Number(p.precio_compra) : null,
         p.codigo_familia || null, p.codigo_proveedor || null,
         p.codigo_alt_1 || null, p.codigo_alt_2 || null,
         obsoleto, esBaja, activo,
         p.stock_min != null ? Number(p.stock_min) : null,
         p.stock_max != null ? Number(p.stock_max) : null,
         p.fecha_alta || null]
      );
      if (r.rows[0]?.was_insert) contadores.nuevos++;
      else {
        contadores.actualizados++;
        const prev = preciosAntes.get(codigo);
        if (prev) {
          const pvfOld = _r2(prev.precio_pvf_1), pvfNew = _r2(pvl);
          const pvpOld = _r2(prev.precio_pvpr_1), pvpNew = _r2(p.precio_venta_iva_1);
          if (pvfOld !== pvfNew || pvpOld !== pvpNew) cambiosPrecio.push({ id: r.rows[0].id, pvpOld, pvpNew, pvfOld, pvfNew });
        }
      }
    }
    // Guardar los cambios de precio. Best-effort: si falla, la sincronizacion sigue igual.
    if (cambiosPrecio.length) {
      try {
        await pool.query(
          `INSERT INTO product_price_history (product_id, precio_pvp_old, precio_pvp_new, precio_pvf_old, precio_pvf_new, origen, batch_id)
           SELECT u.a, u.b, u.c, u.d, u.e, 'sage', $6
             FROM unnest($1::int[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[]) AS u(a, b, c, d, e)`,
          [cambiosPrecio.map(c => c.id), cambiosPrecio.map(c => c.pvpOld), cambiosPrecio.map(c => c.pvpNew),
           cambiosPrecio.map(c => c.pvfOld), cambiosPrecio.map(c => c.pvfNew), batchId]);
        avisarCambiosPreciosTelegram(cambiosPrecio.map(c => c.id), batchId).catch(() => {});
      } catch (e: any) { console.warn('[sync products] registro de cambios de precio fallo:', e.message); }
    }
    // Marcar inactivos los que NO vinieron (solo dentro de tipo='sage')
    if (codigosVistos.length > 0) {
      const inact = await pool.query(
        `UPDATE products SET activo = FALSE, updated_at = NOW()
         WHERE tipo = 'sage' AND activo = TRUE AND codigo <> ALL($1::text[])
         RETURNING id`,
        [codigosVistos]
      );
      contadores.marcados_inactivos = inact.rowCount || 0;
    }
    const duracion = Date.now() - t0;
    await registrarBatchSync('products', batchId, generatedAt, contadores, duracion, null);
    res.json({ success: true, ...contadores, duracion_ms: duracion });
    // v389 ¿Ha entrado en Sage algo que ya estaba impreso en una lámina? Se le pone su pastilla.
    setTimeout(() => { enlazarImpresosNuevos().catch((e) => console.warn('[impresos nuevos]', e.message)); }, 3000);
  } catch (e: any) {
    const duracion = Date.now() - t0;
    await registrarBatchSync('products', batchId, generatedAt, contadores, duracion, e.message);
    res.status(500).json({ success: false, error: e.message, ...contadores });
  }
});

// ============================================================================
// REGISTRO DE CAMBIOS DE PRECIO DE SAGE (v341, 3-dic-2026)
// Fernando: «seguro que se le olvida comentármelo». Cada sync de productos guarda en
// product_price_history (origen 'sage') los articulos cuyo PVL o PVPR ha cambiado; aqui
// se resume por proveedor/laboratorio y se avisa por Telegram.
// ============================================================================

// Nombre del proveedor: el corto que puso Fernando (proveedor_alias); si no hay, la razon
// social que trae Sage en products.proveedor (la mas repetida); y como ultimo recurso la
// primera palabra de sus articulos. Antes de la v342 se deducia solo del articulo y salian
// nombres de MARCA en vez del proveedor real (p. ej. 6866 era Smith & Nephew, no Essity).
const SQL_NOMBRE_PROVEEDOR = (col: string) => `COALESCE(
  (SELECT pa.nombre FROM proveedor_alias pa WHERE pa.codigo_proveedor = ${col}),
  (SELECT p3.proveedor FROM products p3
    WHERE p3.codigo_proveedor = ${col} AND p3.tipo = 'sage' AND NULLIF(TRIM(p3.proveedor), '') IS NOT NULL
    GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1),
  (SELECT split_part(p2.nombre, ' ', 1) FROM products p2
    WHERE p2.codigo_proveedor = ${col} AND p2.tipo = 'sage' AND p2.activo
    GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1))`;

async function avisarCambiosPreciosTelegram(ids: number[], batchId: string | null): Promise<void> {
  if (!ids.length) return;
  const r = await pool.query(
    `SELECT p.codigo_proveedor, ${SQL_NOMBRE_PROVEEDOR('p.codigo_proveedor')} AS nombre, COUNT(*)::int AS n,
            ROUND(AVG(CASE WHEN h.precio_pvf_old > 0 AND h.precio_pvf_new > 0
                           THEN (h.precio_pvf_new / h.precio_pvf_old - 1) * 100 END)::numeric, 1) AS var_pvl
       FROM product_price_history h JOIN products p ON p.id = h.product_id
      WHERE h.origen = 'sage' AND h.product_id = ANY($1::int[]) AND h.batch_id IS NOT DISTINCT FROM $2
      GROUP BY p.codigo_proveedor ORDER BY n DESC`, [ids, batchId]);
  const limpio = (s: any) => String(s || '').replace(/[*_`\[\]]/g, '');
  const lineas = r.rows.slice(0, 12).map((x: any) =>
    `• ${limpio(x.nombre) || 'Proveedor'} (${limpio(x.codigo_proveedor)}): ${x.n} art.` +
    (x.var_pvl != null ? `, PVL ${Number(x.var_pvl) > 0 ? '+' : ''}${String(x.var_pvl).replace('.', ',')} % de media` : ''));
  if (r.rows.length > 12) lineas.push(`… y ${r.rows.length - 12} proveedores más`);
  await enviarTelegramUso(`💶 *Sage ha cambiado precios* de ${ids.length} artículos:\n${lineas.join('\n')}\n\nDetalle en CatalogPRO → Catálogo → Cambios de precio.`);
}

// v364 (Fernando, 9-dic): «que me avise cada mañana» de los productos NUEVOS que aparecen en
// Sage. Red de seguridad del protocolo de altas: si la oficina olvida mandar el email, Fernando
// se entera igual. Señala también los que llegan con datos incompletos (sin PVL, PVPR o EAN).
// UN resumen al día, a partir de las 8:30 (Madrid), con lo dado de alta desde el anterior. La
// sincronización de Sage corre cada 45 min, por eso no se avisa en cada una. Si no hay nada, no
// se manda mensaje (pero se mueve la marca). La marca vive en app_config: sobrevive a reinicios.
async function avisarProductosNuevosSage(soloProbar = false): Promise<any> {
  const ahora = new Date();
  const hoy = ahora.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
  const hm = ahora.toLocaleTimeString('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false });
  const cfg = await pool.query(`SELECT clave, valor FROM app_config WHERE clave IN ('aviso_nuevos_sage_dia','aviso_nuevos_sage_desde')`);
  const val = (k: string) => (cfg.rows.find((x: any) => x.clave === k) || {}).valor;
  if (!soloProbar && (val('aviso_nuevos_sage_dia') === hoy || hm < '08:30')) return { enviado: false };
  const desde = val('aviso_nuevos_sage_desde') || new Date(ahora.getTime() - 24 * 3600 * 1000).toISOString();
  const r = await pool.query(
    `SELECT p.codigo, p.nombre, p.ean, p.precio_pvf_1 AS pvl, p.precio_pvpr_1 AS pvpr,
            ${SQL_NOMBRE_PROVEEDOR('p.codigo_proveedor')} AS prov
       FROM products p
      WHERE p.tipo = 'sage' AND p.activo AND p.created_at > $1 AND p.created_at <= $2
      ORDER BY prov NULLS LAST, p.nombre`, [desde, ahora.toISOString()]);
  const marcar = async () => {
    if (soloProbar) return;
    await pool.query(
      `INSERT INTO app_config (clave, valor) VALUES ('aviso_nuevos_sage_dia', $1), ('aviso_nuevos_sage_desde', $2)
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`, [hoy, ahora.toISOString()]);
  };
  if (!r.rows.length) { await marcar(); return { enviado: false, nuevos: 0, desde }; }
  const limpio = (s: any) => String(s || '').replace(/[*_`\[\]]/g, '');
  const eur = (v: any) => (v == null || !(Number(v) > 0)) ? null : Number(v).toFixed(2).replace('.', ',') + ' €';
  const MAX = 25;
  let incompletos = 0;
  const lineas = r.rows.map((x: any) => {
    const falta: string[] = [];
    if (!eur(x.pvl)) falta.push('PVL');
    if (!eur(x.pvpr)) falta.push('PVPR');
    if (!String(x.ean || '').trim()) falta.push('EAN');
    if (falta.length) incompletos++;
    return `• ${limpio(x.nombre)} (${limpio(x.codigo)}) · ${limpio(x.prov) || 'sin proveedor'}` +
      ` · PVL ${eur(x.pvl) || '—'} · PVPR ${eur(x.pvpr) || '—'}` + (falta.length ? ` ⚠️ falta ${falta.join(', ')}` : '');
  });
  const cuerpo = lineas.slice(0, MAX).join('\n') + (lineas.length > MAX ? `\n… y ${lineas.length - MAX} más` : '');
  const mensaje = `🆕 *Productos nuevos en Sage* (${r.rows.length}) desde el último aviso:\n${cuerpo}` +
    (incompletos ? `\n\n⚠️ ${incompletos} con datos incompletos: pedir a la oficina que los complete.` : '') +
    `\n\nSi van al catálogo, hay que meterlos en su lámina.`;
  if (soloProbar) return { enviado: false, nuevos: r.rows.length, desde, mensaje };
  await enviarTelegramUso(mensaje);
  await marcar();
  return { enviado: true, nuevos: r.rows.length, desde, mensaje };
}
// A mano: ?probar=1 devuelve el mensaje SIN enviarlo ni mover la marca; sin él, lo envía ya.
app.post('/api/admin/aviso-productos-nuevos', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try { res.json({ success: true, ...(await avisarProductosNuevosSage(String(req.query.probar || '') === '1')) }); }
  catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
setInterval(() => { avisarProductosNuevosSage().catch((e) => console.warn('[aviso nuevos Sage]', e.message)); }, 15 * 60 * 1000).unref();

// v369 (Fernando, 9-dic) «Ir a la par» con Sage. Desde la v368 la pastilla PVPR pinta el MAYOR
// entre el impreso en la lámina (lamina_recuadro.valor_impreso) y Sage. Esta lista son los
// artículos en los que la lámina va por ENCIMA de Sage: lo que la oficina tiene que subir en Sage.
// Cuando lo corrigen, el artículo sale solo de la lista. Las píldoras con divisor (unidad de un
// expositor) no entran: su PVPR de Sage es el del expositor, no se compara igual.
async function listaPvprLaminaMayor(): Promise<any[]> {
  return (await pool.query(
    `SELECT p.id, p.codigo, p.nombre, ${SQL_NOMBRE_PROVEEDOR('p.codigo_proveedor')} AS prov,
            COALESCE(NULLIF(p.precio_pvf_1, 0), p.precio_pvf)::float AS pvl,
            COALESCE(NULLIF(p.precio_pvpr_1, 0), p.precio_pvp)::float AS pvpr_sage,
            MAX(r.valor_impreso)::float AS pvpr_lamina,
            STRING_AGG(DISTINCT s.numero_fijo::text, ', ') AS laminas
       FROM lamina_recuadro r
       JOIN sheets s ON s.id = r.sheet_id AND s.retirada_at IS NULL AND NOT COALESCE(s.precios_excluida, FALSE)
       JOIN products p ON p.id = r.product_id AND p.activo AND NOT COALESCE(p.es_baja, FALSE)
      WHERE r.activo AND r.campo = 'pvpr' AND r.valor_impreso > 0 AND COALESCE(r.divisor, 0) <= 1
      GROUP BY p.id
     HAVING MAX(r.valor_impreso) > COALESCE(NULLIF(p.precio_pvf_1, 0), p.precio_pvf, 0) + 0.005
        AND MAX(r.valor_impreso) > COALESCE(NULLIF(p.precio_pvpr_1, 0), p.precio_pvp, 0) + 0.011
      ORDER BY prov NULLS LAST, p.nombre`)).rows;
}
// Un resumen al día por Telegram (a partir de las 8:35): cuántos quedan, cuáles se han corregido
// y cuáles son nuevos desde el aviso anterior. La lista completa, en el endpoint (CSV para la oficina).
async function avisarPvprLaminaMayor(soloProbar = false): Promise<any> {
  const ahora = new Date();
  const hoy = ahora.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
  const hm = ahora.toLocaleTimeString('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false });
  const cfg = await pool.query(`SELECT clave, valor FROM app_config WHERE clave IN ('aviso_pvpr_lamina_dia','aviso_pvpr_lamina_ids')`);
  const val = (k: string) => (cfg.rows.find((x: any) => x.clave === k) || {}).valor;
  if (!soloProbar && (val('aviso_pvpr_lamina_dia') === hoy || hm < '08:35')) return { enviado: false };
  const lista = await listaPvprLaminaMayor();
  let antes: number[] | null = null;
  try { antes = val('aviso_pvpr_lamina_ids') ? JSON.parse(val('aviso_pvpr_lamina_ids')) : null; } catch { antes = null; }
  const ahoraIds = lista.map((x: any) => Number(x.id));
  const setA = new Set(antes || []), setH = new Set(ahoraIds);
  const nuevos = antes ? lista.filter((x: any) => !setA.has(Number(x.id))) : [];
  const corregidos = antes ? (antes as number[]).filter(id => !setH.has(id)).length : 0;
  const limpio = (s: any) => String(s || '').replace(/[*_`\[\]]/g, '');
  const eur = (v: any) => (v == null || !(Number(v) > 0)) ? '—' : Number(v).toFixed(2).replace('.', ',') + ' €';
  const porProv: Record<string, number> = {};
  lista.forEach((x: any) => { const k = limpio(x.prov) || 'sin proveedor'; porProv[k] = (porProv[k] || 0) + 1; });
  const top = Object.entries(porProv).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ${n}`).join(' · ');
  const MAX = 15;
  const lineasNuevos = nuevos.slice(0, MAX).map((x: any) =>
    `• ${limpio(x.nombre)} (${limpio(x.codigo)}) · lámina ${x.laminas} · impreso ${eur(x.pvpr_lamina)} · Sage ${eur(x.pvpr_sage)}`);
  const mensaje = `🏷️ *PVPR: la lámina va por encima de Sage* (${lista.length} artículos)\n` +
    (antes ? `Desde el último aviso: ${corregidos} corregidos en Sage, ${nuevos.length} nuevos.\n` : '') +
    (top ? `Por proveedor: ${top}\n` : '') +
    (lineasNuevos.length ? `\nNuevos:\n${lineasNuevos.join('\n')}${nuevos.length > MAX ? `\n… y ${nuevos.length - MAX} más` : ''}\n` : '') +
    `\nLa etiqueta ya pinta el de la lámina. Lista completa para la oficina: Admin › «PVPR lámina > Sage» (CSV).`;
  const marcar = async () => {
    if (soloProbar) return;
    await pool.query(
      `INSERT INTO app_config (clave, valor) VALUES ('aviso_pvpr_lamina_dia', $1), ('aviso_pvpr_lamina_ids', $2)
       ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`, [hoy, JSON.stringify(ahoraIds)]);
  };
  if (soloProbar) return { enviado: false, total: lista.length, nuevos: nuevos.length, corregidos, mensaje };
  // Sin cambios respecto al aviso anterior: no se molesta (solo se mueve la marca del día).
  if (antes && !nuevos.length && !corregidos) { await marcar(); return { enviado: false, total: lista.length, sin_cambios: true }; }
  await enviarTelegramUso(mensaje);
  await marcar();
  return { enviado: true, total: lista.length, nuevos: nuevos.length, corregidos, mensaje };
}
// Lista completa (JSON, o CSV con ?csv=1 para pasarla a la oficina).
app.get('/api/admin/pvpr-lamina-mayor', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const lista = await listaPvprLaminaMayor();
    if (String(req.query.csv || '') !== '1') { res.json({ success: true, total: lista.length, lista }); return; }
    const n = (v: any) => v == null ? '' : Number(v).toFixed(2).replace('.', ',');
    const q = (s: any) => '"' + String(s ?? '').replace(/"/g, '""') + '"';
    const filas = ['Proveedor;Código;Artículo;PVL Sage;PVPR Sage;PVPR lámina;Láminas',
      ...lista.map((x: any) => [q(x.prov), q(x.codigo), q(x.nombre), n(x.pvl), n(x.pvpr_sage), n(x.pvpr_lamina), q(x.laminas)].join(';'))];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="pvpr-lamina-mayor-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + filas.join('\r\n'));
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// A mano: ?probar=1 devuelve el mensaje SIN enviarlo ni mover la marca.
app.post('/api/admin/aviso-pvpr-lamina', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try { res.json({ success: true, ...(await avisarPvprLaminaMayor(String(req.query.probar || '') === '1')) }); }
  catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
setInterval(() => { avisarPvprLaminaMayor().catch((e) => console.warn('[aviso PVPR lámina]', e.message)); }, 15 * 60 * 1000).unref();

// Resumen por proveedor: los que han cambiado en el periodo y los del catalogo vigente que no.
app.get('/api/admin/cambios-precios', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const dias = Math.max(1, Math.min(730, parseInt(String(req.query.dias || '90'), 10) || 90));
    const r = await pool.query(
      `WITH en_catalogo AS (
         SELECT p.codigo_proveedor, COUNT(DISTINCT p.id)::int AS articulos
           FROM lamina_recuadro lr
           JOIN sheets s ON s.id = lr.sheet_id AND s.retirada_at IS NULL
           JOIN products p ON p.id = lr.product_id
          WHERE p.tipo = 'sage' AND p.activo AND p.codigo_proveedor IS NOT NULL
          GROUP BY p.codigo_proveedor),
       cambios AS (
         SELECT p.codigo_proveedor, COUNT(DISTINCT h.product_id)::int AS articulos_cambiados,
                MAX(h.changed_at) AS ultimo_en_periodo,
                ROUND(AVG(CASE WHEN h.precio_pvf_old > 0 AND h.precio_pvf_new > 0
                               THEN (h.precio_pvf_new / h.precio_pvf_old - 1) * 100 END)::numeric, 1) AS var_pvl
           FROM product_price_history h JOIN products p ON p.id = h.product_id
          WHERE h.origen = 'sage' AND h.changed_at > NOW() - ($1 || ' days')::interval
          GROUP BY p.codigo_proveedor),
       ultimo AS (
         SELECT p.codigo_proveedor, MAX(h.changed_at) AS ultimo_cambio
           FROM product_price_history h JOIN products p ON p.id = h.product_id
          WHERE h.origen = 'sage' GROUP BY p.codigo_proveedor)
       SELECT k.codigo_proveedor, ${SQL_NOMBRE_PROVEEDOR('k.codigo_proveedor')} AS nombre,
              (SELECT pa.nombre IS NOT NULL FROM proveedor_alias pa WHERE pa.codigo_proveedor = k.codigo_proveedor) AS nombre_puesto,
              COALESCE(ec.articulos, 0) AS articulos_catalogo,
              COALESCE(c.articulos_cambiados, 0) AS articulos_cambiados, c.var_pvl, c.ultimo_en_periodo, u.ultimo_cambio
         FROM (SELECT codigo_proveedor FROM en_catalogo UNION SELECT codigo_proveedor FROM cambios) k
         LEFT JOIN en_catalogo ec ON ec.codigo_proveedor = k.codigo_proveedor
         LEFT JOIN cambios c ON c.codigo_proveedor = k.codigo_proveedor
         LEFT JOIN ultimo u ON u.codigo_proveedor = k.codigo_proveedor
        ORDER BY c.ultimo_en_periodo DESC NULLS LAST, ec.articulos DESC NULLS LAST`, [String(dias)]);
    const desde = await pool.query(`SELECT MIN(changed_at) AS desde FROM product_price_history WHERE origen = 'sage'`);
    res.json({ success: true, dias, registro_desde: desde.rows[0]?.desde || null, proveedores: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Detalle de un proveedor: articulo a articulo, precio de antes y de despues.
app.get('/api/admin/cambios-precios/proveedor/:cod', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const dias = Math.max(1, Math.min(730, parseInt(String(req.query.dias || '90'), 10) || 90));
    const r = await pool.query(
      `SELECT h.id, h.changed_at, h.precio_pvf_old, h.precio_pvf_new, h.precio_pvp_old, h.precio_pvp_new,
              p.codigo, p.nombre,
              EXISTS (SELECT 1 FROM lamina_recuadro lr JOIN sheets s ON s.id = lr.sheet_id AND s.retirada_at IS NULL
                       WHERE lr.product_id = p.id) AS en_catalogo
         FROM product_price_history h JOIN products p ON p.id = h.product_id
        WHERE h.origen = 'sage' AND p.codigo_proveedor = $1 AND h.changed_at > NOW() - ($2 || ' days')::interval
        ORDER BY h.changed_at DESC, p.nombre LIMIT 2000`, [String(req.params.cod), String(dias)]);
    res.json({ success: true, cambios: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Poner nombre a un proveedor (Sage solo manda el numero).
app.put('/api/admin/proveedores/:cod/nombre', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const nombre = String(req.body?.nombre || '').trim().slice(0, 120);
    if (!nombre) {
      await pool.query(`DELETE FROM proveedor_alias WHERE codigo_proveedor = $1`, [String(req.params.cod)]);
    } else {
      await pool.query(`INSERT INTO proveedor_alias (codigo_proveedor, nombre, updated_at) VALUES ($1, $2, NOW())
        ON CONFLICT (codigo_proveedor) DO UPDATE SET nombre = EXCLUDED.nombre, updated_at = NOW()`, [String(req.params.cod), nombre]);
    }
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// TARIFAS DE LABORATORIO (v343, 3-dic-2026)
// ----------------------------------------------------------------------------
// Cada linea se cruza con Sage EN VIVO (por CN = products.codigo o por EAN), asi que si la
// oficina da de alta un articulo despues de cargar la tarifa, se engancha solo.
// Estado de cada linea respecto a Sage:
//   no_sage    -> no esta en Sage: el precio sale de la tarifa (bajo encargo)
//   inactivo   -> esta en Sage pero de baja / inactivo
//   igual      -> el PVL de Sage ya es el de la tarifa
//   cambiado   -> distinto, pero Sage lo ha cambiado DESPUES de cargar la tarifa (la oficina
//                 ya lo ha tocado; puede estar retocado a proposito por la socia)
//   pendiente  -> distinto y sin tocar en Sage desde la carga: la oficina aun no lo ha metido
// ============================================================================
const SQL_TARIFA_LINEAS = `
  SELECT l.*, p.id AS sage_id, p.codigo AS sage_codigo, p.activo AS sage_activo, p.es_baja AS sage_baja,
         p.precio_pvf_1 AS sage_pvl, p.precio_pvpr_1 AS sage_pvpr,
         CASE
           WHEN p.id IS NULL THEN 'no_sage'
           WHEN NOT p.activo OR p.es_baja THEN 'inactivo'
           WHEN l.pvl IS NOT NULL AND ABS(COALESCE(p.precio_pvf_1, 0) - l.pvl) < 0.015 THEN 'igual'  -- 1 cent de redondeo
           WHEN EXISTS (SELECT 1 FROM product_price_history h WHERE h.product_id = p.id AND h.origen = 'sage'
                          AND h.changed_at >= t.cargada_at) THEN 'cambiado'
           ELSE 'pendiente'
         END AS estado
    FROM tarifa_lab_linea l
    JOIN tarifa_lab t ON t.id = l.tarifa_id
    LEFT JOIN products p ON p.id = l.product_id`;

// ----------------------------------------------------------------------------
// Emparejar cada linea de la tarifa con su articulo de Sage (v345, 3-dic-2026).
// LECCION (fotos de Edurne, 3-dic): en Sage unos articulos llevan el CN de 6 cifras y
// OTROS el de 7 (con digito de control). Y algunos codigos de 6 cifras son OTRO articulo
// (224751 = expositor lip balm; el cepillo curly es 2247512). Cruzar solo por 6 cifras dio
// avisos falsos a la oficina. Orden: CN de 7 -> CN de 6 (activo y con nombre parecido)
// -> EAN real -> CN de 6 aunque este de baja. Si el CN de 6 no se parece en nada al nombre
// de la tarifa, NO se empareja (mejor «no esta en Sage» que un precio de otro articulo).
// ----------------------------------------------------------------------------
function cnConControl(cn6: string): string | null {
  if (!/^\d{6}$/.test(cn6)) return null;
  const d = ('847000' + cn6).split('').map(Number);
  const s = d.reduce((a, n, i) => a + n * (i % 2 ? 3 : 1), 0);
  return cn6 + ((10 - (s % 10)) % 10);
}
const _PAL_VACIAS = new Set(['VCS', 'BAJA', 'CREMA', 'PARA', 'CON', 'SIN', 'PACK', 'EXP', 'EXPOSITOR', 'TALLA', 'UNICA']);
function _palabras(s: string): Set<string> {
  const t = String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ');
  // Se compara por las 5 primeras letras: «AMPOLLA»/«AMPOLLAS», «PIRETRINA»/«PIRETRIN».
  return new Set(t.split(' ').filter(w => w.length >= 4 && !/^\d+(ML|GR|G)?$/.test(w) && !_PAL_VACIAS.has(w)).map(w => w.slice(0, 5)));
}
// Mismo articulo si comparten alguna palabra o, si el nombre de Sage es muy distinto
// («FORTE CREAM CBD» = «EXDOL CANNABIDIOL CONFORT»), si el PVL casi coincide (±10 %).
function _seParecen(a: string, b: string, pvlA?: any, pvlB?: any): boolean {
  const A = _palabras(a), B = _palabras(b);
  for (const w of A) if (B.has(w)) return true;
  const x = Number(pvlA), y = Number(pvlB);
  return x > 0 && y > 0 && Math.abs(x - y) <= 0.1 * x;
}
async function _tarifaCruzar(db: any, tarifaId: number) {
  const L = (await db.query(`SELECT id, cn, ean, nombre, pvl FROM tarifa_lab_linea WHERE tarifa_id = $1`, [tarifaId])).rows;
  const cods = new Set<string>(); const eans = new Set<string>();
  for (const l of L) {
    const cn = String(l.cn || '').trim();
    if (cn) { cods.add(cn); const c7 = cnConControl(cn); if (c7) cods.add(c7); }
    const e = String(l.ean || '').trim();
    if (e && !/^0+\d{0,8}$/.test(e)) eans.add(e);
  }
  const P = (await db.query(
    `SELECT id, codigo, nombre, activo, es_baja, codigo_alt_1, codigo_alt_2, ean, precio_pvf_1 FROM products
      WHERE tipo = 'sage' AND (codigo = ANY($1::text[]) OR codigo_alt_1 = ANY($2::text[])
                               OR codigo_alt_2 = ANY($2::text[]) OR ean = ANY($2::text[]))`,
    [Array.from(cods), Array.from(eans)])).rows;
  const porCod = new Map<string, any>(); const porEan = new Map<string, any>();
  for (const p of P) {
    porCod.set(String(p.codigo), p);
    for (const e of [p.codigo_alt_1, p.codigo_alt_2, p.ean]) {
      if (e && eans.has(String(e))) { const ya = porEan.get(String(e)); if (!ya || (!ya.activo && p.activo)) porEan.set(String(e), p); }
    }
  }
  const ids: number[] = [], pids: (number | null)[] = [], cruces: (string | null)[] = [];
  const st: any = { cn7: 0, cn: 0, ean: 0, nada: 0, descartados: [] as string[] };
  for (const l of L) {
    const cn = String(l.cn || '').trim();
    const p7 = cnConControl(cn) ? porCod.get(cnConControl(cn)!) : null;
    let p6 = cn ? porCod.get(cn) : null;
    if (p6 && !_seParecen(l.nombre, p6.nombre, l.pvl, p6.precio_pvf_1)) { st.descartados.push(`${cn} «${l.nombre}» ≠ «${p6.nombre}»`); p6 = null; }
    // El EAN tambien puede estar mal puesto en Sage (el jabon 201322 llevaba el EAN de la crema).
    let pe = l.ean ? porEan.get(String(l.ean).trim()) : null;
    if (pe && !_seParecen(l.nombre, pe.nombre, l.pvl, pe.precio_pvf_1)) { st.descartados.push(`EAN ${l.ean} «${l.nombre}» ≠ «${pe.nombre}»`); pe = null; }
    let p: any = null, c: string | null = null;
    if (p7) { p = p7; c = 'cn7'; }
    else if (p6 && p6.activo && !p6.es_baja) { p = p6; c = 'cn'; }
    else if (pe) { p = pe; c = 'ean'; }
    else if (p6) { p = p6; c = 'cn'; }
    ids.push(l.id); pids.push(p ? p.id : null); cruces.push(c);
    st[c || 'nada']++;
  }
  await db.query(
    `UPDATE tarifa_lab_linea l SET product_id = u.pid, cruce = u.c
       FROM unnest($1::int[], $2::int[], $3::text[]) AS u(id, pid, c) WHERE l.id = u.id`, [ids, pids, cruces]);
  return st;
}

// Cargar una tarifa (lineas ya leidas del Excel). Si ya hay una ACTIVA del mismo proveedor y
// vigencia, se desactiva: la nueva la sustituye.
app.post('/api/admin/tarifas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  const lineas: any[] = Array.isArray(b.lineas) ? b.lineas : [];
  if (!String(b.nombre || '').trim() || !lineas.length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre de la tarifa o las lineas' });
  }
  const num = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; };
  const txt = (v: any, max: number) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (b.codigo_proveedor && b.vigencia) {
      await client.query(`UPDATE tarifa_lab SET activa = FALSE WHERE codigo_proveedor = $1 AND vigencia = $2 AND activa`,
        [String(b.codigo_proveedor), String(b.vigencia)]);
    }
    const t = await client.query(
      `INSERT INTO tarifa_lab (codigo_proveedor, nombre, vigencia, fichero, cargada_por) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [txt(b.codigo_proveedor, 50), txt(b.nombre, 160), txt(b.vigencia, 20), txt(b.fichero, 255), txt(req.user?.name || req.user?.email || req.user?.id, 100)]);
    const id = t.rows[0].id;
    const cols = { orden: [] as any[], seccion: [] as any[], ref: [] as any[], cn: [] as any[], ean: [] as any[], nombre: [] as any[],
                   pvl: [] as any[], pvpr: [] as any[], iva: [] as any[], boni: [] as any[], nn: [] as any[] };
    lineas.forEach((l, i) => {
      const boni = txt(l.bonificacion, 120);
      // «1+1», «3+3 + TESTER», «6+6+EXPO»: lo mismo + lo mismo -> se factura a PVP (regla de Fernando).
      const m = boni ? boni.replace(/\s/g, '').match(/^(\d+)\+(\d+)/) : null;
      cols.orden.push(i + 1); cols.seccion.push(txt(l.seccion, 120)); cols.ref.push(txt(l.ref_lab, 40));
      cols.cn.push(txt(l.cn, 20)); cols.ean.push(txt(l.ean, 20)); cols.nombre.push(txt(l.nombre, 255));
      cols.pvl.push(num(l.pvl)); cols.pvpr.push(num(l.pvpr)); cols.iva.push(num(l.iva)); cols.boni.push(boni);
      cols.nn.push(!!(m && m[1] === m[2]));
    });
    await client.query(
      `INSERT INTO tarifa_lab_linea (tarifa_id, orden, seccion, ref_lab, cn, ean, nombre, pvl, pvpr, iva, bonificacion, n_mas_n)
       SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
                                $8::numeric[], $9::numeric[], $10::numeric[], $11::text[], $12::boolean[])`,
      [id, cols.orden, cols.seccion, cols.ref, cols.cn, cols.ean, cols.nombre, cols.pvl, cols.pvpr, cols.iva, cols.boni, cols.nn]);
    const cruce = await _tarifaCruzar(client, id);
    await client.query('COMMIT');
    res.json({ success: true, id, lineas: lineas.length, cruce });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: (e as Error).message });
  } finally { client.release(); }
});

// Lista de tarifas activas con el control: cuantas lineas ya tiene la oficina en Sage.
app.get('/api/admin/tarifas', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `WITH x AS (${SQL_TARIFA_LINEAS} WHERE t.activa)
       SELECT t.id, t.nombre, t.vigencia, t.fichero, t.cargada_at, t.codigo_proveedor,
              ${SQL_NOMBRE_PROVEEDOR('t.codigo_proveedor')} AS proveedor,
              COUNT(x.id)::int AS lineas,
              COUNT(*) FILTER (WHERE x.estado = 'no_sage')::int   AS no_sage,
              COUNT(*) FILTER (WHERE x.estado = 'inactivo')::int  AS inactivo,
              COUNT(*) FILTER (WHERE x.estado = 'igual')::int     AS igual,
              COUNT(*) FILTER (WHERE x.estado = 'cambiado')::int  AS cambiado,
              COUNT(*) FILTER (WHERE x.estado = 'pendiente')::int AS pendiente
         FROM tarifa_lab t LEFT JOIN x ON x.tarifa_id = t.id
        WHERE t.activa
        GROUP BY t.id ORDER BY t.cargada_at DESC`);
    res.json({ success: true, tarifas: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Volver a emparejar una tarifa con Sage (tras dar de alta articulos o corregir el cruce).
app.post('/api/admin/tarifas/:id/recruzar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (!id) return res.status(400).json({ success: false, error: 'id no valido' });
    res.json({ success: true, cruce: await _tarifaCruzar(pool, id) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Detalle de una tarifa, linea a linea, con el precio de Sage al lado.
app.get('/api/admin/tarifas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (!id) return res.status(400).json({ success: false, error: 'id no valido' });
    const r = await pool.query(`${SQL_TARIFA_LINEAS} WHERE l.tarifa_id = $1 ORDER BY l.orden`, [id]);
    res.json({ success: true, lineas: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// FICHA DE BONIFICACIONES (v344, 3-dic-2026) — ver tabla bonif_grupo
// ============================================================================
function _bonifLimpiar(b: any) {
  const ambito = b?.ambito === 'combinable' ? 'combinable' : 'referencia';
  const contexto = b?.contexto === 'lote' ? 'lote' : 'suelto';
  const escalones = (Array.isArray(b?.escalones) ? b.escalones : [])
    .map((e: any) => {
      const uds = parseInt(e?.uds, 10);
      if (!(uds > 0)) return null;
      if (e?.regalo != null && e.regalo !== '') {
        const regalo = parseInt(e.regalo, 10);
        return regalo > 0 ? { uds, regalo } : null;
      }
      const dto = Number(String(e?.dto ?? '').replace(',', '.'));
      return dto > 0 && dto < 100 ? { uds, dto: Math.round(dto * 100) / 100 } : null;
    })
    .filter(Boolean)
    .sort((a: any, b2: any) => a.uds - b2.uds);
  const vistos = new Set<string>();
  const cns = (Array.isArray(b?.cns) ? b.cns : [])
    .map((c: any) => ({
      cn: String(c?.cn ?? '').replace(/\D/g, '').slice(0, 20),
      sin_bonificacion: !!c?.sin_bonificacion,
      pedido_minimo: parseInt(c?.pedido_minimo, 10) > 0 ? parseInt(c.pedido_minimo, 10) : null,
    }))
    .filter((c: any) => c.cn && !vistos.has(c.cn) && vistos.add(c.cn));
  return {
    codigo_proveedor: String(b?.codigo_proveedor ?? '').trim().slice(0, 50) || null,
    nombre: String(b?.nombre ?? '').trim().slice(0, 160),
    ambito, contexto, escalones, cns,
    texto_oferta: String(b?.texto_oferta ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || null,
    notas: String(b?.notas ?? '').trim().slice(0, 2000) || null,
    lamina_ref: String(b?.lamina_ref ?? '').trim().slice(0, 60) || null,
    orden: parseInt(b?.orden, 10) || 0,
  };
}

async function _bonifGuardar(id: number | null, b: any, quien: string) {
  const g = _bonifLimpiar(b);
  if (!g.nombre) throw new Error('Falta el nombre del grupo');
  if (!g.cns.length) throw new Error('El grupo no tiene ningún código nacional');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let gid = id;
    if (gid) {
      // Al cambiar algo, la revision se pierde: hay que volver a darle el visto bueno.
      const u = await client.query(
        `UPDATE bonif_grupo SET codigo_proveedor=$2, nombre=$3, ambito=$4, contexto=$5, escalones=$6::jsonb, notas=$7,
                lamina_ref=$8, orden=$9, updated_at=NOW(), updated_por=$10, revisado_at=NULL, revisado_por=NULL, texto_oferta=$11
          WHERE id=$1 AND activo RETURNING id`,
        [gid, g.codigo_proveedor, g.nombre, g.ambito, g.contexto, JSON.stringify(g.escalones), g.notas, g.lamina_ref, g.orden, quien, g.texto_oferta]);
      if (!u.rowCount) throw new Error('Ese grupo no existe');
      await client.query(`DELETE FROM bonif_cn WHERE grupo_id=$1`, [gid]);
    } else {
      const r = await client.query(
        `INSERT INTO bonif_grupo (codigo_proveedor, nombre, ambito, contexto, escalones, notas, lamina_ref, orden, updated_por, texto_oferta)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10) RETURNING id`,
        [g.codigo_proveedor, g.nombre, g.ambito, g.contexto, JSON.stringify(g.escalones), g.notas, g.lamina_ref, g.orden, quien, g.texto_oferta]);
      gid = r.rows[0].id;
    }
    for (const c of g.cns) {
      await client.query(`INSERT INTO bonif_cn (grupo_id, cn, sin_bonificacion, pedido_minimo) VALUES ($1,$2,$3,$4)`,
        [gid, c.cn, c.sin_bonificacion, c.pedido_minimo]);
    }
    await client.query('COMMIT');
    return gid;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

const _quien = (req: AuthRequest) => String(req.user?.name || req.user?.email || req.user?.id || '').slice(0, 100);

app.get('/api/admin/bonificaciones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const prov = String(req.query.proveedor || '').trim();
    const g = await pool.query(
      `SELECT g.* FROM bonif_grupo g WHERE g.activo AND ($1 = '' OR g.codigo_proveedor = $1)
        ORDER BY g.orden, g.id`, [prov]);
    const ids = g.rows.map(x => x.id);
    // El CN de la lamina es de 6 cifras, pero en Sage puede estar con el de 7 (con digito de
    // control) y el de 6 ser OTRO articulo: se busca primero el de 7 (ver _tarifaCruzar).
    const c: { rows: any[] } = ids.length ? await pool.query(
      `SELECT b.grupo_id, b.cn, b.sin_bonificacion, b.pedido_minimo FROM bonif_cn b
        WHERE b.grupo_id = ANY($1::int[]) ORDER BY b.grupo_id, b.cn`, [ids]) : { rows: [] };
    const buscar = new Set<string>();
    for (const r of c.rows) { buscar.add(r.cn); const c7 = cnConControl(r.cn); if (c7) buscar.add(c7); }
    const prods = buscar.size ? (await pool.query(
      `SELECT DISTINCT ON (codigo) codigo, nombre, precio_pvf_1 AS pvl, iva_group, activo, es_baja FROM products
        WHERE tipo = 'sage' AND codigo = ANY($1::text[]) ORDER BY codigo, activo DESC`, [Array.from(buscar)])).rows : [];
    const pc = new Map<string, any>(prods.map((p: any) => [String(p.codigo), p]));
    for (const r of c.rows) {
      const c7 = cnConControl(r.cn);
      const p = (c7 && pc.get(c7)) || pc.get(r.cn) || null;
      Object.assign(r, { nombre: p?.nombre ?? null, pvl: p?.pvl ?? null, iva_group: p?.iva_group ?? null,
                         activo: p?.activo ?? null, es_baja: p?.es_baja ?? null, sage_codigo: p?.codigo ?? null });
    }
    const porGrupo = new Map<number, any[]>();
    for (const r of c.rows) { if (!porGrupo.has(r.grupo_id)) porGrupo.set(r.grupo_id, []); porGrupo.get(r.grupo_id)!.push(r); }
    const provs = await pool.query(
      `SELECT g.codigo_proveedor, ${SQL_NOMBRE_PROVEEDOR('g.codigo_proveedor')} AS nombre, COUNT(*)::int AS grupos
         FROM bonif_grupo g WHERE g.activo AND g.codigo_proveedor IS NOT NULL GROUP BY 1 ORDER BY 2`);
    res.json({ success: true, proveedores: provs.rows,
               grupos: g.rows.map(x => ({ ...x, cns: porGrupo.get(x.id) || [] })) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/admin/bonificaciones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try { res.json({ success: true, id: await _bonifGuardar(null, req.body, _quien(req)) }); }
  catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

app.put('/api/admin/bonificaciones/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try { res.json({ success: true, id: await _bonifGuardar(parseInt(String(req.params.id), 10) || 0, req.body, _quien(req)) }); }
  catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// Quitar = desactivar (no se borra: queda el historico).
app.delete('/api/admin/bonificaciones/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    await pool.query(`UPDATE bonif_grupo SET activo=FALSE, updated_at=NOW(), updated_por=$2 WHERE id=$1`,
      [parseInt(String(req.params.id), 10) || 0, _quien(req)]);
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// Visto bueno: «la etiqueta se revisa una vez y se graba».
app.post('/api/admin/bonificaciones/:id/revisado', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const ok = req.body?.revisado !== false;
    await pool.query(`UPDATE bonif_grupo SET revisado_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
                             revisado_por = CASE WHEN $2 THEN $3 ELSE NULL END WHERE id=$1 AND activo`,
      [parseInt(String(req.params.id), 10) || 0, ok, _quien(req)]);
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// ----- POST /api/sync/sage/clients -----
app.post('/api/sync/sage/clients', async (req: Request, res: Response) => {
  if (!verificarSageApiKey(req, res)) return;
  const t0 = Date.now();
  const batchId = req.body?.batch_id ? String(req.body.batch_id) : null;
  const generatedAt = req.body?.generated_at ? new Date(req.body.generated_at) : null;
  const clientes = Array.isArray(req.body?.clients) ? req.body.clients : [];
  const esIncremental = Boolean(req.body?.incremental);
  if (clientes.length === 0 && !esIncremental) {
    res.status(400).json({ success: false, error: 'Body debe incluir clients: array' });
    return;
  }
  const contadores = { recibidos: clientes.length, actualizados: 0, nuevos: 0, sin_cambios: 0, marcados_inactivos: 0 };
  const codigosVistos: string[] = [];
  try {
    for (const c of clientes) {
      const codigo = String(c.codigo_sage || c.codigo || '').trim();
      if (!codigo) continue;
      codigosVistos.push(codigo);
      const razonSocial = String(c.razon_social || '').trim();
      const esBaja = /^BAJA[-\s]/i.test(razonSocial);
      const bajaEmpresa = Boolean(c.baja_empresa);
      const isActive = !esBaja && !bajaEmpresa;
      const r = await pool.query(
        `INSERT INTO clients (sage_code, razon_social, nombre_comercial, cif,
           provincia, codigo_provincia, tarifa_precio,
           email, email_alternativo, fecha_alta_sage, lsys_fecha_grabacion,
           es_baja, baja_empresa_lc, is_active,
           synced_from_sage_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, NOW(), NOW())
         ON CONFLICT (sage_code) DO UPDATE SET
           razon_social = EXCLUDED.razon_social,
           nombre_comercial = EXCLUDED.nombre_comercial,
           cif = COALESCE(EXCLUDED.cif, clients.cif),
           provincia = COALESCE(EXCLUDED.provincia, clients.provincia),
           codigo_provincia = COALESCE(EXCLUDED.codigo_provincia, clients.codigo_provincia),
           tarifa_precio = EXCLUDED.tarifa_precio,
           email = COALESCE(EXCLUDED.email, clients.email),
           email_alternativo = COALESCE(EXCLUDED.email_alternativo, clients.email_alternativo),
           fecha_alta_sage = COALESCE(EXCLUDED.fecha_alta_sage, clients.fecha_alta_sage),
           lsys_fecha_grabacion = COALESCE(EXCLUDED.lsys_fecha_grabacion, clients.lsys_fecha_grabacion),
           es_baja = EXCLUDED.es_baja,
           baja_empresa_lc = EXCLUDED.baja_empresa_lc,
           is_active = EXCLUDED.is_active,
           synced_from_sage_at = NOW(),
           updated_at = NOW()
         RETURNING (xmax = 0) AS was_insert`,
        [codigo, razonSocial, c.nombre_comercial || null, c.cif_dni || null,
         c.provincia || null, c.codigo_provincia || null,
         c.tarifa_precio != null ? Number(c.tarifa_precio) : null,
         c.email_1 || null, c.email_2 || null,
         c.fecha_alta || null,
         c.lsys_fecha_grabacion ? new Date(c.lsys_fecha_grabacion) : null,
         esBaja, bajaEmpresa, isActive]
      );
      if (r.rows[0]?.was_insert) contadores.nuevos++;
      else contadores.actualizados++;
    }
    // Solo marcar inactivos si NO es incremental (en incremental faltan muchos por diseño)
    if (!esIncremental && codigosVistos.length > 0) {
      const inact = await pool.query(
        `UPDATE clients SET is_active = FALSE, updated_at = NOW()
         WHERE sage_code IS NOT NULL AND is_active = TRUE AND sage_code <> ALL($1::text[])
         RETURNING id`,
        [codigosVistos]
      );
      contadores.marcados_inactivos = inact.rowCount || 0;
    }
    const duracion = Date.now() - t0;
    await registrarBatchSync('clients', batchId, generatedAt, contadores, duracion, null);
    res.json({ success: true, ...contadores, incremental: esIncremental, duracion_ms: duracion });
  } catch (e: any) {
    const duracion = Date.now() - t0;
    await registrarBatchSync('clients', batchId, generatedAt, contadores, duracion, e.message);
    res.status(500).json({ success: false, error: e.message, ...contadores });
  }
});

// ----- POST /api/sync/sage/stock -----
// Recibe solo los articulos con stock > 0 (~2850 filas). Los que no vengan se ponen a 0.
app.post('/api/sync/sage/stock', async (req: Request, res: Response) => {
  if (!verificarSageApiKey(req, res)) return;
  const t0 = Date.now();
  const batchId = req.body?.batch_id ? String(req.body.batch_id) : null;
  const generatedAt = req.body?.generated_at ? new Date(req.body.generated_at) : null;
  const items = Array.isArray(req.body?.stock) ? req.body.stock : [];
  const contadores = { recibidos: items.length, actualizados: 0, nuevos: 0, sin_cambios: 0, marcados_inactivos: 0 };
  const codigosVistos: string[] = [];
  try {
    for (const s of items) {
      const codigo = String(s.codigo_sage || s.codigo || '').trim();
      if (!codigo) continue;
      codigosVistos.push(codigo);
      const r = await pool.query(
        `INSERT INTO product_stock (codigo_sage, unidades, valor_almacen, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (codigo_sage) DO UPDATE SET
           unidades = EXCLUDED.unidades,
           valor_almacen = EXCLUDED.valor_almacen,
           updated_at = NOW()
         RETURNING (xmax = 0) AS was_insert`,
        [codigo, Number(s.unidades) || 0, Number(s.valor_almacen) || 0]
      );
      if (r.rows[0]?.was_insert) contadores.nuevos++;
      else contadores.actualizados++;
    }
    // Poner a 0 los que YA no vienen (dejaron de tener stock)
    const zeroR = await pool.query(
      `UPDATE product_stock SET unidades = 0, valor_almacen = 0, updated_at = NOW()
       WHERE unidades > 0 AND codigo_sage <> ALL($1::text[])
       RETURNING codigo_sage`,
      [codigosVistos]
    );
    contadores.marcados_inactivos = zeroR.rowCount || 0;
    const duracion = Date.now() - t0;
    await registrarBatchSync('stock', batchId, generatedAt, contadores, duracion, null);
    res.json({ success: true, ...contadores, puestos_a_cero: contadores.marcados_inactivos, duracion_ms: duracion });
  } catch (e: any) {
    const duracion = Date.now() - t0;
    await registrarBatchSync('stock', batchId, generatedAt, contadores, duracion, e.message);
    res.status(500).json({ success: false, error: e.message, ...contadores });
  }
});

// Endpoint para consultar stock actual de un articulo desde la app admin/comercial
app.get('/api/sync/stock/:codigo', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const codigo = String(req.params.codigo || '').trim();
    if (!codigo) { res.status(400).json({ success: false, error: 'codigo requerido' }); return; }
    const r = await pool.query(
      `SELECT codigo_sage, unidades, valor_almacen, updated_at FROM product_stock WHERE codigo_sage = $1`,
      [codigo]
    );
    if (r.rows.length === 0) {
      res.json({ success: true, stock: null, mensaje: 'sin registro (probablemente stock 0)' });
      return;
    }
    res.json({ success: true, stock: r.rows[0] });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Historial de batches de sincronizacion
app.get('/api/admin/sync-batches', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT id, tipo, batch_id, generated_at, received_at,
              num_recibidos, num_actualizados, num_nuevos, num_sin_cambios,
              num_marcados_inactivos, duracion_ms, error
       FROM sync_batches ORDER BY received_at DESC LIMIT 100`
    );
    // Ultimo por tipo para tarjetas resumen
    const ultimoR = await pool.query(
      `SELECT DISTINCT ON (tipo) tipo, received_at, num_recibidos, num_actualizados,
              num_nuevos, num_marcados_inactivos, error
       FROM sync_batches ORDER BY tipo, received_at DESC`
    );
    res.json({ success: true, batches: r.rows, ultimo_por_tipo: ultimoR.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/admin/mega-test', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  const cred = debugCredenciales();
  try {
    const t0 = Date.now();
    const storage = await getMegaStorage();
    const loginMs = Date.now() - t0;
    const rootHijos = (storage.root.children || []).length;
    // Buscar/crear estructura raiz de nuestro backup
    const rootCP = await ensureFolder(storage.root, ROOT_FOLDER);
    await ensureFolder(rootCP, COMERCIALES_FOLDER);
    await ensureFolder(rootCP, GENERAL_FOLDER);
    res.json({
      success: true,
      login_ms: loginMs,
      credenciales: cred,
      root_folders_en_mega: rootHijos,
      backup_root_creado: '/' + ROOT_FOLDER,
      estructura_lista: true
    });
  } catch (e: any) {
    res.status(500).json({
      success: false,
      error: e.message,
      credenciales_diagnostico: cred,
      hint: 'Verifica MEGA_EMAIL y MEGA_PASSWORD en Railway env vars'
    });
  }
});

// ============================================================================
// PRECIOS DINÁMICOS — FASE 0: config (nº tarifas) + resolución "precio de hoy" +
// gestión de cambios programados. Sin UI todavía; base para las fases siguientes.
// ============================================================================
async function numTarifasConfig(): Promise<number> {
  try {
    const r = await pool.query(`SELECT valor FROM app_config WHERE clave='num_tarifas'`);
    const n = parseInt(r.rows[0]?.valor || '1', 10);
    return (Number.isInteger(n) && n >= 1 && n <= 3) ? n : 1; // por ahora máx 3 (columnas _1/2/3)
  } catch { return 1; }
}

// Horas que dura la sesion antes de volver a pedir la contrasena. Lo fija el admin.
// Rango 1..720 (30 dias): por debajo de 1h es inusable y por encima de un mes deja
// de tener sentido como medida de seguridad.
async function sesionHorasConfig(): Promise<number> {
  try {
    const r = await pool.query(`SELECT valor FROM app_config WHERE clave='sesion_horas'`);
    const n = parseInt(r.rows[0]?.valor || '168', 10);
    return (Number.isInteger(n) && n >= 1 && n <= 720) ? n : 168;
  } catch { return 168; }
}

// INTERRUPTOR MAESTRO de precios dinámicos. Si se apaga, las láminas se ven y se
// exportan TAL CUAL (como siempre): no se reescribe ningún precio ni se pinta la capa
// en vivo. Los recuadros NO se borran: siguen ahí para cuando se vuelva a encender.
// Por defecto ENCENDIDO (no cambia el comportamiento actual).
async function preciosDinamicosActivo(): Promise<boolean> {
  try {
    const r = await pool.query(`SELECT valor FROM app_config WHERE clave='precios_dinamicos_activo'`);
    return (r.rows[0]?.valor ?? '1') !== '0';
  } catch { return true; }
}

// Fuentes instaladas en el servidor válidas para reescribir precios (deben existir en el
// build: ver nixpacks fonts-liberation). Liberation Sans = métricas de Arial.
const FUENTES_SERVIDOR = ['Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'DejaVu Sans', 'DejaVu Serif'];
// Config de render de precios reescritos: fuente (config una vez) + factor de tamaño fino.
async function configPreciosRender(): Promise<{ fuente: string; tamFactor: number }> {
  try {
    const r = await pool.query(`SELECT clave, valor FROM app_config WHERE clave IN ('precio_fuente','precio_tam_factor')`);
    const m: any = {}; r.rows.forEach((x: any) => { m[x.clave] = x.valor; });
    const fuente = FUENTES_SERVIDOR.includes(m.precio_fuente) ? m.precio_fuente : 'Liberation Sans';
    const tf = parseFloat(m.precio_tam_factor || '1');
    const tamFactor = (Number.isFinite(tf) && tf >= 0.5 && tf <= 2) ? tf : 1;
    return { fuente, tamFactor };
  } catch { return { fuente: 'Liberation Sans', tamFactor: 1 }; }
}

// Precio VIGENTE HOY de un producto para una tarifa: primero un cambio programado con
// fecha <= hoy (el más reciente); si no hay, el precio base de products (columna _N).
async function precioVigenteHoy(productId: number, tarifa: number): Promise<{ pvf: number | null; pvpr: number | null; fuente: string; fecha: string | null }> {
  const prog = await pool.query(
    `SELECT pvf, pvpr, fecha_vigencia FROM precio_programado
      WHERE product_id=$1 AND tarifa=$2 AND fecha_vigencia <= CURRENT_DATE
      ORDER BY fecha_vigencia DESC, id DESC LIMIT 1`, [productId, tarifa]);
  if (prog.rows.length) {
    return { pvf: prog.rows[0].pvf, pvpr: prog.rows[0].pvpr, fuente: 'programado', fecha: prog.rows[0].fecha_vigencia };
  }
  const col = (tarifa >= 1 && tarifa <= 3) ? tarifa : 1;
  // Fallback legacy: precio_pvf (farmacia) y precio_pvp (público). OJO: NO existe columna
  // 'precio_pvpr' sin sufijo; la pública histórica es precio_pvp.
  const base = await pool.query(
    `SELECT precio_pvf_${col} AS pvf, precio_pvpr_${col} AS pvpr, precio_pvf AS pvf_legacy, precio_pvp AS pvpr_legacy FROM products WHERE id=$1`, [productId]);
  if (!base.rows.length) return { pvf: null, pvpr: null, fuente: 'no-existe', fecha: null };
  const b = base.rows[0];
  return { pvf: b.pvf ?? b.pvf_legacy ?? null, pvpr: b.pvpr ?? b.pvpr_legacy ?? null, fuente: 'base', fecha: null };
}

// GET config global (num_tarifas)
app.get('/api/config', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT clave, valor FROM app_config`);
    const cfg: any = {}; r.rows.forEach((x: any) => { cfg[x.clave] = x.valor; });
    res.json({
      success: true, config: cfg,
      num_tarifas: await numTarifasConfig(),
      precios_dinamicos_activo: await preciosDinamicosActivo()
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// PUT config (admin real) — por ahora num_tarifas (1..3)
app.put('/api/config', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    if (req.body.num_tarifas !== undefined) {
      const n = parseInt(String(req.body.num_tarifas), 10);
      if (!Number.isInteger(n) || n < 1 || n > 3) { res.status(400).json({ success: false, error: 'num_tarifas debe ser 1..3 por ahora' }); return; }
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('num_tarifas',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [String(n)]);
    }
    // A partir de cuántos días se considera "atascado" y se recuerda a administración.
    if (req.body.coordinacion_dias_aviso !== undefined) {
      const d = parseInt(String(req.body.coordinacion_dias_aviso), 10);
      if (!Number.isInteger(d) || d < 1 || d > 90) { res.status(400).json({ success: false, error: 'Los días deben estar entre 1 y 90' }); return; }
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('coordinacion_dias_aviso',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [String(d)]);
    }
    // Duración de la sesión (horas). Solo afecta a los inicios de sesión NUEVOS:
    // los tokens ya repartidos conservan la caducidad con la que se firmaron.
    if (req.body.sesion_horas !== undefined) {
      const h = parseInt(String(req.body.sesion_horas), 10);
      if (!Number.isInteger(h) || h < 1 || h > 720) { res.status(400).json({ success: false, error: 'sesion_horas debe ser 1..720 (máx. 30 días)' }); return; }
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('sesion_horas',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [String(h)]);
    }
    // Interruptor maestro de precios dinámicos (volver a la lámina original al instante).
    if (req.body.precios_dinamicos_activo !== undefined) {
      const v = (req.body.precios_dinamicos_activo === false || req.body.precios_dinamicos_activo === '0' || req.body.precios_dinamicos_activo === 0) ? '0' : '1';
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('precios_dinamicos_activo',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [v]);
    }
    // F5 remate: fuente para reescribir precios (config una vez) + factor de tamaño.
    if (req.body.precio_fuente !== undefined) {
      const f = FUENTES_SERVIDOR.includes(String(req.body.precio_fuente)) ? String(req.body.precio_fuente) : 'Liberation Sans';
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('precio_fuente',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [f]);
    }
    if (req.body.precio_tam_factor !== undefined) {
      const tf = parseFloat(String(req.body.precio_tam_factor));
      if (!Number.isFinite(tf) || tf < 0.5 || tf > 2) { res.status(400).json({ success: false, error: 'precio_tam_factor debe ser 0.5..2' }); return; }
      await pool.query(`INSERT INTO app_config (clave, valor, updated_at) VALUES ('precio_tam_factor',$1,NOW())
        ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor, updated_at=NOW()`, [String(tf)]);
    }
    res.json({ success: true, num_tarifas: await numTarifasConfig(), ...(await configPreciosRender()) });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// GET precio vigente hoy de un producto (+ si hay un cambio pendiente futuro)
app.get('/api/precios/vigente', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const productId = Number(req.query.product_id);
    const tarifa = Number(req.query.tarifa) || 1;
    if (!Number.isInteger(productId) || productId <= 0) { res.status(400).json({ success: false, error: 'product_id inválido' }); return; }
    const hoy = await precioVigenteHoy(productId, tarifa);
    const pend = await pool.query(
      `SELECT pvf, pvpr, fecha_vigencia FROM precio_programado
        WHERE product_id=$1 AND tarifa=$2 AND fecha_vigencia > CURRENT_DATE
        ORDER BY fecha_vigencia ASC, id ASC LIMIT 1`, [productId, tarifa]);
    res.json({ success: true, tarifa, hoy, pendiente: pend.rows[0] || null });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// POST precios vigentes HOY de VARIOS productos de una vez (para pintar la lámina).
// Body: { product_ids:[...], tarifa? }. Devuelve mapa product_id -> {pvf,pvpr,fuente,pendiente}.
app.post('/api/precios/vigentes', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const rawIds: number[] = Array.isArray(req.body.product_ids)
      ? req.body.product_ids.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)
      : [];
    const ids: number[] = Array.from(new Set<number>(rawIds)).slice(0, 300);
    const tarifa = Number(req.body.tarifa) || 1;
    const precios: any = {};
    if (!ids.length) { res.json({ success: true, precios }); return; }
    // Cambios programados YA vigentes (uno por producto, el más reciente)
    const prog = await pool.query(
      `SELECT DISTINCT ON (product_id) product_id, pvf, pvpr, fecha_vigencia
         FROM precio_programado
        WHERE product_id = ANY($1::int[]) AND tarifa=$2 AND fecha_vigencia <= CURRENT_DATE
        ORDER BY product_id, fecha_vigencia DESC, id DESC`, [ids, tarifa]);
    const progMap: any = {}; prog.rows.forEach((r: any) => { progMap[r.product_id] = r; });
    // Precio base de products
    const col = (tarifa >= 1 && tarifa <= 3) ? tarifa : 1;
    const base = await pool.query(
      `SELECT id, precio_pvf_${col} AS pvf, precio_pvpr_${col} AS pvpr, precio_pvf AS pvf_l, precio_pvp AS pvpr_l
         FROM products WHERE id = ANY($1::int[])`, [ids]);
    const baseMap: any = {}; base.rows.forEach((r: any) => { baseMap[r.id] = r; });
    // Cambios PENDIENTES (futuro) — uno por producto, el más próximo
    const pend = await pool.query(
      `SELECT DISTINCT ON (product_id) product_id, pvf, pvpr, fecha_vigencia
         FROM precio_programado
        WHERE product_id = ANY($1::int[]) AND tarifa=$2 AND fecha_vigencia > CURRENT_DATE
        ORDER BY product_id, fecha_vigencia ASC, id ASC`, [ids, tarifa]);
    const pendMap: any = {}; pend.rows.forEach((r: any) => { pendMap[r.product_id] = r; });
    for (const id of ids) {
      const p = progMap[id]; const b = baseMap[id];
      let pvf: any = null, pvpr: any = null, fuente = 'no-existe';
      if (p) { pvf = p.pvf; pvpr = p.pvpr; fuente = 'programado'; }
      else if (b) { pvf = b.pvf ?? b.pvf_l ?? null; pvpr = b.pvpr ?? b.pvpr_l ?? null; fuente = 'base'; }
      precios[id] = { pvf, pvpr, fuente, pendiente: pendMap[id] ? { pvf: pendMap[id].pvf, pvpr: pendMap[id].pvpr, fecha: pendMap[id].fecha_vigencia } : null };
    }
    res.json({ success: true, precios });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// GET lista de cambios programados (admin real)
app.get('/api/precios/programados', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const cond: string[] = []; const vals: any[] = []; let i = 1;
    if (req.query.lote) { cond.push(`pp.lote=$${i++}`); vals.push(String(req.query.lote)); }
    if (req.query.product_id) { cond.push(`pp.product_id=$${i++}`); vals.push(Number(req.query.product_id)); }
    if (req.query.pendientes === 'true') cond.push(`pp.fecha_vigencia > CURRENT_DATE`);
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const r = await pool.query(
      `SELECT pp.*, p.codigo, p.nombre FROM precio_programado pp JOIN products p ON p.id=pp.product_id
       ${where} ORDER BY pp.fecha_vigencia DESC, pp.id DESC LIMIT 500`, vals);
    res.json({ success: true, programados: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// POST programar cambio(s) de precio (admin real). Body: {fecha_vigencia, grupo?, lote?, items:[{product_id,tarifa,pvf,pvpr}]} o un item suelto.
app.post('/api/precios/programar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [req.body];
    const fechaBase = String(req.body.fecha_vigencia || (items[0] && items[0].fecha_vigencia) || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaBase)) { res.status(400).json({ success: false, error: 'fecha_vigencia (YYYY-MM-DD) obligatoria' }); return; }
    const grupo = req.body.grupo ? String(req.body.grupo).slice(0, 80) : null;
    const lote = req.body.lote ? String(req.body.lote).slice(0, 80) : null;
    const uid = req.user?.id || null;
    const creados: number[] = [];
    for (const it of items) {
      const pid = Number(it.product_id); const tarifa = Number(it.tarifa) || 1;
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const pvf = (it.pvf != null && it.pvf !== '') ? Number(it.pvf) : null;
      const pvpr = (it.pvpr != null && it.pvpr !== '') ? Number(it.pvpr) : null;
      const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(it.fecha_vigencia || '').slice(0, 10)) ? String(it.fecha_vigencia).slice(0, 10) : fechaBase;
      const r = await pool.query(
        `INSERT INTO precio_programado (product_id, tarifa, pvf, pvpr, fecha_vigencia, grupo, lote, creado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [pid, tarifa, pvf, pvpr, fecha, grupo, lote, uid]);
      creados.push(r.rows[0].id);
    }
    res.status(201).json({ success: true, creados });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// DELETE un cambio programado (admin real)
app.delete('/api/precios/programado/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`DELETE FROM precio_programado WHERE id=$1 RETURNING id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// F3 RECUADROS DE PRECIO (tapar y reescribir) — CRUD + muestreo + deteccion IA
// ============================================================================

// GET recuadros de una lamina (los ve el visor comercial y el editor admin).
app.get('/api/sheets/:sheetId/recuadros', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const r = await pool.query(
      `SELECT r.*, p.codigo AS producto_codigo, p.nombre AS producto_nombre
         FROM lamina_recuadro r LEFT JOIN products p ON p.id = r.product_id
        WHERE r.sheet_id = $1 ORDER BY r.id`, [sheetId]);
    res.json({ success: true, recuadros: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Campos editables de un recuadro (whitelist) — helper compartido create/update.
function _recuadroCampos(body: any): { cols: string[]; vals: any[] } {
  const cols: string[] = []; const vals: any[] = [];
  const num = (v: any) => (v == null || v === '') ? null : Number(v);
  const push = (c: string, v: any) => { if (v !== undefined) { cols.push(c); vals.push(v); } };
  push('zone_id', body.zone_id === undefined ? undefined : (body.zone_id ? Number(body.zone_id) : null));
  push('product_id', body.product_id === undefined ? undefined : (body.product_id ? Number(body.product_id) : null));
  if (body.campo !== undefined) push('campo', ['pvf', 'pvpr', 'oferta'].includes(String(body.campo)) ? String(body.campo) : 'pvf');
  ['x', 'y', 'ancho', 'alto', 'tam_rel'].forEach(k => { if (body[k] !== undefined) push(k, num(body[k])); });
  if (body.color_fondo !== undefined) push('color_fondo', String(body.color_fondo).slice(0, 24));
  if (body.color_texto !== undefined) push('color_texto', String(body.color_texto).slice(0, 24));
  if (body.alinear !== undefined) push('alinear', ['left', 'center', 'right'].includes(String(body.alinear)) ? String(body.alinear) : 'left');
  if (body.fuente !== undefined) push('fuente', body.fuente ? String(body.fuente).slice(0, 80) : null);
  if (body.negrita !== undefined) push('negrita', !!body.negrita);
  if (body.prefijo !== undefined) push('prefijo', String(body.prefijo).slice(0, 24));
  if (body.sufijo !== undefined) push('sufijo', String(body.sufijo).slice(0, 8));
  if (body.decimales !== undefined) push('decimales', Math.max(0, Math.min(3, parseInt(String(body.decimales), 10) || 2)));
  if (body.sep_decimal !== undefined) push('sep_decimal', body.sep_decimal === '.' ? '.' : ',');
  if (body.activo !== undefined) push('activo', !!body.activo);
  if (body.revisar !== undefined) push('revisar', !!body.revisar);
  return { cols, vals };
}

// POST crear recuadro (admin real).
app.post('/api/sheets/:sheetId/recuadros', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const b = req.body || {};
    if ([b.x, b.y, b.ancho, b.alto].some((v: any) => typeof Number(v) !== 'number' || !Number.isFinite(Number(v)))) {
      res.status(400).json({ success: false, error: 'x/y/ancho/alto obligatorios (%)' }); return;
    }
    const { cols, vals } = _recuadroCampos({ ...b, origen: undefined });
    const allCols = ['sheet_id', 'origen', ...cols];
    const allVals = [sheetId, b.origen === 'ia' ? 'ia' : 'manual', ...vals];
    const ph = allVals.map((_, i) => '$' + (i + 1)).join(',');
    const r = await pool.query(
      `INSERT INTO lamina_recuadro (${allCols.join(',')}) VALUES (${ph}) RETURNING *`, allVals);
    logSheetChangeAgrupado('updated_precios', sheetId, { id: req.user?.id, name: req.user?.name }, 'cuadro de precio añadido');
    res.json({ success: true, recuadro: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// PUT actualizar recuadro (admin real).
app.put('/api/recuadros/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { cols, vals } = _recuadroCampos(req.body || {});
    if (!cols.length) { res.status(400).json({ success: false, error: 'nada que actualizar' }); return; }
    const sets = cols.map((c, i) => `${c} = $${i + 1}`);
    sets.push('updated_at = NOW()');
    vals.push(id);
    const r = await pool.query(
      `UPDATE lamina_recuadro SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    logSheetChangeAgrupado('updated_precios', r.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'cuadro de precio editado');
    res.json({ success: true, recuadro: r.rows[0] });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// DELETE TODOS los recuadros de una lamina de golpe (admin real). Mismo patron que el
// borrado masivo de zonas: si la deteccion IA no convence, se limpia y se empieza de cero
// sin ir uno por uno. ?solo_ia=true borra solo los de la IA y respeta los hechos a mano.
app.delete('/api/sheets/:id/recuadros', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.id);
    const soloIA = String(req.query.solo_ia || '') === 'true';
    const r = soloIA
      ? await pool.query(`DELETE FROM lamina_recuadro WHERE sheet_id=$1 AND origen='ia'`, [sheetId])
      : await pool.query(`DELETE FROM lamina_recuadro WHERE sheet_id=$1`, [sheetId]);
    if (r.rowCount) logSheetChangeAgrupado('updated_precios', sheetId, { id: req.user?.id, name: req.user?.name }, 'borrados los cuadros de precio (' + r.rowCount + ')');
    res.json({ success: true, borrados: r.rowCount || 0 });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// INFORME de precios dinamicos de un catalogo: clasifica cada lamina para saber cuales
// hay que revisar/actualizar a mano (no se actualizaron solas, precios anomalos, sin precio).
app.get('/api/catalogs/:id/informe-precios', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catId = Number(req.params.id);
    const sheets = (await pool.query(
      `SELECT id, orden, titulo, precios_excluida FROM sheets
        WHERE catalog_id=$1 AND (oculta IS NULL OR oculta=FALSE) ORDER BY orden, id`, [catId])).rows;
    if (!sheets.length) { res.json({ success: true, informe: { pendientes: [], anomalas: [], comision: [], excluidas: [], ok: 0, total: 0 } }); return; }
    const ids = sheets.map((s: any) => s.id);
    // Zonas por lamina: precificables (producto/familia) vs comision/sueltas.
    const zAgg = (await pool.query(
      `SELECT sheet_id,
              COUNT(*) FILTER (WHERE product_id IS NOT NULL OR familia_ref IS NOT NULL OR familia_skus IS NOT NULL)::int AS precif,
              COUNT(*) FILTER (WHERE es_comision=TRUE OR permite_sueltas=TRUE)::int AS comis,
              COUNT(*)::int AS total
         FROM sheet_zones WHERE sheet_id = ANY($1::int[]) GROUP BY sheet_id`, [ids])).rows;
    const zBy: any = {}; zAgg.forEach((r: any) => { zBy[r.sheet_id] = r; });
    // Recuadros por lamina: activos, pendientes de revisar y sus notas (anomalias).
    const rAgg = (await pool.query(
      `SELECT r.sheet_id,
              COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE r.revisar=TRUE)::int AS pend,
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT CASE WHEN r.revisar=TRUE AND r.nota IS NOT NULL THEN
                COALESCE(p.codigo,'') || ': ' || r.nota END), NULL) AS notas
         FROM lamina_recuadro r LEFT JOIN products p ON p.id=r.product_id
        WHERE r.sheet_id = ANY($1::int[]) AND r.activo=TRUE GROUP BY r.sheet_id`, [ids])).rows;
    const rBy: any = {}; rAgg.forEach((r: any) => { rBy[r.sheet_id] = r; });
    // Láminas con tabla de expositor asociada.
    const tAgg = (await pool.query(`SELECT sheet_id, COUNT(*)::int AS n FROM lamina_tabla WHERE sheet_id = ANY($1::int[]) AND activo=TRUE AND deleted_at IS NULL GROUP BY sheet_id`, [ids])).rows;
    const tBy: any = {}; tAgg.forEach((r: any) => { tBy[r.sheet_id] = r.n; });

    const pendientes: any[] = [], anomalas: any[] = [], comision: any[] = [], excluidas: any[] = [], tablas: any[] = [];
    let ok = 0;
    sheets.forEach((s: any, i: number) => {
      const z = zBy[s.id] || { precif: 0, comis: 0, total: 0 };
      const r = rBy[s.id] || { n: 0, pend: 0, notas: [] };
      const num = s.orden != null ? s.orden : (i + 1);
      const item = { sheet_id: s.id, numero: num, titulo: s.titulo || 'Sin título' };
      if (tBy[s.id] > 0) { tablas.push(item); return; }                    // tabla de expositor: al día por sí sola
      if (s.precios_excluida) { excluidas.push(item); return; }
      if (z.precif === 0) { if (z.comis > 0) comision.push(item); return; } // comision/sueltas o sin productos
      if (r.n === 0) { pendientes.push(item); return; }                    // tiene productos pero 0 precios
      if (r.pend > 0) { anomalas.push({ ...item, pendientes: r.pend, total: r.n, notas: r.notas || [] }); return; }
      ok++;
    });
    res.json({ success: true, informe: { pendientes, anomalas, comision, excluidas, tablas, ok, total: sheets.length } });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Excluir / incluir una lamina de los precios dinamicos (para expositores complejos que
// se prefiere rehacer a mano). Excluida -> se ve y exporta TAL CUAL.
app.put('/api/sheets/:id/precios-modo', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const excluida = (req.body?.excluida === true || req.body?.excluida === 'true' || req.body?.excluida === 1 || req.body?.excluida === '1');
    const r = await pool.query(`UPDATE sheets SET precios_excluida=$1, updated_at=NOW() WHERE id=$2 RETURNING precios_excluida`, [excluida, Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    res.json({ success: true, precios_excluida: r.rows[0].precios_excluida });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// DELETE recuadro (admin real).
app.delete('/api/recuadros/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`DELETE FROM lamina_recuadro WHERE id=$1 RETURNING id, sheet_id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    logSheetChangeAgrupado('updated_precios', r.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'cuadro de precio borrado');
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// v346 ETIQUETA NUEVA (catalogos paralelos). Reglas de Fernando (3-dic-2026):
//  - Si el articulo esta en Sage, MANDA SAGE; si no, la tarifa del laboratorio.
//  - PVPR: los laboratorios «solo PVL» (Essity) no llevan; en las lineas N+N (1+1, 3+3)
//    el PVP = PVL de Sage x 2; si no, el PVPR de Sage o, si falta, el de la tarifa.
//  - IVA: manda el OFICIAL de la tarifa del laboratorio; si no hay tarifa, el grupo de Sage.
//  - Oferta: la ficha de bonificaciones (por CN, CN7 o EAN).
//  - Articulo de baja: la etiqueta avisa «Ya no disponible».
// Nada se escribe: solo se calcula. Los avisos son para la revision lamina a lamina.
// ============================================================================
const IVA_GRUPO_SAGE: Record<string, number> = { '1': 21, '2': 10, '3': 4 };

function _fmtEurEtq(n: number): string { return n.toFixed(2).replace('.', ',') + ' €'; }

function _textoEscalones(g: any): string {
  // v352 texto libre (VCS: «10+2+EXPO»): manda sobre los escalones.
  if (g.texto_oferta && String(g.texto_oferta).trim()) return String(g.texto_oferta).trim();
  const esc = Array.isArray(g.escalones) ? g.escalones : [];
  const partes = esc.map((e: any) => {
    if (e && e.regalo != null) return `${e.uds}+${e.regalo}`;
    // Espacios duros: cada escalón («12 uds −12 %») no se parte entre dos líneas.
    if (e && e.dto != null) return `${e.uds} uds −${String(e.dto).replace('.', ',')} %`;
    return '';
  }).filter(Boolean);
  if (!partes.length) return '';
  return (g.contexto === 'lote' ? 'Expositor: ' : '') + partes.join(' · ') + (g.ambito === 'combinable' ? ' (combinable)' : '');
}

async function datosEtiquetaNueva(productIds: number[]): Promise<Record<number, any>> {
  const out: Record<number, any> = {};
  const ids = Array.from(new Set(productIds.filter(n => Number.isInteger(n) && n > 0)));
  if (!ids.length) return out;
  const prods = (await pool.query(
    `SELECT p.id, p.codigo, p.nombre, p.ean, p.precio_pvf_1, p.precio_pvpr_1, p.precio_pvf, p.precio_pvp,
            p.iva_group, p.activo, p.es_baja, p.pendiente_alta, p.codigo_proveedor, p.oferta_texto,
            COALESCE(pa.solo_pvl, FALSE) AS solo_pvl
       FROM products p LEFT JOIN proveedor_alias pa ON pa.codigo_proveedor = p.codigo_proveedor
      WHERE p.id = ANY($1::int[])`, [ids])).rows;
  // Linea de tarifa activa mas reciente: por product_id (cruzada) o por EAN (pendientes de alta).
  const eans = prods.map((p: any) => p.ean).filter((e: any) => e && /^\d{8,14}$/.test(String(e)));
  const tar = (await pool.query(
    `SELECT DISTINCT ON (k) k, l.pvl, l.pvpr, l.iva, l.n_mas_n, l.bonificacion, t.nombre AS tarifa
       FROM (SELECT l.*, COALESCE('p' || l.product_id, 'e' || l.ean) AS k FROM tarifa_lab_linea l) l
       JOIN tarifa_lab t ON t.id = l.tarifa_id AND t.activa
      WHERE l.product_id = ANY($1::int[]) OR (l.product_id IS NULL AND l.ean = ANY($2::text[]))
      ORDER BY k, t.cargada_at DESC, l.id`, [ids, eans])).rows;
  const tarMap: Record<string, any> = {};
  tar.forEach((t: any) => { tarMap[t.k] = t; });
  // Ficha de bonificaciones: el CN puede estar guardado con 6 o 7 cifras, o ser un EAN.
  const cnsDe = (p: any): string[] => {
    const c = String(p.codigo || '').trim(); const s: string[] = [];
    if (/^\d{6}$/.test(c)) { s.push(c); const c7 = cnConControl(c); if (c7) s.push(c7); }
    // 7 cifras: solo es «C.N. + dígito de control» si el dígito cuadra. En Sage hay códigos de
    // 7 cifras que son OTRO artículo (1787361 = pastillero; 178736 = Pretty Lips): v352.
    else if (/^\d{7}$/.test(c)) { s.push(c); if (cnConControl(c.slice(0, 6)) === c) s.push(c.slice(0, 6)); }
    else if (c) s.push(c);
    if (p.ean) s.push(String(p.ean));
    return s;
  };
  const todosCn = Array.from(new Set(prods.flatMap(cnsDe)));
  const bon = todosCn.length ? (await pool.query(
    `SELECT b.cn, b.sin_bonificacion, g.id, g.nombre, g.ambito, g.contexto, g.escalones, g.texto_oferta
       FROM bonif_cn b JOIN bonif_grupo g ON g.id = b.grupo_id AND g.activo
      WHERE b.cn = ANY($1::text[]) ORDER BY (g.contexto = 'lote'), g.id`, [todosCn])).rows : [];
  for (const p of prods) {
    const avisos: string[] = [];
    const t = tarMap['p' + p.id] || (p.ean ? tarMap['e' + p.ean] : null);
    const num = (v: any) => (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) <= 0) ? null : Number(v);
    const enSage = !p.pendiente_alta && !/^PEND-/i.test(String(p.codigo || ''));
    // --- PVL
    let pvl: number | null = num(p.precio_pvf_1) ?? num(p.precio_pvf);
    let fuentePvl = enSage ? 'sage' : 'ficha';
    if (pvl == null && t && num(t.pvl) != null) { pvl = num(t.pvl); fuentePvl = 'tarifa'; }
    if (pvl == null) avisos.push('Sin PVL: no se pinta precio (queda el impreso)');
    else if (t && num(t.pvl) != null && Math.abs(num(t.pvl)! - pvl) > 0.011 && fuentePvl !== 'tarifa')
      avisos.push(`PVL ${_fmtEurEtq(pvl)} en Sage; la tarifa «${t.tarifa}» dice ${_fmtEurEtq(num(t.pvl)!)}`);
    // --- PVPR
    let pvpr: number | null = null; let fuentePvpr = '';
    // v358 PVPR en bruto de Sage (sin el filtro «mayor que el PVL»): lo usan las píldoras con divisor.
    const pvprSage: number | null = p.solo_pvl ? null : (enSage ? (num(p.precio_pvpr_1) ?? num(p.precio_pvp)) : num(p.precio_pvp));
    if (p.solo_pvl) { fuentePvpr = 'solo_pvl'; }
    // v378 (Fernando, 9-dic): en las líneas 1+1 el PVPR es el de la TARIFA (Excel VCS: champú 500 ml
    //   PVL 11,75 / PVPR 11,01). Antes se pintaba PVL × 2 (23,50 €): el doble del precio real.
    else if (t && t.n_mas_n && num(t.pvpr) != null) { pvpr = num(t.pvpr); fuentePvpr = 'tarifa'; }
    else {
      const sPvpr = enSage ? (num(p.precio_pvpr_1) ?? num(p.precio_pvp)) : num(p.precio_pvp);
      const tPvpr = t ? num(t.pvpr) : null;
      if (sPvpr != null && (pvl == null || sPvpr > pvl)) { pvpr = sPvpr; fuentePvpr = enSage ? 'sage' : 'ficha'; }
      else if (tPvpr != null) { pvpr = tPvpr; fuentePvpr = 'tarifa'; }
      if (sPvpr != null && pvl != null && sPvpr <= pvl) avisos.push(`El PVPR de Sage (${_fmtEurEtq(sPvpr)}) no es mayor que el PVL: se ignora`);
      if (pvpr != null && tPvpr != null && fuentePvpr !== 'tarifa' && Math.abs(tPvpr - pvpr) > 0.011)
        avisos.push(`PVPR ${_fmtEurEtq(pvpr)} en Sage; la tarifa dice ${_fmtEurEtq(tPvpr)}`);
      if (pvpr == null) avisos.push('Sin PVPR');
    }
    // --- IVA
    let iva: number | null = t && num(t.iva) != null ? num(t.iva) : null;
    if (iva == null && p.iva_group && IVA_GRUPO_SAGE[String(p.iva_group)] != null) iva = IVA_GRUPO_SAGE[String(p.iva_group)];
    if (t && num(t.iva) != null && p.iva_group && IVA_GRUPO_SAGE[String(p.iva_group)] != null && IVA_GRUPO_SAGE[String(p.iva_group)] !== num(t.iva))
      avisos.push(`IVA: la tarifa dice ${num(t.iva)} %, Sage tiene el grupo ${p.iva_group} (${IVA_GRUPO_SAGE[String(p.iva_group)]} %). Manda la tarifa`);
    // --- CN (con su digito de control, como va impreso: 177770.6)
    const c = String(p.codigo || '').trim();
    let cn: string | null = null;
    if (/^\d{6}$/.test(c)) { const c7 = cnConControl(c); cn = c7 ? c + '.' + c7.slice(6) : c; }
    else if (/^\d{7}$/.test(c)) cn = c.slice(0, 6) + '.' + c.slice(6);
    else if (!enSage) avisos.push('Pendiente de alta en Sage: aún no tiene C.N.');
    // --- Oferta
    // Primero lo EXACTO (su código de Sage o su EAN); las variantes 6↔7 cifras solo si no hay.
    // Un código de Sage puede ser a la vez el C.N. completo de otro artículo (1787361, v352).
    const exactos = new Set([String(p.codigo || '').trim(), String(p.ean || '').trim()].filter(Boolean));
    const mis = new Set(cnsDe(p));
    const deExacto = bon.filter((b: any) => exactos.has(String(b.cn)));
    const grupos = deExacto.length ? deExacto : bon.filter((b: any) => mis.has(String(b.cn)));
    let oferta = '';
    if (grupos.some((g: any) => g.sin_bonificacion)) oferta = '';
    else if (grupos.length) oferta = grupos.map(_textoEscalones).filter(Boolean).join(' / ');
    else if (t && t.n_mas_n && t.bonificacion) oferta = String(t.bonificacion);
    else if (p.oferta_texto) oferta = String(p.oferta_texto);
    // v352 Oferta para la PÍLDORA de oferta de la lámina (venta suelta). Solo sale de la FICHA:
    //   null = el artículo no está en la ficha → se deja la oferta impresa;
    //   ''   = la ficha dice «sin bonificación» → se tapa la impresa;
    //   texto = lo que diga la ficha.
    const sueltos = grupos.filter((g: any) => g.contexto !== 'lote');
    let ofertaPildora: string | null = null;
    if (sueltos.some((g: any) => g.sin_bonificacion)) ofertaPildora = '';
    else if (sueltos.length) ofertaPildora = sueltos.map(_textoEscalones).filter(Boolean).join(' / ');
    const baja = !!p.es_baja || p.activo === false;
    if (baja) avisos.push('Dado de baja en Sage: la etiqueta dice «Ya no disponible»');
    out[p.id] = {
      nombre: p.nombre, cn, ean: p.ean || null, pvl, pvpr, pvpr_sage: pvprSage, iva, oferta, oferta_pildora: ofertaPildora, baja,
      fuente_pvl: fuentePvl, fuente_pvpr: fuentePvpr, n_mas_n: !!(t && t.n_mas_n), avisos
    };
  }
  return out;
}

// GET la etiqueta nueva de una lamina: posiciones (pildoras = lamina_recuadro; bloques =
// lamina_etiqueta), zonas de articulos de baja y los datos calculados. Si el catalogo no
// la tiene 'activa', solo el admin recibe algo (es la version paralela en pruebas).
app.get('/api/sheets/:sheetId/etiqueta-nueva', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const sh = await pool.query(
      `SELECT s.id, s.etiqueta_revisada_at, s.etiqueta_revisada_por, s.etiqueta_auto_at, s.etiqueta_auto_estado, s.etiqueta_auto_nota,
              c.id AS catalog_id, COALESCE(c.etiqueta_nueva,'no') AS estado
         FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
    if (!sh.rows.length) { res.status(404).json({ success: false, error: 'Lámina no encontrada' }); return; }
    const s = sh.rows[0];
    const esAdmin = (req.user as any)?.role === 'admin' || !!(req.user as any)?._realAdminId;
    // v380 Lamina nueva preparada sola: el comercial no la ve hasta que el admin la revisa.
    const autoSinRevisar = !!s.etiqueta_auto_at && !s.etiqueta_revisada_at;
    const rotulo = await _rotuloVivo(sheetId);   // v391 sale siempre, con o sin etiqueta
    if ((s.estado !== 'activa' || autoSinRevisar) && !esAdmin) { res.json({ success: true, estado: s.estado, visible: false, rotulo }); return; }
    const E: any = await _cargarEtiquetaLamina(sheetId, esAdmin);
    E.rotulo = rotulo;
    let dudas: string[] = [];
    try { dudas = s.etiqueta_auto_nota ? JSON.parse(s.etiqueta_auto_nota) : []; } catch { dudas = [String(s.etiqueta_auto_nota)]; }
    res.json({
      success: true, visible: true, estado: s.estado, catalog_id: s.catalog_id,
      revisada_at: s.etiqueta_revisada_at, revisada_por: s.etiqueta_revisada_por,
      auto: s.etiqueta_auto_at ? { at: s.etiqueta_auto_at, estado: s.etiqueta_auto_estado, dudas } : null, ...E
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// v355 Precio que lleva una píldora: el del artículo o, con divisor (unidad de un expositor que
// no existe suelta en Sage), el del expositor entre sus unidades. Mismo cálculo en app.js.
// v358 PVPR con divisor: en Sage, el campo PVPR de un expositor puede traer el de la UNIDAD
// (conos Silvestre: PVL 52,50 del expositor y PVPR 13,75 de una caja). Por eso se mira el PVPR
// en bruto de Sage: si supera al PVL del expositor es el del expositor entero (se divide); si
// solo supera al PVL de la unidad, ya es el de la unidad (va tal cual); si no, no vale.
// v368 (Fernando, 9-dic) PVPR IMPRESO en la lámina (valor_impreso, leído con IA): manda el MAYOR
// de los dos. Si la lámina pone más que Sage es que la oficina no lo ha actualizado; si Sage pone
// más, es una subida posterior. Un impreso que no supera al PVL (de la unidad) no vale: la lámina
// se quedó vieja tras una subida del PVL. Mismo cálculo en app.js (_valorPildoraEtq).
function _valorPildora(r: any, val: any, pvprSage?: any, pvl?: any): number | null {
  const s = _valorPildoraSage(r, val, pvprSage, pvl);
  if (!r || r.campo !== 'pvpr' || r.valor_impreso == null || r.valor_impreso === '') return s;
  const v = Number(r.valor_impreso);
  if (!(v > 0)) return s;
  if (r.manda_impreso) return v;   // v371 decisión expresa: el de la lámina, siempre
  const dv = Number(r.divisor) || 0, L = Number(pvl) || 0;
  const Lu = dv > 1 ? L / dv : L;
  if (Lu > 0 && v <= Lu + 0.005) return s;
  // v370 Con divisor, el de Sage sale de DIVIDIR (118,70 / 30 = 3,957 → 3,96): un céntimo de
  // diferencia es redondeo, no una subida. Manda el impreso (lámina 187, 9-dic).
  if (dv > 1 && s != null && Math.abs(s - v) <= 0.015) return v;
  return s == null ? v : Math.max(s, v);
}
function _valorPildoraSage(r: any, val: any, pvprSage?: any, pvl?: any): number | null {
  const dv0 = Number(r && r.divisor) || 0;
  if (r && r.campo === 'pvpr' && dv0 > 1 && pvprSage != null && pvprSage !== '' && Number(pvprSage) > 0) {
    const raw = Number(pvprSage), L = Number(pvl) || 0;
    // v367 PVPR = PVL del expositor: es el PVL copiado en el campo PVPR (error de Sage, Llorca
    // L32 9-dic), no el de la unidad. Antes salía 119,28 € como PVP de un stick.
    if (L > 0 && Math.abs(raw - L) < 0.011) return null;
    if (L > 0 && raw > L) return Math.round(raw / dv0 * 100) / 100;
    // v376 Ni el del expositor (≤ su PVL) ni el de una unidad (> 4 × su PVL): dato roto de Sage
    // (Llorca perfilador, lámina 217: PVPR 123,42 € con PVL de expositor 165,60 €) → no vale.
    if (!(L > 0) || (raw > L / dv0 * 1.03 && raw <= L / dv0 * 4)) return raw;
    return null;
  }
  if (val == null || val === '') return null;
  const n = Number(val), dv = Number(r && r.divisor) || 0;
  if (!isFinite(n)) return null;
  return dv > 1 ? Math.round(n / dv * 100) / 100 : n;
}

// Posiciones y datos de la etiqueta de una lámina (lo comparten el visor y el PDF).
// v389 verPendientes: las pastillas puestas solas por un artículo nuevo de Sage solo las ve el admin.
async function _cargarEtiquetaLamina(sheetId: number, verPendientes = false): Promise<{ tam_pildora: number; pildoras: any[]; ofertas: any[]; bloques: any[]; zonas_baja: any[]; datos: Record<number, any>; tablas: any[]; excluida?: boolean }> {
    // v362 (Fernando, 7-dic): la marca «no tocar precios» de la lámina manda también en la etiqueta
    // nueva: ni pastillas, ni bloques, ni tablas, ni velo de baja. Visor, PDF e imagen salen de aquí.
    const ex = await pool.query('SELECT precios_excluida FROM sheets WHERE id=$1', [sheetId]);
    if (ex.rows[0]?.precios_excluida) {
      return { tam_pildora: 1.8, pildoras: [], ofertas: [], bloques: [], zonas_baja: [], datos: {}, tablas: [], excluida: true };
    }
    const todos = (await pool.query(
      `SELECT id, product_id, campo, x, y, ancho, alto, tam_rel, color_fondo, en_forma, divisor, rotulo_pvpr, sin_rotulo, color_pildora, ancho_max, valor_impreso, manda_impreso, pendiente_nuevo FROM lamina_recuadro
        WHERE sheet_id = $1 AND activo AND campo IN ('pvf','pvpr','oferta') ${verPendientes ? '' : 'AND NOT pendiente_nuevo'} ORDER BY id`, [sheetId])).rows;
    // v352 los recuadros 'oferta' son el hueco de la oferta impresa (píldora granate de VCS).
    const rec = todos.filter((r: any) => r.campo !== 'oferta');
    const ofertas = todos.filter((r: any) => r.campo === 'oferta');
    const blq = (await pool.query(
      `SELECT id, product_id, x, y, ancho, alto, lineas, tam_rel, tapar FROM lamina_etiqueta
        WHERE sheet_id = $1 AND activo ORDER BY id`, [sheetId])).rows;
    const zon = (await pool.query(
      `SELECT id, product_id, x, y, ancho, alto FROM sheet_zones WHERE sheet_id = $1 AND product_id IS NOT NULL`, [sheetId])).rows;
    const pids = [...todos, ...blq, ...zon].map((r: any) => Number(r.product_id)).filter(Boolean);
    const datos = await datosEtiquetaNueva(pids);
    const zonasBaja = zon.filter((z: any) => datos[z.product_id]?.baja);
    // Tamano UNICO por lamina (la mediana): los recuadros se marcaron a mano y miden distinto.
    // v360 las pegatinas (en_forma) llevan su propio tamaño y no cuentan para la mediana.
    const tams = rec.filter((r: any) => !r.en_forma).map((r: any) => Number(r.tam_rel)).filter((n: number) => n > 0).sort((a: number, b: number) => a - b);
    const tamMediana = tams.length ? tams[Math.floor(tams.length / 2)] : 1.8;
    // v350 TABLAS VIVAS (lotes de expositor) asociadas a la lámina: van dentro de la etiqueta.
    const tab = (await pool.query(
      `SELECT lt.id, lt.tabla_id, lt.x, lt.y, lt.ancho, lt.alto, t.nombre, t.datos
         FROM lamina_tabla lt JOIN expositor_tabla t ON t.id = lt.tabla_id AND t.deleted_at IS NULL
        WHERE lt.sheet_id = $1 AND lt.activo AND lt.deleted_at IS NULL AND COALESCE((t.datos->>'viva')::boolean, FALSE)
        ORDER BY lt.id`, [sheetId])).rows;
    const tablas: any[] = [];
    for (const t of tab) {
      const { avisos } = await _vivificarConSage(t.datos);
      tablas.push({ id: t.id, tabla_id: t.tabla_id, nombre: t.nombre, x: Number(t.x), y: Number(t.y), ancho: Number(t.ancho), alto: Number(t.alto), avisos });
    }
    return { tam_pildora: tamMediana, pildoras: rec, ofertas, bloques: blq, zonas_baja: zonasBaja, datos, tablas };
}

// v350 PVL de Sage de los C.N. de una tabla de expositor (6 cifras, o 7 con su dígito).
async function _pvlSagePorCn(cn6s: string[]): Promise<Record<string, { pvl: number | null; baja: boolean }>> {
  const out: Record<string, { pvl: number | null; baja: boolean }> = {};
  const num = (v: any) => (v == null || !Number.isFinite(Number(v)) || Number(v) <= 0) ? null : Number(v);
  // v373 «#CODIGO»: código de Sage exacto.
  const directos = Array.from(new Set(cn6s.filter(c => /^#\S+/.test(c))));
  if (directos.length) {
    const rd = (await pool.query(
      `SELECT codigo, precio_pvf_1, precio_pvf, activo, es_baja FROM products WHERE codigo = ANY($1::text[])`, [directos.map(c => c.slice(1))])).rows;
    for (const c of directos) {
      const cands = rd.filter((p: any) => String(p.codigo) === c.slice(1));
      if (!cands.length) continue;
      const p = cands.find((x: any) => x.activo !== false && !x.es_baja) || cands[0];
      out[c] = { pvl: num(p.precio_pvf_1) ?? num(p.precio_pvf), baja: !!p.es_baja || p.activo === false };
    }
  }
  const lista = Array.from(new Set(cn6s.filter(c => /^\d{6}$/.test(c))));
  if (!lista.length) return out;
  const claves = lista.flatMap(c => [c, cnConControl(c) || c]);
  const r = (await pool.query(
    `SELECT codigo, precio_pvf_1, precio_pvf, activo, es_baja FROM products WHERE codigo = ANY($1::text[])`, [claves])).rows;
  for (const c of lista) {
    // v372 Primero el código EXACTO de 6 cifras: el «C.N. + dígito» puede ser OTRO artículo en Sage
    // (180175 Nude Arena ≠ 1801753 expositor Magic; lámina 179, salía un PVL de 126,72 €).
    const exactos = r.filter((p: any) => String(p.codigo) === c);
    const cands = exactos.length ? exactos : r.filter((p: any) => String(p.codigo).slice(0, 6) === c);
    if (!cands.length) continue;
    // Mejor el activo y no de baja; si no, el que haya.
    const p = cands.find((x: any) => x.activo !== false && !x.es_baja) || cands[0];
    out[c] = { pvl: num(p.precio_pvf_1) ?? num(p.precio_pvf), baja: !!p.es_baja || p.activo === false };
  }
  return out;
}

// Tabla con las cifras de HOY (PVL de Sage) si es viva; si no, tal cual.
async function _vivificarConSage(datos: any): Promise<{ datos: any; avisos: string[] }> {
  if (!datos || !datos.viva) return { datos, avisos: [] };
  const cns: string[] = [];
  for (const b of (datos.bloques || [])) {
    const v = b.viva || detectarViva(b);
    if (!v) continue;
    for (const f of b.filas) if (f.tipo === 'datos') { const c = claveDeCelda(f.celdas[v.cn]); if (c) cns.push(c); }
  }
  const mapa = await _pvlSagePorCn(cns);
  return vivificarTabla(datos, (c) => mapa[c] || null);
}

// Dibuja una tabla viva para su hueco de la lámina (W×H px de la imagen original). Devuelve
// el PNG y lo que ocupa en % de la lámina. Mismo criterio de tamaño y fondo que la montada.
async function _pngTablaEnHueco(datos: any, abs: string, W: number, H: number, a: any): Promise<{ buf: Buffer; wRel: number; hRel: number } | null> {
  const bx = Math.round(a.x / 100 * W), by = Math.round(a.y / 100 * H);
  const bw = Math.round(a.ancho / 100 * W), bh = Math.round(a.alto / 100 * H);
  if (bw < 10 || bh < 10 || bx >= W || by >= H) return null;
  const fondo = await colorFondoLamina(abs, W, H, bx, by, bw, bh);
  const { datos: viva } = await _vivificarConSage(datos);
  const { buffer, width, height } = await renderTablaExpositor(viva, { width: bw, alto: bh, fondo });
  // Nunca fuera de la lámina.
  const maxW = Math.max(1, W - bx), maxH = Math.max(1, H - by);
  let buf = buffer, tw = width, th = height;
  if (tw > maxW || th > maxH) {
    tw = Math.min(tw, maxW); th = Math.min(th, maxH);
    buf = await sharp(buffer).extract({ left: 0, top: 0, width: tw, height: th }).png().toBuffer();
  }
  return { buf, wRel: tw / W * 100, hRel: th / H * 100 };
}

// Para PDF e imagen: dibuja ya las tablas vivas de E (necesita la imagen de la lámina).
async function _prepararTablasEtiqueta(E: any, sheetId: number): Promise<void> {
  if (!E || !E.tablas || !E.tablas.length) return;
  const s = await pool.query('SELECT imagen_path FROM sheets WHERE id=$1', [sheetId]);
  const abs = s.rows.length ? resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR) : null;
  if (!abs || !fs.existsSync(abs)) { E.tablas = []; return; }
  const m = await sharp(abs).metadata();
  const W = m.width || 0, H = m.height || 0;
  if (!W || !H) { E.tablas = []; return; }
  const ds = (await pool.query(`SELECT id, datos FROM expositor_tabla WHERE id = ANY($1::int[])`, [E.tablas.map((t: any) => t.tabla_id)])).rows;
  for (const t of E.tablas) {
    const d = ds.find((x: any) => x.id === t.tabla_id);
    try { const p = d ? await _pngTablaEnHueco(d.datos, abs, W, H, t) : null; if (p) Object.assign(t, { png: p.buf, wRel: p.wRel, hRel: p.hRel }); }
    catch (e) { console.warn('[etiqueta] tabla viva ' + t.tabla_id + ':', (e as Error).message); }
  }
}

// v348 ETIQUETA EN EL PDF. ¿Lleva etiqueta esta lámina en el PDF? 'activa' = siempre;
// 'prueba' = solo si la pide el admin con la etiqueta encendida (verPrueba). Si no, null.
async function _etiquetaPdfSiToca(sheetId: number, verPrueba: boolean): Promise<any | null> {
  const r = await pool.query(
    `SELECT COALESCE(c.etiqueta_nueva,'no') AS estado, (s.etiqueta_auto_at IS NOT NULL AND s.etiqueta_revisada_at IS NULL) AS auto_sin_revisar
       FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
  const estado = r.rows[0]?.estado || 'no';
  // v391 El rótulo vivo (portada) sale SIEMPRE, con o sin etiqueta nueva. soloRotulo = no hay
  // etiqueta: la lámina sigue con su reescritura de precios de siempre.
  const rotulo = await _rotuloVivo(sheetId);
  const soloRot = () => rotulo ? { tam_pildora: 1.8, pildoras: [], ofertas: [], bloques: [], zonas_baja: [], datos: {}, tablas: [], rotulo, soloRotulo: true } : null;
  if (!(estado === 'activa' || (estado === 'prueba' && verPrueba))) return soloRot();
  if (r.rows[0]?.auto_sin_revisar && !verPrueba) return soloRot();   // v380 nueva sin revisar

  const E: any = await _cargarEtiquetaLamina(sheetId, verPrueba);
  if (!E.pildoras.length && !E.ofertas.length && !E.bloques.length && !E.zonas_baja.length && !E.tablas.length) return soloRot();
  await _prepararTablasEtiqueta(E, sheetId);
  E.rotulo = rotulo;
  return E;
}

// v391 RÓTULO VIVO (Fernando, 10-dic): la portada del catálogo general ponía la fecha a mano
// («Año 2026») y había que rehacerla y subirla a cada cambio. Un recuadro de la lámina
// (sheets.rotulo_vivo = {x,y,ancho,alto,plantilla?,fondo?,color?}, en %) se tapa y se escribe
// con el mes y año del último cambio del catálogo y su versión. Visor, PDF e imagen.
const MESES_ROT = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
async function _rotuloVivo(sheetId: number): Promise<any | null> {
  const r = await pool.query(
    `SELECT s.rotulo_vivo, c.version,
            GREATEST(c.updated_at, (SELECT max(s2.updated_at) FROM sheets s2 WHERE s2.catalog_id = c.id AND s2.retirada_at IS NULL)) AS fecha
       FROM sheets s JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
  const f = r.rows[0];
  const R = f?.rotulo_vivo;
  if (!R || ![R.x, R.y, R.ancho, R.alto].every((v: any) => Number.isFinite(Number(v)))) return null;
  const d = new Date(f.fecha || Date.now());
  const madrid = new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  const texto = String(R.plantilla || '{mes} {año} · Versión {version}')
    .replace(/\{mes\}/g, MESES_ROT[madrid.getMonth()]).replace(/\{año\}/g, String(madrid.getFullYear()))
    .replace(/\{version\}/g, String(f.version || 1));
  return { x: Number(R.x), y: Number(R.y), ancho: Number(R.ancho), alto: Number(R.alto), fondo: R.fondo || '#ffffff', color: R.color || '#2b2a29', texto };
}

// Admin: poner, mover o quitar el rótulo vivo de una lámina. Cuerpo {x,y,ancho,alto,plantilla?} o {quitar:true}.
app.put('/api/sheets/:id/rotulo-vivo', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    let val: any = null;
    if (!b.quitar) {
      const n = (k: string) => Number(b[k]);
      if (!['x', 'y', 'ancho', 'alto'].every(k => Number.isFinite(n(k)))) { res.status(400).json({ success: false, error: 'Faltan x, y, ancho, alto (en %)' }); return; }
      val = { x: n('x'), y: n('y'), ancho: n('ancho'), alto: n('alto') };
      if (b.plantilla) val.plantilla = String(b.plantilla).slice(0, 120);
      if (/^#[0-9a-fA-F]{3,6}$/.test(String(b.fondo || ''))) val.fondo = b.fondo;
      if (/^#[0-9a-fA-F]{3,6}$/.test(String(b.color || ''))) val.color = b.color;
    }
    await pool.query(`UPDATE sheets SET rotulo_vivo = $2 WHERE id = $1`, [Number(req.params.id), val ? JSON.stringify(val) : null]);
    res.json({ success: true, rotulo: await _rotuloVivo(Number(req.params.id)) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
function _verPruebaEtiqueta(req: AuthRequest): boolean {
  const esAdmin = (req.user as any)?.role === 'admin' || !!(req.user as any)?._realAdminId;
  return esAdmin && String((req.query as any)?.etiqueta || '') === '1';
}

// v361 Tamaño de partida de una píldora: el común de la lámina (la mediana), salvo que su
// precio impreso sea mucho mayor (×1,6) o menor (÷1,6): entonces el suyo. Misma regla en app.js.
function _tamBasePildora(r: any, mediana: number): number {
  const t = Number(r && r.tam_rel) || 0, m = Number(mediana) || 1.8;
  return t > 0 && (t > m * 1.6 || t < m / 1.6) ? t : m;
}

// v390 Letra mínima legible de una píldora (% del ancho de la lámina) y hueco hasta lo siguiente
// impreso de su fila. Fernando, 10-dic: la 14 (1,3 %) y la 13 de antes (0,85 %) «no se ven»; a
// 1,5 % aún se quedan cortas junto a los precios impresos. 1,8 % ≈ 14 px en una tableta en vertical,
// ≈ 11 pt en el PDF A4. Misma regla en el visor (app.js, PILDORA_MIN / _huecoPildora / _techoPildora).
const PILDORA_MIN = 1.8;
// Alto máximo de letra para no pisar la píldora de arriba o de abajo (en % del ALTO de la lámina,
// distancia entre centros); Infinity si no tiene ninguna encima ni debajo.
function _techoPildora(r: any, todas: any[], hueco: number): number {
  const x = Number(r.x), cy = Number(r.y) + Number(r.alto) / 2;
  let d = Infinity;
  for (const o of todas) {
    if (o === r) continue;
    const ox = Number(o.x), ow = Number(o.ancho) * 1.4;
    if (!(ox < x + hueco && ox + ow > x)) continue;
    const dc = Math.abs(Number(o.y) + Number(o.alto) / 2 - cy);
    if (dc > 0.3 && dc < d) d = dc;
  }
  return d;
}
function _huecoPildora(r: any, todas: any[]): number {
  const x = Number(r.x), y = Number(r.y), h = Number(r.alto);
  let lim = 99;
  if (r.ancho_max != null && Number(r.ancho_max) > 0) lim = Math.min(lim, x + Math.max(Number(r.ancho_max), Number(r.ancho)));
  for (const o of todas) {
    if (o === r) continue;
    const ox = Number(o.x), oy = Number(o.y), oh = Number(o.alto);
    if (ox > x + 0.01 && oy < y + h && oy + oh > y) lim = Math.min(lim, ox - 0.3);
  }
  return Math.max(Number(r.ancho), lim - x);
}

// Ancho máximo (en % de la lámina) de una píldora: 1,4 veces su recuadro, sin pasar del
// borde de la hoja ni del comienzo del siguiente precio de la misma fila. La misma regla
// está en el visor (app.js, _anchoMaxPildora).
function _anchoMaxPildora(r: any, todas: any[]): number {
  const x = Number(r.x), y = Number(r.y), h = Number(r.alto);
  let lim = Math.min(x + Number(r.ancho) * 1.4, 100);
  if (r.ancho_max != null && Number(r.ancho_max) > 0) lim = Math.min(lim, x + Number(r.ancho_max));   // v387
  for (const o of todas) {
    if (o === r) continue;
    const ox = Number(o.x), oy = Number(o.y), oh = Number(o.alto);
    if (ox > x + 0.01 && oy < y + h && oy + oh > y) lim = Math.min(lim, ox - 0.3);
  }
  return Math.max(Number(r.ancho), lim - x);
}

// v349 DISEÑO ÚNICO DE LA ETIQUETA. _disenoEtiqueta() decide QUÉ se pinta y DÓNDE
// (rectángulos y textos en las unidades de la salida) y dos «pintores» lo dibujan: en el
// PDF (pdfkit, vector) y en la imagen «Lámina con precios de hoy» (SVG sobre la lámina con
// sharp). Así PDF e imagen salen idénticos. Copia el dibujo del visor (styles.css .etq-*).
// Las medidas de texto son las de Helvetica (pdfkit); en la imagen se pinta con Liberation
// Sans, que tiene las MISMAS medidas (está en el Dockerfile).
type RotEtq = { a: number; cx: number; cy: number };
type PrimEtq =
  | { t: 'rect'; x: number; y: number; w: number; h: number; fill: string; r?: number; stroke?: string; lw?: number; op?: number; rot?: RotEtq }
  | { t: 'text'; x: number; y: number; s: string; size: number; bold: boolean; color: string; rot?: RotEtq }
  | { t: 'img'; x: number; y: number; w: number; h: number; buf: Buffer; rot?: RotEtq };
let _medDocEtq: any = null;
function _anchoTextoEtq(s: string, size: number, bold: boolean): number {
  if (!_medDocEtq) { const PDFK = require('pdfkit'); _medDocEtq = new PDFK({ autoFirstPage: false }); }
  _medDocEtq.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
  return _medDocEtq.widthOfString(s);
}
// Color guardado («rgb(…)», «#abc», «#aabbcc») → «#rrggbb». pdfkit pintaba NEGRO un «rgb(…)»
// (así se guarda el color de fondo de los recuadros). Cualquier cosa rara, blanco.
function _colorEtq(c: any): string {
  const s = String(c || '').trim();
  const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  const h2 = (v: string) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, '0');
  if (m) return '#' + h2(m[1]) + h2(m[2]) + h2(m[3]);
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) return '#' + s.slice(1).split('').map(ch => ch + ch).join('');
  return '#ffffff';
}
// Parte una línea (trozos con su estilo) en renglones que quepan en maxW. Corta solo por
// espacios normales: los duros de las ofertas («12 uds −12 %») no se parten.
type TrozoEtq = { s: string; bold: boolean; color: string };
function _partirLineaEtq(partes: TrozoEtq[], size: number, maxW: number): { trozos: (TrozoEtq & { dx: number })[]; ancho: number }[] {
  const palabras: TrozoEtq[] = [];
  partes.forEach(p => p.s.split(/(?<= )/).forEach(w => { if (w) palabras.push({ s: w, bold: p.bold, color: p.color }); }));
  const renglones: { trozos: (TrozoEtq & { dx: number })[]; ancho: number }[] = [];
  let cur: (TrozoEtq & { dx: number })[] = [], x = 0;
  for (const w of palabras) {
    const ww = _anchoTextoEtq(w.s, size, w.bold);
    const wSin = _anchoTextoEtq(w.s.replace(/ +$/, ''), size, w.bold);
    if (cur.length && x + wSin > maxW) { renglones.push({ trozos: cur, ancho: x }); cur = []; x = 0; }
    cur.push({ ...w, dx: x }); x += ww;
  }
  if (cur.length) renglones.push({ trozos: cur, ancho: x });
  renglones.forEach(r => { const u = r.trozos[r.trozos.length - 1]; r.ancho = u.dx + _anchoTextoEtq(u.s.replace(/ +$/, ''), size, u.bold); });
  return renglones;
}

// ¿El centro del recuadro cae dentro del hueco de una tabla viva? (en %). Misma regla en el visor.
function _dentroDeTablaEtq(r: any, tablas: any[]): boolean {
  const cx = Number(r.x) + Number(r.ancho) / 2, cy = Number(r.y) + Number(r.alto) / 2;
  return tablas.some((t: any) => cx >= t.x && cx <= t.x + t.ancho && cy >= t.y && cy <= t.y + t.alto);
}

// Granate de las ofertas (el mismo de las láminas de VCS); en el visor, .etq-oferta-pildora.
const OFERTA_ETQ = '#b82133';
function _disenoEtiqueta(E: any, pageW: number, pageH: number): PrimEtq[] {
  const P: PrimEtq[] = [];
  const MAG = '#cc007a', OSCURO = '#2b2a29';
  // Las fuentes estándar del PDF no tienen el signo menos tipográfico.
  const t = (s: any) => String(s ?? '').replace(/−/g, '-');
  const X = (p: number) => Number(p) / 100 * pageW, Y = (p: number) => Number(p) / 100 * pageH;
  const pt = (rel: number) => Number(rel) / 100 * pageW;
  const eur = (n: number) => _fmtEurEtq(Number(n));
  const BASE = 0.36;   // línea base = centro de la línea + 0,36·letra (mayúsculas centradas)
  const D = E.datos || {};
  const tapa = (x: number, y: number, w: number, h: number, color: string) => {
    P.push({ t: 'rect', x: X(x), y: Y(y), w: X(w), h: Y(h), fill: _colorEtq(color) });
  };
  const conBloque = new Set((E.bloques || [])
    .filter((b: any) => b.product_id && /(^|,)(pvl|pvpr)(,|$)/.test(String(b.lineas || 'cn,pvl,pvpr,oferta,iva')))
    .map((b: any) => Number(b.product_id)));
  // 0) TABLAS VIVAS de los lotes de expositor (debajo de todo). Un precio que cae dentro de
  //    su hueco no lleva píldora: la tabla ya lo trae.
  for (const tb of (E.tablas || [])) {
    if (tb.png && tb.wRel > 0) P.push({ t: 'img', x: X(tb.x), y: Y(tb.y), w: X(tb.wRel), h: Y(tb.hRel), buf: tb.png });
  }
  const enTabla = (r: any) => _dentroDeTablaEtq(r, E.tablas || []);
  // 1) PÍLDORAS
  // Tamaño: la letra base es la misma en toda la lámina, pero la que no cabe en su hueco se
  // encoge. Para que una columna no salga desigual (la 1.ª fila más grande porque su recuadro
  // se marcó más ancho — Essity lámina 7, 4-dic), toda la COLUMNA usa el menor de sus factores.
  const fsBase = pt(E.tam_pildora * 0.78);
  const txtPildora = (r: any): string | null => {
    const d = D[r.product_id];
    if (!d || d.baja) return null;
    const val = _valorPildora(r, r.campo === 'pvpr' ? d.pvpr : d.pvl, d.pvpr_sage, d.pvl);
    return val == null ? null : (r.sin_rotulo ? '' : r.campo === 'pvpr' || r.rotulo_pvpr ? 'PVPR ' : 'PVL ') + eur(val);
  };
  const pintables = (E.pildoras || []).filter((r: any) => !enTabla(r) && !conBloque.has(Number(r.product_id)) && txtPildora(r));
  const factorPropio = new Map<any, number>();
  // Los vecinos de una píldora incluyen las ofertas: el precio no se mete encima de la oferta de su fila.
  const vecinos = [...(E.pildoras || []), ...(E.ofertas || [])];
  // v361 Letra de partida de cada píldora (_tamBasePildora): la común de la lámina, salvo un precio
  // mucho mayor o menor que el resto (el 13,95 € grande de un rótulo), que lleva la suya. Y nunca
  // más alta que 1,5 veces su precio impreso: si no, pisa la línea de arriba o la de abajo.
  const fsDe = (r: any) => pt(_tamBasePildora(r, E.tam_pildora) * 0.78);
  for (const r of pintables) {
    const f0 = fsDe(r);
    const maxW = r.en_forma ? X(Number(r.ancho)) : X(_anchoMaxPildora(r, vecinos));
    const pw0 = _anchoTextoEtq(txtPildora(r)!, f0, true) + f0 * 0.9;
    const maxH = r.en_forma ? Infinity : Y(Number(r.alto)) * 1.5;
    factorPropio.set(r, Math.min(1, maxW / pw0, maxH / (f0 * 1.31)));
  }
  const factorColumna = (r: any) => Math.min(...pintables
    .filter((o: any) => !o.en_forma && Math.abs(Number(o.x) - Number(r.x)) < 1.5 && fsDe(o) === fsDe(r))
    .map((o: any) => factorPropio.get(o) ?? 1));
  const PP: PrimEtq[] = [];   // píldoras: se añaden a P cuando ya están todas las tapas
  for (const r of (E.pildoras || [])) {
    if (enTabla(r)) continue;
    // v354 en_forma: caja exacta y redondeada (precio dentro de un círculo); si no, la tapa
    // es algo mayor que el número viejo para no dejar restos.
    const forma = !!r.en_forma;
    const x = Number(r.x), y = forma ? Number(r.y) : Number(r.y) - Number(r.alto) * 0.12;
    const w = forma ? Number(r.ancho) : Number(r.ancho) * 1.15, h = forma ? Number(r.alto) : Number(r.alto) * 1.25;
    const tapaR = () => {
      if (String(r.color_fondo || '').toLowerCase() === 'none') return;   // v379 hueco vacío: sin tapa
      if (!forma) { tapa(x, y, w, h, r.color_fondo); return; }
      // v356 hueco casi cuadrado = pegatina redonda: la tapa es un círculo.
      const cuad = Math.abs(X(w) - Y(h)) < 0.15 * Math.max(X(w), Y(h));
      P.push({ t: 'rect', x: X(x), y: Y(y), w: X(w), h: Y(h), r: Math.min(X(w), Y(h)) * (cuad ? 0.5 : 0.3), fill: _colorEtq(r.color_fondo) });
    };
    if (conBloque.has(Number(r.product_id))) { tapaR(); continue; }
    const d = D[r.product_id];
    if (!d || d.baja) continue;
    const val = _valorPildora(r, r.campo === 'pvpr' ? d.pvpr : d.pvl, d.pvpr_sage, d.pvl);
    if (val == null) continue;
    tapaR();
    let txt = (r.sin_rotulo ? '' : r.campo === 'pvpr' || r.rotulo_pvpr ? 'PVPR ' : 'PVL ') + eur(val);
    // No pasa de su hueco (ver _anchoMaxPildora) y toda su columna va al mismo tamaño.
    // v360 pegatina (en_forma): su propio tamaño, sin pasar del ancho de la pegatina.
    let fs = fsDe(r) * Math.min(1, factorColumna(r));
    if (forma && Number(r.tam_rel) > 0) {
      const f0 = pt(Number(r.tam_rel) * 0.78);
      fs = f0 * Math.min(1, X(w) * 0.92 / (_anchoTextoEtq(txt, f0, true) + f0 * 0.9));
    }
    // v390 SUELO LEGIBLE: nunca por debajo de PILDORA_MIN. Se agranda hasta lo siguiente impreso
    // (_huecoPildora); si no cabe, sin rótulo; y solo si tampoco, se encoge. Igual en el visor.
    const huecoRel = _huecoPildora(r, vecinos);
    const piso = Math.min(pt(PILDORA_MIN), Y(_techoPildora(r, vecinos, huecoRel)) * 0.92 / 1.31);
    if (!forma && fs < piso) {
      fs = piso;
      // Primero sin salirse de su sitio normal (1,4 veces): si no cabe, fuera el rótulo; solo
      // entonces se alarga hasta lo siguiente impreso (no tapar textos de al lado sin necesidad).
      const normal = X(_anchoMaxPildora(r, vecinos));
      if (_anchoTextoEtq(txt, fs, true) + fs * 0.9 > normal) txt = eur(val);
      const hueco = Math.max(normal, X(huecoRel));
      if (_anchoTextoEtq(txt, fs, true) + fs * 0.9 > hueco) txt = eur(val);
      const pwN = _anchoTextoEtq(txt, fs, true) + fs * 0.9;
      if (pwN > hueco) fs = fs * hueco / pwN;
    }
    const pw = _anchoTextoEtq(txt, fs, true) + fs * 0.9, ph = fs * 1.31;
    const px = forma ? X(x) + Math.max(0, (X(w) - pw) / 2) : X(x), py = Y(y) + Y(h) / 2 - ph / 2, o = fs * 0.08;
    PP.push({ t: 'rect', x: px - o, y: py - o, w: pw + 2 * o, h: ph + 2 * o, r: fs * 0.45 + o, fill: '#ffffff' });
    PP.push({ t: 'rect', x: px, y: py, w: pw, h: ph, r: fs * 0.45, fill: r.color_pildora ? _colorEtq(r.color_pildora) : MAG });
    PP.push({ t: 'text', x: px + fs * 0.45, y: py + ph / 2 + fs * BASE, s: txt, size: fs, bold: true, color: '#ffffff' });
  }
  // v361 Primero TODAS las tapas y después todas las píldoras: antes cada píldora iba justo
  // tras su tapa y la tapa del PVPR de debajo se comía media píldora del PVL (láminas 63,
  // 139 y 202 del catálogo 4). Mismo orden en el visor (.etq-pildora con z-index).
  P.push(...PP);
  // 1b) v352 OFERTAS: el recuadro 'oferta' es el hueco EXACTO de la oferta impresa. Manda la
  //     ficha de bonificaciones: si el artículo no está en ella, se deja lo impreso; si dice
  //     «sin bonificación», se tapa; si no, píldora granate con su texto (en varios renglones
  //     si hace falta, como la impresa; si no cabe, letra más pequeña).
  for (const o of (E.ofertas || [])) {
    if (enTabla(o)) continue;
    const d = D[o.product_id];
    if (!d || d.baja || d.oferta_pildora == null) continue;
    tapa(Number(o.x), Number(o.y), Number(o.ancho), Number(o.alto), o.color_fondo);
    if (!d.oferta_pildora) continue;
    const bx = X(o.x), by = Y(o.y), bw = X(o.ancho), bh = Y(o.alto);
    const partes: TrozoEtq[] = [{ s: 'OFERTA ', bold: false, color: '#ffffff' }, { s: t(d.oferta_pildora), bold: true, color: '#ffffff' }];
    // Letra como la impresa: según el alto de su hueco (no la de los precios, que en láminas
    // apretadas es muy pequeña); luego se encoge si no cabe.
    let fs = Math.min(bh * 0.55, fsBase * 1.6), rr = _partirLineaEtq(partes, fs, bw - fs * 0.9);
    const cabe = (f: number, n: number) => n * f * 1.31 + (n - 1) * f * 0.3 <= bh + 0.5;
    while (fs > fsBase * 0.5 && (!cabe(fs, rr.length) || rr.some(x => x.ancho + fs * 0.9 > bw + 0.5))) {
      fs *= 0.93; rr = _partirLineaEtq(partes, fs, bw - fs * 0.9);
    }
    const ph = fs * 1.31, gap = fs * 0.3;
    const y0 = by + Math.max(0, (bh - (rr.length * ph + (rr.length - 1) * gap)) / 2);
    rr.forEach((ren, i) => {
      const py = y0 + i * (ph + gap), pw = Math.min(bw, ren.ancho + fs * 0.9);
      P.push({ t: 'rect', x: bx, y: py, w: pw, h: ph, r: fs * 0.45, fill: OFERTA_ETQ });
      for (const tr of ren.trozos) P.push({ t: 'text', x: bx + fs * 0.45 + tr.dx, y: py + ph / 2 + fs * BASE, s: tr.s, size: fs, bold: tr.bold, color: tr.color });
    });
  }
  // 2) BLOQUES con sus tapas
  for (const b of (E.bloques || [])) {
    for (const tp of (Array.isArray(b.tapar) ? b.tapar : [])) tapa(tp.x, tp.y, tp.ancho, tp.alto, tp.color);
    const d = D[b.product_id];
    const fs = pt(Number(b.tam_rel) || 1.8);
    const bx = X(b.x), by = Y(b.y), bw = X(b.ancho), bh = Y(b.alto);
    const L = String(b.lineas || 'cn,pvl,pvpr,oferta,iva').split(',');
    const solo = !!d && !d.baja && L.length === 1;
    // Líneas: [trozos {txt, bold, color}], tamaño
    const lineas: { partes: { s: string; bold: boolean; color: string }[]; size: number }[] = [];
    if (!d) lineas.push({ partes: [{ s: 'Sin artículo enlazado', bold: false, color: OSCURO }], size: fs });
    else if (d.baja) lineas.push({ partes: [{ s: 'Ya no disponible', bold: true, color: MAG }], size: fs });
    else for (const k of L) {
      if (k === 'nombre' && d.nombre) lineas.push({ partes: [{ s: t(d.nombre), bold: true, color: OSCURO }], size: fs * 0.85 });
      if (k === 'cn') lineas.push({ partes: [{ s: d.cn ? 'C.N. ' + d.cn : 'C.N. en alta', bold: true, color: OSCURO }], size: fs });
      if (k === 'pvl' && d.pvl != null) lineas.push({ partes: [{ s: 'PVL ', bold: false, color: OSCURO }, { s: eur(d.pvl), bold: true, color: MAG }], size: fs });
      if (k === 'pvpr' && d.pvpr != null) lineas.push({ partes: [{ s: 'PVPR ', bold: false, color: OSCURO }, { s: eur(d.pvpr), bold: true, color: MAG }], size: fs });
      if (k === 'oferta' && d.oferta) lineas.push({ partes: [{ s: 'OFERTA: ' + t(d.oferta), bold: true, color: MAG }], size: fs });
      if (k === 'iva' && d.iva != null) lineas.push({ partes: [{ s: 'IVA ' + String(d.iva).replace('.', ',') + ' %', bold: false, color: '#6b7280' }], size: fs * 0.72 });
    }
    const padX = solo ? 0 : fs * 0.5, padY = solo ? 0 : fs * 0.3, gap = fs * 0.12;
    const innerW = Math.max(1, bw - 2 * padX);
    // Fondo blanco y marco magenta (sin marco si es de una sola línea, como en el visor).
    if (solo) P.push({ t: 'rect', x: bx, y: by, w: bw, h: bh, fill: '#ffffff' });
    else { const lw = fs * 0.12; P.push({ t: 'rect', x: bx + lw / 2, y: by + lw / 2, w: bw - lw, h: bh - lw, r: fs * 0.5, fill: '#ffffff', stroke: MAG, lw }); }
    // Cada línea puede partirse en varios renglones si no cabe a lo ancho.
    const bl = lineas.map(l => ({ l, lh: l.size * 1.1, rs: _partirLineaEtq(l.partes, l.size, innerW) }));
    const total = bl.reduce((a, q) => a + q.lh * q.rs.length, 0) + gap * Math.max(0, lineas.length - 1);
    let cy = by + Math.max(padY, (bh - total) / 2);
    for (const q of bl) {
      for (const rg of q.rs) {
        if (cy + q.lh > by + bh + 0.5) break;     // lo que no cabe no se pinta (como overflow:hidden)
        const x0 = solo ? bx + (bw - rg.ancho) / 2 : bx + padX;
        for (const tz of rg.trozos) {
          const s = tz.s.replace(/ +$/, '');
          if (s) P.push({ t: 'text', x: x0 + tz.dx, y: cy + q.lh / 2 + q.l.size * BASE, s, size: q.l.size, bold: tz.bold, color: tz.color });
        }
        cy += q.lh;
      }
      cy += gap;
    }
  }
  // 4) v391 RÓTULO VIVO (portada): tapa y texto centrado (mes, año y versión del catálogo).
  if (E.rotulo && E.rotulo.texto) {
    const R = E.rotulo, rx = X(R.x), ry = Y(R.y), rw = X(R.ancho), rh = Y(R.alto);
    P.push({ t: 'rect', x: rx, y: ry, w: rw, h: rh, fill: _colorEtq(R.fondo || '#ffffff') });
    let fs = rh * 0.62;
    const tw0 = _anchoTextoEtq(t(R.texto), fs, true);
    if (tw0 > rw * 0.96) fs = fs * rw * 0.96 / tw0;
    const tw = _anchoTextoEtq(t(R.texto), fs, true);
    P.push({ t: 'text', x: rx + (rw - tw) / 2, y: ry + rh / 2 + fs * BASE, s: t(R.texto), size: fs, bold: true, color: _colorEtq(R.color || '#2b2a29') });
  }
  // 3) ARTÍCULOS DE BAJA: velo blanco y banda roja girada «Ya no disponible».
  for (const z of (E.zonas_baja || [])) {
    const zx = X(z.x), zy = Y(z.y), zw = X(z.ancho), zh = Y(z.alto);
    P.push({ t: 'rect', x: zx, y: zy, w: zw, h: zh, fill: '#ffffff', op: 0.72 });
    const fs = pt(2.2), txt = 'Ya no disponible';
    const tw = _anchoTextoEtq(txt, fs, true), pw = tw + fs * 1.4, ph = fs * 1.5;
    const cx = zx + zw / 2, cyy = zy + zh / 2, rot = { a: -8, cx, cy: cyy };
    P.push({ t: 'rect', x: cx - pw / 2, y: cyy - ph / 2, w: pw, h: ph, r: fs * 0.4, fill: '#b91c1c', rot });
    P.push({ t: 'text', x: cx - tw / 2, y: cyy + fs * BASE, s: txt, size: fs, bold: true, color: '#ffffff', rot });
  }
  return P;
}

// Pintor PDF (pdfkit, en vector: el texto sale nítido a cualquier zoom).
function _pintarEtiquetaPdf(doc: any, E: any, pageW: number, pageH: number): void {
  for (const p of _disenoEtiqueta(E, pageW, pageH)) {
    doc.save();
    if (p.rot) doc.rotate(p.rot.a, { origin: [p.rot.cx, p.rot.cy] });
    if (p.t === 'img') {
      doc.image(p.buf, p.x, p.y, { width: p.w, height: p.h });
    } else if (p.t === 'rect') {
      if (p.r) doc.roundedRect(p.x, p.y, p.w, p.h, p.r); else doc.rect(p.x, p.y, p.w, p.h);
      if (p.op != null) doc.fillOpacity(p.op);
      if (p.stroke) doc.lineWidth(p.lw || 1).fillAndStroke(p.fill, p.stroke); else doc.fill(p.fill);
    } else {
      doc.font(p.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(p.size).fillColor(p.color)
        .text(p.s, p.x, p.y, { lineBreak: false, baseline: 'alphabetic' });
    }
    doc.restore();
  }
}

// Pintor IMAGEN: SVG del tamaño de la lámina (W×H píxeles) para componer encima con sharp.
function _svgEtiqueta(E: any, W: number, H: number): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const n = (v: number) => (Math.round(v * 100) / 100).toString();
  const els = _disenoEtiqueta(E, W, H).map(p => {
    const rot = p.rot ? ` transform="rotate(${p.rot.a} ${n(p.rot.cx)} ${n(p.rot.cy)})"` : '';
    if (p.t === 'img') return '';   // las tablas se pegan aparte con sharp (_ponerEtiquetaEnImagen)
    if (p.t === 'rect') {
      return `<rect x="${n(p.x)}" y="${n(p.y)}" width="${n(p.w)}" height="${n(p.h)}"${p.r ? ` rx="${n(p.r)}"` : ''} fill="${p.fill}"`
        + (p.op != null ? ` fill-opacity="${p.op}"` : '') + (p.stroke ? ` stroke="${p.stroke}" stroke-width="${n(p.lw || 1)}"` : '') + `${rot}/>`;
    }
    return `<text x="${n(p.x)}" y="${n(p.y)}" font-family="Liberation Sans, Arial, Helvetica, DejaVu Sans, sans-serif" font-weight="${p.bold ? 700 : 400}"`
      + ` font-size="${n(p.size)}" fill="${p.color}" xml:space="preserve"${rot}>${esc(p.s)}</text>`;
  }).join('');
  return `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${els}</svg>`;
}

// Pone la etiqueta encima de una lámina ya montada (PNG). Si algo falla, la lámina tal cual.
async function _ponerEtiquetaEnImagen(buf: Buffer, E: any): Promise<Buffer> {
  try {
    const m = await sharp(buf).metadata();
    const W = m.width || 0, H = m.height || 0;
    if (!W || !H) return buf;
    // Primero las tablas vivas (debajo), después el resto de la etiqueta.
    const capas: sharp.OverlayOptions[] = [];
    for (const tb of (E.tablas || [])) {
      if (!tb.png) continue;
      const left = Math.round(tb.x / 100 * W), top = Math.round(tb.y / 100 * H);
      const tw = Math.max(1, Math.round(tb.wRel / 100 * W)), th = Math.max(1, Math.round(tb.hRel / 100 * H));
      if (left >= W || top >= H) continue;
      let img = await sharp(tb.png).resize(tw, th, { fit: 'fill' }).png().toBuffer();
      const cw = Math.min(tw, W - left), ch = Math.min(th, H - top);
      if (cw < tw || ch < th) img = await sharp(img).extract({ left: 0, top: 0, width: cw, height: ch }).png().toBuffer();
      capas.push({ input: img, left, top });
    }
    capas.push({ input: Buffer.from(_svgEtiqueta(E, W, H)), top: 0, left: 0 });
    // v361 Sobre BLANCO: 69 láminas tienen fondo transparente y las tapas son blancas. En un
    // visor oscuro (WhatsApp en modo oscuro) el fondo salía negro y cada tapa, un parche blanco.
    // El visor y el PDF ya las ponen sobre blanco; la imagen descargada, también.
    const conCapas = await sharp(buf).composite(capas).png().toBuffer();
    return await sharp(conCapas).flatten({ background: '#ffffff' }).png().toBuffer();
  } catch (e) {
    console.error('[etiqueta-imagen] Fallo:', (e as Error).message);
    return buf;
  }
}

// POST marcar/desmarcar una lamina como revisada con la etiqueta nueva (admin real).
app.post('/api/sheets/:sheetId/etiqueta-revisada', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const si = req.body?.revisada !== false;
    const r = await pool.query(
      `UPDATE sheets SET etiqueta_revisada_at = ${si ? 'NOW()' : 'NULL'}, etiqueta_revisada_por = $2
        WHERE id = $1 RETURNING etiqueta_revisada_at`, [Number(req.params.sheetId), si ? (req.user?.name || null) : null]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Lámina no encontrada' }); return; }
    res.json({ success: true, revisada_at: r.rows[0].etiqueta_revisada_at });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// GET resumen de la etiqueta nueva de un catalogo: cuantas laminas revisadas y cuales faltan.
app.get('/api/catalogs/:id/etiqueta-nueva', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const c = await pool.query(`SELECT id, name, COALESCE(etiqueta_nueva,'no') AS estado FROM catalogs WHERE id = $1`, [id]);
    if (!c.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    const l = (await pool.query(
      `SELECT s.id, s.orden, s.titulo, s.etiqueta_revisada_at,
              (SELECT count(*) FROM lamina_recuadro r WHERE r.sheet_id = s.id AND r.activo)::int AS n_pildoras,
              (SELECT count(*) FROM lamina_etiqueta e WHERE e.sheet_id = s.id AND e.activo)::int AS n_bloques,
              (SELECT count(*) FROM sheet_zones z WHERE z.sheet_id = s.id AND z.product_id IS NOT NULL)::int AS n_productos
         FROM sheets s WHERE s.catalog_id = $1 AND NOT COALESCE(s.oculta, FALSE) ORDER BY s.orden, s.id`, [id])).rows;
    res.json({
      success: true, catalogo: c.rows[0], laminas: l,
      total: l.length, revisadas: l.filter((x: any) => x.etiqueta_revisada_at).length,
      con_etiqueta: l.filter((x: any) => x.n_pildoras + x.n_bloques > 0).length
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// PUT estado de la etiqueta nueva de un catalogo: 'no' | 'prueba' | 'activa' (admin real).
// 'activa' = la ven TODOS los comerciales: solo cuando Fernando lo decida.
app.put('/api/catalogs/:id/etiqueta-nueva', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const estado = String(req.body?.estado || '');
    if (!['no', 'prueba', 'activa'].includes(estado)) { res.status(400).json({ success: false, error: 'estado: no | prueba | activa' }); return; }
    const r = await pool.query(`UPDATE catalogs SET etiqueta_nueva = $2, updated_at = NOW() WHERE id = $1 RETURNING id, etiqueta_nueva`, [Number(req.params.id), estado]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Catálogo no encontrado' }); return; }
    res.json({ success: true, estado: r.rows[0].etiqueta_nueva });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Bloques de etiqueta: crear / cambiar / quitar (admin real).
function _bloqueCampos(b: any): { cols: string[]; vals: any[] } {
  const cols: string[] = []; const vals: any[] = [];
  const push = (c: string, v: any) => { if (v !== undefined) { cols.push(c); vals.push(v); } };
  if (b.product_id !== undefined) push('product_id', b.product_id ? Number(b.product_id) : null);
  ['x', 'y', 'ancho', 'alto', 'tam_rel'].forEach(k => { if (b[k] !== undefined && Number.isFinite(Number(b[k]))) push(k, Number(b[k])); });
  if (b.lineas !== undefined) {
    const ok = String(b.lineas).split(',').map(s => s.trim()).filter(s => ['nombre', 'cn', 'pvl', 'pvpr', 'oferta', 'iva'].includes(s));
    push('lineas', ok.join(',') || 'cn,pvl,pvpr,oferta,iva');
  }
  if (b.tapar !== undefined) {
    const arr = Array.isArray(b.tapar) ? b.tapar.slice(0, 12).map((t: any) => ({
      x: Number(t.x), y: Number(t.y), ancho: Number(t.ancho), alto: Number(t.alto),
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(t.color || '')) ? String(t.color) : '#ffffff'
    })).filter((t: any) => [t.x, t.y, t.ancho, t.alto].every(Number.isFinite)) : [];
    push('tapar', JSON.stringify(arr));
  }
  if (b.activo !== undefined) push('activo', !!b.activo);
  return { cols, vals };
}
app.post('/api/sheets/:sheetId/etiquetas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    if (![b.x, b.y, b.ancho, b.alto].every((v: any) => Number.isFinite(Number(v)))) { res.status(400).json({ success: false, error: 'x/y/ancho/alto obligatorios (%)' }); return; }
    const { cols, vals } = _bloqueCampos(b);
    const allCols = ['sheet_id', ...cols]; const allVals = [Number(req.params.sheetId), ...vals];
    const r = await pool.query(`INSERT INTO lamina_etiqueta (${allCols.join(',')}) VALUES (${allVals.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`, allVals);
    res.json({ success: true, bloque: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
app.put('/api/etiquetas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { cols, vals } = _bloqueCampos(req.body || {});
    if (!cols.length) { res.status(400).json({ success: false, error: 'nada que actualizar' }); return; }
    vals.push(Number(req.params.id));
    const r = await pool.query(`UPDATE lamina_etiqueta SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    res.json({ success: true, bloque: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
app.delete('/api/etiquetas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`DELETE FROM lamina_etiqueta WHERE id = $1 RETURNING id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrado' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// POST muestrear: dada una caja aproximada (%), afina caja + colores + tamano de fuente
// leyendo el PNG real. No guarda nada; solo devuelve la sugerencia para el editor.
app.post('/api/sheets/:sheetId/recuadros/muestrear', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const s = await pool.query('SELECT imagen_path FROM sheets WHERE id=$1', [sheetId]);
    if (!s.rows.length) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) { res.status(400).json({ success: false, error: 'Imagen no existe en disco' }); return; }
    const b = req.body || {};
    const caja = { x: Number(b.x), y: Number(b.y), ancho: Number(b.ancho), alto: Number(b.alto) };
    if ([caja.x, caja.y, caja.ancho, caja.alto].some(v => !Number.isFinite(v))) { res.status(400).json({ success: false, error: 'caja invalida' }); return; }
    // modo 'manual': la caja dibujada por el usuario manda (solo se ajusta a la tinta).
    const ref = await refinarRecuadroPrecio(abs, caja, undefined, 'manual');
    if (!ref) { res.status(422).json({ success: false, error: 'No se detecto texto en esa zona (ajusta la caja sobre el numero)' }); return; }
    res.json({ success: true, sugerencia: ref });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// POST detectar precios con IA: localiza cada numero de precio, lo afina con sharp,
// lo casa con un producto de la lamina y crea los recuadros (origen=ia) para revisar.
app.post('/api/sheets/:sheetId/detect-precios-ia', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await detectarPreciosLamina(Number(req.params.sheetId));
    if (r.error) { res.status(r.status || 500).json({ success: false, error: r.error }); return; }
    res.json({ success: true, ...r });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// v380 El cuerpo de «Detectar precios» como funcion: lo usa tambien la etiqueta automatica.
// v389 soloZonas: pastillas SOLO para esas zonas (artículo recién entrado en Sage). Los precios se
// reparten igual entre TODAS las zonas de la lámina (también las que no tienen artículo), para que
// el de otra tarjeta no caiga en la nuestra; no se borra ni se iguala nada de las demás, y lo que se
// crea queda pendiente_nuevo (el comercial no lo ve hasta que el admin lo aprueba).
async function detectarPreciosLamina(sheetId: number, auto = false, soloZonas: number[] | null = null): Promise<any> {
  {
    const s = await pool.query('SELECT imagen_path, catalog_id FROM sheets WHERE id=$1', [sheetId]);
    if (!s.rows.length) return { status: 404, error: 'Lamina no encontrada' };
    const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) return { status: 400, error: 'Imagen no existe en disco' };
    // v386 Etiqueta automática: la caja sale del BLOQUE DE TINTA del precio y la letra del
    // tamaño de las pastillas ya revisadas del catálogo (ver _cajaPorTinta / _tamPildoraCatalogo).
    const imgAuto = auto ? await _imagenGris(abs) : null;
    const tamAuto = auto ? await _tamPildoraCatalogo(Number(s.rows[0].catalog_id)) : null;

    // Zonas de producto YA verificadas (product_id correcto y aprobado a mano) + precios BD.
    // ANCLAMOS TODO A ELLAS: el precio se busca DENTRO de su zona -> el product_id sale de
    // la zona (garantia), nunca de un CN que la IA pudiera leer mal.
    const zr = await pool.query(
      `SELECT z.id AS zone_id, z.product_id, z.x, z.y, z.ancho, z.alto,
              p.codigo AS producto_codigo,
              COALESCE(p.precio_pvf_1, p.precio_pvf)  AS bd_pvf,
              COALESCE(p.precio_pvpr_1, p.precio_pvp) AS bd_pvpr,
              (SELECT max(l.pvl)  FROM tarifa_lab_linea l JOIN tarifa_lab t ON t.id = l.tarifa_id AND t.activa WHERE l.product_id = z.product_id) AS tar_pvl,
              (SELECT max(l.pvpr) FROM tarifa_lab_linea l JOIN tarifa_lab t ON t.id = l.tarifa_id AND t.activa WHERE l.product_id = z.product_id) AS tar_pvpr
         FROM sheet_zones z ${soloZonas ? 'LEFT' : ''} JOIN products p ON p.id = z.product_id
        WHERE z.sheet_id = $1 ${soloZonas ? '' : 'AND z.product_id IS NOT NULL'}`, [sheetId]);
    const zonas = zr.rows;
    const soloDig = (s: any) => String(s || '').replace(/\D/g, '');

    const detec = await detectarPreciosIA(abs);
    if (detec === null) return { status: 500, error: 'La IA no respondio: ' + (ultimoErrorIA() || '') };
    // v382 La caja de la lamina entera puede ir muy desviada: se afina cada precio con la
    // cuadricula (afinarCajaPrecioIA) ANTES de repartirlos por zonas.
    for (const d of detec) {
      if (typeof d.valor !== 'number' || !(d.valor > 0)) continue;
      const a = await afinarCajaPrecioIA(abs, d.box, d.valor);
      if (a) d.box = a;
    }

    // Separador decimal de la lamina por MAYORIA de lo que leyo la IA (consistencia).
    const nComa = detec.filter(d => d.sep_decimal === ',').length;
    const sepLamina = nComa > detec.length / 2 ? ',' : '.';

    // Asignar cada precio a su zona con robustez de REJILLA: misma COLUMNA (el centro-x del
    // precio cae en el rango-x de la zona) + zona verticalmente MAS CERCANA. Asi no cruza de
    // columna aunque la IA desvie un poco las coordenadas, y captura el precio aunque quede
    // justo bajo el recuadro. Sin columna que encaje o demasiado lejos -> se DESCARTA.
    const porZona = new Map<number, any[]>();
    let descartados_fuera = 0;
    const gapV = (z: any, cyp: number) => (cyp >= z.y && cyp <= z.y + z.alto) ? 0 : Math.min(Math.abs(cyp - z.y), Math.abs(cyp - (z.y + z.alto)));
    for (const d of detec) {
      const cxp = d.box.x + d.box.width / 2, cyp = d.box.y + d.box.height / 2;
      // 1) columna: zonas cuyo intervalo x contiene el centro-x del precio
      let cand = zonas.filter((z: any) => cxp >= z.x && cxp <= z.x + z.ancho);
      // 2) si ninguna columna encaja, permitir un pequeño margen lateral (2%)
      if (!cand.length) cand = zonas.filter((z: any) => cxp >= z.x - 2 && cxp <= z.x + z.ancho + 2);
      if (!cand.length) { descartados_fuera++; continue; }
      // zona de esa columna con menor distancia vertical
      let best: any = null, bestG = 1e9;
      for (const z of cand) { const g = gapV(z, cyp); if (g < bestG) { bestG = g; best = z; } }
      // demasiado lejos verticalmente (no es su precio) -> descartar. Tope = alto de la zona + 3%.
      if (!best || bestG > best.alto + 3) { descartados_fuera++; continue; }
      if (!porZona.has(best.zone_id)) porZona.set(best.zone_id, []);
      porZona.get(best.zone_id)!.push(d);
    }

    // Borra los recuadros IA previos de esta lamina (respeta los manuales)
    if (soloZonas) await pool.query(`DELETE FROM lamina_recuadro WHERE sheet_id=$1 AND origen='ia' AND zone_id = ANY($2::int[])`, [sheetId, soloZonas]);
    else await pool.query(`DELETE FROM lamina_recuadro WHERE sheet_id=$1 AND origen='ia'`, [sheetId]);

    let creados = 0, con_revisar = 0; const detalle: any[] = [];
    for (const z of zonas) {
      if (soloZonas && (!soloZonas.includes(z.zone_id) || !z.product_id)) continue;
      let dets = porZona.get(z.zone_id) || [];
      if (!dets.length) continue;
      // v384 Tarjeta con varios tamaños (VCS gel-champú 100 ml y 500 ml): la zona es de UN
      // artículo, pero le caen los precios de los dos. Si alguno se parece (±25 %) a un precio
      // de la BD del artículo, los que no se parecen son de otro artículo y se descartan.
      if (dets.length > 1) {
        const bd = [z.bd_pvf, z.bd_pvpr, z.tar_pvl, z.tar_pvpr].map((v: any) => Number(v)).filter((v: number) => v > 0);
        const cerca = (d: any) => typeof d.valor === 'number' && bd.some((b: number) => Math.abs(d.valor - b) / b <= 0.25);
        if (bd.length && dets.some(cerca)) { descartados_fuera += dets.filter(d => !cerca(d)).length; dets = dets.filter(cerca); }
      }
      // Refinar cada precio de esta zona, RECORTANDO a la zona (+margen para el precio que
      // cae justo bajo el recuadro). El margen es pequeño: no llega a la fila vecina (~28%).
      const clipZona = { x: z.x - 1, y: z.y - 1, ancho: z.ancho + 2, alto: z.alto + 5 };
      const refs: any[] = [];
      for (const d of dets) {
        // v384 El precio ya se ha asignado a esta zona (columna + cercanía): el recorte se
        // amplía para contenerlo entero aunque caiga algo más abajo del margen (VCS: 8,44 € en y 96 %).
        const bajo = Math.max(clipZona.y + clipZona.alto, d.box.y + d.box.height + 1);
        const clip = { ...clipZona, alto: bajo - clipZona.y };
        const ref = await refinarRecuadroPrecio(abs, { x: d.box.x, y: d.box.y, ancho: d.box.width, alto: d.box.height }, clip);
        if (ref && imgAuto) {
          const g = _cajaPorTinta(imgAuto, d.box.x + d.box.width / 2, d.box.y + d.box.height / 2);
          if (g) {
            // La tapa del visor mide ancho × 1,15 y alto × 1,25: se calcula para que tape justo el bloque.
            const alto = (g.y1 - g.y0) / 1.25, cy = (g.y0 + g.y1) / 2;
            Object.assign(ref, { x: +g.x0.toFixed(3), ancho: +((g.x1 - g.x0) / 1.15).toFixed(3), alto: +alto.toFixed(3), y: +(cy - alto / 2).toFixed(3),
              ancho_max: g.xSig != null ? +Math.max(g.x1 - g.x0, g.xSig - 0.3 - g.x0).toFixed(3) : null });
          }
          if (tamAuto) ref.tam_rel = tamAuto;
        }
        if (ref) refs.push({ ref, valorIA: (typeof d.valor === 'number' ? d.valor : null), tipoIA: d.tipo, cnIA: soloDig(d.codigo_nacional) });
      }
      if (!refs.length) continue;
      // Nos quedamos como mucho con 2 (P.V.L. y P.V.P.R.): los 2 de mayor tam_rel (los precios
      // principales; descarta restos pequeños dentro de la zona).
      refs.sort((a, b) => b.ref.tam_rel - a.ref.tam_rel);
      const usar = refs.slice(0, 2);

      // CRUCE de señales para asignar pvf/pvpr y medir confianza.
      const cnMismatch = usar.some(u => u.cnIA && u.cnIA.length >= 5 && soloDig(z.producto_codigo) &&
        !(u.cnIA === soloDig(z.producto_codigo) || u.cnIA.slice(0, 6) === soloDig(z.producto_codigo).slice(0, 6)));

      let asign: { u: any; campo: string; conf: number; nota: string[]; revisar: boolean }[] = [];
      if (usar.length >= 2) {
        // Orden VERTICAL (arriba = pvf) y orden de VALOR (menor = pvf, invariante: PVL<PVPR).
        const porY = [...usar].sort((a, b) => a.ref.y - b.ref.y);
        const conValor = usar.every(u => u.valorIA != null);
        const porVal = [...usar].sort((a, b) => (a.valorIA ?? 0) - (b.valorIA ?? 0));
        // pvf = el de arriba; comprobamos si coincide con el de menor valor y con la etiqueta IA.
        const pvfBox = porY[0], pvprBox = porY[1];
        const valorOK = !conValor || (porVal[0] === pvfBox && porVal[1] === pvprBox);
        for (const [box, campo] of [[pvfBox, 'pvf'], [pvprBox, 'pvpr']] as [any, string][]) {
          const nota: string[] = []; let conf = 100;
          if (!valorOK) { conf -= 45; nota.push('orden vertical/valor no coincide'); }
          const tipoEsperado = campo === 'pvpr' ? 'pvpr' : 'pvl';
          if (box.tipoIA && box.tipoIA !== tipoEsperado && box.tipoIA !== (campo === 'pvf' ? 'pvl' : 'pvpr')) { conf -= 15; nota.push('etiqueta IA distinta'); }
          asign.push({ u: box, campo, conf, nota, revisar: false });
        }
      } else {
        const u = usar[0];
        // 1 solo precio: decidir campo por la etiqueta IA; si no, por cercania de valor a BD.
        let campo = u.tipoIA === 'pvpr' ? 'pvpr' : 'pvf';
        const nota: string[] = []; let conf = 85;
        if (u.valorIA != null && z.bd_pvf != null && z.bd_pvpr != null) {
          const dF = Math.abs(u.valorIA - Number(z.bd_pvf)), dP = Math.abs(u.valorIA - Number(z.bd_pvpr));
          const campoValor = dF <= dP ? 'pvf' : 'pvpr';
          if (campoValor !== campo) { conf -= 20; nota.push('etiqueta y valor no coinciden'); campo = campoValor; }
        }
        nota.push('solo se detecto 1 de los 2 precios');
        asign.push({ u, campo, conf, nota, revisar: false });
      }

      // Cruces finales por caja: CN, valor impreso vs BD, y coherencia de datos BD.
      for (const a of asign) {
        const bd = a.campo === 'pvpr' ? (z.bd_pvpr != null ? Number(z.bd_pvpr) : null) : (z.bd_pvf != null ? Number(z.bd_pvf) : null);
        if (cnMismatch) { a.conf -= 20; a.nota.push('CN leido ≠ codigo del producto'); }
        if (a.u.valorIA != null && bd != null && bd > 0) {
          const r = a.u.valorIA / bd;
          if (r < 0.5 || r > 2) { a.conf -= 20; a.nota.push('valor impreso (' + a.u.valorIA + ') lejos del BD (' + bd + ')'); }
        }
        // Dato BD dudoso: PVPR deberia ser > PVF (IVA). Si no, avisar para validar el dato.
        if (a.campo === 'pvpr' && z.bd_pvf != null && z.bd_pvpr != null && Number(z.bd_pvpr) <= Number(z.bd_pvf) * 1.03) {
          a.conf -= 15; a.nota.push('BD: PVPR≈PVF (dato dudoso)');
        }
        if (bd == null) { a.conf -= 15; a.nota.push('sin precio en BD'); }
        a.revisar = a.conf < 75;
      }

      for (const a of asign) {
        const ref = a.u.ref;
        const ins = await pool.query(
          `INSERT INTO lamina_recuadro
            (sheet_id, zone_id, product_id, campo, x, y, ancho, alto, color_fondo, color_texto, tam_rel, alinear, sep_decimal, origen, confianza, revisar, nota, valor_impreso, ancho_max, pendiente_nuevo)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ia',$14,$15,$16,$17,$18,$19) RETURNING id`,
          [sheetId, z.zone_id, z.product_id, a.campo,
           ref.x, ref.y, ref.ancho, ref.alto, ref.color_fondo, ref.color_texto, ref.tam_rel, ref.alinear, sepLamina,
           Math.max(0, a.conf), a.revisar, a.nota.join('; ').slice(0, 200) || null, a.u.valorIA, ref.ancho_max ?? null, !!soloZonas]);
        creados++; if (a.revisar) con_revisar++;
        detalle.push({ product_id: z.product_id, codigo: z.producto_codigo, campo: a.campo, confianza: Math.max(0, a.conf), revisar: a.revisar, nota: a.nota.join('; '), recuadro_id: ins.rows[0].id });
      }
    }
    // Los precios de una MISMA COLUMNA de tabla van todos del mismo tamaño en el papel.
    // La IA los mide uno a uno y de vez en cuando se pasa (pilla la raya de la tabla o
    // el rabo de una coma) y ese precio sale gigante. Se igualan al terminar.
    const igualados = soloZonas ? 0 : await homogeneizarRecuadrosLamina(sheetId);
    return { creados, con_revisar, total_detectados: detec.length, descartados_fuera, zonas_producto: zonas.length, igualados, detalle };
  }
}

// ============================================================================
// IGUALAR EL TAMANO DE LOS PRECIOS DE UNA LAMINA
// En una tabla de precios todos los numeros de una columna tienen el mismo cuerpo.
// La IA estima el tamano midiendo la mancha de tinta de CADA numero, asi que basta
// con que en uno se cuele un pixel de la linea de la tabla para que salga enorme.
// Aqui se agrupan por columna (misma x) y se lleva a los raros a la MEDIANA del grupo.
// Solo se tocan los de origen 'ia': lo que el admin haya ajustado a mano no se pisa.
// ============================================================================
async function homogeneizarRecuadrosLamina(sheetId: number): Promise<number> {
  // OJO: se miran TODOS los recuadros, no solo los de origen 'ia'. Aunque el admin haya
  // dibujado la caja a mano, el TAMANO de letra lo calcula igual el refinado automatico
  // midiendo la mancha de tinta, asi que sufre exactamente el mismo despiste.
  const r = await pool.query(
    `SELECT id, x, y, ancho, alto, tam_rel, campo FROM lamina_recuadro
      WHERE sheet_id = $1 AND activo = TRUE ORDER BY y, x`, [sheetId]);
  const recs = r.rows;
  if (recs.length < 3) return 0;

  // Se agrupa por TIPO de precio, no por posicion. Una lamina puede ser una tabla de
  // columnas (Hypafix) o una cuadricula de productos sueltos (BETER manicura); en las
  // dos, el precio PRINCIPAL (pvf) va todo del mismo cuerpo de letra y el SECUNDARIO
  // (pvpr) de otro. Agrupar por columna X fallaba en la cuadricula: mezclaba pvf y pvpr
  // de productos distintos. La clave real es el campo.
  const porCampo: Record<string, any[]> = {};
  for (const rec of recs) {
    const k = rec.campo || 'pvf';
    (porCampo[k] = porCampo[k] || []).push(rec);
  }

  const mediana = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  let cambiados = 0;
  for (const g of Object.values(porCampo)) {
    if (g.length < 3) continue;   // con dos no hay "normal" que valga
    const medTam = mediana(g.map(x => Number(x.tam_rel)));
    const medAlto = mediana(g.map(x => Number(x.alto)));
    // Solo si la MAYORIA clara comparte tamaño. Si la lamina tuviera dos tablas de
    // cuerpos distintos a proposito (raro), no habria mayoria y no se toca nada:
    // preferimos no igualar a igualar mal.
    const enNorma = g.filter(x => Math.abs(Number(x.tam_rel) - medTam) / medTam <= 0.08).length;
    if (enNorma / g.length < 0.7) continue;
    for (const rec of g) {
      const desvia = Math.abs(Number(rec.tam_rel) - medTam) / medTam > 0.08;
      if (!desvia) continue;
      // El alto se lleva tambien a la mediana manteniendo el CENTRO del numero: si no,
      // la tapa se desplaza y deja ver un trozo del precio viejo.
      const centroY = Number(rec.y) + Number(rec.alto) / 2;
      const nuevaY = +(centroY - medAlto / 2).toFixed(3);
      await pool.query(
        `UPDATE lamina_recuadro SET tam_rel = $1, alto = $2, y = $3, updated_at = NOW() WHERE id = $4`,
        [medTam, medAlto, nuevaY, rec.id]);
      cambiados++;
    }
  }
  return cambiados;
}

// Igualar los precios de UNA lamina (boton del editor).
app.post('/api/sheets/:id/recuadros/igualar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) { res.status(400).json({ success: false, error: 'Parametro id invalido' }); return; }
    const igualados = await homogeneizarRecuadrosLamina(id);
    res.json({ success: true, igualados });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Igualar los precios de TODO un catalogo de una vez (para lo que ya esta montado).
app.post('/api/catalogs/:id/recuadros/igualar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) { res.status(400).json({ success: false, error: 'Parametro id invalido' }); return; }
    const sheets = await pool.query(
      `SELECT DISTINCT s.id FROM sheets s
         JOIN lamina_recuadro r ON r.sheet_id = s.id AND r.activo = TRUE
        WHERE s.catalog_id = $1
        UNION
       SELECT DISTINCT s.id FROM express_sheets es
         JOIN sheets s ON s.id = es.sheet_id
         JOIN lamina_recuadro r ON r.sheet_id = s.id AND r.activo = TRUE
        WHERE es.express_catalog_id = $1`, [id]);
    let igualados = 0, laminasTocadas = 0;
    for (const row of sheets.rows) {
      const n = await homogeneizarRecuadrosLamina(Number(row.id));
      if (n > 0) { igualados += n; laminasTocadas++; }
    }
    res.json({ success: true, igualados, laminas_tocadas: laminasTocadas, laminas_revisadas: sheets.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// F4 OFERTAS / CAMPANAS (ventana inicio-fin) — CRUD + resolucion vigente
// ============================================================================

// Etiqueta a mostrar en el visor segun el tipo de oferta.
function labelOferta(o: any): string {
  if (o.texto) return String(o.texto);
  if (o.tipo === 'descuento' && o.valor != null) {
    const v = Number(o.valor);
    return '-' + (Number.isInteger(v) ? v : v.toFixed(2).replace('.', ',')) + '%';
  }
  if (o.tipo === 'bonificacion') return 'Bonificación';
  return 'Oferta';
}

// Especificidad del ambito (producto manda sobre familia/marca/todos en conflicto).
function especificidad(ambito: string): number {
  return ambito === 'producto' ? 3 : ambito === 'familia' ? 2 : ambito === 'marca' ? 1 : 0;
}

// Normaliza los campos de una DEVOLUCION que llegan del cliente. Si la anotacion no es
// una devolucion, todo va a null (para no ensuciar las lineas normales de pedido).
function _parseDevFields(body: any, tipoFinal: string) {
  if (tipoFinal !== 'devolucion') {
    return { estado: null, motivo: null, resolucion: null, cambioProd: null, cambioMotivo: null, retirada: null };
  }
  const estado = ['bueno', 'caducado', 'roto'].includes(String(body.dev_estado)) ? String(body.dev_estado) : null;
  const resolucion = ['mismo', 'otro', 'abono'].includes(String(body.dev_resolucion)) ? String(body.dev_resolucion) : null;
  const motivo = body.dev_motivo ? String(body.dev_motivo).trim().substring(0, 300) : null;
  const esOtro = resolucion === 'otro';
  const cambioProd = (esOtro && body.dev_cambio_producto) ? String(body.dev_cambio_producto).trim().substring(0, 200) : null;
  const cambioMotivo = (esOtro && body.dev_cambio_motivo) ? String(body.dev_cambio_motivo).trim().substring(0, 300) : null;
  // Por defecto se asume retirada (el comercial se lleva el genero); solo false si lo dice explicito.
  const retirada = body.dev_retirada === false ? false : true;
  return { estado, motivo, resolucion, cambioProd, cambioMotivo, retirada };
}
// Devuelve los 6 valores de devolucion en el ORDEN de las columnas del INSERT.
function _devTuple(d: ReturnType<typeof _parseDevFields>) {
  return [d.estado, d.motivo, d.resolucion, d.cambioProd, d.cambioMotivo, d.retirada];
}

// Resuelve la oferta VIGENTE hoy para varios productos. Devuelve mapa product_id -> oferta.
async function ofertasVigentesLote(productIds: number[]): Promise<Record<number, any>> {
  const out: Record<number, any> = {};
  if (!productIds.length) return out;
  // Datos de los productos (familia/marca) para casar ofertas de grupo.
  const pr = await pool.query(`SELECT id, familia, marca FROM products WHERE id = ANY($1::int[])`, [productIds]);
  const prod: Record<number, any> = {}; pr.rows.forEach((p: any) => { prod[p.id] = p; });
  const marcas = Array.from(new Set(pr.rows.map((p: any) => p.marca).filter(Boolean)));
  const familias = Array.from(new Set(pr.rows.map((p: any) => p.familia).filter(Boolean)));
  // Ofertas activas y vigentes HOY que puedan aplicar a este conjunto.
  const ofs = await pool.query(
    `SELECT * FROM oferta
      WHERE activo = TRUE AND fecha_inicio <= CURRENT_DATE AND fecha_fin >= CURRENT_DATE
        AND (
          ambito = 'todos'
          OR (ambito = 'producto' AND product_id = ANY($1::int[]))
          OR (ambito = 'marca'    AND marca   = ANY($2::text[]))
          OR (ambito = 'familia'  AND familia = ANY($3::text[]))
        )`,
    [productIds, marcas.length ? marcas : [''], familias.length ? familias : ['']]);
  // Elegir la MEJOR por producto: especificidad -> prioridad -> mas reciente.
  const mejor = (a: any, b: any) => {
    const ea = especificidad(a.ambito), eb = especificidad(b.ambito);
    if (ea !== eb) return ea > eb ? a : b;
    if (a.prioridad !== b.prioridad) return a.prioridad > b.prioridad ? a : b;
    return new Date(a.fecha_inicio) >= new Date(b.fecha_inicio) ? a : b;
  };
  for (const id of productIds) {
    const p = prod[id]; if (!p) continue;
    let win: any = null;
    for (const o of ofs.rows) {
      const aplica = o.ambito === 'todos'
        || (o.ambito === 'producto' && o.product_id === id)
        || (o.ambito === 'marca' && o.marca && o.marca === p.marca)
        || (o.ambito === 'familia' && o.familia && o.familia === p.familia);
      if (!aplica) continue;
      win = win ? mejor(win, o) : o;
    }
    if (win) out[id] = { id: win.id, tipo: win.tipo, valor: win.valor, texto: win.texto, label: labelOferta(win), color: win.color, fecha_fin: win.fecha_fin };
  }
  return out;
}

// POST ofertas vigentes HOY de varios productos (para el visor comercial).
app.post('/api/ofertas/vigentes', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const ids = Array.from(new Set<number>(
      (Array.isArray(req.body.product_ids) ? req.body.product_ids : [])
        .map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)
    )).slice(0, 400);
    res.json({ success: true, ofertas: await ofertasVigentesLote(ids) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// GET lista de ofertas (admin real). ?vigentes=true solo las de hoy.
app.get('/api/ofertas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const cond: string[] = []; const vals: any[] = []; let i = 1;
    if (req.query.vigentes === 'true') cond.push(`activo=TRUE AND fecha_inicio<=CURRENT_DATE AND fecha_fin>=CURRENT_DATE`);
    if (req.query.product_id) { cond.push(`product_id=$${i++}`); vals.push(Number(req.query.product_id)); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const r = await pool.query(
      `SELECT o.*, p.codigo AS producto_codigo, p.nombre AS producto_nombre
         FROM oferta o LEFT JOIN products p ON p.id = o.product_id
         ${where} ORDER BY o.fecha_fin DESC, o.id DESC LIMIT 500`, vals);
    res.json({ success: true, ofertas: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Campos editables de una oferta (whitelist) — create/update.
function _ofertaCampos(body: any): { cols: string[]; vals: any[] } {
  const cols: string[] = []; const vals: any[] = [];
  const push = (c: string, v: any) => { cols.push(c); vals.push(v); };
  const fecha = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').slice(0, 10)) ? String(v).slice(0, 10) : null;
  if (body.nombre !== undefined) push('nombre', body.nombre ? String(body.nombre).slice(0, 120) : null);
  if (body.ambito !== undefined) push('ambito', ['producto', 'familia', 'marca', 'todos'].includes(String(body.ambito)) ? String(body.ambito) : 'producto');
  if (body.product_id !== undefined) push('product_id', body.product_id ? Number(body.product_id) : null);
  if (body.familia !== undefined) push('familia', body.familia ? String(body.familia).slice(0, 120) : null);
  if (body.marca !== undefined) push('marca', body.marca ? String(body.marca).slice(0, 120) : null);
  if (body.tipo !== undefined) push('tipo', ['descuento', 'bonificacion', 'texto'].includes(String(body.tipo)) ? String(body.tipo) : 'descuento');
  if (body.valor !== undefined) push('valor', (body.valor === '' || body.valor == null) ? null : Number(body.valor));
  if (body.texto !== undefined) push('texto', body.texto ? String(body.texto).slice(0, 120) : null);
  if (body.fecha_inicio !== undefined) push('fecha_inicio', fecha(body.fecha_inicio));
  if (body.fecha_fin !== undefined) push('fecha_fin', fecha(body.fecha_fin));
  if (body.prioridad !== undefined) push('prioridad', parseInt(String(body.prioridad), 10) || 0);
  if (body.color !== undefined) push('color', String(body.color).slice(0, 24));
  if (body.activo !== undefined) push('activo', !!body.activo);
  return { cols, vals };
}

// POST crear oferta (admin real).
app.post('/api/ofertas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha_inicio || '').slice(0, 10)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha_fin || '').slice(0, 10))) {
      res.status(400).json({ success: false, error: 'fecha_inicio y fecha_fin (YYYY-MM-DD) obligatorias' }); return;
    }
    if (String(b.fecha_fin).slice(0, 10) < String(b.fecha_inicio).slice(0, 10)) { res.status(400).json({ success: false, error: 'fecha_fin anterior a fecha_inicio' }); return; }
    const { cols, vals } = _ofertaCampos(b);
    cols.push('creado_por'); vals.push(req.user?.id || null);
    const ph = vals.map((_, i) => '$' + (i + 1)).join(',');
    const r = await pool.query(`INSERT INTO oferta (${cols.join(',')}) VALUES (${ph}) RETURNING *`, vals);
    res.json({ success: true, oferta: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// PUT actualizar oferta (admin real).
app.put('/api/ofertas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { cols, vals } = _ofertaCampos(req.body || {});
    if (!cols.length) { res.status(400).json({ success: false, error: 'nada que actualizar' }); return; }
    const sets = cols.map((c, i) => `${c} = $${i + 1}`); sets.push('updated_at = NOW()');
    vals.push(Number(req.params.id));
    const r = await pool.query(`UPDATE oferta SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true, oferta: r.rows[0] });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// DELETE oferta (admin real).
app.delete('/api/ofertas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`DELETE FROM oferta WHERE id=$1 RETURNING id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// F5 EXPORT — RECOMPOSICION: hornea en la imagen los precios de HOY (recuadros
// aprobados) + las ofertas vigentes. Sirve para descargar/compartir (WhatsApp),
// PDF del catalogo o backup MEGA, sin depender de la app.
// ============================================================================
// Color de fondo de la lamina alrededor del hueco de una tabla. Se muestrea una
// franja JUSTO ENCIMA (y si no, a la izquierda) del sitio donde va la tabla, para
// que el rectangulo que tapa la tabla vieja se funda con la lamina en vez de ser
// un bloque blanco que canta. Si algo falla, blanco.
async function colorFondoLamina(abs: string, W: number, H: number, x: number, y: number, w: number, h: number): Promise<string> {
  const muestra = async (left: number, top: number, width: number, height: number) => {
    if (width < 2 || height < 2 || left < 0 || top < 0 || left + width > W || top + height > H) return null;
    // flatten: si la lámina tiene transparencia, sin esto el muestreo daba NEGRO
    // (RGB 0,0,0 de un píxel transparente) y el fondo salía en negro.
    const px = await sharp(abs).flatten({ background: '#ffffff' })
      .extract({ left, top, width, height }).resize(1, 1, { fit: 'fill' }).raw().toBuffer();
    return px.length >= 3 ? `#${[px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join('')}` : null;
  };
  try {
    const franja = Math.max(3, Math.round(H * 0.004));
    // Se prueban las cuatro franjas de alrededor y se coge la MAS CLARA: la
    // tabla vieja (texto oscuro) puede tocar alguna, y el fondo de una lámina
    // comercial es siempre lo más claro de su entorno.
    const cands = [
      await muestra(x, Math.max(0, y - franja - 2), w, franja),                 // encima
      await muestra(x, Math.min(H - franja - 1, y + h + 2), w, franja),         // debajo
      await muestra(Math.max(0, x - franja - 2), y, franja, h),                 // izquierda
      await muestra(Math.min(W - franja - 1, x + w + 2), y, franja, h),         // derecha
    ].filter(Boolean) as string[];
    if (!cands.length) return '#ffffff';
    const luz = (c: string) => parseInt(c.slice(1, 3), 16) + parseInt(c.slice(3, 5), 16) + parseInt(c.slice(5, 7), 16);
    return cands.sort((a, b) => luz(b) - luz(a))[0];
  } catch { return '#ffffff'; }
}

async function recomponerLaminaHoy(sheetId: number, tarifa: number, sinRecuadros = false): Promise<Buffer | null> {
  const s = await pool.query('SELECT imagen_path, precios_excluida FROM sheets WHERE id=$1', [sheetId]);
  if (!s.rows.length) return null;
  const abs = resolverRutaImagen(s.rows[0].imagen_path, UPLOADS_DIR);
  if (!abs || !fs.existsSync(abs)) return null;
  // Interruptor maestro apagado O lamina EXCLUIDA -> se exporta TAL CUAL (forma original).
  if (!(await preciosDinamicosActivo()) || s.rows[0].precios_excluida) return await sharp(abs).png().toBuffer();
  const meta = await sharp(abs).metadata();
  const W = meta.width || 0, H = meta.height || 0;
  if (!W || !H) return null;

  // Con la etiqueta nueva, sus píldoras sustituyen a la reescritura antigua de precios.
  const recs = sinRecuadros ? [] : (await pool.query(
    `SELECT * FROM lamina_recuadro WHERE sheet_id=$1 AND activo=TRUE AND revisar=FALSE AND NOT pendiente_nuevo`, [sheetId])).rows;
  const zonas = (await pool.query(
    `SELECT id, product_id, x, y, ancho, alto FROM sheet_zones WHERE sheet_id=$1 AND product_id IS NOT NULL`, [sheetId])).rows;
  const prodIds = Array.from(new Set<number>([...recs.map((r: any) => r.product_id), ...zonas.map((z: any) => z.product_id)].filter(Boolean)));
  const precios: Record<number, any> = {};
  for (const r of recs) { if (r.product_id && !precios[r.product_id]) precios[r.product_id] = await precioVigenteHoy(r.product_id, tarifa); }
  const ofertas = await ofertasVigentesLote(prodIds);
  const cfg = await configPreciosRender(); // fuente + factor de tamaño (config una vez)

  const esc = (s: any) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fmt = (val: number, rec: any) => {
    const dec = rec.decimales == null ? 2 : rec.decimales;
    let t = Number(val).toFixed(dec);
    if (rec.sep_decimal !== '.') t = t.replace('.', ',');
    return (rec.prefijo || '') + t + (rec.sufijo == null ? '€' : rec.sufijo);
  };
  // Huecos de las TABLAS de expositor asociadas. Se cargan ANTES de pintar los
  // precios porque un precio que caiga dentro de una tabla NO debe escribirse:
  // la tabla ya trae ese precio, y encima salia superpuesto y enorme sobre ella.
  const lt = await pool.query(
    `SELECT lt.x, lt.y, lt.ancho, lt.alto, t.datos FROM lamina_tabla lt
       JOIN expositor_tabla t ON t.id = lt.tabla_id
      WHERE lt.sheet_id = $1 AND lt.activo = TRUE AND lt.deleted_at IS NULL AND t.deleted_at IS NULL
        AND NOT ($2::boolean AND COALESCE((t.datos->>'viva')::boolean, FALSE))`, [sheetId, sinRecuadros]);
  // (con la etiqueta nueva, las tablas VIVAS las pega la etiqueta con las cifras de hoy)
  const huecos = lt.rows.map((r: any) => ({ x: Number(r.x), y: Number(r.y), x2: Number(r.x) + Number(r.ancho), y2: Number(r.y) + Number(r.alto) }));
  // ¿El centro del recuadro cae dentro de algún hueco de tabla? (en %)
  const dentroDeTabla = (rec: any) => {
    const cx = Number(rec.x) + Number(rec.ancho) / 2, cy = Number(rec.y) + Number(rec.alto) / 2;
    return huecos.some(h => cx >= h.x && cx <= h.x2 && cy >= h.y && cy <= h.y2);
  };

  let els = '';
  // Recuadros de precio (tapar + reescribir precio de HOY)
  for (const rec of recs) {
    if (dentroDeTabla(rec)) continue;   // esa zona la cubre una tabla de expositor
    const pr = rec.product_id ? precios[rec.product_id] : null; if (!pr) continue;
    const val = _valorPildora(rec, rec.campo === 'pvpr' ? pr.pvpr : pr.pvf, pr.pvpr, pr.pvf); if (val == null) continue;
    const txt = fmt(Number(val), rec);
    const dY = rec.alto / 100 * H * 0.12;
    const x = rec.x / 100 * W, y = rec.y / 100 * H - dY;
    const w = rec.ancho / 100 * W * 1.15, h = rec.alto / 100 * H * 1.25;
    const fs2 = rec.tam_rel / 100 * W * cfg.tamFactor;
    const by = y + h / 2 + fs2 * 0.35;
    const anchor = rec.alinear === 'right' ? 'end' : (rec.alinear === 'center' ? 'middle' : 'start');
    const tx = rec.alinear === 'right' ? x + w : (rec.alinear === 'center' ? x + w / 2 : x);
    const fam = rec.fuente || cfg.fuente;
    els += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${rec.color_fondo || '#fff'}"/>`;
    els += `<text x="${tx}" y="${by}" font-family="${fam}, Arial, DejaVu Sans, sans-serif" font-weight="${rec.negrita === false ? '400' : '700'}" font-size="${fs2}" fill="${rec.color_texto || '#2b2a29'}" text-anchor="${anchor}">${esc(txt)}</text>`;
  }
  // Ofertas: badge arriba-derecha de la zona
  for (const z of zonas) {
    if (dentroDeTabla(z)) continue;     // esa zona la cubre una tabla de expositor
    const of = ofertas[z.product_id]; if (!of) continue;
    const label = String(of.label || 'Oferta');
    const fs2 = W * 0.013;
    const padX = fs2 * 0.55, padY = fs2 * 0.32;
    const bw = label.length * fs2 * 0.6 + padX * 2, bh = fs2 + padY * 2;
    const zx = z.x / 100 * W, zy = z.y / 100 * H, zw = z.ancho / 100 * W;
    // Badge JUSTO ENCIMA de la zona (esquina del producto), no sobre el precio.
    const bx = Math.max(0, zx + zw - bw), by0 = Math.max(0, zy - bh - H * 0.004);
    els += `<rect x="${bx}" y="${by0}" width="${bw}" height="${bh}" rx="${bh * 0.3}" fill="${of.color || '#dc2626'}"/>`;
    els += `<text x="${bx + bw / 2}" y="${by0 + bh / 2 + fs2 * 0.35}" font-family="Liberation Sans, Arial, DejaVu Sans, sans-serif" font-weight="800" font-size="${fs2}" fill="#ffffff" text-anchor="middle">${esc(label)}</text>`;
  }
  // TABLAS de expositor asociadas: se pegan dibujadas (ya cargadas arriba en `lt`).
  const tablasComposites: sharp.OverlayOptions[] = [];
  for (const row of lt.rows) {
    const bx = Math.round(row.x / 100 * W), by = Math.round(row.y / 100 * H);
    const bw = Math.round(row.ancho / 100 * W), bh = Math.round(row.alto / 100 * H);
    if (bw < 10 || bh < 10) continue;
    try {
      // SOLO LA TABLA lleva fondo (el color de la lámina, para que tape del todo
      // lo que haya debajo y no se note el parche). Todo el contorno del hueco
      // queda TRANSPARENTE: pintar el hueco entero tapaba parte de su lámina.
      // Como la tabla se dibuja al ancho del hueco, el hueco queda cubierto a lo
      // ancho; si sobra alto, es sitio que él ha dibujado de más.
      const fondo = await colorFondoLamina(abs, W, H, bx, by, bw, bh);
      // El hueco manda en los dos ejes: el ANCHO reparte las columnas y el ALTO
      // decide el tamaño de letra. Así la tabla cubre el bloque de precios viejo.
      const { buffer: tb } = await renderTablaExpositor(row.datos, { width: bw, alto: bh, fondo });
      // MANDA EL ANCHO: la tabla se pega ocupando todo el ancho del hueco, que es
      // lo que tiene que tapar. Antes, si salía más alta que el hueco se encogía
      // entera (contain) y al encogerla se ESTRECHABA -> dejaba de cubrir la tabla
      // vieja por la derecha. Si sobra alto, se ve: el usuario ajusta el hueco.
      let fin = tb;
      const m = await sharp(tb).metadata();
      const tw0 = m.width || bw, th0 = m.height || 0;
      // La tabla NUNCA puede salirse de la lámina: sharp lanza al componer una
      // capa que se sale, y eso tumbaba la petición entera. Se recorta a lo que
      // quepa, en los DOS ejes (antes solo se miraba el alto).
      const maxW = Math.max(1, W - bx), maxH = Math.max(1, H - by);
      if (tw0 > maxW || th0 > maxH) {
        fin = await sharp(tb).extract({ left: 0, top: 0, width: Math.min(tw0, maxW), height: Math.min(th0, maxH) }).png().toBuffer();
      }
      if (bx < W && by < H) tablasComposites.push({ input: fin, left: bx, top: by });
    } catch (e) { /* si falla el render de una tabla, seguimos con el resto */ }
  }

  if (!els && !tablasComposites.length) return await sharp(abs).png().toBuffer(); // nada que recomponer
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${els}</svg>`;
  const capas: sharp.OverlayOptions[] = [{ input: Buffer.from(svg), top: 0, left: 0 }, ...tablasComposites];
  try {
    return await sharp(abs).composite(capas).png().toBuffer();
  } catch (e) {
    // Si el montaje falla por lo que sea, MEJOR DEVOLVER LA LÁMINA ORIGINAL que
    // reventar la petición: el comercial sigue trabajando y queda el aviso en log.
    console.error('[recompose] Fallo montando la lámina ' + sheetId + ':', (e as Error).message);
    return await sharp(abs).png().toBuffer();
  }
}

// GET lamina recompuesta (PNG) con precios de hoy + ofertas. Para descargar/compartir.
app.get('/api/sheets/:id/recompuesta', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const tarifa = Number(req.query.tarifa) || 1;
    const sid = Number(req.params.id);
    // v349: con la etiqueta nueva (catálogo 'activa', o el admin probándola) va su etiqueta
    // en lugar de la reescritura antigua de precios.
    let E: any = null;
    try { E = await _etiquetaPdfSiToca(sid, _verPruebaEtiqueta(req)); } catch (_) { E = null; }
    let buf = await recomponerLaminaHoy(sid, tarifa, !!E && !E.soloRotulo);
    if (!buf) { res.status(404).json({ success: false, error: 'Lamina o imagen no encontrada' }); return; }
    if (E) buf = await _ponerEtiquetaEnImagen(buf, E);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store'); // los precios cambian
    res.send(buf);
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// GET PDF del catalogo con TODAS las laminas recompuestas (precios de hoy + ofertas).
app.get('/api/catalogs/:id/pdf-hoy', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const catId = Number(req.params.id);
    const tarifa = Number(req.query.tarifa) || 1;
    const cat = await pool.query('SELECT name, tipo FROM catalogs WHERE id=$1', [catId]);
    if (!cat.rows.length) { res.status(404).json({ success: false, error: 'Catalogo no encontrado' }); return; }
    // Un Express no tiene laminas propias: las suyas van por express_sheets y en SU
    // orden. Sin esto, el PDF de un Express salia "no tiene laminas" — justo el
    // respaldo en papel que necesita el comercial.
    const sheets = cat.rows[0].tipo === 'express'
      ? (await pool.query(
          `SELECT s.id FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id
            WHERE es.express_catalog_id = $1 AND (s.oculta IS NULL OR s.oculta = FALSE)
            ORDER BY es.orden, es.id`, [catId])).rows
      : (await pool.query(
          `SELECT id FROM sheets WHERE catalog_id=$1 AND (oculta IS NULL OR oculta=FALSE) ORDER BY orden, id`, [catId])).rows;
    if (!sheets.length) { res.status(400).json({ success: false, error: 'El catalogo no tiene laminas' }); return; }
    // PDF POR ZONA: el papel no filtra solo, asi que si el respaldo lleva todo, se
    // convierte en el agujero por el que se cuela lo que no se puede vender alli.
    let zonaNombre = '';
    const zonaId = Number(req.query.zona_id) || 0;
    let laminas = sheets;
    if (zonaId) {
      const z = await pool.query(`SELECT nombre FROM zonas_venta WHERE id=$1`, [zonaId]);
      if (z.rows.length) {
        zonaNombre = z.rows[0].nombre;
        const veto = new Set((await laminasRestringidasEnZona(zonaId)).map(Number));
        laminas = sheets.filter((s: any) => !veto.has(Number(s.id)));
      }
    }
    if (!laminas.length) { res.status(400).json({ success: false, error: 'No queda ninguna lámina para esa zona' }); return; }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ autoFirstPage: false, margin: 0 });
    const nombre = String(cat.rows[0].name || 'catalogo').replace(/[^a-z0-9._-]+/gi, '_');
    const sufijo = zonaNombre ? '_' + zonaNombre.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '_') : '';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}${sufijo}_precios_hoy.pdf"`);
    doc.pipe(res);
    const pageW = 595; // A4 ancho en pt
    const verPrueba = _verPruebaEtiqueta(req);
    for (const s of laminas) {
      let E: any = null;
      try { E = await _etiquetaPdfSiToca(Number(s.id), verPrueba); } catch (_) { E = null; }
      const buf = await recomponerLaminaHoy(s.id, tarifa, !!E && !E.soloRotulo);
      if (!buf) continue;
      const m = await sharp(buf).metadata();
      const w = m.width || pageW, h = m.height || pageW;
      const pageH = pageW * h / w;
      // COMPRIMIR cada pagina: sin esto el PDF de un catalogo grande pesaba ~616MB y el
      // navegador se quedaba sin memoria al descargarlo (incidencia susana). Reescalamos a
      // ~1240px (150 dpi para A4, sobra nitidez), aplanamos sobre BLANCO (las laminas son
      // PNG con transparencia: en JPEG las zonas transparentes saldrian negras) y JPEG q75.
      // Resultado: ~30-40MB, descargable sin problema.
      let pageImg = buf;
      try {
        pageImg = await sharp(buf)
          .resize({ width: 1240, withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 75 })
          .toBuffer();
      } catch (_) { pageImg = buf; }   // si algo falla, cae a la imagen original
      doc.addPage({ size: [pageW, pageH], margin: 0 });
      doc.image(pageImg, 0, 0, { width: pageW, height: pageH });
      if (E) { try { _pintarEtiquetaPdf(doc, E, pageW, pageH); } catch (e2) { console.warn('[PDF-hoy] Etiqueta ' + s.id + ':', (e2 as Error).message); } }
    }
    doc.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ success: false, error: (e as Error).message });
    else res.end();
  }
});

// ============================================================================
// PDF del catalogo "de hoy" EN SEGUNDO PLANO (para catalogos grandes).
// Tener la conexion del comercial colgada ~45s mientras se genera la corta en redes con
// proxy (incidencia susana: "Failed to fetch"). Se genera a un fichero temporal, el
// comercial ve una barra de progreso por polling y descarga el PDF ya hecho, de un tiron.
// ============================================================================
interface PdfHoyJob { hechas: number; total: number; done: boolean; error: string | null; file: string | null; nombre: string; t: number; }
const pdfHoyJobs = new Map<string, PdfHoyJob>();
function _limpiarPdfHoyJobs(): void {
  const ahora = Date.now();
  for (const [k, j] of pdfHoyJobs) {
    if (ahora - j.t > 20 * 60 * 1000) {   // caducan a los 20 min: borra el fichero y la entrada
      try { if (j.file) require('fs').unlinkSync(j.file); } catch (_) { /* ya no estaba */ }
      pdfHoyJobs.delete(k);
    }
  }
}
// Selecciona las laminas del catalogo (express -> express_sheets) filtrando por zona si toca.
async function _laminasParaPdfHoy(catId: number, zonaId: number): Promise<{ nombre: string; tipo: string; laminas: any[] } | { error: string; status: number }> {
  const cat = await pool.query('SELECT name, tipo FROM catalogs WHERE id=$1', [catId]);
  if (!cat.rows.length) return { error: 'Catalogo no encontrado', status: 404 };
  let laminas = cat.rows[0].tipo === 'express'
    ? (await pool.query(
        `SELECT s.id FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id
          WHERE es.express_catalog_id = $1 AND (s.oculta IS NULL OR s.oculta = FALSE)
          ORDER BY es.orden, es.id`, [catId])).rows
    : (await pool.query(
        `SELECT id FROM sheets WHERE catalog_id=$1 AND (oculta IS NULL OR oculta=FALSE) ORDER BY orden, id`, [catId])).rows;
  if (!laminas.length) return { error: 'El catalogo no tiene laminas', status: 400 };
  let nombre = String(cat.rows[0].name || 'catalogo');
  if (zonaId) {
    const z = await pool.query(`SELECT nombre FROM zonas_venta WHERE id=$1`, [zonaId]);
    if (z.rows.length) {
      const veto = new Set((await laminasRestringidasEnZona(zonaId)).map(Number));
      laminas = laminas.filter((s: any) => !veto.has(Number(s.id)));
      nombre += '_' + String(z.rows[0].nombre).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '_');
    }
  }
  if (!laminas.length) return { error: 'No queda ninguna lamina para esa zona', status: 400 };
  return { nombre, tipo: cat.rows[0].tipo, laminas };
}
// Escribe el PDF comprimido (misma compresion que el sincrono) a un stream, avisando del avance.
async function _escribirPdfHoy(laminas: any[], tarifa: number, destStream: any, onProgress?: (h: number) => void, verPruebaEtiqueta = false): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0 });
  doc.pipe(destStream);
  const pageW = 595;
  let hechas = 0;
  for (const s of laminas) {
    let E: any = null;
    try { E = await _etiquetaPdfSiToca(Number(s.id), verPruebaEtiqueta); } catch (_) { E = null; }
    const buf = await recomponerLaminaHoy(s.id, tarifa, !!E && !E.soloRotulo);
    if (buf) {
      const m = await sharp(buf).metadata();
      const w = m.width || pageW, h = m.height || pageW;
      const pageH = pageW * h / w;
      let pageImg = buf;
      try {
        pageImg = await sharp(buf).resize({ width: 1240, withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 75 }).toBuffer();
      } catch (_) { pageImg = buf; }
      doc.addPage({ size: [pageW, pageH], margin: 0 });
      doc.image(pageImg, 0, 0, { width: pageW, height: pageH });
      if (E) { try { _pintarEtiquetaPdf(doc, E, pageW, pageH); } catch (e2) { console.warn('[PDF-hoy] Etiqueta ' + s.id + ':', (e2 as Error).message); } }
    }
    hechas++;
    if (onProgress) onProgress(hechas);
  }
  doc.end();
  await new Promise<void>((resolve, reject) => { destStream.on('finish', () => resolve()); destStream.on('error', reject); });
}

app.post('/api/catalogs/:id/pdf-hoy-job', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const catId = Number(req.params.id);
    const tarifa = Number(req.query.tarifa) || 1;
    const zonaId = Number(req.query.zona_id) || 0;
    const sel = await _laminasParaPdfHoy(catId, zonaId);
    if ('error' in sel) { res.status(sel.status).json({ success: false, error: sel.error }); return; }
    _limpiarPdfHoyJobs();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs'); const path = require('path');
    const jobId = `ph_${catId}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const file = path.join(getVersionsDir(), jobId + '.pdf');
    // Al comercial, con la fecha del último cambio en vez de la fija del nombre (ver
    // nombreConFechaActualizado); al admin, el nombre real.
    const nombreBase = req.user?.role === 'admin'
      ? sel.nombre
      : nombreConFechaActualizado(sel.nombre, await fechaActualizadoCatalogo(catId));
    const nombreFichero = nombreBase.replace(/[^a-z0-9._-]+/gi, '_') + '_precios_hoy.pdf';
    const job: PdfHoyJob = { hechas: 0, total: sel.laminas.length, done: false, error: null, file, nombre: nombreFichero, t: Date.now() };
    const verPruebaEtq = _verPruebaEtiqueta(req);
    pdfHoyJobs.set(jobId, job);
    res.json({ success: true, jobId, total: sel.laminas.length });
    // Trabajo pesado en segundo plano (no bloquea la respuesta ni la conexion del comercial).
    (async () => {
      try {
        await _escribirPdfHoy(sel.laminas, tarifa, fs.createWriteStream(file), (h) => { job.hechas = h; }, verPruebaEtq);
        job.done = true;
      } catch (e) {
        job.error = (e as Error).message; job.done = true; job.file = null;
        try { fs.unlinkSync(file); } catch (_) { /* nada */ }
      }
    })();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ success: false, error: (e as Error).message });
  }
});

app.get('/api/pdf-hoy-status/:jobId', verifyToken, (req: AuthRequest, res: Response) => {
  const j = pdfHoyJobs.get(req.params.jobId);
  if (!j) { res.status(404).json({ success: false, error: 'Trabajo no encontrado o caducado' }); return; }
  res.json({ success: true, hechas: j.hechas, total: j.total, done: j.done, error: j.error, listo: j.done && !j.error && !!j.file });
});

// Descarga DIRECTA (streaming nativo del navegador), sin blob en memoria. Como un
// <a download> no puede mandar cabeceras, aceptamos el token por ?t= además de por header.
// Así la descarga la maneja el gestor de descargas del navegador (más robusto: evita que un
// antivirus/proxy corrompa el blob reensamblado por JS, que es lo que le pasaba a susana).
app.get('/api/pdf-hoy-download/:jobId', (req: Request, res: Response) => {
  const raw = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String((req.query as any).t || '');
  try { jwt.verify(raw, JWT_SECRET); } catch { res.status(401).json({ success: false, error: 'No autorizado' }); return; }
  const j = pdfHoyJobs.get(req.params.jobId);
  if (!j || !j.done || j.error || !j.file) { res.status(404).json({ success: false, error: 'PDF no disponible' }); return; }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  if (!fs.existsSync(j.file)) { res.status(404).json({ success: false, error: 'PDF caducado, vuelve a generarlo' }); return; }
  const stat = fs.statSync(j.file);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(stat.size));   // el navegador sabe cuánto ocupa → descarga fiable
  res.setHeader('Content-Disposition', `attachment; filename="${j.nombre}"`);
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(j.file).pipe(res);
});

// ENVIAR LÁMINAS SELECCIONADAS AL CLIENTE (por email, en un PDF adjunto). El comercial marca
// en el mosaico las láminas que le pide el cliente y las manda. Tope 20 (email no rebota).
app.post('/api/catalogs/:id/enviar-laminas', verifyToken, async (req: AuthRequest, res: Response) => {
  const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);
  try {
    const catId = Number(req.params.id);
    const email = String(req.body?.email || '').trim();
    const mensaje = String(req.body?.mensaje || '').slice(0, 1000);
    const tarifa = Number(req.body?.tarifa) || 1;
    const reqIds: number[] = Array.isArray(req.body?.sheet_ids) ? req.body.sheet_ids.map(Number).filter((n: number) => n > 0) : [];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).json({ success: false, error: 'Escribe un email de cliente válido' }); return; }
    if (!reqIds.length) { res.status(400).json({ success: false, error: 'Selecciona al menos una lámina' }); return; }
    if (reqIds.length > 20) { res.status(400).json({ success: false, error: 'Máximo 20 láminas por envío' }); return; }
    const sel = await _laminasParaPdfHoy(catId, 0);
    if ('error' in sel) { res.status(sel.status).json({ success: false, error: sel.error }); return; }
    const pedido = new Set(reqIds);
    const laminas = sel.laminas.filter((s: any) => pedido.has(Number(s.id)));  // en orden del catálogo y solo las válidas
    if (!laminas.length) { res.status(400).json({ success: false, error: 'Esas láminas no están en este catálogo' }); return; }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs'); const path = require('path');
    const file = path.join(getVersionsDir(), `envio_${catId}_${Date.now()}_${Math.floor(Math.random() * 100000)}.pdf`);
    await _escribirPdfHoy(laminas, tarifa, fs.createWriteStream(file));
    const nombreCat = String(sel.nombre).replace(/_+/g, ' ').trim();
    const fname = String(sel.nombre).replace(/[^a-z0-9._-]+/gi, '_') + '_laminas.pdf';
    const nombreComercial = req.user?.name || 'tu comercial de LOMHIFAR';
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:640px;line-height:1.55;font-size:15px">
        <div style="background:linear-gradient(120deg,#d80a6b,#9a1259);color:#fff;padding:18px 20px;border-radius:12px 12px 0 0">
          <div style="font-size:20px;font-weight:800">📄 Láminas de ${esc(nombreCat)}</div>
        </div>
        <div style="border:1px solid #eee;border-top:none;border-radius:0 0 12px 12px;padding:20px">
          <p>Hola,</p>
          <p>Te env&iacute;o ${laminas.length === 1 ? 'la l&aacute;mina que me pediste' : `las ${laminas.length} l&aacute;minas que me pediste`}, en el PDF adjunto.</p>
          ${mensaje ? `<div style="background:#f9fafb;border-left:3px solid #d80a6b;padding:10px 14px;margin:14px 0;white-space:pre-wrap">${esc(mensaje)}</div>` : ''}
          <p>Un saludo,<br><b>${esc(nombreComercial)}</b><br>LOMHIFAR</p>
        </div>
      </div>`;
    const r = await enviarEmailConRedireccion({
      rol: 'cliente', destinatarioReal: email,
      asunto: `Láminas de ${nombreCat} — LOMHIFAR`,
      html, attachments: [{ filename: fname, path: file }],
      // El cliente PIDE estas láminas: van a su email de verdad aunque el sistema
      // esté en pruebas. La copia del pedido al cerrar visita NO usa esto.
      forzarReal: true
    });
    try { fs.unlinkSync(file); } catch (_) { /* nada */ }
    if (!r.ok) { res.status(500).json({ success: false, error: r.error || 'No se pudo enviar el email' }); return; }
    res.json({ success: true, destinatario: r.destinatarioFinal, modo: r.real ? 'produccion' : r.modo, laminas: laminas.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// TABLAS DE EXPOSITOR — biblioteca (subir Excel), calcular y dibujar.
// ============================================================================
const uploadTablaMem = multerUtf8({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const n = file.originalname.toLowerCase();
    cb(null, n.endsWith('.xlsx') || n.endsWith('.xls'));
  }
});

// Subir un Excel -> parsear -> guardar como tabla nueva.
// Nombre generico de pestana: "Hoja1", "Sheet2", "Tabla 1", "1"... no sirve
// para localizar la tabla luego y asociarla a su lamina.
const pestanaGenerica = (t: string) => !t || /^(hoja|sheet|tabla|table)?\s*\d*$/i.test(t.trim());

// Nombre LOGICO de una tabla, para que el usuario la encuentre despues:
//   1) el nombre de la pestana, si el se lo puso ("Emuliquen");
//   2) si la pestana es generica, el TITULO que el escribio dentro de la hoja
//      ("EXPOSITOR PIE VP NATURITAS AMPOLLAS");
//   3) en ultimo caso, archivo + primer producto de la hoja.
function nombreLogicoBloque(b: { titulo: string; filas: any[] }, base: string, multi: boolean): string {
  if (!pestanaGenerica(b.titulo)) return b.titulo;
  const sec = b.filas.find((f: any) => f.tipo === 'seccion');
  const tSec = sec && sec.celdas.find((c: string) => c);
  if (tSec) return tSec;
  if (!multi) return base;
  const dato = b.filas.find((f: any) => f.tipo === 'datos');
  const prod = (dato && dato.celdas.find((c: string) => c)) || b.titulo || 'hoja';
  return `${base} - ${prod}`;
}

app.post('/api/tablas', verifyToken, requireRealAdmin, uploadTablaMem.single('archivo'), async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ success: false, error: 'Sube un archivo Excel (.xlsx)' }); return; }
    const datos = parseExcelTabla(req.file.buffer);
    // CADA HOJA del Excel se guarda como una tabla INDEPENDIENTE de la biblioteca
    // (pedido del usuario: cada hoja pertenece a una lamina distinta). El nombre
    // de la tabla es el de la pestana; si el libro solo tiene una hoja o el nombre
    // es el generico "Hoja1", se usa el nombre del archivo.
    const bloques = (datos.bloques || []).filter(b => b.filas.some(f => f.tipo === 'datos'));
    if (!bloques.length) {
      res.status(422).json({ success: false, error: 'No he podido leer ninguna tabla: necesito una fila de cabeceras y filas por debajo. Esto es lo que he leído — ' + resumenExcel(req.file.buffer) });
      return;
    }
    const base = (req.body.nombre ? String(req.body.nombre) : req.file.originalname.replace(/\.(xlsx|xls)$/i, '')).trim();
    const multi = bloques.length > 1;
    const nuevas: string[] = [], actualizadas: string[] = [];
    const usados = new Set<string>();
    for (const b of bloques) {
      let nombre = nombreLogicoBloque(b, base, multi).slice(0, 150);
      // Dos hojas que resuelvan al mismo nombre dentro del MISMO archivo no deben
      // machacarse entre si: se numeran.
      let candidato = nombre, k = 2;
      while (usados.has(candidato.toLowerCase())) candidato = `${nombre} (${k++})`;
      nombre = candidato;
      usados.add(nombre.toLowerCase());
      const datosUno = JSON.stringify({ bloques: [b] });
      // Si ya existe una tabla con ese nombre se ACTUALIZA (re-subida de precios),
      // no se duplica. Asi el flujo de "soltar todos los Excel otra vez" funciona.
      const ex = await pool.query(`SELECT id FROM expositor_tabla WHERE LOWER(nombre)=LOWER($1) AND deleted_at IS NULL`, [nombre]);
      if (ex.rows.length) {
        await pool.query(`UPDATE expositor_tabla SET datos=$1, archivo=$2, updated_at=NOW() WHERE id=$3`,
          [datosUno, req.file.originalname.slice(0, 200), ex.rows[0].id]);
        actualizadas.push(nombre);
      } else {
        await pool.query(
          `INSERT INTO expositor_tabla (nombre, datos, origen, archivo, creado_por) VALUES ($1,$2,'excel',$3,$4)`,
          [nombre, datosUno, req.file.originalname.slice(0, 200), req.user?.id || null]);
        nuevas.push(nombre);
      }
    }
    const primera = computarTabla({ bloques: [bloques[0]] });
    res.json({ success: true, nuevas, actualizadas, n_tablas: nuevas.length + actualizadas.length,
               tabla: { nombre: nuevas[0] || actualizadas[0] }, n_filas: primera.n_filas, total: primera.total });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Listar tablas (con total y nº de filas calculados).
app.get('/api/tablas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT id, nombre, datos, archivo, updated_at FROM expositor_tabla WHERE deleted_at IS NULL ORDER BY updated_at DESC`);
    const tablas = r.rows.map((t: any) => {
      const c = computarTabla(t.datos);
      return { id: t.id, nombre: t.nombre, archivo: t.archivo, updated_at: t.updated_at,
               n_filas: c.n_filas, n_secciones: c.n_secciones, n_columnas: (c as any).n_columnas || null, n_hojas: (c as any).n_hojas || 1, total: c.total,
               viva: !!(t.datos && t.datos.viva) };
    });
    res.json({ success: true, tablas });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Detalle (datos + calculado).
app.get('/api/tablas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT * FROM expositor_tabla WHERE id=$1 AND deleted_at IS NULL`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true, tabla: r.rows[0], calc: computarTabla(r.rows[0].datos) });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Previsualización PNG de la tabla dibujada.
app.get('/api/tablas/:id/preview.png', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT datos FROM expositor_tabla WHERE id=$1 AND deleted_at IS NULL`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    const w = Number(req.query.w) || 1040;
    // `alto` (px, en la misma escala que w) = proporción del hueco. Con eso la
    // vista previa del editor sale igual que al pegarla: mismo reparto de
    // columnas y misma letra. Sin él, letra por defecto.
    const alto = Number(req.query.alto) || undefined;
    // v350: una tabla VIVA se enseña con las cifras de hoy (PVL de Sage).
    const { datos } = await _vivificarConSage(r.rows[0].datos);
    const { buffer } = await renderTablaExpositor(datos, { width: w, alto });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// v350 Encender / apagar «tabla viva» (lotes de expositor): recalcula PVL de Sage, precio
// final, importe y totales. Se detectan las columnas por su cabecera y se guardan.
app.post('/api/tablas/:id/viva', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`SELECT datos FROM expositor_tabla WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    const datos = r.rows[0].datos || {};
    const on = req.body?.on !== false;
    const bloques = Array.isArray(datos.bloques) ? datos.bloques : [];
    if (on) {
      let alguno = false;
      const columnas: string[] = [];
      for (const b of bloques) {
        const v = detectarViva(b);
        b.viva = v;
        if (v) {
          alguno = true;
          const nom = (i: number) => `«${b.cabeceras[i]}»`;
          columnas.push(`C.N. ${nom(v.cn)}, unidades ${nom(v.uds)}, PVL ${nom(v.pvl)}, dto. ${nom(v.dto)}, precio final ${v.final.map(nom).join(' y ') || '—'}, importe ${v.importe != null ? nom(v.importe) : '—'}`
            + (v.ocultar.length ? `; columnas de trabajo que no se enseñan: ${v.ocultar.map(nom).join(', ')}` : ''));
        }
      }
      if (!alguno) {
        res.status(422).json({ success: false, error: 'No encuentro las columnas C.N., unidades, PVL y Dto. en esta tabla: no puede recalcularse sola.' });
        return;
      }
      datos.viva = true;
      await pool.query(`UPDATE expositor_tabla SET datos=$1, updated_at=NOW() WHERE id=$2`, [JSON.stringify(datos), id]);
      const { avisos } = await _vivificarConSage(datos);
      res.json({ success: true, viva: true, columnas, avisos });
    } else {
      datos.viva = false;
      await pool.query(`UPDATE expositor_tabla SET datos=$1, updated_at=NOW() WHERE id=$2`, [JSON.stringify(datos), id]);
      res.json({ success: true, viva: false });
    }
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// v350 Imagen de una tabla VIVA dibujada para su hueco de la lámina (la pinta el visor
// encima, dentro de la etiqueta nueva). Cabeceras X-W-Rel / X-H-Rel = % que ocupa.
app.get('/api/lamina-tabla/:id/viva.png', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT lt.*, t.datos, s.imagen_path, COALESCE(c.etiqueta_nueva,'no') AS estado
         FROM lamina_tabla lt JOIN expositor_tabla t ON t.id = lt.tabla_id AND t.deleted_at IS NULL
         JOIN sheets s ON s.id = lt.sheet_id JOIN catalogs c ON c.id = s.catalog_id
        WHERE lt.id = $1 AND lt.deleted_at IS NULL`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    const a = r.rows[0];
    const esAdmin = (req.user as any)?.role === 'admin' || !!(req.user as any)?._realAdminId;
    if (a.estado !== 'activa' && !esAdmin) { res.status(403).json({ success: false, error: 'No disponible' }); return; }
    const abs = resolverRutaImagen(a.imagen_path, UPLOADS_DIR);
    if (!abs || !fs.existsSync(abs)) { res.status(404).json({ success: false, error: 'Lámina sin imagen' }); return; }
    const m = await sharp(abs).metadata();
    const p = await _pngTablaEnHueco(a.datos, abs, m.width || 0, m.height || 0,
      { x: Number(a.x), y: Number(a.y), ancho: Number(a.ancho), alto: Number(a.alto) });
    if (!p) { res.status(422).json({ success: false, error: 'Hueco demasiado pequeño' }); return; }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');   // los precios cambian
    res.setHeader('X-W-Rel', String(p.wRel)); res.setHeader('X-H-Rel', String(p.hRel));
    res.send(p.buf);
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Renombrar o sustituir por un Excel nuevo (actualización de precios).
app.put('/api/tablas/:id', verifyToken, requireRealAdmin, uploadTablaMem.single('archivo'), async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const sets: string[] = []; const vals: any[] = []; let i = 1;
    let calc: any = null;
    if (req.body.nombre !== undefined) { sets.push(`nombre=$${i++}`); vals.push(String(req.body.nombre).slice(0, 160)); }
    if (req.file) {
      const datos = parseExcelTabla(req.file.buffer);
      const bloques = (datos.bloques || []).filter(b => b.filas.some(f => f.tipo === 'datos'));
      if (!bloques.length) {
        res.status(422).json({ success: false, error: 'No he podido leer la tabla, así que no toco la anterior. Esto es lo que he leído — ' + resumenExcel(req.file.buffer) });
        return;
      }
      // Esta ruta actualiza UNA tabla concreta. Si el Excel trae varias hojas:
      //   - la hoja que se llame como la tabla es la suya;
      //   - si ninguna coincide (el usuario ha partido su Excel en hojas nuevas),
      //     esta tabla se actualiza con la PRIMERA y las demas se guardan como
      //     tablas propias con nombre logico. Antes esto era un error que le
      //     mandaba a otra pantalla: un callejon sin salida.
      let elegido = bloques[0];
      let aviso: string | undefined;
      if (bloques.length > 1) {
        const act = await pool.query(`SELECT nombre FROM expositor_tabla WHERE id=$1 AND deleted_at IS NULL`, [id]);
        const nomAct = String(act.rows[0]?.nombre || '');
        const match = bloques.find(b => (b.titulo || '').toLowerCase() === nomAct.toLowerCase());
        if (match) {
          elegido = match;
        } else {
          const base = req.file.originalname.replace(/\.(xlsx|xls)$/i, '').trim();
          const extras: string[] = [];
          const usados = new Set<string>([nomAct.toLowerCase()]);
          for (const b of bloques.slice(1)) {
            let nombre = nombreLogicoBloque(b, base, true).slice(0, 150);
            let candidato = nombre, k = 2;
            while (usados.has(candidato.toLowerCase())) candidato = `${nombre} (${k++})`;
            nombre = candidato;
            usados.add(nombre.toLowerCase());
            const datosUno = JSON.stringify({ bloques: [b] });
            const ex = await pool.query(`SELECT id FROM expositor_tabla WHERE LOWER(nombre)=LOWER($1) AND deleted_at IS NULL`, [nombre]);
            if (ex.rows.length) {
              await pool.query(`UPDATE expositor_tabla SET datos=$1, archivo=$2, updated_at=NOW() WHERE id=$3`,
                [datosUno, req.file.originalname.slice(0, 200), ex.rows[0].id]);
            } else {
              await pool.query(`INSERT INTO expositor_tabla (nombre, datos, origen, archivo, creado_por) VALUES ($1,$2,'excel',$3,$4)`,
                [nombre, datosUno, req.file.originalname.slice(0, 200), req.user?.id || null]);
            }
            extras.push(nombre);
          }
          aviso = `El Excel trae ${bloques.length} hojas: esta tabla se ha actualizado con la 1ª (${nombreLogicoBloque(bloques[0], base, true).slice(0, 80)}) y la${extras.length > 1 ? 's' : ''} otra${extras.length > 1 ? 's' : ''} se ha${extras.length > 1 ? 'n' : ''} guardado como tabla propia: ${extras.join(', ')}. Comprueba qué tabla va asociada a cada lámina.`;
        }
      }
      (req as any)._avisoTabla = aviso;
      calc = computarTabla({ bloques: [elegido] });
      // v350: si era una tabla VIVA, lo sigue siendo con el Excel nuevo (columnas redetectadas).
      const previa = await pool.query(`SELECT datos FROM expositor_tabla WHERE id=$1`, [id]);
      const eraViva = !!previa.rows[0]?.datos?.viva;
      const nuevo: any = { bloques: [elegido] };
      if (eraViva) { (elegido as any).viva = detectarViva(elegido); nuevo.viva = !!(elegido as any).viva; }
      sets.push(`datos=$${i++}`); vals.push(JSON.stringify(nuevo));
      sets.push(`archivo=$${i++}`); vals.push(req.file.originalname.slice(0, 200));
    }
    if (!sets.length) { res.status(400).json({ success: false, error: 'Nada que actualizar' }); return; }
    sets.push('updated_at=NOW()'); vals.push(id);
    const r = await pool.query(`UPDATE expositor_tabla SET ${sets.join(', ')} WHERE id=$${vals.length} RETURNING id, nombre, updated_at`, vals);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true, tabla: r.rows[0], n_filas: calc ? calc.n_filas : undefined, total: calc ? calc.total : undefined,
               aviso: (req as any)._avisoTabla });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Borrar tabla (y sus asociaciones, por el ON DELETE CASCADE).
// DESHACER un borrado de tablas: las saca de la papelera junto con las
// asociaciones a laminas que se marcaron al borrarlas (vuelve todo como estaba).
app.post('/api/tablas/restaurar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0);
    if (!ids.length) { res.status(400).json({ success: false, error: 'Nada que restaurar' }); return; }
    const r = await pool.query(`UPDATE expositor_tabla SET deleted_at=NULL WHERE id = ANY($1::int[]) RETURNING id, nombre`, [ids]);
    await pool.query(`UPDATE lamina_tabla SET deleted_at=NULL WHERE tabla_id = ANY($1::int[])`, [ids]);
    res.json({ success: true, restauradas: r.rows.map((x: any) => x.nombre), n: r.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// DESHACER quitar una tabla de una lamina.
app.post('/api/lamina-tabla/:id/restaurar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`UPDATE lamina_tabla SET deleted_at=NULL WHERE id=$1 RETURNING id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.delete('/api/tablas/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    // A la PAPELERA (no se destruye): asi se puede deshacer. Se marcan tambien sus
    // asociaciones a laminas para que la lamina deje de usarla, y vuelvan si se deshace.
    const r = await pool.query(`UPDATE expositor_tabla SET deleted_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id`, [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    await pool.query(`UPDATE lamina_tabla SET deleted_at=NOW() WHERE tabla_id=$1 AND deleted_at IS NULL`, [Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ----- Asociación tabla -> lámina (el "hueco" donde se pega) -----
// GET asociaciones de una lámina.
app.get('/api/sheets/:sheetId/tablas', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT lt.*, t.nombre AS tabla_nombre FROM lamina_tabla lt
         JOIN expositor_tabla t ON t.id = lt.tabla_id AND t.deleted_at IS NULL
        WHERE lt.sheet_id = $1 AND lt.deleted_at IS NULL ORDER BY lt.id`, [Number(req.params.sheetId)]);
    res.json({ success: true, tablas: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// POST asociar tabla a lámina (con bbox del hueco).
app.post('/api/sheets/:sheetId/tablas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const r = await pool.query(
      `INSERT INTO lamina_tabla (sheet_id, tabla_id, x, y, ancho, alto)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [Number(req.params.sheetId), Number(b.tabla_id),
       b.x != null ? Number(b.x) : 2, b.y != null ? Number(b.y) : 20,
       b.ancho != null ? Number(b.ancho) : 60, b.alto != null ? Number(b.alto) : 65]);
    // Asociar una tabla = querer automatizar esta lamina -> quitar la exclusion (si la tenia),
    // que es contradictoria (excluida = no se toca nada, y la tabla justamente la toca).
    await pool.query(`UPDATE sheets SET precios_excluida=FALSE WHERE id=$1 AND precios_excluida=TRUE`, [Number(req.params.sheetId)]);
    logSheetChangeAgrupado('updated_tablas', Number(req.params.sheetId), { id: req.user?.id, name: req.user?.name }, 'tabla de expositor añadida');
    res.json({ success: true, asociacion: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});
// PUT mover/redimensionar el hueco o cambiar la tabla.
app.put('/api/lamina-tabla/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {}; const sets: string[] = []; const vals: any[] = []; let i = 1;
    ['x', 'y', 'ancho', 'alto', 'tabla_id'].forEach(k => { if (b[k] !== undefined) { sets.push(`${k}=$${i++}`); vals.push(Number(b[k])); } });
    if (b.activo !== undefined) { sets.push(`activo=$${i++}`); vals.push(!!b.activo); }
    if (!sets.length) { res.status(400).json({ success: false, error: 'nada que actualizar' }); return; }
    sets.push('updated_at=NOW()'); vals.push(Number(req.params.id));
    const r = await pool.query(`UPDATE lamina_tabla SET ${sets.join(', ')} WHERE id=$${vals.length} RETURNING *`, vals);
    if (r.rows.length) logSheetChangeAgrupado('updated_tablas', r.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'tabla de expositor recolocada');
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true, asociacion: r.rows[0] });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});
// DELETE quitar la tabla de la lámina.
app.delete('/api/lamina-tabla/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`UPDATE lamina_tabla SET deleted_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id, sheet_id`, [Number(req.params.id)]);
    if (r.rows.length) logSheetChangeAgrupado('updated_tablas', r.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'tabla de expositor quitada');
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true });
  } catch (e) { res.status(400).json({ success: false, error: (e as Error).message }); }
});

app.get('/api/admin/limpiar-pruebas/preview', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const counts: any = {};
    const tablas: [string, string][] = [
      ['catalogs', 'catálogos'],
      ['sheets', 'láminas'],
      ['visits', 'visitas'],
      ['annotations', 'anotaciones'],
      ['catalog_versions', 'versiones cerradas'],
      ['visit_emails', 'emails de visitas'],
      ['sheet_audit_log', 'registros de auditoría'],
      ['mega_backups', 'backups MEGA hechos'],
      ['office_summary_sent', 'resúmenes enviados'],
      ['formaciones', 'formaciones (Aula)'],
      ['formacion_versions', 'versiones de formaciones']
    ];
    for (const [tabla, label] of tablas) {
      try {
        const r = await pool.query(`SELECT COUNT(*)::int AS n FROM ${tabla}`);
        counts[tabla] = { label, n: r.rows[0].n };
      } catch (_) {
        counts[tabla] = { label, n: 0 };
      }
    }
    res.json({
      success: true,
      counts,
      se_mantienen: [
        'users (admin + comerciales)',
        'clients (importados de Sage)',
        'products (importados de Sage)',
        'categorias / annotation_templates',
        'mega_folders (las 6 carpetas MEGA)',
        'office_summary_recipients (los 4 emails de oficina)',
        'email_config'
      ]
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

app.post('/api/admin/limpiar-pruebas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const confirmacion = String(req.body.confirmacion || '');
    if (confirmacion !== 'BORRAR') {
      res.status(400).json({ success: false, error: 'Confirmación incorrecta. Debes escribir BORRAR.' });
      return;
    }

    const borrados: any = {};

    // Selección de grupos a borrar (por defecto TODO, para compatibilidad).
    // 'catalogos' IMPLICA 'visitas': no tiene sentido conservar pedidos de catálogos borrados
    // (además evita errores de clave foránea al borrar las láminas que referencian).
    const gruposRaw = Array.isArray(req.body.grupos) ? req.body.grupos.map((g: any) => String(g)) : ['visitas', 'catalogos', 'aula'];
    const wantCatalogos = gruposRaw.includes('catalogos');
    const wantAula = gruposRaw.includes('aula');
    const wantVisitas = gruposRaw.includes('visitas') || wantCatalogos;
    if (!wantVisitas && !wantCatalogos && !wantAula) {
      res.status(400).json({ success: false, error: 'No has seleccionado nada que borrar.' });
      return;
    }

    // 1) Recoger rutas físicas de láminas ANTES de borrar (solo si se borran catálogos)
    const rutasFisicas: string[] = [];
    if (wantCatalogos) {
      const sheetsR = await pool.query(`SELECT imagen_path, miniatura_path FROM sheets`);
      for (const s of sheetsR.rows) {
        for (const p of [s.imagen_path, s.miniatura_path]) {
          if (!p) continue;
          let rel = String(p);
          if (rel.startsWith('/uploads/')) rel = rel.substring('/uploads/'.length);
          else if (rel.startsWith('uploads/')) rel = rel.substring('uploads/'.length);
          rutasFisicas.push(path.join(UPLOADS_DIR, rel));
        }
      }
    }

    // 1b) Rutas fisicas de archivos de formaciones (solo si se borra el Aula)
    if (wantAula) {
      try {
        const formR = await pool.query(`SELECT archivo_path FROM formaciones`);
        for (const f of formR.rows) if (f.archivo_path) rutasFisicas.push(f.archivo_path);
        const formVR = await pool.query(`SELECT archivo_path FROM formacion_versions`);
        for (const f of formVR.rows) if (f.archivo_path) rutasFisicas.push(f.archivo_path);
      } catch (_) { /* si las tablas no existen, seguimos */ }
    }

    // 2) Borrar en orden seguro (hijos antes que padres).
    //    Muchas tienen ON DELETE CASCADE, pero lo hacemos explícito para contar bien.
    // Orden canónico seguro (hijos antes que padres) con el GRUPO de cada tabla.
    // Solo se borran las de los grupos seleccionados.
    const canonico: Array<{ t: string; g: 'visitas' | 'catalogos' | 'aula' }> = [
      { t: 'sheet_audit_log', g: 'catalogos' },
      { t: 'mega_backups', g: 'catalogos' },
      { t: 'office_summary_sent', g: 'catalogos' },
      { t: 'visit_emails', g: 'visitas' },
      { t: 'annotations', g: 'visitas' },
      { t: 'visits', g: 'visitas' },
      { t: 'express_sheets', g: 'catalogos' },
      { t: 'catalog_versions', g: 'catalogos' },
      { t: 'catalog_changes', g: 'catalogos' },
      { t: 'catalog_assignments', g: 'catalogos' },
      { t: 'sheet_categorias', g: 'catalogos' },
      { t: 'sheet_zones', g: 'catalogos' },
      { t: 'sheets', g: 'catalogos' },
      { t: 'catalogs', g: 'catalogos' },
      { t: 'formacion_permisos', g: 'aula' },
      { t: 'formacion_versions', g: 'aula' },
      { t: 'formaciones', g: 'aula' }
    ];
    const grupoActivo = (g: string) => (g === 'visitas' ? wantVisitas : g === 'catalogos' ? wantCatalogos : wantAula);
    const ordenBorrado = canonico.filter(x => grupoActivo(x.g)).map(x => x.t);
    for (const tabla of ordenBorrado) {
      try {
        const r = await pool.query(`DELETE FROM ${tabla}`);
        borrados[tabla] = r.rowCount || 0;
      } catch (e: any) {
        // Si una tabla no existe (ej. catalog_changes en algún entorno), seguimos
        borrados[tabla] = 'tabla no encontrada o error: ' + e.message;
      }
    }

    // 3) Borrar archivos físicos de láminas del disco
    let archivosFisicosBorrados = 0;
    const fsMod = require('fs');
    for (const ruta of rutasFisicas) {
      try {
        if (fsMod.existsSync(ruta)) {
          fsMod.unlinkSync(ruta);
          archivosFisicosBorrados++;
        }
      } catch (e) {
        // Ignorar errores de borrado de archivo individual
      }
    }

    // 4) Borrar carpeta de versiones (PDFs/ZIPs generados) solo si se borran catálogos
    if (wantCatalogos) {
      try {
        const versionsDir = path.join(UPLOADS_DIR, 'versions');
        if (fsMod.existsSync(versionsDir)) {
          for (const f of fsMod.readdirSync(versionsDir)) {
            try { fsMod.unlinkSync(path.join(versionsDir, f)); archivosFisicosBorrados++; } catch {}
          }
        }
      } catch (e) { /* ignorar */ }
    }

    res.json({
      success: true,
      borrados,
      archivos_fisicos_borrados: archivosFisicosBorrados,
      mensaje: 'Datos de prueba eliminados. Productos, clientes, usuarios, plantillas y configuración intactos.'
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Funcion principal del geocoding en background
async function iniciarGeocodingBackground(iniciadoPor: string, soloFaltantes: boolean) {
  _geoState.running = true;
  _geoState.cancelado = false;
  _geoState.procesados = 0;
  _geoState.ok = 0;
  _geoState.errores = 0;
  _geoState.no_encontrados = 0;
  _geoState.ultimoError = '';
  _geoState.iniciadoPor = iniciadoPor;
  _geoState.iniciadoAt = new Date();

  try {
    // Cargar lista de clientes a geocodificar
    const whereClause = soloFaltantes
      ? `WHERE is_active = TRUE AND (latitude IS NULL OR longitude IS NULL)`
      : `WHERE is_active = TRUE`;
    const r = await pool.query(`
      SELECT id, razon_social, direccion, cp, municipio, provincia
      FROM clients
      ${whereClause}
      ORDER BY id
    `);
    _geoState.total = r.rows.length;
    console.log(`[GEOCODE] Iniciado: ${_geoState.total} clientes a procesar (soloFaltantes=${soloFaltantes})`);

    for (const c of r.rows) {
      if (_geoState.cancelado) {
        console.log('[GEOCODE] Cancelado por usuario');
        break;
      }
      // Construir query de búsqueda
      const partes = [];
      if (c.direccion) partes.push(c.direccion);
      if (c.cp) partes.push(c.cp);
      if (c.municipio) partes.push(c.municipio);
      if (c.provincia) partes.push(c.provincia);
      partes.push('Spain'); // siempre limitar a España
      const query = partes.join(', ');

      try {
        const coords = await geocodificarNominatim(query);
        if (coords) {
          await pool.query(
            `UPDATE clients SET latitude = $1, longitude = $2, geo_at = NOW(), geo_status = 'ok' WHERE id = $3`,
            [coords.lat, coords.lon, c.id]
          );
          _geoState.ok++;
        } else {
          // Si no encuentra con dirección completa, intentar solo con municipio + provincia
          if (c.municipio && c.provincia) {
            const queryFallback = `${c.municipio}, ${c.provincia}, Spain`;
            const coordsFallback = await geocodificarNominatim(queryFallback);
            if (coordsFallback) {
              await pool.query(
                `UPDATE clients SET latitude = $1, longitude = $2, geo_at = NOW(), geo_status = 'ok_aprox' WHERE id = $3`,
                [coordsFallback.lat, coordsFallback.lon, c.id]
              );
              _geoState.ok++;
            } else {
              await pool.query(
                `UPDATE clients SET geo_at = NOW(), geo_status = 'no_encontrado' WHERE id = $1`,
                [c.id]
              );
              _geoState.no_encontrados++;
            }
          } else {
            await pool.query(
              `UPDATE clients SET geo_at = NOW(), geo_status = 'no_encontrado' WHERE id = $1`,
              [c.id]
            );
            _geoState.no_encontrados++;
          }
        }
      } catch (err) {
        _geoState.errores++;
        _geoState.ultimoError = (err as Error).message;
        await pool.query(
          `UPDATE clients SET geo_at = NOW(), geo_status = 'error' WHERE id = $1`,
          [c.id]
        ).catch(() => {});
      }

      _geoState.procesados++;
      // Respetar limite de Nominatim: 1 peticion/segundo
      await new Promise(resolve => setTimeout(resolve, 1100));
    }

    console.log(`[GEOCODE] Finalizado: ${_geoState.ok} ok, ${_geoState.no_encontrados} no encontrados, ${_geoState.errores} errores`);
  } catch (err) {
    console.error('[GEOCODE] Error en proceso:', err);
    _geoState.ultimoError = (err as Error).message;
  } finally {
    _geoState.running = false;
    _geoState.cancelado = false;
  }
}

// Llamada individual a Nominatim de OpenStreetMap.
// Devuelve {lat, lon} o null si no encuentra.
async function geocodificarNominatim(query: string): Promise<{lat: number, lon: number} | null> {
  const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=1&countrycodes=es`;
  // Nominatim REQUIERE un User-Agent identificable
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'CatalogPRO-LOMHIFAR/2.0 (f.ayllon66@gmail.com)',
      'Accept-Language': 'es'
    }
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data: any = await resp.json();
  if (!Array.isArray(data) || data.length === 0) return null;
  const r = data[0];
  const lat = parseFloat(r.lat);
  const lon = parseFloat(r.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

// GET clientes para el mapa (con coords + estado)
// Query params:
//   modo: 'todos' | 'pendientes' (default 'todos')
//   bbox: 'lat1,lon1,lat2,lon2' (opcional, filtra por bounding box)
app.get('/api/map/clients', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }
    const userId = effectiveUserId(req);
    const modo = String(req.query.modo || 'todos');
    const bboxStr = String(req.query.bbox || '');

    // Leer config
    const cfgR = await pool.query(
      `SELECT clave, valor FROM email_config WHERE clave IN
       ('planning_ciclo_default','planning_ventana_proxima_dias','planning_ventana_urgente_dias')`
    );
    const cfg: any = {};
    cfgR.rows.forEach((r: any) => { cfg[r.clave] = r.valor; });
    const cicloDefault = Number(cfg.planning_ciclo_default || 90);
    const ventanaProxima = Number(cfg.planning_ventana_proxima_dias || 15);
    const ventanaUrgente = Number(cfg.planning_ventana_urgente_dias || 15);

    // Filtros
    const params: any[] = [];
    let comercialFilter = '';
    if (isEffectiveSales(req)) {
      comercialFilter = await filtroClientesVisibles(userId, params);
    }

    // Bbox filter (cuando "cerca de aquí" envía un area de mapa)
    let bboxFilter = '';
    if (bboxStr) {
      const parts = bboxStr.split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite)) {
        const [lat1, lon1, lat2, lon2] = parts;
        const latMin = Math.min(lat1, lat2);
        const latMax = Math.max(lat1, lat2);
        const lonMin = Math.min(lon1, lon2);
        const lonMax = Math.max(lon1, lon2);
        params.push(latMin); const pLatMin = params.length;
        params.push(latMax); const pLatMax = params.length;
        params.push(lonMin); const pLonMin = params.length;
        params.push(lonMax); const pLonMax = params.length;
        bboxFilter = ` AND c.latitude BETWEEN $${pLatMin} AND $${pLatMax} AND c.longitude BETWEEN $${pLonMin} AND $${pLonMax}`;
      }
    }

    // BAJAS: Sage no las marca como inactivas, arrastra el estado en el NOMBRE
    // ("- BAJA - FARMACIA X", "ANULADO"). En el mapa de un comercial eso son decenas
    // de pines que no va a visitar nunca. Se ocultan salvo que se pidan expresamente.
    const filtroBajas = String(req.query.incluir_bajas || '') === 'true'
      ? ''
      : ` AND c.razon_social !~* '^[[:space:]]*-?[[:space:]]*(baja|anulad)' AND c.no_visitar = FALSE`;

    // Filtro por ZONA de venta (Navarra, Aragón…): centrarse en un territorio.
    let filtroZona = '';
    const zonaIdMapa = Number(req.query.zona_id) || 0;
    if (zonaIdMapa) {
      params.push(zonaIdMapa);
      filtroZona = ` AND c.zona_id = $${params.length}`;
    }

    params.push(cicloDefault); const posCiclo = params.length;
    params.push(ventanaProxima); const posProxima = params.length;
    params.push(ventanaUrgente); const posUrgente = params.length;

    // Solo clientes con coords (NULL coords no se ven en mapa)
    const sql = `
      WITH ultima_visita AS (
        SELECT DISTINCT ON (v.client_id) v.client_id,
          COALESCE(v.confirmed_at, v.created_at) AS fecha_ultima
        FROM visits v WHERE v.status IN ('confirmed','sent')
        ORDER BY v.client_id, COALESCE(v.confirmed_at, v.created_at) DESC
      ),
      base AS (
        SELECT
          c.id, c.sage_code, c.razon_social, c.cif, c.commercial_code,
          c.municipio, c.provincia, c.categoria, c.latitude, c.longitude,
          uv.fecha_ultima,
          COALESCE(c.ciclo_visita_dias, $${posCiclo}) AS ciclo_efectivo,
          CASE WHEN uv.fecha_ultima IS NULL THEN NULL
               ELSE EXTRACT(DAY FROM (NOW() - uv.fecha_ultima))::int
          END AS dias_desde_ultima
        FROM clients c
        LEFT JOIN ultima_visita uv ON uv.client_id = c.id
        WHERE c.is_active = TRUE
          AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL
          ${comercialFilter}
          ${filtroBajas}
          ${filtroZona}
          ${bboxFilter}
      ),
      conEstado AS (
        SELECT *,
          CASE
            WHEN dias_desde_ultima IS NULL THEN 'sin_historial'
            WHEN dias_desde_ultima > (ciclo_efectivo + $${posUrgente}) THEN 'urgente'
            WHEN dias_desde_ultima >= (ciclo_efectivo - $${posProxima}) THEN 'proxima'
            ELSE 'al_dia'
          END AS estado
        FROM base
      )
      SELECT * FROM conEstado
      ${modo === 'pendientes' ? `WHERE estado IN ('urgente','proxima','sin_historial')` : ''}
      ORDER BY razon_social
      LIMIT 2000
    `;

    const r = await pool.query(sql, params);
    res.json({ success: true, clientes: r.rows });
  } catch (e) {
    console.error('[MAP/CLIENTS] ERROR:', (e as Error).message);
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Actualizar bumper de health

// GET una visita concreta + sus anotaciones
// TODAS las zonas de un catalogo de una sola vez. La usa la descarga offline: sin
// zonas guardadas, en una farmacia sin cobertura el comercial ve la lamina pero no
// puede tocar el producto para anotarlo, que es justo lo que necesita.
app.get('/api/catalogs/:id/zones-all', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ success: false, error: 'Parametro id invalido' });
      return;
    }
    const r = await pool.query(`
      SELECT z.*, p.codigo AS producto_codigo, p.nombre AS producto_nombre, p.precio_pvf AS producto_pvf
        FROM sheet_zones z
        LEFT JOIN products p ON p.id = z.product_id
       WHERE z.sheet_id IN (
              SELECT id FROM sheets WHERE catalog_id = $1
              UNION
              SELECT s.id FROM express_sheets es JOIN sheets s ON s.id = es.sheet_id
               WHERE es.express_catalog_id = $1)
       ORDER BY z.sheet_id, z.id`, [id]);
    res.json({ success: true, zones: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// BORRAR una visita entera (solo admin REAL). Para pruebas, duplicados o pedidos que
// nunca debieron existir. Se lleva por delante sus anotaciones y su registro de emails;
// los emails YA ENVIADOS no se pueden retirar, eso se avisa en la pantalla.
app.delete('/api/visits/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ success: false, error: 'Parametro id invalido' });
    return;
  }
  const cli = await pool.connect();
  try {
    const v = await cli.query(
      `SELECT v.id, v.client_id, v.status, c.razon_social
         FROM visits v LEFT JOIN clients c ON c.id = v.client_id WHERE v.id = $1`, [id]);
    if (!v.rows.length) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    await cli.query('BEGIN');
    await cli.query('DELETE FROM annotations WHERE visit_id = $1', [id]);
    try { await cli.query('DELETE FROM visit_emails WHERE visit_id = $1', [id]); } catch (_) { /* si no existe la tabla, da igual */ }
    await cli.query('DELETE FROM visits WHERE id = $1', [id]);
    await cli.query('COMMIT');
    res.json({ success: true, borrada: v.rows[0] });
  } catch (e) {
    await cli.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: (e as Error).message });
  } finally {
    cli.release();
  }
});

// GET mis ultimas visitas cerradas (modo sencillo: "Mis pedidos").
// OJO: literal ANTES de /api/visits/:id o Express lo captura como id invalido.
app.get('/api/visits/mias', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = effectiveUserId(req);
    const limit = Math.min(Number(req.query.limit) || 30, 100);
    const r = await pool.query(`
      SELECT v.id, v.created_at, v.confirmed_at, v.status, c.razon_social AS cliente_nombre,
             (SELECT COUNT(*) FROM annotations a WHERE a.visit_id = v.id) AS num_lineas
      FROM visits v
      LEFT JOIN clients c ON c.id = v.client_id
      WHERE v.user_id = $1 AND v.status = 'confirmed'
      ORDER BY COALESCE(v.confirmed_at, v.created_at) DESC
      LIMIT $2`, [userId, limit]);
    res.json({ success: true, visits: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

app.get('/api/visits/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const v = await pool.query(`
      SELECT v.*, c.razon_social AS cliente_nombre, cat.name AS catalog_nombre, u.name AS comercial_nombre
      FROM visits v
      LEFT JOIN clients c ON c.id = v.client_id
      LEFT JOIN catalogs cat ON cat.id = v.catalog_id
      LEFT JOIN users u ON u.id = v.user_id
      WHERE v.id = $1`, [id]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    // Comercial solo ve las suyas (admin REAL ve todas)
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    // Cargar anotaciones con datos de la lamina
    const anots = await pool.query(`
      SELECT a.*, s.titulo AS sheet_titulo, s.imagen_path AS sheet_imagen, s.orden AS sheet_orden
      FROM annotations a
      LEFT JOIN sheets s ON s.id = a.sheet_id
      WHERE a.visit_id = $1
      ORDER BY a.orden_en_visita, a.id`, [id]);
    res.json({ success: true, visit: v.rows[0], annotations: anots.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST anotar una lamina dentro de una visita
// Body: { sheet_id, texto_libre, tipo? }  tipo: 'pedido' (default), 'devolucion' o 'nota'
app.post('/api/visits/:id/annotations', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const visitId = Number(req.params.id);
    const userId = effectiveUserId(req);
    const { sheet_id, texto_libre, tipo, pos_x, pos_y } = req.body;
    if (!texto_libre || !String(texto_libre).trim()) {
      res.status(400).json({ success: false, error: 'texto_libre obligatorio' });
      return;
    }
    // CANTIDAD: una linea de pedido con 0 o con -5 unidades no significa nada y la
    // oficina no puede facturarla. Se corta aqui, que es por donde entra todo.
    if (req.body.cantidad !== undefined && req.body.cantidad !== null && req.body.cantidad !== '') {
      const c = Number(req.body.cantidad);
      if (!Number.isFinite(c) || c <= 0 || c > 99999) {
        res.status(400).json({ success: false, error: 'La cantidad tiene que ser un número mayor que 0' });
        return;
      }
    }
    // Texto: un pegote de miles de caracteres revienta el PDF y el email de la oficina.
    if (String(texto_libre).length > 500) {
      res.status(400).json({ success: false, error: 'La anotación es demasiado larga (máximo 500 caracteres)' });
      return;
    }
    const tipoFinal = ['pedido','devolucion','nota'].includes(tipo) ? tipo : 'pedido';

    // B7: validar pos_x/pos_y si vienen (deben ser 0-1)
    let posX: number | null = null;
    let posY: number | null = null;
    if (pos_x !== undefined && pos_x !== null && pos_x !== '') {
      const px = Number(pos_x);
      if (!Number.isFinite(px) || px < 0 || px > 1) {
        res.status(400).json({ success: false, error: 'pos_x debe estar entre 0 y 1' });
        return;
      }
      posX = px;
    }
    if (pos_y !== undefined && pos_y !== null && pos_y !== '') {
      const py = Number(pos_y);
      if (!Number.isFinite(py) || py < 0 || py > 1) {
        res.status(400).json({ success: false, error: 'pos_y debe estar entre 0 y 1' });
        return;
      }
      posY = py;
    }

    // Comprobar permiso sobre la visita
    const v = await pool.query(`SELECT user_id, status FROM visits WHERE id = $1`, [visitId]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    if (v.rows[0].status !== 'draft') {
      res.status(400).json({ success: false, error: 'No se pueden añadir anotaciones a una visita ya confirmada' });
      return;
    }
    // La lamina tiene que existir: si no, la BD devolvia su error de clave ajena en
    // crudo ("violates foreign key constraint...") y el comercial no entendia nada.
    if (sheet_id) {
      const s = await pool.query('SELECT 1 FROM sheets WHERE id = $1', [Number(sheet_id)]);
      if (!s.rows.length) {
        res.status(400).json({ success: false, error: 'Esa lámina ya no existe: recarga el catálogo' });
        return;
      }
    }
    // Orden: max+1
    const maxR = await pool.query(
      `SELECT COALESCE(MAX(orden_en_visita),0) AS m FROM annotations WHERE visit_id = $1`,
      [visitId]
    );
    const orden = Number(maxR.rows[0].m) + 1;
    // Fase 2.c': campos opcionales de producto/zona
    const productId = req.body.product_id ? Number(req.body.product_id) : null;
    const cantidad = (req.body.cantidad !== undefined && req.body.cantidad !== null && req.body.cantidad !== '')
      ? Number(req.body.cantidad) : null;
    const zoneId = req.body.zone_id ? Number(req.body.zone_id) : null;
    // Campos de COMISION (productos que no facturamos, ej. Lainco)
    const esComision = !!req.body.es_comision;
    const descuento = (req.body.descuento !== undefined && req.body.descuento !== null && req.body.descuento !== '')
      ? Number(req.body.descuento) : null;
    const almacen = req.body.almacen ? String(req.body.almacen).trim().substring(0, 150) : null;
    const numSocio = req.body.num_socio ? String(req.body.num_socio).trim().substring(0, 60) : null;
    // Referencia suelta tecleada a mano (expositor: gafa que no esta en Sage)
    const referencia = req.body.referencia ? String(req.body.referencia).trim().substring(0, 120) : null;
    // OFERTA APLICADA: se CONGELA en la linea al anotarla. La campana caduca dentro de
    // dos semanas, pero lo que se pidio ese dia con 3+1 se factura con 3+1. Sin esto la
    // oficina no puede facturar: veia unidades sueltas sin bonificacion ni descuento.
    let bonificacion = req.body.bonificacion ? String(req.body.bonificacion).trim().substring(0, 60) : null;
    let ofertaTexto = req.body.oferta_texto ? String(req.body.oferta_texto).trim().substring(0, 120) : null;
    let dtoFinal = descuento;
    // Las NOTAS no son líneas de pedido: no se les cuelga oferta ni bonificación aunque
    // lleven producto. En la fase "visita sin pedido" cada marca guarda su product_id para
    // el histórico futuro, pero no debe arrastrar nada del mundo de facturar.
    if (productId && tipoFinal !== 'nota' && !bonificacion && !ofertaTexto) {
      try {
        const of = (await ofertasVigentesLote([productId]))[productId];
        if (of) {
          ofertaTexto = String(of.label || of.texto || '').substring(0, 120) || null;
          if (of.tipo === 'bonificacion') bonificacion = String(of.texto || of.label || '').substring(0, 60) || null;
          if (of.tipo === 'descuento' && dtoFinal == null && of.valor != null) dtoFinal = Number(of.valor);
        }
      } catch (_) { /* si falla la oferta, la linea se guarda igual */ }
    }
    const notaExtra = req.body.nota_extra ? String(req.body.nota_extra).trim().substring(0, 300) : null;
    // Casilla de la rejilla de reposicion de la que salio esta linea (ver migracion).
    const repCelda = req.body.rep_celda ? String(req.body.rep_celda).trim().substring(0, 160) : null;
    // Campos de devolucion (solo aplican si tipo='devolucion')
    const dev = _parseDevFields(req.body, tipoFinal);
    const r = await pool.query(
      `INSERT INTO annotations (visit_id, sheet_id, orden_en_visita, texto_libre, tipo, pos_x, pos_y, product_id, cantidad, zone_id, es_comision, descuento, almacen, num_socio, referencia, bonificacion, oferta_texto, nota_extra, rep_celda, dev_estado, dev_motivo, dev_resolucion, dev_cambio_producto, dev_cambio_motivo, dev_retirada)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25) RETURNING *`,
      [visitId, sheet_id ? Number(sheet_id) : null, orden, String(texto_libre).trim(), tipoFinal, posX, posY, productId, cantidad, zoneId, esComision, dtoFinal, almacen, numSocio, referencia, bonificacion, ofertaTexto, notaExtra, repCelda, dev.estado, dev.motivo, dev.resolucion, dev.cambioProd, dev.cambioMotivo, dev.retirada]
    );
    res.json({ success: true, annotation: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// PUT editar texto de una anotacion
app.put('/api/annotations/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const { texto_libre, tipo } = req.body;
    if (!texto_libre || !String(texto_libre).trim()) {
      res.status(400).json({ success: false, error: 'texto_libre obligatorio' });
      return;
    }
    if (String(texto_libre).length > 500) {
      res.status(400).json({ success: false, error: 'La anotación es demasiado larga (máximo 500 caracteres)' });
      return;
    }
    if (req.body.cantidad !== undefined && req.body.cantidad !== null && req.body.cantidad !== '') {
      const c = Number(req.body.cantidad);
      if (!Number.isFinite(c) || c <= 0 || c > 99999) {
        res.status(400).json({ success: false, error: 'La cantidad tiene que ser un número mayor que 0' });
        return;
      }
    }
    // Check ownership via visit
    const a = await pool.query(`
      SELECT a.*, v.user_id AS visit_user, v.status AS visit_status
      FROM annotations a JOIN visits v ON v.id = a.visit_id WHERE a.id = $1`, [id]);
    if (a.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Anotación no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && a.rows[0].visit_user !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta anotación' });
      return;
    }
    if (a.rows[0].visit_status !== 'draft') {
      res.status(400).json({ success: false, error: 'No se pueden editar anotaciones de una visita confirmada' });
      return;
    }
    const tipoFinal = ['pedido','devolucion','nota'].includes(tipo) ? tipo : a.rows[0].tipo;
    // Fase 2.c': permitir actualizar cantidad (D2: re-pulsar zona edita cantidad)
    const cantidad = (req.body.cantidad !== undefined && req.body.cantidad !== null && req.body.cantidad !== '')
      ? Number(req.body.cantidad) : a.rows[0].cantidad;
    // descuento/bonificacion/almacen/socio: si el campo VIENE (aunque sea null) se hace
    // caso — así al editar se pueden QUITAR. Si NO viene, se conserva el que había.
    const descuento = req.body.descuento !== undefined
      ? ((req.body.descuento === null || req.body.descuento === '') ? null : Number(req.body.descuento))
      : a.rows[0].descuento;
    const bonificacion = req.body.bonificacion !== undefined
      ? (req.body.bonificacion ? String(req.body.bonificacion).trim().substring(0, 60) : null)
      : a.rows[0].bonificacion;
    const almacen = req.body.almacen !== undefined ? (req.body.almacen ? String(req.body.almacen).trim().substring(0,150) : null) : a.rows[0].almacen;
    const numSocio = req.body.num_socio !== undefined ? (req.body.num_socio ? String(req.body.num_socio).trim().substring(0,60) : null) : a.rows[0].num_socio;
    const notaExtra = req.body.nota_extra !== undefined
      ? (req.body.nota_extra ? String(req.body.nota_extra).trim().substring(0, 300) : null)
      : a.rows[0].nota_extra;
    // Devolucion: si sigue siendo devolucion y llegan campos, se recalculan; si no, se conservan.
    const dev = (tipoFinal === 'devolucion' && req.body.dev_estado !== undefined)
      ? _parseDevFields(req.body, tipoFinal)
      : { estado: a.rows[0].dev_estado, motivo: a.rows[0].dev_motivo, resolucion: a.rows[0].dev_resolucion,
          cambioProd: a.rows[0].dev_cambio_producto, cambioMotivo: a.rows[0].dev_cambio_motivo, retirada: a.rows[0].dev_retirada };
    const r = await pool.query(
      `UPDATE annotations SET texto_libre = $1, tipo = $2, cantidad = $3, descuento = $4, almacen = $5, num_socio = $6, bonificacion = $7, nota_extra = $8, dev_estado = $9, dev_motivo = $10, dev_resolucion = $11, dev_cambio_producto = $12, dev_cambio_motivo = $13, dev_retirada = $14 WHERE id = $15 RETURNING *`,
      [String(texto_libre).trim(), tipoFinal, cantidad, descuento, almacen, numSocio, bonificacion, notaExtra, dev.estado, dev.motivo, dev.resolucion, dev.cambioProd, dev.cambioMotivo, dev.retirada, id]
    );
    res.json({ success: true, annotation: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// DELETE quitar una anotacion
app.delete('/api/annotations/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const a = await pool.query(`
      SELECT a.id, v.user_id AS visit_user, v.status AS visit_status
      FROM annotations a JOIN visits v ON v.id = a.visit_id WHERE a.id = $1`, [id]);
    if (a.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Anotación no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && a.rows[0].visit_user !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta anotación' });
      return;
    }
    if (a.rows[0].visit_status !== 'draft') {
      res.status(400).json({ success: false, error: 'No se pueden borrar anotaciones de una visita confirmada' });
      return;
    }
    await pool.query(`DELETE FROM annotations WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// POST cerrar / confirmar visita
// Body: { notas_generales?, email_cliente_override?, no_enviar_cliente? }
app.post('/api/visits/:id/confirm', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const { notas_generales, email_cliente_override, no_enviar_cliente } = req.body;
    const v = await pool.query(`SELECT * FROM visits WHERE id = $1`, [id]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    if (v.rows[0].status !== 'draft') {
      // Ya cerrada (normalmente desde OTRO dispositivo: la cerró en el móvil y la tablet
      // seguía con la foto vieja). No es un error del comercial: el código YA_CERRADA le
      // dice a la app que la dé por cerrada y siga, sin reenviar nada (Fernando, 7-oct-2026).
      res.status(409).json({ success: false, codigo: 'YA_CERRADA', error: 'Esta visita ya estaba cerrada', status: v.rows[0].status, confirmed_at: v.rows[0].confirmed_at });
      return;
    }
    const huboPedido = await pool.query(
      `SELECT COUNT(*)::int AS n FROM annotations WHERE visit_id = $1 AND tipo IN ('pedido','devolucion')`,
      [id]
    );
    const conPedido = huboPedido.rows[0].n > 0;
    const r = await pool.query(
      `UPDATE visits SET status = 'confirmed', confirmed_at = NOW(),
       notas_generales = $1, hubo_pedido = $2 WHERE id = $3 RETURNING *`,
      [notas_generales ? String(notas_generales).trim() : null, conPedido, id]
    );
    // Actualizar ultima_visita_at del cliente
    await pool.query(`UPDATE clients SET ultima_visita_at = NOW() WHERE id = $1`, [r.rows[0].client_id]);

    // AGENDA: si había una cita PENDIENTE de este cliente para hoy, se da por cumplida
    // sola y se enlaza con esta visita. Así el comercial no tiene que marcar nada: hace
    // la visita y su agenda se pone al día. (La más cercana a hoy si hubiera varias.)
    try {
      await pool.query(
        `UPDATE agenda_citas SET estado = 'realizada', visit_id = $1, updated_at = NOW()
          WHERE id = (
            SELECT id FROM agenda_citas
             WHERE user_id = $2 AND client_id = $3 AND estado = 'pendiente'
               AND fecha = CURRENT_DATE
             ORDER BY hora NULLS LAST LIMIT 1)`,
        [r.rows[0].id, r.rows[0].user_id, r.rows[0].client_id]);
    } catch (e) { console.warn('[AGENDA] no se pudo cerrar la cita:', (e as Error).message); }

    // Resumen pre-envío: opciones del comercial al confirmar
    const opciones = {
      emailClienteOverride: email_cliente_override ? String(email_cliente_override).trim() : null,
      noEnviarCliente: !!no_enviar_cliente
    };

    // VISITA SIN PEDIDO: el comercial ha ido, ha enseñado el catálogo y el cliente no ha
    // comprado. Eso TAMBIEN es una visita y cuenta para su planning, asi que se cierra y
    // queda registrada — pero NO se manda ningun email: la oficina no tiene nada que
    // facturar y al cliente no se le envia un pedido vacio.
    if (conPedido) {
      // C: lanzar los 3 emails (oficina + cliente + comercial) de forma asíncrona.
      // No bloqueamos la respuesta al frontend - los emails se procesan en background.
      enviarEmailsVisita(id, opciones).catch((e: any) => console.error('Error enviando emails visita ' + id + ':', e));
    }

    res.json({ success: true, visit: r.rows[0], sin_pedido: !conPedido });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// POST descartar visita en draft (sin confirmar - la borra)
app.post('/api/visits/:id/discard', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const v = await pool.query(`SELECT * FROM visits WHERE id = $1`, [id]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    if (v.rows[0].status !== 'draft') {
      res.status(400).json({ success: false, error: 'Solo se pueden descartar visitas en borrador' });
      return;
    }
    await pool.query(`DELETE FROM visits WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// D - PLANTILLAS DE ANOTACION (globales, gestion por admin)
// ============================================================================

// GET listar plantillas (cualquier usuario autenticado las puede leer)
app.get('/api/annotation-templates', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT * FROM annotation_templates ORDER BY orden, id`
    );
    res.json({ success: true, templates: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST crear plantilla (admin real)
app.post('/api/annotation-templates', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { texto, tipo } = req.body;
    if (!texto || !String(texto).trim()) {
      res.status(400).json({ success: false, error: 'texto obligatorio' });
      return;
    }
    const tipoFinal = ['pedido','devolucion','nota'].includes(tipo) ? tipo : 'pedido';
    // clase solo aplica a PEDIDO (descuento % / bonificacion); en el resto va null
    const claseFinal = (tipoFinal === 'pedido' && ['descuento','bonificacion','normal'].includes(req.body.clase)) ? req.body.clase : null;
    const maxR = await pool.query(`SELECT COALESCE(MAX(orden),0) AS m FROM annotation_templates`);
    const orden = Number(maxR.rows[0].m) + 1;
    const r = await pool.query(
      `INSERT INTO annotation_templates (texto, tipo, orden, clase) VALUES ($1, $2, $3, $4) RETURNING *`,
      [String(texto).trim().substring(0, 150), tipoFinal, orden, claseFinal]
    );
    res.status(201).json({ success: true, template: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// PUT editar plantilla (admin real)
app.put('/api/annotation-templates/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { texto, tipo } = req.body;
    if (!texto || !String(texto).trim()) {
      res.status(400).json({ success: false, error: 'texto obligatorio' });
      return;
    }
    const tipoFinal = ['pedido','devolucion','nota'].includes(tipo) ? tipo : 'pedido';
    const claseFinal = (tipoFinal === 'pedido' && ['descuento','bonificacion','normal'].includes(req.body.clase)) ? req.body.clase : null;
    const r = await pool.query(
      `UPDATE annotation_templates SET texto=$1, tipo=$2, clase=$3, updated_at=NOW() WHERE id=$4 RETURNING *`,
      [String(texto).trim().substring(0, 150), tipoFinal, claseFinal, id]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Plantilla no encontrada' });
      return;
    }
    res.json({ success: true, template: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// DELETE borrar plantilla (admin real)
app.delete('/api/annotation-templates/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`DELETE FROM annotation_templates WHERE id = $1 RETURNING id`, [id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Plantilla no encontrada' });
      return;
    }
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// PUT reordenar plantillas (admin real)
// Body: { ids: [3, 1, 4, 2] }
app.put('/api/annotation-templates/reorder', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids)) {
      res.status(400).json({ success: false, error: 'ids debe ser array' });
      return;
    }
    await client.query('BEGIN');
    for (let i = 0; i < ids.length; i++) {
      await client.query(`UPDATE annotation_templates SET orden = $1, updated_at = NOW() WHERE id = $2`,
        [i + 1, Number(ids[i])]);
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// ============================================================================
// D - PDF DE VISITA (resumen texto) - función reutilizable
// ============================================================================
const PDFDocumentLib = require('pdfkit');

// Carga los datos completos de una visita (con joins). Usado por PDF y emails.
async function cargarDatosVisitaCompleta(visitId: number) {
  const v = await pool.query(`
    SELECT v.*, c.razon_social AS cliente_nombre, c.cif AS cliente_cif,
           c.direccion AS cliente_direccion, c.cp AS cliente_cp,
           c.municipio AS cliente_municipio, c.provincia AS cliente_provincia,
           c.telefono AS cliente_telefono, c.email AS cliente_email,
           c.email_alternativo AS cliente_email_alternativo,
           c.sage_code AS cliente_sage,
           c.pendiente_alta AS cliente_pendiente_alta,
           c.cif AS cliente_cif, c.direccion AS cliente_direccion, c.cp AS cliente_cp,
           c.whatsapp AS cliente_whatsapp, c.numero_cuenta AS cliente_cuenta,
           c.commercial_code AS cliente_comercial_codigo,
           c.pendiente_alta_notas AS cliente_notas_alta,
           cat.name AS catalog_nombre,
           u.name AS comercial_nombre, u.email AS comercial_email,
           u.copia_pedidos_email AS comercial_copia_email
    FROM visits v
    LEFT JOIN clients c ON c.id = v.client_id
    LEFT JOIN catalogs cat ON cat.id = v.catalog_id
    LEFT JOIN users u ON u.id = v.user_id
    WHERE v.id = $1`, [visitId]);
  if (v.rows.length === 0) return null;
  const visit = v.rows[0];
  const anots = await pool.query(`
    SELECT a.*, s.titulo AS sheet_titulo, s.orden AS sheet_orden, s.tags AS sheet_tags,
           p.codigo AS producto_codigo, p.nombre AS producto_nombre,
           p.ean AS producto_ean, p.precio_pvf AS producto_pvf
    FROM annotations a
    LEFT JOIN sheets s ON s.id = a.sheet_id
    LEFT JOIN products p ON p.id = a.product_id
    WHERE a.visit_id = $1
    ORDER BY a.orden_en_visita, a.id`, [visitId]);
  return { visit, annotations: anots.rows };
}

// Genera el PDF de una visita como Buffer (para descarga o adjunto email)
// verImportes=false por defecto: el PDF se adjunta al email de OFICINA y los importes
// son un dato interno del comercial. El suyo se genera con verImportes=true.
// Las fuentes estandar del PDF (WinAnsi) no tienen emojis: un 💊 en una nota salia
// como "Ø=Ü" y ensuciaba el pedido que lee la oficina. Se quitan al imprimir; en la
// app y en la base de datos el texto se conserva tal cual lo escribio el comercial.
function _sinEmojis(s: any): string {
  return String(s == null ? '' : s)
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ============================================================================
// REPOSICION DE EXPOSITOR: reconstruye la REJILLA que vio el cliente a partir de las
// lineas del pedido (las que llevan rep_celda = "MODELO|COLOR|+1.50"). Sale como bloque
// propio en el resumen, el PDF y el email — 30 lineas sueltas de gafas no las lee nadie;
// el cuadro se entiende de un vistazo y ademas deja ver si el modelo cuadra el 1+1.
// ============================================================================
function _fmtGradPdf(g: string): string {
  const n = parseFloat(String(g).replace('+', '').replace(',', '.'));
  return isNaN(n) ? String(g) : '+' + n.toFixed(2).replace('.', ',');
}
function _rejillaReposicion(annotations: any[]): any | null {
  const lineas = (annotations || []).filter((a: any) => a.rep_celda && (Number(a.cantidad) || 0) > 0);
  if (!lineas.length) return null;
  const cols = new Set<string>();
  const porModelo = new Map<string, Map<string, any>>();
  for (const a of lineas) {
    const partes = String(a.rep_celda).split('|');
    const modelo = partes[0], color = partes[1] || '', grad = partes[2] || '';
    if (!modelo || !grad) continue;
    cols.add(grad);
    if (!porModelo.has(modelo)) porModelo.set(modelo, new Map());
    const filas = porModelo.get(modelo)!;
    if (!filas.has(color)) filas.set(color, { color, celdas: {} as any, codigos: [] as any[], total: 0 });
    const f = filas.get(color);
    const n = Number(a.cantidad) || 0;
    f.celdas[grad] = (f.celdas[grad] || 0) + n;
    f.total += n;
    f.codigos.push({ codigo: a.producto_codigo || '', grad, n });
  }
  const columnas = Array.from(cols).sort((x, y) => gradNum(x) - gradNum(y));
  const modelos = Array.from(porModelo.entries()).map(([modelo, filasMap]) => {
    const filas = Array.from(filasMap.values()).sort((a: any, b: any) => String(a.color).localeCompare(String(b.color)));
    const total = filas.reduce((s: number, f: any) => s + f.total, 0);
    // El par va por MODELO (sumando colores): la bonificacion de gafas suele ser 1+1.
    return { modelo, filas, total, impar: total % 2 !== 0 };
  }).sort((a, b) => a.modelo.localeCompare(b.modelo));
  return { columnas, modelos, total: modelos.reduce((s, m) => s + m.total, 0) };
}

function generarPdfVisitaBuffer(visit: any, annotations: any[], verImportes = false): Promise<Buffer> {
  annotations = (annotations || []).map((a: any) => ({ ...a, texto_libre: _sinEmojis(a.texto_libre) }));
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocumentLib({ size: 'A4', margin: 40 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const fecha = visit.confirmed_at
        ? new Date(visit.confirmed_at).toLocaleDateString('es-ES')
        : new Date(visit.created_at).toLocaleDateString('es-ES');

      // ---------- CABECERA ----------
      doc.fontSize(18).fillColor('#cc007a').text('LOMHIFAR S.L.', { align: 'left' });
      doc.fontSize(9).fillColor('#666').text('Distribución de productos parafarmacéuticos');
      doc.moveDown(0.5);
      doc.fontSize(14).fillColor('#000').text('Resumen de visita comercial');
      doc.moveDown(0.3);
      doc.fontSize(10).fillColor('#666').text(`Generado: ${new Date().toLocaleString('es-ES')}`);
      doc.moveDown(0.8);
      doc.strokeColor('#cc007a').lineWidth(1.5).moveTo(40, doc.y).lineTo(555, doc.y).stroke();
      doc.moveDown(0.8);

      // ---------- DATOS CLIENTE ----------
      doc.fontSize(11).fillColor('#000').font('Helvetica-Bold').text('Cliente');
      doc.font('Helvetica').fontSize(10).fillColor('#000');
      const addLine = (label: string, val: any) => {
        if (val == null || val === '') return;
        doc.font('Helvetica-Bold').text(label + ': ', { continued: true })
           .font('Helvetica').text(String(val));
      };
      addLine('Razón social', visit.cliente_nombre);
      addLine('Código Sage', visit.cliente_sage);
      addLine('CIF', visit.cliente_cif);
      const direccion = [visit.cliente_direccion, visit.cliente_cp, visit.cliente_municipio, visit.cliente_provincia].filter((x: any) => !!x).join(', ');
      if (direccion) addLine('Dirección', direccion);
      addLine('Teléfono', visit.cliente_telefono);
      addLine('Email', visit.cliente_email);
      doc.moveDown(0.6);

      // ---------- DATOS VISITA ----------
      doc.font('Helvetica-Bold').fontSize(11).text('Visita');
      doc.font('Helvetica').fontSize(10);
      addLine('Fecha', fecha);
      addLine('Comercial', visit.comercial_nombre);
      addLine('Catálogo mostrado', visit.catalog_nombre);
      addLine('Estado', visit.status === 'confirmed' ? 'Cerrada' : visit.status === 'sent' ? 'Enviada' : 'Borrador');
      doc.moveDown(0.6);

      // ---------- ANOTACIONES ----------
      const grupos: any = { pedido: [], devolucion: [], nota: [] };
      // Las gafas de reposicion salen en su propio cuadro, no mezcladas con el resto
      // del pedido (si no, son 30 lineas seguidas que nadie lee).
      const rejilla = _rejillaReposicion(annotations);
      annotations.forEach((a: any) => {
        if (a.rep_celda && (Number(a.cantidad) || 0) > 0) return;
        if (grupos[a.tipo]) grupos[a.tipo].push(a);
        else grupos.nota.push(a);
      });

      const pintarGrupo = (titulo: string, items: any[], color: string) => {
        if (items.length === 0) return;
        if (doc.y > 720) doc.addPage();
        doc.font('Helvetica-Bold').fontSize(11).fillColor(color).text(titulo);
        doc.moveDown(0.3);

        // Separar items CON producto (tabla) de los de solo texto libre
        const conProducto = items.filter((a: any) => a.product_id);
        const sinProducto = items.filter((a: any) => !a.product_id);

        // ---- TABLA de productos ----
        if (conProducto.length > 0) {
          const x0 = 40;
          const colCod = x0;
          const colNom = x0 + 75;
          const colCant = x0 + 320;
          const colPvf = x0 + 375;
          const colSub = x0 + 455;
          doc.font('Helvetica-Bold').fontSize(8).fillColor('#666');
          let yH = doc.y;
          doc.text('CÓDIGO', colCod, yH);
          doc.text('PRODUCTO', colNom, yH);
          doc.text('CANT', colCant, yH);
          if (verImportes) {
            doc.text('PVF', colPvf, yH);
            doc.text('SUBTOTAL', colSub, yH);
          } else {
            // Sin importes queda sitio de sobra para lo que SÍ necesita la oficina.
            doc.text('BONIF. / DTO.', colPvf, yH);
          }
          doc.moveDown(0.2);
          doc.strokeColor('#ddd').lineWidth(0.5).moveTo(x0, doc.y).lineTo(555, doc.y).stroke();
          doc.moveDown(0.2);

          let totalGrupo = 0;
          conProducto.forEach((a: any) => {
            if (doc.y > 770) doc.addPage();
            const cant = a.cantidad || 0;
            const pvf = a.producto_pvf != null ? Number(a.producto_pvf) : null;
            // El SUBTOTAL lleva el descuento aplicado. Antes salia el bruto: el comercial
            // veia 2.332,80 € en una linea pactada al -10% que se factura a 2.099,52 €.
            const dto = (a.descuento != null && a.descuento !== '') ? Number(a.descuento) : 0;
            const bruto = (pvf != null && cant) ? pvf * cant : null;
            const sub = bruto != null ? bruto * (1 - (dto || 0) / 100) : null;
            if (sub != null) totalGrupo += sub;
            const yR = doc.y;
            doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text(String(a.producto_codigo || '—'), colCod, yR, { width: 72 });
            doc.font('Helvetica').fontSize(8).text(String(a.producto_nombre || '').substring(0, 60), colNom, yR, { width: 240 });
            doc.fontSize(9).text(cant ? String(cant) : '—', colCant, yR, { width: 50 });
            if (verImportes) {
              doc.text(pvf != null ? pvf.toFixed(2) + '€' : '—', colPvf, yR, { width: 75 });
              doc.text(sub != null ? sub.toFixed(2) + '€' : '—', colSub, yR, { width: 95 });
            } else {
              doc.text(_condicionesLinea(a) || '—', colPvf, yR, { width: 170 });
            }
            // Las condiciones pactadas van SIEMPRE, tambien con importes: son lo que el
            // comercial tiene que recordar de esa linea (3+1, -10%…).
            const cond = _condicionesLinea(a);
            if (verImportes && cond) {
              doc.font('Helvetica-Oblique').fontSize(7).fillColor('#b45309')
                 .text(cond, colNom, doc.y, { width: 240 });
              doc.fillColor('#000');
            }
            doc.moveDown(0.5);
          });
          doc.strokeColor('#ddd').lineWidth(0.5).moveTo(x0, doc.y).lineTo(555, doc.y).stroke();
          doc.moveDown(0.2);
          if (verImportes) {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(color)
               .text('TOTAL (dto. aplicado): ' + totalGrupo.toFixed(2) + '€', x0, doc.y, { width: 510, align: 'right' });
          }
          doc.fillColor('#000');
          doc.moveDown(0.5);
        }

        // ---- Items de texto libre (sin producto) ----
        if (sinProducto.length > 0) {
          doc.font('Helvetica').fontSize(10).fillColor('#000');
          sinProducto.forEach((a: any) => {
            if (doc.y > 770) doc.addPage();
            const num = a.sheet_orden ? `Lám.${a.sheet_orden}` : '—';
            const tit = a.sheet_titulo ? ` · ${a.sheet_titulo}` : '';
            doc.font('Helvetica-Bold').text(`• ${num}${tit}`);
            doc.font('Helvetica').fillColor('#222').text(`    ${a.texto_libre}`);
            doc.fillColor('#000');
            doc.moveDown(0.2);
          });
        }
        doc.moveDown(0.4);
      };

      // ---------- REJILLA DE REPOSICION DE GAFAS ----------
      const pintarRejilla = (rej: any) => {
        if (!rej) return;
        const x0 = 40, anchoTotal = 515;
        const anchoUds = 40;
        const anchoModelo = 148;
        const nCols = Math.max(1, rej.columnas.length);
        const anchoCol = Math.floor((anchoTotal - anchoModelo - anchoUds) / nCols);
        if (doc.y > 640) doc.addPage();
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#9a1259')
           .text('REPOSICION DE EXPOSITOR DE GAFAS (' + rej.total + ' uds)', x0, doc.y);
        doc.moveDown(0.3);
        // Cabecera de la rejilla
        let y = doc.y;
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#666');
        doc.text('MODELO / COLOR', x0, y, { width: anchoModelo });
        rej.columnas.forEach((g: string, i: number) => {
          doc.text(_fmtGradPdf(g), x0 + anchoModelo + i * anchoCol, y, { width: anchoCol, align: 'center' });
        });
        doc.text('UDS', x0 + anchoModelo + nCols * anchoCol, y, { width: anchoUds, align: 'right' });
        doc.moveDown(0.25);
        doc.strokeColor('#d80a6b').lineWidth(0.8).moveTo(x0, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.25);
        rej.modelos.forEach((m: any) => {
          m.filas.forEach((f: any) => {
            if (doc.y > 760) doc.addPage();
            const yR = doc.y;
            doc.font('Helvetica').fontSize(8).fillColor('#000')
               .text(m.modelo + (f.color ? ' · ' + f.color : ''), x0, yR, { width: anchoModelo });
            rej.columnas.forEach((g: string, i: number) => {
              const n = f.celdas[g];
              doc.font(n ? 'Helvetica-Bold' : 'Helvetica').fillColor(n ? '#000' : '#ccc')
                 .text(n ? String(n) : '·', x0 + anchoModelo + i * anchoCol, yR, { width: anchoCol, align: 'center' });
            });
            doc.font('Helvetica-Bold').fillColor('#000')
               .text(String(f.total), x0 + anchoModelo + nCols * anchoCol, yR, { width: anchoUds, align: 'right' });
            doc.moveDown(0.45);
          });
          // Total del modelo + aviso de impar (la bonificacion de gafas suele ser 1+1)
          if (doc.y > 765) doc.addPage();
          doc.font('Helvetica-Bold').fontSize(8).fillColor(m.impar ? '#dc2626' : '#166534')
             .text(m.modelo + ' - total ' + m.total + ' uds' + (m.impar ? '   (IMPAR: no cuadra el 1+1)' : ''),
                   x0, doc.y, { width: anchoTotal });
          doc.moveDown(0.5);
        });
        doc.strokeColor('#ddd').lineWidth(0.5).moveTo(x0, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.3);
        // Codigos para la oficina: la rejilla se lee, pero para servir hace falta el codigo.
        const codigos: string[] = [];
        rej.modelos.forEach((m: any) => m.filas.forEach((f: any) => f.codigos
          .sort((a: any, b: any) => gradNum(a.grad) - gradNum(b.grad))
          .forEach((c: any) => { if (c.codigo) codigos.push(c.codigo + ' x' + c.n); })));
        if (codigos.length) {
          if (doc.y > 740) doc.addPage();
          doc.font('Helvetica').fontSize(7).fillColor('#555')
             .text('Codigos: ' + codigos.join('  ·  '), x0, doc.y, { width: anchoTotal });
          doc.fillColor('#000');
          doc.moveDown(0.6);
        }
      };

      pintarGrupo('PEDIDOS (' + grupos.pedido.length + ')', grupos.pedido, '#166534');
      pintarRejilla(rejilla);
      pintarGrupo('DEVOLUCIONES (' + grupos.devolucion.length + ')', grupos.devolucion, '#92400e');
      pintarGrupo('NOTAS (' + grupos.nota.length + ')', grupos.nota, '#374151');

      if (annotations.length === 0) {
        doc.font('Helvetica-Oblique').fontSize(10).fillColor('#666')
           .text('Esta visita no tiene anotaciones registradas.');
        doc.moveDown(0.6);
      }

      // ---------- NOTAS GENERALES ----------
      if (visit.notas_generales && String(visit.notas_generales).trim()) {
        if (doc.y > 700) doc.addPage();
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#000').text('Notas generales');
        doc.font('Helvetica').fontSize(10).fillColor('#222').text(visit.notas_generales);
        doc.moveDown(0.5);
      }

      // ---------- PIE ----------
      doc.fontSize(8).fillColor('#999').text(
        'LOMHIFAR S.L. · Documento generado automáticamente por CatalogPRO v2',
        40, 800, { width: 515, align: 'center' }
      );
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

function nombrePdfVisita(visit: any): string {
  const fecha = visit.confirmed_at
    ? new Date(visit.confirmed_at).toLocaleDateString('es-ES')
    : new Date(visit.created_at).toLocaleDateString('es-ES');
  return `visita_${visit.cliente_sage || visit.client_id}_${fecha.replace(/\//g, '-')}.pdf`;
}

app.get('/api/visits/:id/pdf', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const datos = await cargarDatosVisitaCompleta(id);
    if (!datos) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    const { visit, annotations } = datos;
    if (isEffectiveSales(req) && visit.user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    // Copia del comercial: lleva importes para su valoracion, salvo que el admin los
    // haya apagado en Configuracion.
    const cfgImp = await leerEmailConfig();
    const buffer = await generarPdfVisitaBuffer(visit, annotations,
      String(cfgImp.importes_visibles_comercial || '1') !== '0');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${nombrePdfVisita(visit)}"`);
    res.end(buffer);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: (e as Error).message });
    }
  }
});

// Endpoint para enviar un PDF de backup local por email (lo usa la pantalla "Mis pedidos guardados")
const uploadBackupMem = multerUtf8({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 } // 25 MB máx
});
app.post('/api/backup/enviar-email', verifyToken, uploadBackupMem.single('adjunto'),
  async (req: AuthRequest, res: Response) => {
  try {
    const destinatario = (req.body?.destinatario || '').trim();
    const asunto = (req.body?.asunto || '').trim() || 'Pedido LOMHIFAR';
    const cuerpo = (req.body?.cuerpo || '').trim();
    if (!destinatario || !destinatario.includes('@')) {
      res.status(400).json({ success: false, error: 'Email destinatario no válido' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Falta el archivo adjunto' });
      return;
    }
    // Construir HTML con el cuerpo (preservando saltos de línea)
    const cuerpoHtml = escapeHtml(cuerpo).replace(/\n/g, '<br>');
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background:#cc007a;color:white;padding:14px 20px;border-radius:8px 8px 0 0">
          <h2 style="margin:0;font-size:18px">📦 Pedido LOMHIFAR</h2>
        </div>
        <div style="padding:18px;background:#fff;border:1px solid #e5e7eb;border-top:0;border-radius:0 0 8px 8px">
          <div style="font-size:14px;color:#333;line-height:1.6">
            ${cuerpoHtml || 'Adjunto el pedido en PDF.'}
          </div>
          <hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0">
          <div style="font-size:12px;color:#9ca3af">
            Email enviado desde CatalogPRO v2 — LOMHIFAR S.L.
          </div>
        </div>
      </div>
    `;
    const result = await enviarEmailConRedireccion({
      rol: 'cliente',
      destinatarioReal: destinatario,
      asunto,
      html,
      attachments: [{
        filename: req.file.originalname || 'pedido.pdf',
        content: req.file.buffer,
        contentType: req.file.mimetype || 'application/pdf'
      }]
    });
    if (!result.ok) {
      res.status(500).json({ success: false, error: result.error || 'No se pudo enviar el email' });
      return;
    }
    res.json({ success: true, destinatarioFinal: result.destinatarioFinal, modo: result.modo });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// C - EMAILS AL CERRAR VISITA (nodemailer + Gmail SMTP)
// ============================================================================
const nodemailer = require('nodemailer');

// Lee toda la config de emails de la BD como objeto
async function leerEmailConfig(): Promise<Record<string,string>> {
  const r = await pool.query(`SELECT clave, valor FROM email_config`);
  const cfg: Record<string,string> = {};
  r.rows.forEach((row: any) => { cfg[row.clave] = row.valor || ''; });
  return cfg;
}

// Construye el transporter de nodemailer con las vars de entorno (Gmail SMTP)
let _transporterCache: any = null;
function getTransporter() {
  if (_transporterCache) return _transporterCache;
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || '587');
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  _transporterCache = nodemailer.createTransport({
    host, port, secure,
    auth: { user, pass },
    // Margen de tiempo amplio: Gmail puede tardar
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 20000
  });
  return _transporterCache;
}

// Helper central: envia 1 email con redireccion automatica si estamos en modo pruebas.
// Argumentos:
//   rol: 'oficina' | 'cliente' | 'comercial' - para saber si redirigir y a donde
//   destinatarioReal: email "real" al que iria en produccion
//   asunto, html, attachments?
// Devuelve: { ok, destinatario_final, message_id?, error?, modo }
async function enviarEmailConRedireccion(opts: {
  rol: 'oficina' | 'cliente' | 'comercial';
  destinatarioReal: string;
  asunto: string;
  html: string;
  attachments?: any[];
  visitId?: number;
  // forzarReal: enviar SIEMPRE al destinatario real aunque el sistema esté en
  // modo pruebas. Solo para correos que el CLIENTE pide explícitamente (p.ej. el
  // PDF de láminas). NO se usa en la copia del pedido al cerrar visita: esa debe
  // seguir respetando el modo pruebas para no molestar a clientes reales.
  forzarReal?: boolean;
}): Promise<{ok: boolean; destinatarioFinal: string; messageId?: string; error?: string; modo: string; real: boolean;}> {
  const cfg = await leerEmailConfig();
  const modo = cfg.modo === 'produccion' ? 'produccion' : 'pruebas';
  const from = process.env.SMTP_FROM || cfg.remitente_from || '"CatalogPRO" <noreply@example.com>';

  // ¿Va al destinatario real? Sí si estamos en producción, o si este envío
  // concreto lo fuerza (forzarReal) aunque el sistema esté en pruebas.
  const enviarReal = modo === 'produccion' || opts.forzarReal === true;

  // Decidir destinatario final segun modo
  let destinatarioFinal = '';
  let asuntoFinal = opts.asunto;
  let htmlFinal = opts.html;
  if (!enviarReal) {
    // Redirigir al email de prueba correspondiente al rol
    if (opts.rol === 'oficina')   destinatarioFinal = cfg.pruebas_email_oficina   || '';
    if (opts.rol === 'cliente')   destinatarioFinal = cfg.pruebas_email_cliente   || '';
    if (opts.rol === 'comercial') destinatarioFinal = cfg.pruebas_email_comercial || '';
    if (!destinatarioFinal) {
      return { ok: false, destinatarioFinal: '', error: `Modo pruebas pero no hay email de pruebas configurado para rol "${opts.rol}". Ve a Configuración.`, modo, real: false };
    }
    // Marcar claramente el email
    asuntoFinal = `[PRUEBA → ${opts.destinatarioReal || '(sin destinatario real)'}] ${opts.asunto}`;
    htmlFinal = `
      <div style="background:#fef3c7;border:2px solid #f59e0b;border-radius:8px;padding:12px;margin-bottom:16px">
        <div style="font-weight:bold;color:#92400e;font-size:14px">⚠️ Este email es una PRUEBA</div>
        <div style="color:#78350f;font-size:13px;margin-top:4px">
          En modo producción habría ido a: <b>${opts.destinatarioReal || '(sin destinatario real)'}</b><br>
          Rol: <b>${opts.rol}</b>
        </div>
      </div>
      ${opts.html}
    `;
  } else {
    // Va al destinatario REAL (producción, o forzado para este envío)
    destinatarioFinal = opts.destinatarioReal;
    if (!destinatarioFinal) {
      return { ok: false, destinatarioFinal: '', error: `No hay destinatario real para rol "${opts.rol}".`, modo, real: true };
    }
  }

  // Enviar
  try {
    const transporter = getTransporter();
    const info = await transporter.sendMail({
      from,
      to: destinatarioFinal,
      subject: asuntoFinal,
      html: htmlFinal,
      attachments: opts.attachments || []
    });
    return { ok: true, destinatarioFinal, messageId: info.messageId, modo, real: enviarReal };
  } catch (e) {
    return { ok: false, destinatarioFinal, error: (e as Error).message, modo, real: enviarReal };
  }
}

// Plantillas HTML
// Texto de lo que lleva aplicado la linea: es lo que la oficina necesita para facturar.
function _condicionesLinea(a: any): string {
  // Una devolucion NO lleva bonif/dto: en su columna va el resumen de la devolucion,
  // para que la oficina lo vea sin abrir otra cosa.
  if (a.tipo === 'devolucion') return _devResumen(a);
  const t: string[] = [];
  if (a.bonificacion) t.push(String(a.bonificacion));
  if (a.descuento != null && a.descuento !== '') t.push('-' + Number(a.descuento) + '%');
  if (a.oferta_texto && !t.length) t.push(String(a.oferta_texto));
  return t.join(' · ');
}

// Resumen en TEXTO PLANO (sin emojis, para el PDF) de una devolucion: estado, motivo,
// que se hace con ella y si el comercial ya retiro la mercancia.
function _devResumen(a: any): string {
  const ESTADO: Record<string, string> = { bueno: 'Buen estado', caducado: 'Caducado', roto: 'Roto/dañado' };
  const t: string[] = [];
  if (a.dev_estado && ESTADO[a.dev_estado]) t.push(ESTADO[a.dev_estado]);
  if (a.dev_motivo) t.push('Motivo: ' + a.dev_motivo);
  if (a.dev_resolucion === 'mismo') t.push('Se repone el mismo, sin cargo');
  else if (a.dev_resolucion === 'otro') {
    let s = 'Cambio por otro producto, sin cargo';
    if (a.dev_cambio_producto) s += ': ' + a.dev_cambio_producto;
    if (a.dev_cambio_motivo) s += ' (' + a.dev_cambio_motivo + ')';
    t.push(s);
  } else if (a.dev_resolucion === 'abono') t.push('Abono');
  t.push(a.dev_retirada === false ? 'PENDIENTE de retirar de la farmacia' : 'Mercancía retirada por el comercial');
  return t.join(' · ');
}

// Aviso para OFICINA cuando el pedido es de un cliente que aun no esta en Sage: van
// todos los datos para darlo de alta sin tener que llamar al comercial a pedirlos.
function _bloqueClienteNuevo(visit: any): string {
  if (!visit.cliente_pendiente_alta) return '';
  const f = (etq: string, v: any) => v ? `<tr><td style="padding:3px 10px 3px 0;color:#7f1d1d">${etq}</td><td style="padding:3px 0"><b>${escapeHtml(String(v))}</b></td></tr>` : '';
  return `
    <div style="border:2px solid #dc2626;background:#fef2f2;border-radius:8px;padding:12px;margin:14px 0">
      <div style="font-family:Arial;font-size:15px;color:#b91c1c;font-weight:bold;margin-bottom:8px">
        ⚠️ CLIENTE NUEVO — HAY QUE DARLO DE ALTA EN SAGE ANTES DE SERVIR
      </div>
      <div style="font-family:Arial;font-size:13px;color:#7f1d1d;margin-bottom:8px">
        Y <b>asignarlo al comercial ${escapeHtml(visit.comercial_nombre || '')}</b>${visit.cliente_comercial_codigo ? ' (código ' + escapeHtml(visit.cliente_comercial_codigo) + ')' : ''}.
      </div>
      <table style="font-family:Arial;font-size:13px">
        ${f('Nombre y apellidos', visit.cliente_nombre)}
        ${f('CIF', visit.cliente_cif)}
        ${f('Dirección', visit.cliente_direccion)}
        ${f('CP', visit.cliente_cp)}
        ${f('Población', visit.cliente_municipio)}
        ${f('Provincia', visit.cliente_provincia)}
        ${f('Teléfono', visit.cliente_telefono)}
        ${f('WhatsApp', visit.cliente_whatsapp)}
        ${f('Email', visit.cliente_email)}
        ${f('Cuenta bancaria', visit.cliente_cuenta)}
        ${f('Notas del comercial', visit.cliente_notas_alta)}
      </table>
      <div style="font-family:Arial;font-size:12px;color:#7f1d1d;margin-top:8px">
        Cuando lo creéis, escribid su código de Sage en la app → <b>🔄 Coordinación</b> y el cliente deja de estar provisional.
      </div>
    </div>`;
}

function plantillaEmailOficina(visit: any, annotations: any[], cfg: Record<string,string>): string {
  // Los IMPORTES son un dato INTERNO del comercial (valoracion aproximada del pedido y
  // estadistica de lo que le compra cada cliente). Ni el cliente ni la oficina los
  // reciben NUNCA: la oficina factura con sus propias tarifas, y lo que necesita para
  // hacerlo son las BONIFICACIONES y DESCUENTOS, no el PVF.
  const verImportes = false;
  const fecha = visit.confirmed_at ? new Date(visit.confirmed_at).toLocaleString('es-ES') : new Date(visit.created_at).toLocaleString('es-ES');
  // Las gafas de reposicion van en su propio cuadro, no sueltas entre los pedidos.
  const rejilla = _rejillaReposicion(annotations);
  const esRepo = (a: any) => a.rep_celda && (Number(a.cantidad) || 0) > 0;
  const peds = annotations.filter((a: any) => a.tipo === 'pedido' && !esRepo(a));
  const devs = annotations.filter((a: any) => a.tipo === 'devolucion');
  const nots = annotations.filter((a: any) => a.tipo === 'nota');
  const grupo = (titulo: string, items: any[], color: string) => {
    if (items.length === 0) return '';
    const conProducto = items.filter((a: any) => a.product_id);
    const sinProducto = items.filter((a: any) => !a.product_id);
    let html = `<h3 style="color:${color};margin-top:18px;margin-bottom:6px;font-size:15px">${titulo} (${items.length})</h3>`;

    // Tabla de productos
    if (conProducto.length > 0) {
      let total = 0;
      html += `
        <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:10px">
          <thead>
            <tr style="background:#f3f4f6;text-align:left">
              <th style="padding:6px 8px;border-bottom:2px solid ${color}">Código</th>
              <th style="padding:6px 8px;border-bottom:2px solid ${color}">Producto</th>
              <th style="padding:6px 8px;border-bottom:2px solid ${color};text-align:center">Cant</th>
              <th style="padding:6px 8px;border-bottom:2px solid ${color}">Bonif. / Dto.</th>
              ${verImportes ? `<th style="padding:6px 8px;border-bottom:2px solid ${color};text-align:right">PVF</th>
              <th style="padding:6px 8px;border-bottom:2px solid ${color};text-align:right">Subtotal</th>` : ''}
            </tr>
          </thead>
          <tbody>
            ${conProducto.map((a: any) => {
              const cant = a.cantidad || 0;
              const pvf = a.producto_pvf != null ? Number(a.producto_pvf) : null;
              const sub = (pvf != null && cant) ? pvf * cant : null;
              if (sub != null) total += sub;
              return `
                <tr>
                  <td style="padding:6px 8px;border-bottom:1px solid #eee"><b>${escapeHtml(a.producto_codigo || '—')}</b></td>
                  <td style="padding:6px 8px;border-bottom:1px solid #eee">${escapeHtml(a.producto_nombre || '')}</td>
                  <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center">${cant || '—'}</td>
                  <td style="padding:6px 8px;border-bottom:1px solid #eee"><b>${escapeHtml(_condicionesLinea(a) || '—')}</b></td>
                  ${verImportes ? `<td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${pvf != null ? pvf.toFixed(2) + '€' : '—'}</td>
                  <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${sub != null ? sub.toFixed(2) + '€' : '—'}</td>` : ''}
                </tr>
              `;
            }).join('')}
          </tbody>
          ${verImportes ? `<tfoot>
            <tr>
              <td colspan="4" style="padding:8px;text-align:right;font-weight:bold;color:${color}">TOTAL PVF:</td>
              <td style="padding:8px;text-align:right;font-weight:bold;color:${color}">${total.toFixed(2)}€</td>
            </tr>
          </tfoot>` : ''}
        </table>
      `;
    }

    // Items de texto libre
    if (sinProducto.length > 0) {
      html += `
        <ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6">
          ${sinProducto.map((a: any) => `
            <li>
              <b>${a.sheet_orden ? 'Lám.' + a.sheet_orden : '—'}${a.sheet_titulo ? ' · ' + escapeHtml(a.sheet_titulo) : ''}</b><br>
              <span style="color:#444">${escapeHtml(a.texto_libre)}</span>
            </li>
          `).join('')}
        </ul>
      `;
    }
    return html;
  };
  return `
    <div style="font-family:Arial,sans-serif;color:#222;max-width:680px">
      <h2 style="color:#cc007a;margin:0 0 4px">📋 Nueva visita cerrada</h2>
      ${_bloqueClienteNuevo(visit)}
      <div style="color:#666;font-size:13px">${escapeHtml(fecha)}</div>
      <table style="margin-top:14px;font-size:14px;border-collapse:collapse">
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Cliente:</b></td><td>${escapeHtml(visit.cliente_nombre || '—')}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Código Sage:</b></td><td>${escapeHtml(visit.cliente_sage || '—')}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>CIF:</b></td><td>${escapeHtml(visit.cliente_cif || '—')}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Comercial:</b></td><td>${escapeHtml(visit.comercial_nombre || '—')}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Catálogo:</b></td><td>${escapeHtml(visit.catalog_nombre || '—')}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Resultado:</b></td><td>${visit.hubo_pedido ? '<b style="color:#166534">🛒 Con pedido</b>' : '<span style="color:#6b7280">Sin pedido</span>'}</td></tr>
      </table>
      ${grupo('PEDIDOS', peds, '#166534')}
      ${_htmlRejillaReposicion(rejilla, true)}
      ${grupo('DEVOLUCIONES', devs, '#92400e')}
      ${grupo('NOTAS', nots, '#374151')}
      ${visit.notas_generales ? `
        <h3 style="margin-top:18px;margin-bottom:6px;font-size:15px">Notas generales</h3>
        <p style="white-space:pre-wrap;font-size:14px;background:#f9f9f9;padding:10px;border-radius:6px">${escapeHtml(visit.notas_generales)}</p>
      ` : ''}
      <p style="margin-top:24px;color:#666;font-size:13px">Adjunto el PDF resumen para procesar el pedido.</p>
      ${cfg.firma_html || ''}
    </div>
  `;
}

function plantillaEmailCliente(visit: any, annotations: any[], cfg: Record<string,string>): string {
  const fecha = visit.confirmed_at ? new Date(visit.confirmed_at).toLocaleDateString('es-ES') : new Date(visit.created_at).toLocaleDateString('es-ES');
  // Al cliente, la reposicion en cuadro (lo que fue viendo del expositor) y sin codigos.
  const rejilla = _rejillaReposicion(annotations);
  const esRepo = (a: any) => a.rep_celda && (Number(a.cantidad) || 0) > 0;
  const peds = annotations.filter((a: any) => a.tipo === 'pedido' && !esRepo(a));
  const devs = annotations.filter((a: any) => a.tipo === 'devolucion');
  return `
    <div style="font-family:Arial,sans-serif;color:#222;max-width:680px">
      <h2 style="color:#cc007a;margin:0 0 8px">Visita comercial — Resumen</h2>
      <p style="font-size:14px">Hola,</p>
      <p style="font-size:14px">Le confirmamos que <b>${escapeHtml(visit.comercial_nombre || 'un comercial de LOMHIFAR')}</b> ha visitado <b>${escapeHtml(visit.cliente_nombre || '')}</b> el ${escapeHtml(fecha)}.</p>
      ${peds.length > 0 ? `
        <h3 style="color:#166534;margin-top:18px;margin-bottom:6px;font-size:15px">Pedido (${peds.length})</h3>
        <ul style="font-size:14px;line-height:1.7">
          ${peds.map((a: any) => `<li><b>${a.sheet_titulo ? escapeHtml(a.sheet_titulo) : 'Lám.' + (a.sheet_orden || '—')}</b>: ${escapeHtml(a.texto_libre)}</li>`).join('')}
        </ul>
      ` : ''}
      ${_htmlRejillaReposicion(rejilla, false)}
      ${devs.length > 0 ? `
        <h3 style="color:#92400e;margin-top:18px;margin-bottom:6px;font-size:15px">Devoluciones (${devs.length})</h3>
        <ul style="font-size:14px;line-height:1.7">
          ${devs.map((a: any) => `<li><b>${a.sheet_titulo ? escapeHtml(a.sheet_titulo) : 'Lám.' + (a.sheet_orden || '—')}</b>: ${escapeHtml(a.texto_libre)}</li>`).join('')}
        </ul>
      ` : ''}
      ${peds.length === 0 && devs.length === 0 && !rejilla ? `
        <p style="font-size:14px;background:#f3f4f6;padding:10px;border-radius:6px;color:#374151">En esta visita no se registró pedido. Si detecta alguna discrepancia, contacte con nosotros.</p>
      ` : ''}
      <p style="margin-top:24px;font-size:14px">Nuestro equipo procesará el pedido a la mayor brevedad. Si necesita modificar algo, no dude en contactar con su comercial.</p>
      <p style="font-size:14px">Gracias por confiar en LOMHIFAR.</p>
      ${cfg.firma_html || ''}
    </div>
  `;
}

function plantillaEmailComercial(visit: any, annotations: any[], cfg: Record<string,string>): string {
  const fecha = visit.confirmed_at ? new Date(visit.confirmed_at).toLocaleString('es-ES') : new Date(visit.created_at).toLocaleString('es-ES');
  return `
    <div style="font-family:Arial,sans-serif;color:#222;max-width:680px">
      <h2 style="color:#cc007a;margin:0 0 4px">✅ Visita registrada</h2>
      <p style="font-size:14px">Hola ${escapeHtml(visit.comercial_nombre || '')},</p>
      <p style="font-size:14px">Tu visita con <b>${escapeHtml(visit.cliente_nombre || '')}</b> del ${escapeHtml(fecha)} ha sido registrada correctamente.</p>
      <table style="margin-top:14px;font-size:14px">
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Anotaciones totales:</b></td><td>${annotations.length}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Pedidos:</b></td><td>${annotations.filter((a: any) => a.tipo === 'pedido').length}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Devoluciones:</b></td><td>${annotations.filter((a: any) => a.tipo === 'devolucion').length}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666"><b>Notas:</b></td><td>${annotations.filter((a: any) => a.tipo === 'nota').length}</td></tr>
      </table>
      <p style="margin-top:20px;font-size:14px;color:#666">Adjunto el PDF como copia para tu archivo personal.</p>
      ${cfg.firma_html || ''}
    </div>
  `;
}

// La rejilla de reposicion en HTML, para los emails. `conCodigos` solo para la oficina
// (el cliente no necesita ver codigos de Sage) y el aviso de impar tambien es interno:
// al cliente se le manda el cuadro limpio de lo que ha pedido.
function _htmlRejillaReposicion(rej: any, conCodigos: boolean): string {
  if (!rej) return '';
  const th = 'padding:5px 6px;border-bottom:2px solid #d80a6b;font-size:12px;color:#9a1259';
  const td = 'padding:5px 6px;border-bottom:1px solid #eee;font-size:13px;text-align:center';
  let html = `<h3 style="color:#9a1259;margin-top:18px;margin-bottom:6px;font-size:15px">👓 Reposición de expositor (${rej.total} uds)</h3>
    <table style="width:100%;border-collapse:collapse;margin-bottom:8px">
      <thead><tr style="background:#fff1f7;text-align:center">
        <th style="${th};text-align:left">Modelo / color</th>
        ${rej.columnas.map((g: string) => `<th style="${th}">${_fmtGradPdf(g)}</th>`).join('')}
        <th style="${th};text-align:right">Uds</th>
      </tr></thead><tbody>`;
  rej.modelos.forEach((m: any) => {
    m.filas.forEach((f: any) => {
      html += `<tr>
        <td style="${td};text-align:left">${escapeHtml(m.modelo)}${f.color ? ' · <span style="color:#6b7280">' + escapeHtml(f.color) + '</span>' : ''}</td>
        ${rej.columnas.map((g: string) => `<td style="${td}">${f.celdas[g] ? '<b>' + f.celdas[g] + '</b>' : '<span style="color:#d1d5db">·</span>'}</td>`).join('')}
        <td style="${td};text-align:right"><b>${f.total}</b></td>
      </tr>`;
    });
    html += `<tr style="background:${m.impar && conCodigos ? '#fef2f2' : '#f9fafb'}">
      <td colspan="${rej.columnas.length + 2}" style="padding:4px 6px;font-size:12px;border-bottom:1px solid #eee">
        <b>${escapeHtml(m.modelo)} — total ${m.total} uds</b>
        ${m.impar && conCodigos ? '<span style="color:#dc2626;font-weight:bold"> · IMPAR: no cuadra el 1+1</span>' : ''}
      </td></tr>`;
  });
  html += '</tbody></table>';
  if (conCodigos) {
    const codigos: string[] = [];
    rej.modelos.forEach((m: any) => m.filas.forEach((f: any) => f.codigos
      .slice()
      .sort((a: any, b: any) => gradNum(a.grad) - gradNum(b.grad))
      .forEach((c: any) => { if (c.codigo) codigos.push(escapeHtml(c.codigo) + ' ×' + c.n); })));
    if (codigos.length) {
      html += `<p style="font-size:12px;color:#555;margin:0 0 10px">
        <b>Códigos:</b> ${codigos.join(' · ')}</p>`;
    }
  }
  return html;
}

// Helper escapado HTML basico
function escapeHtml(s: any): string {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// EE1+FF3+GG3: notificar a comerciales asignados cuando se cierra una versión nueva.
// Fire-and-forget: si algo falla, solo se loguea, no rompe el cierre de versión.
// Respeta el toggle ON/OFF de cada comercial (recibir_notificaciones).
async function notificarComercialesNuevaVersion(catalogId: number, versionCerrada: number, totalLaminas: number, cerradorId: number | null) {
  try {
    // 1) Cargar info del catálogo
    const catR = await pool.query(`SELECT id, name, tipo FROM catalogs WHERE id = $1`, [catalogId]);
    if (catR.rows.length === 0) return;
    const cat = catR.rows[0];

    // 2) Nombre del admin que cerró la versión (si lo conocemos)
    let nombreCerrador = 'el administrador';
    if (cerradorId) {
      const adminR = await pool.query(`SELECT name FROM users WHERE id = $1`, [cerradorId]);
      if (adminR.rows.length > 0) nombreCerrador = adminR.rows[0].name;
    }

    // 3) Buscar comerciales asignados a este catálogo, activos y con notificaciones ON
    const comerciales = await pool.query(`
      SELECT u.id, u.email, u.name
      FROM users u
      JOIN catalog_assignments ca ON ca.user_id = u.id
      WHERE ca.catalog_id = $1
        AND u.is_active = TRUE
        AND u.role = 'sales'
        AND COALESCE(u.recibir_notificaciones, TRUE) = TRUE
        AND u.email IS NOT NULL AND u.email <> ''
    `, [catalogId]);

    if (comerciales.rows.length === 0) {
      console.log('[notif] Sin comerciales asignados a notificar para catálogo ' + catalogId);
      return;
    }

    // 4) Enlace a la app (Railway URL desde env o fallback)
    const appUrl = process.env.APP_PUBLIC_URL || 'https://catalogo-pro-v2-production.up.railway.app';

    // 5) HTML del email (FF3: aviso + resumen + enlace)
    const asunto = `📚 Nueva versión disponible · ${cat.name}`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333">
        <div style="background: linear-gradient(135deg, #cc007a 0%, #a3005f 100%); color: #fff; padding: 24px; border-radius: 8px 8px 0 0">
          <h2 style="margin: 0; font-size: 20px">📚 Nueva versión del catálogo</h2>
          <p style="margin: 8px 0 0 0; opacity: 0.9; font-size: 14px">CatalogPRO · LOMHIFAR</p>
        </div>
        <div style="background: #fff; padding: 24px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 8px 8px">
          <p style="margin: 0 0 14px 0; font-size: 14px">Hola,</p>
          <p style="margin: 0 0 14px 0; font-size: 14px">
            <b>${escapeHtml(nombreCerrador)}</b> acaba de cerrar una nueva versión de uno de tus catálogos asignados:
          </p>
          <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin: 14px 0">
            <div style="font-size: 16px; font-weight: 600; color: #111827; margin-bottom: 8px">
              ${escapeHtml(cat.name)} ${cat.tipo === 'express' ? '<span style="background:#eff6ff;color:#1e40af;font-size:11px;padding:2px 8px;border-radius:10px;font-weight:600">EXPRESS</span>' : ''}
            </div>
            <div style="font-size: 13px; color: #6b7280">
              📌 Versión <b>${versionCerrada}</b> · 📄 ${totalLaminas} láminas
            </div>
          </div>
          <p style="margin: 14px 0; font-size: 14px">
            Abre la app y sincroniza para tener las novedades en tu dispositivo:
          </p>
          <div style="text-align: center; margin: 24px 0">
            <a href="${appUrl}" style="display: inline-block; background: #cc007a; color: #fff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px">
              🚀 Abrir CatalogPRO
            </a>
          </div>
          <hr style="border: none; border-top: 1px solid #f3f4f6; margin: 20px 0">
          <p style="font-size: 11px; color: #9ca3af; margin: 0">
            Recibes este email porque tienes activadas las notificaciones en tu cuenta.
            Para desactivarlas, entra a la app → <b>Mi cuenta</b> → Notificaciones.
          </p>
        </div>
      </div>
    `;

    // 6) Enviar a cada comercial (en paralelo, fire-and-forget)
    let okCount = 0, errCount = 0;
    for (const com of comerciales.rows) {
      try {
        const r = await enviarEmailConRedireccion({
          rol: 'comercial',
          destinatarioReal: com.email,
          asunto,
          html
        });
        if (r.ok) okCount++; else errCount++;
      } catch (e: any) {
        errCount++;
        console.error('[notif] Error enviando a ' + com.email + ':', e.message);
      }
    }
    console.log(`[notif] Catálogo ${catalogId} v${versionCerrada}: ${okCount} OK, ${errCount} fallidos de ${comerciales.rows.length}`);
  } catch (e: any) {
    console.error('[notif] Error global notificando nueva versión:', e.message);
  }
}

// Funcion principal: envia los 3 emails al cerrar visita
// Se llama de forma asincrona (fire-and-forget) desde POST /api/visits/:id/confirm
async function enviarEmailsVisita(visitId: number, opciones?: { emailClienteOverride?: string | null; noEnviarCliente?: boolean }) {
  try {
    const datos = await cargarDatosVisitaCompleta(visitId);
    if (!datos) return;
    const { visit, annotations } = datos;
    const cfg = await leerEmailConfig();
    const fecha = visit.confirmed_at ? new Date(visit.confirmed_at).toLocaleDateString('es-ES') : new Date(visit.created_at).toLocaleDateString('es-ES');
    // Si el cliente aun no esta en Sage, que se vea en el ASUNTO: es lo primero que
    // mira administracion en la bandeja.
    const asuntoBase = (visit.cliente_pendiente_alta ? '⚠️ ALTA CLIENTE · ' : '') +
      `Visita ${fecha} · ${visit.cliente_nombre || 'Cliente'}`;

    // Generar PDF una sola vez
    let pdfBuffer: Buffer | null = null;
    try {
      pdfBuffer = await generarPdfVisitaBuffer(visit, annotations, false);   // a oficina/cliente nunca
    } catch (e) {
      console.error('Error generando PDF para visita ' + visitId + ':', (e as Error).message);
    }
    const pdfFilename = nombrePdfVisita(visit);
    const adjuntoPdf = pdfBuffer ? [{ filename: pdfFilename, content: pdfBuffer, contentType: 'application/pdf' }] : [];

    // 1) Email a oficina (con PDF adjunto)
    const oficinaEmails = (cfg.oficina_emails || '').split(',').map(s => s.trim()).filter(Boolean);
    if (oficinaEmails.length > 0 || cfg.modo === 'pruebas') {
      const oficinaReal = oficinaEmails.join(', ');
      const r = await enviarEmailConRedireccion({
        rol: 'oficina',
        destinatarioReal: oficinaReal,
        asunto: `[OFICINA] ${asuntoBase}`,
        html: plantillaEmailOficina(visit, annotations, cfg),
        attachments: adjuntoPdf,
        visitId
      });
      await pool.query(
        `INSERT INTO visit_emails (visit_id, destinatario, destinatario_real, rol, modo, asunto, ok, error, message_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [visitId, r.destinatarioFinal, oficinaReal, 'oficina', r.modo, `[OFICINA] ${asuntoBase}`, r.ok, r.error || null, r.messageId || null]
      );
    }

    // 2) Email al cliente (sin PDF para que sea ligero - confirmacion simple)
    // Resumen pre-envío: el comercial puede haber pedido NO enviar al cliente,
    // o haber especificado un email distinto al del cliente (override).
    // Interruptor global: mientras "copia_cliente_cierre" NO sea "si", no se envía la
    // confirmación automática al CLIENTE al cerrar visita (Fernando: aún no queremos que
    // el cliente reciba la copia de lo anotado). La OFICINA y el COMERCIAL sí la reciben,
    // y el PDF de láminas a petición es otro flujo aparte (ese va real siempre).
    const copiaClientePermitida = String(cfg.copia_cliente_cierre || 'no').toLowerCase() === 'si';
    const noEnviarCliente = opciones?.noEnviarCliente === true || !copiaClientePermitida;
    const clienteReal = noEnviarCliente
      ? ''
      : (opciones?.emailClienteOverride || visit.cliente_email || '');
    if (!noEnviarCliente && (clienteReal || cfg.modo === 'pruebas')) {
      const r = await enviarEmailConRedireccion({
        rol: 'cliente',
        destinatarioReal: clienteReal,
        asunto: asuntoBase,
        html: plantillaEmailCliente(visit, annotations, cfg),
        visitId
      });
      await pool.query(
        `INSERT INTO visit_emails (visit_id, destinatario, destinatario_real, rol, modo, asunto, ok, error, message_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [visitId, r.destinatarioFinal, clienteReal, 'cliente', r.modo, asuntoBase, r.ok, r.error || null, r.messageId || null]
      );
    }

    // 3) Email al comercial (con PDF adjunto, copia personal)
    const comercialReal = visit.comercial_email || '';
    if (comercialReal || cfg.modo === 'pruebas') {
      const r = await enviarEmailConRedireccion({
        rol: 'comercial',
        destinatarioReal: comercialReal,
        asunto: `[COPIA] ${asuntoBase}`,
        html: plantillaEmailComercial(visit, annotations, cfg),
        attachments: adjuntoPdf,
        visitId
      });
      await pool.query(
        `INSERT INTO visit_emails (visit_id, destinatario, destinatario_real, rol, modo, asunto, ok, error, message_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [visitId, r.destinatarioFinal, comercialReal, 'comercial', r.modo, `[COPIA] ${asuntoBase}`, r.ok, r.error || null, r.messageId || null]
      );
    }

    // 4) COPIA de pedidos a los emails extra del comercial (p.ej. administración). Mismo
    //    contenido y PDF que la copia del comercial. Se manda a cada dirección por separado.
    const copiaExtra = String(visit.comercial_copia_email || '')
      .split(',').map((s: string) => s.trim()).filter((s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
    for (const dir of copiaExtra) {
      try {
        const rc = await enviarEmailConRedireccion({
          rol: 'comercial',
          destinatarioReal: dir,
          asunto: `[COPIA] ${asuntoBase}`,
          html: plantillaEmailComercial(visit, annotations, cfg),
          attachments: adjuntoPdf,
          visitId
        });
        await pool.query(
          `INSERT INTO visit_emails (visit_id, destinatario, destinatario_real, rol, modo, asunto, ok, error, message_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [visitId, rc.destinatarioFinal, dir, 'comercial', rc.modo, `[COPIA] ${asuntoBase}`, rc.ok, rc.error || null, rc.messageId || null]
        );
      } catch (e) {
        console.error('[visita] Error enviando copia de pedido a ' + dir + ':', (e as Error).message);
      }
    }
  } catch (e) {
    console.error('Error en enviarEmailsVisita(' + visitId + '):', (e as Error).message);
  }
}

// ============================================================================
// C - ENDPOINTS DE CONFIG DE EMAIL Y LOG DE ENVIOS
// ============================================================================

// GET config actual de emails (admin real)
app.get('/api/email-config', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT clave, valor, descripcion FROM email_config ORDER BY clave`);
    res.json({ success: true, config: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// PUT actualizar varios valores de config a la vez (admin real)
// Body: { values: { clave: valor, clave2: valor2, ... } }
app.put('/api/email-config', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const { values } = req.body;
    if (!values || typeof values !== 'object') {
      res.status(400).json({ success: false, error: 'Falta body.values con las claves a actualizar' });
      return;
    }
    await client.query('BEGIN');
    for (const k of Object.keys(values)) {
      const v = values[k] == null ? '' : String(values[k]);
      // Solo actualiza si la clave existe (no permitimos crear claves nuevas via PUT)
      await client.query(
        `UPDATE email_config SET valor = $1, updated_at = NOW() WHERE clave = $2`,
        [v, k]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// POST email de prueba SMTP (verificar configuracion)
// Body: { to: 'email@ejemplo.com' }
app.post('/api/email-config/test', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { to } = req.body;
    if (!to) {
      res.status(400).json({ success: false, error: 'Falta destinatario "to"' });
      return;
    }
    const cfg = await leerEmailConfig();
    const transporter = getTransporter();
    const from = process.env.SMTP_FROM || cfg.remitente_from || '"CatalogPRO" <noreply@example.com>';
    const info = await transporter.sendMail({
      from,
      to,
      subject: 'CatalogPRO v2 - Prueba de envío SMTP',
      html: `
        <div style="font-family:Arial,sans-serif">
          <h2 style="color:#cc007a">✅ Prueba de envío correcta</h2>
          <p>Si recibes este email, la configuración SMTP de CatalogPRO v2 está funcionando.</p>
          <p style="color:#666;font-size:12px">Enviado: ${new Date().toLocaleString('es-ES')}</p>
        </div>
      `
    });
    res.json({ success: true, message_id: info.messageId });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GET log de emails enviados de una visita
app.get('/api/visits/:id/emails', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    // Comprobar acceso
    const v = await pool.query(`SELECT user_id FROM visits WHERE id = $1`, [id]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    const r = await pool.query(
      `SELECT * FROM visit_emails WHERE visit_id = $1 ORDER BY sent_at`,
      [id]
    );
    res.json({ success: true, emails: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST reenviar TODOS los emails de una visita (admin o dueño de visita)
app.post('/api/visits/:id/resend-emails', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const v = await pool.query(`SELECT user_id, status FROM visits WHERE id = $1`, [id]);
    if (v.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    if (isEffectiveSales(req) && v.rows[0].user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    if (v.rows[0].status !== 'confirmed' && v.rows[0].status !== 'sent') {
      res.status(400).json({ success: false, error: 'Solo se pueden reenviar emails de visitas cerradas' });
      return;
    }
    // Lanzar reenvio (async, no esperamos)
    enviarEmailsVisita(id).catch(e => console.error('Error reenvio emails visita ' + id + ':', e));
    res.json({ success: true, message: 'Reenvío en curso. Revisa el log en unos segundos.' });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// POST reenviar SOLO el email del cliente a una direccion puntual (caso "el cliente
// llama diciendo que no lo recibe y pide que lo mandes a otra direccion").
// Body: { email: 'destino@ej.com', guardar_en_cliente?: boolean }
// Si guardar_en_cliente=true ademas sobrescribe clients.email_alternativo.
app.post('/api/visits/:id/resend-to-custom', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = effectiveUserId(req);
    const { email, guardar_en_cliente } = req.body;
    if (!email || !String(email).trim()) {
      res.status(400).json({ success: false, error: 'Falta email destino' });
      return;
    }
    const emailDest = String(email).trim();
    // Validación básica de email
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailDest)) {
      res.status(400).json({ success: false, error: 'Email no válido' });
      return;
    }
    // Cargar visita completa para verificar permisos y generar email
    const datos = await cargarDatosVisitaCompleta(id);
    if (!datos) {
      res.status(404).json({ success: false, error: 'Visita no encontrada' });
      return;
    }
    const { visit, annotations } = datos;
    if (isEffectiveSales(req) && visit.user_id !== userId) {
      res.status(403).json({ success: false, error: 'No tienes acceso a esta visita' });
      return;
    }
    if (visit.status !== 'confirmed' && visit.status !== 'sent') {
      res.status(400).json({ success: false, error: 'Solo se pueden reenviar emails de visitas cerradas' });
      return;
    }

    const cfg = await leerEmailConfig();
    const fecha = visit.confirmed_at ? new Date(visit.confirmed_at).toLocaleDateString('es-ES') : new Date(visit.created_at).toLocaleDateString('es-ES');
    // Si el cliente aun no esta en Sage, que se vea en el ASUNTO: es lo primero que
    // mira administracion en la bandeja.
    const asuntoBase = (visit.cliente_pendiente_alta ? '⚠️ ALTA CLIENTE · ' : '') +
      `Visita ${fecha} · ${visit.cliente_nombre || 'Cliente'}`;

    // Generar PDF (mismo que email cliente original) y adjuntarlo
    let pdfBuffer: Buffer | null = null;
    try {
      pdfBuffer = await generarPdfVisitaBuffer(visit, annotations, false);   // a oficina/cliente nunca
    } catch (e) {
      console.error('Error generando PDF para visita ' + id + ':', (e as Error).message);
    }
    const adjuntoPdf = pdfBuffer ? [{ filename: nombrePdfVisita(visit), content: pdfBuffer, contentType: 'application/pdf' }] : [];

    // En este endpoint el "destinatario real" es el email que el comercial ha indicado
    // (no el del Sage). En modo pruebas igualmente se redirige al email de pruebas
    // del rol cliente para no enviar nada real durante el desarrollo.
    const r = await enviarEmailConRedireccion({
      rol: 'cliente',
      destinatarioReal: emailDest,
      asunto: `[REENVÍO] ${asuntoBase}`,
      html: plantillaEmailCliente(visit, annotations, cfg),
      attachments: adjuntoPdf,
      visitId: id
    });

    // Loguearlo
    await pool.query(
      `INSERT INTO visit_emails (visit_id, destinatario, destinatario_real, rol, modo, asunto, ok, error, message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, r.destinatarioFinal, emailDest, 'cliente', r.modo, `[REENVÍO] ${asuntoBase}`, r.ok, r.error || null, r.messageId || null]
    );

    // Si el envio fue OK y el usuario quiere guardar el email para futuras visitas,
    // sobrescribir clients.email_alternativo del cliente de esta visita
    let guardado = false;
    if (r.ok && guardar_en_cliente) {
      await pool.query(
        `UPDATE clients SET email_alternativo = $1 WHERE id = $2`,
        [emailDest, visit.client_id]
      );
      guardado = true;
    }

    if (!r.ok) {
      res.status(400).json({ success: false, error: r.error, guardado });
      return;
    }
    res.json({ success: true, destinatario: r.destinatarioFinal, modo: r.modo, guardado });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// FASE 1 — PRODUCTOS (catálogo maestro + importador Sage + expositores)
// ============================================================================

// ============================================================================
// BÚSQUEDA GLOBAL (Q3) — clientes + productos + láminas en una sola consulta
// Para admin: ve todo. Para comercial: solo SUS clientes asignados y catálogos
// asignados (la búsqueda respeta los permisos existentes).
// ============================================================================
app.get('/api/search-global', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
      res.json({ success: true, clients: [], products: [], sheets: [] });
      return;
    }
    const pattern = '%' + q.toLowerCase() + '%';
    const userId = effectiveUserId(req);
    const esVentas = isEffectiveSales(req);

    // --- CLIENTES ---
    // Admin ve todos; comercial sólo los asignados a él (por commercial_code)
    let clientsSql = `
      SELECT id, razon_social, cif, sage_code, email, municipio, categoria
      FROM clients
      WHERE is_active = TRUE
        AND (
          LOWER(razon_social) LIKE $1
          OR LOWER(COALESCE(cif,'')) LIKE $1
          OR LOWER(COALESCE(sage_code,'')) LIKE $1
          OR LOWER(COALESCE(email,'')) LIKE $1
          OR LOWER(COALESCE(municipio,'')) LIKE $1
        )
    `;
    const clientsParams: any[] = [pattern];
    if (esVentas) {
      clientsSql += ` AND commercial_code IN (SELECT sage_commercial_code FROM users WHERE id = $2)`;
      clientsParams.push(userId);
    }
    clientsSql += ` ORDER BY razon_social LIMIT 10`;
    const clientsR = await pool.query(clientsSql, clientsParams);

    // --- PRODUCTOS --- (mismo criterio que /api/products/search)
    const startsWith = q.toLowerCase() + '%';
    const productsR = await pool.query(`
      SELECT id, codigo, nombre, ean, precio_pvf, tipo
      FROM products
      WHERE activo = TRUE
        AND (LOWER(nombre) LIKE $1 OR LOWER(codigo) LIKE $1 OR LOWER(COALESCE(ean,'')) LIKE $1)
      ORDER BY
        CASE
          WHEN LOWER(codigo) = $2 THEN 0
          WHEN LOWER(ean) = $2 THEN 1
          WHEN LOWER(nombre) LIKE $3 THEN 2
          WHEN LOWER(codigo) LIKE $3 THEN 3
          ELSE 4
        END,
        LENGTH(nombre)
      LIMIT 10
    `, [pattern, q.toLowerCase(), startsWith]);

    // --- LÁMINAS ---
    // Admin ve todas; comercial sólo de catálogos asignados a él.
    let sheetsSql = `
      SELECT s.id, s.titulo, s.tags, s.imagen_path, s.catalog_id,
             c.name AS catalog_name, c.tipo AS catalog_tipo
      FROM sheets s
      LEFT JOIN catalogs c ON c.id = s.catalog_id
      WHERE s.oculta = FALSE
        AND (LOWER(COALESCE(s.titulo,'')) LIKE $1 OR LOWER(COALESCE(s.tags,'')) LIKE $1)
    `;
    const sheetsParams: any[] = [pattern];
    if (esVentas) {
      sheetsSql += ` AND s.catalog_id IN (SELECT catalog_id FROM catalog_assignments WHERE user_id = $2)`;
      sheetsParams.push(userId);
    }
    sheetsSql += ` ORDER BY s.titulo LIMIT 10`;
    const sheetsR = await pool.query(sheetsSql, sheetsParams);

    res.json({
      success: true,
      clients: clientsR.rows,
      products: productsR.rows,
      sheets: sheetsR.rows
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// FASE 2.a: Búsqueda rápida de productos (autocomplete en modal anotar visita).
// IMPORTANTE: este endpoint DEBE ir antes del genérico /api/products/:id porque
// Express podría confundir "search" con un ":id" (no lo hace porque "search" no
// es numérico, pero por seguridad de orden lo colocamos antes igualmente).
// - Solo devuelve productos ACTIVOS (los descatalogados nunca aparecen).
// - Busca en: nombre + código + EAN.
// - Limit fijo a 20 (suficiente para autocomplete, no satura).
// - Devuelve solo campos mínimos (más rápido que el endpoint general).
// - Se aceptan también productos tipo 'comercial' (expositores/promos manuales).
app.get('/api/products/search', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
      // No buscamos con menos de 2 caracteres → evita devolver miles de filas
      res.json({ success: true, products: [], total: 0 });
      return;
    }
    const qLower = q.toLowerCase();

    // Texto donde buscamos cada palabra (nombre + codigo + ean + marca), en minúsculas.
    const searchable = `(LOWER(nombre) || ' ' || LOWER(codigo) || ' ' || LOWER(COALESCE(ean,'')) || ' ' || LOWER(COALESCE(marca,'')))`;

    // Partimos la consulta en PALABRAS. Cada palabra debe aparecer (como subcadena) o
    // parecerse mucho (trigramas) a alguna palabra del nombre. Esto hace la búsqueda
    // INDEPENDIENTE DEL ORDEN ("ampollas flash" = "flash ampollas") y TOLERANTE A ERRATAS
    // ("ellorca" encuentra "llorca"). word_similarity(a,b) = parecido de 'a' con la mejor
    // porción de 'b' → ideal para una errata dentro de un nombre de varias palabras.
    const tokens = qLower.split(/\s+/).map(t => t.trim()).filter(t => t.length >= 2);
    const toks = tokens.length ? tokens : [qLower];

    const params: any[] = [];
    const conds: string[] = [];
    for (const t of toks) {
      params.push('%' + t + '%'); const pLike = params.length;
      params.push(t);             const pTok  = params.length;
      // subcadena (rápido, cubre parciales y orden) OR parecido difuso por trigramas
      conds.push(`(${searchable} LIKE $${pLike} OR word_similarity($${pTok}, LOWER(nombre)) > 0.45)`);
    }
    params.push(qLower);          const pQ = params.length;      // consulta entera (exacto / ranking)
    params.push(qLower + '%');    const pStarts = params.length; // empieza por…

    const sql = `
      SELECT id, codigo, nombre, ean, precio_pvp, precio_pvf, categoria, familia, marca, tipo,
             GREATEST(similarity(LOWER(nombre), $${pQ}), word_similarity($${pQ}, LOWER(nombre))) AS sim
      FROM products
      WHERE activo = TRUE
        AND (${conds.join(' AND ')})
      ORDER BY
        CASE
          WHEN LOWER(codigo) = $${pQ} THEN 0               -- código exacto = máxima prioridad
          WHEN LOWER(ean) = $${pQ} THEN 1                  -- EAN exacto
          WHEN LOWER(nombre) LIKE $${pStarts} THEN 2       -- nombre empieza por…
          WHEN LOWER(codigo) LIKE $${pStarts} THEN 3       -- código empieza por…
          ELSE 4
        END,
        sim DESC,                                          -- más parecido primero (erratas)
        LENGTH(nombre),
        nombre
      LIMIT 20
    `;
    const r = await pool.query(sql, params);
    res.json({ success: true, products: r.rows, total: r.rows.length });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// FASE 2.b': sugerir el siguiente código EXP-XXXX libre (para crear producto al vuelo).
// DEBE ir antes de /api/products/:id para que Express no lo confunda con un id.
app.get('/api/products/sugerir-codigo', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT codigo FROM products
      WHERE codigo ~ '^EXP-[0-9]+$'
      ORDER BY CAST(SUBSTRING(codigo FROM 5) AS INTEGER) DESC
      LIMIT 1
    `);
    let siguiente = 1;
    if (r.rows.length > 0) {
      const num = parseInt(r.rows[0].codigo.substring(4), 10);
      if (!isNaN(num)) siguiente = num + 1;
    }
    const codigo = 'EXP-' + String(siguiente).padStart(4, '0');
    res.json({ success: true, codigo });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET listar productos (con filtros)
// Query: tipo (sage|comercial|todos), activo (true|false|todos), q (búsqueda)
app.get('/api/products', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const tipo = String(req.query.tipo || 'todos');
    const activo = String(req.query.activo || 'true');
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(Number(req.query.limit) || 200, 1000);

    const where: string[] = [];
    const params: any[] = [];

    if (tipo === 'sage' || tipo === 'comercial') {
      params.push(tipo);
      where.push(`tipo = $${params.length}`);
    }
    if (activo === 'true') where.push(`activo = TRUE`);
    else if (activo === 'false') where.push(`activo = FALSE`);

    if (q) {
      // Búsqueda por PALABRAS (orden indiferente) + tolerante a erratas (trigramas),
      // igual que /api/products/search. "ampollas flash" = "flash ampollas"; "ellorca"→"llorca".
      const searchable = `(LOWER(nombre) || ' ' || LOWER(codigo) || ' ' || LOWER(COALESCE(ean,'')) || ' ' || LOWER(COALESCE(marca,'')))`;
      const toks = q.split(/\s+/).map(t => t.trim()).filter(t => t.length >= 2);
      const lista = toks.length ? toks : [q];
      for (const t of lista) {
        params.push('%' + t + '%'); const pLike = params.length;
        params.push(t);             const pTok  = params.length;
        where.push(`(${searchable} LIKE $${pLike} OR word_similarity($${pTok}, LOWER(nombre)) > 0.45)`);
      }
    }

    const whereSQL = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
    const countR = await pool.query(`SELECT COUNT(*)::int AS n FROM products ${whereSQL}`, params);
    const total = countR.rows[0].n;

    // Si hay búsqueda, ordenar por parecido (mejores primero); si no, alfabético.
    let orderSQL = 'ORDER BY nombre';
    if (q) {
      params.push(q); const pQ = params.length;
      // Si escribes un codigo entero (PEND-3, 193231...), ese va PRIMERO: buscar por
      // codigo y que salgan cinco parecidos por delante es de locos.
      orderSQL = `ORDER BY (LOWER(codigo) = $${pQ}) DESC,
                           GREATEST(similarity(LOWER(nombre), $${pQ}), word_similarity($${pQ}, LOWER(nombre))) DESC,
                           LENGTH(nombre), nombre`;
    }

    params.push(limit);
    const r = await pool.query(
      `SELECT * FROM products ${whereSQL} ${orderSQL} LIMIT $${params.length}`,
      params
    );
    res.json({ success: true, products: r.rows, total });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET un producto por id
// ============================================================================
// COORDINACION CON ADMINISTRACION
// Circuito cerrado: al cerrar version de un catalogo, administracion recibe el aviso
// con lo que cambia y lo que tienen que hacer (dar de alta codigos / actualizar Sage).
// Ellos responden desde su propia pantalla y Fernando se entera al momento.
// ============================================================================

const soloConsulta = (req: AuthRequest) => req.user?.role === 'oficina';
const puedeCoordinar = (req: AuthRequest) => req.user?.role === 'admin' || req.user?.role === 'oficina';

// Aviso a Fernando por Telegram cuando administracion responde (mismo bot que las
// incidencias: ya esta configurado y probado).
async function avisarCoordinacionTelegram(texto: string): Promise<void> {
  const token = process.env.INCIDENCIAS_BOT_TOKEN, chat = process.env.INCIDENCIAS_CHAT_ID;
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: '🔄 ' + texto, parse_mode: 'Markdown' }),
    });
  } catch (e) { console.error('[coordinacion] Telegram:', (e as Error).message); }
}

// EL PANEL: lo que espera cada parte. Lo ven los dos lados, cada uno con su verbo.
app.get('/api/coordinacion', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    // 1) Altas: productos provisionales. Si ya tienen codigo asignado, estan esperando
    //    a que la sincronizacion de Sage los traiga (o a que Fernando los revise).
    const altas = await pool.query(
      `SELECT p.id, p.nombre, p.ean, p.precio_pvf, p.precio_pvp, p.precio_coste, p.oferta_texto,
              p.notas_admin, p.pendiente_desde, p.codigo_asignado, p.codigo_asignado_at, p.codigo_asignado_por,
              COALESCE(json_agg(json_build_object('sheet_id', s.id, 'titulo', s.titulo, 'orden', s.orden))
                       FILTER (WHERE s.id IS NOT NULL), '[]') AS laminas
         FROM products p
         LEFT JOIN sheet_zones z ON z.product_id = p.id
         LEFT JOIN sheets s ON s.id = z.sheet_id
        WHERE p.pendiente_alta = TRUE
        GROUP BY p.id ORDER BY p.pendiente_desde`);
    // 2) Cambios en laminas que administracion aun no ha reflejado en Sage.
    const cambios = await pool.query(
      `SELECT s.id AS sheet_id, s.titulo, s.orden, s.catalog_id, c.name AS catalogo,
              MAX(a.created_at) AS ultimo_cambio,
              ARRAY_AGG(DISTINCT a.tipo_cambio) AS tipos
         FROM sheet_audit_log a
         JOIN sheets s ON s.id = a.sheet_id
         JOIN catalogs c ON c.id = s.catalog_id
        WHERE a.tipo_cambio IN ('updated_image','updated_meta','updated_precios','updated_tablas')
          AND a.created_at > NOW() - INTERVAL '60 days'
          AND (s.sage_actualizado_at IS NULL OR a.created_at > s.sage_actualizado_at)
        GROUP BY s.id, s.titulo, s.orden, s.catalog_id, c.name
        ORDER BY MAX(a.created_at) DESC LIMIT 200`);
    // CLIENTES pendientes de alta: aperturas nuevas que el comercial ha creado en la
    // calle. Van con todos sus datos para que administracion no tenga que llamarle.
    const clientes = await pool.query(
      `SELECT c.id, c.razon_social, c.cif, c.direccion, c.cp, c.municipio, c.provincia,
              c.telefono, c.whatsapp, c.email, c.numero_cuenta, c.commercial_code,
              c.pendiente_alta_at, c.pendiente_alta_por, c.pendiente_alta_notas,
              (SELECT COUNT(*)::int FROM visits v WHERE v.client_id = c.id) AS n_visitas
         FROM clients c
        WHERE c.pendiente_alta = TRUE AND c.is_active = TRUE
        ORDER BY c.pendiente_alta_at`);
    const avisos = await pool.query(
      `SELECT * FROM coordinacion_avisos ORDER BY created_at DESC LIMIT 20`);
    res.json({
      success: true,
      soy: soloConsulta(req) ? 'oficina' : 'admin',
      altas: altas.rows,
      cambios: cambios.rows,
      clientes_nuevos: clientes.rows,
      avisos: avisos.rows,
      resumen: {
        altas_sin_codigo: altas.rows.filter((a: any) => !a.codigo_asignado).length,
        altas_con_codigo: altas.rows.filter((a: any) => a.codigo_asignado).length,
        cambios_pendientes: cambios.rows.length,
        clientes_nuevos: clientes.rows.length
      }
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Administracion escribe el CODIGO que le han asignado al producto. Si ese codigo ya
// existe en la base (ya sincronizado desde Sage), se enlaza en el acto; si todavia no,
// se guarda y se enlazara solo cuando llegue. Fernando no teclea codigos nunca.
app.post('/api/coordinacion/altas/:id/codigo', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    const pendId = Number(req.params.id);
    const codigo = String(req.body?.codigo || '').trim();
    if (!codigo) { res.status(400).json({ success: false, error: 'Escribe el código asignado' }); return; }
    const p = await pool.query(`SELECT id, nombre FROM products WHERE id=$1 AND pendiente_alta=TRUE`, [pendId]);
    if (!p.rows.length) { res.status(404).json({ success: false, error: 'Ese producto ya no está pendiente' }); return; }
    await pool.query(
      `UPDATE products SET codigo_asignado=$1, codigo_asignado_at=NOW(), codigo_asignado_por=$2 WHERE id=$3`,
      [codigo, req.user?.name || null, pendId]);
    // ¿Existe ya el real? -> enlazar ahora mismo
    const real = await pool.query(
      `SELECT id, codigo, nombre FROM products
        WHERE pendiente_alta=FALSE AND (codigo=$1 OR ean=$1 OR codigo_alt_1=$1) LIMIT 1`, [codigo]);
    let enlazado = null;
    if (real.rows.length) enlazado = await enlazarPendiente(pendId, real.rows[0].id, req.user?.name || 'administración');
    avisarCoordinacionTelegram(
      `*${req.user?.name || 'Administración'}* ha asignado el código *${codigo}* a "${p.rows[0].nombre}"` +
      (enlazado ? `\nYa enlazado en ${enlazado.laminas} lámina(s): en la tablet sale el código bueno.`
                : `\nQueda a la espera de que llegue por la sincronización de Sage.`)).catch(() => {});
    res.json({ success: true, codigo, enlazado });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Sustituye el provisional por el real en zonas y pedidos. Usado por el enlace manual,
// por la asignacion de codigo y por el repesca automatico tras sincronizar con Sage.
async function enlazarPendiente(pendId: number, realId: number, quien: string): Promise<any> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const z = await client.query(`UPDATE sheet_zones SET product_id=$1, updated_at=NOW() WHERE product_id=$2 RETURNING sheet_id`, [realId, pendId]);
    const a = await client.query(`UPDATE annotations SET product_id=$1 WHERE product_id=$2 RETURNING id`, [realId, pendId]);
    await client.query(`DELETE FROM products WHERE id=$1`, [pendId]);
    await client.query('COMMIT');
    const sheets = Array.from(new Set(z.rows.map((x: any) => x.sheet_id)));
    for (const sid of sheets) {
      await logSheetChangeAgrupado('updated_zonas', Number(sid), { name: quien }, 'alta de producto enlazada');
    }
    return { zonas: z.rowCount || 0, lineas: a.rowCount || 0, laminas: sheets.length };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

// Repesca: productos con codigo asignado cuyo real YA esta en la base (llego por Sage).
// Se llama al abrir la coordinacion y despues de cada sincronizacion.
app.post('/api/coordinacion/repescar', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    const cand = await pool.query(
      `SELECT p.id, p.nombre, p.codigo_asignado, r.id AS real_id, r.codigo
         FROM products p
         JOIN products r ON r.pendiente_alta = FALSE
           AND (r.codigo = p.codigo_asignado OR r.ean = p.codigo_asignado OR r.codigo_alt_1 = p.codigo_asignado)
        WHERE p.pendiente_alta = TRUE AND p.codigo_asignado IS NOT NULL`);
    const hechos: any[] = [];
    for (const c of cand.rows) {
      const r = await enlazarPendiente(c.id, c.real_id, req.user?.name || 'sistema');
      hechos.push({ nombre: c.nombre, codigo: c.codigo, ...r });
    }
    if (hechos.length) {
      avisarCoordinacionTelegram(`${hechos.length} alta(s) ya en Sage y enlazadas solas:\n` +
        hechos.map(h => `• ${h.codigo} · ${h.nombre}`).join('\n')).catch(() => {});
    }
    res.json({ success: true, enlazados: hechos });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// FICHA DE LA LAMINA PARA ADMINISTRACION: la lamina en grande + todo lo que tienen
// que reflejar en Sage (codigos, precios, ofertas, tablas) y que ha cambiado.
// Sin esto veian "lamina 214 cambiada" y tenian que adivinar que tocar.
app.get('/api/coordinacion/lamina/:sheetId', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    const sheetId = Number(req.params.sheetId);
    const s = await pool.query(
      `SELECT s.id, s.titulo, s.orden, s.imagen_path, s.miniatura_path, s.catalog_id,
              s.sage_actualizado_at, s.sage_actualizado_por, c.name AS catalogo
         FROM sheets s LEFT JOIN catalogs c ON c.id = s.catalog_id WHERE s.id = $1`, [sheetId]);
    if (!s.rows.length) { res.status(404).json({ success: false, error: 'Lámina no encontrada' }); return; }

    // Que lleva la lamina AHORA: es lo que tiene que estar en Sage.
    const zonas = await pool.query(
      `SELECT z.ref_modelo, z.etiqueta, z.es_comision,
              p.codigo, p.nombre, p.precio_pvf, p.precio_pvp, p.oferta_texto,
              p.pendiente_alta, p.codigo_asignado
         FROM sheet_zones z LEFT JOIN products p ON p.id = z.product_id
        WHERE z.sheet_id = $1 ORDER BY z.orden, z.id`, [sheetId]);
    const tablas = await pool.query(
      `SELECT t.nombre FROM lamina_tabla lt JOIN expositor_tabla t ON t.id = lt.tabla_id
        WHERE lt.sheet_id = $1 AND lt.deleted_at IS NULL AND t.deleted_at IS NULL`, [sheetId]);
    const nRecuadros = (await pool.query(
      `SELECT COUNT(*)::int n FROM lamina_recuadro WHERE sheet_id = $1`, [sheetId])).rows[0].n;
    // Historial reciente: el detalle de los cambios de datos lleva antes/ahora.
    const cambios = await pool.query(
      `SELECT tipo_cambio, campos_json, actor_name, created_at FROM sheet_audit_log
        WHERE sheet_id = $1 ORDER BY created_at DESC LIMIT 15`, [sheetId]);

    res.json({
      success: true,
      lamina: s.rows[0],
      productos: zonas.rows,
      tablas: tablas.rows.map((t: any) => t.nombre),
      n_recuadros_precio: nRecuadros,
      cambios: cambios.rows
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Administracion marca una lamina como "ya actualizada en Sage".
app.post('/api/coordinacion/cambios/:sheetId/hecho', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    const sheetId = Number(req.params.sheetId);
    const r = await pool.query(
      `UPDATE sheets SET sage_actualizado_at=NOW(), sage_actualizado_por=$1 WHERE id=$2 RETURNING titulo`,
      [req.user?.name || null, sheetId]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Lámina no encontrada' }); return; }
    if (soloConsulta(req)) {
      avisarCoordinacionTelegram(`*${req.user?.name}* ha actualizado en Sage: ${r.rows[0].titulo}`).catch(() => {});
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Administracion abre el aviso -> queda constancia de que lo han visto.
app.post('/api/coordinacion/avisos/:id/visto', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!puedeCoordinar(req)) { res.status(403).json({ success: false, error: 'Sin acceso' }); return; }
    await pool.query(
      `UPDATE coordinacion_avisos SET visto_at = COALESCE(visto_at, NOW()), visto_por = COALESCE(visto_por, $1) WHERE id=$2`,
      [req.user?.name || null, Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// RECORDATORIO DE LO ATASCADO. Lo que lleva demasiados dias esperando no puede
// depender de que alguien se acuerde: se avisa solo, como maximo una vez al dia y
// solo si de verdad hay algo atascado (si no, es ruido y dejan de leerlo).
const DIAS_ATASCO_DEFECTO = 7;

async function diasAtascoConfig(): Promise<number> {
  try {
    const r = await pool.query(`SELECT valor FROM app_config WHERE clave='coordinacion_dias_aviso'`);
    const n = parseInt(r.rows[0]?.valor || String(DIAS_ATASCO_DEFECTO), 10);
    return (Number.isInteger(n) && n >= 1 && n <= 90) ? n : DIAS_ATASCO_DEFECTO;
  } catch { return DIAS_ATASCO_DEFECTO; }
}

async function recordatorioCoordinacion(forzado: boolean): Promise<any> {
  const dias = await diasAtascoConfig();
  const altas = await pool.query(
    `SELECT nombre, ean, precio_pvf, pendiente_desde,
            EXTRACT(DAY FROM NOW() - pendiente_desde)::int AS dias
       FROM products
      WHERE pendiente_alta = TRUE AND codigo_asignado IS NULL
        AND pendiente_desde < NOW() - ($1 || ' days')::interval
      ORDER BY pendiente_desde`, [String(dias)]);
  const laminas = await pool.query(
    `SELECT s.titulo, s.orden, MAX(a.created_at) AS ultimo,
            EXTRACT(DAY FROM NOW() - MAX(a.created_at))::int AS dias
       FROM sheet_audit_log a JOIN sheets s ON s.id = a.sheet_id
      WHERE a.tipo_cambio IN ('updated_image','updated_meta','updated_precios','updated_tablas')
        AND (s.sage_actualizado_at IS NULL OR a.created_at > s.sage_actualizado_at)
      GROUP BY s.id, s.titulo, s.orden
     HAVING MAX(a.created_at) < NOW() - ($1 || ' days')::interval
      ORDER BY MAX(a.created_at) LIMIT 60`, [String(dias)]);

  if (!altas.rows.length && !laminas.rows.length) return { enviado: false, motivo: 'nada atascado', dias };

  if (!forzado) {
    const ult = await pool.query(`SELECT valor FROM app_config WHERE clave='coordinacion_recordatorio_at'`);
    const ultimo = ult.rows[0]?.valor ? new Date(ult.rows[0].valor).getTime() : 0;
    if (Date.now() - ultimo < 20 * 3600 * 1000) return { enviado: false, motivo: 'ya se aviso hoy', dias };
  }

  const users = await pool.query(`SELECT email FROM users WHERE role='oficina' AND is_active=TRUE`);
  const cfg = await leerEmailConfig();
  const extra = (cfg.oficina_emails || '').split(',').map(s => s.trim()).filter(Boolean);
  const destinos = Array.from(new Set([...users.rows.map((u: any) => u.email), ...extra]));
  if (!destinos.length) return { enviado: false, motivo: 'sin destinatarios', dias };

  const html = `
    <h2 style="font-family:Arial">⏰ Recordatorio · lleva más de ${dias} días esperando</h2>
    ${altas.rows.length ? `
      <h3 style="font-family:Arial;font-size:15px">🆕 Altas de producto sin código (${altas.rows.length})</h3>
      <ul style="font-family:Arial;font-size:13px">
        ${altas.rows.map((a: any) => `<li><b>${escapeHtml(a.nombre)}</b>${a.ean ? ' · CN ' + escapeHtml(a.ean) : ''} — <b>${a.dias} días</b></li>`).join('')}
      </ul>` : ''}
    ${laminas.rows.length ? `
      <h3 style="font-family:Arial;font-size:15px">✏️ Láminas cambiadas sin reflejar en Sage (${laminas.rows.length})</h3>
      <ul style="font-family:Arial;font-size:13px">
        ${laminas.rows.map((l: any) => `<li>${l.orden ? l.orden + ' · ' : ''}${escapeHtml(l.titulo || '')} — <b>${l.dias} días</b></li>`).join('')}
      </ul>` : ''}
    <p style="font-family:Arial;font-size:13px">Se resuelve en la app → <b>🔄 Coordinación</b>.</p>`;
  for (const email of destinos) {
    await enviarEmailConRedireccion({
      rol: 'oficina', destinatarioReal: email,
      asunto: `⏰ Pendiente desde hace más de ${dias} días (${altas.rows.length + laminas.rows.length})`, html
    });
  }
  await pool.query(
    `INSERT INTO app_config (clave, valor, updated_at) VALUES ('coordinacion_recordatorio_at', $1, NOW())
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`, [new Date().toISOString()]);
  avisarCoordinacionTelegram(
    `Recordatorio enviado a administración: ${altas.rows.length} alta(s) y ${laminas.rows.length} lámina(s) llevan más de ${dias} días.`).catch(() => {});
  return { enviado: true, altas: altas.rows.length, laminas: laminas.rows.length, destinos: destinos.length, dias };
}

// Cada 6 h se mira si hay algo atascado; el propio recordatorio no se repite antes de
// 20 h, asi que en la practica sale como mucho uno al dia.
setInterval(() => { recordatorioCoordinacion(false).catch(() => {}); }, 6 * 3600 * 1000).unref();

// ============================================================================
// VISITAS QUE SE QUEDAN A MEDIAS
// Una visita en borrador es un pedido a medio hacer que NO ha llegado a la oficina.
// Al comercial la app se lo recuerda cada vez que abre ("Visita en curso: X"), pero
// hasta ahora eso no lo veia NADIE mas: todas las consultas de borradores filtran por
// user_id. Fernando se encontro 3 suyas de julio, dos con pedido dentro, calladas dos
// meses (4 sep 2026). Esto le manda UN aviso al dia con las que se han pasado de dias.
// Si no hay ninguna NO se manda nada: el silencio significa que esta todo cerrado.
// ============================================================================
const DIAS_VISITA_ABIERTA_DEFECTO = 3;

// soloProbar = calcula y devuelve el mensaje SIN mandarlo (para verificar sin dar la lata).
async function avisarVisitasAMedias(soloProbar = false): Promise<{ enviado: boolean; visitas: number; mensaje?: string; dias?: number }> {
  // Umbral configurable sin tocar codigo (app_config.dias_aviso_visita_abierta).
  let dias = DIAS_VISITA_ABIERTA_DEFECTO;
  try {
    const c = await pool.query(`SELECT valor FROM app_config WHERE clave = 'dias_aviso_visita_abierta'`);
    const n = Number(c.rows[0]?.valor);
    if (Number.isFinite(n) && n >= 1 && n <= 60) dias = n;
  } catch (_) { /* si falla, el valor por defecto */ }

  const r = await pool.query(`
    SELECT v.id, v.created_at, u.name AS comercial, cl.razon_social,
           EXTRACT(DAY FROM now() - v.created_at)::int AS dias_abierta,
           (SELECT count(*)::int FROM annotations a WHERE a.visit_id = v.id) AS lineas
      FROM visits v
      LEFT JOIN users u ON u.id = v.user_id
      LEFT JOIN clients cl ON cl.id = v.client_id
     WHERE v.status = 'draft'
       AND v.created_at < now() - ($1 || ' days')::interval
     ORDER BY v.created_at`, [String(dias)]);

  if (r.rows.length === 0) return { enviado: false, visitas: 0, dias };

  // Como mucho UN aviso al dia. La marca solo se pone si se llega a enviar: asi, si por
  // la manana no habia ninguna y por la tarde una cruza el umbral, ese dia si avisa.
  const hoy = new Date().toISOString().slice(0, 10);
  const yaHoy = await pool.query(`SELECT valor FROM app_config WHERE clave = 'aviso_visitas_medias_dia'`);
  if (!soloProbar && yaHoy.rows.length && String(yaHoy.rows[0].valor) === hoy) return { enviado: false, visitas: r.rows.length, dias };

  const lineas = r.rows.slice(0, 15).map((x: any) => {
    const conPedido = x.lineas > 0 ? ` · *${x.lineas} línea${x.lineas === 1 ? '' : 's'} sin enviar*` : ' · vacía';
    return `• ${x.comercial || 'comercial'} — ${String(x.razon_social || 'cliente').slice(0, 34)} · ${x.dias_abierta} días${conPedido}`;
  }).join('\n');
  const masCola = r.rows.length > 15 ? `\n… y ${r.rows.length - 15} más` : '';
  const conLineas = r.rows.filter((x: any) => x.lineas > 0).length;

  const mensaje =
    `⏳ *${r.rows.length} visita${r.rows.length === 1 ? '' : 's'} sin cerrar* (más de ${dias} días)\n${lineas}${masCola}` +
    (conLineas > 0
      ? `\n\n⚠️ ${conLineas === 1 ? '1 lleva' : conLineas + ' llevan'} pedido dentro que NO ha llegado a la oficina.`
      : '');

  if (soloProbar) return { enviado: false, visitas: r.rows.length, mensaje, dias };

  await enviarTelegramUso(mensaje);
  await pool.query(
    `INSERT INTO app_config (clave, valor) VALUES ('aviso_visitas_medias_dia', $1)
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`, [hoy]);
  return { enviado: true, visitas: r.rows.length, mensaje, dias };
}

// Dispararlo a mano. Con ?probar=1 calcula y devuelve el mensaje SIN enviarlo.
app.post('/api/admin/visitas-a-medias', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await avisarVisitasAMedias(String(req.query.probar || '') === '1');
    res.json({ success: true, ...r });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Se mira cada 6 h; el propio aviso no se repite el mismo dia, asi que sale uno al dia
// como mucho, y solo si hay algo que contar.
setInterval(() => { avisarVisitasAMedias().catch(() => {}); }, 6 * 3600 * 1000).unref();

// Y a mano, desde la pantalla de coordinacion.
app.post('/api/coordinacion/recordatorio', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await recordatorioCoordinacion(true);
    res.json({ success: true, ...r });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Se dispara al CERRAR VERSION. Agrupa los cierres seguidos: si ya hubo un aviso de ese
// catalogo hace menos de 30 min, se actualiza en vez de mandar otro (cerrar tres
// versiones seguidas no puede suponer tres correos).
const VENTANA_AVISO_MIN = 30;

async function avisarAdministracionDeVersion(catalogId: number, versionNumber: number,
                                             notas: string | null, actor: string | null): Promise<void> {
  try {
    const cat = (await pool.query(`SELECT name FROM catalogs WHERE id=$1`, [catalogId])).rows[0];
    const nAltas = Number((await pool.query(`SELECT COUNT(*)::int n FROM products WHERE pendiente_alta=TRUE`)).rows[0].n);
    const nCambios = Number((await pool.query(
      `SELECT COUNT(DISTINCT a.sheet_id)::int n FROM sheet_audit_log a JOIN sheets s ON s.id=a.sheet_id
        WHERE a.catalog_id=$1 AND a.tipo_cambio <> 'deleted'
          AND (s.sage_actualizado_at IS NULL OR a.created_at > s.sage_actualizado_at)`, [catalogId])).rows[0].n);

    const previo = await pool.query(
      `SELECT id FROM coordinacion_avisos WHERE catalog_id=$1 AND created_at > NOW() - ($2 || ' minutes')::interval
        ORDER BY created_at DESC LIMIT 1`, [catalogId, String(VENTANA_AVISO_MIN)]);
    if (previo.rows.length) {
      await pool.query(
        `UPDATE coordinacion_avisos SET version_number=$1, notas=$2, n_altas=$3, n_cambios=$4, created_at=NOW() WHERE id=$5`,
        [versionNumber, notas, nAltas, nCambios, previo.rows[0].id]);
      return;   // agrupado: ni correo nuevo ni aviso duplicado
    }
    await pool.query(
      `INSERT INTO coordinacion_avisos (catalog_id, catalog_name, version_number, notas, n_altas, n_cambios, creado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [catalogId, cat?.name || null, versionNumber, notas, nAltas, nCambios, actor]);

    // Email a administracion (los usuarios con rol oficina + los emails de oficina)
    const users = await pool.query(`SELECT email FROM users WHERE role='oficina' AND is_active=TRUE`);
    const cfg = await leerEmailConfig();
    const extra = (cfg.oficina_emails || '').split(',').map(s => s.trim()).filter(Boolean);
    const destinos = Array.from(new Set([...users.rows.map((u: any) => u.email), ...extra]));
    if (!destinos.length) return;
    const html = `
      <h2 style="font-family:Arial">📚 ${escapeHtml(cat?.name || 'Catálogo')} · versión ${versionNumber}</h2>
      ${notas ? `<p style="font-family:Arial;font-size:14px"><b>Qué cambia:</b> ${escapeHtml(notas)}</p>` : ''}
      <p style="font-family:Arial;font-size:14px">
        Ya está disponible en vuestra tablet para consultar.<br><br>
        <b>Lo que hace falta de vuestra parte:</b><br>
        ${nAltas ? `🆕 <b>${nAltas}</b> producto(s) esperando alta (con sus precios y ofertas).<br>` : ''}
        ${nCambios ? `✏️ <b>${nCambios}</b> lámina(s) modificadas que hay que reflejar en Sage.<br>` : ''}
        ${(!nAltas && !nCambios) ? 'Nada pendiente: solo es información.' : ''}
      </p>
      <p style="font-family:Arial;font-size:14px">
        Entrad en la app → <b>🔄 Coordinación</b>: ahí ponéis el código que asignéis a cada alta
        y marcáis las láminas que vais actualizando. Fernando lo ve al momento y no hay que teclear códigos dos veces.
      </p>`;
    for (const email of destinos) {
      await enviarEmailConRedireccion({
        rol: 'oficina', destinatarioReal: email,
        asunto: `${cat?.name || 'Catálogo'} v${versionNumber}` +
                ((nAltas || nCambios) ? ` · ${nAltas + nCambios} cosa(s) pendientes` : ''),
        html
      });
    }
  } catch (e) { console.error('[coordinacion] aviso de version:', (e as Error).message); }
}

// ============================================================================
// PRODUCTOS PENDIENTES DE ALTA
// Fernando monta la lamina ANTES de que administracion de de alta el producto en
// Sage. El provisional deja la zona operativa y guarda de paso los datos que
// administracion necesita para el alta (PVL, PVP, coste, oferta). Cuando el
// producto real aparece, se ENLAZA de un clic y el provisional desaparece.
// ============================================================================

// Crear un provisional. El codigo se genera solo (PEND-n): el real lo pone Sage.
app.post('/api/products/pendiente', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim();
    if (!nombre) { res.status(400).json({ success: false, error: 'El nombre es obligatorio' }); return; }
    const cn = b.ean ? String(b.ean).replace(/\D/g, '') : null;
    // Si ya existe en Sage con ese CN, no tiene sentido crear un provisional.
    if (cn) {
      const ya = await pool.query(
        `SELECT id, codigo, nombre FROM products
          WHERE pendiente_alta = FALSE AND (codigo = $1 OR ean = $1 OR codigo_alt_1 = $1) LIMIT 1`, [cn]);
      if (ya.rows.length) {
        res.status(409).json({ success: false, error: 'Ese código nacional ya existe: ' + ya.rows[0].codigo + ' · ' + ya.rows[0].nombre, product: ya.rows[0] });
        return;
      }
    }
    const seq = await pool.query(`SELECT COALESCE(MAX(SUBSTRING(codigo FROM 6)::int), 0) + 1 AS n
                                    FROM products WHERE codigo ~ '^PEND-[0-9]+$'`);
    const codigo = 'PEND-' + seq.rows[0].n;
    const num = (v: any) => (v != null && v !== '' ? Number(v) : null);
    const r = await pool.query(
      `INSERT INTO products (codigo, nombre, ean, precio_pvp, precio_pvf, precio_coste, oferta_texto,
                             tipo, notas_admin, pendiente_alta, pendiente_desde, pendiente_solicitante)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'comercial',$8,TRUE,NOW(),$9) RETURNING *`,
      [codigo, nombre, cn, num(b.precio_pvp), num(b.precio_pvf), num(b.precio_coste),
       b.oferta_texto ? String(b.oferta_texto).trim().substring(0, 200) : null,
       b.notas_admin || null, req.user?.name || null]);
    res.json({ success: true, product: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Lista de pendientes + en que laminas se usa cada uno + si su CN YA existe en Sage
// (eso ultimo es el aviso "ya te lo han dado de alta, enlazalo").
app.get('/api/products/pendientes', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT p.*,
              COALESCE(json_agg(json_build_object('sheet_id', s.id, 'titulo', s.titulo,
                                                  'catalog_id', s.catalog_id, 'orden', s.orden))
                       FILTER (WHERE s.id IS NOT NULL), '[]') AS laminas
         FROM products p
         LEFT JOIN sheet_zones z ON z.product_id = p.id
         LEFT JOIN sheets s ON s.id = z.sheet_id
        WHERE p.pendiente_alta = TRUE
        GROUP BY p.id
        ORDER BY p.pendiente_desde DESC NULLS LAST, p.id DESC`);
    // Para los que tienen CN: ¿existe ya el real en Sage?
    const conCN = r.rows.filter((p: any) => p.ean);
    let sugerencias: any = {};
    if (conCN.length) {
      const cns = conCN.map((p: any) => String(p.ean));
      const s = await pool.query(
        `SELECT id, codigo, nombre, ean, codigo_alt_1 FROM products
          WHERE pendiente_alta = FALSE
            AND (codigo = ANY($1::text[]) OR ean = ANY($1::text[]) OR codigo_alt_1 = ANY($1::text[]))`, [cns]);
      conCN.forEach((p: any) => {
        const m = s.rows.find((x: any) => [x.codigo, x.ean, x.codigo_alt_1].includes(String(p.ean)));
        if (m) sugerencias[p.id] = m;
      });
    }
    res.json({ success: true, pendientes: r.rows, sugerencias, total: r.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ENLAZAR: sustituye el provisional por el producto REAL en todas las zonas y en las
// lineas de pedido ya anotadas, y borra el provisional. Todo o nada (transaccion).
app.post('/api/products/:id/enlazar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const pendId = Number(req.params.id);
    const realId = Number(req.body?.product_id);
    if (!Number.isInteger(realId) || realId <= 0) { res.status(400).json({ success: false, error: 'Falta el producto real' }); return; }
    if (pendId === realId) { res.status(400).json({ success: false, error: 'Son el mismo producto' }); return; }
    const p = await pool.query(`SELECT id FROM products WHERE id=$1 AND pendiente_alta=TRUE`, [pendId]);
    if (!p.rows.length) { res.status(404).json({ success: false, error: 'No es un producto pendiente' }); return; }
    const real = await pool.query(`SELECT id, codigo, nombre FROM products WHERE id=$1 AND pendiente_alta=FALSE`, [realId]);
    if (!real.rows.length) { res.status(404).json({ success: false, error: 'Producto real no encontrado' }); return; }
    const r = await enlazarPendiente(pendId, realId, req.user?.name || 'admin');
    res.json({ success: true, ...r, producto: real.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.post('/api/products/pendientes/enviar', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`SELECT * FROM products WHERE pendiente_alta = TRUE ORDER BY pendiente_desde`);
    if (!r.rows.length) { res.status(400).json({ success: false, error: 'No hay productos pendientes de alta' }); return; }
    const cfg = await leerEmailConfig();
    const destinos = (req.body?.emails
      ? String(req.body.emails).split(',')
      : (cfg.oficina_emails || '').split(',')).map(s => s.trim()).filter(Boolean);
    if (!destinos.length) { res.status(400).json({ success: false, error: 'No hay emails de oficina configurados (⚙️ Configuración → Emails de oficina)' }); return; }
    const eur = (v: any) => (v != null ? Number(v).toFixed(2) + ' €' : '—');
    const html = `
      <h2 style="font-family:Arial">Altas de producto pendientes · CatalogPRO</h2>
      <p style="font-family:Arial;font-size:14px">Estos productos ya están en las láminas y necesitan alta en Sage:</p>
      <table style="border-collapse:collapse;font-family:Arial;font-size:13px" border="1" cellpadding="6">
        <tr style="background:#f3f4f6"><th>Producto</th><th>Cód. nacional</th><th>PVL</th><th>PVP</th><th>Coste</th><th>Oferta</th><th>Notas</th></tr>
        ${r.rows.map((p: any) => `<tr>
          <td><b>${escapeHtml(p.nombre)}</b></td>
          <td>${escapeHtml(p.ean || '—')}</td>
          <td>${eur(p.precio_pvf)}</td><td>${eur(p.precio_pvp)}</td><td>${eur(p.precio_coste)}</td>
          <td>${escapeHtml(p.oferta_texto || '—')}</td>
          <td>${escapeHtml(p.notas_admin || '')}</td>
        </tr>`).join('')}
      </table>
      <p style="font-family:Arial;font-size:12px;color:#666">Cuando estén dados de alta y lleguen por la sincronización, se enlazan solos con las láminas.</p>`;
    const enviados: any[] = [];
    for (const email of destinos) {
      const r2 = await enviarEmailConRedireccion({
        rol: 'oficina', destinatarioReal: email,
        asunto: 'Altas de producto pendientes (' + r.rows.length + ')', html
      });
      enviados.push({ email, ...r2 });
    }
    res.json({ success: true, enviados, total: r.rows.length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

app.get('/api/products/:id', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Producto no encontrado' });
      return;
    }
    // Histórico de precios
    const h = await pool.query(
      'SELECT * FROM product_price_history WHERE product_id = $1 ORDER BY changed_at DESC LIMIT 50',
      [id]
    );
    res.json({ success: true, product: r.rows[0], price_history: h.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST crear producto (manual, típicamente expositores tipo 'comercial')
// FASE 2.b': sugerir el siguiente código EXP-XXXX libre (para crear producto al vuelo)
app.post('/api/products', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { codigo, nombre, descripcion, ean, precio_pvp, precio_pvf, categoria, familia, marca, tipo, notas_admin } = req.body;
    if (!codigo || !nombre) {
      res.status(400).json({ success: false, error: 'Código y nombre obligatorios' });
      return;
    }
    const tipoFinal = ['sage','comercial'].includes(tipo) ? tipo : 'comercial';
    const r = await pool.query(
      `INSERT INTO products (codigo, nombre, descripcion, ean, precio_pvp, precio_pvf, categoria, familia, marca, tipo, notas_admin)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        String(codigo).trim(),
        String(nombre).trim(),
        descripcion || null,
        ean || null,
        precio_pvp != null && precio_pvp !== '' ? Number(precio_pvp) : null,
        precio_pvf != null && precio_pvf !== '' ? Number(precio_pvf) : null,
        categoria || null,
        familia || null,
        marca || null,
        tipoFinal,
        notas_admin || null
      ]
    );
    res.json({ success: true, product: r.rows[0] });
  } catch (e: any) {
    if (e.code === '23505') {
      res.status(409).json({ success: false, error: 'Ya existe un producto con ese código' });
      return;
    }
    res.status(500).json({ success: false, error: e.message });
  }
});

// PUT editar producto (admin)
app.put('/api/products/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { codigo, nombre, descripcion, ean, precio_pvp, precio_pvf, categoria, familia, marca, notas_admin, activo } = req.body;
    // Coste y oferta se piden al crear un producto PENDIENTE DE ALTA; si aqui no se
    // pudieran editar, una errata al teclear el coste se quedaba para siempre.
    const nuevoCoste = (req.body.precio_coste !== undefined && req.body.precio_coste !== null && req.body.precio_coste !== '')
      ? Number(req.body.precio_coste) : null;
    const nuevaOferta = req.body.oferta_texto !== undefined
      ? (req.body.oferta_texto ? String(req.body.oferta_texto).trim().substring(0, 200) : null)
      : undefined;

    // Cargar producto actual para detectar cambios de precio
    const actualR = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
    if (actualR.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Producto no encontrado' });
      return;
    }
    const actual = actualR.rows[0];

    const nuevoPvp = precio_pvp != null && precio_pvp !== '' ? Number(precio_pvp) : null;
    const nuevoPvf = precio_pvf != null && precio_pvf !== '' ? Number(precio_pvf) : null;
    const cambioPrecio = (Number(actual.precio_pvp) !== nuevoPvp) || (Number(actual.precio_pvf) !== nuevoPvf);

    const r = await pool.query(
      `UPDATE products SET
         codigo = COALESCE($1, codigo),
         nombre = COALESCE($2, nombre),
         descripcion = $3,
         ean = $4,
         precio_pvp = $5,
         precio_pvf = $6,
         categoria = $7,
         familia = $8,
         marca = $9,
         notas_admin = $10,
         activo = COALESCE($11, activo),
         precio_coste = CASE WHEN $13::boolean THEN $14 ELSE precio_coste END,
         oferta_texto = CASE WHEN $15::boolean THEN $16 ELSE oferta_texto END,
         updated_at = NOW()
       WHERE id = $12 RETURNING *`,
      [
        codigo ? String(codigo).trim() : null,
        nombre ? String(nombre).trim() : null,
        descripcion || null,
        ean || null,
        nuevoPvp,
        nuevoPvf,
        categoria || null,
        familia || null,
        marca || null,
        notas_admin || null,
        typeof activo === 'boolean' ? activo : null,
        id,
        // Solo se tocan si el formulario los manda: así otros sitios que llaman a este
        // endpoint sin esos campos no borran el coste ni la oferta sin querer.
        req.body.precio_coste !== undefined, nuevoCoste,
        nuevaOferta !== undefined, nuevaOferta === undefined ? null : nuevaOferta
      ]
    );

    // Registrar histórico si hubo cambio de precio
    if (cambioPrecio) {
      await pool.query(
        `INSERT INTO product_price_history (product_id, precio_pvp_old, precio_pvp_new, precio_pvf_old, precio_pvf_new, origen, changed_by_id)
         VALUES ($1,$2,$3,$4,$5,'manual',$6)`,
        [id, actual.precio_pvp, nuevoPvp, actual.precio_pvf, nuevoPvf, req.user?.id || null]
      );
    }

    res.json({ success: true, product: r.rows[0] });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST importar Excel de Sage - PRE-REVISIÓN (no aplica nada todavía)
// Devuelve resumen de cambios para que el admin decida si confirmar.
app.post('/api/products/import-preview', verifyToken, requireRealAdmin, uploadExcel.single('excel'), async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No se ha subido archivo' });
      return;
    }
    const filePath = req.file.path;
    const workbook = XLSX.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

    if (rows.length < 2) {
      res.status(400).json({ success: false, error: 'El Excel está vacío o solo tiene cabecera' });
      return;
    }

    // Detectar columnas por nombre en la cabecera, normalizando (sin acentos, minúsculas, sin puntos)
    const normalizar = (s: string) => s.toLowerCase().trim()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // quitar acentos
      .replace(/[.]/g, '');                                // quitar puntos
    const headers = rows[0].map(h => normalizar(String(h || '')));

    function findCol(...nombresPosibles: string[]): number {
      for (const n of nombresPosibles) {
        const nNorm = normalizar(n);
        const idx = headers.findIndex(h => h === nNorm);
        if (idx >= 0) return idx;
      }
      // Si no encuentra exacto, prueba "contiene"
      for (const n of nombresPosibles) {
        const nNorm = normalizar(n);
        const idx = headers.findIndex(h => h.includes(nNorm));
        if (idx >= 0) return idx;
      }
      return -1;
    }

    // Mapeo adaptado al Sage real de LOMHIFAR:
    //   "Artículo"         → código
    //   "Descripción"      → nombre
    //   "Cód. alternativo" → EAN
    //   "Precio venta"     → PVF (PVL, sin bonificaciones ni descuentos)
    //   "Familia"          → categoría
    //   "Subfamilia"       → familia (sub-clasificación)
    //   "Proveedor habitual" → proveedor
    //   "Grupo IVA"        → iva_group
    //   "Tipo artículo"    → tipo de fila (M material, C comentario, I inmaterial)
    const colCodigo    = findCol('articulo', 'artículo', 'codigo', 'código', 'cod_sage', 'cod', 'ref');
    const colNombre    = findCol('descripcion', 'descripción', 'nombre', 'producto');
    const colEAN       = findCol('cod alternativo', 'codigo alternativo', 'ean', 'codigo_nacional', 'cn', 'codigobarras');
    const colPVF       = findCol('precio venta', 'pvf', 'pvl', 'precio_pvf', 'precio_farmacia', 'precio_lab');
    const colPVP       = findCol('pvp', 'precio_pvp', 'precio_publico');
    const colCategoria = findCol('familia', 'categoria', 'categoría');
    const colFamilia   = findCol('subfamilia');
    const colMarca     = findCol('marca');
    const colProveedor = findCol('proveedor habitual', 'proveedor');
    const colIVA       = findCol('grupo iva', 'iva');
    const colTipoArt   = findCol('tipo articulo', 'tipo artículo', 'tipo');

    if (colCodigo < 0 || colNombre < 0) {
      res.status(400).json({
        success: false,
        error: 'No se encontró columna de código o nombre. Cabeceras detectadas: ' + headers.join(', ')
      });
      return;
    }

    // --- LÓGICA DE FILTRADO Y CLASIFICACIÓN ---
    // Palabras que indican que una fila tipo "C - Comentario" es basura
    // (mensajes operativos del Sage, NO productos reales)
    const PALABRAS_BASURA_C = [
      'iva ', 'obsequio', 'gracias', 'nota:', 'facturara', 'facturará',
      'girara', 'girará', 'cta lomhifar', 'n cta', 'nº cta',
      'pvf.:', 'pvp.:', 'pvf:', 'pvp:', 'euros',
      'facturas rectificativas', 'articulo comentario', 'artículo comentario',
      'suministrar', 'suministraremos', 'barcelona',
      'falta de stock', 'mercancia se la'
    ];

    function esBasuraTipoC(tipoLetra: string, desc: string, precio: number): boolean {
      if (tipoLetra !== 'C') return false;
      if (precio > 0) return false;  // tiene precio → producto real mal clasificado
      if (desc.length < 10) return true;
      // solo asteriscos, guiones o espacios
      if (/^[\s\*\-]+$/.test(desc)) return true;
      // patrón IBAN español: "ES86 3035 0127..."
      if (/^ES\d{2}(\s+\d+)+/.test(desc)) return true;
      const descLower = normalizar(desc);
      for (const p of PALABRAS_BASURA_C) {
        if (descLower.includes(normalizar(p))) return true;
      }
      return false;
    }

    function estaDescatalogado(desc: string): boolean {
      const u = desc.toUpperCase();
      if (u.includes('ANULADO')) return true;
      if (/\bBAJA\b/.test(u)) return true;
      if (u.includes('BAJA-')) return true;
      return false;
    }

    // Procesar filas
    const filasExcel: any[] = [];
    const codigosExcel = new Set<string>();
    const descartadasBasura: any[] = [];

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const cod = String(row[colCodigo] || '').trim();
      if (!cod) continue;
      const nom = String(row[colNombre] || '').trim();
      if (!nom) continue;

      const tipoArtRaw = colTipoArt >= 0 ? String(row[colTipoArt] || '').trim() : '';
      const tipoLetra = tipoArtRaw.charAt(0).toUpperCase();  // 'M', 'C', 'I' o ''
      const precioRaw = colPVF >= 0 ? parseFloat(String(row[colPVF] || '').replace(',', '.')) : 0;
      const precio = isNaN(precioRaw) ? 0 : precioRaw;

      // Filtrar basura tipo C
      if (esBasuraTipoC(tipoLetra, nom, precio)) {
        descartadasBasura.push({ codigo: cod, nombre: nom, motivo: 'Comentario interno Sage (no es producto)' });
        continue;
      }

      // Detectar si está descatalogado (ANULADO o BAJA en el nombre)
      const descatalogado = estaDescatalogado(nom);

      const item: any = {
        codigo: cod,
        nombre: nom,
        ean: colEAN >= 0 ? (String(row[colEAN] || '').trim() || null) : null,
        precio_pvp: colPVP >= 0 ? (parseFloat(String(row[colPVP] || '').replace(',', '.')) || null) : null,
        precio_pvf: precio || null,
        categoria: colCategoria >= 0 ? (String(row[colCategoria] || '').trim() || null) : null,
        familia: colFamilia >= 0 ? (String(row[colFamilia] || '').trim() || null) : null,
        marca: colMarca >= 0 ? (String(row[colMarca] || '').trim() || null) : null,
        proveedor: colProveedor >= 0 ? (String(row[colProveedor] || '').trim() || null) : null,
        iva_group: colIVA >= 0 ? (String(row[colIVA] || '').trim() || null) : null,
        activo: !descatalogado,
        motivo_baja: descatalogado ? (nom.toUpperCase().includes('ANULADO') ? 'ANULADO' : 'BAJA') : null
      };
      filasExcel.push(item);
      codigosExcel.add(cod);
    }

    // Cargar productos actuales tipo 'sage' (no tocamos los 'comercial')
    const actualesR = await pool.query(`SELECT * FROM products WHERE tipo = 'sage'`);
    const actualesMap = new Map<string, any>();
    actualesR.rows.forEach((p: any) => actualesMap.set(p.codigo, p));

    // Clasificar cambios
    const nuevos: any[] = [];
    const actualizaciones: any[] = [];
    const sinCambio: any[] = [];
    const cambiosPrecioSignificativos: any[] = []; // > 20%
    let nuevosDescatalogados = 0;       // entran ya como BAJA/ANULADO
    let actualesDescatalogados = 0;     // existentes que ahora se marcan BAJA/ANULADO

    for (const item of filasExcel) {
      const actual = actualesMap.get(item.codigo);
      if (!actual) {
        nuevos.push(item);
        if (!item.activo) nuevosDescatalogados++;
      } else {
        // Comprobar si hay cambios
        const cambios: any = {};
        let hayCambio = false;
        const campos = ['nombre', 'ean', 'precio_pvp', 'precio_pvf', 'categoria', 'familia', 'marca', 'proveedor', 'iva_group', 'activo'];
        for (const campo of campos) {
          const v1 = actual[campo];
          const v2 = item[campo];
          // Comparación tolerante (null/undefined/'' equivalentes)
          const norm = (v: any) => v === null || v === undefined ? '' : String(v);
          if (norm(v1) !== norm(v2)) {
            cambios[campo] = { old: v1, new: v2 };
            hayCambio = true;
          }
        }
        if (hayCambio) {
          actualizaciones.push({ codigo: item.codigo, nombre: actual.nombre, cambios, item });
          // Si el activo pasó de true a false en esta importación
          if (actual.activo && !item.activo) actualesDescatalogados++;
          // Detectar cambio significativo de precio
          if (actual.precio_pvf && item.precio_pvf) {
            const pctPvf = ((Number(item.precio_pvf) - Number(actual.precio_pvf)) / Number(actual.precio_pvf)) * 100;
            if (Math.abs(pctPvf) >= 20) {
              cambiosPrecioSignificativos.push({
                codigo: item.codigo,
                nombre: item.nombre,
                pvp_old: Number(actual.precio_pvf),
                pvp_new: Number(item.precio_pvf),
                pct: pctPvf.toFixed(1)
              });
            }
          }
        } else {
          sinCambio.push(item);
        }
      }
    }

    // Productos que estaban y ya no están en el Excel (candidatos a descatalogar)
    const desaparecidos: any[] = [];
    for (const [codigo, prod] of actualesMap.entries()) {
      if (!codigosExcel.has(codigo) && prod.activo) {
        desaparecidos.push({ codigo, nombre: prod.nombre, ean: prod.ean });
      }
    }

    res.json({
      success: true,
      preview: {
        total_excel: filasExcel.length,
        descartados_basura: descartadasBasura.length,
        nuevos: nuevos.length,
        nuevos_descatalogados: nuevosDescatalogados,
        actualizaciones: actualizaciones.length,
        actuales_descatalogados: actualesDescatalogados,
        sin_cambio: sinCambio.length,
        desaparecidos: desaparecidos.length,
        cambios_precio_significativos: cambiosPrecioSignificativos,
        muestra_nuevos: nuevos.slice(0, 10),
        muestra_actualizaciones: actualizaciones.slice(0, 10),
        muestra_desaparecidos: desaparecidos.slice(0, 10),
        muestra_descartados: descartadasBasura.slice(0, 10),
        headers_detectados: {
          colCodigo: headers[colCodigo],
          colNombre: headers[colNombre],
          colEAN: colEAN >= 0 ? headers[colEAN] : '(no detectada)',
          colPVF: colPVF >= 0 ? headers[colPVF] : '(no detectada)',
          colPVP: colPVP >= 0 ? headers[colPVP] : '(no detectada)',
          colCategoria: colCategoria >= 0 ? headers[colCategoria] : '(no detectada)',
          colFamilia: colFamilia >= 0 ? headers[colFamilia] : '(no detectada)',
          colMarca: colMarca >= 0 ? headers[colMarca] : '(no detectada)',
          colProveedor: colProveedor >= 0 ? headers[colProveedor] : '(no detectada)',
          colIVA: colIVA >= 0 ? headers[colIVA] : '(no detectada)',
          colTipoArt: colTipoArt >= 0 ? headers[colTipoArt] : '(no detectada)'
        },
        // Las filas para enviar al confirmar (frontend las reenviará tal cual)
        filas_payload: filasExcel,
        codigos_desaparecidos: desaparecidos.map(d => d.codigo)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST aplicar la importación tras pre-revisión confirmada
// Body: { filas: [...], descatalogar_desaparecidos: bool, codigos_desaparecidos: [...] }
app.post('/api/products/import-confirm', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const filas: any[] = req.body.filas || [];
    const descatalogar = !!req.body.descatalogar_desaparecidos;
    const codigosDesap: string[] = req.body.codigos_desaparecidos || [];
    const userId = req.user?.id || null;

    if (filas.length === 0) {
      res.status(400).json({ success: false, error: 'No hay filas que importar' });
      return;
    }

    // Cargar mapa actual de tipo 'sage'
    const actualesR = await pool.query(`SELECT * FROM products WHERE tipo = 'sage'`);
    const actualesMap = new Map<string, any>();
    actualesR.rows.forEach((p: any) => actualesMap.set(p.codigo, p));

    let creados = 0, actualizados = 0, descatalogados = 0, marcadosBaja = 0;

    for (const item of filas) {
      const actual = actualesMap.get(item.codigo);
      // El 'activo' viene calculado del preview (false si nombre contiene BAJA/ANULADO).
      // Si no viene la propiedad, asumimos activo=true por defecto.
      const activo = (item.activo === undefined || item.activo === null) ? true : !!item.activo;
      const descatalogadoAt = activo ? null : new Date();

      if (!actual) {
        // Crear nuevo
        await pool.query(
          `INSERT INTO products (codigo, nombre, ean, precio_pvp, precio_pvf, categoria, familia, marca, proveedor, iva_group, tipo, activo, descatalogado_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'sage',$11,$12)`,
          [item.codigo, item.nombre, item.ean, item.precio_pvp, item.precio_pvf, item.categoria, item.familia, item.marca, item.proveedor, item.iva_group, activo, descatalogadoAt]
        );
        creados++;
        if (!activo) marcadosBaja++;
      } else {
        // Actualizar
        const cambioPrecio = (Number(actual.precio_pvp || 0) !== Number(item.precio_pvp || 0)) || (Number(actual.precio_pvf || 0) !== Number(item.precio_pvf || 0));
        const pasaABaja = actual.activo && !activo;
        const vuelveDeBaja = !actual.activo && activo;
        // Si el item venía descatalogado, calculamos el descatalogado_at correcto
        const nuevoDescatalogadoAt = activo
          ? null                                        // pasa a activo → limpiamos
          : (actual.descatalogado_at || new Date());    // queda baja → mantenemos o fijamos ahora

        await pool.query(
          `UPDATE products SET nombre=$1, ean=$2, precio_pvp=$3, precio_pvf=$4,
            categoria=$5, familia=$6, marca=$7, proveedor=$8, iva_group=$9,
            activo=$10, descatalogado_at=$11, updated_at=NOW()
           WHERE id=$12`,
          [item.nombre, item.ean, item.precio_pvp, item.precio_pvf,
           item.categoria, item.familia, item.marca, item.proveedor, item.iva_group,
           activo, nuevoDescatalogadoAt, actual.id]
        );
        if (cambioPrecio) {
          await pool.query(
            `INSERT INTO product_price_history (product_id, precio_pvp_old, precio_pvp_new, precio_pvf_old, precio_pvf_new, origen, changed_by_id)
             VALUES ($1,$2,$3,$4,$5,'import_sage',$6)`,
            [actual.id, actual.precio_pvp, item.precio_pvp, actual.precio_pvf, item.precio_pvf, userId]
          );
        }
        actualizados++;
        if (pasaABaja) marcadosBaja++;
        // (Si vuelveDeBaja es true, simplemente se reactivó — lo dejamos a actualizados)
      }
    }

    if (descatalogar && codigosDesap.length > 0) {
      const r = await pool.query(
        `UPDATE products SET activo=FALSE, descatalogado_at=NOW(), updated_at=NOW()
         WHERE codigo = ANY($1::text[]) AND tipo='sage' AND activo=TRUE`,
        [codigosDesap]
      );
      descatalogados = r.rowCount || 0;
    }

    res.json({ success: true, creados, actualizados, descatalogados, marcados_baja: marcadosBaja });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// FASE 2.b' — ZONAS CLICABLES sobre láminas
// ============================================================================
// GET zonas de una lámina (con datos del producto asignado vía JOIN)
app.get('/api/sheets/:sheetId/zones', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const r = await pool.query(`
      SELECT z.*,
             p.codigo AS producto_codigo,
             p.nombre AS producto_nombre,
             p.ean AS producto_ean,
             p.precio_pvf AS producto_pvf,
             p.tipo AS producto_tipo,
             p.activo AS producto_activo,
             c.name AS link_catalog_nombre,
             ls.orden AS link_sheet_orden,
             ls.titulo AS link_sheet_titulo,
             lb.orden AS link_back_sheet_orden,
             lb.titulo AS link_back_sheet_titulo
      FROM sheet_zones z
      LEFT JOIN products p ON p.id = z.product_id
      LEFT JOIN catalogs c ON c.id = z.link_catalog_id
      LEFT JOIN sheets ls ON ls.id = z.link_sheet_id
      LEFT JOIN sheets lb ON lb.id = z.link_back_sheet_id
      WHERE z.sheet_id = $1
      ORDER BY z.orden, z.id
    `, [sheetId]);
    res.json({ success: true, zones: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Resolver una FAMILIA (color x graduacion -> SKUs). Usado por el visor del cliente
// para pintar los selectores al pulsar una zona-familia, y por el editor admin.
app.get('/api/families/resolve', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    // Opcion A: lista CURADA de product_ids (?ids=1,2,3) -> manda sobre el nombre.
    const idsRaw = String(req.query.ids || '').trim();
    if (idsRaw) {
      const ids = idsRaw.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
      const fam = await resolverFamiliaPorIds(ids);
      res.json({ success: true, familia: fam });
      return;
    }
    // Opcion B: por modelo/nombre (auto-agrupa), usado para SUGERIR variantes al crear.
    const ref = String(req.query.ref || '').trim();
    if (!ref) { res.status(400).json({ success: false, error: 'Falta ref o ids' }); return; }
    const fam = await resolverFamilia(ref);
    res.json({ success: true, familia: fam || null });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// REJILLA DE REPOSICION: buscar modelos para añadir una fila.
// A diferencia de resolverFamilia (que elige el grupo que MEJOR casa), aqui hacen falta
// TODOS los candidatos: el comercial escribe "new york" y tiene que poder ver y elegir
// entre los modelos que salgan, con sus colores. Cada modelo trae ya sus variantes
// (color x graduacion -> product_id), que es lo que la rejilla necesita para saber que
// casillas existen y que codigo Sage lleva cada una.
async function buscarFamiliasReposicion(q: string, limite = 10): Promise<any[]> {
  const palabras = q
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOPWORDS_FAMILIA.has(w));
  if (palabras.length === 0) return [];
  // Mismo criterio que el resto de busquedas de la app: subcadena O parecido por
  // trigramas, para que "newyork" o "nueva york" encuentren igual.
  const conds = palabras
    .map((_, i) => `(LOWER(nombre) LIKE '%' || $${i + 1} || '%' OR word_similarity($${i + 1}, LOWER(nombre)) > 0.45)`)
    .join(' AND ');
  const r = await pool.query(
    `SELECT id, codigo, nombre, precio_pvf_1, precio_pvf
       FROM products WHERE ${conds} AND activo = TRUE ORDER BY nombre LIMIT 400`,
    palabras
  );
  return _agruparFamiliasReposicion(r.rows).slice(0, limite);
}

// Agrupa filas de products en familias listas para la rejilla. Lo usan la busqueda
// (online) y la descarga completa que se guarda en la tablet para trabajar sin cobertura.
// Para una gafa graduada: el MODELO son las palabras ANTES del primer color, y el COLOR
// es TODO lo que va detras. Asi "NEW INOVA GRIS-VERDE" y "NEW INOVA CELESTE-AZUL MATE" son
// el MISMO modelo (NEW INOVA) con dos colores, no dos modelos distintos. Esto importa para
// el aviso del 1+1: el par se cuenta por modelo sumando sus colores (3 verde + 5 gris = 8,
// par), no color a color. Devuelve null si no hay un color reconocible antes del cual
// cortar (entonces se sigue por el camino de siempre: base + deduccion por diferencia).
function _modeloColorGafa(nombre: string): { modelo: string; color: string } | null {
  const limpio = (nombre || '').toUpperCase()
    .replace(/\+\s?\d(?:[.,]\d)?/g, ' ')     // graduacion +X.X
    .replace(/\([^)]*\)/g, ' ')              // cantidades/CN entre parentesis
    .replace(/[^A-ZÑ\s]/g, ' ');             // guiones, digitos, asteriscos -> espacio
  const tokens = limpio.split(/\s+/).filter(t => t.length >= 2 && !STOPWORDS_FAMILIA.has(t.toLowerCase()));
  const idx = tokens.findIndex(t => COLORES_CONOCIDOS.has(t));
  if (idx <= 0) return null;                 // sin color, o el color es la 1a palabra (modelo vacio)
  return { modelo: tokens.slice(0, idx).join(' '), color: tokens.slice(idx).join(' ') };
}

function _agruparFamiliasReposicion(filas: any[]): any[] {
  const grupos = new Map<string, any[]>();
  for (const p of filas) {
    const { ejes, base } = extraerEjesProducto(p.nombre);
    // El modelo/color por "primer color" manda cuando existe: agrupa bien los colores de
    // dos palabras. Si no hay color reconocible, se cae a la base de siempre.
    const mc = _modeloColorGafa(p.nombre);
    const clave = (mc && mc.modelo) ? mc.modelo : base;
    if (!clave) continue;
    if (mc && mc.color) ejes.color = mc.color;
    if (!grupos.has(clave)) grupos.set(clave, []);
    grupos.get(clave)!.push({ p, ejes });
  }
  // FUSIONAR "ESMIRNA PEACH" dentro de "ESMIRNA". Cuando una base es otra base mas
  // palabras, casi siempre es el MISMO modelo con un color que Sage escribe en el nombre
  // y que no esta en la lista de colores conocidos. Importa de verdad porque el aviso del
  // 1+1 cuenta por MODELO: separados, 3 carey + 3 peach salen como dos impares cuando el
  // modelo suma 6 y cuadra perfectamente.
  const basesPorLongitud = Array.from(grupos.keys()).sort((a, b) => a.length - b.length);
  for (const corta of basesPorLongitud) {
    if (!grupos.has(corta)) continue;
    for (const larga of Array.from(grupos.keys())) {
      if (larga !== corta && larga.startsWith(corta + ' ')) {
        grupos.get(corta)!.push(...grupos.get(larga)!);
        grupos.delete(larga);
      }
    }
  }
  const salida: any[] = [];
  for (const [base, items] of grupos) {
    // Mismo criterio que las zonas-familia: el color que no se reconoce por lista se
    // deduce por DIFERENCIA entre los nombres del grupo.
    const conEjes = items.map(({ p, ejes }: any) => ({
      product_id: p.id, codigo: p.codigo, nombre: p.nombre, ejes,
      pvf: p.precio_pvf_1 ?? p.precio_pvf ?? null
    }));
    _deducirVariantePorDiferencia(conEjes);
    const variantes = conEjes.map((v: any) => ({
      product_id: v.product_id,
      codigo: v.codigo,
      nombre: v.nombre,
      color: v.ejes.color || null,
      graduacion: v.ejes.graduacion || null,
      pvf: v.pvf
    }));
    const colores = Array.from(new Set(variantes.map(v => v.color).filter(Boolean)));
    const graduaciones = Array.from(new Set(variantes.map(v => v.graduacion).filter(Boolean)))
      .sort((a: any, b: any) => gradNum(a) - gradNum(b));
    salida.push({ modelo: base, colores, graduaciones, n_variantes: variantes.length, variantes });
  }
  // Primero lo que de verdad se gradua (gafas) y, dentro, lo que mas variantes tiene.
  salida.sort((a, b) => (b.graduaciones.length - a.graduaciones.length) || (b.n_variantes - a.n_variantes));
  return salida;
}

app.get('/api/reposicion/familias', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    // Igual que el buscador de laminas: por debajo de 3 letras no se busca nada.
    if (q.length < 3) { res.json({ success: true, familias: [] }); return; }
    res.json({ success: true, familias: await buscarFamiliasReposicion(q) });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// TODAS las gafas graduadas, para que la tablet se las lleve descargadas. Una reposicion
// de expositor se hace muchas veces en una farmacia sin cobertura, y sin esto el comercial
// no podria ni añadir una fila nueva a la rejilla (el buscador preguntaba al servidor).
// Son productos con "+X.X" en el nombre: pocos cientos de filas, cabe de sobra.
app.get('/api/reposicion/familias-todas', verifyToken, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT id, codigo, nombre, precio_pvf_1, precio_pvf
         FROM products
        WHERE activo = TRUE AND nombre ~ '\\+\\s?[0-9]'
        ORDER BY nombre LIMIT 3000`
    );
    // Solo las familias que de verdad se graduan (una crema con "+50" no es una gafa).
    const familias = _agruparFamiliasReposicion(r.rows).filter(f => f.graduaciones.length >= 2);
    res.json({ success: true, familias, total: familias.length });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST crear zona en una lámina (solo admin real)
app.post('/api/sheets/:sheetId/zones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const { x, y, ancho, alto, product_id, etiqueta } = req.body;
    // Validar coordenadas en rango 0-100
    if ([x, y, ancho, alto].some(v => typeof v !== 'number' || v < 0 || v > 100)) {
      res.status(400).json({ success: false, error: 'Coordenadas inválidas (deben ser % entre 0 y 100)' });
      return;
    }
    // Calcular orden (siguiente)
    const ordenR = await pool.query(`SELECT COALESCE(MAX(orden), -1) + 1 AS next FROM sheet_zones WHERE sheet_id = $1`, [sheetId]);
    const orden = ordenR.rows[0].next;
    const r = await pool.query(`
      INSERT INTO sheet_zones (sheet_id, product_id, x, y, ancho, alto, etiqueta, orden)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `, [sheetId, product_id || null, x, y, ancho, alto, etiqueta || null, orden]);
    logSheetChangeAgrupado('updated_zonas', sheetId, { id: req.user?.id, name: req.user?.name }, 'zona añadida');
    res.json({ success: true, zone: r.rows[0] });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// PUT actualizar zona (mover, redimensionar, asignar producto, etiqueta) — solo admin real
app.put('/api/zones/:zoneId', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const zoneId = Number(req.params.zoneId);
    const { x, y, ancho, alto, product_id, etiqueta, ref_modelo, familia_ref, familia_skus, es_comision, comision_variantes, link_catalog_id, link_sheet_id, link_label, link_back_sheet_id, permite_sueltas } = req.body;
    // Construir SET dinámico solo con los campos enviados
    const sets: string[] = [];
    const vals: any[] = [];
    let i = 1;
    if (x !== undefined)        { sets.push(`x = $${i++}`); vals.push(x); }
    if (y !== undefined)        { sets.push(`y = $${i++}`); vals.push(y); }
    if (ancho !== undefined)    { sets.push(`ancho = $${i++}`); vals.push(ancho); }
    if (alto !== undefined)     { sets.push(`alto = $${i++}`); vals.push(alto); }
    if (product_id !== undefined) { sets.push(`product_id = $${i++}`); vals.push(product_id || null); }
    if (etiqueta !== undefined) { sets.push(`etiqueta = $${i++}`); vals.push(etiqueta || null); }
    // Nº de modelo impreso en la lámina (expositor con un solo código en Sage)
    if (req.body.comision_laboratorio !== undefined) {
      const cl = req.body.comision_laboratorio ? String(req.body.comision_laboratorio).trim().substring(0, 150) : null;
      sets.push(`comision_laboratorio = $${i++}`); vals.push(cl);
    }
    if (ref_modelo !== undefined) {
      const rm = ref_modelo ? String(ref_modelo).trim().substring(0, 60) : null;
      sets.push(`ref_modelo = $${i++}`); vals.push(rm);
    }
    // Los cuatro tipos (producto Sage / familia / comision / enlace) son mutuamente excluyentes.
    if (familia_ref !== undefined) {
      const fr = familia_ref ? String(familia_ref).trim().substring(0, 120) : null;
      sets.push(`familia_ref = $${i++}`); vals.push(fr);
      if (fr) { sets.push(`product_id = NULL`); sets.push(`es_comision = FALSE`); sets.push(`link_catalog_id = NULL`); }
      else if (familia_skus === undefined) { sets.push(`familia_skus = NULL`); } // quitar familia -> limpiar lista (si no lo gestiona el bloque de familia_skus)
    }
    // Lista CURADA de product_ids (JSON). Si viene con elementos, es una familia manual.
    if (familia_skus !== undefined) {
      const arr = Array.isArray(familia_skus)
        ? Array.from(new Set(familia_skus.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)))
        : null;
      if (arr && arr.length > 0) {
        sets.push(`familia_skus = $${i++}`); vals.push(JSON.stringify(arr));
        // Solo limpiar exclusivos si el bloque de familia_ref NO lo hizo ya (evita
        // "multiple assignments to same column" cuando llegan familia_ref + familia_skus juntos).
        if (familia_ref === undefined) {
          sets.push(`product_id = NULL`); sets.push(`es_comision = FALSE`); sets.push(`link_catalog_id = NULL`);
        }
      } else {
        sets.push(`familia_skus = NULL`);
      }
    }
    if (es_comision !== undefined) {
      const ec = !!es_comision;
      sets.push(`es_comision = $${i++}`); vals.push(ec);
      if (ec) {
        sets.push(`product_id = NULL`); sets.push(`familia_ref = NULL`); sets.push(`link_catalog_id = NULL`);
        if (familia_skus === undefined) sets.push(`familia_skus = NULL`);
      } else if (comision_variantes === undefined) {
        sets.push(`comision_variantes = NULL`); // quitar comision -> limpiar sus variantes
      }
    }
    // Lista de variantes de comision (nombres a mano, NO estan en Sage). JSON array de strings.
    if (comision_variantes !== undefined) {
      const cv = Array.isArray(comision_variantes)
        ? comision_variantes.map((s: any) => String(s).trim()).filter((s: string) => s.length > 0).slice(0, 100)
        : null;
      sets.push(`comision_variantes = $${i++}`); vals.push(cv && cv.length ? JSON.stringify(cv) : null);
    }
    // Referencias sueltas del expositor: capacidad ADICIONAL, no excluyente con el tipo de zona.
    if (permite_sueltas !== undefined) {
      sets.push(`permite_sueltas = $${i++}`); vals.push(!!permite_sueltas);
    }
    if (link_catalog_id !== undefined) {
      const lc = link_catalog_id ? Number(link_catalog_id) : null;
      sets.push(`link_catalog_id = $${i++}`); vals.push(lc);
      if (lc) { sets.push(`product_id = NULL`); sets.push(`familia_ref = NULL`); sets.push(`es_comision = FALSE`); }
      else { sets.push(`link_sheet_id = NULL`); sets.push(`link_back_sheet_id = NULL`); } // sin catalogo destino no hay pagina destino ni regreso
    }
    if (link_sheet_id !== undefined) {
      const ls = link_sheet_id ? Number(link_sheet_id) : null;
      sets.push(`link_sheet_id = $${i++}`); vals.push(ls);
    }
    if (link_back_sheet_id !== undefined) {
      const lb = link_back_sheet_id ? Number(link_back_sheet_id) : null;
      sets.push(`link_back_sheet_id = $${i++}`); vals.push(lb);
    }
    if (link_label !== undefined) {
      const lbl = link_label ? String(link_label).trim().substring(0, 80) : null;
      sets.push(`link_label = $${i++}`); vals.push(lbl);
    }
    if (sets.length === 0) {
      res.status(400).json({ success: false, error: 'Nada que actualizar' });
      return;
    }
    sets.push(`updated_at = NOW()`);
    vals.push(zoneId);
    const r = await pool.query(`UPDATE sheet_zones SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, vals);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Zona no encontrada' });
      return;
    }
    logSheetChangeAgrupado('updated_zonas', r.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'zona editada');
    res.json({ success: true, zone: r.rows[0] });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// Marcar/desmarcar una lamina como "zonas revisadas y aprobadas por el admin"
app.post('/api/sheets/:id/aprobar-zonas', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const aprobar = req.body?.aprobada !== false; // por defecto aprobar
    const r = await pool.query(
      `UPDATE sheets SET zonas_aprobadas_at = ${aprobar ? 'NOW()' : 'NULL'}, updated_at = NOW()
       WHERE id = $1 RETURNING id, zonas_aprobadas_at`,
      [id]
    );
    if (r.rows.length === 0) { res.status(404).json({ success: false, error: 'Lamina no encontrada' }); return; }
    res.json({ success: true, sheet: r.rows[0] });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// HISTORIAL de una lamina: todo lo que se le ha hecho, de lo mas reciente a lo mas
// antiguo. Es lo que se abre al pulsar el distintivo de estado en la rejilla.
app.get('/api/sheets/:id/historial', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.id);
    const s = await pool.query(`SELECT titulo, created_at, zonas_aprobadas_at FROM sheets WHERE id=$1`, [sheetId]);
    if (!s.rows.length) { res.status(404).json({ success: false, error: 'Lámina no encontrada' }); return; }
    const r = await pool.query(
      `SELECT id, tipo_cambio, campos_json, actor_name, created_at
         FROM sheet_audit_log WHERE sheet_id = $1
        ORDER BY created_at DESC LIMIT 100`, [sheetId]);
    res.json({
      success: true,
      titulo: s.rows[0].titulo,
      creada_at: s.rows[0].created_at,
      revisada_at: s.rows[0].zonas_aprobadas_at,
      cambios: r.rows
    });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// CAMBIOS RECIENTES de un catalogo (por defecto 7 dias): el "parte semanal" de lo que
// se ha tocado. Una linea por lamina con su ultimo cambio y si esta pendiente de repasar.
app.get('/api/catalogs/:id/cambios', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const dias = Math.max(1, Math.min(365, parseInt(String(req.query.dias || '7'), 10) || 7));
    const r = await pool.query(
      `SELECT a.sheet_id, s.orden, s.titulo, s.zonas_aprobadas_at,
              MAX(a.created_at) AS ultimo_cambio,
              ARRAY_AGG(DISTINCT a.tipo_cambio) AS tipos,
              COUNT(*)::int AS n_cambios,
              MAX(a.actor_name) AS actor
         FROM sheet_audit_log a
         JOIN sheets s ON s.id = a.sheet_id
        WHERE a.catalog_id = $1
          AND a.created_at > NOW() - ($2 || ' days')::interval
          AND a.tipo_cambio <> 'deleted'
        GROUP BY a.sheet_id, s.orden, s.titulo, s.zonas_aprobadas_at
        ORDER BY MAX(a.created_at) DESC`, [catalogId, String(dias)]);
    const filas = r.rows.map((x: any) => ({
      ...x,
      // "pendiente de repasar" = se tocó DESPUÉS de darla por revisada (o nunca se revisó)
      pendiente: !x.zonas_aprobadas_at || new Date(x.ultimo_cambio) > new Date(x.zonas_aprobadas_at)
    }));
    res.json({ success: true, dias, cambios: filas, total: filas.length, pendientes: filas.filter(f => f.pendiente).length });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Asignar el MISMO producto a todas las zonas de la lamina (expositor de un solo codigo
// en Sage: pendientes, bisuteria...). Asi no hay que repetir la misma busqueda 16 veces.
// solo_vacias=true (por defecto) respeta las zonas que ya tienen producto o son de otro tipo.
app.post('/api/sheets/:sheetId/zones/aplicar-producto', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.sheetId);
    const productId = Number(req.body?.product_id);
    if (!Number.isInteger(productId) || productId <= 0) {
      res.status(400).json({ success: false, error: 'product_id obligatorio' });
      return;
    }
    const soloVacias = req.body?.solo_vacias !== false;
    const p = await pool.query(`SELECT id FROM products WHERE id = $1`, [productId]);
    if (!p.rows.length) { res.status(404).json({ success: false, error: 'Producto no encontrado' }); return; }
    // Nunca se tocan familia / comision / enlace: son tipos de zona excluyentes.
    const r = await pool.query(`
      UPDATE sheet_zones SET product_id = $1, updated_at = NOW()
       WHERE sheet_id = $2
         AND familia_ref IS NULL AND familia_skus IS NULL
         AND COALESCE(es_comision, FALSE) = FALSE
         AND link_catalog_id IS NULL
         ${soloVacias ? 'AND product_id IS NULL' : ''}
       RETURNING id`, [productId, sheetId]);
    res.json({ success: true, actualizadas: r.rowCount || 0 });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// DELETE borrar zona — solo admin real
app.delete('/api/zones/:zoneId', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const zoneId = Number(req.params.zoneId);
    const z = await pool.query(`SELECT sheet_id FROM sheet_zones WHERE id = $1`, [zoneId]);
    const r = await pool.query(`DELETE FROM sheet_zones WHERE id = $1`, [zoneId]);
    if (z.rows.length) logSheetChangeAgrupado('updated_zonas', z.rows[0].sheet_id, { id: req.user?.id, name: req.user?.name }, 'zona borrada');
    res.json({ success: true, borrada: (r.rowCount || 0) > 0 });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// DELETE TODAS las zonas de una lamina de golpe (ej. expositor grande con muchas
// zonas auto que en realidad es 1 solo producto) — solo admin real
app.delete('/api/sheets/:id/zones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sheetId = Number(req.params.id);
    const r = await pool.query(`DELETE FROM sheet_zones WHERE sheet_id = $1`, [sheetId]);
    if (r.rowCount) logSheetChangeAgrupado('updated_zonas', sheetId, { id: req.user?.id, name: req.user?.name }, 'borradas todas las zonas (' + r.rowCount + ')');
    res.json({ success: true, borradas: r.rowCount || 0 });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// AULA DE FORMACIÓN (Bloque 1: backend admin)
// Almacenamiento: /app/data/uploads/formaciones/
// Formatos: PDF, imágenes, DOCX, PPTX, MP4 (1A)
// Tamaño: 50 MB documentos / 200 MB vídeos (2A)
// ============================================================================

// Directorio dedicado a formaciones (separado del resto de uploads)
function getFormacionesDir(): string {
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(UPLOADS_DIR, 'formaciones');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Storage específico para formaciones
const storageFormaciones = multer.diskStorage({
  destination: (req, file, cb) => cb(null, getFormacionesDir()),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_').substring(0, 80);
    cb(null, `${Date.now()}_${safe}`);
  }
});

// Validación de tipos MIME permitidos
// 1A: PDF, imágenes, DOCX, PPTX, vídeos MP4
const MIMES_FORMACION_DOC = [
  'application/pdf',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
];
const MIMES_FORMACION_VIDEO = [
  'video/mp4', 'video/webm', 'video/quicktime'
];

const uploadFormacion = multerUtf8({
  storage: storageFormaciones,
  // Límite mayor (200 MB) — luego validamos por tipo en el handler (50 MB doc / 200 MB vídeo)
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const tipo = file.mimetype;
    if (MIMES_FORMACION_DOC.includes(tipo) || MIMES_FORMACION_VIDEO.includes(tipo)) {
      cb(null, true);
    } else {
      cb(new Error(`Formato no permitido: ${tipo}. Solo PDF, imágenes, Word, PowerPoint o vídeos MP4.`));
    }
  }
});

// POST crear formación (admin sube archivo + metadatos)
app.post('/api/formaciones', verifyToken, requireRealAdmin, uploadFormacion.single('archivo'),
  async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Falta el archivo' });
      return;
    }
    // Validación de tamaño por tipo (50 MB documento, 200 MB vídeo)
    const esVideo = MIMES_FORMACION_VIDEO.includes(req.file.mimetype);
    const limite = esVideo ? 200 * 1024 * 1024 : 50 * 1024 * 1024;
    if (req.file.size > limite) {
      // Borrar el archivo recién subido para no dejar basura
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      res.status(400).json({
        success: false,
        error: `Archivo demasiado grande. Máximo: ${esVideo ? '200 MB para vídeos' : '50 MB para documentos'}`
      });
      return;
    }
    const { laboratorio, nombre, tematica, descripcion, fecha_formacion, publico } = req.body;
    if (!laboratorio || !String(laboratorio).trim()) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      res.status(400).json({ success: false, error: 'Falta el laboratorio' });
      return;
    }
    if (!nombre || !String(nombre).trim()) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      res.status(400).json({ success: false, error: 'Falta el nombre' });
      return;
    }
    const r = await pool.query(`
      INSERT INTO formaciones
        (laboratorio, nombre, tematica, descripcion, archivo_path, archivo_nombre,
         archivo_mime, archivo_size, fecha_formacion, publico, creado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING *`,
      [
        String(laboratorio).trim(),
        String(nombre).trim(),
        tematica ? String(tematica).trim() : null,
        descripcion ? String(descripcion).trim() : null,
        req.file.path,
        req.file.originalname,
        req.file.mimetype,
        req.file.size,
        fecha_formacion ? fecha_formacion : null,
        publico === 'false' || publico === false ? false : true,
        req.user!.id
      ]
    );
    // LL2: disparar email automático al CREAR (en background, no bloquea la respuesta)
    notificarFormacion(r.rows[0].id, 'nueva', req.user!.id)
      .catch((e: any) => console.error('[notif-formacion]:', e.message));
    res.json({ success: true, formacion: r.rows[0] });
  } catch (e) {
    // Si falló a mitad, limpiar archivo subido
    if (req.file) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
    }
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// CATEGORÍAS / TAGS DE LÁMINAS
// ============================================================================

// GET listar todas las categorías (admin y comerciales pueden leer)
app.get('/api/categorias', verifyToken, async (_req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT c.*,
             (SELECT COUNT(*)::int FROM sheet_categorias sc WHERE sc.categoria_id = c.id) AS num_laminas
      FROM categorias c
      ORDER BY c.orden ASC, c.nombre ASC
    `);
    res.json({ success: true, categorias: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// POST crear categoría (solo admin)
app.post('/api/categorias', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const { nombre, color, orden } = req.body || {};
    if (!nombre || typeof nombre !== 'string' || nombre.trim().length === 0) {
      res.status(400).json({ success: false, error: 'El nombre es obligatorio' });
      return;
    }
    const r = await pool.query(
      'INSERT INTO categorias (nombre, color, orden) VALUES ($1, $2, $3) RETURNING *',
      [nombre.trim().substring(0, 80), color || '#cc007a', orden || 0]
    );
    res.status(201).json({ success: true, categoria: r.rows[0] });
  } catch (e: any) {
    if (e.code === '23505') { // unique violation
      res.status(400).json({ success: false, error: 'Ya existe una categoría con ese nombre' });
    } else {
      res.status(400).json({ success: false, error: e.message });
    }
  }
});

// PUT editar categoría (solo admin)
app.put('/api/categorias/:id', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { nombre, color, orden } = req.body || {};
    const r = await pool.query(
      `UPDATE categorias SET
         nombre = COALESCE($1, nombre),
         color = COALESCE($2, color),
         orden = COALESCE($3, orden)
       WHERE id = $4 RETURNING *`,
      [nombre ? nombre.trim().substring(0, 80) : null, color, orden, id]
    );
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Categoría no encontrada' });
      return;
    }
    res.json({ success: true, categoria: r.rows[0] });
  } catch (e: any) {
    if (e.code === '23505') {
      res.status(400).json({ success: false, error: 'Ya existe otra categoría con ese nombre' });
    } else {
      res.status(400).json({ success: false, error: e.message });
    }
  }
});

// DELETE eliminar categoría (solo admin)
app.delete('/api/categorias/:id', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query('DELETE FROM categorias WHERE id = $1', [id]);
    if (r.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Categoría no encontrada' });
      return;
    }
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GET categorías asignadas a una lámina
app.get('/api/sheets/:id/categorias', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`
      SELECT c.* FROM categorias c
      INNER JOIN sheet_categorias sc ON sc.categoria_id = c.id
      WHERE sc.sheet_id = $1
      ORDER BY c.orden ASC, c.nombre ASC
    `, [id]);
    res.json({ success: true, categorias: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// PUT actualizar categorías de una lámina (reemplaza todas) — solo admin
app.put('/api/sheets/:id/categorias', verifyToken, requireAdmin, async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const sheetId = Number(req.params.id);
    const { categoria_ids } = req.body || {};
    if (!Array.isArray(categoria_ids)) {
      res.status(400).json({ success: false, error: 'categoria_ids debe ser un array' });
      return;
    }
    await client.query('BEGIN');
    await client.query('DELETE FROM sheet_categorias WHERE sheet_id = $1', [sheetId]);
    for (const catId of categoria_ids) {
      const cid = Number(catId);
      if (!isNaN(cid)) {
        await client.query(
          'INSERT INTO sheet_categorias (sheet_id, categoria_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [sheetId, cid]
        );
      }
    }
    await client.query('COMMIT');
    // Asignar la categoria es el momento en que se sabe de que laboratorio es la lamina:
    // aqui es donde tienen sentido las reglas de reparto. Best-effort: si algo falla, se
    // guardan las categorias igual y la lamina queda en la bandeja de "sin repartir".
    let reparto = null;
    try { reparto = await repartirLamina(sheetId); } catch (_) {}
    res.json({ success: true, reparto });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(400).json({ success: false, error: (e as Error).message });
  } finally {
    client.release();
  }
});

// GET listar todas las categorias incluidas en TODAS las laminas de un catalogo
// (para que el visor del comercial pueda mostrar solo los filtros relevantes)
app.get('/api/catalogs/:id/categorias-disponibles', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const catalogId = Number(req.params.id);
    const r = await pool.query(`
      SELECT DISTINCT c.*,
             (SELECT COUNT(*)::int FROM sheet_categorias sc2
               INNER JOIN sheets s2 ON s2.id = sc2.sheet_id
              WHERE sc2.categoria_id = c.id AND s2.catalog_id = $1) AS num_laminas
      FROM categorias c
      INNER JOIN sheet_categorias sc ON sc.categoria_id = c.id
      INNER JOIN sheets s ON s.id = sc.sheet_id
      WHERE s.catalog_id = $1
      ORDER BY c.orden ASC, c.nombre ASC
    `, [catalogId]);
    res.json({ success: true, categorias: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// FORMACIONES (Aula)
// ============================================================================

// GET listar todas las formaciones (admin ve todo, comercial ve las que puede)
app.get('/api/formaciones', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const esAdmin = req.user?.role === 'admin';
    const userId = effectiveUserId(req);
    let sql = `
      SELECT f.*,
             u.name AS creador_nombre,
             (SELECT COUNT(*)::int FROM formacion_versions WHERE formacion_id = f.id) AS num_versiones_archivadas
      FROM formaciones f
      LEFT JOIN users u ON u.id = f.creado_por
    `;
    const params: any[] = [];
    if (!esAdmin) {
      // Comercial: solo las públicas O las que tiene permisos individuales
      sql += `
        WHERE f.publico = TRUE
          OR f.id IN (SELECT formacion_id FROM formacion_permisos WHERE user_id = $1)
      `;
      params.push(userId);
    }
    sql += ` ORDER BY f.fecha_formacion DESC NULLS LAST, f.created_at DESC`;
    const r = await pool.query(sql, params);
    res.json({ success: true, formaciones: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET descargar archivo de formación (con verificación de permisos)
app.get('/api/formaciones/:id/descargar', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const esAdmin = req.user?.role === 'admin';
    const userId = effectiveUserId(req);
    const f = await pool.query(`SELECT * FROM formaciones WHERE id = $1`, [id]);
    if (f.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Formación no encontrada' });
      return;
    }
    const formacion = f.rows[0];
    // Verificar permisos si no es admin
    if (!esAdmin && !formacion.publico) {
      const p = await pool.query(
        `SELECT 1 FROM formacion_permisos WHERE formacion_id = $1 AND user_id = $2`,
        [id, userId]
      );
      if (p.rows.length === 0) {
        res.status(403).json({ success: false, error: 'No tienes acceso a esta formación' });
        return;
      }
    }
    const fs = require('fs');
    if (!fs.existsSync(formacion.archivo_path)) {
      res.status(404).json({ success: false, error: 'Archivo no encontrado en el servidor' });
      return;
    }
    res.setHeader('Content-Type', formacion.archivo_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(formacion.archivo_nombre)}"`);
    fs.createReadStream(formacion.archivo_path).pipe(res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: (e as Error).message });
    }
  }
});

// PUT editar metadatos (sin tocar archivo)
app.put('/api/formaciones/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { laboratorio, nombre, tematica, descripcion, fecha_formacion, publico } = req.body;
    const f = await pool.query(`SELECT id FROM formaciones WHERE id = $1`, [id]);
    if (f.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Formación no encontrada' });
      return;
    }
    const r = await pool.query(`
      UPDATE formaciones SET
        laboratorio = COALESCE($1, laboratorio),
        nombre = COALESCE($2, nombre),
        tematica = $3,
        descripcion = $4,
        fecha_formacion = $5,
        publico = COALESCE($6, publico),
        updated_at = NOW()
      WHERE id = $7 RETURNING *`,
      [
        laboratorio ? String(laboratorio).trim() : null,
        nombre ? String(nombre).trim() : null,
        tematica !== undefined ? (tematica ? String(tematica).trim() : null) : null,
        descripcion !== undefined ? (descripcion ? String(descripcion).trim() : null) : null,
        fecha_formacion !== undefined ? (fecha_formacion || null) : null,
        (publico === true || publico === 'true') ? true : (publico === false || publico === 'false') ? false : null,
        id
      ]
    );
    res.json({ success: true, formacion: r.rows[0] });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// DELETE eliminar formación (borra archivo físico y registros)
app.delete('/api/formaciones/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const f = await pool.query(`SELECT archivo_path FROM formaciones WHERE id = $1`, [id]);
    if (f.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Formación no encontrada' });
      return;
    }
    // También borrar archivos de versiones archivadas
    const versiones = await pool.query(
      `SELECT archivo_path FROM formacion_versions WHERE formacion_id = $1`, [id]
    );
    // Borrar archivos físicos
    const fs = require('fs');
    try { if (fs.existsSync(f.rows[0].archivo_path)) fs.unlinkSync(f.rows[0].archivo_path); } catch (_) {}
    for (const v of versiones.rows) {
      try { if (fs.existsSync(v.archivo_path)) fs.unlinkSync(v.archivo_path); } catch (_) {}
    }
    // Borrar registros (CASCADE elimina versions y permisos)
    await pool.query(`DELETE FROM formaciones WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GET listar laboratorios distintos (para el filtro)
app.get('/api/formaciones/laboratorios', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(`
      SELECT DISTINCT laboratorio FROM formaciones
      WHERE laboratorio IS NOT NULL AND laboratorio <> ''
      ORDER BY laboratorio
    `);
    res.json({ success: true, laboratorios: r.rows.map((x: any) => x.laboratorio) });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// AULA — BLOQUE 3: Permisos individuales por comercial
// HH1: integrado en modal crear/editar (frontend manda lista de user_ids)
// II2: al cambiar de restringida a pública, NO se borran permisos (se conservan)
// ============================================================================

// GET listar IDs de comerciales con permiso explícito sobre una formación
app.get('/api/formaciones/:id/permisos', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(
      `SELECT user_id FROM formacion_permisos WHERE formacion_id = $1`, [id]
    );
    res.json({ success: true, user_ids: r.rows.map((x: any) => x.user_id) });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// PUT actualizar permisos: reemplaza la lista completa
// Body: { user_ids: [1, 2, 3] }
app.put('/api/formaciones/:id/permisos', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { user_ids } = req.body;
    if (!Array.isArray(user_ids)) {
      res.status(400).json({ success: false, error: 'user_ids debe ser un array' });
      return;
    }
    const f = await pool.query(`SELECT id FROM formaciones WHERE id = $1`, [id]);
    if (f.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Formación no encontrada' });
      return;
    }
    // Estrategia simple: borrar todos y reinsertar (transacción para atomicidad)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM formacion_permisos WHERE formacion_id = $1`, [id]);
      for (const uid of user_ids) {
        const uidNum = Number(uid);
        if (!isNaN(uidNum)) {
          await client.query(
            `INSERT INTO formacion_permisos (formacion_id, user_id) VALUES ($1, $2)
             ON CONFLICT (formacion_id, user_id) DO NOTHING`,
            [id, uidNum]
          );
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ success: true, count: user_ids.length });
  } catch (e) {
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// ============================================================================
// AULA — BLOQUE 3: Reemplazar archivo (histórico de versiones)
// JJ1: integrado en modal editar (campo opcional "Reemplazar archivo")
// Si se sube nuevo archivo: el anterior va a formacion_versions, el nuevo
// pasa a ser el activo. Disparará email automático (LL2).
// ============================================================================
app.post('/api/formaciones/:id/reemplazar-archivo', verifyToken, requireRealAdmin,
  uploadFormacion.single('archivo'),
  async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Falta el archivo' });
      return;
    }
    const id = Number(req.params.id);
    const { notas } = req.body;
    // Validar tamaño según tipo
    const esVideo = MIMES_FORMACION_VIDEO.includes(req.file.mimetype);
    const limite = esVideo ? 200 * 1024 * 1024 : 50 * 1024 * 1024;
    if (req.file.size > limite) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      res.status(400).json({
        success: false,
        error: `Archivo demasiado grande. Máximo: ${esVideo ? '200 MB para vídeos' : '50 MB para documentos'}`
      });
      return;
    }
    // Cargar formación actual
    const f = await pool.query(`SELECT * FROM formaciones WHERE id = $1`, [id]);
    if (f.rows.length === 0) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      res.status(404).json({ success: false, error: 'Formación no encontrada' });
      return;
    }
    const actual = f.rows[0];
    // Mover el archivo actual al histórico
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        INSERT INTO formacion_versions
          (formacion_id, archivo_path, archivo_nombre, archivo_mime, archivo_size, notas, reemplazado_por)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        id,
        actual.archivo_path,
        actual.archivo_nombre,
        actual.archivo_mime,
        actual.archivo_size,
        notas ? String(notas).trim() : null,
        req.user!.id
      ]);
      // Actualizar la formación con el nuevo archivo
      await client.query(`
        UPDATE formaciones SET
          archivo_path = $1,
          archivo_nombre = $2,
          archivo_mime = $3,
          archivo_size = $4,
          updated_at = NOW()
        WHERE id = $5
      `, [
        req.file.path,
        req.file.originalname,
        req.file.mimetype,
        req.file.size,
        id
      ]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      // Si la transacción falla, borrar el archivo recién subido
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
    // Disparar email automático en background (LL2 + MM2)
    notificarFormacion(id, 'actualizada', req.user!.id)
      .catch((e: any) => console.error('[notif-formacion]:', e.message));
    res.json({ success: true });
  } catch (e) {
    if (req.file) {
      try { require('fs').unlinkSync(req.file.path); } catch (_) {}
    }
    res.status(400).json({ success: false, error: (e as Error).message });
  }
});

// GET listar versiones archivadas
app.get('/api/formaciones/:id/versiones', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id);
    const r = await pool.query(`
      SELECT v.*, u.name AS reemplazado_por_nombre
      FROM formacion_versions v
      LEFT JOIN users u ON u.id = v.reemplazado_por
      WHERE v.formacion_id = $1
      ORDER BY v.archivado_at DESC
    `, [id]);
    res.json({ success: true, versiones: r.rows });
  } catch (e) {
    res.status(500).json({ success: false, error: (e as Error).message });
  }
});

// GET descargar versión archivada
app.get('/api/formaciones/versiones/:versionId/descargar', verifyToken, requireRealAdmin,
  async (req: AuthRequest, res: Response) => {
  try {
    const versionId = Number(req.params.versionId);
    const r = await pool.query(`SELECT * FROM formacion_versions WHERE id = $1`, [versionId]);
    if (r.rows.length === 0) {
      res.status(404).json({ success: false, error: 'Versión no encontrada' });
      return;
    }
    const v = r.rows[0];
    const fs = require('fs');
    if (!fs.existsSync(v.archivo_path)) {
      res.status(404).json({ success: false, error: 'Archivo de versión no existe en disco' });
      return;
    }
    res.setHeader('Content-Type', v.archivo_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(v.archivo_nombre)}"`);
    fs.createReadStream(v.archivo_path).pipe(res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: (e as Error).message });
    }
  }
});

// ============================================================================
// AULA — BLOQUE 3: Email automático al crear/actualizar (LL2 + MM2)
// MM2: solo a comerciales con acceso REAL (públicas: todos; restringida: solo los autorizados)
// Respeta toggle GG3 (recibir_notificaciones)
// ============================================================================
async function notificarFormacion(formacionId: number, accion: 'nueva' | 'actualizada', actorId: number) {
  try {
    // Cargar formación
    const fR = await pool.query(`SELECT * FROM formaciones WHERE id = $1`, [formacionId]);
    if (fR.rows.length === 0) return;
    const f = fR.rows[0];

    // Determinar destinatarios según pública/restringida y toggle de notificaciones
    let destinatarios: any[] = [];
    if (f.publico) {
      // Públicas: todos los comerciales activos con notificaciones ON
      const r = await pool.query(`
        SELECT id, email, name FROM users
        WHERE role = 'sales' AND is_active = TRUE
          AND COALESCE(recibir_notificaciones, TRUE) = TRUE
          AND email IS NOT NULL AND email <> ''
      `);
      destinatarios = r.rows;
    } else {
      // Restringidas: solo los del formacion_permisos con notificaciones ON
      const r = await pool.query(`
        SELECT u.id, u.email, u.name
        FROM users u
        JOIN formacion_permisos fp ON fp.user_id = u.id
        WHERE fp.formacion_id = $1
          AND u.role = 'sales' AND u.is_active = TRUE
          AND COALESCE(u.recibir_notificaciones, TRUE) = TRUE
          AND u.email IS NOT NULL AND u.email <> ''
      `, [formacionId]);
      destinatarios = r.rows;
    }

    if (destinatarios.length === 0) {
      console.log('[notif-formacion] Sin destinatarios para formación ' + formacionId);
      return;
    }

    // Nombre del actor
    let nombreActor = 'el administrador';
    try {
      const a = await pool.query(`SELECT name FROM users WHERE id = $1`, [actorId]);
      if (a.rows.length > 0) nombreActor = a.rows[0].name;
    } catch (_) {}

    const appUrl = process.env.APP_PUBLIC_URL || 'https://catalogo-pro-v2-production.up.railway.app';
    const verbo = accion === 'nueva' ? 'subido nueva' : 'actualizado';
    const asunto = `🎓 Formación ${accion === 'nueva' ? 'nueva' : 'actualizada'} · ${f.laboratorio}: ${f.nombre}`;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333">
        <div style="background: linear-gradient(135deg, #cc007a 0%, #a3005f 100%); color: #fff; padding: 24px; border-radius: 8px 8px 0 0">
          <h2 style="margin: 0; font-size: 20px">🎓 Aula de formación</h2>
          <p style="margin: 8px 0 0 0; opacity: 0.9; font-size: 14px">CatalogPRO · LOMHIFAR</p>
        </div>
        <div style="background: #fff; padding: 24px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 8px 8px">
          <p style="margin: 0 0 14px 0; font-size: 14px">Hola,</p>
          <p style="margin: 0 0 14px 0; font-size: 14px">
            <b>${escapeHtml(nombreActor)}</b> ha ${verbo} formación en el aula:
          </p>
          <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin: 14px 0">
            <div style="font-size: 11px; text-transform: uppercase; color: #be185d; font-weight: 700; margin-bottom: 4px">
              🧪 ${escapeHtml(f.laboratorio)}
            </div>
            <div style="font-size: 16px; font-weight: 600; color: #111827; margin-bottom: 6px">
              ${escapeHtml(f.nombre)}
            </div>
            ${f.tematica ? `<div style="font-size: 12px; color: #6b7280">Temática: ${escapeHtml(f.tematica)}</div>` : ''}
            ${f.descripcion ? `<div style="font-size: 13px; color: #4b5563; margin-top: 8px">${escapeHtml(String(f.descripcion).substring(0, 200))}${f.descripcion.length > 200 ? '…' : ''}</div>` : ''}
          </div>
          <p style="margin: 14px 0; font-size: 14px">
            Entra al aula para verlo:
          </p>
          <div style="text-align: center; margin: 24px 0">
            <a href="${appUrl}" style="display: inline-block; background: #cc007a; color: #fff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px">
              🎓 Abrir Aula
            </a>
          </div>
          <hr style="border: none; border-top: 1px solid #f3f4f6; margin: 20px 0">
          <p style="font-size: 11px; color: #9ca3af; margin: 0">
            Recibes este email porque tienes activadas las notificaciones en tu cuenta.
            Para desactivarlas: <b>Mi cuenta</b> → Notificaciones.
          </p>
        </div>
      </div>
    `;

    let ok = 0, err = 0;
    for (const d of destinatarios) {
      try {
        const r = await enviarEmailConRedireccion({
          rol: 'comercial',
          destinatarioReal: d.email,
          asunto,
          html
        });
        if (r.ok) ok++; else err++;
      } catch (e: any) {
        err++;
        console.error('[notif-formacion] Error a ' + d.email + ':', e.message);
      }
    }
    console.log(`[notif-formacion] Formación ${formacionId} (${accion}): ${ok} OK, ${err} fallidos de ${destinatarios.length}`);
  } catch (e: any) {
    console.error('[notif-formacion] Error global:', e.message);
  }
}

// ============================================================================
// CANAL DE INCIDENCIAS  (comercial -> admin)
// El comercial reporta desde la propia app, con captura opcional. Se guarda
// SIEMPRE la version y la pantalla: la mitad de los "no funciona" son versiones
// viejas cacheadas, y sin eso se pierde el tiempo a ciegas.
// Aviso a Telegram opcional: en cuanto existan las variables de entorno
// INCIDENCIAS_BOT_TOKEN / INCIDENCIAS_CHAT_ID empieza a avisar, sin tocar codigo.
// ============================================================================
async function avisarIncidenciaTelegram(inc: any): Promise<void> {
  const token = process.env.INCIDENCIAS_BOT_TOKEN, chat = process.env.INCIDENCIAS_CHAT_ID;
  if (!token || !chat) return;   // aun no configurado: no pasa nada
  try {
    const t = `🛟 *${inc.tipo}* de ${inc.autor || 'alguien'}\n` +
      `${String(inc.texto).slice(0, 500)}\n` +
      `_${inc.version_app || 's/v'} · ${inc.pantalla || ''}_`;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: t, parse_mode: 'Markdown' }),
    });
  } catch (e) { console.error('[incidencias] Telegram:', (e as Error).message); }
}

// Reportar (cualquier usuario identificado). Captura opcional.
// upload.any(): admite VARIAS capturas en el campo `captura`, y ademas no revienta con
// un "Unexpected field" si una tablet con la app cacheada manda otro nombre de campo.
app.post('/api/incidencias', verifyToken, upload.any(), async (req: AuthRequest, res: Response) => {
  try {
    const texto = String(req.body?.texto || '').trim();
    if (!texto) { res.status(400).json({ success: false, error: 'Escribe qué ha pasado' }); return; }
    const tipo = ['incidencia', 'sugerencia', 'duda'].includes(req.body?.tipo) ? req.body.tipo : 'incidencia';
    const u = (await pool.query('SELECT name, email, role FROM users WHERE id=$1', [req.user?.id])).rows[0] || {};
    const ficheros = (Array.isArray(req.files) ? req.files : []) as Express.Multer.File[];
    const nombres = ficheros.slice(0, 6).map(f => f.filename);
    const r = await pool.query(
      `INSERT INTO incidencias (user_id, autor, rol, tipo, texto, captura_path, capturas_paths, version_app, pantalla, dispositivo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [req.user?.id || null, (u.name || u.email || '').slice(0, 150), u.role || null, tipo,
       texto.slice(0, 4000), nombres[0] || null, nombres.length ? JSON.stringify(nombres) : null,
       String(req.body?.version || '').slice(0, 40), String(req.body?.pantalla || '').slice(0, 200),
       String(req.headers['user-agent'] || '').slice(0, 300)]);
    avisarIncidenciaTelegram(r.rows[0]).catch(() => {});   // best-effort: nunca puede tumbar el proceso
    res.json({ success: true, incidencia: { id: r.rows[0].id } });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Las mías (el comercial ve su historial y la respuesta del admin).
app.get('/api/incidencias/mias', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT id, tipo, texto, captura_path, estado, respuesta, respondida_at, created_at
         FROM incidencias WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`, [req.user?.id]);
    res.json({ success: true, incidencias: r.rows });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Bandeja del admin. `estado=pendientes` = nuevas + vistas (lo que queda por cerrar).
app.get('/api/admin/incidencias', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const filtro = String(req.query.estado || 'pendientes');
    const cond = filtro === 'todas' ? '' : (filtro === 'pendientes' ? `WHERE estado <> 'resuelta'` : `WHERE estado = '${filtro.replace(/[^a-z]/g, '')}'`);
    const r = await pool.query(`SELECT * FROM incidencias ${cond} ORDER BY created_at DESC LIMIT 200`);
    const n = await pool.query(`SELECT COUNT(*)::int AS n FROM incidencias WHERE estado <> 'resuelta'`);
    res.json({ success: true, incidencias: r.rows, pendientes: n.rows[0].n });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Contador para el aviso del menu (barato, se puede pedir a menudo).
app.get('/api/admin/incidencias/pendientes', verifyToken, requireRealAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const n = await pool.query(`SELECT COUNT(*)::int AS n FROM incidencias WHERE estado <> 'resuelta'`);
    res.json({ success: true, pendientes: n.rows[0].n });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Responder / cambiar estado.
app.put('/api/admin/incidencias/:id', verifyToken, requireRealAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const sets: string[] = []; const vals: any[] = []; let i = 1;
    if (req.body?.estado && ['nueva', 'vista', 'resuelta'].includes(req.body.estado)) { sets.push(`estado=$${i++}`); vals.push(req.body.estado); }
    if (req.body?.respuesta !== undefined) {
      sets.push(`respuesta=$${i++}`); vals.push(String(req.body.respuesta).slice(0, 4000));
      sets.push(`respondida_at=NOW()`);
    }
    if (!sets.length) { res.status(400).json({ success: false, error: 'Nada que cambiar' }); return; }
    vals.push(Number(req.params.id));
    const r = await pool.query(`UPDATE incidencias SET ${sets.join(', ')} WHERE id=$${vals.length} RETURNING *`, vals);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.json({ success: true, incidencia: r.rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// Captura de una incidencia (sirve la imagen solo a quien puede verla).
app.get('/api/incidencias/:id/captura', verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const r = await pool.query('SELECT user_id, captura_path, capturas_paths FROM incidencias WHERE id=$1', [Number(req.params.id)]);
    if (!r.rows.length) { res.status(404).json({ success: false, error: 'Sin captura' }); return; }
    if (req.user?.role !== 'admin' && r.rows[0].user_id !== req.user?.id) { res.status(403).json({ success: false, error: 'No autorizado' }); return; }
    // ?n=1,2,3... para las capturas siguientes; sin ?n devuelve la primera (compatible
    // con los avisos antiguos, que solo tienen captura_path).
    const lista: string[] = Array.isArray(r.rows[0].capturas_paths) && r.rows[0].capturas_paths.length
      ? r.rows[0].capturas_paths
      : (r.rows[0].captura_path ? [r.rows[0].captura_path] : []);
    const n = Math.max(0, Number(req.query.n) || 0);
    if (!lista[n]) { res.status(404).json({ success: false, error: 'Sin captura' }); return; }
    const abs = path.join(UPLOADS_DIR, path.basename(lista[n]));
    if (!fs.existsSync(abs)) { res.status(404).json({ success: false, error: 'No encontrada' }); return; }
    res.sendFile(abs);
  } catch (e) { res.status(500).json({ success: false, error: (e as Error).message }); }
});

// ============================================================================
// FRONTEND FALLBACK (DEBE ser el último GET, después de todos los /api/*)
// Solo sirve index.html para rutas tipo "SPA" (sin extension o html).
// Para /api/* y /uploads/* responde 404 limpio en lugar de devolver HTML 200
// (eso confundia al navegador: al pedir una imagen huerfana recibia HTML
// y la mostraba como broken image).
// ============================================================================
app.get('*', (req, res) => {
  const url = req.path;
  if (url.startsWith('/api/') || url.startsWith('/uploads/')) {
    res.status(404).json({ success: false, error: 'Recurso no encontrado' });
    return;
  }
  // Si pide un archivo con extension reconocible (.css/.js/.png/etc) que no existe,
  // 404 en vez de devolver el HTML del SPA (que generaria errores raros).
  if (/\.[a-z0-9]{2,5}$/i.test(url) && !url.endsWith('.html')) {
    res.status(404).send('Not found');
    return;
  }
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

// ============================================================================
// ERROR HANDLER GLOBAL DE EXPRESS (debe ir DESPUES de todas las rutas)
// Si alguna ruta async lanza una excepcion no capturada, Express por defecto
// la silencia y deja la peticion colgada hasta timeout. Este middleware la
// captura, devuelve JSON limpio al cliente y loguea el stack completo.
// ============================================================================
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  console.error('[express-error]', req.method, req.path, '-', err?.message || err);
  if (err?.stack) console.error(err.stack);
  if (res.headersSent) return;
  res.status(500).json({
    success: false,
    error: 'Error interno del servidor',
    detail: process.env.NODE_ENV === 'production' ? undefined : String(err?.message || err)
  });
});

// ============================================================================
// PROCESS-LEVEL CRASH GUARDS
// uncaughtException: error sincrono no capturado en ningun try/catch.
// unhandledRejection: promise rechazada sin .catch().
// Estrategia: log detallado + exit(1). Railway re-arranca el contenedor
// automaticamente cuando el proceso sale con codigo distinto de 0. Esto es
// PREFERIBLE a seguir vivo en estado corrupto (puede tener memoria leakeada
// o pool roto). Recuperacion rapida (~3-5s) y consistente.
// ============================================================================
process.on('uncaughtException', (err) => {
  console.error('[FATAL uncaughtException]', err?.message, err?.stack,
    '| última petición:', _ultimaPeticion, '| memoria MB:', Math.round(process.memoryUsage().rss / 1048576));
  // Dar 1s a que los logs floten antes de salir
  setTimeout(() => process.exit(1), 1000).unref();
});

// unhandledRejection = casi siempre un .catch() olvidado en UNA petición. Antes
// se mataba el proceso: un fallo puntual de un usuario dejaba a TODOS los
// comerciales con Error 502. Ahora se registra con detalle (incluida la última
// petición atendida, para poder localizarlo) y solo se reinicia si se repite,
// que ahí sí huele a estado corrupto.
let _rechazos = 0;
process.on('unhandledRejection', (reason: any) => {
  _rechazos++;
  console.error(`[unhandledRejection #${_rechazos}]`, reason?.message || reason, reason?.stack,
    '| última petición:', _ultimaPeticion, '| memoria MB:', Math.round(process.memoryUsage().rss / 1048576));
  if (_rechazos >= 5) {
    console.error('[FATAL] 5 promesas rechazadas sin capturar: reiniciando por seguridad.');
    setTimeout(() => process.exit(1), 1000).unref();
  }
});
setInterval(() => { _rechazos = 0; }, 10 * 60 * 1000).unref();   // se olvida cada 10 min

// ============================================================================
// ARRANQUE + GRACEFUL SHUTDOWN
// ============================================================================
let server: import('http').Server | null = null;
let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] Recibido ${signal}, cerrando ordenadamente...`);
  // 1) Dejar de aceptar nuevas conexiones HTTP
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
    console.log('[shutdown] HTTP server cerrado');
  }
  // 2) Cerrar pool de PostgreSQL (espera queries en vuelo)
  try {
    await pool.end();
    console.log('[shutdown] Pool PG cerrado');
  } catch (e) {
    console.error('[shutdown] Error cerrando pool:', (e as Error).message);
  }
  console.log('[shutdown] Listo. Bye.');
  process.exit(0);
}

// Railway envia SIGTERM al redeployar; tambien manejamos SIGINT (Ctrl+C local)
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

initDB().then(() => {
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ CatalogPRO v2 escuchando en puerto ${PORT}`);
  });
  // Keep-alive timeout > 60s para no cortar peticiones largas (PDF, ZIP)
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  // v380 Etiquetas automaticas que se quedaron a medias por un reinicio.
  setTimeout(() => { void retomarColaEtiquetaAuto(); }, 20_000);
}).catch(e => {
  console.error('❌ Error fatal al arrancar - DETALLE COMPLETO:');
  console.error('  Tipo:', typeof e);
  console.error('  Error JSON:', JSON.stringify(e, Object.getOwnPropertyNames(e as object)));
  console.error('  toString:', String(e));
  if (e instanceof Error) {
    console.error('  Mensaje:', e.message);
    console.error('  Stack:', e.stack);
  }
  // Exit con codigo 1 -> Railway re-arranca el contenedor automaticamente
  process.exit(1);
});
