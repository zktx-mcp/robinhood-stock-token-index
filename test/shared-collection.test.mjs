import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeRobinhoodFixtureConfiguration,
  loadRobinhoodFixtureConfiguration,
} from "./index-profiles.mjs";
import { RpcClient } from "../collector/rpc-client.mjs";
import { marketDataRpcLimits, RpcResponseRejectedError, rpcMethods } from "../collector/rpc-endpoint.mjs";
import { FakeSharedRpc } from "./shared-rpc-fixture.mjs";
import {
  executeSharedCollectionPhase,
  prepareSharedCollectionPhase,
} from "../collector/shared-collection.mjs";
import {
  marketDataBlockHash,
  marketDataConfigurationBytes,
  marketDataSwapLog,
} from "./market-data-fixtures.mjs";

const minuteFloor = (value) => new Date(Math.floor(Date.parse(value) / 60_000) * 60_000).toISOString();

function baseState(base, currentUntil, { historyFrom } = {}) {
  const sourceFrom = {
    blockNumber: (BigInt(base.startAnchor.blockNumber) - 1n).toString(),
    timestamp: minuteFloor(base.startAnchor.timestamp),
  };
  const admittedHistoryFrom = historyFrom ?? sourceFrom;
  return {
    decimals: base.decimals,
    pools: {
      [base.poolId]: {
        historyFrom: admittedHistoryFrom,
        startAnchor: base.startAnchor,
        poolKey: base.poolKey,
        sourceFrom,
      },
    },
    poolPeriods: [{
      fromBlock: admittedHistoryFrom.blockNumber,
      fromTimestamp: admittedHistoryFrom.timestamp,
      poolId: base.poolId,
      untilBlock: currentUntil.blockNumber,
      untilTimestamp: currentUntil.timestamp,
    }],
  };
}

function stateFor(configuration, bases, currentUntil, histories = {}) {
  return {
    currentUntil,
    poolManager: configuration.poolManager,
    quoteAddress: configuration.quoteAddress,
    quoteDecimals: configuration.quoteDecimals,
    baseCurrencies: Object.fromEntries(bases.map((base) => [
      base.baseCurrencyAddress,
      baseState(base, currentUntil, { historyFrom: histories[base.baseCurrencyAddress] }),
    ])),
  };
}

async function collectSharedPhase(inputs) {
  const preparation = await prepareSharedCollectionPhase(inputs);
  return executeSharedCollectionPhase({ ...inputs, preparation });
}

const capacityOriginBlock = 50_000_000n;
const capacityOriginTimestamp = "2026-08-27T00:00:00.000Z";

function capacityRpc({ configuration, blockTimes, swaps, maximumLogs = Infinity, overflow = "server" }) {
  const finalizedBlock = capacityOriginBlock + BigInt(blockTimes.length - 1);
  const originSeconds = Date.parse(capacityOriginTimestamp) / 1000;
  const maximumResponseBytes = 524_288;
  const blockRequests = [];
  const logRequests = [];
  let elapsed = 0n;
  const quantity = (number) => `0x${BigInt(number).toString(16)}`;
  const logs = swaps.map(([offset, poolIndex = 0]) => {
    const poolId = configuration.poolIds.at(poolIndex);
    const base = configuration.bases.find((candidate) => candidate.poolId === poolId);
    return marketDataSwapLog({
      configuration,
      base,
      blockNumber: capacityOriginBlock + BigInt(offset),
      baseAmountRaw: 10n ** BigInt(base.decimals),
      quoteAmountRaw: 1_000_000n,
      logIndex: poolIndex === 0 ? 0 : 1,
    });
  });
  const respond = ({ id, method, params }) => {
    const response = { jsonrpc: "2.0", id };
    if (method === rpcMethods.chainId) return { ...response, result: quantity(configuration.numericChainId) };
    if (method === rpcMethods.getBlockByNumber) {
      const selector = params[0];
      const number = selector === "finalized" ? finalizedBlock : BigInt(selector);
      blockRequests.push({ selector, number });
      const offset = Number(number - capacityOriginBlock);
      const timestamp = offset < 0 ? Math.max(0, originSeconds + offset * 60) : originSeconds + blockTimes[offset];
      return { ...response, result: { number: quantity(number), hash: marketDataBlockHash(number), timestamp: quantity(timestamp) } };
    }
    assert.equal(method, rpcMethods.getLogs);
    const [filter] = params;
    const from = BigInt(filter.fromBlock);
    const until = BigInt(filter.toBlock) + 1n;
    const poolIds = filter.topics[1];
    logRequests.push({ from, until, poolIds });
    const matches = logs.filter((log) => (
      BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) < until && poolIds.includes(log.topics[1])
    ));
    if (matches.length > maximumLogs && overflow === "server") {
      return { ...response, error: { code: -32000, message: `logs matched by query exceeds limit of ${maximumLogs}` } };
    }
    const success = { ...response, result: matches };
    return matches.length > maximumLogs ? JSON.stringify(success).padEnd(maximumResponseBytes + 1, " ") : success;
  };
  const rpc = new RpcClient({
    ...marketDataRpcLimits,
    maximumResponseBytes,
    url: "https://offline.example",
    elapsedNowImplementation: () => elapsed,
    sleepImplementation: async (milliseconds) => { elapsed += BigInt(milliseconds) * 1_000_000n; },
    fetchImplementation: async (_url, { body }) => {
      const request = JSON.parse(body);
      const response = Array.isArray(request) ? request.map(respond) : respond(request);
      return typeof response === "string" ? new Response(response) : Response.json(response);
    },
  });
  return { rpc, logRequests, blockRequests };
}

