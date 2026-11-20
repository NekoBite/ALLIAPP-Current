// Helpers for a dry run on BNB Chain TESTNET. Refuses to touch any chain but testnet (CHAIN_ID=97).
//
// Run it in the directory of the TEST copy of the site (its own .env, its own database), never the live one:
//   npm run testnet -- wallets            make a throwaway hot wallet key, deposit seed and tester wallet
//   npm run testnet -- check              check the RPC (chain id, eth_getLogs) and the setup
//   npm run testnet -- token              deploy Test USDT (worthless) from the tester wallet
//   npm run testnet -- gas <bnb>          send test BNB from the tester to the hot wallet (the gas tank)
//   npm run testnet -- send <to> <usdt>   send Test USDT from the tester, e.g. to a member's deposit address
//   npm run testnet -- balances [addr…]   BNB and Test USDT of the hot wallet, the tester and any addresses
//
// Keys made here are for testnet only. They are written to .env.payout and .env.tester (chmod 600) in plain text:
// never send real money to them, and never reuse them on mainnet.
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import {
  Contract, ContractFactory, HDNodeWallet, JsonRpcProvider, NonceManager, Wallet, formatEther, formatUnits, getAddress, id,
  ZeroAddress, isAddress, parseEther, parseUnits, zeroPadValue,
} from 'ethers';
import { loadConfig } from '../src/config.js';

const TESTNET = 97;
const MAINNET_USDT = '0x55d398326f99059fF775485246999027B3197955';
const ABI = [
  'function name() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
  'function mint(address to, uint256 value)',
  'function transfer(address to, uint256 value) returns (bool)',
];
// scripts/testnet/TestUSDT.sol, compiled with solc 0.8.28 (optimizer on, 200 runs, evmVersion cancun).
const TEST_USDT_BYTECODE = '0x6080604052348015600e575f5ffd5b506106128061001c5f395ff3fe608060405234801561000f575f5ffd5b506004361061009b575f3560e01c806340c10f191161006357806340c10f191461015757806370a082311461016c57806395d89b411461018b578063a9059cbb146101af578063dd62ed3e146101c2575f5ffd5b806306fdde031461009f578063095ea7b3146100f157806318160ddd1461011457806323b872dd1461012a578063313ce5671461013d575b5f5ffd5b6100db6040518060400160405280601e81526020017f5465737420555344542028746573746e65742c20776f7274686c65737329000081525081565b6040516100e8919061049f565b60405180910390f35b6101046100ff3660046104ef565b6101ec565b60405190151581526020016100e8565b61011c5f5481565b6040519081526020016100e8565b610104610138366004610517565b610258565b610145601281565b60405160ff90911681526020016100e8565b61016a6101653660046104ef565b610308565b005b61011c61017a366004610551565b60016020525f908152604090205481565b6100db604051806040016040528060058152602001641d1554d11560da1b81525081565b6101046101bd3660046104ef565b61038d565b61011c6101d0366004610571565b600260209081525f928352604080842090915290825290205481565b335f8181526002602090815260408083206001600160a01b038716808552925280832085905551919290917f8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925906102469086815260200190565b60405180910390a35060015b92915050565b6001600160a01b0383165f9081526002602090815260408083203384529091528120545f1981146102f257828110156102c45760405162461bcd60e51b8152602060048201526009602482015268616c6c6f77616e636560b81b60448201526064015b60405180910390fd5b6102ce83826105b6565b6001600160a01b0386165f9081526002602090815260408083203384529091529020555b6102fd8585856103a2565b506001949350505050565b805f5f82825461031891906105c9565b90915550506001600160a01b0382165f90815260016020526040812080548392906103449084906105c9565b90915550506040518181526001600160a01b038316905f907fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef9060200160405180910390a35050565b5f6103993384846103a2565b50600192915050565b6001600160a01b0383165f908152600160205260409020548111156103f35760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b60448201526064016102bb565b6001600160a01b0383165f908152600160205260408120805483929061041a9084906105b6565b90915550506001600160a01b0382165f90815260016020526040812080548392906104469084906105c9565b92505081905550816001600160a01b0316836001600160a01b03167fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef8360405161049291815260200190565b60405180910390a3505050565b602081525f82518060208401528060208501604085015e5f604082850101526040601f19601f83011684010191505092915050565b80356001600160a01b03811681146104ea575f5ffd5b919050565b5f5f60408385031215610500575f5ffd5b610509836104d4565b946020939093013593505050565b5f5f5f60608486031215610529575f5ffd5b610532846104d4565b9250610540602085016104d4565b929592945050506040919091013590565b5f60208284031215610561575f5ffd5b61056a826104d4565b9392505050565b5f5f60408385031215610582575f5ffd5b61058b836104d4565b9150610599602084016104d4565b90509250929050565b634e487b7160e01b5f52601160045260245ffd5b81810381811115610252576102526105a2565b80820180821115610252576102526105a256fea26469706673582212205e7e3e6da80d6e0466f30b73ca0c4caeebd1f25c918d96749ec69bc4ac85388764736f6c634300081c0033';

