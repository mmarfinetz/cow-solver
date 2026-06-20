/**
 * GA Protocol REST API
 *
 * Expose your genetic algorithm as a routing-as-a-service (RaaS) protocol
 * Other protocols, aggregators, and traders can submit routing requests
 */

import express, { Request, Response, NextFunction } from 'express';
import { ethers, BigNumber } from 'ethers';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import cors from 'cors';
import { v4 as uuidv4 } from 'uuid';
import { HybridGAEngineWithAggregators, RouteSource } from '../engines/HybridGAEngineWithAggregators';
import { AggregatorManager } from '../markets/aggregators/AggregatorManager';
import { logInfo, logError, logWarn } from '../utils/logger';
import { CircuitBreaker } from '../utils/CircuitBreaker';
import { GasPriceManager } from '../utils/GasPriceManager';

/**
 * API Request Types
 */
export interface RouteRequest {
    tokenIn: string;
    tokenOut: string;
    amountIn: string; // Wei string
    slippage?: number; // 0.01 = 1%
    maxGasPrice?: string; // Wei string
    deadline?: number; // Unix timestamp
    recipient?: string;
    referrer?: string; // For tracking/billing
}

export interface BatchRouteRequest {
    routes: RouteRequest[];
    optimize?: 'profit' | 'gas' | 'speed';
}

export interface RouteResponse {
    requestId: string;
    tokenIn: string;
    tokenOut: string;
    amountIn: string;
    amountOut: string;
    profit: string;
    gasEstimate: number;
    confidence: number;
    source: string;
    path: string[];
    executionData?: {
        to: string;
        data: string;
        value: string;
    };
    quote?: any; // Aggregator-specific quote data
    timestamp: number;
    expiresAt: number;
}

export interface HealthResponse {
    status: 'healthy' | 'degraded' | 'unhealthy';
    aggregators: Record<string, boolean>;
    gaEngine: boolean;
    uptime: number;
    version: string;
}

export interface StatsResponse {
    totalRequests: number;
    successRate: number;
    avgResponseTime: number;
    totalVolumeProcessed: string;
    totalProfitGenerated: string;
    topTokenPairs: Array<{ pair: string; count: number }>;
    sourceBreakdown: Record<string, number>;
}

/**
 * Usage tracking for billing
 */
interface UsageRecord {
    apiKey: string;
    timestamp: number;
    endpoint: string;
    tokenIn: string;
    tokenOut: string;
    amountIn: string;
    gasUsed?: number;
    profit?: string;
}

/**
 * GA Protocol API Server
 */
export class GAProtocolAPI {
    private app: express.Application;
    private gaEngine: HybridGAEngineWithAggregators;
    private aggregatorManager: AggregatorManager;
    private port: number;
    private startTime: Date;

    // Usage tracking
    private usageRecords: Map<string, UsageRecord[]> = new Map();
    private apiKeys: Map<string, { tier: string; rateLimit: number }> = new Map();

    // Statistics
    private stats = {
        totalRequests: 0,
        successfulRequests: 0,
        failedRequests: 0,
        totalResponseTime: 0,
        totalVolume: BigNumber.from(0),
        totalProfit: BigNumber.from(0),
        tokenPairCounts: new Map<string, number>(),
        sourceCounts: new Map<string, number>()
    };

    constructor(
        gaEngine: HybridGAEngineWithAggregators,
        aggregatorManager: AggregatorManager,
        port: number = 3000
    ) {
        this.gaEngine = gaEngine;
        this.aggregatorManager = aggregatorManager;
        this.port = port;
        this.startTime = new Date();
        this.app = express();

        this.setupMiddleware();
        this.setupRoutes();
        this.loadApiKeys();
    }

