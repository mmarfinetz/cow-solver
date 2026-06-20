import fs from 'fs';
import path from 'path';
import { BigNumber } from '@ethersproject/bignumber';
import { MarketsByToken } from '../../../src/types';
import { BenchmarkInstance, MarketSnapshot, GasRegime } from './schema';

/**
 * Load all benchmark instances from a directory of JSON files.
 */
export function loadInstances(dir: string): BenchmarkInstance[] {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const instances: BenchmarkInstance[] = [];
  for (const f of files) {
    const full = path.join(dir, f);
    const data = JSON.parse(fs.readFileSync(full, 'utf-8')) as BenchmarkInstance;
    instances.push(data);
  }
  return instances;
}

/**
 * Convert snapshots into a MarketsByToken structure using snapshot-backed markets.
 * For UniswapV2-like pools we use x*y=k with feeBps; for other protocols we approximate.
 */
export function toMarketsByToken(inst: BenchmarkInstance): MarketsByToken {
  const map: MarketsByToken = {} as any;

  const mk = (s: MarketSnapshot) => ({
    marketAddress: s.marketAddress,
    tokens: s.tokens,
    protocol: s.protocol,
    getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: BigNumber) => {
      if (amountIn.lte(0)) return BigNumber.from(0);
      if (!s.tokens.includes(tokenIn as any) || !s.tokens.includes(tokenOut as any)) return BigNumber.from(0);
      const feeBps = s.feeBps ?? 30; // default 0.3%
      const reserves = s.reserves || {};
      const Rin = BigNumber.from(reserves[tokenIn] || '0');
      const Rout = BigNumber.from(reserves[tokenOut] || '0');
      if (Rin.isZero() || Rout.isZero()) return BigNumber.from(0);

      if (s.protocol === 'UniswapV3' && s.sqrtPriceX96 && s.liquidity) {
        // Precise Uniswap V3 within-tick math using sqrt-price and in-range liquidity.
        // Optionally cap by provided active tick range if snapshot supplies it.
        const Q96 = Math.pow(2, 96);
        const sqrtP = Number(BigInt(s.sqrtPriceX96)) / Q96; // unscaled sqrt price
        const L = Number(BigInt(s.liquidity));             // active liquidity
        if (!isFinite(sqrtP) || !isFinite(L) || L <= 0 || sqrtP <= 0) return BigNumber.from(0);

        const zeroForOne = tokenIn === s.tokens[0] && tokenOut === s.tokens[1];
        const oneForZero = tokenIn === s.tokens[1] && tokenOut === s.tokens[0];
        if (!zeroForOne && !oneForZero) return BigNumber.from(0);

        const amtIn = Number(amountIn.toString());
        const amtInAfterFee = amtIn * (10000 - feeBps) / 10000;
        if (!isFinite(amtInAfterFee) || amtInAfterFee <= 0) return BigNumber.from(0);

        // Optional tick caps if provided
        const sqrtAtTick = (t: number) => Math.pow(1.0001, t / 2);
        const lowerCap = typeof s.tickLower === 'number' ? sqrtAtTick(s.tickLower) : undefined;
        const upperCap = typeof s.tickUpper === 'number' ? sqrtAtTick(s.tickUpper) : undefined;

        let newSqrtP: number;
        let amountOutFloat: number;

        if (zeroForOne) {
          // token0 -> token1: price decreases, sqrtP' = L / (L/√P + dx')
          const denom = (L / sqrtP) + amtInAfterFee;
          newSqrtP = L / denom;
          if (lowerCap !== undefined && newSqrtP < lowerCap) newSqrtP = lowerCap;
          amountOutFloat = L * (sqrtP - newSqrtP);
        } else {
          // token1 -> token0: price increases, sqrtP' = √P + dy'/L
          newSqrtP = sqrtP + (amtInAfterFee / L);
          if (upperCap !== undefined && newSqrtP > upperCap) newSqrtP = upperCap;
          amountOutFloat = L * ((1 / newSqrtP) - (1 / sqrtP));
        }

        if (!isFinite(amountOutFloat) || amountOutFloat <= 0) return BigNumber.from(0);
        return BigNumber.from(Math.floor(amountOutFloat));
      }

      if (s.protocol === 'Curve' && s.ampA) {
        // Simplified 2-coin stableswap approximation near peg
        // Use constant-price around 1 with small slippage proportional to trade size
        const amp = s.ampA;
        const tradeFrac = Math.min(0.5, Number(amountIn.toString()) / Math.max(1, Number(Rin.toString())));
        const priceAdj = 1 - tradeFrac / Math.max(1, amp);
        const num = amountIn.mul(Math.floor((10000 - feeBps) * priceAdj)).mul(Rout);
        const den = Rin.mul(10000).add(amountIn.mul(Math.floor((10000 - feeBps) * priceAdj)));
        if (den.isZero()) return BigNumber.from(0);
        return num.div(den);
      }

      // Default UniswapV2-like formula
      const num = amountIn.mul(10000 - feeBps).mul(Rout);
      const den = Rin.mul(10000).add(amountIn.mul(10000 - feeBps));
      if (den.isZero()) return BigNumber.from(0);
      return num.div(den);
    },
    getPriceImpact: async (_token: string, amount: BigNumber) => {
      const reserves = s.reserves || {};
      const Rin = BigNumber.from(Object.values(reserves)[0] || '0');
      if (Rin.isZero()) return BigNumber.from(10000);
      return amount.mul(10000).div(Rin);
    },
    getTradingFee: async () => BigNumber.from((s.feeBps ?? 30) * 100),
    getLiquidity: async () => {
      const reserves = s.reserves || {};
      // crude min reserve
      const vals = Object.values(reserves).map(v => BigNumber.from(v));
      return vals.length ? vals.reduce((a,b)=> a.lt(b) ? a : b) : BigNumber.from(0);
    },
    getReservesByToken: async (token: string) => {
      const reserves = s.reserves || {};
      return BigNumber.from(reserves[token] || '0');
    },
  });

  for (const s of inst.markets) {
    for (const t of s.tokens) {
      map[t] = map[t] || [];
      map[t].push(mk(s) as any);
    }
  }
  return map;
}

/** Gas cost helpers for bench runner */
export function gasPriceForRegime(regime: GasRegime): BigNumber {
  const gwei = (n: number) => BigNumber.from(n).mul(1_000_000_000);
  switch (regime) {
    case 'low': return gwei(10);
    case 'high': return gwei(80);
    case 'medium':
    default: return gwei(30);
  }
}

export function gasPerSwapByProtocol(protocol: string): number {
  switch (protocol) {
    case 'UniswapV3': return 200000;
    case 'BalancerV2': return 250000;
    case 'Curve': return 200000;
    case 'DODOV2': return 180000;
    case 'KyberDMM': return 180000;
    default: return 150000; // UniswapV2 and others
  }
}