const cfg = loadConfig();
const [cmd, ...args] = process.argv.slice(2);

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function readEnvFile(file) {
  try { return parseEnv(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeSecretFile(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) {
    fail(`${file} already has something in it. This would overwrite keys: move it aside first if you mean to start over.`);
  }
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function treasuryWallet(provider) {
  const k = readEnvFile('.env.payout').PAYOUT_PRIVATE_KEY;
  if (!k) fail('No PAYOUT_PRIVATE_KEY in .env.payout. Run: npm run testnet -- wallets');
  return new Wallet(k, provider);
}

// The tester sends several transactions in a row; NonceManager counts its nonces locally, because the provider can
// answer a fresh nonce query from a cache that predates the last transaction.
function testerWallet(provider) {
  const k = readEnvFile('.env.tester').TESTER_PRIVATE_KEY;
  if (!k) fail('No TESTER_PRIVATE_KEY in .env.tester. Run: npm run testnet -- wallets');
  const w = new Wallet(k, provider);
  return Object.assign(new NonceManager(w), { address: w.address });
}

function provider() {
  if (!cfg.chain.rpcUrl) fail('BSC_RPC_URL is not set in .env. Use a BNB Chain testnet RPC.');
  return new JsonRpcProvider(cfg.chain.rpcUrl, TESTNET, { staticNetwork: true });
}

async function usdt(p) {
  const addr = cfg.chain.usdtAddress;
  if (!process.env.USDT_ADDRESS || addr.toLowerCase() === MAINNET_USDT.toLowerCase()) {
    fail('USDT_ADDRESS in .env is not a test token. Run: npm run testnet -- token, and put the address it prints in .env.');
  }
  if ((await p.getCode(addr)) === '0x') fail(`USDT_ADDRESS ${addr} has no contract on testnet.`);
  return new Contract(addr, ABI, p);
}

const fees = async (p) => ({ type: 0, gasPrice: (await p.getFeeData()).gasPrice });
const usdtAmount = (s) => parseUnits(String(s), 18);
const fmt = (v) => Number(formatUnits(v, 18)).toLocaleString('en-US', { maximumFractionDigits: 6 });

async function sent(label, txPromise) {
  const tx = await txPromise;
  process.stdout.write(`${label}: ${tx.hash} … `);
  const r = await tx.wait();
  if (r.status !== 1) fail('reverted');
  console.log(`confirmed in block ${r.blockNumber}`);
  console.log(`  https://testnet.bscscan.com/tx/${tx.hash}`);
  return r;
}

if (cfg.chain.chainId !== TESTNET) {
  fail(`CHAIN_ID is ${cfg.chain.chainId}. This script only works on testnet: set CHAIN_ID=97 in the TEST copy's .env.`);
}

const commands = {
  async wallets() {
    const deposit = HDNodeWallet.createRandom(undefined, "m/44'/60'/0'");
    const treasury = Wallet.createRandom();
    const tester = Wallet.createRandom();
    const xpub = deposit.neuter().extendedKey;
    writeSecretFile('.env.payout',
      '# TESTNET ONLY. Made by: npm run testnet -- wallets. Never send real money to these, never reuse them on mainnet.\n'
      + `PAYOUT_PRIVATE_KEY=${treasury.privateKey}\nDEPOSIT_MNEMONIC=${deposit.mnemonic.phrase}\n`);
    writeSecretFile('.env.tester',
      '# TESTNET ONLY. Plays a member\'s own wallet: holds test BNB and Test USDT, deploys the token, sends deposits.\n'
      + `TESTER_PRIVATE_KEY=${tester.privateKey}\n`);
    console.log('Wrote .env.payout (hot wallet key + deposit seed) and .env.tester (tester wallet), both chmod 600.\n');
    console.log(`Hot wallet (gas tank): ${treasury.address}`);
    console.log(`Tester wallet:         ${tester.address}  (also use it as the watch-only treasury)\n`);
    console.log('Next:');
    console.log(`  1. Put this line in .env:\n       DEPOSIT_XPUB=${xpub}`);
    console.log(`  2. Get test BNB for the tester wallet from a BNB Chain testnet faucet (0.3 BNB is plenty):\n       ${tester.address}`);
    console.log('  3. npm run testnet -- token');
    if (process.env.DEPOSIT_XPUB && process.env.DEPOSIT_XPUB !== xpub) {
      console.log('\nNote: .env already has a different DEPOSIT_XPUB. Replace it, or sweeping stays off (the seed would not match).');
    }
  },

  async check() {
    const p = provider();
    let ok = true;
    const line = (good, msg) => { console.log(`${good ? 'ok  ' : 'FIX '} ${msg}`); if (!good) ok = false; };
    const net = await p.send('eth_chainId', []).catch((e) => fail(`RPC did not answer: ${e.shortMessage || e.message}`));
    line(Number(net) === TESTNET, `RPC chain id ${Number(net)} (want 97)`);
    const head = await p.getBlockNumber();
    line(true, `latest block ${head}`);
    const chunk = cfg.chain.blockChunk;
    const pay = readEnvFile('.env.payout');
    // The same query the deposit watcher makes: one token's transfers to a few addresses. (Asking for every transfer
    // on the chain is refused by most providers, though the watcher never asks for that.)
    const probeTo = pay.PAYOUT_PRIVATE_KEY ? new Wallet(pay.PAYOUT_PRIVATE_KEY).address : ZeroAddress;
    try {
      await p.getLogs({
        address: process.env.USDT_ADDRESS && isAddress(process.env.USDT_ADDRESS) ? process.env.USDT_ADDRESS : probeTo,
        fromBlock: Math.max(0, head - chunk), toBlock: head,
        topics: [id('Transfer(address,address,uint256)'), null, [zeroPadValue(probeTo, 32)]],
      });
      line(true, `eth_getLogs over ${chunk} blocks works (DEPOSIT_BLOCK_CHUNK)`);
    } catch (e) {
      const why = e.info?.error?.message || e.error?.message || e.shortMessage || e.message;
      line(false, `eth_getLogs over ${chunk} blocks failed: ${why}. Try DEPOSIT_BLOCK_CHUNK=100 in .env, or another RPC.`);
    }
    line(Boolean(pay.PAYOUT_PRIVATE_KEY), '.env.payout has PAYOUT_PRIVATE_KEY');
    if (pay.DEPOSIT_MNEMONIC) {
      let x = '';
      try { x = HDNodeWallet.fromPhrase(pay.DEPOSIT_MNEMONIC, undefined, "m/44'/60'/0'").neuter().extendedKey; } catch { /* bad seed */ }
      line(x && x === process.env.DEPOSIT_XPUB, x === process.env.DEPOSIT_XPUB
        ? 'deposit seed in .env.payout matches DEPOSIT_XPUB in .env'
        : `DEPOSIT_XPUB in .env must be the one the seed gives. Put this line in .env (replacing any other DEPOSIT_XPUB):\n       DEPOSIT_XPUB=${x}`);
    } else line(false, '.env.payout has DEPOSIT_MNEMONIC');
    line(Boolean(readEnvFile('.env.tester').TESTER_PRIVATE_KEY), '.env.tester has TESTER_PRIVATE_KEY');
    const isTestToken = process.env.USDT_ADDRESS && cfg.chain.usdtAddress.toLowerCase() !== MAINNET_USDT.toLowerCase()
      && (await p.getCode(cfg.chain.usdtAddress)) !== '0x';
    line(isTestToken, `USDT_ADDRESS is a contract on testnet (${process.env.USDT_ADDRESS || 'not set'})`);
    line(Boolean(process.env.DEPOSIT_START_BLOCK), 'DEPOSIT_START_BLOCK is set (use the block the token command printed)');
    if (pay.PAYOUT_PRIVATE_KEY) {
      const t = new Wallet(pay.PAYOUT_PRIVATE_KEY).address;
      const bnb = await p.getBalance(t);
      line(bnb >= parseEther(String(process.env.PAYOUT_MIN_BNB || '0.005')), `hot wallet ${t} has ${formatEther(bnb)} BNB for gas`);
    }
    console.log(ok ? '\nAll set.' : '\nFix the lines marked FIX, then run this again.');
  },

  async token() {
    const p = provider();
    const tester = testerWallet(p);
    if ((await p.getBalance(tester.address)) === 0n) fail(`The tester wallet ${tester.address} has no test BNB. Use a testnet faucet first.`);
    const factory = new ContractFactory(ABI, TEST_USDT_BYTECODE, tester);
    const c = await factory.deploy(await fees(p));
    const r = await sent('Deploying Test USDT', c.deploymentTransaction());
    const addr = await c.getAddress();
    await sent('Minting 1,000,000 Test USDT to the tester', c.mint(tester.address, usdtAmount(1_000_000), await fees(p)));
    console.log(`\nPut these lines in .env, then run: npm run testnet -- check\n  USDT_ADDRESS=${addr}\n  DEPOSIT_START_BLOCK=${r.blockNumber}`);
    console.log(`\nTo see Test USDT in MetaMask, add a custom token: ${addr} (tUSDT, 18 decimals).`);
  },

  async gas([amount]) {
    if (!amount || !(Number(amount) > 0)) fail('Usage: npm run testnet -- gas <BNB amount>, e.g. gas 0.1');
    const p = provider();
    const tester = testerWallet(p);
    const to = treasuryWallet(p).address;
    await sent(`Sending ${amount} test BNB to the hot wallet ${to}`,
      tester.sendTransaction({ to, value: parseEther(String(amount)), ...(await fees(p)) }));
  },

  async send([to, amount]) {
    if (!to || !isAddress(to) || !(Number(amount) > 0)) fail('Usage: npm run testnet -- send <to address> <USDT amount>');
    const p = provider();
    const tester = testerWallet(p);
    const c = (await usdt(p)).connect(tester);
    const value = usdtAmount(amount);
    const have = await c.balanceOf(tester.address);
    if (have < value) await sent('Minting more Test USDT to the tester', c.mint(tester.address, value - have, await fees(p)));
    await sent(`Sending ${amount} Test USDT to ${getAddress(to)}`, c.transfer(getAddress(to), value, await fees(p)));
  },

  async balances(addrs) {
    const p = provider();
    const c = await usdt(p);
    const rows = [['hot', treasuryWallet(p).address], ['tester', testerWallet(p).address]];
    for (const a of addrs) {
      if (!isAddress(a)) fail(`Not an address: ${a}`);
      rows.push(['', getAddress(a)]);
    }
    for (const [label, a] of rows) {
      const [bnb, u] = await Promise.all([p.getBalance(a), c.balanceOf(a)]);
      console.log(`${label.padEnd(9)} ${a}  ${fmt(bnb).padStart(12)} BNB  ${fmt(u).padStart(14)} tUSDT`);
    }
  },
};

if (!commands[cmd]) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//   npm')).map((l) => l.slice(3)).join('\n'));
  process.exit(cmd ? 1 : 0);
}
await commands[cmd](args);
