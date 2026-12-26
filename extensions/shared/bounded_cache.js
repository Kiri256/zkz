'use strict';

/** 创建带条目数、总字节和 TTL 限制的 LRU 缓存，返回统一访问接口。扩展宿主或测试线程调用。 */
function createBoundedCache(options) {
  const opts = options || {};
  const maxEntries = Math.max(0, opts.maxEntries == null ? 16 : Number(opts.maxEntries) || 0);
  const maxBytes = opts.maxBytes == null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Number(opts.maxBytes) || 0);
  const ttlMs = Math.max(0, Number(opts.ttlMs) || 0);
  const sizeOf = typeof opts.sizeOf === 'function' ? opts.sizeOf : () => 1;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const entries = new Map();
  let totalBytes = 0;

  /** 删除失效项并返回剩余总字节。内部淘汰与状态查询调用。 */
  function prune(at) {
    for (const [key, item] of entries) {
      if (!item.expiresAt || item.expiresAt > at) continue;
      totalBytes -= item.bytes;
      entries.delete(key);
    }
    return totalBytes;
  }

  /** 按 LRU 顺序淘汰最旧项，直到满足条目数和字节上限。内部写入调用。 */
  function trim() {
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const first = entries.entries().next().value;
      if (!first) break;
      entries.delete(first[0]);
      totalBytes -= first[1].bytes;
    }
  }

  return {
    /** 读取未过期值并刷新 LRU 顺序；不存在返回 undefined。 */
    get(key) {
      const at = now();
      const item = entries.get(key);
      if (!item) return undefined;
      if (item.expiresAt && item.expiresAt <= at) {
        entries.delete(key);
        totalBytes -= item.bytes;
        return undefined;
      }
      entries.delete(key);
      entries.set(key, item);
      return item.value;
    },
    /** 写入值；单项超过字节上限或缓存容量为零时返回 false。 */
    set(key, value, writeOptions) {
      const write = writeOptions || {};
      const bytes = Math.max(0, Number(write.bytes != null ? write.bytes : sizeOf(value)) || 0);
      const entryTtl = write.ttlMs != null ? Math.max(0, Number(write.ttlMs) || 0) : ttlMs;
      const previous = entries.get(key);
      if (previous) {
        totalBytes -= previous.bytes;
        entries.delete(key);
      }
      if (!maxEntries || bytes > maxBytes) {
        trim();
        return false;
      }
      const at = now();
      entries.set(key, { value: value, bytes: bytes, expiresAt: entryTtl ? at + entryTtl : 0 });
      totalBytes += bytes;
      trim();
      return entries.has(key);
    },
    /** 删除指定键并返回是否确实存在。 */
    delete(key) {
      const previous = entries.get(key);
      if (!previous) return false;
      entries.delete(key);
      totalBytes -= previous.bytes;
      return true;
    },
    /** 清空全部缓存并返回删除条数。 */
    clear() {
      const count = entries.size;
      entries.clear();
      totalBytes = 0;
      return count;
    },
    /** 清理过期项并返回当前条目数。 */
    prune() {
      prune(now());
      return entries.size;
    },
    /** 返回当前条目数、总字节、容量和时间配置。 */
    status() {
      prune(now());
      return { entries: entries.size, bytes: totalBytes, maxEntries: maxEntries, maxBytes: maxBytes, ttlMs: ttlMs };
    }
  };
}

module.exports = { createBoundedCache };