    /**
     * Setup Express middleware
     */
    private setupMiddleware(): void {
        // Security headers
        this.app.use(helmet());

        // CORS
        this.app.use(cors({
            origin: process.env.CORS_ORIGIN || '*',
            methods: ['GET', 'POST'],
            allowedHeaders: ['Content-Type', 'X-API-Key']
        }));

        // JSON parsing
        this.app.use(express.json());

        // Request logging
        this.app.use((req, res, next) => {
            logInfo('API Request', {
                method: req.method,
                path: req.path,
                ip: req.ip
            });
            next();
        });

        // API key authentication
        this.app.use('/api/v1/route', this.authenticateApiKey.bind(this));
        this.app.use('/api/v1/batch', this.authenticateApiKey.bind(this));

        // Rate limiting per API key
        const createRateLimiter = (requests: number) => rateLimit({
            windowMs: 60 * 1000, // 1 minute
            max: requests,
            keyGenerator: (req) => req.headers['x-api-key'] as string || req.ip,
            handler: (req, res) => {
                res.status(429).json({
                    error: 'Too many requests',
                    retryAfter: 60
                });
            }
        });

        // Different rate limits for different tiers
        this.app.use('/api/v1/route', createRateLimiter(100)); // 100 requests/min
        this.app.use('/api/v1/batch', createRateLimiter(10));   // 10 batch requests/min
    }

