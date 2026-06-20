/**
 * GA Protocol API Server
 *
 * Run your genetic algorithm as a service that others can use for routing
 */

import { ethers } from 'ethers';
import { config } from 'dotenv';
import { GAProtocolAPI } from './GAProtocolAPI';
import { AggregatorManager } from '../markets/aggregators/AggregatorManager';
import { HybridGAEngineWithAggregators } from '../engines/HybridGAEngineWithAggregators';
import { CircuitBreaker } from '../utils/CircuitBreaker';
import { GasPriceManager } from '../utils/GasPriceManager';
import { MarketThresholds } from '../config/thresholds';
import { logInfo, logError } from '../utils/logger';

config();

async function startServer() {
    logInfo('Starting GA Protocol API Server...');

    // Setup provider and wallet
    const provider = new ethers.providers.JsonRpcProvider(process.env.ETHEREUM_RPC_URL);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);

    // Initialize aggregator manager
    const aggregatorManager = new AggregatorManager({
        enable1inch: true,
        enableZeroEx: true,
        enableHashflow: true,
        enableUniswapX: true,
        apiKeys: {
            oneInch: process.env.ONEINCH_API_KEY,
            zeroEx: process.env.ZEROX_API_KEY,
            hashflow: process.env.HASHFLOW_API_KEY,
            uniswapX: process.env.UNISWAPX_API_KEY
        },
        affiliateAddresses: {
            oneInch: wallet.address,
            zeroEx: wallet.address,
            hashflow: wallet.address,
            uniswapX: wallet.address
        }
    });

    // Setup utilities
    const circuitBreaker = new CircuitBreaker({
        maxFailures: 5,
        resetTimeout: 60000,
        halfOpenRetries: 2
    });

    const gasPriceManager = new GasPriceManager(provider, {
        maxGasPrice: ethers.utils.parseUnits('100', 'gwei'),
        updateInterval: 30000
    });

    // Market thresholds
    const thresholds: MarketThresholds = {
        minVolume: ethers.utils.parseEther('0.1'),
        maxGas: ethers.utils.parseUnits('50', 'gwei'),
        minProfitPercentage: 0.5,
        maxSlippage: 2,
        reserveRequirement: ethers.utils.parseEther('0.5')
    };

    // Create bundle executor contract (placeholder)
    const bundleExecutorContract = new ethers.Contract(
        '0x0000000000000000000000000000000000000000',
        [],
        wallet
    );

    // Initialize GA engine with aggregators
    const gaEngine = new HybridGAEngineWithAggregators(
        wallet,
        provider,
        bundleExecutorContract,
        thresholds,
        circuitBreaker,
        gasPriceManager,
        aggregatorManager,
        {
            useGA: true,
            gaTimeBudgetMs: 2000,
            minOrderSizeForGA: ethers.utils.parseEther('0.5'),
            useAggregators: true,
            uniswapXPriority: true,
            aggregatorWeight: 0.7,
            parallelAggregatorQueries: true
        }
    );

    // Create and start API server
    const apiServer = new GAProtocolAPI(
        gaEngine,
        aggregatorManager,
        parseInt(process.env.API_PORT || '3000')
    );

    await apiServer.start();

    // Handle graceful shutdown
    process.on('SIGTERM', async () => {
        logInfo('SIGTERM received, shutting down gracefully...');
        await apiServer.stop();
        process.exit(0);
    });

    process.on('SIGINT', async () => {
        logInfo('SIGINT received, shutting down gracefully...');
        await apiServer.stop();
        process.exit(0);
    });
}

// Start the server
startServer().catch(error => {
    logError('Failed to start server', error);
    process.exit(1);
});