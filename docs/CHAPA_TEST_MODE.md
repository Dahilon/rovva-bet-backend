# Chapa developer-mode integration

This integration is sandbox-only and uses Chapa API v2 at `https://api.chapa.global/v2`. Rovva production real-money features remain disabled (`REAL_MONEY_ENABLED = false`); the Chapa adapter refuses production or non-test credentials. A verified Chapa sandbox payment/payout updates only the Rovva fake ETB wallet and is labeled as a test ledger entry.

## Local setup

1. In Chapa Dashboard, switch to Test Mode. Use the test private/secret key (dashboard format begins `CHAPA_TEST_PRIV_`). Do not use or paste a live key. The public and encryption keys are not used by Rovva's hosted-checkout flow.
2. Put the key in `rovva-bet-backend/.env`, not the frontend `.env`:

   ```dotenv
   ROVVA_CHAPA_MODE=test
   CHAPA_SECRET_KEY=CHAPA_TEST_PRIV_your-test-key
   CHAPA_WEBHOOK_SECRET=generate-a-long-random-webhook-secret
   ROVVA_FRONTEND_URL=http://127.0.0.1:5173
   ```

3. Start the local PostgreSQL service, then run `npm run db:migrate` from `rovva-bet-backend/` and restart the backend.
4. Use Rovva's local development login. Enter a 10-digit Ethiopian number (`09xxxxxxxx` or `07xxxxxxxx`); the backend converts it to international `+251...` format. Deposit creates a hosted v2 checkout with a unique `merchant_reference`, then verifies the Chapa reference server-side before crediting the fake wallet. A browser redirect alone never credits funds.
5. Withdrawals use `POST /v2/payouts`. Select an active destination from Chapa's bank list and use only Chapa-approved test account details. Payouts are asynchronous: a created payout is pending until v2 verification or a signed webhook confirms its final state. Rovva reserves the fake-wallet amount before submitting; a verified failure releases it. An ambiguous timeout remains pending/reserved until reconciled to avoid duplicate payouts. Rovva does not persist the account number.

For checkout testing, use only the test payment methods and test phone numbers listed in Chapa's [official testing docs](https://developer.chapa.co/test/testing-mobile) and [test card docs](https://developer.chapa.co/test/testing-cards). Chapa documents those as sandbox inputs; do not use actual customer payment details.

For Chapa to reach the local webhook, expose the backend through a temporary public HTTPS tunnel and set the dashboard webhook URL to `https://<tunnel-host>/api/payments/chapa/webhook`. Configure the same private webhook secret in Chapa and `CHAPA_WEBHOOK_SECRET`. The handler verifies `x-chapa-signature` as HMAC-SHA256 over the exact raw request bytes before parsing, then re-verifies the payment/payout and applies an idempotent ledger change. Chapa cannot reach a localhost URL.

## Safety boundaries

- Browser code never receives the Chapa secret.
- Backend endpoints require the app's authenticated or local development identity and are disabled in production.
- Test requests use `ETB`, generated Rovva merchant references, provider idempotency keys, and server-side reference/amount/currency verification.
- No live key fallback, real-money bet, or production payout path is implemented.
- Chapa sandbox access does not mean Chapa has approved Rovva's business category or that the integration is authorized for live gambling-related payments. Confirm provider and legal approval before any live use.
- Chapa identifies gambling and online casinos as high-risk sectors. Do not infer live payment acceptance from test-key behavior; obtain explicit written underwriting/merchant-category approval and any required licensing before enabling live funds.

## Endpoints

- `POST /api/wallet/chapa/deposits` — initialize hosted checkout.
- `GET /api/wallet/chapa/deposits/:txRef` — verify provider status and idempotently apply a verified test result to the fake wallet ledger.
- `GET /api/wallet/chapa/banks` — retrieve active Ethiopia payout destinations (`bank_slug`) in test mode.
- `POST /api/wallet/chapa/withdrawals` — reserve fake-wallet funds, create a v2 test payout, then finalize or release the reservation after status verification.
- `GET /api/wallet/chapa/withdrawals/:txRef` — reconcile a pending transfer and finalize or release its fake-wallet reserve.
- `POST /api/payments/chapa/webhook` — authenticate signed provider events and re-verify before idempotent processing.

Rovva stores the Chapa reference returned by initialization (or extracted from the returned hosted-checkout URL) and uses that reference for payment verification. Unknown references and provider/network errors are never treated as successful payments.

Refund and reversal webhooks are authenticated and surfaced as `reconciliationRequired`; the demo ledger does not yet perform an automatic debit/recovery when a previously credited deposit is refunded or reversed. Build and test that accounting/review flow before any live-payment consideration. Transfer OTP/server approval behavior is also merchant-account configured and must be confirmed with Chapa rather than inferred from sandbox test transfers.
