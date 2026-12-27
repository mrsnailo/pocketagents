# S01 — Pinned Node.js for Mobile Apps hello-world

**Status:** pending (hardware/device runtime not yet available)  
**Device:** Xiaomi Redmi Note 10S (M2101K7BG), Android 16 (API 36), arm64-v8a, 5.6GB RAM  
**Page size:** 4096 (4KB)

## Goal
Prove the pinned prebuilt Node.js for Mobile Apps release runs on the reference Redmi Note 10S.

## Required artifacts
- Pinned prebuilt release from maintained fork (gmaclennan/nodejs-mobile / nodejs-mobile org / digidem fork), Node 24, arm64
- Published checksum and signature for verification
- Hello-world test bundle

## Plan
1. Identify correct fork/release (Node 24.x) with arm64 prebuilt for Android
2. Download and verify checksum/signature
3. Build minimal test APK/harness using the fork, or run via test harness
4. Install on device (adb), run hello-world, capture `process.version`, logs
5. Record artifact hash, device metadata, timings

## Evidence to collect
- Release URL, version/tag, artifact filename/hash
- Checksum verification output
- Signature verification output (if available)
- Device props (model, build, Android version, ABI, RAM)
- `process.version` output
- Logcat output
- Startup timing

## Current state
- Device connected via wireless adb (authorized)
- No nodejs-mobile runtime artifacts found on dev machine
- System Node.js v24.7.0 available on dev machine for harness building
- No spikes/* dirs existed; created now
