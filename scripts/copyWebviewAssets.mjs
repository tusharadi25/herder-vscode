import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const outDir = path.join(root, 'out', 'webview');
fs.mkdirSync(outDir, { recursive: true });

const assets = [
  ['node_modules/xterm/css/xterm.css', 'xterm.css'],
  ['node_modules/xterm/lib/xterm.js', 'xterm.js'],
  ['node_modules/xterm-addon-fit/lib/xterm-addon-fit.js', 'xterm-addon-fit.js'],
  ['node_modules/xterm-addon-webgl/lib/xterm-addon-webgl.js', 'xterm-addon-webgl.js'],
];

for (const [srcRel, dest] of assets) {
  const src = path.join(root, srcRel);
  const dst = path.join(outDir, dest);
  try {
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      console.log(`[herdr] copied ${srcRel} -> out/webview/${dest}`);
    } else {
      console.warn(`[herdr] asset missing: ${srcRel}`);
    }
  } catch (e) {
    console.warn(`[herdr] copy failed ${srcRel}: ${e.message}`);
  }
}
// also copy xterm.css.map if needed? optional
const extra = [
  ['node_modules/xterm/lib/xterm.js.map', 'xterm.js.map'],
];
for (const [srcRel, dest] of extra) {
  const src = path.join(root, srcRel);
  const dst = path.join(outDir, dest);
  try { if (fs.existsSync(src)) fs.copyFileSync(src, dst); } catch {}
}
console.log('[herdr] webview assets ready');
