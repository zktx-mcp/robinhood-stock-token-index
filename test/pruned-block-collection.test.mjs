import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { maximumMarketDataAssetBytes } from "../collector/market-data-assets.mjs";
import { decodeMarketDataConfiguration, loadMarketDataConfiguration, nativeEthAddress } from "../collector/market-data-configuration.mjs";
import { runMarketDataCollectOperation } from "../collector/market-data-operation.mjs";
import { createMarketDataReader } from "../collector/market-data-reader.mjs";
import { verifyMarketDataRecording } from "../collector/market-data-verifier.mjs";
import { RpcClient } from "../collector/rpc-client.mjs";
import { RpcResponseRejectedError } from "../collector/rpc-endpoint.mjs";
import { prepareSharedCollectionPhase } from "../collector/shared-collection.mjs";
import { DirectoryStore } from "../storage/directory-store.mjs";
import { marketDataBlockHash, marketDataConfigurationBytes, marketDataSwapLog } from "./market-data-fixtures.mjs";

const sourceBlock = 1_000_000n;
const anchorBlock = sourceBlock + 1n;
const finalizedBlock = sourceBlock + 205n;
const sourceSeconds = Date.parse("2026-11-29T13:00:00.000Z") / 1_000;
const quantity = (number) => `0x${BigInt(number).toString(16)}`;

async function collectionFixture(availableFrom, finalizedNumber = finalizedBlock) {
  const { value } = await loadMarketDataConfiguration();
  const raw = structuredClone(value);
  const market = raw.baseCurrencies[nativeEthAddress];
  const anchorKey = Object.hasOwn(market, "initialize") ? "initialize" : "startAnchor";
  market[anchorKey] = { blockNumber: anchorBlock.toString(), timestamp: "2026-11-29T13:00:12.000Z" };
  raw.baseCurrencies = { [nativeEthAddress]: market };
  const admittedConfiguration = decodeMarketDataConfiguration(marketDataConfigurationBytes(raw));
  const { configuration } = admittedConfiguration;
  const [base] = configuration.bases;
  const tradeBlock = sourceBlock + 135n;
  const trade = marketDataSwapLog({
    configuration, base, blockNumber: tradeBlock, baseAmountRaw: 10n ** 18n, quoteAmountRaw: 2_000_000_001n,
  });
  const probes = [];
  let logReads = 0;
  const answer = ({ id, method, params }) => {
    const response = { jsonrpc: "2.0", id };
    if (method === "eth_chainId") return { ...response, result: quantity(configuration.numericChainId) };
    if (method === "eth_getBlockByNumber") {
      const number = params[0] === "finalized" ? finalizedNumber : BigInt(params[0]);
      assert.ok(number <= finalizedNumber);
      probes.push(number);
      if (number < availableFrom) {
        return { ...response, error: { code: 4444, message: "Pruned fixture history" } };
      }
      return { ...response, result: {
        number: quantity(number),
        hash: marketDataBlockHash(number),
        timestamp: quantity(sourceSeconds + Number(number - sourceBlock) * 12),
      } };
    }
    assert.equal(method, "eth_getLogs");
    logReads += 1;
    const [filter] = params;
    assert.equal(filter.address, configuration.poolManager);
    assert.deepEqual(filter.topics, [configuration.swapTopic, [base.poolId]]);
    return {
      ...response,
      result: BigInt(filter.fromBlock) <= tradeBlock && tradeBlock <= BigInt(filter.toBlock) ? [trade] : [],
    };
  };
  let elapsed = 0n;
  const rpc = new RpcClient({
    url: "https://rpc.example",
    requestDelayMilliseconds: 1,
    requestTimeoutMilliseconds: 1_000,
    maximumResponseBytes: 16_384,
    maximumRpcAttempts: 1,
    maximumRpcRetryDelayMilliseconds: 1_000,
    elapsedNowImplementation: () => elapsed,
    sleepImplementation: async (milliseconds) => { elapsed += BigInt(milliseconds) * 1_000_000n; },
    fetchImplementation: async (_url, { body }) => {
      const request = JSON.parse(body);
      return Response.json(Array.isArray(request) ? request.map(answer) : answer(request));
    },
  });
  return { admittedConfiguration, probes, rpc, logReads: () => logReads };
}

