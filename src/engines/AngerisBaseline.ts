import { BigNumber } from "@ethersproject/bignumber";
import { MarketType } from "../EthMarket";
import { ArbitragePath } from "./DualDecompositionOptimizer";
import { logInfo, logDebug } from "../utils/logger";

const ZERO = BigNumber.from(0);
const ONE = BigNumber.from(1);
const FEE_NUMERATOR = BigNumber.from(997);      // γ numerator (0.3% fee on input)
const FEE_DENOMINATOR = BigNumber.from(1000);   // γ denominator
const PRECISION = BigNumber.from("1000000000000000000"); // 1e18 fixed-point

/**
 * Single CFMM market for Angeris dual decomposition
 */
interface CFMM {
  market: MarketType;
  tokens: string[];           // [token0, token1]
  reserves: BigNumber[];      // [R0, R1]
  fee: number;                // fee in basis points (e.g., 30 for 0.3%)
  A: number[][];              // local→global token mapping matrix
}

/**
 * Angeris et al. (2022) Dual Decomposition Baseline
 *
 * Implements optimal routing via closed-form per-market arbitrage solutions
 * and dual decomposition with gradient descent.
 *
 * Reference: "Optimal Routing for Constant Function Market Makers"
 * https://arxiv.org/abs/2204.05238
 */
export class AngerisBaseline {
  private cfmms: CFMM[] = [];
  private nTokens: number = 0;
  private tokenIndex: Map<string, number> = new Map();
  private config: {
    maxIters: number;
    step0Wei: BigNumber;
    tolTokens: BigNumber;
    minPriceWei: BigNumber;
    verbose: boolean;
  };

  constructor(config?: {
    maxIters?: number;
    step0Wei?: string;
    tolTokens?: string;
    minPriceWei?: string;
    verbose?: boolean;
  }) {
    this.config = {
      maxIters: config?.maxIters ?? 100,
      step0Wei: config?.step0Wei ? BigNumber.from(config.step0Wei) : BigNumber.from("1000000000000000"), // 1e15
      tolTokens: config?.tolTokens ? BigNumber.from(config.tolTokens) : BigNumber.from("1000000000"), // 1e9
      minPriceWei: config?.minPriceWei ? BigNumber.from(config.minPriceWei) : BigNumber.from("1000000000000"), // 1e12
      verbose: config?.verbose ?? false
    };
  }

  /**
   * Integer square root using Newton-Raphson
   */
  private sqrtBigNumber(value: BigNumber): BigNumber {
    if (value.lte(ZERO)) return ZERO;
    let x = value;
    let y = value.add(ONE).div(2);

    for (let i = 0; i < 64; i++) {
      if (x.eq(y)) break;
      x = y;
      y = x.add(value.div(x)).div(2);
      if (x.eq(y)) break;
    }
    return x.lt(y) ? x : y;
  }

  /**
   * Calculate output amount given input (Uniswap V2 formula with fee)
   */
  private getAmountOut(amountIn: BigNumber, reserveIn: BigNumber, reserveOut: BigNumber): BigNumber {
    if (amountIn.lte(ZERO) || reserveIn.lte(ZERO) || reserveOut.lte(ZERO)) return ZERO;

    const amountInWithFee = amountIn.mul(FEE_NUMERATOR);
    const numerator = amountInWithFee.mul(reserveOut);
    const denominator = reserveIn.mul(FEE_DENOMINATOR).add(amountInWithFee);

    return denominator.isZero() ? ZERO : numerator.div(denominator);
  }