function capacityState(configuration) {
  return stateFor(configuration, configuration.bases, {
    blockNumber: capacityOriginBlock.toString(), timestamp: capacityOriginTimestamp,
  });
}

test("capacity division sends a strictly smaller physical filter even with sparse block times", async (t) => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const allPools = configuration.poolIds;
  const midpoint = Math.floor(allPools.length / 2);
  const cases = [
    {
      name: "one block with a server count cap",
      blockTimes: [0, 900], swaps: [[0], [0, -1]], maximumLogs: 1,
      expected: [[0, 1, allPools], [0, 1, allPools.slice(0, midpoint)], [0, 1, allPools.slice(midpoint)]],
    },
    {
      name: "one block with a local byte cap",
      blockTimes: [0, 900], swaps: [[0], [0, -1]], maximumLogs: 1, overflow: "bytes",
      expected: [[0, 1, allPools], [0, 1, allPools.slice(0, midpoint)], [0, 1, allPools.slice(midpoint)]],
    },
    {
      name: "effective UTC minute after the nominal midpoint",
      blockTimes: [661, 662, 780, 781, 900], swaps: [[0], [1], [2], [3]], maximumLogs: 2,
      expected: [[0, 4, allPools], [0, 2, allPools], [2, 4, allPools]],
    },
    {
      name: "effective UTC minute before the nominal midpoint",
      blockTimes: [0, 59, 60, 61, 900], swaps: [[0], [1], [2], [3]], maximumLogs: 2,
      expected: [[0, 4, allPools], [0, 2, allPools], [2, 4, allPools]],
    },
    {
      name: "several blocks in one UTC minute",
      blockTimes: [420, 421, 459, 900], swaps: [[0], [1], [2]], maximumLogs: 1,
      expected: [[0, 3, allPools], [0, 1, allPools], [1, 3, allPools], [1, 2, allPools], [2, 3, allPools]],
    },
  ];
  for (const { name, blockTimes, swaps, maximumLogs, overflow, expected } of cases) {
    await t.test(name, async () => {
      const control = capacityRpc({ configuration, blockTimes, swaps });
      const capped = capacityRpc({ configuration, blockTimes, swaps, maximumLogs, overflow });
      const inputs = { admittedConfiguration, state: capacityState(configuration) };
      const unrestricted = await collectSharedPhase({ ...inputs, rpcClients: [control.rpc] });
      const split = await collectSharedPhase({ ...inputs, rpcClients: [capped.rpc] });
      assert.deepEqual(split, unrestricted);
      const intervals = capped.logRequests.map(({ from, until }) => (
        [Number(from - capacityOriginBlock), Number(until - capacityOriginBlock)]
      ));
      assert.deepEqual(intervals, expected.map(([from, until]) => [from, until]));
      assert.deepEqual(capped.logRequests.map(({ poolIds }) => poolIds), expected.map(([, , poolIds]) => poolIds));
    });
  }
});

