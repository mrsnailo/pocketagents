# S11 — ToolHost backend and CLI execution boundary (P0)

**Status:** pending  
**Device:** Xiaomi Redmi Note 10S (M2101K7BG), Android 16 (API 36), arm64-v8a

## Goal
Compare bundled PRoot (targetSdk 35, Debian slim/Ubuntu 24.04), Termux RUN_COMMAND, and Shizuku. Select backend that enforces F36 capability boundary.

## Requirements to verify
- Allowlist enforcement (reject arbitrary paths/shell)
- Workspace-only access
- Env allowlist + secrets via secret port only
- Network policy
- Timeout/output caps
- Process-tree cancellation
- Approval gate
- 16KB page boot (separate test)
- Phantom-process/Doze behavior over 30 min
- RSS (<=250 MB peak)
- First command latency (<=2s)
- No orphans after kill
- Play exec-runtime position documented

## Plan
1. Survey available options on device (Termux installed? Shizuku available?)
2. Prototype test harness for each backend
3. Run test matrix with policy violations
4. Measure performance/stability
5. Select backend and document evidence

## Notes
- PRoot shares app UID, not a sandbox alone
- Must fail closed if no backend enforces boundary
- CLI routes execute in Phase 1 only if S11 passes
