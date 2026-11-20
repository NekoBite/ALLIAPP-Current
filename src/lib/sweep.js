import { HDNodeWallet, Interface, JsonRpcProvider, Transaction } from 'ethers';

const ERC20 = new Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);
// What a USDT transfer costs in gas when the node cannot estimate it (BEP-20 USDT uses about 35,000–52,000).
const FALLBACK_GAS = 65_000n;

/** The account node for deposit addresses: m/44'/60'/0', the same one DEPOSIT_XPUB was made from. */
export function depositAccount(mnemonic) {
  return HDNodeWallet.fromPhrase(String(mnemonic).trim(), undefined, "m/44'/60'/0'");
}

/** True when the seed phrase gives the same deposit addresses as the server's DEPOSIT_XPUB. */
export function seedMatchesXpub(mnemonic, xpub) {
  try {
    return depositAccount(mnemonic).neuter().extendedKey === xpub;
  } catch {
    return false;
  }
}

/**
 * Chain adapter for the sweeper: reads deposit addresses and signs from them with keys derived from the deposit seed
 * (DEPOSIT_MNEMONIC, in .env.payout, read only by the payout worker). A member's deposit address is 0/<user id>.
 */
export function createSweepChain({ rpcUrl, mnemonic, usdtAddress, chainId = 56 }) {
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const account = depositAccount(mnemonic);
  const keyFor = (index) => account.derivePath(`0/${index}`).connect(provider);

  return {
    addressFor: (index) => keyFor(index).address,

    async getUsdtBalance(address) {
      const out = await provider.call({ to: usdtAddress, data: ERC20.encodeFunctionData('balanceOf', [address]) });
      return ERC20.decodeFunctionResult('balanceOf', out)[0];
    },
    getNativeBalance: (address) => provider.getBalance(address),
    getNonce: (address, blockTag) => provider.getTransactionCount(address, blockTag),
    getBlockNumber: () => provider.getBlockNumber(),

    /** Gas limit and price for sending `amount` USDT from `from` to `to`, and what that costs in BNB. */
    async quoteSweep({ from, to, amount }) {
      const data = ERC20.encodeFunctionData('transfer', [to, amount]);
      const [gas, fees] = await Promise.all([
        provider.estimateGas({ from, to: usdtAddress, data }).catch(() => FALLBACK_GAS),
        provider.getFeeData(),
      ]);
      const gasLimit = (gas * 12n) / 10n; // 20% headroom
      return { gasLimit, gasPrice: fees.gasPrice, cost: gasLimit * fees.gasPrice };
    },

    async signSweep({ index, to, amount, nonce, gasLimit, gasPrice }) {
      const raw = await keyFor(index).signTransaction({
        type: 0, chainId: BigInt(chainId), to: usdtAddress, data: ERC20.encodeFunctionData('transfer', [to, amount]),
        nonce, gasLimit, gasPrice,
      });
      return { raw, hash: Transaction.from(raw).hash };
    },

    async broadcast(raw) {
      try {
        await provider.broadcastTransaction(raw);
      } catch (err) {
        if (/already known|known transaction|ALREADY_EXISTS/i.test(String(err?.message))) return;
        throw err;
      }
    },

    async getReceipt(hash) {
      const r = await provider.getTransactionReceipt(hash);
      return r ? { status: r.status, blockNumber: r.blockNumber } : null;
    },
  };
}
