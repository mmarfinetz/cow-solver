import { BigNumber } from 'ethers';
import { logDebug, logInfo } from './logger';

/**
 * Simple TTL-based cache for reserve data
 * Reduces RPC calls by caching reserves for block time duration
 */
export class ReserveCache {
    private cache: Map<string, {
        reserves: BigNumber[];
        timestamp: number;
        blockNumber: number;
    }> = new Map();
    
    // Cache for 1 block (12 seconds on Ethereum mainnet)
    private readonly TTL_MS = 12000;
    private readonly MAX_CACHE_SIZE = 5000; // Prevent memory bloat
    
    private hits = 0;
    private misses = 0;
    private evictions = 0;

    /**
     * Get cached reserves if still valid
     */
    public get(pairAddress: string, currentBlockNumber: number): BigNumber[] | null {
        const cached = this.cache.get(pairAddress.toLowerCase());
        
        if (!cached) {
            this.misses++;
            return null;
        }

        const now = Date.now();
        const age = now - cached.timestamp;
        
        // Check if cache is stale (older than 1 block OR block number changed)
        if (age > this.TTL_MS || cached.blockNumber < currentBlockNumber) {
            this.cache.delete(pairAddress.toLowerCase());
            this.misses++;
            return null;
        }

        this.hits++;
        return cached.reserves;
    }

    /**
     * Cache reserves for a pair
     */
    public set(pairAddress: string, reserves: BigNumber[], blockNumber: number): void {
        // Implement simple FIFO eviction if cache is full
        if (this.cache.size >= this.MAX_CACHE_SIZE) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey) {
                this.cache.delete(firstKey);
                this.evictions++;
            }
        }

        this.cache.set(pairAddress.toLowerCase(), {
            reserves,
            timestamp: Date.now(),
            blockNumber
        });
    }

    /**
     * Clear expired entries (run periodically)
     */
    public cleanup(): void {
        const now = Date.now();
        let cleaned = 0;

        // Convert to array to avoid iterator issues
        const entries = Array.from(this.cache.entries());
        for (const [key, value] of entries) {
            if ((now - value.timestamp) > this.TTL_MS * 2) {
                this.cache.delete(key);
                cleaned++;
            }
        }

        if (cleaned > 0) {
            logDebug('Reserve cache cleanup', {
                cleanedEntries: cleaned,
                remainingEntries: this.cache.size
            });
        }
    }

    /**
     * Get cache statistics
     */
    public getStats() {
        const totalRequests = this.hits + this.misses;
        const hitRate = totalRequests > 0 ? (this.hits / totalRequests * 100).toFixed(2) : '0';

        return {
            size: this.cache.size,
            hits: this.hits,
            misses: this.misses,
            evictions: this.evictions,
            hitRate: `${hitRate}%`,
            maxSize: this.MAX_CACHE_SIZE
        };
    }

    /**
     * Log cache stats (call periodically)
     */
    public logStats(): void {
        const stats = this.getStats();
        logInfo('Reserve cache stats', stats);
    }

    /**
     * Clear all cache entries
     */
    public clear(): void {
        this.cache.clear();
        this.hits = 0;
        this.misses = 0;
        this.evictions = 0;
    }
}

// Global singleton instance
export const reserveCache = new ReserveCache();
