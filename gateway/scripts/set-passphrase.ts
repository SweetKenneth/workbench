/**
 * Sets the owner passphrase. Run on the dev machine:
 *   npm run set-passphrase
 * Reads the passphrase from the terminal without echo (or from stdin when piped).
 * Setting a new passphrase signs every device out.
 */

import readline from 'node:readline';
import { setPassphrase } from '../src/auth.js';

async function prompt(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data.split(/\r?\n/)[0] ?? '';
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = rl as unknown as { _writeToOutput: (text: string) => void; output: NodeJS.WriteStream };
    output._writeToOutput = (text: string) => {
      if (text.includes(question)) output.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const first = await prompt('New owner passphrase (12+ characters): ');
if (process.stdin.isTTY) {
  const second = await prompt('Repeat it: ');
  if (first !== second) {
    console.error('The two entries differ. Nothing changed.');
    process.exit(1);
  }
}
try {
  setPassphrase(first);
  console.log('Passphrase set. All existing sessions were signed out.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
