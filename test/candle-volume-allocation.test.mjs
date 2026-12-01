import assert from "node:assert/strict";
import test from "node:test";

import { canAllocateCandleVolumes } from "../collector/candle-volume-allocation.mjs";

test("bounded candle allocation agrees with direct enumeration of small raw volume pairs", () => {
  const inputs = [
    [[2n, 3n, 3n]],
    [[2n, 3n, 3n], [3n, 2n, 4n]],
    [[1n, 1n, 2n], [1n, 7n, 2n], [1n, 3n, 2n]],
    [[1n, 3n, 3n], [1n, 1n, 2n], [1n, 9n, 1n], [1n, 7n, 3n]],
    [[5n, 2n, 1n], [2n, 5n, 3n], [4n, 3n, 0n], [3n, 1n, 4n]],
    [[6n, 1n, 0n], [9n, 4n, 0n], [5n, 3n, 0n], [7n, 5n, 0n]],
  ];
  for (const input of inputs) {
    const groups = input.map(([base, quote, maximumExtra]) => ({ base, quote, maximumExtra }));
    let possible = [[0n, 0n]];
    for (const { base, quote, maximumExtra } of groups) {
      const next = [];
      for (const [existingBase, existingQuote] of possible) {
        for (let extra = 0n; extra <= maximumExtra; extra += 1n) {
          next.push([existingBase + extra * base, existingQuote + extra * quote]);
        }
      }
      possible = next;
    }
    const possibleTotals = new Set(possible.map(([base, quote]) => `${base},${quote}`));
    const baseMaximum = groups.reduce((sum, { base, maximumExtra }) => sum + base * maximumExtra, 0n);
    const quoteMaximum = groups.reduce((sum, { quote, maximumExtra }) => sum + quote * maximumExtra, 0n);
    for (let base = 0n; base <= baseMaximum + 1n; base += 1n) {
      for (let quote = 0n; quote <= quoteMaximum + 1n; quote += 1n) {
        const total = `${base},${quote}`;
        assert.equal(canAllocateCandleVolumes(groups, base, quote), possibleTotals.has(total), total);
      }
    }
  }
});

test("allocation uses exact coefficients for a large feasible total and a nearby impossible total", () => {
  const maximumExtra = 10n ** 37n;
  const groups = [3n, 1n, 9n, 7n].map((quote) => ({ base: 1n, quote, maximumExtra }));
  assert.equal(canAllocateCandleVolumes(groups, maximumExtra, 7n * maximumExtra), true);
  assert.equal(canAllocateCandleVolumes(groups, maximumExtra, 7n * maximumExtra + 1n), false);
});
