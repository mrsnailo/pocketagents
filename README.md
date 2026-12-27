# PocketAgents

PocketAgents is an on-phone multi-agent server for Android. Your agents live on your phone, work in the background, browse the web with a live view you can take over, use your files and GitHub repos, and ask before they change anything.

Bring your own model key. PocketAgents does not sell you tokens and does not need a cloud account to run.

## What it does

- Scheduled agents run in the background with the app closed, survive a reboot, and notify you when they reply. Changes that need approval arrive as a notification with Approve and Reject.
- Connections for Notion, Linear, Sentry, Stripe, Asana, GitHub, or any MCP address, signed in through the browser. Calendar and mail are built in, and adding events or sending mail always asks first.
- Files on the phone: browse project files, import from storage, export a project as a zip, attach files and photos, share links into a chat.
- See what a chat changed, then Keep, Save to GitHub, or Discard. A Worktrees screen lists every chat workspace.
- Browser agents with tabs, a live view, an agent cursor, and takeover when you want to sign in yourself. Agents get the session, never your password.
- Memory per project, long-chat compaction, backup and restore of the whole workspace to one file.
- Writing assist in any app: fix, improve, rephrase, shorten, or change tone, with Undo. Never on password, PIN, card, or code fields.
- A `pa` CLI for pairing, doctor checks, agent management, and workspace export from a computer.

## Install

Two paths, see [INSTALL.md](INSTALL.md) for the full guide.

Android dev build:

```bash
./scripts/doctor.sh --android
./scripts/install.sh
```

Cloud runtime with Docker:

```bash
./scripts/cloud-install.sh
```

The Docker path runs the Node runtime on loopback only, with zero inbound exposure by default.

## Security model

- Side effects ask first. Approvals are a core feature, not a setting you hunt for.
- Provider keys and passwords live in one store locked by the phone Keystore.
- Web, browser, and MCP output is labelled as untrusted before the agent reads it.
- Scheduled jobs never auto-approve silently. If nobody answers an approval, the change is refused.

## Honest limits

- PocketAgents is alpha software, version 0.11.0. Expect rough edges.
- Android battery rules vary by brand. Some phones kill background work aggressively, and you may need to exempt PocketAgents from battery optimization.
- You bring your own model provider key and pay that provider directly. Free models work for a first run, with their limits.
- Browser automation can break when sites change. The live view and takeover exist for exactly that moment.

## Roadmap and changelog

See [CHANGELOG.md](CHANGELOG.md) for what shipped in each release.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and please report security problems through [SECURITY.md](SECURITY.md), not public issues.

## License

MIT. See [LICENSE](LICENSE).
