/**
 * Exact-input swaps in a Uniswap V3 style pool, computed the way the pool
 * contract does, including its rounding and its stops at tick-bitmap word edges.
 */
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;
const FEE_UNIT = 1_000_000n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
const MIN_SQRT_RATIO = 4295128739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

const TICK_FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n, 0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n, 0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n, 0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
];

export function sqrtRatioAtTick(tick: number): bigint {
  const abs = Math.abs(tick);
  if (abs > MAX_TICK) throw new RangeError(`tick ${tick}`);
  let ratio = 1n << 128n;
  for (let i = 0; i < TICK_FACTORS.length; i++) if (abs & (1 << i)) ratio = (ratio * TICK_FACTORS[i]) >> 128n;
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio & 0xffffffffn ? 1n : 0n);
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function amount0(lo: bigint, hi: bigint, L: bigint, up: boolean): bigint {
  const n = (L << 96n) * (hi - lo);
  return up ? ceilDiv(ceilDiv(n, hi), lo) : n / hi / lo;
}
function amount1(lo: bigint, hi: bigint, L: bigint, up: boolean): bigint {
  const n = L * (hi - lo);
  return up ? ceilDiv(n, Q96) : n / Q96;
}
function nextPrice(p: bigint, L: bigint, x: bigint, zeroForOne: boolean): bigint {
  if (!zeroForOne) return p + (x << 96n) / L;
  if (x === 0n) return p;
  const n = L << 96n, product = x * p;
  return product <= MAX_UINT256 && n + product <= MAX_UINT256 ? ceilDiv(n * p, n + product) : ceilDiv(n, n / p + x);
}

export interface V3Tick { index: number; net: bigint }
export interface V3State {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Hundredths of a basis point: 500 = 0.05%. */
  fee: number;
  /** 0 if unknown. Only affects rounding of the last few wei. */
  tickSpacing: number;
  /** Initialized ticks, ascending. */
  ticks: V3Tick[];
  /** Ticks are known to be complete between these. */
  minTick: number;
  maxTick: number;
}

/** Output of selling `amountIn`, or null when the trade would leave the range whose ticks are known. */
export function quoteExactInput(s: V3State, zeroForOne: boolean, amountIn: bigint): bigint | null {
  if (amountIn <= 0n || s.sqrtPriceX96 <= 0n) return 0n;
  let left = amountIn, out = 0n, price = s.sqrtPriceX96, tick = s.tick, L = s.liquidity;
  const fee = BigInt(s.fee);
  // First initialized tick on the side we are moving towards.
  let lo = 0, hi = s.ticks.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (s.ticks[m].index <= tick) lo = m + 1; else hi = m; }
  let i = zeroForOne ? lo - 1 : lo;

  while (left > 0n) {
    const known = zeroForOne ? i >= 0 : i < s.ticks.length;
    let next = known ? s.ticks[i].index : zeroForOne ? s.minTick : s.maxTick, crosses = known;
    if (s.tickSpacing > 0) {
      const c = Math.floor(tick / s.tickSpacing), edge = (zeroForOne ? Math.floor(c / 256) * 256 : Math.floor((c + 1) / 256) * 256 + 255) * s.tickSpacing;
      if (zeroForOne ? edge > next : edge < next) { next = edge; crosses = false; }
    }
    if (next < s.minTick || next > s.maxTick) return null;
    const bounded = Math.max(MIN_TICK, Math.min(MAX_TICK, next));
    let target = sqrtRatioAtTick(bounded);
    if (target < MIN_SQRT_RATIO + 1n) target = MIN_SQRT_RATIO + 1n; if (target > MAX_SQRT_RATIO - 1n) target = MAX_SQRT_RATIO - 1n;

    const afterFee = left * (FEE_UNIT - fee) / FEE_UNIT;
    let used = zeroForOne ? amount0(target, price, L, true) : amount1(price, target, L, true);
    const reached = afterFee >= used ? target : nextPrice(price, L, afterFee, zeroForOne), full = reached === target;
    if (!full) used = zeroForOne ? amount0(reached, price, L, true) : amount1(price, reached, L, true);
    out += zeroForOne ? amount1(reached, price, L, false) : amount0(price, reached, L, false);
    left -= full ? used + ceilDiv(used * fee, FEE_UNIT - fee) : left;
    price = reached;
    if (left <= 0n) break;
    if (bounded === MIN_TICK || bounded === MAX_TICK || (!crosses && next === (zeroForOne ? s.minTick : s.maxTick))) return null;
    if (crosses) { L += zeroForOne ? -s.ticks[i].net : s.ticks[i].net; i += zeroForOne ? -1 : 1; if (L < 0n) return null; }
    tick = zeroForOne ? next - 1 : next;
  }
  return out;
}

/** Liquidity in range at `tick`, walked from a state whose ticks are known. Null outside that range. */
export function liquidityAt(s: V3State, tick: number): bigint | null {
  if (tick < s.minTick || tick >= s.maxTick) return null;
  let L = s.liquidity;
  for (const t of s.ticks) {
    if (t.index > s.tick && t.index <= tick) L += t.net;
    else if (t.index <= s.tick && t.index > tick) L -= t.net;
  }
  return L;
}

const SPACING: Record<number, number> = { 100: 1, 500: 10, 2500: 50, 3000: 60, 10000: 200 };
export const spacingForFee = (fee: number): number => SPACING[fee] || 0;
