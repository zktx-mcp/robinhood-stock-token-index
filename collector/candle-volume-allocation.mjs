import { maximumCombinedSwapAmount, maximumSwapAmountMagnitude } from "./swap.mjs";

function extendedGcd(a, b) {
  let first = a < 0n ? -a : a;
  let second = b < 0n ? -b : b;
  let firstA = 1n;
  let firstB = 0n;
  let secondA = 0n;
  let secondB = 1n;
  while (second !== 0n) {
    const quotient = first / second;
    [first, second] = [second, first - quotient * second];
    [firstA, secondA] = [secondA, firstA - quotient * secondA];
    [firstB, secondB] = [secondB, firstB - quotient * secondB];
  }
  return { divisor: first, coefficientA: a < 0n ? -firstA : firstA, coefficientB: b < 0n ? -firstB : firstB };
}

function floorDivide(value, divisor) {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function ceilDivide(value, divisor) {
  return -floorDivide(-value, divisor);
}

function compareFractions(left, right) {
  return left.numerator * right.denominator - right.numerator * left.denominator;
}

// Intersect the current interval with slope * coordinate <= limit.
function applyBound(interval, slope, limit) {
  if (slope === 0n) return limit >= 0n;
  if (slope > 0n) {
    const upper = { numerator: limit, denominator: slope };
    if (interval.upper === undefined || compareFractions(upper, interval.upper) < 0n) interval.upper = upper;
  } else {
    const lower = { numerator: -limit, denominator: -slope };
    if (interval.lower === undefined || compareFractions(lower, interval.lower) > 0n) interval.lower = lower;
  }
  return interval.lower === undefined || interval.upper === undefined || compareFractions(interval.lower, interval.upper) <= 0n;
}

function integerRange(interval) {
  // The original multipliers are bounded and the free coordinates map injectively to them.
  if (interval.lower === undefined || interval.upper === undefined) throw new Error("Candle allocation bounds are unbounded.");
  const first = ceilDivide(interval.lower.numerator, interval.lower.denominator);
  const last = floorDivide(interval.upper.numerator, interval.upper.denominator);
  return first <= last ? { first, last } : null;
}

function keepLineBelow(interval, lower, upper) {
  return applyBound(
    interval,
    lower.slope * upper.denominator - upper.slope * lower.denominator,
    upper.intercept * lower.denominator - lower.intercept * upper.denominator,
  );
}

// Sum floor((slope * i + intercept) / denominator) for 0 <= i < count.
function floorSum(count, denominator, slope, intercept) {
  let sum = 0n;
  while (true) {
    const slopeQuotient = floorDivide(slope, denominator);
    const interceptQuotient = floorDivide(intercept, denominator);
    sum += slopeQuotient * count * (count - 1n) / 2n + interceptQuotient * count;
    slope -= slopeQuotient * denominator;
    intercept -= interceptQuotient * denominator;
    const height = slope * count + intercept;
    if (height < denominator) return sum;
    // Swap the axes of the remaining lattice points. The denominator now decreases.
    count = height / denominator;
    intercept = height % denominator;
    [denominator, slope] = [slope, denominator];
  }
}

function containsIntegerPoint(bounds) {
  const lowerLines = [];
  const upperLines = [];
  const horizontal = { lower: undefined, upper: undefined };
  for (const { first, second, limit } of bounds) {
    if (second < 0n) lowerLines.push({ slope: first, intercept: -limit, denominator: -second });
    else if (second > 0n) upperLines.push({ slope: -first, intercept: limit, denominator: second });
    else if (!applyBound(horizontal, first, limit)) return false;
  }
  for (const lower of lowerLines) {
    for (const upper of upperLines) {
      const interval = { ...horizontal };
      if (
        !lowerLines.every((line) => keepLineBelow(interval, line, lower))
        || !upperLines.every((line) => keepLineBelow(interval, upper, line))
        || !keepLineBelow(interval, lower, upper)
      ) continue;
      const range = integerRange(interval);
      if (range === null) continue;
      const count = range.last - range.first + 1n;
      const upperFloor = floorSum(count, upper.denominator, upper.slope, upper.slope * range.first + upper.intercept);
      const negativeLowerFloor = floorSum(count, lower.denominator, -lower.slope, -lower.slope * range.first - lower.intercept);
      if (upperFloor + negativeLowerFloor + count > 0n) return true;
    }
  }
  return false;
}

function containsSwapVolumePair(low, high, availableBase, availableQuote) {
  const maximumBase = availableBase < maximumSwapAmountMagnitude ? availableBase : maximumSwapAmountMagnitude;
  const maximumQuote = availableQuote < maximumSwapAmountMagnitude ? availableQuote : maximumSwapAmountMagnitude;
  if ([low, high].some(({ base, quote }) => (
    base <= maximumBase && quote <= maximumQuote && base + quote <= maximumCombinedSwapAmount
  ))) return true;

  return containsIntegerPoint([
    { first: -1n, second: 0n, limit: -1n },
    { first: 1n, second: 0n, limit: maximumBase },
    { first: 0n, second: -1n, limit: -1n },
    { first: 0n, second: 1n, limit: maximumQuote },
    { first: 1n, second: 1n, limit: maximumCombinedSwapAmount },
    { first: low.quote, second: -low.base, limit: 0n },
    { first: -high.quote, second: high.base, limit: 0n },
  ]);
}

export function hasMinimumUnpricedSwapVolumes(low, high, baseVolume, quoteVolume, tradeCount) {
  // At least one trade fits each average quantity bound. These need not be the same trade.
  return containsSwapVolumePair(low, high, baseVolume / tradeCount, quoteVolume)
    && containsSwapVolumePair(low, high, baseVolume, quoteVolume / tradeCount);
}

// Each column carries its coefficients in the two totals, then its original multiplier coordinates.
function eliminate(columns, row) {
  for (let index = row + 1; index < columns.length; index += 1) {
    const pivot = columns[row];
    const other = columns[index];
    const a = pivot[row];
    const b = other[row];
    if (b === 0n) continue;
    const { divisor, coefficientA, coefficientB } = extendedGcd(a, b);
    // This two-column change has determinant 1, so it preserves every integer solution.
    columns[row] = pivot.map((value, axis) => coefficientA * value + coefficientB * other[axis]);
    columns[index] = pivot.map((value, axis) => -(b / divisor) * value + (a / divisor) * other[axis]);
  }
}

export function canAllocateCandleVolumes(groups, baseVolume, quoteVolume) {
  if (groups.length === 1) {
    const [{ base, quote, maximumExtra }] = groups;
    const multiplier = baseVolume / base;
    return baseVolume % base === 0n && multiplier >= 0n
      && multiplier <= maximumExtra && quote * multiplier === quoteVolume;
  }

  const columns = groups.map(({ base, quote }, index) => [
    base, quote, ...groups.map((_, coordinate) => index === coordinate ? 1n : 0n),
  ]);
  eliminate(columns, 0);
  if (baseVolume % columns[0][0] !== 0n) return false;
  const firstCoordinate = baseVolume / columns[0][0];
  const remainingQuote = quoteVolume - columns[0][1] * firstCoordinate;
  eliminate(columns, 1);
  if (remainingQuote % columns[1][1] !== 0n) return false;
  const secondCoordinate = remainingQuote / columns[1][1];

  // Distinct prices make the two totals independent, leaving at most two free coordinates.
  const bounds = [];
  for (let index = 0; index < groups.length; index += 1) {
    const axis = index + 2;
    const fixed = columns[0][axis] * firstCoordinate + columns[1][axis] * secondCoordinate;
    if (groups.length === 2) {
      if (fixed < 0n || fixed > groups[index].maximumExtra) return false;
      continue;
    }
    const first = columns[2][axis];
    const second = columns[3]?.[axis] ?? 0n;
    bounds.push(
      { first, second, limit: groups[index].maximumExtra - fixed },
      { first: -first, second: -second, limit: fixed },
    );
  }
  if (groups.length === 2) return true;
  if (groups.length === 3) {
    const interval = { lower: undefined, upper: undefined };
    return bounds.every(({ first, limit }) => applyBound(interval, first, limit)) && integerRange(interval) !== null;
  }
  return containsIntegerPoint(bounds);
}
