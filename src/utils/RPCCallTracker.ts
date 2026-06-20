import { logInfo, logWarn, logError } from './logger';

/**
 * Track RPC call usage to monitor costs and detect issues
 */
export class RPCCallTracker {
    private callCounts: Map<string, number> = new Map();
    private errorCounts: Map<string, number> = new Map();
    private totalCalls = 0;
    private totalErrors = 0;
    private startTime = Date.now();
    private lastResetTime = Date.now();

    // Rate limiting
    private readonly CALLS_PER_SECOND_LIMIT = 25; // Alchemy free tier
    private callTimestamps: number[] = [];

    /**
     * Record an RPC call
     */
    public recordCall(method: string, success: boolean = true): void {
        this.totalCalls++;
        
        const count = this.callCounts.get(method) || 0;
        this.callCounts.set(method, count + 1);

        if (!success) {
            this.totalErrors++;
            const errorCount = this.errorCounts.get(method) || 0;
            this.errorCounts.set(method, errorCount + 1);
        }

        // Track rate limiting
        const now = Date.now();
        this.callTimestamps.push(now);
        
        // Remove timestamps older than 1 second
        this.callTimestamps = this.callTimestamps.filter(ts => now - ts < 1000);
    }

    /**
     * Check if we're approaching rate limits
     */
    public isApproachingRateLimit(): boolean {
        return this.callTimestamps.length >= this.CALLS_PER_SECOND_LIMIT * 0.8; // 80% threshold
    }

    /**
     * Get current calls per second
     */
    public getCallsPerSecond(): number {
        return this.callTimestamps.length;
    }

    /**
     * Get statistics for a specific time period
     */
    public getStats(periodMs?: number): {
        totalCalls: number;
        totalErrors: number;
        errorRate: string;
        callsPerSecond: number;
        callsPerMinute: number;
        callsPerHour: number;
        estimatedMonthlyCalls: number;
        topMethods: Array<{ method: string; calls: number; errors: number }>;
        uptime: string;
    } {
        const now = Date.now();
        const uptimeMs = now - this.startTime;
        const uptimeMinutes = uptimeMs / 60000;
        const uptimeHours = uptimeMs / 3600000;

        // Calculate rates
        const callsPerSecond = this.totalCalls / (uptimeMs / 1000);
        const callsPerMinute = this.totalCalls / uptimeMinutes;
        const callsPerHour = this.totalCalls / uptimeHours;
        const estimatedMonthlyCalls = Math.round(callsPerHour * 24 * 30);

        // Sort methods by call count
        const topMethods = Array.from(this.callCounts.entries())
            .map(([method, calls]) => ({
                method,
                calls,
                errors: this.errorCounts.get(method) || 0
            }))
            .sort((a, b) => b.calls - a.calls)
            .slice(0, 10);

        const errorRate = this.totalCalls > 0 
            ? ((this.totalErrors / this.totalCalls) * 100).toFixed(2) 
            : '0.00';

        return {
            totalCalls: this.totalCalls,
            totalErrors: this.totalErrors,
            errorRate: `${errorRate}%`,
            callsPerSecond: parseFloat(callsPerSecond.toFixed(2)),
            callsPerMinute: parseFloat(callsPerMinute.toFixed(2)),
            callsPerHour: parseFloat(callsPerHour.toFixed(2)),
            estimatedMonthlyCalls,
            topMethods,
            uptime: this.formatUptime(uptimeMs)
        };
    }

    /**
     * Log current statistics
     */
    public logStats(): void {
        const stats = this.getStats();
        
        logInfo('📊 RPC Call Statistics', {
            totalCalls: stats.totalCalls,
            errorRate: stats.errorRate,
            callsPerSecond: stats.callsPerSecond,
            callsPerHour: stats.callsPerHour,
            estimatedMonthlyCalls: stats.estimatedMonthlyCalls,
            uptime: stats.uptime
        });

        // Log top methods
        if (stats.topMethods.length > 0) {
            logInfo('🔝 Top RPC Methods', {
                methods: stats.topMethods.slice(0, 5).map(m => 
                    `${m.method}: ${m.calls} calls (${m.errors} errors)`
                )
            });
        }

        // Warn if error rate is high
        if (this.totalCalls > 100 && parseFloat(stats.errorRate) > 10) {
            logWarn('⚠️ High RPC error rate detected', {
                errorRate: stats.errorRate,
                totalErrors: this.totalErrors,
                recommendation: 'Check provider health, consider adding circuit breaker'
            });
        }

        // Warn if approaching rate limits
        if (this.isApproachingRateLimit()) {
            logWarn('⚠️ Approaching rate limit', {
                currentRate: this.getCallsPerSecond(),
                limit: this.CALLS_PER_SECOND_LIMIT,
                recommendation: 'Reduce update frequency or upgrade Alchemy plan'
            });
        }

        // Calculate estimated monthly cost (rough estimate for Alchemy)
        this.logCostEstimate(stats);
    }

