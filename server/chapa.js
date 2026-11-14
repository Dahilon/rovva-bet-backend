const API = 'https://api.chapa.global/v2';

function configurationError() {
  const key = process.env.CHAPA_SECRET_KEY || '';
  const isTestSecret = key.startsWith('CHAPA_TEST_PRIV_');
  if (process.env.NODE_ENV === 'production' || process.env.ROVVA_CHAPA_MODE !== 'test' || !isTestSecret) {
    return Object.assign(new Error('Chapa test mode is not configured. Set ROVVA_CHAPA_MODE=test and a Chapa test private key in the backend environment.'), { statusCode: 503 });
  }
  return null;
}

async function chapaRequest(path, { method = 'GET', body, headers = {}, fetchImpl = fetch, allowProviderFailure = false } = {}) {
  const error = configurationError();
  if (error) throw error;
  let response;
  try {
    response = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.CHAPA_SECRET_KEY}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw Object.assign(new Error('Chapa could not be reached or timed out. Check transaction status before retrying.'), { statusCode: 502 });
  }
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok || String(payload.status || '').toLowerCase() === 'error' || (!allowProviderFailure && String(payload.status || '').toLowerCase() === 'failed')) {
    const message = String(payload.message || payload.error?.message || payload.error || 'Chapa rejected the test request.').slice(0, 180);
    throw Object.assign(new Error(message), { statusCode: response.status >= 400 && response.status < 500 ? 400 : 502 });
  }
  return payload;
}

function normalizeStatus(value, { payout = false } = {}) {
  const status = String(value || 'pending').trim().toLowerCase();
  if (['success', 'completed'].includes(status)) return 'success';
  // An incomplete or reversed payout is not proof that a held amount can be spent again.
  if (payout && ['incomplete', 'reversed'].includes(status)) return 'pending';
  if (['failed', 'cancelled', 'incomplete', 'blocked', 'reversed', 'otp_failed'].includes(status)) return 'failed';
  if (payout && ['processing', 'auth_needed', 'otp_needed'].includes(status)) return 'pending';
  return 'pending';
}

function extractCheckoutReference(checkoutUrl) {
  try {
    const url = new URL(checkoutUrl);
    const match = url.pathname.match(/\/payment\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch { return null; }
}

function internationalPhone(phoneNumber) {
  const value = String(phoneNumber || '').replace(/[\s()-]/g, '');
  if (/^0[79]\d{8}$/.test(value)) return `+251${value.slice(1)}`;
  if (/^\+251[79]\d{8}$/.test(value)) return value;
  return value;
}

export function chapaTestModeEnabled() {
  return !configurationError();
}

export async function initializeChapaDeposit({ amount, email, firstName, lastName, phoneNumber, txRef, returnUrl, fetchImpl = fetch }) {
  let secureReturnUrl;
  try {
    const parsedReturnUrl = new URL(returnUrl);
    if (parsedReturnUrl.protocol === 'https:') secureReturnUrl = parsedReturnUrl.toString();
  } catch {}
  const body = {
    // Chapa v2 payment amounts are expressed in the currency's major unit
    // (e.g. 100 means ETB 100), matching its hosted-payment examples.
    amount: Number(Number(amount).toFixed(2)),
    currency: 'ETB',
    merchant_reference: txRef,
    customer: {
      first_name: firstName || 'Rovva',
      last_name: lastName || 'Test User',
      ...(email ? { email } : {}),
      ...(phoneNumber ? { phone_number: internationalPhone(phoneNumber) } : {}),
    },
    meta: { app: 'rovva', environment: 'test', merchant_reference: txRef },
    ...(secureReturnUrl ? { return_url: secureReturnUrl } : {}),
  };
  const payload = await chapaRequest('/payments/hosted', { method: 'POST', body, fetchImpl });
  const checkoutUrl = payload.data?.checkout_url;
  if (!checkoutUrl || !/^https:\/\/checkout\.chapa\.(?:co|global)\//.test(checkoutUrl)) {
    throw Object.assign(new Error('Chapa did not return a trusted hosted checkout URL.'), { statusCode: 502 });
  }
  return {
    checkoutUrl,
    providerReference: payload.data?.chapa_reference || payload.data?.reference || extractCheckoutReference(checkoutUrl),
  };
}

export async function verifyChapaDeposit(reference, { fetchImpl = fetch } = {}) {
  const payload = await chapaRequest(`/payments/${encodeURIComponent(reference)}/verify`, { fetchImpl, allowProviderFailure: true });
  const data = payload.data || {};
  return {
    status: normalizeStatus(data.status || payload.status),
    amount: data.amount == null ? NaN : Number(data.amount),
    currency: String(data.currency || ''),
    mode: String(data.mode || ''),
    merchantReference: String(data.merchant_reference || ''),
    providerReference: data.chapa_reference || null,
  };
}

export async function listChapaBanks({ fetchImpl = fetch } = {}) {
  const payload = await chapaRequest('/payouts/banks?country=ET', { fetchImpl });
  const banks = Array.isArray(payload.data?.items) ? payload.data.items : Array.isArray(payload.data) ? payload.data : [];
  return banks
    .filter((bank) => bank.is_active !== false)
    .map((bank) => ({ id: bank.bank_slug ?? bank.bank_code ?? bank.code ?? bank.id, name: bank.bank_name ?? bank.name, type: bank.type }))
    .filter((bank) => typeof bank.id === 'string' && bank.id.length > 0 && bank.name);
}

export async function initiateChapaTestTransfer({ amount, bankSlug, bankName, accountName, accountNumber, reference, idempotencyKey, fetchImpl = fetch }) {
  const slug = String(bankSlug || '').trim();
  if (!slug) throw Object.assign(new Error('Choose a supported Chapa test payout destination.'), { statusCode: 400 });
  const payload = await chapaRequest('/payouts', {
    method: 'POST',
    fetchImpl,
    allowProviderFailure: true,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    body: {
      amount: Number(Number(amount).toFixed(2)),
      currency: 'ETB',
      merchant_reference: reference,
      account: { account_name: accountName, account_number: accountNumber, bank_slug: slug, ...(bankName ? { bank_name: bankName } : {}) },
      reason: 'Rovva test-mode wallet withdrawal',
      meta: { app: 'rovva', environment: 'test', merchant_reference: reference },
    },
  });
  return {
    status: normalizeStatus(payload.data?.status || payload.status, { payout: true }),
    providerReference: payload.data?.chapa_reference || payload.data?.reference || null,
  };
}

export async function verifyChapaTransfer(reference, { fetchImpl = fetch } = {}) {
  const payload = await chapaRequest(`/payouts/${encodeURIComponent(reference)}/verify`, { fetchImpl, allowProviderFailure: true });
  const data = payload.data || {};
  return {
    status: normalizeStatus(data.status || payload.status, { payout: true }),
    amount: data.amount == null ? null : Number(data.amount),
    currency: String(data.currency || ''),
    merchantReference: String(data.merchant_reference || ''),
    providerReference: data.chapa_reference || null,
  };
}
