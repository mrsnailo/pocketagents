#!/usr/bin/env python3
"""
generate-branding-assets.py

Generates all Android app branding assets and production logo variants for PocketAgents:
  - SVGs: icon, round icon, mark, monochrome mark (in design/logo/)
  - High-res PNGs: 512x512 icon, round icon, mark (in design/logo/)
  - Android adaptive launcher vector drawables (foreground, background, monochrome)
  - Android adaptive launcher icon definition (ic_launcher.xml, ic_launcher_round.xml)
  - Android legacy launcher PNG mipmaps (mdpi, hdpi, xhdpi, xxhdpi, xxxhdpi)
  - Android 12+ Splash screen vector drawable (ic_splash_logo.xml)
  - Android notification status-bar monochrome vector drawable (ic_notification.xml)
  - In-app mark vector drawable (ic_pocketagents_mark.xml)
  - Android theme with splash screen styling (values/themes.xml)
"""

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DESIGN_LOGO_DIR = REPO_ROOT / "design" / "logo"
RES_DIR = REPO_ROOT / "android" / "app" / "src" / "main" / "res"
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

# Ensure output directories exist
DESIGN_LOGO_DIR.mkdir(parents=True, exist_ok=True)
(RES_DIR / "drawable").mkdir(parents=True, exist_ok=True)
(RES_DIR / "mipmap-anydpi-v26").mkdir(parents=True, exist_ok=True)
(RES_DIR / "values").mkdir(parents=True, exist_ok=True)

MIPMAP_DENSITIES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}

for density in MIPMAP_DENSITIES.keys():
    (RES_DIR / density).mkdir(parents=True, exist_ok=True)

# 1. Write clean SVG variants
SVG_ICON = """<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 96 96">
  <title>PocketAgents</title>
  <rect width="96" height="96" rx="22" fill="#17181C"/>
  <circle cx="48" cy="40" r="22" fill="#ECEAE4"/>
  <rect x="36.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 40 33)" fill="#14161A"/>
  <rect x="52.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 56 33)" fill="#14161A"/>
  <path d="M18 50a4 4 0 0 1 4-4H74a4 4 0 0 1 4 4V64a14 14 0 0 1-14 14H32a14 14 0 0 1-14-14Z" fill="#F2B544"/>
  <path d="M29 57H67" stroke="#1A1306" stroke-width="3" stroke-linecap="round" stroke-dasharray="0.1 7"/>
</svg>
"""

SVG_ICON_ROUND = """<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 96 96">
  <title>PocketAgents Round</title>
  <circle cx="48" cy="48" r="48" fill="#17181C"/>
  <circle cx="48" cy="40" r="22" fill="#ECEAE4"/>
  <rect x="36.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 40 33)" fill="#14161A"/>
  <rect x="52.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 56 33)" fill="#14161A"/>
  <path d="M18 50a4 4 0 0 1 4-4H74a4 4 0 0 1 4 4V64a14 14 0 0 1-14 14H32a14 14 0 0 1-14-14Z" fill="#F2B544"/>
  <path d="M29 57H67" stroke="#1A1306" stroke-width="3" stroke-linecap="round" stroke-dasharray="0.1 7"/>
</svg>
"""

SVG_MARK = """<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 96 96">
  <title>PocketAgents Mark</title>
  <circle cx="48" cy="40" r="22" fill="#ECEAE4"/>
  <rect x="36.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 40 33)" fill="#14161A"/>
  <rect x="52.5" y="25.5" width="7" height="15" rx="3.5" transform="rotate(8 56 33)" fill="#14161A"/>
  <path d="M18 50a4 4 0 0 1 4-4H74a4 4 0 0 1 4 4V64a14 14 0 0 1-14 14H32a14 14 0 0 1-14-14Z" fill="#F2B544"/>
  <path d="M29 57H67" stroke="#1A1306" stroke-width="3" stroke-linecap="round" stroke-dasharray="0.1 7"/>
</svg>
"""

