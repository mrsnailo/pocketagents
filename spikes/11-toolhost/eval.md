# S11 — ToolHost backend evaluation

## Options
1. Bundled PRoot (targetSdk 35, Debian slim/Ubuntu 24.04 base) — in-app bundle, GPL-2.0, not a strong isolation boundary (same app UID), UX best
2. Termux RUN_COMMAND — separate UID (safer), but requires Termux app, API integration
3. Shizuku — privileged API, requires Shizuku setup, different model

## Current state (device)
- Termux installed (com.termux), Node v26.4.0 in Termux
- Shizuku: not installed
- PRoot: not installed/bundled
- Root available via su? (tested earlier with su -c)

## Policy requirements
- Allowlists (commands/paths)
- Workspace-only filesystem access
- Env allowlist + secrets via secret port only
- Network policy
- Time/output caps
- Process-tree cancellation
- Approval gate
- No orphans after kill
- 16KB page compatibility
- Doze/phantom-process resilience
- RSS ≤250 MB, first command ≤2s

## Evaluation plan
- Test each available option against policy requirements
- Document enforcement capabilities and gaps
- Recommend backend with evidence

## Findings (updated)
- Termux installed with Node v26.4.0, tools available in Termux environment
- Shizuku not installed
- PRoot not installed/bundled
- For CLI execution in Phase 1, need policy-enforcing adapter per S11 requirements
- Recommendation pending full testing of all three backends