test("preparation and collection share header transfers only within the same phase", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const blockTimes = Array.from({ length: 301 }, (_, offset) => offset * 3);
  const swaps = [
    ...Array.from({ length: 120 }, (_, offset) => [offset + 2]),
    ...Array.from({ length: 121 }, (_, offset) => [offset + 145]),
  ];
  const control = capacityRpc({ configuration, blockTimes, swaps });
  const capped = capacityRpc({ configuration, blockTimes, swaps, maximumLogs: 150 });
  const inputs = { admittedConfiguration, state: capacityState(configuration) };
  const unrestricted = await collectSharedPhase({ ...inputs, rpcClients: [control.rpc] });
  const executeInputs = { ...inputs, rpcClients: [capped.rpc] };
  const executions = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    capped.blockRequests.length = 0;
    const preparation = await prepareSharedCollectionPhase(executeInputs);
    const preparedNumbers = new Set(capped.blockRequests.map(({ number }) => number));
    const preparedRequestCount = capped.blockRequests.length;
    const result = await executeSharedCollectionPhase({ ...executeInputs, preparation });
    assert.deepEqual(result, unrestricted);
    assert.equal(capped.blockRequests.filter(({ selector }) => selector === "finalized").length, 1);
    assert.ok(capped.blockRequests.length > preparedRequestCount);
    assert.ok(capped.blockRequests.slice(preparedRequestCount).every(({ number }) => !preparedNumbers.has(number)));
    const numbers = capped.blockRequests.map(({ number }) => number);
    assert.ok(numbers.includes(capacityOriginBlock));
    assert.ok(numbers.includes(capacityOriginBlock + 300n));
    executions.push(numbers);
  }
  assert.deepEqual(executions[1], executions[0]);
  const duplicates = executions[0].filter((number, index, numbers) => numbers.indexOf(number) !== index);
  assert.deepEqual(duplicates, []);
});

test("one undivided request covers all PoolIds before capacity-only PoolId splitting", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = { blockNumber: originBlock.toString(), timestamp: "2026-08-27T00:00:00.000Z" };
  const finalizedNumber = originBlock + 60n;
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber,
    secondsPerBlock: 60,
    maximumPoolIds: 4,
  });
  rpc.logs = configuration.bases.map((base, index) => marketDataSwapLog({
    configuration,
    base,
    blockNumber: originBlock,
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: BigInt(index + 1) * 1_000_000n,
    transactionIndex: index,
    logIndex: index,
  }));
  const completed = await collectSharedPhase({
    admittedConfiguration,
    state: stateFor(configuration, configuration.bases.slice(0, 2), currentUntil),
    rpcClients: [rpc],
  });
  assert.equal(completed.result.phase, "current");
  assert.equal(completed.result.bases.length, configuration.bases.length);
  assert.deepEqual(rpc.logRequests[0].poolIds, configuration.poolIds);
  assert.ok(rpc.logRequests.length > 1);
  assert.ok(completed.result.bases.every((base) => base.candles.length === 1));
  assert.ok(completed.result.bases.every((base) => base.coverage.untilTimestamp === "2026-08-27T00:15:00.000Z"));
});

test("endpoint fallback discards a partial history attempt and repeats the exact prepared ranges", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = { blockNumber: originBlock.toString(), timestamp: "2026-08-27T00:15:00.000Z" };
  const [first, second] = configuration.bases;
  const template = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock,
    secondsPerBlock: 10,
  });
  const histories = {
    [first.baseCurrencyAddress]: {
      blockNumber: template.blockAt("2026-08-26T12:00:00.000Z").toString(),
      timestamp: "2026-08-26T12:00:00.000Z",
    },
    [second.baseCurrencyAddress]: {
      blockNumber: template.blockAt("2026-08-26T11:55:00.000Z").toString(),
      timestamp: "2026-08-26T11:55:00.000Z",
    },
  };
  const state = stateFor(configuration, configuration.bases, currentUntil, histories);
  const primary = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock,
    secondsPerBlock: 10,
    unavailableLogRequest: 2,
  });
  primary.logs = [marketDataSwapLog({
    configuration,
    base: second,
    blockNumber: primary.blockAt("2026-08-26T11:42:00.000Z"),
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: 999_000_000n,
  })];
  const fallback = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock,
    secondsPerBlock: 10,
  });
  fallback.logs = [
    marketDataSwapLog({
      configuration,
      base: first,
      blockNumber: fallback.blockAt("2026-08-26T11:50:00.000Z"),
      baseAmountRaw: 10n ** 18n,
      quoteAmountRaw: 2_000_000n,
      transactionIndex: 0,
    }),
    marketDataSwapLog({
      configuration,
      base: second,
      blockNumber: fallback.blockAt("2026-08-26T11:50:00.000Z"),
      baseAmountRaw: 10n ** 18n,
      quoteAmountRaw: 3_000_000n,
      transactionIndex: 1,
      logIndex: 2,
    }),
  ];
  const failures = [];
  const completed = await collectSharedPhase({
    admittedConfiguration,
    state,
    rpcClients: [primary, fallback],
    onEndpointFailure: (failure) => failures.push(failure),
  });
  assert.equal(completed.selectedEndpointIndex, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].endpointIndex, 0);
  assert.deepEqual(primary.logRequests[0], fallback.logRequests[0]);
  const secondResult = completed.result.bases.find((base) => base.baseCurrencyAddress === second.baseCurrencyAddress);
  assert.equal(secondResult.candles.length, 1);
  assert.deepEqual(secondResult.candles[0].close, { numerator: "3", denominator: "1" });
});

