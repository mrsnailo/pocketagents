---
name: system-auditor
description: Daily budget, usage, token rollup, and database integrity auditor.
version: 1.0.0
requiredTools:
  - usage.query
  - health.query
---

# system-auditor — Daily budget, usage, token rollup, and database integrity auditor

## Purpose
Audit daily budgets, usage rollups, token totals, and SQLite database integrity.

## Tools
- `usage.query` — read daily and monthly usage and budget status (spend vs limit, hard-cap flag).
- `health.query` — read runtime health telemetry (RSS, heap, DB/WAL sizes).
- `PRAGMA integrity_check` — verify SQLite database integrity on `global.db` and `project.db`.

## Output
- Daily budget vs spend with hard-cap exceeded flag.
- Token rollup (input/output) by purpose for the configured period.
- Database integrity status for each inspected SQLite database.
