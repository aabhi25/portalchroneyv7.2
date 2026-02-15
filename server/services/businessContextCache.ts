interface CacheEntry<T> {
  data: T;
  timestamp: number;
  lastAccessed: number; // For LRU tracking
}

export class BusinessContextCache {
  private cache: Map<string, CacheEntry<any>> = new Map();
  private readonly TTL_MS = 5 * 60 * 1000; // 5 minutes
  private readonly MAX_ENTRIES = 100; // Maximum cache size to prevent memory leaks

  // Cache key prefixes for different data types
  static readonly KEYS = {
    WIDGET_SETTINGS: (businessAccountId: string) => `widget:${businessAccountId}`,
    FAQ_LIST: (businessAccountId: string) => `faqs:${businessAccountId}`,
    BUSINESS_CONTEXT: (businessAccountId: string) => `context:${businessAccountId}`,
    INTRO_MESSAGE: (businessAccountId: string) => `intro:${businessAccountId}`,
    WA_BUSINESS_CONTEXT: (businessAccountId: string) => `wa-context:${businessAccountId}`,
  };

  // Invalidation patterns for business account updates
  invalidateBusinessCache(businessAccountId: string) {
    const patterns = [
      new RegExp(`^widget:${businessAccountId}$`),
      new RegExp(`^faqs:${businessAccountId}$`),
      new RegExp(`^context:${businessAccountId}$`),
      new RegExp(`^intro:${businessAccountId}$`),
      new RegExp(`^wa-context:${businessAccountId}$`),
    ];
    for (const pattern of patterns) {
      this.invalidatePattern(pattern);
    }
  }

  async getOrFetch<T>(
    key: string,
    fetchFn: () => Promise<T>
  ): Promise<T> {
    const now = Date.now();
    const cached = this.cache.get(key);

    if (cached && (now - cached.timestamp) < this.TTL_MS) {
      // Update last accessed time for LRU
      cached.lastAccessed = now;
      console.log(`[Cache HIT] ${key} (age: ${Math.round((now - cached.timestamp) / 1000)}s)`);
      return cached.data as T;
    }

    console.log(`[Cache MISS] ${key} - fetching fresh data`);
    const data = await fetchFn();
    
    // Evict LRU entry if cache is full
    if (this.cache.size >= this.MAX_ENTRIES) {
      this.evictLRU();
    }
    
    this.cache.set(key, {
      data,
      timestamp: now,
      lastAccessed: now
    });

    return data;
  }

  private evictLRU() {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;

    for (const [key, entry] of Array.from(this.cache.entries())) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      this.cache.delete(oldestKey);
      console.log(`[Cache LRU EVICT] Removed "${oldestKey}" (size: ${this.cache.size}/${this.MAX_ENTRIES})`);
    }
  }

  invalidate(key: string) {
    this.cache.delete(key);
    console.log(`[Cache INVALIDATE] ${key}`);
  }

  invalidatePattern(pattern: RegExp) {
    let count = 0;
    for (const key of Array.from(this.cache.keys())) {
      if (pattern.test(key)) {
        this.cache.delete(key);
        count++;
      }
    }
    console.log(`[Cache INVALIDATE PATTERN] ${pattern} - removed ${count} entries`);
  }

  clear() {
    const size = this.cache.size;
    this.cache.clear();
    console.log(`[Cache CLEAR] Removed ${size} entries`);
  }

  private cleanupExpired() {
    const now = Date.now();
    let removed = 0;
    
    for (const [key, entry] of Array.from(this.cache.entries())) {
      if ((now - entry.timestamp) >= this.TTL_MS) {
        this.cache.delete(key);
        removed++;
      }
    }
    
    if (removed > 0) {
      console.log(`[Cache CLEANUP] Removed ${removed} expired entries`);
    }
  }

  startCleanupInterval() {
    setInterval(() => {
      this.cleanupExpired();
    }, 60 * 1000); // Cleanup every minute
  }
}

export const businessContextCache = new BusinessContextCache();
businessContextCache.startCleanupInterval();