  /**
   * Closed-form optimal arbitrage for UniswapV2 pool at given local prices
   *
   * Paper §3: For constant product x*y = k with fee γ on input:
   *
   * Direction 1 (input δ₁ of token0 → receive token1):
   *   δ₁* = (√(γ·R₁·R₂·(v₂/v₁)) - R₁) / γ
   *
   * Direction 2 (input δ₂ of token1 → receive token0):
   *   δ₂* = (√(γ·R₁·R₂·(v₁/v₂)) - R₂) / γ
   *
   * Returns: local Δ = [Δ₀, Δ₁] and value = v^T·Δ
   */
  private solveUniswapV2Arbitrage(
    reserves: BigNumber[],
    prices: BigNumber[]
  ): { delta: BigNumber[]; value: BigNumber } {
    const [v0, v1] = prices;
    if (v0.lte(ZERO) || v1.lte(ZERO)) {
      return { delta: [ZERO, ZERO], value: ZERO };
    }

    const [R0, R1] = reserves;
    const gammaNum = FEE_NUMERATOR;
    const gammaDen = FEE_DENOMINATOR;

    let bestDelta: BigNumber[] = [ZERO, ZERO];
    let bestValue = ZERO;

    // Direction 1: input token0 → receive token1
    const ratio_v1_v0 = v1.mul(PRECISION).div(v0);
    if (!ratio_v1_v0.isZero()) {
      // δ₁* = (√(γ·R₀·R₁·(v₁/v₀)) - R₀) / γ
      let radicand = R0.mul(R1).mul(gammaNum).mul(ratio_v1_v0);
      radicand = radicand.div(gammaDen).div(PRECISION);
      const sqrtVal = this.sqrtBigNumber(radicand);

      if (sqrtVal.gt(R0)) {
        const numerator = sqrtVal.sub(R0).mul(gammaDen);
        let delta0 = numerator.div(gammaNum);

        // Safety cap: max 20% of reserves
        const maxTrade = R0.div(5);
        if (delta0.gt(maxTrade)) delta0 = maxTrade;

        if (delta0.gt(ZERO)) {
          const output1 = this.getAmountOut(delta0, R0, R1);
          // Value = -v₀·δ₀ + v₁·output₁ (normalize by PRECISION since prices are scaled)
          const value = v1.mul(output1).div(PRECISION).sub(v0.mul(delta0).div(PRECISION));

          if (value.gt(bestValue)) {
            bestValue = value;
            // Local Δ: negative for input, positive for output
            bestDelta = [delta0.mul(-1), output1];
          }
        }
      }
    }

    // Direction 2: input token1 → receive token0
    const ratio_v0_v1 = v0.mul(PRECISION).div(v1);
    if (!ratio_v0_v1.isZero()) {
      // δ₂* = (√(γ·R₀·R₁·(v₀/v₁)) - R₁) / γ
      let radicand = R0.mul(R1).mul(gammaNum).mul(ratio_v0_v1);
      radicand = radicand.div(gammaDen).div(PRECISION);
      const sqrtVal = this.sqrtBigNumber(radicand);

      if (sqrtVal.gt(R1)) {
        const numerator = sqrtVal.sub(R1).mul(gammaDen);
        let delta1 = numerator.div(gammaNum);

        const maxTrade = R1.div(5);
        if (delta1.gt(maxTrade)) delta1 = maxTrade;

        if (delta1.gt(ZERO)) {
          const output0 = this.getAmountOut(delta1, R1, R0);
          // Value = v₀·output₀ - v₁·δ₁ (normalize by PRECISION since prices are scaled)
          const value = v0.mul(output0).div(PRECISION).sub(v1.mul(delta1).div(PRECISION));

          if (value.gt(bestValue)) {
            bestValue = value;
            // Local Δ: positive for output, negative for input
            bestDelta = [output0, delta1.mul(-1)];
          }
        }
      }
    }

    // Only return if profitable
    if (bestValue.lte(ZERO)) {
      return { delta: [ZERO, ZERO], value: ZERO };
    }

    return { delta: bestDelta, value: bestValue };
  }

  /**
   * Map global dual prices ν to local prices via A matrix
   * p_local = A^T · ν
   */
  private mapGlobalToLocalPrices(A: number[][], nu: BigNumber[]): BigNumber[] {
    const m = A.length; // local dimension (2 for pairwise markets)
    const n = nu.length; // global dimension
    const p: BigNumber[] = new Array(m).fill(ZERO);

    for (let i = 0; i < m; i++) {
      let acc = ZERO;
      for (let j = 0; j < n; j++) {
        const aij = A[i][j] | 0;
        if (aij !== 0) {
          // A entries are ±1 or 0
          acc = acc.add(nu[j].mul(aij));
        }
      }
      p[i] = acc;
    }

    return p;
  }

  /**
   * Build global token index and A matrices from markets
   */
  private async buildCFMMs(markets: MarketType[]): Promise<void> {
    this.cfmms = [];
    this.tokenIndex.clear();
    let tokenIdx = 0;

    // First pass: build token index
    for (const market of markets) {
      for (const token of market.tokens) {
        if (!this.tokenIndex.has(token)) {
          this.tokenIndex.set(token, tokenIdx++);
        }
      }
    }
    this.nTokens = tokenIdx;

    logDebug(`Built token index: ${this.nTokens} global tokens`, {} as any);

    // Second pass: build CFMMs with A matrices
    for (const market of markets) {
      const tokens = market.tokens.slice(0, 2); // Take first 2 tokens (pairwise)
      const reserves: BigNumber[] = [];

      for (const token of tokens) {
        // Support both getBalance (MarketType) and getReservesByToken (mock markets)
        const marketAny = market as any;
        const reserve = marketAny.getReservesByToken
          ? await marketAny.getReservesByToken(token)
          : await marketAny.getBalance(token);
        reserves.push(reserve);
      }

      // Build A matrix: 2×nTokens
      // Row i corresponds to local token i
      // A[i][j] = 1 if local token i is global token j, else 0
      const A: number[][] = [];
      for (const localToken of tokens) {
        const row = new Array(this.nTokens).fill(0);
        const globalIdx = this.tokenIndex.get(localToken)!;
        row[globalIdx] = 1;
        A.push(row);
      }

      const feeBN = await market.getTradingFee();
      const fee = feeBN.toNumber(); // Convert to basis points

      this.cfmms.push({
        market,
        tokens,
        reserves,
        fee,
        A
      });
    }

    logInfo(`Built ${this.cfmms.length} CFMMs with ${this.nTokens} global tokens`, {} as any);
  }

