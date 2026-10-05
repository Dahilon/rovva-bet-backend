const PROVIDERS = Object.freeze({
  kalshi: {
    id: 'kalshi',
    name: 'Kalshi',
    baseUrl: 'https://external-api.kalshi.com/trade-api/v2',
    historyRequires: ['seriesTicker', 'marketId'],
  },
  polymarket: {
    id: 'polymarket',
    name: 'Polymarket',
    baseUrl: 'https://data-api.polymarket.com',
    historyRequires: ['marketId'],
  },
});

function providerError(response, provider) {
  if (response.status === 429) throw Object.assign(new Error(`${provider} rate limit reached.`), { statusCode: 429 });
  if (!response.ok) throw Object.assign(new Error(`${provider} returned HTTP ${response.status}.`), { statusCode: response.status >= 500 ? 502 : 400 });
}

function parseTimestamp(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp)) return null;
  return Math.floor(timestamp > 10_000_000_000 ? timestamp / 1000 : timestamp);
}

function parseArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : null; } catch { return null; }
}

function mapPolymarketHistory(payload, marketId) {
  const points = Array.isArray(payload) ? payload : payload?.data;
  if (!Array.isArray(points)) throw new Error('Polymarket returned an invalid price history response.');
  return points.map((point) => ({
    provider: 'polymarket', marketId: String(marketId), outcome: null,
    timestamp: parseTimestamp(point.timestamp), price: Number(point.price),
    resolutionSeconds: Number(point.resolution_seconds ?? point.resolutionSeconds ?? 0) || null,
    volume: null, open: null, high: null, low: null, close: Number(point.price),
  })).filter((point) => point.timestamp !== null && Number.isFinite(point.price));
}

function mapKalshiHistory(payload, marketId) {
  if (!Array.isArray(payload?.candlesticks)) throw new Error('Kalshi returned an invalid candlestick response.');
  return payload.candlesticks.map((candle) => {
    const price = candle.price || {};
    const close = Number(price.close_dollars ?? price.close);
    return {
      provider: 'kalshi', marketId: String(marketId), outcome: 'yes',
      timestamp: parseTimestamp(candle.end_period_ts), price: close,
      resolutionSeconds: null,
      volume: Number(candle.volume_fp ?? 0) || null,
      open: Number(price.open_dollars ?? price.open),
      high: Number(price.high_dollars ?? price.high),
      low: Number(price.low_dollars ?? price.low),
      close,
    };
  }).filter((point) => point.timestamp !== null && Number.isFinite(point.close));
}

export function createMarketDataProviders({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');

  const polymarket = {
    ...PROVIDERS.polymarket,
    async listMarkets({ limit = 100, query = '' } = {}) {
      const url = new URL('https://gamma-api.polymarket.com/markets');
      url.searchParams.set('closed', 'false');
      url.searchParams.set('limit', String(Math.min(500, Math.max(1, Number(limit) || 100))));
      if (query) url.searchParams.set('search', String(query).slice(0, 120));
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      providerError(response, 'Polymarket');
      const payload = await response.json();
      if (!Array.isArray(payload)) throw new Error('Polymarket returned an invalid markets response.');
      return payload.map((market) => ({ provider: 'polymarket', eventId: market.events?.[0]?.id || null, eventTitle: market.events?.[0]?.title || null, marketId: String(market.id), slug: market.slug || null, title: market.question || market.groupItemTitle || market.slug || String(market.id), status: market.closed ? 'closed' : market.active ? 'open' : 'inactive', outcomes: parseArray(market.outcomes), outcomePrices: parseArray(market.outcomePrices), tokenIds: parseArray(market.clobTokenIds), endDate: market.endDate || null }));
    },
    async getHistory({ marketId, start, end, interval = 'max', bucketSeconds } = {}) {
      if (!marketId) throw new Error('Polymarket history requires a token marketId.');
      const url = new URL(`${this.baseUrl}/v2/prices-history`);
      url.searchParams.set('token_id', String(marketId));
      if (start != null) {
        url.searchParams.set('start', String(start));
        if (end != null) url.searchParams.set('end', String(end));
      } else {
        url.searchParams.set('interval', interval);
      }
      if (bucketSeconds != null) url.searchParams.set('bucket_seconds', String(bucketSeconds));
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      providerError(response, 'Polymarket');
      return mapPolymarketHistory(await response.json(), marketId);
    },
  };

  const kalshi = {
    ...PROVIDERS.kalshi,
    async listMarkets({ limit = 100, status = 'open', query = '' } = {}) {
      const url = new URL(`${this.baseUrl}/markets`);
      url.searchParams.set('status', ['open', 'unopened', 'closed', 'settled'].includes(status) ? status : 'open');
      url.searchParams.set('limit', String(Math.min(1000, Math.max(1, Number(limit) || 100))));
      if (query) url.searchParams.set('search', String(query).slice(0, 120));
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      providerError(response, 'Kalshi');
      const payload = await response.json();
      if (!Array.isArray(payload?.markets)) throw new Error('Kalshi returned an invalid markets response.');
      return payload.markets.map((market) => ({ provider: 'kalshi', eventId: market.event_ticker || null, eventTitle: market.event_title || null, marketId: String(market.ticker), seriesTicker: market.series_ticker || null, historyAvailable: Boolean(market.series_ticker), title: market.title || market.subtitle || String(market.ticker), status: market.status || status, yesBid: Number(market.yes_bid_dollars ?? market.yes_bid ?? NaN), yesAsk: Number(market.yes_ask_dollars ?? market.yes_ask ?? NaN), lastPrice: Number(market.last_price_dollars ?? market.last_price ?? NaN), closeTime: market.close_time || null }));
    },
    async getHistory({ marketId, seriesTicker, start, end, periodInterval = 60 } = {}) {
      if (!marketId || !seriesTicker) throw new Error('Kalshi history requires both seriesTicker and marketId.');
      if (start == null || end == null) throw new Error('Kalshi history requires start and end Unix timestamps.');
      const interval = [1, 60, 1440].includes(Number(periodInterval)) ? Number(periodInterval) : 60;
      const url = new URL(`${this.baseUrl}/series/${encodeURIComponent(seriesTicker)}/markets/${encodeURIComponent(marketId)}/candlesticks`);
      url.searchParams.set('start_ts', String(start));
      url.searchParams.set('end_ts', String(end));
      url.searchParams.set('period_interval', String(interval));
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      providerError(response, 'Kalshi');
      return mapKalshiHistory(await response.json(), marketId);
    },
  };

  return { kalshi, polymarket };
}

export function marketDataProviderInfo() {
  return Object.values(PROVIDERS).map(({ id, name, historyRequires }) => ({ id, name, readOnly: true, historyRequires }));
}
