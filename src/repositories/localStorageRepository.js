export function createLocalStorageRepository(storage = globalThis.localStorage) {
  const memory = new Map();
  const read = (key) => {
    try { return storage?.getItem(key) ?? memory.get(key) ?? null; } catch { return memory.get(key) ?? null; }
  };
  const write = (key, value) => {
    memory.set(key, value);
    try { storage?.setItem(key, value); } catch { /* memory fallback keeps demo mode usable */ }
  };
  return {
    get(key, fallback = null) {
      try { return JSON.parse(read(key)) ?? fallback; } catch { return fallback; }
    },
    set(key, value) { write(key, JSON.stringify(value)); },
    remove(key) { memory.delete(key); try { storage?.removeItem(key); } catch { /* noop */ } },
  };
}
