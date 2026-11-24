import { Interface, JsonRpcProvider, isAddress } from 'ethers';

const ERC20 = new Interface(['function balanceOf(address owner) view returns (uint256)']);

/**
 * Read-only chain access for the web server: token balances of any address (a member's own wallet, their deposit
 * address) and transaction receipts (crediting a missed deposit from the back office). It never signs anything.
 *
 * Balances are cached for `ttlMs` per (token, address), so a member reopening the wallet, or staff paging through
 * members, costs at most one eth_call per address a minute. Returns null from a balance read when no RPC is set or the
 * RPC fails: the page shows "not available" instead of failing.
 */
export function createChainReader({ rpcUrl, chainId = 56, usdtAddress, alliAddress = '', ttlMs = 60_000, log = console }) {
  if (!rpcUrl) return null;
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  const cache = new Map();
  const tokens = { USDT: usdtAddress, ALLI: alliAddress };

  async function tokenBalance(token, address) {
    const contract = tokens[token];
    if (!contract || !address || !isAddress(address)) return null;
    const key = `${token}:${address.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && hit.at > Date.now() - ttlMs) return hit.value;
    try {
      const out = await provider.call({ to: contract, data: ERC20.encodeFunctionData('balanceOf', [address]) });
      const value = ERC20.decodeFunctionResult('balanceOf', out)[0];
      cache.set(key, { at: Date.now(), value });
      if (cache.size > 5_000) cache.delete(cache.keys().next().value);
      return value;
    } catch (err) {
      log.warn?.({ err: err.shortMessage || err.message }, 'chain read failed');
      return null;
    }
  }

  return {
    provider,
    alliBalance: (address) => tokenBalance('ALLI', address),
    usdtBalance: (address) => tokenBalance('USDT', address),
  };
}
