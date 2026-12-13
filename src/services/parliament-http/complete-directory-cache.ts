/**
 * @fileoverview In-memory cache for complete Parliament reference and Browse directories.
 * @module services/parliament-http/complete-directory-cache
 */

const DIRECTORY_TTL_MS = 60 * 60 * 1000;

/** Stores only successful reads. Active reads use independent caller signals. */
export class CompleteDirectoryCache<Key, Value> {
  private readonly entries = new Map<Key, { value: Value; expiresAt: number; read: number }>();
  private readSequence = 0;

  /** Return a cloned non-expired cached entry without triggering a load, or undefined if absent/expired. */
  peek(key: Key): Value | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return structuredClone(entry.value);
  }

  /** A rejected warm entry triggers one fresh read, whose result is returned even if it also misses. */
  async read(
    key: Key,
    signal: AbortSignal,
    load: () => Promise<Value>,
    accepts?: (value: Value) => boolean,
  ): Promise<Value> {
    signal.throwIfAborted();
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > Date.now() && (accepts === undefined || accepts(entry.value)))
      return structuredClone(entry.value);

    const read = ++this.readSequence;
    const value = await load();
    signal.throwIfAborted();
    const now = Date.now();
    for (const [existingKey, existing] of this.entries) {
      if (existing.expiresAt <= now) this.entries.delete(existingKey);
    }
    const current = this.entries.get(key);
    // A slow read cannot replace a directory from a newer successful read.
    if (!current || current.read < read) {
      this.entries.set(key, { value, expiresAt: now + DIRECTORY_TTL_MS, read });
    }
    return structuredClone(value);
  }
}
