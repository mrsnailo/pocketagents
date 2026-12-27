#!/usr/bin/env node
/**
 * gen-color-schemes.mjs
 *
 * Extracts the generated Material 3 accent schemes (SCHEMES) embedded in the
 * approved interactive prototype and emits:
 *   - design/color-schemes.json  (canonical JSON, for diffing/round-trips)
 *   - android/app/src/main/java/com/pocketagents/ui/theme/AccentSchemes.kt
 *
 * Source of truth: design/PocketAgents — Mobile UI Prototype.html
 * Run from the repository root:  node scripts/gen-color-schemes.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const prototypePath = path.join(repoRoot, "design", "PocketAgents — Mobile UI Prototype.html");
const jsonOutPath = path.join(repoRoot, "design", "color-schemes.json");
const kotlinOutPath = path.join(repoRoot, "android", "app", "src", "main", "java", "com", "pocketagents", "ui", "theme", "AccentSchemes.kt");

const html = fs.readFileSync(prototypePath, "utf8");
const match = html.match(/const SCHEMES = (\{.*?\});/s);
if (!match) {
  console.error("SCHEMES block not found in prototype");
  process.exit(1);
}
const schemes = JSON.parse(match[1]);

const REQUIRED_ACCENTS = ["spruce", "ocean", "moss", "rose", "iris", "slate"];
for (const accent of REQUIRED_ACCENTS) {
  if (!schemes[accent]) throw new Error(`missing accent: ${accent}`);
  for (const mode of ["light", "dark"]) {
    const t = schemes[accent][mode];
    for (const key of ["primary", "on-primary", "primary-container", "on-primary-container",
      "secondary", "on-secondary", "secondary-container", "on-secondary-container",
      "tertiary", "on-tertiary", "tertiary-container", "on-tertiary-container",
      "error", "on-error", "error-container", "on-error-container",
      "surface", "on-surface", "on-surface-variant",
      "surface-container-lowest", "surface-container-low", "surface-container",
      "surface-container-high", "surface-container-highest",
      "surface-dim", "surface-bright", "outline", "outline-variant",
      "inverse-surface", "inverse-on-surface", "inverse-primary",
      "ask", "on-ask", "ask-container", "on-ask-container"]) {
      if (!/^#[0-9a-fA-F]{6}$/.test(t[key] ?? "")) {
        throw new Error(`${accent}/${mode}/${key} is not a #rrggbb token`);
      }
    }
  }
}

fs.writeFileSync(jsonOutPath, JSON.stringify(schemes, null, 2) + "\n");

const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const colorRef = (accent, mode, k) => `Color(0xFF${schemes[accent][mode][k].slice(1).toUpperCase()})`;

const SLOTS = [
  "primary", "on-primary",
  "primary-container", "on-primary-container",
  "secondary", "on-secondary",
  "secondary-container", "on-secondary-container",
  "tertiary", "on-tertiary",
  "tertiary-container", "on-tertiary-container",
  "error", "on-error",
  "error-container", "on-error-container",
  "surface", "on-surface", "on-surface-variant",
  "surface-container-lowest", "surface-container-low",
  "surface-container", "surface-container-high", "surface-container-highest",
  "surface-dim", "surface-bright",
  "outline", "outline-variant",
  "inverse-surface", "inverse-on-surface", "inverse-primary",
];

const schemeKind = (mode) => (mode === "dark" ? "darkColorScheme(" : "lightColorScheme(");

let out = "";
out += "package com.pocketagents.ui.theme\n\n";
out += "import androidx.compose.material3.ColorScheme\n";
out += "import androidx.compose.material3.darkColorScheme\n";
out += "import androidx.compose.material3.lightColorScheme\n";
out += "import androidx.compose.ui.graphics.Color\n\n";
out += "data class PaAskTokens(\n    val ask: Color,\n    val onAsk: Color,\n    val askContainer: Color,\n    val onAskContainer: Color,\n)\n\n";
out += "data class PaAccentColors(\n    val seed: Color,\n    val dark: ColorScheme,\n    val light: ColorScheme,\n    val askDark: PaAskTokens,\n    val askLight: PaAskTokens,\n)\n\n";

for (const [accent, def] of Object.entries(schemes)) {
  out += `private fun ${accent}Seed() = Color(0xFF${def.seed.slice(1).toUpperCase()})\n`;
}
out += "\n";

for (const [accent, def] of Object.entries(schemes)) {
  for (const mode of ["dark", "light"]) {
    out += `private fun ${accent}${mode[0].toUpperCase() + mode.slice(1)}(): ColorScheme = ${schemeKind(mode)}\n`;
    for (const slot of SLOTS) {
      out += `    ${camel(slot)} = ${colorRef(accent, mode, slot)},\n`;
    }
    out += ")\n\n";
  }
  for (const mode of ["dark", "light"]) {
    const t = def[mode];
    out += `private fun ${accent}Ask${mode === "dark" ? "Dark" : "Light"}() = PaAskTokens(\n`;
    out += `    ask = Color(0xFF${t.ask.slice(1).toUpperCase()}),\n`;
    out += `    onAsk = Color(0xFF${t["on-ask"].slice(1).toUpperCase()}),\n`;
    out += `    askContainer = Color(0xFF${t["ask-container"].slice(1).toUpperCase()}),\n`;
    out += `    onAskContainer = Color(0xFF${t["on-ask-container"].slice(1).toUpperCase()}),\n`;
    out += ")\n\n";
  }
}

out += "val PaAccentSchemes: Map<String, PaAccentColors> = mapOf(\n";
for (const accent of Object.keys(schemes)) {
  out += `    "${accent}" to PaAccentColors(\n`;
  out += `        seed = ${accent}Seed(),\n`;
  out += `        dark = ${accent}Dark(),\n`;
  out += `        light = ${accent}Light(),\n`;
  out += `        askDark = ${accent}AskDark(),\n`;
  out += `        askLight = ${accent}AskLight(),\n`;
  out += "    ),\n";
}
out += ")\n";

fs.writeFileSync(kotlinOutPath, out);
console.log(`Wrote ${jsonOutPath} and ${kotlinOutPath} (${Object.keys(schemes).length} accents)`);