test("a malformed earlier page is fatal before a later page can become unavailable", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = { blockNumber: originBlock.toString(), timestamp: "2026-08-27T00:15:00.000Z" };
  const [first, second] = configuration.bases;
  const primary = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock,
    secondsPerBlock: 10,
    unavailableLogRequest: 2,
  });
  const histories = {
    [first.baseCurrencyAddress]: {
      blockNumber: primary.blockAt("2026-08-26T12:00:00.000Z").toString(),
      timestamp: "2026-08-26T12:00:00.000Z",
    },
    [second.baseCurrencyAddress]: {
      blockNumber: primary.blockAt("2026-08-26T11:55:00.000Z").toString(),
      timestamp: "2026-08-26T11:55:00.000Z",
    },
  };
  const malformed = marketDataSwapLog({
    configuration,
    base: second,
    blockNumber: primary.blockAt("2026-08-26T11:42:00.000Z"),
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: 1_000_000n,
  });
  malformed.data = [malformed.data];
  primary.logs = [malformed];
  let fallbackUsed = false;
  const fallback = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock,
    secondsPerBlock: 10,
  });
  const fallbackVerify = fallback.verifyChain.bind(fallback);
  fallback.verifyChain = async (...args) => {
    fallbackUsed = true;
    return fallbackVerify(...args);
  };
  await assert.rejects(collectSharedPhase({
    admittedConfiguration,
    state: stateFor(configuration, configuration.bases, currentUntil, histories),
    rpcClients: [primary, fallback],
  }), (error) => error instanceof RpcResponseRejectedError && error.reason === "response_result_invalid");
  assert.equal(primary.logRequests.length, 1);
  assert.equal(fallbackUsed, false);
});

test("a malformed log outside the requested PoolId set is fatal before fallback", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = { blockNumber: originBlock.toString(), timestamp: "2026-08-27T00:00:00.000Z" };
  const primary = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock + 1n,
    secondsPerBlock: 60,
    returnLogsOutsideFilter: true,
  });
  const malformed = marketDataSwapLog({
    configuration,
    base: configuration.bases[0],
    blockNumber: originBlock,
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: 1_000_000n,
    poolId: `0x${"f".repeat(64)}`,
  });
  malformed.data = [malformed.data];
  primary.logs = [malformed];
  let fallbackUsed = false;
  const fallback = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock + 1n,
    secondsPerBlock: 60,
  });
  const fallbackVerify = fallback.verifyChain.bind(fallback);
  fallback.verifyChain = async (...args) => {
    fallbackUsed = true;
    return fallbackVerify(...args);
  };
  await assert.rejects(collectSharedPhase({
    admittedConfiguration,
    state: stateFor(configuration, configuration.bases.slice(0, 2), currentUntil),
    rpcClients: [primary, fallback],
  }), (error) => error instanceof RpcResponseRejectedError && error.reason === "response_result_invalid");
  assert.equal(fallbackUsed, false);
});

