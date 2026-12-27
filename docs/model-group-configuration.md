# Fast / Pro provider order

Settings → Model groups, the CLI, and a startup configuration file edit the same
`app_config` key, `model_groups`. Each group contains the six built-in providers
exactly once. Their model identifiers remain fixed by the built-in catalog; this
configuration changes only fallback order. Credentials, arbitrary models, unknown
fields, duplicate providers, and partial provider lists are rejected.

Fast is stored as `@fast`; Pro is stored as `@reasoning` for compatibility.

```json
{
  "version": 1,
  "groups": {
    "@fast": {
      "order": ["opencode", "kilo", "gemini", "nvidia", "groq", "openrouter"]
    },
    "@reasoning": {
      "order": ["opencode", "kilo", "gemini", "nvidia", "groq", "openrouter"]
    }
  }
}
```

From `runtime/` with Node 24 and dependencies already installed:

```sh
npm run model-groups -- show --data-dir ./data
npm run model-groups -- catalog --data-dir ./data
npm run model-groups -- validate /absolute/path/model-groups.json
npm run model-groups -- import /absolute/path/model-groups.json --data-dir ./data
npm run model-groups -- order pro --providers kilo,opencode,gemini,nvidia,groq,openrouter --data-dir ./data
npm run model-groups -- export /absolute/path/model-groups.json --data-dir ./data
```

`catalog` displays the fixed models and current order. `show` and `export` return
the complete portable configuration. `fast`, `pro`, `reasoning`, `@fast`, and
`@reasoning` are accepted group names for the order command.

Use the **same data directory as the app/runtime**. The default is `DATA_DIR`, or
`./data` if that environment variable is absent. A command pointed at another
directory configures another installation. A fresh `show` or `catalog` reads the
defaults without creating a database. Writes use the normal configuration manager,
including validation and revision history; invalid imports leave the saved value
and history unchanged. No bridge token or network listener is required.

The single bundled entry supports the same commands, including on Android when
invoked by an app-authorized embedded Node launcher with access to its private
files and migration assets:

```sh
node /absolute/path/runtime/index.js config model-groups show --data-dir /absolute/path/data
node /absolute/path/runtime/index.js config model-groups import /absolute/path/model-groups.json --data-dir /absolute/path/data
```

These commands do not introduce an Android `pa` executable or bypass Android's
app-private storage permissions. The existing native administrative scaffolding
is separate from this embedded runtime entry.

For startup-file configuration, set `POCKETAGENTS_CONFIG` to an absolute JSON file
path in the runtime process environment. The runtime validates the entire file
before opening either database or listening on the bridge. A valid file is
persisted through the same configuration manager before the bridge starts. An
unchanged document does not add another revision at every boot.

Precedence: a configured startup file overrides the saved database order **on each
startup**. Settings and CLI changes apply to subsequent requests while the runtime
is running, but a restart reapplies that file. Export the edited order to the
startup file, or remove `POCKETAGENTS_CONFIG`, to preserve later UI/CLI changes
across restart. This variable is a runtime launch setting; selecting a JSON file
in Settings is not implemented.

Configuration files are limited to 16 KiB and contain no credentials. Provider
keys persist in Android Keystore-backed native ciphertext files and are handed to
the runtime in memory each session. Existing legacy runtime-stored provider keys
must be re-added once through Settings; their old ciphertext is preserved but ignored.


Provider setup: Settings → Providers → Add Provider. Choose a provider, paste its
API key, and select Validate & Save. Model identifiers are managed by the app and
are not accepted in this configuration document. Missing required keys cause the
router to skip that candidate; the two free gateways may operate without a key.
Legacy per-provider model overrides no longer affect group routing.
