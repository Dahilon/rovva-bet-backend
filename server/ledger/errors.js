export class LedgerError extends Error {
  constructor(message, { statusCode = 409, code = 'ledger_error' } = {}) {
    super(message);
    this.name = 'LedgerError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const insufficientFunds = (message = 'Insufficient wallet balance.') => new LedgerError(message, { statusCode: 409, code: 'insufficient_funds' });
export const illegalTransition = (kind, from, to, id) => new LedgerError(`Illegal ${kind} transition ${from} -> ${to} for transaction ${id}.`, { statusCode: 409, code: 'illegal_transition' });
export const unbalanced = (total) => new LedgerError(`Ledger legs must sum to zero (off by ${total}).`, { statusCode: 422, code: 'unbalanced' });