test("a prepared phase performs no log read and fixes the target reused by the next phase", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: "2026-08-27T00:00:00.000Z",
    finalizedNumber: originBlock + 20n,
    secondsPerBlock: 60,
  });
  const firstState = stateFor(configuration, configuration.bases, {
    blockNumber: originBlock.toString(),
    timestamp: "2026-08-27T00:00:00.000Z",
  });
  const first = await prepareSharedCollectionPhase({
    admittedConfiguration,
    state: firstState,
    rpcClients: [rpc],
  });
  assert.equal(rpc.logRequests.length, 0);
  assert.equal(first.preparedPhase.target.timestamp, "2026-08-27T00:20:00.000Z");
  assert.equal(first.preparedPhase.work[0].untilTimestamp, "2026-08-27T00:15:00.000Z");

  rpc.finalizedNumber = originBlock + 25n;
  const secondState = stateFor(configuration, configuration.bases, {
    blockNumber: (originBlock + 15n).toString(),
    timestamp: "2026-08-27T00:15:00.000Z",
  });
  const next = {
    admittedConfiguration,
    fixedFinalizedBlock: first.preparedPhase.finalizedBlock,
    state: secondState,
    rpcClients: [rpc],
  };
  const searched = await prepareSharedCollectionPhase(next);
  const searchedTimestamps = [];
  const blockRequests = [];
  const findBoundary = rpc.findFirstBlockAtOrAfterTimestamp.bind(rpc);
  const getBlock = rpc.getBlock.bind(rpc);
  rpc.findFirstBlockAtOrAfterTimestamp = async (timestamp, ...bounds) => {
    searchedTimestamps.push(timestamp);
    return findBoundary(timestamp, ...bounds);
  };
  rpc.getBlock = async (selector) => {
    blockRequests.push(selector);
    return getBlock(selector);
  };
  const second = await prepareSharedCollectionPhase({ ...next, previousPreparation: first });
  assert.deepEqual(second.preparedPhase, searched.preparedPhase);
  const targetTimestamp = Date.parse(first.preparedPhase.target.timestamp) / 1_000;
  assert.ok(!searchedTimestamps.includes(targetTimestamp));
  assert.ok(blockRequests.includes(originBlock + 19n));
  assert.deepEqual(second.preparedPhase.finalizedBlock, first.preparedPhase.finalizedBlock);
  assert.equal(second.preparedPhase.target.timestamp, first.preparedPhase.target.timestamp);
  assert.equal(second.preparedPhase.work[0].fromTimestamp, "2026-08-27T00:15:00.000Z");
  assert.equal(second.preparedPhase.work[0].untilTimestamp, "2026-08-27T00:20:00.000Z");
  assert.equal(rpc.logRequests.length, 0);

  const otherRpc = new FakeSharedRpc({
    configuration, originBlock, originTimestamp: "2026-08-27T00:00:00.000Z",
    finalizedNumber: rpc.finalizedNumber, secondsPerBlock: 60,
  });
  const otherSearches = [];
  const findOtherBoundary = otherRpc.findFirstBlockAtOrAfterTimestamp.bind(otherRpc);
  otherRpc.findFirstBlockAtOrAfterTimestamp = async (timestamp, ...bounds) => {
    otherSearches.push(timestamp);
    return findOtherBoundary(timestamp, ...bounds);
  };
  const other = await prepareSharedCollectionPhase({ ...next, previousPreparation: first, rpcClients: [otherRpc] });
  assert.deepEqual(other.preparedPhase, searched.preparedPhase);
  assert.ok(otherSearches.includes(targetTimestamp));

  rpc.getBlock = async (selector) => {
    const block = await getBlock(selector);
    return selector === originBlock + 19n ? { ...block, hash: marketDataBlockHash(9n) } : block;
  };
  await assert.rejects(prepareSharedCollectionPhase({ ...next, previousPreparation: first }),
    { name: "RpcResponseRejectedError" });
});

test("a new PoolId exposes the first block of its Initialize minute as sourceFrom", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const oldest = configuration.bases.reduce((left, right) => (
    BigInt(left.startAnchor.blockNumber) < BigInt(right.startAnchor.blockNumber) ? left : right
  ));
  const initializeMinute = minuteFloor(oldest.startAnchor.timestamp);
  const firstMinuteBlock = BigInt(oldest.startAnchor.blockNumber) - 100n;
  const secondsIntoMinute = Math.max(
    1,
    Math.floor((Date.parse(oldest.startAnchor.timestamp) - Date.parse(initializeMinute)) / 1_000),
  );
  const secondsPerBlock = secondsIntoMinute / 100;
  const rpc = new FakeSharedRpc({
    configuration,
    configurationStartAnchorBoundaries: false,
    originBlock: firstMinuteBlock,
    originTimestamp: initializeMinute,
    finalizedNumber: firstMinuteBlock + BigInt(Math.ceil(70 / secondsPerBlock)),
    secondsPerBlock,
  });
  const prepared = await prepareSharedCollectionPhase({
    admittedConfiguration,
    rpcClients: [rpc],
    state: null,
  });
  const work = prepared.preparedPhase.work.find((entry) => entry.poolId === oldest.poolId);
  const source = prepared.preparedPhase.newSources.find((entry) => entry.poolId === oldest.poolId);
  assert.equal(work.fromTimestamp, initializeMinute);
  assert.deepEqual(source.sourceFrom, {
    blockNumber: firstMinuteBlock.toString(),
    timestamp: initializeMinute,
  });
  assert.notEqual(source.sourceFrom.blockNumber, oldest.startAnchor.blockNumber);
});

