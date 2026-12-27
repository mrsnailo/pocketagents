# Workspace backup: export and import — spec (proposed)

Status: B1–B4 built (PR #65); B5 (git history) not approved, history stays out of v1. Owner asked for it on 2026-11-11 ("full workspace import and export option via settings").

One file holds a whole PocketAgents workspace, or the parts of it the user picks. Users make it in **Settings › Backup & restore** or with `pa workspace export`, and restore it the same two ways. It covers moving to a new phone, a backup before a reset, and handing a setup (agents, model groups, skills) to someone else.

Already shipped and reused here: `pa project import|export` (#60). It copies one project's files, uses the chunked `projects.files.*` frames, and applies the safe-path rules in `runtime/src/projects/files.ts`.

## Goals

- Back up everything that took the user effort to set up, so a fresh install can get it back.
- Let the user choose what goes in, and show the size before writing.
- Keep keys out of the file unless the user turns them on and sets a passphrase. A keyless file is safe to share.
- Treat an imported file as untrusted. Validate the whole file before writing anything. A file from someone else must not be able to run code, reach new servers or skip approvals without the user's say.
- Use one format and one runtime code path for both Settings and `pa`.

## Non-goals (v1)

- Automatic or scheduled backups, cloud sync, and backups between devices over the network. The user moves the file.
- Usage history, the audit log, run records, link previews, browser tasks and caches.
- Device-bound identity: Admin Gateway TLS key, paired `pa` devices, GitHub/git sign-ins, Android system grants (Accessibility, notifications, battery). After a restore the app lists what to redo.

## What a workspace contains

| Section | Source today | In v1 | Default |
|---|---|---|---|
| Agents | `agents` (+ `agent_skills`, `agent_mcp`, avatar in `config_json`) | yes | on |
| Model groups and app settings | `app_config` (model groups, `assist.model`, retention, quiet hours…) | yes | on |
| Providers (no keys) | `providers` (enabled, custom base URLs, model lists) | yes | on |
| Skills | `skills` + latest `skill_versions` snapshot | yes | on |
| MCP servers (no secrets) | `mcp_servers` | yes | on |
| Budgets | `budgets` | yes | on |
| Projects | `projects` row + workspace files (`<DATA_DIR>/workspaces/<id>/repo`) | yes | on |
| Project git history | `.git` of each workspace | yes, as a git bundle | off |
| Schedules | `schedules` (project db) | yes | on |
| Chats | `sessions`, `messages`, `tool_results`, `handoffs` | yes | off |
| Memory | `notes` (embeddings are rebuilt, never copied) | yes | off |
| App preferences | Android prefs: theme/accent (`pa_theme`), chat and memory prefs, writing-assist prefs (minus per-app history) | yes | on |
| Keys | Provider keys (Android `provider-keys`), runtime secrets (`secrets`: search keys, MCP secrets) | yes, passphrase-encrypted | off |
| Approvals and pre-authorisations | `approvals`, `preauthorizations` | **never** | — |
| Usage, audit, runs, router state, link cache | various | no | — |
| Git credentials, gateway identity, paired devices | Keystore / supervisor | **never** | — |

On the import preview, the user can switch each "on" section off. Projects and agents can be picked one by one.

## File format

A ZIP named `pocketagents-backup-YYYY-MM-DD.zip` (MIME `application/zip`) so it opens and shares like any file. Entries use STORE or DEFLATE only.

```
manifest.json
data/agents.jsonl
data/model-groups.json           # and the rest of app_config, one object
data/providers.jsonl
data/skills.jsonl                # skill row + latest version content
data/mcp-servers.jsonl
data/budgets.jsonl
data/projects.jsonl
data/schedules.jsonl
data/chats/<projectId>.jsonl     # one line per session, messages and tool results nested
data/memory/<projectId>.jsonl
data/app-prefs.json              # Android-side preferences
projects/<projectId>/files/...   # working tree, same exclusions as `pa project export`
projects/<projectId>/history.bundle   # only when git history is on
secrets.enc                      # only when keys are on
```

The data is JSONL, not a copy of the SQLite files. A filtered export, a merge with new ids and a skipped section are each one pass over plain records. The schemas can change without breaking old backups because an upgrader runs on records. A raw DB copy would also drag device-bound blobs along: runtime secrets are encrypted with a key from `RUNTIME_KEY`/`BRIDGE_TOKEN`, which a new install doesn't have.

`manifest.json`:

```json
{
  "format": "pocketagents.workspace",
  "formatVersion": 1,
  "appVersion": "0.9.0",
  "createdAt": "2026-11-11T10:00:00Z",
  "schema": { "global": 12, "project": 3 },
  "sections": { "agents": { "count": 5 }, "projects": { "count": 2, "bytes": 18234112 }, "...": {} },
  "secrets": { "present": true, "kdf": "scrypt", "count": 4 },
  "entries": { "data/agents.jsonl": "sha256:…", "...": "…" }
}
```

- `formatVersion` newer than the app supports: refuse with "Made by a newer PocketAgents (x.y). Update the app to import it."
- Older `formatVersion` or `schema`: run the record upgraders, one step per version, then import.
- Every entry must be listed in `entries` with a matching SHA-256. Anything unlisted, missing or mismatched rejects the whole file. The checksums catch damage; they don't prove who made the file.

### Keys (`secrets.enc`)

Only written when the user turns on **Include keys** and types a passphrase twice (at least 10 characters, with a strength hint).

- KDF: scrypt, N = 2^17, r = 8, p = 1, 16-byte random salt. Node and the JVM both have it, so no new dependency.
- Cipher: AES-256-GCM, 12-byte random IV. The AAD is the SHA-256 of `manifest.json` minus its `entries` field, so `secrets.enc` can't be moved into a different backup.
- Plaintext: `{ "providers": { "openrouter": "…" }, "runtime": { "brave_api_key": "…", "mcp:<serverId>:<name>": "…" } }`.
- The plaintext exists only in memory during export and import. It isn't logged or written to disk, and never crosses the gateway: `pa` sends the passphrase and the phone decrypts.
- A wrong passphrase gives "Passphrase does not match", with no partial import of keys. The user can import everything else without the keys.

## Architecture

The runtime (`:agent`) owns the format, validation and all database and file writes. Android owns the file picker, Android-side preferences and the Keystore-backed provider keys. One new runtime module, `runtime/src/backup/`:

- `export.ts`: collect sections, then stream a ZIP into a staging file under the app cache (never the whole workspace in memory).
- `inspect.ts`: open the ZIP, check the limits and checksums, read the manifest and counts, return a preview. Writes nothing.
- `import.ts`: apply a previewed file in merge or replace mode.
- `upgrade.ts`: record upgraders per `formatVersion`/schema step.

Bridge frames (loopback bridge; the gateway allowlist adds them under `admin:config`, plus `admin:secrets` whenever keys are involved):

| Frame | Reply | Notes |
|---|---|---|
| `workspace.backup.estimate` `{sections, projectIds?}` | `.estimated` `{bytes per section}` | Before export |
| `workspace.export` `{sections, projectIds?, agentIds?, withKeys, passphrase?, appPrefs, providerKeys?}` | progress `workspace.export.progress`, then `.exported` `{stagingPath, bytes, sha256}` | Android passes its preferences, and the provider keys only when `withKeys` |
| `workspace.import.inspect` `{stagingPath}` | `.inspected` `{manifest, preview, warnings}` | Validates; no writes |
| `workspace.import.apply` `{stagingPath, mode, sections, projectIds?, agentIds?, targetProjectId?, passphrase?}` | progress, then `.applied` `{summary, appPrefs, providerKeys?, todo[]}` | Android saves the returned prefs and keys |
| `workspace.backup.cancel` | `.cancelled` | Deletes staging and partial output |

Android copies between the user's chosen URI (`ACTION_CREATE_DOCUMENT` / `ACTION_OPEN_DOCUMENT`) and the cache staging file through `ContentResolver` streams. This needs no storage permission and no new Activity. `pa` uploads and downloads the staging file through chunked frames, like `projects.files.put/get`.

## Import rules

### Validation (before any write)

- ZIP limits: at most 200,000 entries; 4 GB uncompressed in total and 1 GB per entry, with a compression ratio cap (zip bombs). Paths must be relative with no `..`, absolute paths, drive letters, backslashes, NUL or duplicates. Symlinks and special files are refused.
- JSONL: one record per line, at most 8 MB per line. Every record is validated against the schema for its section. Unknown fields are rejected (same rule as config saves, AGENTS.md). Ids and references must resolve inside the file.
- File paths under `projects/` go through the same rules as `projects/files.ts`. That covers safe names, no writes into `.git`, a hard-link check, and the free-space reserve. Free space is checked against the uncompressed total before starting.

### Merge (default)

- Adds what is new; never deletes or changes existing items, except settings the user ticks on the preview.
- Name or id clash for agents, projects, skills, MCP servers and model groups: the import gets a new id and a suffixed name ("Research Scout (2)"). Every reference in the import is remapped: `agent_skills`, `agent_mcp`, budgets' `scope_id`, schedules, sessions, handoffs, and model-group refs in agent config.
- An agent picked without its project goes into the `targetProjectId` the user chose on the preview (default: the active project).
- `app_config` keys and app prefs: keep the current value unless the user ticks "Use settings from the backup".

### Replace

- First write an automatic backup of the current workspace (everything, no keys) to app storage. Keep the last one, and show "Undo restore" in Settings › Backup & restore for 7 days.
- Stop the scheduler and refuse while a run is active ("Finish or stop running agents first").
- Database rows: one transaction per DB (global, then project). If anything fails, roll back and restore the automatic backup.
- Files: extract into `workspaces/.import-<id>/`, then rename into place. On failure, delete the temp folders.

### Trust (applies to both modes)

The file may come from someone else, so:

- Imported **skills and MCP servers arrive disabled**. The summary lists them under "Review before enabling". Agents keep their links to them, but the tools stay off until the user enables them.
- `approval_mode` is kept, but approvals and pre-authorisations are never imported, so every risky action asks again.
- Schedules arrive **paused**.
- Git history bundles are unbundled with the hardened runner only. `bundle` must be added to `ALLOWED_GIT_SUBCOMMANDS` in `runtime/src/git/runner.ts`, limited to `bundle verify` and unbundling into a fresh repo (`clone <bundle>`), with no hooks and no remotes kept. If that isn't approved, history stays out of v1 and the project gets one fresh commit, as with `pa project import`.
- Memory embeddings are rebuilt in the background after import, never read from the file.
- Keys only import with the passphrase, and the summary always says which keys came in.

## Settings UI — Settings › Backup & restore

Design these screens in `design/PocketAgents — Mobile UI Prototype.html` before building them.

**Export**
1. Section list with switches and the estimated size of each (`workspace.backup.estimate`). Projects and agents expand to pick single items. Chats, memory and keys are off by default.
2. **Include keys** switch opens the passphrase fields. Copy: "Anyone with this file and passphrase can use your keys."
3. **Export** opens the system "Save as" dialog, shows progress with Cancel, then "Saved 18.2 MB to Downloads/…" with Share.

**Import**
1. **Import backup** opens the system file picker. Then "Checking…" (inspect).
2. Preview: source app version and date, counts per section with switches, and warnings (newer settings, name clashes, disabled skills/MCP). If the file has keys, a passphrase field shows ("Skip keys" is allowed).
3. Mode: **Merge** (default) or **Replace everything**. Replace needs a confirm dialog: "Replaces all agents, projects and settings on this phone. A backup of the current workspace is kept for 7 days."
4. Progress, then a summary with a to-do list: skills/MCP to review, paused schedules, "Sign in to GitHub again", "Turn on Writing assist in Accessibility" when the backup had it on.

## `pa` commands

```
pa workspace export [file] [--include agents,projects,...] [--exclude chats,...]
                    [--project <p>]... [--agent <a>]... [--with-keys]   # prompts for passphrase
pa workspace import <file> [--merge | --replace] [--only <sections>]
                    [--into <project>] [--skip-keys] [--dry-run] [--yes]
```

- `--dry-run` prints the inspect preview and exits.
- `--replace` asks for confirmation unless `--yes`.
- The passphrase is read from the TTY (or `PA_BACKUP_PASSPHRASE` for scripts). It is sent over the pinned TLS session and never written to disk.
- Exit codes follow `cli/src/errors.ts` (`EXIT.PARTIAL` when an import stops part-way, with what was kept).

## Delivery (one PR each)

1. **B1 runtime**: format, export, inspect, merge import, upgraders scaffold, bridge frames, gateway scopes. Unit tests.
2. **B2 `pa`**: `pa workspace export|import`, chunked transfer. CLI tests.
3. **B3 Settings UI**: prototype screens first, then Compose, file picker plumbing and Android prefs. Emulator and phone checks.
4. **B4 keys and replace**: `secrets.enc`, provider-key handoff, replace mode with the automatic backup and Undo.
5. **B5 git history** (only if `git bundle` is approved for the runner).

## Testing

- Round trip: export everything → wipe → import → the same agents, configs, references, files (byte-equal), chats and memory. Ids are kept when there's no clash.
- Merge into a workspace with overlapping names and ids: the new ids are remapped everywhere, and nothing existing is changed.
- Hostile files rejected before any write: path traversal, symlink, duplicate entry, zip bomb, bad checksum, unknown field, dangling reference, newer `formatVersion`, `.git/` entries in project files.
- Replace failure part-way (injected) rolls back to the earlier state.
- Keys: right passphrase restores provider and runtime keys; wrong one imports nothing secret; a `secrets.enc` moved into another backup fails its AAD check; plaintext never shows up in logs or the cache.
- Imported skills and MCP servers are disabled, schedules paused, approvals absent.
- Device: export on the emulator, install on the phone, import, and chat with an imported agent. Release APK stays under the 80 MB limit.

## Decisions (owner, 2026-11-12)

1. **No `bundle` in the git runner.** Project history is out of v1: a restored `git_repo` project gets one fresh commit ("Restore files from backup"), as with `pa project import`. A file with `projects/<id>/history.bundle` is refused. B5 is not planned.
2. **Undo window for Replace: 7 days.** The automatic backup is `<DATA_DIR>/backups/undo-restore.zip` (everything, no keys); only the last one is kept and it is deleted after Undo or when it expires.
3. **No "Share setup" shortcut.** The Export screen is enough.

## As built (differences from the proposal above)

- **Staging by id, not path.** Frames carry `stagingId` (a UUID); the runtime maps it to `<TMPDIR>/pocketagents-backup/<id>.zip` (the app cache on Android). A client can never point an import at another file. `pa` moves files with `workspace.staging.put` / `workspace.staging.get` (512 KiB chunks); stale staging files are deleted after 24 h.
- **Keys over the gateway.** Two extra frames carry keys: `workspace.export.keys` and `workspace.import.apply.keys` need `admin:secrets`; the plain frames forbid `withKeys`, `passphrase` and Android preferences. Key values never go to a gateway device: provider keys from a `pa` import go to the app only (`workspace.import.providerKeys`, unsequenced, not in the outbound allowlist), and the app stores them in the Keystore.
- **Provider keys for export** come from the runtime's memory (the Keystore hands them over at start), so Settings and `pa` export the same keys.
- **Extra frames:** `workspace.backup.status` (undo availability) and `workspace.backup.undo`.
- **Replace rollback** does not need the automatic backup: project databases and folders are moved aside with a journal, the global database is one transaction, and any failure puts everything back. A crash part-way is finished or undone at the next start (`.replace-trash-*` journal). The automatic backup is for Undo.
- **Chats:** `tool_results` and `handoffs` are not exported: tool results hang off run records and handoffs off tasks and approvals, none of which travel. Saved compactions travel with their session.
- **Settings:** only portable `app_config` keys travel (model groups, writing-assist model, tool switches and options, browser HTTP hosts and site memory, retention, quiet hours, parallelism, clone limit). Git accounts, the GitHub client, default-branch push and seed markers never do.
- **Undo restore** keeps the on/off state of skills, MCP servers and schedules (it is the phone's own file); pre-authorisations are not in any backup, so they are not brought back by Undo either.
- **No ZIP64:** backups are limited to 4 GB and 65 534 files.
- **scrypt N = 2^17** needs about 128 MB while a passphrase is checked; it is freed right after.
