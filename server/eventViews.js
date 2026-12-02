// Response shapes for event endpoints. The list is polled constantly on metered mobile data, so it carries only
// what cards need; the full history and markets are served by the single-event endpoint.
import { demoProbabilityHistory } from './demoHistory.js';

const LIST_HISTORY_BUCKETS = 24;
const roundTo = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

export function roundHistory(history) {
  if (!Array.isArray(history)) return history;
  return history.map((point) => Object.fromEntries(Object.entries(point).map(([key, value]) => [key, key !== 'time' && Number.isFinite(value) ? roundTo(value) : value])));
}

// Keeps the first and last point plus the extremes of each time bucket, so spikes and suspensions survive downsampling.
export function downsampleHistory(history, buckets = LIST_HISTORY_BUCKETS) {
  if (!Array.isArray(history) || history.length <= buckets * 4) return history;
  const keys = ['home', 'away'];
  const keep = new Set([0, history.length - 1]);
  const size = history.length / buckets;
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = Math.floor(bucket * size);
    const end = Math.min(history.length, Math.floor((bucket + 1) * size));
    for (const key of keys) {
      let min = -1; let max = -1;
      for (let index = start; index < end; index += 1) {
        const value = history[index]?.[key];
        if (!Number.isFinite(value)) continue;
        if (min === -1 || value < history[min][key]) min = index;
        if (max === -1 || value > history[max][key]) max = index;
      }
      if (min !== -1) keep.add(min);
      if (max !== -1) keep.add(max);
    }
  }
  return [...keep].sort((a, b) => a - b).map((index) => history[index]);
}

export function toListEvent(event) {
  const { availableMarkets, probabilityHistory, ...card } = event;
  return { ...card, probabilityHistory: downsampleHistory(roundHistory(probabilityHistory)), slim: true };
}

export function toDetailEvent(event) {
  if (event.provider === 'mock' && !Array.isArray(event.probabilityHistory)) {
    return {
      ...event,
      historyKind: 'synthetic',
      historySource: 'Synthetic demo history for interface testing only',
      probabilityHistory: demoProbabilityHistory(event),
    };
  }
  return { ...event, probabilityHistory: roundHistory(event.probabilityHistory) };
}