test("a new base Initialize block must fit its exact initial block boundaries", async () => {
  const admitted = await loadRobinhoodFixtureConfiguration();
  const originBlock = 50_000_000n;
  const missingAddress = admitted.configuration.bases.at(-1).baseCurrencyAddress;
  for (const blockNumber of [originBlock + 4n, originBlock + 15n]) {
    const changedValue = structuredClone(admitted.value);
    changedValue.baseCurrencies[missingAddress].initialize = {
      blockNumber: blockNumber.toString(),
      timestamp: "2026-08-27T00:05:30.000Z",
    };
    const changed = decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(changedValue));
    const { configuration } = changed;
    const rpc = new FakeSharedRpc({
      configuration,
      configurationStartAnchorBoundaries: false,
      originBlock,
      originTimestamp: "2026-08-27T00:00:00.000Z",
      finalizedNumber: originBlock + 60n,
      secondsPerBlock: 60,
    });
    const state = stateFor(
      configuration,
      configuration.bases.filter((base) => base.baseCurrencyAddress !== missingAddress),
      { blockNumber: originBlock.toString(), timestamp: "2026-08-27T00:00:00.000Z" },
    );
    await assert.rejects(() => prepareSharedCollectionPhase({
      admittedConfiguration: changed,
      state,
      rpcClients: [rpc],
    }), /Initialize fact is outside its initial coverage/);
    assert.equal(rpc.logRequests.length, 0);
  }
});

test("execution rejects a different prior state even when it produces the same work ranges", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = {
    blockNumber: originBlock.toString(),
    timestamp: "2026-08-27T00:00:00.000Z",
  };
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock + 1n,
    secondsPerBlock: 60,
  });
  const preparedState = stateFor(configuration, configuration.bases, currentUntil);
  const changedState = structuredClone(preparedState);
  const base = configuration.bases[0];
  const pool = changedState.baseCurrencies[base.baseCurrencyAddress].pools[base.poolId];
  pool.historyFrom = {
    blockNumber: (BigInt(pool.sourceFrom.blockNumber) + 1n).toString(),
    timestamp: new Date(Date.parse(pool.sourceFrom.timestamp) + 60_000).toISOString(),
  };
  changedState.baseCurrencies[base.baseCurrencyAddress].poolPeriods[0].fromBlock
    = pool.historyFrom.blockNumber;
  changedState.baseCurrencies[base.baseCurrencyAddress].poolPeriods[0].fromTimestamp
    = pool.historyFrom.timestamp;
  const preparation = await prepareSharedCollectionPhase({
    admittedConfiguration,
    rpcClients: [rpc],
    state: preparedState,
  });
  await assert.rejects(executeSharedCollectionPhase({
    admittedConfiguration,
    preparation,
    state: changedState,
  }), /Prepared shared-collection input identity changed/);
  assert.equal(rpc.logRequests.length, 0);
});

test("repair uses its recorded block range for both the request and returned coverage", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const originTimestamp = "2026-08-27T00:00:00.000Z";
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp,
    finalizedNumber: originBlock + 15n,
    secondsPerBlock: 60,
  });
  const currentUntil = {
    blockNumber: (originBlock + 15n).toString(),
    timestamp: "2026-08-27T00:15:00.000Z",
  };
  const base = configuration.bases[0];
  const repair = {
    baseCurrencyAddress: base.baseCurrencyAddress,
    fromBlock: (originBlock + 10n).toString(),
    fromTimestamp: "2026-08-27T00:10:00.000Z",
    poolId: base.poolId,
    untilBlock: currentUntil.blockNumber,
    untilTimestamp: currentUntil.timestamp,
  };
  const state = stateFor(configuration, [base], currentUntil, {
    [base.baseCurrencyAddress]: {
      blockNumber: originBlock.toString(),
      timestamp: originTimestamp,
    },
  });
  const completed = await collectSharedPhase({
    admittedConfiguration,
    repair,
    rpcClients: [rpc],
    state,
  });
  assert.deepEqual(rpc.logRequests, [{
    fromBlock: originBlock + 10n,
    poolIds: [base.poolId],
    toBlock: originBlock + 14n,
  }]);
  assert.deepEqual(completed.result.bases[0].coverage, {
    fromBlock: repair.fromBlock,
    fromTimestamp: repair.fromTimestamp,
    poolId: repair.poolId,
    untilBlock: repair.untilBlock,
    untilTimestamp: repair.untilTimestamp,
  });
});

