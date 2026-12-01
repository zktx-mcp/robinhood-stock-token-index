export const nanosecondsPerMillisecond = 1_000_000n;

const httpDatePatterns = [
  /^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/u,
  /^[A-Z][a-z]+, [0-9]{2}-[A-Z][a-z]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/u,
  /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9][0-9] [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/u,
];

export function parseRetryAfter(value, receivedAt) {
  if (typeof value !== "string") return undefined;
  if (/^[0-9]+$/u.test(value)) {
    return { elapsedUntil: receivedAt + BigInt(value) * 1_000n * nanosecondsPerMillisecond };
  }
  if (!httpDatePatterns.some((pattern) => pattern.test(value))) return undefined;
  const target = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
  if (Number.isFinite(target)) return { utcUntil: BigInt(target) };
  return undefined;
}

export function remainingRetryNanoseconds(deadline, elapsedNow, utcNow) {
  const elapsedWait = deadline?.elapsedUntil === undefined ? 0n : deadline.elapsedUntil - elapsedNow();
  const utcWait = deadline?.utcUntil === undefined ? 0n : (deadline.utcUntil - BigInt(utcNow())) * nanosecondsPerMillisecond;
  const remaining = elapsedWait > utcWait ? elapsedWait : utcWait;
  return remaining > 0n ? remaining : 0n;
}

export function roundUpToMilliseconds(nanoseconds) {
  return Number((nanoseconds + nanosecondsPerMillisecond - 1n) / nanosecondsPerMillisecond);
}
