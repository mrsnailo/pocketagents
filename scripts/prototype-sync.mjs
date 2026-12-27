import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCHEMES_PATH = path.join(ROOT, 'design', 'color-schemes.json');
const PROTO_PATH = path.join(ROOT, 'design', 'PocketAgents — Mobile UI Prototype.html');

// ---------- color normalization ----------

const HEX6 = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/;
const HEX3 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/;
const RGB = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+)?\s*\)/i;

function clamp(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function hex(n) {
  return clamp(n).toString(16).padStart(2, '0');
}

function normalize(color) {
  if (typeof color !== 'string') return null;
  const c = color.trim().toLowerCase();

  const m3 = c.match(HEX3);
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`;

  const m6 = c.match(HEX6);
  if (m6) return `#${m6[1]}${m6[2]}${m6[3]}`;

  const mr = c.match(RGB);
  if (mr) return `#${hex(Number(mr[1]))}${hex(Number(mr[2]))}${hex(Number(mr[3]))}`;

  return c;
}

// ---------- extract colors from CSS text ----------

const COLOR_TOKEN = /#(?:[0-9a-fA-F]{3}){1,2}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*[\d.]+)?\s*\)/gi;
const CUSTOM_PROP = /--([a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g;

function extractColorsFromCss(cssText) {
  const colors = new Set();
  let match;
  while ((match = COLOR_TOKEN.exec(cssText)) !== null) {
    const n = normalize(match[0]);
    if (n) colors.add(n);
  }
  return colors;
}

function extractCustomProperties(cssText) {
  const vars = new Map();
  let match;
  while ((match = CUSTOM_PROP.exec(cssText)) !== null) {
    const name = match[1].trim();
    const value = match[2].trim();
    const norm = normalize(value);
    if (norm) vars.set(name, norm);
  }
  return vars;
}

// ---------- extract <style> blocks ----------

function extractStyleBlocks(html) {
  const blocks = [];
  const styleRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = styleRegex.exec(html)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

// ---------- inline style attributes ----------

function extractInlineStyles(html) {
  const styles = [];
  const attrRegex = /style\s*=\s*["']([^"']*)["']/gi;
  let match;
  while ((match = attrRegex.exec(html)) !== null) {
    styles.push(match[1]);
  }
  return styles;
}

// ---------- resolve var(--name) ----------

function resolveColor(color, customProps) {
  if (!color) return null;
  const m = color.match(/^var\((--[a-zA-Z0-9_-]+)\)$/);
  if (m) return customProps.get(m[1]) ?? null;
  return color;
}

// ---------- main ----------

function prototypeSync() {
  // Read schemes JSON
  if (!fs.existsSync(SCHEMES_PATH)) {
    console.error(`ERROR: ${SCHEMES_PATH} not found`);
    process.exit(1);
  }
  const schemes = JSON.parse(fs.readFileSync(SCHEMES_PATH, 'utf8'));

  // Read prototype HTML
  if (!fs.existsSync(PROTO_PATH)) {
    console.error(`ERROR: ${PROTO_PATH} not found`);
    process.exit(1);
  }
  const html = fs.readFileSync(PROTO_PATH, 'utf8');

  // Extract all CSS from <style> blocks
  const styleBlocks = extractStyleBlocks(html);
  const allCss = styleBlocks.join('\n');

  const customProps = extractCustomProperties(allCss);
  const cssColors = extractColorsFromCss(allCss);

  // Inline style attributes
  const inlineStyles = extractInlineStyles(html);
  const inlineColors = new Set();
  for (const style of inlineStyles) {
    for (const c of extractColorsFromCss(style)) inlineColors.add(c);
  }

  const htmlColors = new Set([...cssColors, ...inlineColors]);

  // Build expected color map from JSON
  const expected = new Map();

  for (const [schemeName, scheme] of Object.entries(schemes)) {
    if (scheme.seed) {
      const resolved = resolveColor(scheme.seed, customProps);
      if (resolved) expected.set(`${schemeName}.seed`, normalize(resolved));
    }
    for (const mode of ['light', 'dark']) {
      const mobj = scheme[mode];
      if (!mobj) continue;
      for (const [role, value] of Object.entries(mobj)) {
        const resolved = resolveColor(value, customProps);
        if (resolved) expected.set(`${schemeName}.${mode}.${role}`, normalize(resolved));
      }
    }
  }

  // Compare
  let matched = 0;
  let missing = 0;
  let mismatched = 0;

  for (const [key, expectedColor] of expected) {
    if (htmlColors.has(expectedColor)) {
      matched++;
    } else {
      const near = [...htmlColors].find((c) => {
        const m1 = expectedColor.match(HEX6);
        const m2 = c.match(HEX6);
        if (!m1 || !m2) return false;
        return (
          Math.abs(parseInt(m1[1], 16) - parseInt(m2[1], 16)) <= 1 &&
          Math.abs(parseInt(m1[2], 16) - parseInt(m2[2], 16)) <= 1 &&
          Math.abs(parseInt(m1[3], 16) - parseInt(m2[3], 16)) <= 1
        );
      });
      if (near) {
        mismatched++;
        console.log(`  DIFF ${key} = expected ${expectedColor}, found ${near}`);
      } else {
        missing++;
        console.log(`  MISS ${key} = ${expectedColor} (not found in prototype)`);
      }
    }
  }

  const failures = missing + mismatched;
  console.log(
    `Prototype color sync — ${matched} matched, ${missing} missing, ${mismatched} mismatched (${expected.size} total expected)`
  );

  const expectedSet = new Set([...expected.values()]);
  const extra = [...htmlColors].filter((c) => !expectedSet.has(c));
  if (extra.length > 0) {
    console.log(`\n  ${extra.length} extra colors in prototype not in color-schemes.json:`);
    for (const c of [...extra].sort()) console.log(`    + ${c}`);
  }

  if (failures > 0) {
    console.error(`\nSYNC FAILED: ${failures} color discrepancy(s).`);
    process.exit(1);
  }
  console.log('\nSYNC OK: all scheme colors match the prototype.');
}

prototypeSync();