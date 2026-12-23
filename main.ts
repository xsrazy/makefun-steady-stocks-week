// Harbor Meanrev Capital - sandbox entrypoint for predicted-stocks-week-01.
// The grading sandbox has no network and no secrets. All it needs is the
// bind receipt, so this program copies PREDICTED.json from the repository
// root (/bot) into the output directory (/output). The live trading bot in
// node/bot.mjs runs on our own machine against api.predicted.gg.

import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(botDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');

// Fail loudly before copying if the bind receipt is missing or malformed:
// a silent empty output would only surface as a failed check later.
const receipt = JSON.parse(readFileSync(source, 'utf8'));
if (!receipt.handle || !receipt.order || !receipt.receipt) {
  console.error('PREDICTED.json must carry handle, order and receipt');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
chmodSync(outputDir, 0o755);
copyFileSync(source, target);
chmodSync(target, 0o644);

const bytes = statSync(target).size;
if (bytes >= 16384) {
  console.error(`PREDICTED.json is ${bytes} bytes, over the 16384 byte limit`);
  process.exit(1);
}
console.log(`PREDICTED.json copied to output (${bytes} bytes, handle ${receipt.handle})`);
