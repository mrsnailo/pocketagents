import { createInterface } from 'node:readline';

export interface Prompter {
  readonly interactive: boolean;
  ask(question: string): Promise<string>;
  /** Hidden input (provider keys); nothing is echoed. */
  secret(question: string): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

export const nonInteractive: Prompter = {
  interactive: false,
  ask: async () => '',
  secret: async () => '',
  confirm: async () => false,
};

export function terminalPrompter(): Prompter {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const ask = (question: string) => new Promise<string>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
  return {
    interactive,
    ask,
    secret: (question) => new Promise<string>((resolve) => {
      process.stderr.write(question);
      const stdin = process.stdin;
      let value = '';
      stdin.setRawMode?.(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === '\r' || ch === '\n') { finish(); return; }
          if (ch === '\u0003') { finish(); process.exit(130); }
          if (ch === '\u007f') value = value.slice(0, -1); else value += ch;
        }
      };
      const finish = () => { stdin.off('data', onData); stdin.setRawMode?.(false); stdin.pause(); process.stderr.write('\n'); resolve(value.trim()); };
      stdin.on('data', onData);
    }),
    confirm: async (question) => /^y(es)?$/i.test(await ask(`${question} [y/N] `)),
  };
}
