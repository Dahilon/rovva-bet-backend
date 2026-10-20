# Bet operations: durable placement decisions (LAUNCH-1 task 1.4)

Backend contract for the frontend. Fake funds only. An *operation* is one deliberate placement attempt identified by the
client's `Idempotency-Key`, scoped by authenticated owner, environment (`ROVVA_ENVIRONMENT`, default `local`) and execution
source (`rovva_fake_money_demo`, or `historical_replay`). The owner always comes from the authenticated principal, never from a request body.

## Terminal decisions

A decision is written once and never changes (database trigger). There are three terminal states and one non-state.

| `state` | `terminal` | Meaning | Money |
|---|---|---|---|
| `accepted` | true | Ticket exists and its stake is held. Ticket, stake posting and this decision commit in one transaction. | Stake held once |
| `rejected` | true | Definitive refusal. Replays return the original reason, even after quotes, prices or funds change. | None |
| `cancelled` | true | The customer abandoned an *unresolved placement attempt*. This is not cancellation or refund of a ticket. | None |
| `not_seen` | **false** | No decision exists yet. Never proof of rejection: the original request may still be in flight. Not stored. | Unknown |

Rejection is recorded only for deliberate business refusals. Timeouts, 5xx, database errors, unrecognised provider failures,
malformed bodies (400/422 before registration) and an empty ticket list are never recorded and never terminal.

## Stable reason codes

`quote_mismatch` (400), `quote_expired` (409), `price_changed` (409), `selection_changed` (409), `market_unavailable` (409),
`insufficient_funds` (original status, normally 422), `stake_out_of_range` (original status, normally 422), `cancelled_by_customer`.
Also `idempotency_conflict` (409, not a stored decision) and `operation_cancelled` (409, replay of a cancelled key).
`error.code` / `body.code` is present on these responses; do not parse the English message.

## Endpoints (all require authentication; anonymous is 401)

### `GET /api/bet-operations/:operationKey`

Key must match `^[A-Za-z0-9:_-]{8,120}$` (else 400 `invalid_operation_key`). Owner-scoped and indexed. Another owner's key is `not_seen`.

```json
{ "operation": { "operationKey": "IDEMP-ABC-123", "state": "accepted", "terminal": true, "reasonCode": null,
  "betId": "BET-...", "createdAt": "...", "resolvedAt": "...", "bet": { "...public ticket..." },
  "accepted": { "stakeMinor": 1000, "currency": "ETB", "oddsDecimal": "2.5000" } } }
```
```json
{ "operation": { "operationKey": "IDEMP-ABC-123", "state": "rejected", "terminal": true, "reasonCode": "quote_expired",
  "betId": null, "message": "Quote expired. Refresh the odds and review the bet.", "httpStatus": 409, "createdAt": "...", "resolvedAt": "..." } }
```
```json
{ "operation": { "operationKey": "IDEMP-ABC-123", "state": "not_seen", "terminal": false, "reasonCode": null, "betId": null } }
```
A `cancelled` operation has `state: "cancelled"`, `reasonCode: "cancelled_by_customer"`, `terminal: true`.

### `POST /api/bet-operations/:operationKey/cancel`

Abandons an unresolved attempt. Serialized against acceptance under the same lock:
- nothing decided yet: records `cancelled` (also when the key was never submitted; the key can then never be accepted). `cancelled: true`.
- already accepted: returns the accepted operation unchanged, `cancelled: false`. Nothing is refunded or voided.
- already rejected or cancelled: returns that decision, `cancelled: false` / `true` respectively. Calling twice is harmless.

Response `200 { "operation": {...}, "cancelled": boolean }`. After cancelling, use a **new** key for any new intent.

### `POST /api/bets` (unchanged URL and request)

- Existing decision is answered first, before quote validation.
- Accepted: `201` for the first request; `200 { duplicate: true, bet, operation, wallet }` for repeats. `operation` is new and additive.
- Rejected replay: the original HTTP status with `{ error, code, operation }`.
- Cancelled key: `409 { code: "operation_cancelled", operation }`.
- Same key, different canonical payload: `409 { code: "idempotency_conflict" }`, no financial effect. Applies to accepted and rejected operations; a cancelled key is cancelled whatever the payload.
- Key shape is now validated (8-120 chars of letters, digits, `-`, `_`, `:`); the app's `IDEMP-XXXX-XXXX` keys already conform.

## Frontend rules

1. Clear a pending attempt **only** after a terminal decision: `accepted` (show the ticket), `rejected` (show the reason; a reviewed new quote needs a **new key**), or `cancelled`.
2. `not_seen`, timeouts, 5xx, 401 and `idempotency_conflict` keep the pending attempt. Resend the original body and key to resolve it.
3. To let a stuck customer move on without a decision from the server, call the cancel endpoint and clear only when it returns `terminal: true`. If it returns `accepted`, show that ticket.
4. Never reuse a key after `rejected` or `cancelled`.

## Storage

Table `bet_operations` (migration `014_bet_operations.sql`), primary key `(user_id, environment, execution_source, operation_key)`,
`fingerprint_version` (1 = server canonical request hash; 0 = copied unchanged from a pre-014 ticket and never recomputed).
Lookups fall back to the `bets (user_id, idempotency_key)` unique index for legacy keys outside the new shape.
