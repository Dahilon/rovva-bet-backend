/**
 * ETB money is represented as integer minor units throughout the domain.
 * The UI may still display decimal ETB values, but domain calculations never
 * add or subtract floating-point wallet amounts.
 */
export const MINOR_UNITS_PER_ETB = 100;

export function toMinorUnits(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) throw new Error('Money amount must be finite.');
  return Math.round(value * MINOR_UNITS_PER_ETB);
}

export function fromMinorUnits(amountMinor) {
  if (!Number.isInteger(amountMinor)) throw new Error('Minor-unit money must be an integer.');
  return amountMinor / MINOR_UNITS_PER_ETB;
}

export function addMoney(...amountsMinor) {
  return amountsMinor.reduce((sum, amount) => {
    if (!Number.isInteger(amount)) throw new Error('Minor-unit money must be an integer.');
    return sum + amount;
  }, 0);
}

export function multiplyMoney(amountMinor, multiplier) {
  if (!Number.isInteger(amountMinor) || !Number.isFinite(Number(multiplier))) {
    throw new Error('Money multiplication requires an integer amount and finite multiplier.');
  }
  return Math.round(amountMinor * Number(multiplier));
}

export function formatMinorUnits(amountMinor, currency = 'ETB') {
  return `${currency} ${fromMinorUnits(amountMinor).toFixed(2)}`;
}