SVG_MARK_MONO = """<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 96 96" fill="currentColor">
  <title>PocketAgents Mark (Mono)</title>
  <path fill-rule="evenodd" d="M26.21 43A22 22 0 1 1 69.79 43ZM44.02 29.53L42.91 37.45A3.5 3.5 0 0 1 35.98 36.47L37.09 28.55A3.5 3.5 0 0 1 44.02 29.53ZM60.02 29.53L58.91 37.45A3.5 3.5 0 0 1 51.98 36.47L53.09 28.55A3.5 3.5 0 0 1 60.02 29.53Z"/>
  <path d="M18 50a4 4 0 0 1 4-4H74a4 4 0 0 1 4 4V64a14 14 0 0 1-14 14H32a14 14 0 0 1-14-14Z"/>
</svg>
"""

(DESIGN_LOGO_DIR / "pocketagents-icon.svg").write_text(SVG_ICON)
(DESIGN_LOGO_DIR / "pocketagents-icon-round.svg").write_text(SVG_ICON_ROUND)
(DESIGN_LOGO_DIR / "pocketagents-mark.svg").write_text(SVG_MARK)
(DESIGN_LOGO_DIR / "pocketagents-mark-mono.svg").write_text(SVG_MARK_MONO)
print("Wrote SVGs to design/logo/")

# 2. Render 512x512 master PNGs
def render_svg_to_png(svg_path: Path, png_path: Path, size=512):
    cmd = [
        CHROME_BIN,
        "--headless=new",
        f"--screenshot={png_path}",
        f"--window-size={size},{size}",
        "--default-background-color=00000000",
        f"file://{svg_path.resolve()}",
    ]
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

icon_512 = DESIGN_LOGO_DIR / "pocketagents-icon-512.png"
icon_round_512 = DESIGN_LOGO_DIR / "pocketagents-icon-round-512.png"
mark_512 = DESIGN_LOGO_DIR / "pocketagents-mark-512.png"
mark_mono_512 = DESIGN_LOGO_DIR / "pocketagents-mark-mono-512.png"

render_svg_to_png(DESIGN_LOGO_DIR / "pocketagents-icon.svg", icon_512)
render_svg_to_png(DESIGN_LOGO_DIR / "pocketagents-icon-round.svg", icon_round_512)
render_svg_to_png(DESIGN_LOGO_DIR / "pocketagents-mark.svg", mark_512)
render_svg_to_png(DESIGN_LOGO_DIR / "pocketagents-mark-mono.svg", mark_mono_512)
print("Rendered 512x512 PNGs in design/logo/")

# 3. Generate Android Mipmaps using sips
def resize_png(src: Path, dst: Path, size: int):
    cmd = ["sips", "-z", str(size), str(size), str(src), "--out", str(dst)]
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

for density_folder, size in MIPMAP_DENSITIES.items():
    target_dir = RES_DIR / density_folder
    resize_png(icon_512, target_dir / "ic_launcher.png", size)
    resize_png(icon_round_512, target_dir / "ic_launcher_round.png", size)
    print(f"Generated {density_folder}/ic_launcher*.png ({size}x{size})")

# 4. Generate Android VectorDrawables and Adaptive Icon XMLs

# Background: 108dp solid obsidian #17181C
IC_LAUNCHER_BACKGROUND = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#17181C"
        android:pathData="M0,0h108v108h-108z" />
