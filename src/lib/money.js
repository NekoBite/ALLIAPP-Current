import { parseUnits, formatUnits } from 'ethers';

export const DECIMALS = 18;

/** "25" | "25.5" | DECIMAL string from MariaDB -> bigint base units. */
export function toUnits(value) {
  const s = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid amount: ${value}`);
  // MariaDB pads DECIMAL(38,18) to 18 places, which parseUnits accepts.
  return parseUnits(s, DECIMALS);
}

/** bigint base units -> decimal string suitable for a DECIMAL(38,18) column and for display. */
export function fromUnits(units) {
  const s = formatUnits(units, DECIMALS);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

export const ZERO = 0n;
