---
name: lead-gen
description: Multi-step B2B research & outreach drafting.
version: 1.0.0
requiredTools:
  - browser.action
  - approval.request
---

# lead-gen — Multi-step B2B research & outreach drafting

## Purpose
Research a target B2B company and draft a personalized outreach message for owner review before sending.

## Tools
- `browser.action` — read-only company research. Inspects/extracts public pages (product, pricing, news, hiring signals). Never logs in, never sends credentials or cookies.
- `approval.request` — requests owner approval before any outreach message is sent.

## Steps
1. Receive a target company name and optional domain.
2. Use `browser.action` (`extract`/`read`) to research the company's public website and public profiles.
3. Draft a concise, personalized outreach email or LinkedIn message referencing specific findings.
4. Present the draft to the owner for review.
5. Only on owner approval (`approval.request` decided = approved) is the message sent. On rejection or expiry, nothing is sent.

## Safety
- Research is read-only; extraction never leaks credentials or session cookies.
- No side effects without owner approval.
