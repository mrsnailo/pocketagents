# pa — PocketAgents from your computer

`pa` configures and talks to the PocketAgents app on your phone: projects, agents, models, tools,
skills, MCP servers, provider keys, budgets, schedules, browser settings, memory, chat, asks and usage.
Everything goes through the phone's own validation and approval rules; nothing the app forbids becomes
possible from the CLI.

It connects over **USB** or the **same Wi-Fi network** (never the internet). Every connection is TLS 1.3
pinned to your phone's certificate, and pairing uses SPAKE2, so the code never travels over the network.
Needs PocketAgents 0.8 or newer on the phone.

## Install

Requires Node 24+. For USB, Android `adb` on your PATH; for Wi-Fi, nothing else.

```sh
npm i -g @pocketagents/cli     # not published yet; from this repo: cd cli && npm install && npm run build && npm link
```

## Pair (once)

**Over Wi-Fi** (phone and computer on the same network):

1. On the phone: **Settings › Remote access**, turn on **Also over Wi-Fi**, then tap **Pair a computer**.
   A 6-digit code appears, with the phone's certificate prefix (e.g. `3F2A 9C01 …`).
2. On the computer:

```sh
pa pair --wifi        # finds the phone on the network; check the certificate prefix matches, enter the code, tap Allow on the phone
pa pair --host 192.168.1.23   # if your network blocks discovery (the address is on the Remote access screen)
```

**Over USB** (USB debugging allowed):

```sh
pa connect --usb      # runs adb forward tcp:8790 tcp:8790 and checks the phone answers
pa pair               # enter the code; then tap Allow on the phone
```

A computer paired over USB can switch to Wi-Fi without pairing again: `pa connect --wifi` (or
`--host <ip>`) finds the same phone by its certificate. When the phone's Wi-Fi address changes, `pa` finds
it again by mDNS; if the network blocks discovery, run `pa connect --host <new-ip>`.

If `pa` reports that the phone *presented a different certificate*, stop: either PocketAgents was
reinstalled or its data cleared (pair again), or something on the network is impersonating the phone.

The device token is saved to `~/.config/pocketagents/phones.json` (mode 0600). The phone keeps only its
hash. Remote access switches itself off after the time you chose (15 min, 1 hour or 4 hours) and after the
app restarts; turn it on again in Settings › Remote access (the token stays valid for 30 days).

## Everyday use

```sh
pa                                   # status: node, agents, asks waiting, spend today
pa chat "Research Scout" "Top 3 HN stories"     # streams; asks are answered inline (y/N)
pa chat "Research Scout" --continue "and the 4th?"
pa asks                              # pending asks; pa asks approve|decline <id>
pa usage --range 7d --by model
```

## Set up the workspace

```sh
pa project create "Side project" --type notes_only && pa project switch "Side project"
pa agent create --name Scout --persona "Be terse." --group fast
pa model list --provider kilo
pa agent model Scout kilo/<model-from-the-list>     # only catalog models are accepted
pa agent group Scout pro
pa agent tools Scout --enable browser,web-search
pa skill add https://github.com/<owner>/<repo>      # or: pa skill add --file SKILL.md
pa skill attach <skill> Scout
pa mcp add https://mcp.example.com/mcp --name Example && pa mcp attach Example Scout
pa provider key set gemini --from-env GEMINI_API_KEY   # confirm on the phone; validated, never readable
pa model groups order fast kilo,opencode,gemini,nvidia,groq,openrouter
pa budget set agent Scout cost_day 0.50              # USD per day
pa schedule add Scout --cron "0 9 * * *"             # wakes and asks; never pre-approves
pa browser http allow intranet.local
pa memory add "Deploy window" --body "Fridays are frozen"
```

Run `pa help` for every command. Keys are write-only: there is no command that prints a key, and
keys are never accepted as command-line arguments (`--from-env`, `--stdin` or a hidden prompt).

## Bring your own files

```sh
pa project import ~/notes/acme --switch          # a folder → a project; agents read its files
pa project import ~/notes/spec.md                # one document → in every prompt of that project
pa project export acme ./acme-backup             # every file of a project back to this computer
```

- A **folder** becomes a project with its own local git history: everything is one commit on the phone
  ("Import acme from <computer>"). Nothing is pushed anywhere; no GitHub needed. Agents read the files with
  their git tools, and their edits stay on the phone until you export.
- A **single file** becomes a document project: its text (first 60 000 characters) is part of every prompt
  in that project.
- Skipped automatically: `.git`, `node_modules`, `.venv`, `__pycache__`, `.DS_Store`, and `.env` / `.env.*`
  (they usually hold secrets). Add more with `--exclude dist,*.log`. Limits: 50 MB per file, 200 MB per
  import (`--max-size <MB>` to raise), 20 000 files.
- Export writes into an empty folder (default `./<project name>`); `--force` writes into a non-empty one.

## Back up and restore the whole workspace

```sh
pa workspace export                               # ./pocketagents-backup-YYYY-MM-DD.zip, no keys (safe to share)
pa workspace export --include chats,memory        # chats and memory are off by default
pa workspace export --with-keys                   # asks for a passphrase twice; keys go in encrypted
pa workspace import backup.zip --dry-run          # what is in it, name clashes, warnings; changes nothing
pa workspace import backup.zip                    # merge: adds what is new, renames clashes "Name (2)"
pa workspace import backup.zip --replace          # replace everything (asks first; undo for 7 days)
pa workspace undo                                 # put back the workspace from before --replace
```

- The phone checks the whole file before writing anything; a damaged or hostile file changes nothing.
- Imported skills and MCP servers arrive turned off, schedules arrive paused, and approvals and
  pre-authorisations are never in a backup, so every risky action asks again.
- Sections: `agents settings providers skills mcp budgets projects schedules chats memory keys`
  (`--include`/`--exclude` on export, `--only` on import). `--project a,b` and `--agent a,b` pick items.
- `--with-keys` and importing keys need the `admin:secrets` scope. The passphrase is read from the terminal
  (or `PA_BACKUP_PASSPHRASE` for scripts) and sent over the pinned TLS session; key values never come back
  to the computer. Provider keys are saved in the phone's Keystore by the app.
- Git sign-ins, paired computers and Android permissions are never in a backup; redo them on the new phone.

## Scripting

Every command accepts `--json`. Global flags: `--json`, `--phone <name>`, `--yes`/`-y`, `--quiet`/`-q`,
`--no-color`.

| Exit | Meaning |
|---|---|
| 0 | ok |
| 1 | usage error |
| 2 | validation failed (unknown agent, invalid order, key rejected by the provider…) |
| 3 | not paired, revoked, expired, or missing scope |
| 4 | phone unreachable (USB forward missing, Remote access off) |
| 5 | conflict: the setting changed on the phone first (re-run) |
| 6 | declined on the phone |
| 7 | runtime error |
| 8 | partial: the turn paused or an ask is still waiting |

## Scopes

A pairing asks for `read`, `chat`, `admin:config` and `admin:secrets` by default; `pa pair --scopes read,chat`
asks for less. The phone shows them before you allow the computer. `pa devices` lists paired computers and
`pa unpair` revokes this one (or Settings › Remote access › Revoke on the phone).

## Development

```sh
npm install
npm run typecheck && npm run build && npm test     # tests use a mocked gateway; no phone needed
```

The scope allowlist lives in `../shared/protocol/gateway-scopes.json` and the model-group validator in
`../shared/validation/model-groups.ts`; both are shared with the phone. Design: `../docs/pa-cli-design.md`.
