import { HDNodeWallet, getAddress, isAddress } from 'ethers';

/**
 * Deposit address for a user, derived from the account-level xpub (m/44'/60'/0') at 0/<index>.
 * The sweeper holds the matching seed elsewhere and derives the same keys at m/44'/60'/0'/0/<index>.
 */
export function depositAddressFor(xpub, index) {
  if (!xpub) throw new Error('DEPOSIT_XPUB is not configured');
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error('Invalid derivation index');
  const node = HDNodeWallet.fromExtendedKey(xpub);
  if (node instanceof HDNodeWallet) {
    // Refuse an xprv: the web server must never hold spending keys.
    throw new Error('DEPOSIT_XPUB must be an extended PUBLIC key (xpub), not a private key');
  }
  return node.derivePath(`0/${index}`).address;
}

export function normaliseAddress(addr) {
  if (typeof addr !== 'string' || !isAddress(addr)) return null;
  return getAddress(addr);
}