test("repair rejects a block that is not the first block at its timestamp boundary", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: "2026-08-27T00:00:00.000Z",
    finalizedNumber: originBlock + 15n,
    secondsPerBlock: 60,
  });
  const currentUntil = {
    blockNumber: (originBlock + 15n).toString(),
    timestamp: "2026-08-27T00:15:00.000Z",
  };
  const base = configuration.bases[0];
  await assert.rejects(prepareSharedCollectionPhase({
    admittedConfiguration,
    repair: {
      baseCurrencyAddress: base.baseCurrencyAddress,
      fromBlock: (originBlock + 11n).toString(),
      fromTimestamp: "2026-08-27T00:10:00.000Z",
      poolId: base.poolId,
      untilBlock: currentUntil.blockNumber,
      untilTimestamp: currentUntil.timestamp,
    },
    rpcClients: [rpc],
    state: stateFor(configuration, [base], currentUntil, {
      [base.baseCurrencyAddress]: {
        blockNumber: originBlock.toString(),
        timestamp: "2026-08-27T00:00:00.000Z",
      },
    }),
  }), (error) => error instanceof RpcResponseRejectedError && error.reason === "response_result_invalid");
  assert.equal(rpc.logRequests.length, 0);
});

test("collection continues on the endpoint that completed preparation", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = {
    blockNumber: (originBlock + 15n).toString(),
    timestamp: "2026-08-27T00:15:00.000Z",
  };
  const state = stateFor(configuration, configuration.bases, currentUntil);
  const primary = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: "2026-08-27T00:00:00.000Z",
    finalizedNumber: originBlock + 14n,
    secondsPerBlock: 60,
  });
  const fallback = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: "2026-08-27T00:00:00.000Z",
    finalizedNumber: originBlock + 30n,
    secondsPerBlock: 60,
  });
  const preparations = [0, 0];
  for (const [index, rpc] of [primary, fallback].entries()) {
    const verifyChain = rpc.verifyChain.bind(rpc);
    rpc.verifyChain = async (chainId) => {
      preparations[index] += 1;
      await verifyChain(chainId);
    };
  }
  const failures = [];
  const inputs = {
    admittedConfiguration,
    onEndpointFailure: (failure) => failures.push(failure),
    rpcClients: [primary, fallback],
    state,
  };
  const preparation = await prepareSharedCollectionPhase(inputs);
  assert.deepEqual(preparations, [1, 1]);
  const collected = await executeSharedCollectionPhase({ ...inputs, preparation });
  assert.equal(collected.selectedEndpointIndex, 1);
  assert.deepEqual(preparations, [1, 1]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, "required_resource_unavailable");
  assert.equal(primary.logRequests.length, 0);
  assert.equal(fallback.logRequests.length, 1);
});

test("malformed duplicate Swap identity remains fatal", async () => {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const originBlock = 50_000_000n;
  const currentUntil = {
    blockNumber: originBlock.toString(),
    timestamp: "2026-08-27T00:00:00.000Z",
  };
  const base = configuration.bases[0];
  const log = marketDataSwapLog({
    configuration,
    base,
    blockNumber: originBlock,
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: 1_000_000n,
  });
  const rpc = new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp: currentUntil.timestamp,
    finalizedNumber: originBlock + 1n,
    secondsPerBlock: 60,
    logs: [log, structuredClone(log)],
  });
  await assert.rejects(collectSharedPhase({
    admittedConfiguration,
    rpcClients: [rpc],
    state: stateFor(configuration, [base], currentUntil),
  }), (error) => error instanceof RpcResponseRejectedError && error.reason === "response_result_invalid");
});
