// Interactive prompts: yes/no confirmation, typed confirmation, hidden password input.

import readline from 'node:readline';

export function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

export function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

export async function confirm(question) {
  const a = await ask(`${question} [y/N] `);
  return /^y(es)?$/i.test(a);
}

/** Read a secret without echoing it to the terminal. */
export function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write(question);
    rl._writeToOutput = () => {}; // suppress echo
    rl.question('', (a) => { rl.close(); process.stderr.write('\n'); resolve(a); });
  });
}

/** Read all of stdin (for --password-stdin). */
export async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.replace(/\r?\n$/, '');
}
