// Regenerates the *.json snapshot fixtures from the *.html pages by running the real page script
// (android/app/src/main/assets/browser/pa-snapshot.js) in headless Chrome at a phone-sized viewport.
// Each fixture holds the snapshot before and after the page's `__mutate()` (what an action would do).
//   node runtime/test/fixtures/browser/generate.mjs [path/to/chrome]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const chrome = process.argv[2] ?? process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const script = readFileSync(join(here, '../../../../android/app/src/main/assets/browser/pa-snapshot.js'), 'utf8');
const work = mkdtempSync(join(process.env.PA_SCRATCH ?? tmpdir(), 'pa-fixtures-'));

try {
  for (const file of readdirSync(here).filter((f) => f.endsWith('.html'))) {
    const harness = `<script>
      window.addEventListener('load', function () {
        var snap = ${script};
        var out = { before: JSON.parse(snap({})), after: null };
        if (window.__mutate) { window.__mutate(); out.after = JSON.parse(snap({})); }
        var holder = document.createElement('script');
        holder.type = 'application/json';
        holder.id = '__out';
        holder.textContent = JSON.stringify(out).replace(/</g, '\\\\u003c');
        document.documentElement.appendChild(holder);
      });
    </script>`;
    const page = join(work, file);
    writeFileSync(page, readFileSync(join(here, file), 'utf8').replace('</body>', `${harness}</body>`));
    const dom = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--window-size=412,915', '--virtual-time-budget=2000', '--dump-dom', `file://${page}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /<script type="application\/json" id="__out">([\s\S]*?)<\/script>/.exec(dom);
    if (!match) throw new Error(`no snapshot came back for ${file}`);
    const out = JSON.parse(match[1]);
    // Stable output: the file URL and the time-based id differ per run.
    for (const snap of [out.before, out.after]) {
      if (!snap) continue;
      snap.url = `https://fixtures.example/${file.replace('.html', '')}`;
      snap.snapshotId = snap === out.before ? 's1' : 's2';
    }
    const text = JSON.stringify(out, null, 1).replaceAll(`file://${work}`, 'https://fixtures.example').replaceAll('file:///', 'https://fixtures.example/');
    writeFileSync(join(here, file.replace('.html', '.json')), `${text}\n`);
    console.error(`${file}: ${out.before.tree.length} nodes, ${out.before.elements.length} elements`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
