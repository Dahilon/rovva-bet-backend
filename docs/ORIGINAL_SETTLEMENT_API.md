# Original settlement delivery (LAUNCH-1 task 1.6)

Date: 19 October 2026. Internal fake-money behavior, not a BetConstruct API contract. Requires migration 015. Real payment/sportsbook execution remains disabled.

## Existing endpoint, extended contract

`POST /api/bets/:id/settle` still requires a principal, owner-scoped ticket lookup and existing settlement-operator capability (or the existing trusted replay validation). Body userId/source/environment do not choose ownership or authority. The endpoint is not a generic cross-customer provider callback; that adapter remains later work.

```json
{
  "result": "won",
  "sourceResultId": "fixture-result-123",
  "resultVersion": 1,
  "finality": "confirmed",
  "reason": "Confirmed full-match fixture result"
}
```

Supported original outcomes: won, lost, full void, and cancelled under the local approved full-stake-refund rule. Do not equate a cancelled match or cancelled pending placement with a settled cancelled ticket. Other versions, nonfinal results, partial factors and caller-calculated payout overrides are refused. Accepted ticket terms determine money; callers do not choose the amount.

`sourceResultId` accepts 1–160 ASCII letters/digits/colon/underscore/hyphen. Server derives environment and source (`rovva_internal_result` or `historical_replay`). Identity is scoped per environment/source/ticket/result ID. Multiple tickets may share a market result identifier. Canonical fingerprint v1 covers ticket ID, result version, result and reason, excluding retry-time timestamps. Changing reason under the same identity is a conflict, not an identical retry.

Compatibility: missing sourceResultId becomes `legacy:<ticket ID>`; missing version becomes 1 and missing finality preserves the existing trusted operator contract. This does NOT mean an external provider's provisional result is confirmed. Older settlements are not assigned fabricated identities or backfilled receipts. Reapplying an already final legacy ticket without matching recorded evidence returns conflict; no second payout.

## Receipt

HTTP 200 returns `duplicate`, `delivery`, the original `settlement`, the historical post-settlement `bet` snapshot and `ledgerEntry`, and a **current** wallet snapshot. Duplicate replays do not insert financial entries. A loss has null ledgerEntry because no positive return exists, but its ticket/settlement and original stake-consumption entries remain recorded.

`delivery` contains sourceResultId, resultVersion, server-selected source and environment. Settlement has stable id, betId, result, creditMinor (gross returned), createdAt and reason. Net P/L is creditMinor minus accepted stakeMinor for this original full settlement. The gross return includes stake; do not add it again. Neither receipt balances nor accepted odds should be rewritten using later market data.

Matching source identity and fingerprint returns the stored receipt even after backend restart. Same identity/different fingerprint, different original identity for an already final ticket, or legacy final ticket without a matching receipt returns 409 `settlement_conflict`. Those cases require reviewed correction handling, not blind retry with a new result ID.

Other codes: `unsupported_settlement` (422), `settlement_version_unsupported` (409), `settlement_not_final` (409), `stake_hold_conflict` (409). Authorization remains 401/403 and private ticket lookup 404. Temporary/unknown failures are not definitive financial rejection; recover the exact result identity.

## Storage and transaction boundary

`original_settlement_receipts` has immutable source identity, fingerprint version/hash, owner, ticket, settlement reference and JSON receipt. One original receipt per ticket. A database trigger forbids update/delete. No new ledger implementation, no balance overwrite, no clearing old evidence to permit a correction.

The existing store transaction locks the owner-scoped ticket, rechecks any original receipt, writes original settlement/status, consumes exactly one matching held stake, posts return, inserts required audit and immutable receipt, then commits. Receipt/audit persistence failure rolls all attempted financial changes back. Concurrent identical deliveries recover one receipt; changed originals conflict. JSON fixtures mirror receipts for compatibility but are not PostgreSQL evidence.

Cash-out remains its separate quote flow. Corrections, reversed results, partial grading and supplier-specific ordering belong to subsequent work. They must not update/delete this original evidence.