    /**
     * Setup API routes
     */
    private setupRoutes(): void {
        // Health check
        this.app.get('/health', this.handleHealth.bind(this));

        // Stats endpoint
        this.app.get('/api/v1/stats', this.handleStats.bind(this));

        // Main routing endpoint
        this.app.post('/api/v1/route', this.handleRoute.bind(this));

        // Batch routing endpoint
        this.app.post('/api/v1/batch', this.handleBatchRoute.bind(this));

        // Get supported tokens
        this.app.get('/api/v1/tokens', this.handleGetTokens.bind(this));

        // Get usage (for billing)
        this.app.get('/api/v1/usage', this.authenticateApiKey.bind(this), this.handleGetUsage.bind(this));

        // WebSocket for real-time routing
        this.setupWebSocket();

        // 404 handler
        this.app.use((req, res) => {
            res.status(404).json({ error: 'Endpoint not found' });
        });

        // Error handler
        this.app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
            logError('API Error', err);
            res.status(500).json({
                error: 'Internal server error',
                message: process.env.NODE_ENV === 'development' ? err.message : undefined
            });
        });
    }

    /**
     * API key authentication middleware
     */
    private authenticateApiKey(req: Request, res: Response, next: NextFunction): void {
        const apiKey = req.headers['x-api-key'] as string;

        if (!apiKey) {
            return res.status(401).json({ error: 'API key required' });
        }

        const keyInfo = this.apiKeys.get(apiKey);
        if (!keyInfo) {
            return res.status(401).json({ error: 'Invalid API key' });
        }

        // Attach key info to request
        (req as any).apiKey = apiKey;
        (req as any).tier = keyInfo.tier;

        next();
    }

    /**
     * Handle health check
     */
    private async handleHealth(req: Request, res: Response): Promise<void> {
        try {
            const aggregatorHealth = await this.aggregatorManager.checkHealth();
            const allHealthy = Array.from(aggregatorHealth.values()).every(h => h);

            const response: HealthResponse = {
                status: allHealthy ? 'healthy' : 'degraded',
                aggregators: Object.fromEntries(aggregatorHealth),
                gaEngine: true,
                uptime: Date.now() - this.startTime.getTime(),
                version: '1.0.0'
            };

            res.json(response);
        } catch (error) {
            res.status(503).json({
                status: 'unhealthy',
                error: 'Health check failed'
            });
        }
    }

    /**
     * Handle stats request
     */
    private handleStats(req: Request, res: Response): void {
        const successRate = this.stats.totalRequests > 0
            ? this.stats.successfulRequests / this.stats.totalRequests
            : 0;

        const avgResponseTime = this.stats.totalRequests > 0
            ? this.stats.totalResponseTime / this.stats.totalRequests
            : 0;

        const topTokenPairs = Array.from(this.stats.tokenPairCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([pair, count]) => ({ pair, count }));

        const response: StatsResponse = {
            totalRequests: this.stats.totalRequests,
            successRate,
            avgResponseTime,
            totalVolumeProcessed: this.stats.totalVolume.toString(),
            totalProfitGenerated: this.stats.totalProfit.toString(),
            topTokenPairs,
            sourceBreakdown: Object.fromEntries(this.stats.sourceCounts)
        };

        res.json(response);
    }

    /**
     * Handle single route request
     */
    private async handleRoute(req: Request, res: Response): Promise<void> {
        const startTime = Date.now();
        this.stats.totalRequests++;

        try {
            const request: RouteRequest = req.body;

            // Validate request
            if (!this.isValidAddress(request.tokenIn) || !this.isValidAddress(request.tokenOut)) {
                return res.status(400).json({ error: 'Invalid token address' });
            }

            const amountIn = BigNumber.from(request.amountIn);
            if (amountIn.lte(0)) {
                return res.status(400).json({ error: 'Invalid amount' });
            }

            // Build markets (simplified - would fetch real markets)
            const marketsByToken = await this.buildMarkets(request.tokenIn, request.tokenOut);

            // Run GA optimization
            const routes = await this.gaEngine.evaluateMarkets(marketsByToken, amountIn);

            if (routes.length === 0) {
                return res.status(404).json({ error: 'No route found' });
            }

            const bestRoute = routes[0];
            const requestId = uuidv4();

            // Track usage
            this.trackUsage({
                apiKey: (req as any).apiKey,
                timestamp: Date.now(),
                endpoint: '/api/v1/route',
                tokenIn: request.tokenIn,
                tokenOut: request.tokenOut,
                amountIn: request.amountIn,
                profit: bestRoute.profit.toString()
            });

            // Update stats
            this.stats.successfulRequests++;
            this.stats.totalVolume = this.stats.totalVolume.add(amountIn);
            this.stats.totalProfit = this.stats.totalProfit.add(bestRoute.profit);
            this.stats.totalResponseTime += (Date.now() - startTime);

            const pairKey = `${request.tokenIn}-${request.tokenOut}`;
            this.stats.tokenPairCounts.set(
                pairKey,
                (this.stats.tokenPairCounts.get(pairKey) || 0) + 1
            );

            this.stats.sourceCounts.set(
                bestRoute.source,
                (this.stats.sourceCounts.get(bestRoute.source) || 0) + 1
            );

            // Build response
            const response: RouteResponse = {
                requestId,
                tokenIn: request.tokenIn,
                tokenOut: request.tokenOut,
                amountIn: request.amountIn,
                amountOut: bestRoute.profit.add(amountIn).toString(), // Simplified
                profit: bestRoute.profit.toString(),
                gasEstimate: bestRoute.gasEstimate,
                confidence: bestRoute.confidence,
                source: bestRoute.source,
                path: bestRoute.path,
                quote: bestRoute.aggregatorQuote,
                timestamp: Date.now(),
                expiresAt: Date.now() + 30000 // 30 seconds
            };

            // Add execution data if available
            if (bestRoute.source !== RouteSource.GA_OPTIMIZED) {
                try {
                    const tx = await this.aggregatorManager.buildBestSwapTransaction(
                        request.tokenIn,
                        request.tokenOut,
                        amountIn,
                        request.recipient || (req as any).apiKey,
                        request.slippage || 0.01
                    );

                    response.executionData = {
                        to: tx.to,
                        data: tx.data,
                        value: tx.value
                    };
                } catch (error) {
                    logWarn('Failed to build execution data', error);
                }
            }

            res.json(response);
        } catch (error) {
            this.stats.failedRequests++;
            logError('Route request failed', error);
            res.status(500).json({ error: 'Failed to find route' });
        }
    }

    /**
     * Handle batch route request
     */
    private async handleBatchRoute(req: Request, res: Response): Promise<void> {
        try {
            const request: BatchRouteRequest = req.body;

            if (!request.routes || request.routes.length === 0) {
                return res.status(400).json({ error: 'No routes provided' });
            }

            if (request.routes.length > 10) {
                return res.status(400).json({ error: 'Maximum 10 routes per batch' });
            }

            const results = await Promise.allSettled(
                request.routes.map(route => this.processRouteRequest(route, (req as any).apiKey))
            );

            const responses = results.map((result, index) => {
                if (result.status === 'fulfilled') {
                    return result.value;
                } else {
                    return {
                        error: 'Route failed',
                        request: request.routes[index]
                    };
                }
            });

            res.json({ routes: responses });
        } catch (error) {
            logError('Batch route failed', error);
            res.status(500).json({ error: 'Batch processing failed' });
        }
    }

    /**
     * Process single route request
     */
    private async processRouteRequest(
        request: RouteRequest,
        apiKey: string
    ): Promise<RouteResponse> {
        const amountIn = BigNumber.from(request.amountIn);
        const marketsByToken = await this.buildMarkets(request.tokenIn, request.tokenOut);
        const routes = await this.gaEngine.evaluateMarkets(marketsByToken, amountIn);

        if (routes.length === 0) {
            throw new Error('No route found');
        }

        const bestRoute = routes[0];

        this.trackUsage({
            apiKey,
            timestamp: Date.now(),
            endpoint: '/api/v1/batch',
            tokenIn: request.tokenIn,
            tokenOut: request.tokenOut,
            amountIn: request.amountIn,
            profit: bestRoute.profit.toString()
        });

        return {
            requestId: uuidv4(),
            tokenIn: request.tokenIn,
            tokenOut: request.tokenOut,
            amountIn: request.amountIn,
            amountOut: bestRoute.profit.add(amountIn).toString(),
            profit: bestRoute.profit.toString(),
            gasEstimate: bestRoute.gasEstimate,
            confidence: bestRoute.confidence,
            source: bestRoute.source,
            path: bestRoute.path,
            timestamp: Date.now(),
            expiresAt: Date.now() + 30000
        };
    }

    /**
     * Handle get tokens
     */
    private async handleGetTokens(req: Request, res: Response): Promise<void> {
        // Return supported tokens (simplified)
        const tokens = [
            { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH', decimals: 18 },
            { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6 },
            { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6 },
            { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', symbol: 'DAI', decimals: 18 }
        ];

        res.json({ tokens });
    }

    /**
     * Handle get usage
     */
    private handleGetUsage(req: Request, res: Response): void {
        const apiKey = (req as any).apiKey;
        const usage = this.usageRecords.get(apiKey) || [];

        const summary = {
            totalRequests: usage.length,
            totalVolume: usage.reduce((sum, r) => sum.add(BigNumber.from(r.amountIn)), BigNumber.from(0)).toString(),
            totalProfit: usage.reduce((sum, r) => sum.add(BigNumber.from(r.profit || 0)), BigNumber.from(0)).toString(),
            requests: usage.slice(-100) // Last 100 requests
        };

        res.json(summary);
    }

    /**
     * Setup WebSocket for real-time routing
     */
    private setupWebSocket(): void {
        // WebSocket implementation would go here
        // Using ws or socket.io for real-time route streaming
    }

    /**
     * Build markets for token pair
     */
    private async buildMarkets(tokenIn: string, tokenOut: string): Promise<any> {
        // Simplified - would fetch real market data
        return {
            [tokenIn]: [],
            [tokenOut]: []
        };
    }

    /**
     * Validate Ethereum address
     */
    private isValidAddress(address: string): boolean {
        try {
            ethers.utils.getAddress(address);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Track usage for billing
     */
    private trackUsage(record: UsageRecord): void {
        const records = this.usageRecords.get(record.apiKey) || [];
        records.push(record);
        this.usageRecords.set(record.apiKey, records);

        // Keep only last 10000 records per key
        if (records.length > 10000) {
            records.splice(0, records.length - 10000);
        }
    }

    /**
     * Load API keys
     */
    private loadApiKeys(): void {
        // Load from environment or database
        // Example keys for testing
        this.apiKeys.set('test-key-free', { tier: 'free', rateLimit: 100 });
        this.apiKeys.set('test-key-pro', { tier: 'pro', rateLimit: 1000 });
        this.apiKeys.set('test-key-enterprise', { tier: 'enterprise', rateLimit: 10000 });

        if (process.env.API_KEYS) {
            const keys = JSON.parse(process.env.API_KEYS);
            for (const [key, info] of Object.entries(keys as any)) {
                this.apiKeys.set(key, info);
            }
        }
    }

    /**
     * Start the API server
     */
    async start(): Promise<void> {
        return new Promise((resolve) => {
            this.app.listen(this.port, () => {
                logInfo(`GA Protocol API started on port ${this.port}`);
                logInfo(`Health check: http://localhost:${this.port}/health`);
                logInfo(`API docs: http://localhost:${this.port}/api/v1/docs`);
                resolve();
            });
        });
    }

    /**
     * Stop the API server
     */
    async stop(): Promise<void> {
        // Cleanup logic
        logInfo('GA Protocol API shutting down');
    }
}