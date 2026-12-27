import { Args, parseArgs } from './args.ts';
import { realAdb } from './adb.ts';
import { configDir } from './config.ts';
import { Ctx, GLOBAL_FLAGS, type Deps } from './context.ts';
import { CliError, EXIT, usage } from './errors.ts';
import { terminalPrompter } from './prompt.ts';
import { CLI_VERSION } from './version.ts';
import { agent, model, project, provider } from './commands/agents.ts';
import { browser, budget, mcp, memory, schedule, session, skill, usageCmd } from './commands/capabilities.ts';
import { asks, chat } from './commands/chat.ts';
import { connect, devices, doctor, pair, status, unpair } from './commands/connection.ts';
import { workspace } from './commands/workspace.ts';

export const HELP = `pa ${CLI_VERSION} — manage your PocketAgents phone from this computer

Getting started (USB, or the same Wi-Fi network):
  pa connect --usb                     forward the phone's gateway over adb
  pa connect --wifi | --host <ip>      find the phone on this Wi-Fi (or give its address)
  pa pair [--code 123456] [--usb|--wifi|--host <ip>]
                                       pair with the code shown in Settings › Remote access

Everyday:
  pa                                   status dashboard
  pa status | doctor
  pa chat <agent> "<message>" [--continue|--session id] [--stop] [--compact]
  pa asks [approve|decline <id>]
  pa usage [--range today|7d|30d|90d] [--by agent|model|provider|day] [--agent a] [--csv]
  pa session list [--agent a] | new <agent> | trace <session> [--turn id] [--limit n]

Workspace:
  pa project list | create <name> [--type notes_only|git_repo|single_file] | switch <project>
  pa project import <folder|file> [--name N] [--exclude a,b] [--switch]   folder → git project, file → document project
  pa project export <project> [dir] [--force]                           download every file of a project
  pa agent list | show <a> | create --name N [--persona P] [--group fast|pro] [--model provider/model] [--asking mode]
  pa agent edit <a> [--name] [--description] [--persona] [--group] [--model provider/model|none] [--asking] [--enable-agent|--disable-agent]
  pa agent model <a> <provider/model|none> | group <a> fast|pro | rm <a>
  pa agent tools <a> [--enable browser,web-search] [--disable git]
  pa model list [--provider p] | groups show | groups order fast|pro p1,p2,… | groups reset [fast|pro]
  pa provider list | key set <provider> [--from-env VAR|--stdin] | test <provider> | rm <provider>
  pa skill list | show | add <url>|--file SKILL.md [--agent a] | attach <skill> <agent> | detach | enable | disable | rm
  pa mcp list | add <https-url> [--name] | attach <server> <agent> [--tools a,b] | detach | test | rm
  pa budget list | set agent|project <name> <kind> <limit> | rm agent|project <name> <kind>
  pa schedule list | add <agent> --cron "0 9 * * *" --prompt "…" [--title …] [--silent] [--wake wake_and_ask|auto_reject] | runs [id] | pause|resume|run|rm <id>
  pa browser hosts | http allow|deny <host> | spaces | clear-data
  pa memory list | search <q> [--semantic] | add <title> --body <text> [--tags a,b] | rm <id>

Backup and restore:
  pa workspace export [file] [--include chats,memory] [--exclude projects] [--project p,q] [--agent a,b] [--with-keys] [--force]
  pa workspace import <file> [--merge|--replace] [--only agents,skills] [--into <project>] [--use-settings] [--skip-keys] [--dry-run] [--yes]
  pa workspace undo | status                                             undo a --replace (kept 7 days)
  Sections: agents settings providers skills mcp budgets projects schedules chats memory keys
  The passphrase for --with-keys is read from the terminal, or PA_BACKUP_PASSPHRASE for scripts.

This computer:
  pa devices | unpair [computer]
  pa completion bash|zsh|fish

Global flags: --json --phone <name> --yes/-y --quiet/-q --no-color
Exit codes: 0 ok · 1 usage · 2 validation · 3 not paired/auth · 4 unreachable · 5 conflict · 6 denied · 7 runtime · 8 partial
`;

/** Every flag any command reads; checked before running so a typo never half-executes a command. */
const KNOWN_FLAGS = new Set([...GLOBAL_FLAGS, 'version', 'usb', 'wifi', 'host', 'port', 'serial', 'code', 'name', 'scopes', 'type', 'description', 'instructions',
  'persona', 'group', 'model', 'asking', 'enable-agent', 'disable-agent', 'enable', 'disable', 'provider', 'from-env', 'stdin', 'session',
  'continue', 'stop', 'compact', 'range', 'by', 'agent', 'csv', 'cron', 'at', 'wake', 'project', 'tools', 'body', 'body-file', 'tags', 'semantic', 'limit', 'providers', 'file', 'exclude', 'message', 'max-size', 'switch', 'force',
  'include', 'with-keys', 'turn', 'merge', 'replace', 'only', 'into', 'use-settings', 'skip-keys', 'dry-run', 'prompt', 'title', 'silent']);

