// Comprueba que APP_VERSION (app.js) y CACHE_VERSION (sw.js) llevan el mismo número vNNN.
// Si no coinciden, la app compara las dos al abrirse y pide «Actualizar» en bucle sin fin
// (pasó el 9-dic-2026: sw.js v362 y app.js v360). Se ejecuta en el build: si fallan, no se despliega.
const fs = require('fs');
const path = require('path');
const pub = path.join(__dirname, '..', 'src', 'public');
const app = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
const a = (app.match(/const APP_VERSION = '(v\d+)/) || [])[1];
const s = (sw.match(/cpv2-shell-(v\d+)/) || [])[1];
if (!a || !s || a !== s) {
  console.error(`\n❌ Versiones distintas: app.js=${a} · sw.js=${s}. Súbelas a la vez o la app pedirá actualizar en bucle.\n`);
  process.exit(1);
}
console.log(`✔ Versión coherente: ${a}`);