  /**
   * Dual decomposition solver (pure arbitrage, Ψ = 0)
   *
   * Minimize g(ν) = Σᵢ arbᵢ(A_i^T · ν)
   * Gradient: ∇g(ν) = Σᵢ Aᵢ · Δᵢ*(ν)
   */
  private async solveDualDecomposition(nu0: BigNumber[]): Promise<{
    nu: BigNumber[];
    perMarketDeltas: BigNumber[][];
    perMarketValues: BigNumber[];
  }> {
    let nu = nu0.slice();
    const perMarketDeltas: BigNumber[][] = new Array(this.cfmms.length);
    const perMarketValues: BigNumber[] = new Array(this.cfmms.length);

    for (let iter = 0; iter < this.config.maxIters; iter++) {
      // Compute gradient: ∇g(ν) = Σᵢ Aᵢ · Δᵢ*(ν)
      const grad: BigNumber[] = new Array(this.nTokens).fill(ZERO);
      let anyTrade = false;

      for (let i = 0; i < this.cfmms.length; i++) {
        const cfmm = this.cfmms[i];
        const localPrices = this.mapGlobalToLocalPrices(cfmm.A, nu);
        const { delta, value } = this.solveUniswapV2Arbitrage(cfmm.reserves, localPrices);

        perMarketDeltas[i] = delta;
        perMarketValues[i] = value;

        // Accumulate gradient: A_i · Δᵢ
        for (let li = 0; li < cfmm.A.length; li++) {
          const deltaLi = delta[li];
          if (!deltaLi.isZero()) anyTrade = true;

          for (let j = 0; j < this.nTokens; j++) {
            const aij = cfmm.A[li][j] | 0;
            if (aij !== 0) {
              grad[j] = grad[j].add(deltaLi.mul(aij));
            }
          }
        }
      }

      // Convergence check: ||grad||₁ <= tolerance
      let l1Norm = ZERO;
      for (let j = 0; j < this.nTokens; j++) {
        l1Norm = l1Norm.add(grad[j].abs());
      }

      if (this.config.verbose) {
        logDebug(`[Angeris] iter=${iter} ||grad||₁=${l1Norm.toString()}`, {} as any);
      }

      if (l1Norm.lte(this.config.tolTokens)) {
        logDebug(`[Angeris] Converged at iteration ${iter}`, {} as any);
        break;
      }

      // Step size schedule: step = step0 / √(iter + 1)
      const denom = BigNumber.from(Math.floor(Math.sqrt(iter + 1)) || 1);
      const step = this.config.step0Wei.div(denom);

      // Projected gradient step: ν := ν - step·∇g
      for (let j = 0; j < this.nTokens; j++) {
        let updated = nu[j].sub(grad[j].mul(step).div(PRECISION)); // Normalize by PRECISION
        if (updated.lt(this.config.minPriceWei)) updated = this.config.minPriceWei;
        nu[j] = updated;
      }

      // Early exit if no trades suggested
      if (!anyTrade && iter > 10) break;
    }

    return { nu, perMarketDeltas, perMarketValues };
  }

  /**
   * Find optimal arbitrage paths using Angeris dual decomposition
   */
  async optimize(markets: MarketType[]): Promise<ArbitragePath[]> {
    const startTime = Date.now();

    // Build CFMMs and token mapping
    await this.buildCFMMs(markets);

    if (this.cfmms.length === 0 || this.nTokens === 0) {
      logInfo("No markets to optimize", {} as any);
      return [];
    }

    // Initialize dual prices (ν₀ = 1.0 for all tokens)
    const nu0: BigNumber[] = Array.from({ length: this.nTokens }, () => PRECISION);

    // Solve dual decomposition
    const { nu, perMarketDeltas, perMarketValues } = await this.solveDualDecomposition(nu0);

    // Extract profitable paths
    const paths: ArbitragePath[] = [];
    for (let i = 0; i < this.cfmms.length; i++) {
      const value = perMarketValues[i];
      if (value.gt(ZERO)) {
        const cfmm = this.cfmms[i];
        const delta = perMarketDeltas[i];

        // Convert delta to path format
        const tokens = [cfmm.tokens[0], cfmm.tokens[1], cfmm.tokens[0]]; // Close cycle
        const markets = [cfmm.market];

        paths.push({
          tokens,
          markets,
          expectedProfit: value,
          volume: delta[0].abs().add(delta[1].abs()).div(2), // Average of inputs
          priceImpact: ZERO,
          complexity: 1
        });
      }
    }

    const computationTime = Date.now() - startTime;
    logInfo(`Angeris baseline found ${paths.length} profitable paths in ${computationTime}ms`, {} as any);

    return paths;
  }
}
