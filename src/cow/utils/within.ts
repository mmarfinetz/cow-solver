export function expireAfter(ms: number): { promise: Promise<null>; cancel: () => void } {
  let timer: NodeJS.Timeout;
  const promise = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); });
  return { promise, cancel: () => clearTimeout(timer) };
}

/** The result of `work`, or null if it takes longer than `ms`. The work itself is not cancelled. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  const expiry = expireAfter(ms);
  work.catch(() => { /* reported through the race, or no longer wanted */ });
  try { return await Promise.race([work, expiry.promise]); } finally { expiry.cancel(); }
}
