use std::hash::Hash;
use std::num::NonZeroUsize;
use std::sync::Arc;

use lru::LruCache;
use parking_lot::Mutex;

/// Memory-bounded LRU cache enforcing BOTH a strict entry-count cap and a strict total-byte budget.
pub struct ByteSizeLruCache<K: Hash + Eq> {
    max_entries: usize,
    max_bytes: usize,
    inner: Mutex<CacheInner<K>>,
}

struct CacheInner<K: Hash + Eq> {
    lru: LruCache<K, Arc<Vec<u8>>>,
    current_bytes: usize,
}

impl<K: Hash + Eq> ByteSizeLruCache<K> {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).unwrap_or(NonZeroUsize::MIN);
        Self {
            max_entries: cap.get(),
            max_bytes,
            inner: Mutex::new(CacheInner {
                lru: LruCache::new(cap),
                current_bytes: 0,
            }),
        }
    }

    pub fn get(&self, key: &K) -> Option<Arc<Vec<u8>>> {
        let mut inner = self.inner.lock();
        inner.lru.get(key).cloned()
    }

    pub fn insert(&self, key: K, value: Arc<Vec<u8>>) {
        let val_len = value.len();
        if val_len > self.max_bytes {
            // Single item exceeds entire cache budget; never break the invariant.
            return;
        }

        let mut inner = self.inner.lock();

        if let Some(prev) = inner.lru.pop(&key) {
            inner.current_bytes = inner.current_bytes.saturating_sub(prev.len());
        }

        while inner.lru.len() >= self.max_entries
            || inner.current_bytes.saturating_add(val_len) > self.max_bytes
        {
            match inner.lru.pop_lru() {
                Some((_, evicted)) => {
                    inner.current_bytes = inner.current_bytes.saturating_sub(evicted.len());
                }
                None => break,
            }
        }

        inner.lru.put(key, value);
        inner.current_bytes = inner.current_bytes.saturating_add(val_len);
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.inner.lock().lru.len()
    }

    #[allow(dead_code)]
    pub fn total_bytes(&self) -> usize {
        self.inner.lock().current_bytes
    }

    #[allow(dead_code)]
    pub fn clear(&self) {
        let mut inner = self.inner.lock();
        inner.lru.clear();
        inner.current_bytes = 0;
    }

    /// Retains only entries matching `keep`; evicted entries' byte sizes are subtracted
    /// so the strict byte-budget accounting stays exact.
    pub fn retain_where<F: Fn(&K) -> bool>(&self, keep: F) -> usize
    where
        K: Clone,
    {
        let mut inner = self.inner.lock();
        let to_remove: Vec<K> = inner
            .lru
            .iter()
            .map(|(k, _)| k)
            .filter(|k| !keep(k))
            .cloned()
            .collect();
        let mut removed = 0usize;
        for k in to_remove {
            if let Some(v) = inner.lru.pop(&k) {
                inner.current_bytes = inner.current_bytes.saturating_sub(v.len());
                removed += 1;
            }
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_eviction_by_entry_count_cap() {
        let max_entries = 500;
        let max_bytes = 64 * 1024 * 1024;
        let cache = ByteSizeLruCache::<String>::new(max_entries, max_bytes);

        for i in 0..650 {
            cache.insert(format!("item-{i}"), Arc::new(vec![1u8; 1024]));
            assert!(cache.len() <= max_entries);
            assert!(cache.total_bytes() <= max_bytes);
        }

        assert_eq!(cache.len(), 500);
        assert_eq!(cache.total_bytes(), 500 * 1024);
        // Earliest items should have been evicted
        assert!(cache.get(&"item-0".to_string()).is_none());
        assert!(cache.get(&"item-149".to_string()).is_none());
        assert!(cache.get(&"item-649".to_string()).is_some());
    }

    #[test]
    fn test_eviction_by_byte_budget_cap() {
        let max_entries = 500;
        let max_bytes = 64 * 1024 * 1024; // 64 MB
        let cache = ByteSizeLruCache::<String>::new(max_entries, max_bytes);

        let five_mb = 5 * 1024 * 1024;
        for i in 0..20 {
            cache.insert(format!("big-{i}"), Arc::new(vec![7u8; five_mb]));
            assert!(cache.total_bytes() <= max_bytes);
            assert!(cache.len() <= max_entries);
        }

        // 64 MB / 5 MB = 12 items max
        assert_eq!(cache.len(), 12);
        assert_eq!(cache.total_bytes(), 12 * five_mb);
        assert!(cache.get(&"big-0".to_string()).is_none());
        assert!(cache.get(&"big-7".to_string()).is_none());
        assert!(cache.get(&"big-19".to_string()).is_some());

        // Oversized single entry (> max_bytes) must be ignored without corrupting cache
        cache.insert("huge".to_string(), Arc::new(vec![0u8; max_bytes + 1]));
        assert_eq!(cache.len(), 12);
        assert_eq!(cache.total_bytes(), 12 * five_mb);
    }

    #[test]
    fn test_get_refreshes_recency_and_concurrent_inserts_stay_bounded() {
        let cache = Arc::new(ByteSizeLruCache::<String>::new(10, 1000));
        for i in 0..10 {
            cache.insert(format!("k{i}"), Arc::new(vec![0u8; 50]));
        }
        // Touch k0 so k1 becomes the oldest entry.
        assert!(cache.get(&"k0".to_string()).is_some());
        cache.insert("new".to_string(), Arc::new(vec![0u8; 50]));
        assert!(cache.get(&"k0".to_string()).is_some());
        assert!(cache.get(&"k1".to_string()).is_none());
        assert_eq!(cache.len(), 10);

        let mut handles = Vec::new();
        for t in 0..8 {
            let c = Arc::clone(&cache);
            handles.push(std::thread::spawn(move || {
                for i in 0..200 {
                    c.insert(format!("t{t}-{i}"), Arc::new(vec![1u8; 200]));
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert!(cache.len() <= 10);
        assert!(cache.total_bytes() <= 1000);
    }
}