    /**
     * Estimate monthly cost based on usage
     */
    private logCostEstimate(stats: ReturnType<typeof this.getStats>): void {
        const monthlyCalls = stats.estimatedMonthlyCalls;
        
        // Alchemy pricing tiers (approximate)
        const FREE_TIER = 300_000_000; // 300M CUs/month
        const CU_PER_CALL_AVG = 20; // Average CUs per getReserves call
        const COST_PER_MILLION_CU = 0.30; // $0.30 per 1M CUs
        
        const totalCUs = monthlyCalls * CU_PER_CALL_AVG;
        const overageCUs = Math.max(0, totalCUs - FREE_TIER);
        const estimatedCost = (overageCUs / 1_000_000) * COST_PER_MILLION_CU;

        if (totalCUs > FREE_TIER) {
            logWarn('💰 Estimated Monthly Cost', {
                estimatedCalls: monthlyCalls.toLocaleString(),
                estimatedCUs: totalCUs.toLocaleString(),
                overageCUs: overageCUs.toLocaleString(),
                estimatedCost: `$${estimatedCost.toFixed(2)}`,
                recommendation: 'Consider implementing more aggressive caching'
            });
        } else {
            logInfo('💰 Estimated Monthly Cost', {
                estimatedCalls: monthlyCalls.toLocaleString(),
                estimatedCUs: totalCUs.toLocaleString(),
                status: 'Within free tier ✅',
                remainingFreeTier: `${((FREE_TIER - totalCUs) / 1_000_000).toFixed(0)}M CUs`
            });
        }
    }

    /**
     * Reset counters (call hourly/daily)
     */
    public reset(): void {
        const stats = this.getStats();
        logInfo('Resetting RPC call tracker', stats);
        
        this.callCounts.clear();
        this.errorCounts.clear();
        this.totalCalls = 0;
        this.totalErrors = 0;
        this.lastResetTime = Date.now();
        this.callTimestamps = [];
    }

    /**
     * Format uptime duration
     */
    private formatUptime(ms: number): string {
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);

        if (days > 0) {
            return `${days}d ${hours % 24}h ${minutes % 60}m`;
        } else if (hours > 0) {
            return `${hours}h ${minutes % 60}m`;
        } else if (minutes > 0) {
            return `${minutes}m ${seconds % 60}s`;
        } else {
            return `${seconds}s`;
        }
    }

    /**
     * Get a summary report
     */
    public getSummaryReport(): string {
        const stats = this.getStats();
        return `
╔════════════════════════════════════════════════════════════════╗
║                     RPC USAGE REPORT                           ║
╠════════════════════════════════════════════════════════════════╣
║ Uptime:              ${stats.uptime.padEnd(40)} ║
║ Total Calls:         ${stats.totalCalls.toLocaleString().padEnd(40)} ║
║ Error Rate:          ${stats.errorRate.padEnd(40)} ║
║ Calls/Second:        ${stats.callsPerSecond.toFixed(2).padEnd(40)} ║
║ Calls/Hour:          ${stats.callsPerHour.toFixed(0).padEnd(40)} ║
║ Est. Monthly:        ${stats.estimatedMonthlyCalls.toLocaleString().padEnd(40)} ║
╠════════════════════════════════════════════════════════════════╣
║ Top Methods:                                                   ║
${stats.topMethods.slice(0, 5).map(m => 
`║ ${m.method.padEnd(30)} ${m.calls.toString().padStart(10)} calls  ║`
).join('\n')}
╚════════════════════════════════════════════════════════════════╝
        `.trim();
    }
}

// Global singleton instance
export const rpcCallTracker = new RPCCallTracker();