</vector>
"""

# Foreground: 108dp with mascot mark centered within 66dp safe zone (scale 0.9)
IC_LAUNCHER_FOREGROUND = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group
        android:scaleX="0.9"
        android:scaleY="0.9"
        android:pivotX="48"
        android:pivotY="48"
        android:translateX="6"
        android:translateY="6">
        <!-- Ceramic white head -->
        <path
            android:fillColor="#ECEAE4"
            android:pathData="M48,18A22,22 0 1,1 48,62A22,22 0 1,1 48,18Z" />
        <!-- Left eye -->
        <path
            android:fillColor="#14161A"
            android:pathData="M44.02,29.53L42.91,37.45A3.5,3.5 0 0,1 35.98,36.47L37.09,28.55A3.5,3.5 0 0,1 44.02,29.53Z" />
        <!-- Right eye -->
        <path
            android:fillColor="#14161A"
            android:pathData="M60.02,29.53L58.91,37.45A3.5,3.5 0 0,1 51.98,36.47L53.09,28.55A3.5,3.5 0 0,1 60.02,29.53Z" />
        <!-- Amber gold pocket -->
        <path
            android:fillColor="#F2B544"
            android:pathData="M18,50a4,4 0 0,1 4,-4H74a4,4 0 0,1 4,4V64a14,14 0 0,1 -14,14H32a14,14 0 0,1 -14,-14Z" />
        <!-- Pocket stitches -->
        <path
            android:strokeColor="#1A1306"
            android:strokeWidth="3"
            android:strokeLineCap="round"
            android:pathData="M29.05,57h0.1M36.15,57h0.1M43.25,57h0.1M50.35,57h0.1M57.45,57h0.1M64.55,57h0.1" />
    </group>
</vector>
"""

# Monochrome: For Android 13+ Material You themed icons
IC_LAUNCHER_MONOCHROME = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group
        android:scaleX="0.9"
        android:scaleY="0.9"
        android:pivotX="48"
        android:pivotY="48"
        android:translateX="6"
        android:translateY="6">
        <!-- Head silhouette with eyes punched out -->
        <path
            android:fillColor="#FFFFFFFF"
            android:fillType="evenOdd"
            android:pathData="M26.21,43A22,22 0 1,1 69.79,43ZM44.02,29.53L42.91,37.45A3.5,3.5 0 0,1 35.98,36.47L37.09,28.55A3.5,3.5 0 0,1 44.02,29.53ZM60.02,29.53L58.91,37.45A3.5,3.5 0 0,1 51.98,36.47L53.09,28.55A3.5,3.5 0 0,1 60.02,29.53Z" />
        <!-- Pocket -->
        <path
            android:fillColor="#FFFFFFFF"
            android:pathData="M18,50a4,4 0 0,1 4,-4H74a4,4 0 0,1 4,4V64a14,14 0 0,1 -14,14H32a14,14 0 0,1 -14,-14Z" />
    </group>
</vector>
"""

# Adaptive icon definition
ADAPTIVE_ICON_XML = """<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
"""

# Notification status bar icon (24dp white silhouette vector)
IC_NOTIFICATION = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="96"
    android:viewportHeight="96">
    <path
        android:fillColor="#FFFFFFFF"
        android:fillType="evenOdd"
        android:pathData="M26.21,43A22,22 0 1,1 69.79,43ZM44.02,29.53L42.91,37.45A3.5,3.5 0 0,1 35.98,36.47L37.09,28.55A3.5,3.5 0 0,1 44.02,29.53ZM60.02,29.53L58.91,37.45A3.5,3.5 0 0,1 51.98,36.47L53.09,28.55A3.5,3.5 0 0,1 60.02,29.53Z" />
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M18,50a4,4 0 0,1 4,-4H74a4,4 0 0,1 4,4V64a14,14 0 0,1 -14,14H32a14,14 0 0,1 -14,-14Z" />
</vector>
"""

# In-app standalone mark (96dp full color vector)
IC_POCKETAGENTS_MARK = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="96dp"
    android:height="96dp"
    android:viewportWidth="96"
    android:viewportHeight="96">
    <!-- Ceramic white head -->
    <path
        android:fillColor="#ECEAE4"
        android:pathData="M48,18A22,22 0 1,1 48,62A22,22 0 1,1 48,18Z" />
    <!-- Left eye -->
    <path
        android:fillColor="#14161A"
        android:pathData="M44.02,29.53L42.91,37.45A3.5,3.5 0 0,1 35.98,36.47L37.09,28.55A3.5,3.5 0 0,1 44.02,29.53Z" />
    <!-- Right eye -->
    <path
        android:fillColor="#14161A"
        android:pathData="M60.02,29.53L58.91,37.45A3.5,3.5 0 0,1 51.98,36.47L53.09,28.55A3.5,3.5 0 0,1 60.02,29.53Z" />
    <!-- Amber gold pocket -->
    <path
        android:fillColor="#F2B544"
        android:pathData="M18,50a4,4 0 0,1 4,-4H74a4,4 0 0,1 4,4V64a14,14 0 0,1 -14,14H32a14,14 0 0,1 -14,-14Z" />
    <!-- Pocket stitches -->
    <path
        android:strokeColor="#1A1306"
        android:strokeWidth="3"
        android:strokeLineCap="round"
        android:pathData="M29.05,57h0.1M36.15,57h0.1M43.25,57h0.1M50.35,57h0.1M57.45,57h0.1M64.55,57h0.1" />