test("a first collection and history fill publish on an RPC without distant block headers", async () => {
  const availableFrom = sourceBlock - 2n;
  const { admittedConfiguration, probes, rpc, logReads } = await collectionFixture(availableFrom);
  const root = await mkdtemp(join(tmpdir(), "pruned-block-collection-"));
  try {
    const store = new DirectoryStore({ root, maximumArtifactBytes: maximumMarketDataAssetBytes });
    const collected = await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store });
    assert.deepEqual(collected.phases.map(({ phase, status }) => [phase, status]), [
      ["current", "published"], ["history", "published"],
    ]);
    assert.equal(logReads(), 2);
    assert.ok(probes.every((number) => number >= availableFrom));
    assert.ok(probes.includes(anchorBlock));
    assert.ok(probes.includes(sourceBlock - 1n));
    const { configuration } = admittedConfiguration;
    const reader = createMarketDataReader({ configuration, store, maximumBytes: maximumMarketDataAssetBytes });
    const selected = await reader.selection();
    const [pool] = Object.values(selected.baseStates[nativeEthAddress].pools);
    assert.deepEqual(pool.sourceFrom, {
      blockNumber: sourceBlock.toString(), timestamp: "2026-11-29T13:00:00.000Z",
    });
    assert.equal(pool.historyFrom.timestamp, "2026-11-29T13:11:00.000Z");
    assert.equal(selected.root.currentUntil.timestamp, "2026-11-29T13:41:00.000Z");
    assert.equal((await verifyMarketDataRecording({ admittedConfiguration, store })).status, "verified");
    for (const [resolution, start, tradeCount] of [["1m", "13:27", 1], ["15m", "13:15", "1"]]) {
      const result = await reader.readResolution({ baseCurrencyAddress: nativeEthAddress, month: "2026-11", resolution });
      assert.equal(result.status, "read");
      const candle = result.files.flatMap((file) => file.value.candles)[0];
      assert.equal(candle.intervalStart, `2026-11-29T${start}:00.000Z`);
      for (const field of ["open", "high", "low", "close"]) {
        assert.deepEqual(candle[field], { numerator: "2000000001", denominator: "1000000" });
      }
      assert.equal(candle.tradeCount, tradeCount);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a pruned anchor predecessor prevents collection and publication", async () => {
  const { admittedConfiguration, rpc, logReads } = await collectionFixture(sourceBlock);
  const root = await mkdtemp(join(tmpdir(), "pruned-block-collect-rejection-"));
  try {
    const store = new DirectoryStore({ root, maximumArtifactBytes: maximumMarketDataAssetBytes });
    const failures = [];
    await assert.rejects(runMarketDataCollectOperation({
      admittedConfiguration, rpcClients: [rpc], store, onEndpointFailure: (failure) => failures.push(failure),
    }), /All shared-collection RPC endpoints were unavailable/);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].rpcCode, 4444);
    assert.equal(logReads(), 0);
    assert.equal((await store.readMarketDataPublication()).status, "absent");
    assert.deepEqual(await verifyMarketDataRecording({ admittedConfiguration, store }), { status: "unpublished" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function boundaryAt(number) {
  return {
    blockNumber: number.toString(),
    timestamp: new Date((sourceSeconds + Number(number - sourceBlock) * 12) * 1_000).toISOString(),
  };
}

function retainedState(configuration, currentUntil, historyFrom) {
  const [market] = configuration.bases;
  return {
    poolManager: configuration.poolManager,
    quoteAddress: configuration.quoteAddress,
    quoteDecimals: configuration.quoteDecimals,
    currentUntil,
    baseCurrencies: {
      [market.baseCurrencyAddress]: {
        decimals: market.decimals,
        pools: {
          [market.poolId]: {
            historyFrom,
            sourceFrom: boundaryAt(sourceBlock),
            poolKey: market.poolKey,
            startAnchor: market.startAnchor,
          },
        },
        poolPeriods: [{
          fromBlock: historyFrom.blockNumber,
          fromTimestamp: historyFrom.timestamp,
          poolId: market.poolId,
          untilBlock: currentUntil.blockNumber,
          untilTimestamp: currentUntil.timestamp,
        }],
      },
    },
  };
}

test("catch-up and history preparation verify saved edges and search only nearby headers", async () => {
  const savedBlock = sourceBlock + 400n;
  const headMinute = sourceBlock + 600_000n;
  for (const phase of ["current", "history"]) {
    const { admittedConfiguration, probes, rpc } = await collectionFixture(sourceBlock - 1n, headMinute + 1n);
    const { configuration } = admittedConfiguration;
    const state = phase === "current"
      ? retainedState(configuration, boundaryAt(savedBlock), boundaryAt(sourceBlock))
      : retainedState(configuration, boundaryAt(headMinute), boundaryAt(savedBlock));
    const start = phase === "current" ? boundaryAt(savedBlock) : boundaryAt(savedBlock - 75n);
    const end = phase === "current" ? boundaryAt(savedBlock + 75n) : boundaryAt(savedBlock);
    const { preparedPhase } = await prepareSharedCollectionPhase({ admittedConfiguration, state, rpcClients: [rpc] });
    assert.equal(preparedPhase.phase, phase);
    assert.deepEqual(preparedPhase.ranges, [{
      fromBlock: start.blockNumber,
      fromTimestamp: start.timestamp,
      poolIds: configuration.poolIds,
      untilBlock: end.blockNumber,
      untilTimestamp: end.timestamp,
    }]);
    assert.ok(probes.includes(savedBlock));
    assert.ok(probes.includes(savedBlock - 1n));
    assert.ok(probes.every((block) => (
      block >= savedBlock - 150n && block <= savedBlock + 150n || block >= headMinute - 5n
    )), "A saved boundary near the target should prevent searching the gap to the head.");
  }
});

test("a saved edge with the wrong block number is rejected before collecting logs", async () => {
  const savedBlock = sourceBlock + 400n;
  const { admittedConfiguration, rpc, logReads } = await collectionFixture(sourceBlock - 1n, sourceBlock + 600_001n);
  const currentUntil = { ...boundaryAt(savedBlock), blockNumber: (savedBlock + 1n).toString() };
  const state = retainedState(admittedConfiguration.configuration, currentUntil, boundaryAt(sourceBlock));
  await assert.rejects(prepareSharedCollectionPhase({ admittedConfiguration, state, rpcClients: [rpc] }), (error) => (
    error instanceof RpcResponseRejectedError && error.reason === "response_result_invalid"
  ));
  assert.equal(logReads(), 0);
});
