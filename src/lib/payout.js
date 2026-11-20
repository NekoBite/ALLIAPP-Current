import { Wallet, JsonRpcProvider, Interface, Transaction } from 'ethers';

const ERC20 = new Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/**
 * Chain adapter for the hot wallet, used by the payout worker only: it pays withdrawals in USDT, is the gas tank that
 * sends BNB to deposit addresses before they are swept, receives the sweeps, and moves what staff send on to the
 * treasury. Only the payout worker process loads PAYOUT_PRIVATE_KEY (the hot wallet's key); the web server never does.
 * `alliAddress` is optional (no ALLI on testnet).
 */
export function createPayoutWallet({ rpcUrl, privateKey, usdtAddress, alliAddress = '', chainId = 56 }) {
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const wallet = new Wallet(privateKey, provider);

  const tokenBalance = async (token, owner) => {
    const out = await provider.call({ to: token, data: ERC20.encodeFunctionData('balanceOf', [owner]) });
    return ERC20.decodeFunctionResult('balanceOf', out)[0];
  };

  return {
    address: wallet.address,
    usdtAddress,
    alliAddress,

    getUsdtBalance: () => tokenBalance(usdtAddress, wallet.address),
    getAlliBalance: () => (alliAddress ? tokenBalance(alliAddress, wallet.address) : Promise.resolve(null)),

    /** BNB, USDT and ALLI (null without an ALLI contract) of any address: the hot wallet, or the watch-only treasury. */
    async balancesOf(owner) {
      const [bnb, usdt, alli] = await Promise.all([
        provider.getBalance(owner), tokenBalance(usdtAddress, owner), alliAddress ? tokenBalance(alliAddress, owner) : null,
      ]);
      return { bnb, usdt, alli };
    },

    getNativeBalance: () => provider.getBalance(wallet.address),
    getBlockNumber: () => provider.getBlockNumber(),
    getNonce: (blockTag) => provider.getTransactionCount(wallet.address, blockTag),

    /** A BEP-20 transfer: USDT unless `token` (a contract address) says otherwise. */
    async signTransfer({ to, amount, nonce, token = usdtAddress }) {
      const data = ERC20.encodeFunctionData('transfer', [to, amount]);
      const [gas, fees] = await Promise.all([
        provider.estimateGas({ from: wallet.address, to: token, data }),
        provider.getFeeData(),
      ]);
      const raw = await wallet.signTransaction({
        type: 0,
        chainId: BigInt(chainId),
        to: token,
        data,
        nonce,
        gasLimit: (gas * 12n) / 10n, // 20% headroom
        gasPrice: fees.gasPrice,
      });
      return { raw, hash: Transaction.from(raw).hash };
    },

    /** BNB: gas to a deposit address before it is swept, or BNB moved to the treasury. A plain transfer: 21,000 gas. */
    async signNative({ to, value, nonce }) {
      const fees = await provider.getFeeData();
      const raw = await wallet.signTransaction({
        type: 0, chainId: BigInt(chainId), to, value, nonce, gasLimit: 21000n, gasPrice: fees.gasPrice,
      });
      return { raw, hash: Transaction.from(raw).hash };
    },

    async broadcast(raw) {
      try {
        await provider.broadcastTransaction(raw);
      } catch (err) {
        // Re-broadcasting a tx the node already has is fine.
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