const COMMANDS = ['status', 'doctor', 'connect', 'pair', 'chat', 'asks', 'usage', 'session', 'project', 'agent', 'model', 'provider', 'skill',
  'mcp', 'budget', 'schedule', 'browser', 'memory', 'workspace', 'devices', 'unpair', 'completion', 'help', 'version'];

function completion(shell: string): string {
  const words = COMMANDS.join(' ');
  if (shell === 'bash') return `complete -W "${words}" pa\n`;
  if (shell === 'zsh') return `#compdef pa\n_arguments '1:command:(${words})'\n`;
  if (shell === 'fish') return `complete -c pa -f -n '__fish_use_subcommand' -a '${words}'\n`;
  throw usage('pa completion bash|zsh|fish');
}

function suggest(word: string): string | undefined {
  const dist = (x: string, y: string) => {
    const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)]);
    for (let j = 1; j <= y.length; j++) d[0][j] = j;
    for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    return d[x.length][y.length];
  };
  const best = COMMANDS.map((c) => [c, dist(word, c)] as const).sort((p, q) => p[1] - q[1])[0];
  return best && best[1] <= 2 ? best[0] : undefined;
}

/** Runs one CLI invocation and returns its exit code. Never calls process.exit itself. */
export async function run(deps: Deps): Promise<number> {
  let ctx: Ctx | undefined;
  let json = deps.argv.includes('--json');
  try {
    const parsed = parseArgs(deps.argv, KNOWN_FLAGS);
    const args = new Args(parsed.positional, parsed.flags);
    json = parsed.flags.get('json') === true;
    if (parsed.flags.get('version') === true) { deps.stdout(`${CLI_VERSION}\n`); return EXIT.OK; }
    const noun = args.positional.shift();
    if (parsed.flags.get('help') === true || noun === 'help') { deps.stdout(HELP); return EXIT.OK; }
    if (noun === 'version') { deps.stdout(`${CLI_VERSION}\n`); return EXIT.OK; }
    if (noun === 'completion') { deps.stdout(completion(args.positional[0] ?? '')); return EXIT.OK; }
    ctx = new Ctx(args, deps, configDir(deps.env));
    const verb = () => args.positional.shift();
    switch (noun) {
      case undefined: await status(ctx, true); break;
      case 'status': await status(ctx); break;
      case 'doctor': await doctor(ctx); break;
      case 'connect': await connect(ctx); break;
      case 'pair': await pair(ctx); break;
      case 'devices': await devices(ctx); break;
      case 'unpair': await unpair(ctx); break;
      case 'chat': await chat(ctx); break;
      case 'asks': await asks(ctx, verb()); break;
      case 'usage': await usageCmd(ctx); break;
      case 'session': case 'sessions': await session(ctx, verb()); break;
      case 'project': case 'projects': await project(ctx, verb()); break;
      case 'agent': case 'agents': await agent(ctx, verb()); break;
      case 'model': case 'models': await model(ctx, verb()); break;
      case 'provider': case 'providers': await provider(ctx, verb()); break;
      case 'skill': case 'skills': await skill(ctx, verb()); break;
      case 'mcp': await mcp(ctx, verb()); break;
      case 'budget': case 'budgets': await budget(ctx, verb()); break;
      case 'schedule': case 'schedules': await schedule(ctx, verb()); break;
      case 'browser': await browser(ctx, verb()); break;
      case 'memory': await memory(ctx, verb()); break;
      case 'workspace': await workspace(ctx, verb()); break;
      default: {
        const guess = suggest(noun);
        throw usage(`unknown command "${noun}"`, guess ? `Did you mean \`pa ${guess}\`?` : 'Run `pa help`.');
      }
    }
    return EXIT.OK;
  } catch (error) {
    const e = error instanceof CliError ? error : new CliError(EXIT.RUNTIME, error instanceof Error ? error.message : String(error));
    if (json) deps.stdout(`${JSON.stringify({ error: { exitCode: e.exitCode, message: e.message, hint: e.hint ?? null } }, null, 2)}\n`);
    else if (ctx) ctx.out.error(e.message, e.hint);
    else { deps.stderr(`error: ${e.message}\n`); if (e.hint) deps.stderr(`  hint: ${e.hint}\n`); }
    return e.exitCode;
  } finally {
    ctx?.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const isEntry = process.argv[1] && /(?:^|[\\/])(pa|pa\.js|main\.ts)$/.test(process.argv[1]);
if (isEntry) {
  run({
    argv: process.argv.slice(2), env: process.env,
    stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t),
    isTTY: Boolean(process.stdout.isTTY), prompter: terminalPrompter(), adb: realAdb, readStdin,
  }).then((code) => { process.exitCode = code; });
}
