#!/usr/bin/env node
/**
 * import-icons.mjs
 *
 * Converts vendored Material Symbols Rounded SVGs (weight 400, FILL 0 — the
 * style used by the approved prototype; `name-fill` entries are the FILL 1 variants
 * used for selected states) into Android vector drawables:
 *   scripts/icons.txt                                  -> drawable names
 *   scripts/vendor/material-symbols-svg-400/rounded/   -> SVG sources
 *   android/app/src/main/res/drawable/ms_<name>.xml    -> output drawables
 *
 * Run from the repository root:  node scripts/import-icons.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(repoRoot, "scripts", "icons.txt");
const vendorDir = path.join(repoRoot, "scripts", "vendor", "material-symbols-svg-400", "rounded");
const outDir = path.join(repoRoot, "android", "app", "src", "main", "res", "drawable");

const names = fs.readFileSync(manifestPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
if (new Set(names).size !== names.length) throw new Error("duplicate entries in icons.txt");

if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
// Update owned entries only; never delete unrelated drawables added by another phase.

for (const name of names) {
    const svgPath = path.join(vendorDir, `${name}.svg`);
    const svg = fs.readFileSync(svgPath, "utf8");
    const viewBox = svg.match(/viewBox="([^"]+)"/)?.[1];
    if (viewBox !== "0 -960 960 960") throw new Error(`${name}: unexpected viewBox ${viewBox}`);
    const paths = [...svg.matchAll(/<path\s+d="([^"]+)"/g)].map((m) => m[1]);
    if (paths.length === 0) throw new Error(`${name}: no path data found`);

    // Material Symbols use y=-960..0; Android vector viewports begin at y=0.
    // Translate the paths as a group so controls do not render outside the viewport.
    const body = paths
        .map((d) => `        <path android:fillColor="@android:color/white" android:pathData="${d}" />`)
        .join("\n");
    const xml =
`<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="960"
    android:viewportHeight="960"
    android:tint="?attr/colorControlNormal"
    tools:ignore="UnusedResources">
    <group android:translateY="960">
${body}
    </group>
</vector>
`;
    // "push_pin-fill" (FILL 1, for selected states) becomes ms_push_pin_fill.
    const out = `ms_${name.replace(/-fill$/, "_fill")}.xml`;
    fs.writeFileSync(path.join(outDir, out), xml);
    console.log(out);
}
console.log(`Imported ${names.length} icons.`);
