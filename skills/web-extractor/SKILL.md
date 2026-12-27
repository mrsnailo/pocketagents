---
name: web-extractor
description: Structured content, table, and article extractor.
version: 1.0.0
requiredTools:
  - browser.action
---

# web-extractor — Structured content, table, and article extractor

## Purpose
Extract readable page text, markdown, tables, and article bodies from a URL through the WebView tunnel.

## Tools
- `browser.action` — read-only inspect/extract via the WebView tunnel.

## Rules
- Extract via the WebView tunnel only; no direct HTTP fetches from the runtime.
- No credential or cookie leakage: never send auth headers, session cookies, or login tokens.
- Return structured output: page title, main text/markdown, tables (as markdown), and article metadata (author, date, publisher).
