/**
 * Provider-neutral contracts. JavaScript cannot enforce interfaces at runtime,
 * so these functions document the required shape used by the application.
 */
export const SPORTSBOOK_PROVIDER_METHODS = Object.freeze([
  'getEvents', 'getEvent', 'getMarkets', 'getQuote', 'placeBet', 'getBetStatus', 'getResults',
]);

export const SUPPORTING_PROVIDER_CONTRACTS = Object.freeze([
  'PaymentProvider',
  'KYCProvider',
  'IdentityProvider',
  'NotificationProvider',
  'RegulatoryReportingProvider',
]);

export function assertProviderContract(provider) {
  for (const method of SPORTSBOOK_PROVIDER_METHODS) {
    if (typeof provider?.[method] !== 'function') throw new Error(`Sportsbook provider is missing ${method}().`);
  }
  return provider;
}
