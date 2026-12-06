import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

/** True when a person is at the terminal, so it's fine to ask them something. */
export function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Ask one question on the terminal: the trimmed answer, or undefined on Ctrl+D or Ctrl+C. */
export async function ask(question: string): Promise<string | undefined> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } catch {
    return undefined;
  } finally {
    rl.close();
  }
}

/**
 * Ask for a secret without echoing it, so it stays out of scrollback and
 * screen recordings. Undefined on Ctrl+D or Ctrl+C.
 */
export async function askSecret(question: string): Promise<string | undefined> {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  // Creating the interface puts the terminal in raw mode, which stops it
  // echoing; only then show the prompt, or a fast paste is echoed first.
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  process.stdout.write(question);
  try {
    return (await rl.question("")).trim();
  } catch {
    return undefined;
  } finally {
    rl.close();
    process.stdout.write("\n");
  }
}

/** A yes/no question where pressing Enter means yes and Ctrl+D means no. */
export async function confirm(question: string): Promise<boolean> {
  const answer = await ask(`${question} [Y/n] `);
  return answer !== undefined && /^(y|yes|)$/i.test(answer);
}

/** A numbered list to choose from; undefined when the answer isn't one of them. */
export async function choose<T>(question: string, options: T[], label: (o: T) => string): Promise<T | undefined> {
  options.forEach((o, i) => console.log(`  ${i + 1}) ${label(o)}`));
  const n = Number(await ask(`${question} [1-${options.length}] `));
  return Number.isInteger(n) && n >= 1 && n <= options.length ? options[n - 1] : undefined;
}