</vector>
"""

# Android 12+ Splash screen logo (288dp viewport, centered mascot mark ~156dp tall)
IC_SPLASH_LOGO = """<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="288dp"
    android:height="288dp"
    android:viewportWidth="288"
    android:viewportHeight="288">
    <group
        android:scaleX="2.6"
        android:scaleY="2.6"
        android:pivotX="48"
        android:pivotY="48"
        android:translateX="96"
        android:translateY="96">
        <!-- Ceramic white head -->
        <path
            android:fillColor="#ECEAE4"
            android:pathData="M48,18A22,22 0 1,1 48,62A22,22 0 1,1 48,18Z" />
        <!-- Left eye -->
        <path
            android:fillColor="#14161A"
            android:pathData="M44.02,29.53L42.91,37.45A3.5,3.5 0 0,1 35.98,36.47L37.09,28.55A3.5,3.5 0 0,1 44.02,29.53Z" />
        <!-- Right eye -->
        <path
            android:fillColor="#14161A"
            android:pathData="M60.02,29.53L58.91,37.45A3.5,3.5 0 0,1 51.98,36.47L53.09,28.55A3.5,3.5 0 0,1 60.02,29.53Z" />
        <!-- Amber gold pocket -->
        <path
            android:fillColor="#F2B544"
            android:pathData="M18,50a4,4 0 0,1 4,-4H74a4,4 0 0,1 4,4V64a14,14 0 0,1 -14,14H32a14,14 0 0,1 -14,-14Z" />
        <!-- Pocket stitches -->
        <path
            android:strokeColor="#1A1306"
            android:strokeWidth="3"
            android:strokeLineCap="round"
            android:pathData="M29.05,57h0.1M36.15,57h0.1M43.25,57h0.1M50.35,57h0.1M57.45,57h0.1M64.55,57h0.1" />
    </group>
</vector>
"""

(RES_DIR / "drawable" / "ic_launcher_background.xml").write_text(IC_LAUNCHER_BACKGROUND)
(RES_DIR / "drawable" / "ic_launcher_foreground.xml").write_text(IC_LAUNCHER_FOREGROUND)
(RES_DIR / "drawable" / "ic_launcher_monochrome.xml").write_text(IC_LAUNCHER_MONOCHROME)
(RES_DIR / "drawable" / "ic_notification.xml").write_text(IC_NOTIFICATION)
(RES_DIR / "drawable" / "ic_pocketagents_mark.xml").write_text(IC_POCKETAGENTS_MARK)
(RES_DIR / "drawable" / "ic_splash_logo.xml").write_text(IC_SPLASH_LOGO)
(RES_DIR / "mipmap-anydpi-v26" / "ic_launcher.xml").write_text(ADAPTIVE_ICON_XML)
(RES_DIR / "mipmap-anydpi-v26" / "ic_launcher_round.xml").write_text(ADAPTIVE_ICON_XML)

# 5. App Theme with Splash Screen Styling
THEMES_XML = """<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.PocketAgents" parent="Theme.Material3.DayNight.NoActionBar">
        <!-- Android 12+ Splash Screen -->
        <item name="android:windowSplashScreenBackground">#17181C</item>
        <item name="android:windowSplashScreenAnimatedIcon">@drawable/ic_splash_logo</item>
        <item name="android:windowSplashScreenIconBackgroundColor">#17181C</item>
    </style>
</resources>
"""
(RES_DIR / "values" / "themes.xml").write_text(THEMES_XML)

print("Successfully generated all branding assets, mipmaps, and XML drawables!")
