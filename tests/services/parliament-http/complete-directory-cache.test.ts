/**
 * @fileoverview Completed-directory publication, expiration, cloning and cancellation.
 * @module tests/services/parliament-http/complete-directory-cache.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompleteDirectoryCache } from '@/services/parliament-http/complete-directory-cache.js';

afterEach(() => vi.restoreAllMocks());

describe('CompleteDirectoryCache', () => {
  it('expires one hour after completion and clones the directory on both fill and hit', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const cache = new CompleteDirectoryCache<string, { details: { id: number } }>();
    const signal = new AbortController().signal;
    const load = vi.fn(async () => {
      now.mockReturnValue(100);
      return { details: { id: 17 } };
    });
    const first = await cache.read('bodies', signal, load);
    first.details.id = 99;
    now.mockReturnValue(3_600_099);
    const cached = await cache.read('bodies', signal, load);
    expect(cached.details.id).toBe(17);
    cached.details.id = 98;
    expect((await cache.read('bodies', signal, load)).details.id).toBe(17);
    expect(load).toHaveBeenCalledTimes(1);

    now.mockReturnValue(3_600_100);
    await cache.read('bodies', signal, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('peeks a warm cloned entry without triggering a load and returns undefined once expired', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const cache = new CompleteDirectoryCache<string, { id: string }>();
    expect(cache.peek('registers')).toBeUndefined();
    await cache.read('registers', new AbortController().signal, async () => ({ id: '832' }));
    const peeked = cache.peek('registers');
    expect(peeked).toEqual({ id: '832' });
    if (peeked) peeked.id = 'mutated';
    expect(cache.peek('registers')).toEqual({ id: '832' });
    now.mockReturnValue(3_600_000);
    expect(cache.peek('registers')).toBeUndefined();
  });

  it('evicts expired entries on peek and sweeps expired keys on subsequent writes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const cache = new CompleteDirectoryCache<string, number>();
    const signal = new AbortController().signal;
    await cache.read('a', signal, async () => 1);
    await cache.read('b', signal, async () => 2);
    await cache.read('c', signal, async () => 3);
    now.mockReturnValue(3_600_000);
    expect(cache.peek('a')).toBeUndefined();
    const internal = (cache as unknown as { entries: Map<string, unknown> }).entries;
    expect(internal.has('a')).toBe(false);
    await cache.read('d', signal, async () => 4);
    expect([...internal.keys()]).toEqual(['d']);
  });

  it('keeps independent fills and prevents an older read from replacing a newer successful result', async () => {
    const cache = new CompleteDirectoryCache<string, number>();
    const firstSignal = new AbortController().signal;
    const secondSignal = new AbortController().signal;
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    const slow = cache.read('bodies', firstSignal, () => first.promise);
    const fast = cache.read('bodies', secondSignal, () => second.promise);
    second.resolve(20);
    expect(await fast).toBe(20);
    first.resolve(10);
    expect(await slow).toBe(10);
    const unexpectedLoad = vi.fn(async () => 30);
    expect(await cache.read('bodies', firstSignal, unexpectedLoad)).toBe(20);
    expect(unexpectedLoad).not.toHaveBeenCalled();
  });

  it('does not publish an aborted fill and rejects an aborted caller on a hit', async () => {
    const cache = new CompleteDirectoryCache<string, number>();
    const controller = new AbortController();
    const signal = new AbortController().signal;
    const partial = Promise.withResolvers<number>();
    const pending = cache.read('bodies', controller.signal, () => partial.promise);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    partial.resolve(10);
    await rejected;
    const load = vi.fn(async () => 20);
    expect(await cache.read('bodies', signal, load)).toBe(20);
    await expect(cache.read('bodies', controller.signal, load)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(load).toHaveBeenCalledTimes(1);
  });
});
