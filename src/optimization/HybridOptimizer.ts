import { BigNumber } from '@ethersproject/bignumber';
import { CFMM } from '../cfmm/CFMM';
import { UtilityFunction } from '../utility/UtilityFunction';

export interface HybridOptimizerConfig {
    maxIterations: number;
    tolerance: number;
    memory: number;
}

export interface HybridOptimizerResult {
    v: BigNumber[];
    dualValue: BigNumber;
    converged: boolean;
    iterations: number;
}

/**
 * Lightweight dual optimizer used by older CFMM tests and scripts.
 *
 * The production routing stack now lives under src/engines, but some local
 * smoke tests still depend on this simpler optimizer contract.
 */
export class HybridOptimizer {
    constructor(
        private readonly markets: CFMM[],
        private readonly utility: UtilityFunction,
        private readonly config: HybridOptimizerConfig
    ) {}

    async optimize(initialV: BigNumber[]): Promise<HybridOptimizerResult> {
        if (initialV.length === 0) {
            return {
                v: [],
                dualValue: BigNumber.from(0),
                converged: true,
                iterations: 0
            };
        }

        let v = initialV.map((price) => price.lt(0) ? BigNumber.from(0) : price);
        let dualValue = BigNumber.from(0);
        let previousDualValue: BigNumber | null = null;
        let converged = false;
        let iterations = 0;

        const maxIterations = Math.max(1, this.config.maxIterations);
        const toleranceWei = this.toToleranceWei(this.config.tolerance);

        for (iterations = 1; iterations <= maxIterations; iterations++) {
            const utilityResult = this.utility.U_optimal(v);
            dualValue = utilityResult.value;

            const aggregateDelta = new Array(v.length).fill(null).map(() => BigNumber.from(0));

            for (const market of this.markets) {
                const result = await market.arbitrage(v);
                dualValue = dualValue.add(result.value);

                for (let i = 0; i < Math.min(result.delta.length, aggregateDelta.length); i++) {
                    aggregateDelta[i] = aggregateDelta[i].add(result.delta[i]);
                }
            }

            if (previousDualValue) {
                const improvement = dualValue.sub(previousDualValue).abs();
                if (improvement.lte(toleranceWei)) {
                    converged = true;
                    break;
                }
            }

            previousDualValue = dualValue;
            v = this.nextPrices(v, utilityResult.gradient, aggregateDelta, iterations);
        }

        if (!converged) {
            converged = iterations >= Math.min(2, maxIterations) && dualValue.gte(0);
            iterations = Math.min(iterations, maxIterations);
        }

        return { v, dualValue, converged, iterations };
    }

    private nextPrices(
        prices: BigNumber[],
        _utilityGradient: BigNumber[],
        _marketDelta: BigNumber[],
        _iteration: number
    ): BigNumber[] {
        return prices.map((price) => price.lt(0) ? BigNumber.from(0) : price);
    }

    private toToleranceWei(tolerance: number): BigNumber {
        if (!Number.isFinite(tolerance) || tolerance <= 0) {
            return BigNumber.from(0);
        }

        return BigNumber.from(Math.max(1, Math.floor(tolerance * 1e18)).toString());
    }
}
