import { Wallet, JsonRpcProvider, Interface, Transaction } from 'ethers';

const ERC20 = new Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/**
 * Chain adapter for the treasury hot wallet, used by the payout worker only: it pays withdrawals in USDT and is the
 * gas tank that sends BNB to deposit addresses before they are swept. Only the payout worker process loads
 * PAYOUT_PRIVATE_KEY (the treasury's key); the web server never does.
 */
export function createPayoutWallet({ rpcUrl, privateKey, usdtAddress, chainId = 56 }) {
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const wallet = new Wallet(privateKey, provider);

  return {
    address: wallet.address,

    async getUsdtBalance() {
      const out = await provider.call({ to: usdtAddress, data: ERC20.encodeFunctionData('balanceOf', [wallet.address]) });
      return ERC20.decodeFunctionResult('balanceOf', out)[0];
    },

    getNativeBalance: () => provider.getBalance(wallet.address),
    getBlockNumber: () => provider.getBlockNumber(),
    getNonce: (blockTag) => provider.getTransactionCount(wallet.address, blockTag),

    async signTransfer({ to, amount, nonce }) {
      const data = ERC20.encodeFunctionData('transfer', [to, amount]);
      const [gas, fees] = await Promise.all([
        provider.estimateGas({ from: wallet.address, to: usdtAddress, data }),
        provider.getFeeData(),
      ]);
      const raw = await wallet.signTransaction({
        type: 0,
        chainId: BigInt(chainId),
        to: usdtAddress,
        data,
        nonce,
        gasLimit: (gas * 12n) / 10n, // 20% headroom
        gasPrice: fees.gasPrice,
      });
      return { raw, hash: Transaction.from(raw).hash };
    },

    /** BNB (gas) to a deposit address before it is swept. A plain transfer: 21,000 gas. */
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
