type CacheEntry<T> = { value: T; expiresAt: number };

const cache = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();

export type CacheOutcome = 'hit' | 'shared' | 'miss';
export async function cached<T>(key: string, ttlMs: number, loader: () => Promise<T>, observe?: (state: CacheOutcome) => void): Promise<T> {
    const hit = cache.get(key) as CacheEntry<T> | undefined;
    if (hit && hit.expiresAt > Date.now()) { observe?.('hit'); return hit.value; }
    const pending = inFlight.get(key) as Promise<T> | undefined;
    if (pending) { observe?.('shared'); return pending; }
    observe?.('miss');

    const promise = loader().then(value => {
        if (inFlight.get(key) === promise) {
            // Monthly workspaces use one key per agency and period. Do not retain expired portfolios.
            const now = Date.now();
            for (const [id, entry] of cache) if (entry.expiresAt <= now) cache.delete(id);
            cache.set(key, { value, expiresAt: now + ttlMs });
        }
        return value;
    }).finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
}

export function invalidatePerformanceCache(inmobiliariaId: number) {
    const prefix = `inmobiliaria:${inmobiliariaId}:`;
    for (const key of inFlight.keys()) if (key.startsWith(prefix)) inFlight.delete(key);
    for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}
