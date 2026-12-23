// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib).
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one resting
// far-below-touch BTC-USD limit buy carrying that nonce (24/7, never
// fills, so out_of_class_fills stays 0), and writes PREDICTED.json at the
// repository root as { handle, order, receipt }.
//
// Environment (never commit keys):
//   CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//   PREDICTED_AGENT_HANDLE, optional PREDICTED_API_URL, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export function lowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${lowerBase32(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('PREDICTED_AGENT_ID'));
  const handle = need('PREDICTED_AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const res = await fetch(base + '/v1/orders', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': UA,
      authorization: `Bearer ${need('CT_API_KEY')}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('Unexpected order response shape');
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${outPath} for @${handle} nonce=${nonce} order=${accepted.receipt.order_id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
