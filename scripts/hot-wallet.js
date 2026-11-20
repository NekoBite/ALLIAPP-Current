// The hot wallet: the wallet whose key is on this server, in .env.payout, read only by the treasury worker.
//
//   npm run hot-wallet -- new        make a new hot wallet and write its key to .env.payout (chmod 600). The key is
//                                    never printed: only the address, to send BNB for gas to. Refuses if a key is there.
//   npm run hot-wallet -- address    print the hot wallet's address (from the key in .env.payout)
//
// Keep a backup of .env.payout somewhere safe and offline: whoever has the file controls the hot wallet. Keep only what
// day-to-day withdrawals need in it; staff move the rest to the treasury from the back office.
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { Wallet } from 'ethers';

const FILE = '.env.payout';
const read = () => { try { return fs.readFileSync(FILE, 'utf8'); } catch { return ''; } };
const cmd = process.argv[2];

if (cmd === 'new') {
  const text = read();
  if (parseEnv(text).PAYOUT_PRIVATE_KEY) {
    console.error(`${FILE} already has a PAYOUT_PRIVATE_KEY. Nothing changed. (Move the file aside first to start over.)`);
    process.exit(1);
  }
  const w = Wallet.createRandom();
  const out = `${text && !text.endsWith('\n') ? `${text}\n` : text}PAYOUT_PRIVATE_KEY=${w.privateKey}\n`;
  fs.writeFileSync(FILE, out, { mode: 0o600 });
  fs.chmodSync(FILE, 0o600);
  console.log(`New hot wallet: ${w.address}`);
  console.log(`Its key is in ${FILE} (not shown). Back that file up offline, send this address some BNB for gas,`);
  console.log('then restart the treasury worker: pm2 restart allirun-payouts');
} else if (cmd === 'address') {
  const k = parseEnv(read()).PAYOUT_PRIVATE_KEY;
  if (!k) { console.error(`No PAYOUT_PRIVATE_KEY in ${FILE}. Make one with: npm run hot-wallet -- new`); process.exit(1); }
  console.log(new Wallet(k).address);
} else {
  console.log('Usage: npm run hot-wallet -- new | address');
  process.exit(cmd ? 1 : 0);
}
