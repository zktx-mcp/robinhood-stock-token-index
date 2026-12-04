import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main } from "../cli.mjs";
import { decodeArtifact } from "../collector/canonical.mjs";
import { setDiagnosticSink } from "../collector/diagnostics.mjs";
import { runMarketDataCollectOperation, runMarketDataRepairOperation } from "../collector/market-data-operation.mjs";
import { PendingPublicationMismatchError, recoverMarketDataPublication } from "../collector/market-data-publication.mjs";
import { nativeEthAddress } from "../collector/market-data-configuration.mjs";
import { createMarketDataReader } from "../collector/market-data-reader.mjs";
import { RpcClient } from "../collector/rpc-client.mjs";
import { marketDataRpcLimits, RpcEndpointUnavailableError } from "../collector/rpc-endpoint.mjs";
import { executeSharedCollectionPhase } from "../collector/shared-collection.mjs";
import { DirectoryStore } from "../storage/directory-store.mjs";
import { GitHubReleaseStore } from "../storage/github-release-store.mjs";
import { FakeGitHub } from "./github-storage-fixture.mjs";
import { decodeRobinhoodFixtureConfiguration, loadRobinhoodFixtureConfiguration, robinhoodProfile, robinhoodRegistry } from "./index-profiles.mjs";
import { marketDataBlockHash, marketDataConfigurationBytes, marketDataSwapLog } from "./market-data-fixtures.mjs";
import { FakeSharedRpc } from "./shared-rpc-fixture.mjs";

const originBlock = 50_000_000n;
const originTimestamp = "2026-08-27T00:00:00.000Z";
const maximumBytes = 10_000_000;

async function operationFixture(t) {
  const admittedConfiguration = await loadRobinhoodFixtureConfiguration();
  const { configuration } = admittedConfiguration;
  const root = await mkdtemp(join(tmpdir(), "market-data-operation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new DirectoryStore({ root, maximumArtifactBytes: maximumBytes });
  const makeReader = () => createMarketDataReader({ configuration, store, maximumBytes });
  const makeRpc = (finalizedOffset, options = {}) => new FakeSharedRpc({
    configuration,
    originBlock,
    originTimestamp,
    finalizedNumber: originBlock + BigInt(finalizedOffset),
    secondsPerBlock: 60,
    ...options,
  });
  const swap = (base, options) => marketDataSwapLog({
    configuration,
    base,
    blockNumber: originBlock + 31n,
    baseAmountRaw: 10n ** 18n,
    quoteAmountRaw: 1_000_000n,
    ...options,
  });
  return { admittedConfiguration, configuration, store, makeReader, makeRpc, swap };
}

function httpRpc(upstream, respondToLogs, { rejectHeaderBatch, rejectHeader, ...options } = {}) {
  const quantity = (number) => `0x${BigInt(number).toString(16)}`;
  let elapsed = 0n;
  async function answer({ id, method, params }) {
    const envelope = { jsonrpc: "2.0", id };
    if (method === "eth_chainId") {
      return { ...envelope, result: quantity(upstream.configuration.numericChainId) };
    }
    assert.equal(method, "eth_getBlockByNumber");
    const block = await upstream.getBlock(params[0] === "finalized" ? "finalized" : BigInt(params[0]));
    return { ...envelope, result: {
      number: quantity(block.number), hash: block.hash, timestamp: quantity(Math.max(0, block.timestampSeconds)),
    } };
  }
  return new RpcClient({
    ...marketDataRpcLimits,
    ...options,
    url: "https://rpc.example",
    elapsedNowImplementation: () => elapsed,
    sleepImplementation: async (milliseconds) => { elapsed += BigInt(milliseconds) * 1_000_000n; },
    fetchImplementation: async (_url, { body }) => {
      const request = JSON.parse(body);
      if (Array.isArray(request)) {
        return rejectHeaderBatch?.(request) ?? Response.json(await Promise.all(request.map(answer)));
      }
      if (request.method === "eth_getBlockByNumber") {
        const rejection = rejectHeader?.(request.params[0]);
        if (rejection !== undefined) return rejection;
      }
      if (request.method !== "eth_getLogs") return Response.json(await answer(request));
      const [filter] = request.params;
      const logRequest = {
        address: filter.address,
        fromBlock: BigInt(filter.fromBlock),
        toBlock: BigInt(filter.toBlock),
        swapTopic: filter.topics[0],
        poolIds: filter.topics[1],
      };
      const logs = await upstream.getLogs(logRequest);
      return respondToLogs({ jsonrpc: "2.0", id: request.id }, logs, logRequest);
    },
  });
}

function logCountLimitedResponse(envelope, logs, limit) {
  if (logs.length <= limit) return Response.json({ ...envelope, result: logs });
  return Response.json({ ...envelope, error: {
    code: -32000, message: `logs matched by query exceeds limit of ${limit}`,
  } });
}

test("publication is identical after splitting a server log count or decoded response limit", async (t) => {
  const maximumResponseBytes = 4096;
  let reference;
  for (const mode of ["undivided", "decoded bytes", "server log count"]) {
    await t.test(mode, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const [first, second] = configuration.bases;
      const logs = [
        swap(first),
        swap(first, { logIndex: 1 }),
        swap(first, { blockNumber: originBlock + 37n, quoteAmountRaw: 2_000_000n }),
        swap(second, { blockNumber: originBlock + 44n }),
      ];
      const upstream = makeRpc(45, { logs });
      const rpc = httpRpc(upstream, (envelope, results) => {
        if (mode === "server log count") return logCountLimitedResponse(envelope, results, 2);
        if (mode === "decoded bytes" && results.length === logs.length) {
          return new Response(JSON.stringify({ ...envelope, result: results }).padEnd(maximumResponseBytes + 1, " "));
        }
        return Response.json({ ...envelope, result: results });
      }, { maximumResponseBytes });
      const events = [];
      setDiagnosticSink((line) => events.push(JSON.parse(line.slice("market_data_diagnostic ".length))));
      t.after(() => setDiagnosticSink(null));
      const result = await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store });
      assert.equal(result.phases[0].phase, "current");
      assert.equal(result.phases[0].status, "published");
      const whole = { fromBlock: originBlock + 30n, toBlock: originBlock + 44n, poolIds: configuration.poolIds };
      const currentRequests = upstream.logRequests.filter(({ fromBlock }) => fromBlock >= whole.fromBlock);
      const expected = mode === "undivided" ? [whole] : [
        whole,
        { ...whole, toBlock: originBlock + 36n },
        { ...whole, fromBlock: originBlock + 37n },
      ];
      assert.deepEqual(currentRequests, expected);
      const summaries = events.filter(({ event, phase }) => event === "phase_finished" && phase === "current");
      assert.equal(summaries.length, 1);
      const fetchedHeaders = mode === "undivided" ? 2 : 1;
      assert.deepEqual(summaries[0].collectionAttempts, [{
        endpointIndex: 0,
        completed: true,
        plannedBlocks: "15",
        plannedMinutes: 15,
        verifiedSwaps: 4,
        swapBlocks: 3,
        fetchedSwapHeaders: fetchedHeaders,
        reusedSwapHeaders: 3 - fetchedHeaders,
      }]);
      const reader = makeReader();
      const selected = await reader.selection();
      assert.equal(selected.root.currentUntil.timestamp, "2026-08-27T00:45:00.000Z");
      const reads = await Promise.all([first, second].flatMap(({ baseCurrencyAddress }) => (
        ["1m", "15m"].map((resolution) => reader.readResolution({ baseCurrencyAddress, month: "2026-08", resolution }))
      )));
      assert.ok(reads.every(({ status, files }) => status === "read" && files.some(({ value }) => value.candles.length > 0)));
      const output = { root: selected.identity, reads };
      if (mode === "undivided") reference = output;
      else assert.deepEqual(output, reference);
    });
  }
});

test("a server log limit after an admitted child restarts the phase only on eligible fallback", async (t) => {
  for (const mode of ["healthy fallback", "no fallback", "malformed child", "terminal byte limit"]) {
    await t.test(mode, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const [base] = configuration.bases;
      const laterBlock = originBlock + 39n;
      const logs = [
        swap(base),
        swap(base, { blockNumber: laterBlock }),
        swap(base, { blockNumber: laterBlock, logIndex: 1 }),
      ];
      const upstream = makeRpc(45, { logs });
      const maximumResponseBytes = 4096;
      const rpc = httpRpc(upstream, (envelope, results, request) => {
        if (request.fromBlock === originBlock + 37n && mode === "malformed child") {
          return Response.json({ ...envelope, result: [{}] });
        }
        if (mode === "terminal byte limit" && request.fromBlock === laterBlock
          && request.toBlock === laterBlock && request.poolIds.length === 1 && results.length === 2) {
          return new Response(JSON.stringify({ ...envelope, result: results }).padEnd(maximumResponseBytes + 1, " "));
        }
        return logCountLimitedResponse(envelope, results, 1);
      }, { maximumResponseBytes });
      const fallback = makeRpc(45, { logs: [swap(base, { blockNumber: laterBlock, quoteAmountRaw: 4_000_000n })] });
      const rpcClients = mode === "no fallback" ? [rpc] : [rpc, fallback];
      const failures = [];
      const events = [];
      setDiagnosticSink((line) => events.push(JSON.parse(line.slice("market_data_diagnostic ".length))));
      t.after(() => setDiagnosticSink(null));
      const collect = () => runMarketDataCollectOperation({
        admittedConfiguration, rpcClients, store, onEndpointFailure: (failure) => failures.push(failure),
      });
      const parent = { fromBlock: originBlock + 30n, toBlock: originBlock + 44n, poolIds: configuration.poolIds };
      const attemptCounts = {
        plannedBlocks: "15", plannedMinutes: 15, verifiedSwaps: 1, swapBlocks: 1, fetchedSwapHeaders: 1, reusedSwapHeaders: 0,
      };
      if (mode === "healthy fallback") {
        const result = await collect();
        assert.equal(result.phases[0].selectedEndpointIndex, 1);
        assert.equal(result.phases[0].status, "published");
        assert.deepEqual(fallback.logRequests[0], parent);
        const read = await makeReader().readResolution({
          baseCurrencyAddress: base.baseCurrencyAddress, month: "2026-08", resolution: "1m",
        });
        const candles = read.files.flatMap(({ value }) => value.candles);
        assert.equal(candles.length, 1);
        assert.equal(candles[0].intervalStart, "2026-08-27T00:39:00.000Z");
        assert.deepEqual(candles[0].open, { numerator: "4", denominator: "1" });
        const { collectionAttempts } = events.find(({ event, phase }) => event === "phase_finished" && phase === "current");
        assert.deepEqual(collectionAttempts, [
          { ...attemptCounts, endpointIndex: 0, completed: false },
          { ...attemptCounts, endpointIndex: 1, completed: true },
        ]);
      } else {
        fallback.verifyChain = async () => assert.fail("Collection cannot fall back for this failure.");
        store.writeMarketDataAsset = async () => assert.fail("The failed phase cannot write.");
        store.removeMarketDataAsset = async () => assert.fail("The failed phase cannot remove assets.");
        const expected = {
          "no fallback": "all_endpoints_unavailable",
          "malformed child": "response_result_invalid",
          "terminal byte limit": "capacity_exceeded",
        };
        await assert.rejects(collect, { reason: expected[mode] });
        const { collectionAttempts } = events.find(({ event }) => event === "phase_failed");
        assert.deepEqual(collectionAttempts, [{ ...attemptCounts, endpointIndex: 0, completed: false }]);
        assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
        assert.equal((await store.readMarketDataPublication()).status, "absent");
      }
      const currentRequests = upstream.logRequests.filter(({ fromBlock }) => fromBlock >= parent.fromBlock);
      assert.deepEqual(currentRequests.slice(0, 3), [
        parent,
        { ...parent, toBlock: originBlock + 36n },
        { ...parent, fromBlock: originBlock + 37n },
      ]);
      if (mode !== "malformed child") {
        assert.deepEqual(currentRequests.at(-1), {
          fromBlock: laterBlock, toBlock: laterBlock, poolIds: [base.poolId],
        });
      }
      assert.deepEqual(failures.map(({ endpointIndex, reason }) => ({ endpointIndex, reason })), (
        mode === "healthy fallback" || mode === "no fallback"
          ? [{ endpointIndex: 0, reason: "log_result_limit_exceeded" }]
          : []
      ));
      assert.deepEqual(events.filter(({ event }) => event === "rpc_fallback_started"), mode === "healthy fallback" ? [
        { event: "rpc_fallback_started", stage: "collection", phase: "current", endpointIndex: 1 },
      ] : []);
    });
  }
});

test("header throttling after a verified log child requires a complete new endpoint attempt before publication", async (t) => {
  for (const withFallback of [false, true]) {
    await t.test(withFallback ? "healthy fallback" : "only throttled endpoint", async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      const blockTiming = { secondsPerBlock: 3 };
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(600, blockTiming)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const [base] = configuration.bases;
      const fromBlock = originBlock + 600n;
      const firstChild = Array.from({ length: 120 }, (_, offset) => fromBlock + 2n + BigInt(offset));
      const secondChild = Array.from({ length: 121 }, (_, offset) => fromBlock + 145n + BigInt(offset));
      const swaps = [...firstChild, ...secondChild].map((blockNumber) => swap(base, { blockNumber }));
      const primaryLogs = [swap(base, { blockNumber: firstChild[0], quoteAmountRaw: 2_000_000n }), ...swaps.slice(1)];
      const primary = makeRpc(900, { ...blockTiming, logs: primaryLogs });
      const fallback = makeRpc(900, { ...blockTiming, logs: swaps });
      let limitedBatches = 0;
      const primaryClient = httpRpc(primary, (envelope, logs) => logCountLimitedResponse(envelope, logs, 150), {
        rejectHeaderBatch: (requests) => {
          if (BigInt(requests[0].params[0]) < fromBlock + 140n) return undefined;
          limitedBatches += 1;
          return new Response(null, { status: 429 });
        },
      });
      const collect = (rpcClients) => runMarketDataCollectOperation({ admittedConfiguration, rpcClients, store });

      if (withFallback) {
        const { phases } = await collect([primaryClient, fallback]);
        assert.equal(phases[0].selectedEndpointIndex, 1);
        assert.equal(phases[0].status, "published");
        assert.deepEqual(fallback.logRequests[0], {
          fromBlock, toBlock: originBlock + 899n, poolIds: configuration.poolIds,
        });
        const read = await makeReader().readResolution({
          baseCurrencyAddress: base.baseCurrencyAddress, month: "2026-08", resolution: "1m",
        });
        const candles = read.files.flatMap(({ value }) => value.candles);
        assert.equal(candles.reduce((sum, candle) => sum + candle.tradeCount, 0), swaps.length);
        assert.ok(candles.every(({ high }) => high.numerator === "1" && high.denominator === "1"));
      } else {
        await assert.rejects(collect([primaryClient]), (error) => (
          error.reason === "all_endpoints_unavailable"
          && error.failures.some(({ rpcMethod, httpStatus }) => rpcMethod === "eth_getBlockByNumber" && httpStatus === 429)
        ));
        assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
      }
      assert.equal(limitedBatches, 6);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

test("publication reads the previous month once in its own validation", async (t) => {
  for (const missingAtPublication of [false, true]) {
    await t.test(missingAtPublication ? "missing from the fresh listing" : "present in the fresh listing", async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = await makeReader().selection();
      const base = configuration.bases[0];
      const month = previous.baseStates[base.baseCurrencyAddress].months[0];
      const asset = previous.root.assets.find(({ sha256 }) => sha256 === month.assetSha256);
      const read = store.readMarketDataAsset.bind(store);
      const list = store.listMarketDataAssets.bind(store);
      const write = store.writeMarketDataAsset.bind(store);
      let recordingMonthReads = 0;
      let validationMonthReads = 0;
      let recheckedRoot = false;
      let recheckedListing = false;
      let writes = 0;
      store.readMarketDataAsset = (identity, range) => {
        if (writes === 0 && identity.assetName === asset.assetName && range?.from === month.from && range.until === month.until) {
          if (recheckedRoot) validationMonthReads += 1;
          else recordingMonthReads += 1;
        }
        if (recordingMonthReads > 0 && identity.assetName === previous.identity.assetName) recheckedRoot = true;
        return read(identity, range);
      };
      store.listMarketDataAssets = async (tag) => {
        const assets = await list(tag);
        if (writes !== 0 || !recheckedRoot || tag !== asset.releaseTag) return assets;
        recheckedListing = true;
        return missingAtPublication ? assets.filter(({ assetName }) => assetName !== asset.assetName) : assets;
      };
      store.writeMarketDataAsset = (identity, bytes) => {
        writes += 1;
        return write(identity, bytes);
      };
      const collection = runMarketDataCollectOperation({
        admittedConfiguration, rpcClients: [makeRpc(45, { logs: [swap(base)] })], store,
      });
      if (missingAtPublication) {
        await assert.rejects(collection, { name: "StoredDataIntegrityError" });
        assert.equal(writes, 0);
        assert.equal((await store.readMarketDataPublication()).status, "absent");
        assert.deepEqual((await makeReader().selectedRoot()).identity, previous.identity);
      } else {
        assert.equal((await collection).phases[0].status, "published");
        assert.equal(recordingMonthReads, 1);
        assert.equal(validationMonthReads, 1);
      }
      assert.equal(recheckedListing, true);
    });
  }
});

test("collect and repair stop before writing when a retained day Range fails in publication validation", async (t) => {
  for (const operation of ["collect", "repair"]) {
    await t.test(operation, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      const [base] = configuration.bases;
      const options = { admittedConfiguration, store };
      const rpc = (end, swapOffset, quoteAmountRaw = 1_000_000n) => makeRpc(end, {
        originTimestamp: "2026-08-27T23:45:00.000Z",
        logs: [swap(base, { blockNumber: originBlock + BigInt(swapOffset), quoteAmountRaw })],
      });
      await runMarketDataCollectOperation({ ...options, rpcClients: [rpc(15, 1)] });
      if (operation === "repair") await runMarketDataCollectOperation({ ...options, rpcClients: [rpc(30, 16)] });
      const previous = await makeReader().selection();
      const month = await makeReader().baseMonth(previous, base.baseCurrencyAddress, "2026-08");
      const day = month.value.days.find(({ logicalId }) => logicalId.endsWith("2026-08-27"));
      assert.ok(day);
      const read = store.readMarketDataAsset.bind(store);
      const readPublication = store.readMarketDataPublication.bind(store);
      let recordingReads = 0;
      let validationReads = 0;
      let validating = false;
      store.readMarketDataPublication = () => {
        if (recordingReads > 0) validating = true;
        return readPublication();
      };
      store.readMarketDataAsset = async (identity, range) => {
        const bytes = await read(identity, range);
        if (identity.sha256 !== day.assetSha256 || range?.from !== day.from || range.until !== day.until) return bytes;
        if (validating) {
          validationReads += 1;
          return Buffer.alloc(bytes.length);
        }
        recordingReads += 1;
        return bytes;
      };
      store.writeMarketDataAsset = () => assert.fail("Publication must stop before writing.");
      store.removeMarketDataAsset = () => assert.fail("Publication must stop before deleting.");
      const work = operation === "collect"
        ? runMarketDataCollectOperation({ ...options, rpcClients: [rpc(30, 16)] })
        : runMarketDataRepairOperation({
          ...options,
          rpcClients: [rpc(30, 16, 2_000_000n)],
          repair: {
            baseCurrencyAddress: base.baseCurrencyAddress,
            fromBlock: (originBlock + 15n).toString(),
            fromTimestamp: "2026-08-28T00:00:00.000Z",
            poolId: base.poolId,
            untilBlock: (originBlock + 30n).toString(),
            untilTimestamp: "2026-08-28T00:15:00.000Z",
          },
        });
      await assert.rejects(work, { name: "StoredDataIntegrityError" });
      assert.ok(recordingReads > 0);
      assert.equal(validationReads, 1);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
      assert.deepEqual((await makeReader().selectedRoot()).identity, previous.identity);
    });
  }
});

test("current catch-up stops at the fixed target or after three published slices", async (t) => {
  for (const [gap, slices] of [[20, [15, 5]], [40, [15, 15, 10]], [75, [15, 15, 15]]]) {
    await t.test(`${gap}-minute gap`, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc } = await operationFixture(t);
      const collect = (rpc) => runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store });
      await collect(makeRpc(30));
      const previous = await makeReader().selectedRoot();
      const rpc = makeRpc(30 + gap);
      const finalizedNumber = rpc.finalizedNumber;
      const getLogs = rpc.getLogs.bind(rpc);
      rpc.getLogs = async (request) => {
        const logs = await getLogs(request);
        rpc.finalizedNumber += 15n;
        return logs;
      };
      const result = await collect(rpc);
      assert.equal(result.phases.length, slices.length);
      for (const phase of result.phases) {
        assert.equal(phase.phase, "current");
        assert.equal(phase.status, "published");
        assert.equal(phase.finalizedBlock.blockNumber, finalizedNumber.toString());
      }
      let fromBlock = originBlock + 30n;
      const expectedRanges = slices.map((minutes) => {
        const untilBlock = fromBlock + BigInt(minutes);
        const request = { fromBlock, toBlock: untilBlock - 1n, poolIds: configuration.poolIds };
        fromBlock = untilBlock;
        return request;
      });
      assert.deepEqual(rpc.logRequests, expectedRanges);
      const selected = await makeReader().selectedRoot();
      assert.equal(selected.root.currentUntil.blockNumber, fromBlock.toString());
      assert.equal(selected.root.publicationSequence, previous.root.publicationSequence + slices.length);
    });
  }
});

test("a wrong end-block hint preserves the range, even when its lookup forces RPC fallback", async (t) => {
  let expectedRoots;
  for (const rejectHint of [false, true]) {
    await t.test(rejectHint ? "hint lookup unavailable" : "hint lookup yields an early block", async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const logs = [swap(configuration.bases[0], { blockNumber: originBlock + 104n })];
      const endpoint = () => {
        const rpc = makeRpc(165, { logs });
        const block = rpc.block.bind(rpc);
        rpc.block = (number) => {
          const observed = block(number);
          const offset = number - originBlock - 45n;
          return offset <= 0n ? observed : {
            ...observed, timestampSeconds: rpc.originSeconds + 45 * 60 + Number(offset) * 15,
          };
        };
        return rpc;
      };
      const upstream = endpoint();
      const alternate = endpoint();
      const guessedBlock = `0x${(originBlock + 60n).toString(16)}`;
      const primaryReads = [];
      const fallbackReads = [];
      const respondToLogs = (envelope, result) => Response.json({ ...envelope, result });
      const primary = httpRpc(upstream, respondToLogs, {
        rejectHeader(selector) {
          primaryReads.push(selector);
          if (rejectHint && selector === guessedBlock) {
            return new Response(null, { status: 520, headers: { "retry-after": "120" } });
          }
        },
      });
      const fallback = httpRpc(alternate, respondToLogs, {
        rejectHeader: (selector) => { fallbackReads.push(selector); },
      });
      const result = await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [primary, fallback], store });
      const offsets = [[30n, 44n], [45n, 104n], [105n, 164n]];
      assert.deepEqual([...upstream.logRequests, ...alternate.logRequests].map(({ fromBlock, toBlock }) => (
        [fromBlock - originBlock, toBlock - originBlock]
      )), offsets);
      assert.equal(primaryReads.filter((selector) => selector === guessedBlock).length, 1);
      assert.deepEqual(result.phases.map(({ selectedEndpointIndex }) => selectedEndpointIndex), rejectHint ? [0, 1, 1] : [0, 0, 0]);
      if (rejectHint) {
        assert.equal(primaryReads.at(-1), guessedBlock);
        assert.ok(!fallbackReads.includes(guessedBlock));
      }
      const roots = result.phases.map(({ root }) => root);
      expectedRoots ??= roots;
      assert.deepEqual(roots, expectedRoots);
      assert.deepEqual((await makeReader().selectedRoot()).identity, roots.at(-1));
    });
  }
});

test("publication checks each state Range once after selecting a root and before cleanup", async (t) => {
  for (const corrupt of [false, true]) {
    await t.test(corrupt ? "first Range corrupt" : "all Ranges intact", async (t) => {
      const { admittedConfiguration, changed, input, previous, store, makeReader, makeRpc } = await repairFixture(t);
      const repair = () => runMarketDataRepairOperation({ ...input, rpcClients: [makeRpc(45, { logs: [changed] })] });
      const write = store.writeMarketDataAsset.bind(store);
      const read = store.readMarketDataAsset.bind(store);
      const remove = store.removeMarketDataAsset.bind(store);
      const reads = [];
      const deletes = [];
      let candidate;
      let candidateRoot;
      store.writeMarketDataAsset = async (identity, bytes) => {
        await write(identity, bytes);
        if (!identity.assetName.startsWith("root-s")) return;
        candidate = identity;
        candidateRoot = decodeArtifact(bytes, maximumBytes).value;
      };
      const matches = (reference, identity, range) => reference.assetSha256 === identity.sha256
        && range?.from === reference.from && range?.until === reference.until;
      store.readMarketDataAsset = async (identity, range) => {
        const bytes = await read(identity, range);
        if (candidate === undefined || deletes.length > 0) return bytes;
        reads.push({ identity, range });
        if (corrupt && Object.values(candidateRoot.baseCurrencies).some((reference) => matches(reference, identity, range))) {
          return Buffer.alloc(bytes.length);
        }
        return bytes;
      };
      store.removeMarketDataAsset = async (identity, options) => {
        await remove(identity, options);
        deletes.push(identity);
      };

      if (corrupt) {
        await assert.rejects(repair(), { name: "StoredDataIntegrityError" });
        assert.deepEqual(deletes, []);
        const pending = await store.readMarketDataPublication();
        assert.equal(pending.status, "uploaded");
        const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
        assert.deepEqual(record.nextRoot, candidate);
        store.readMarketDataAsset = read;
        assert.deepEqual(await recoverMarketDataPublication({ admittedConfiguration, maximumBytes, store }), { status: "next_selected" });
        assert.deepEqual(deletes, [...record.supersededAssets, pending.identity]);
      } else {
        assert.equal((await repair()).phases[0].status, "published");
        const stateReferences = Object.values(candidateRoot.baseCurrencies);
        for (const reference of stateReferences) {
          assert.equal(reads.filter(({ identity, range }) => matches(reference, identity, range)).length, 1);
        }
      }
      assert.equal(reads.filter(({ identity, range }) => identity.assetName === candidate.assetName && range == null).length, 1);
      assert.deepEqual(candidateRoot.currentUntil, previous.root.currentUntil);
      assert.deepEqual((await makeReader().selectedRoot()).identity, candidate);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

test("public root verification protects the publication record during publish and recovery", async (t) => {
  for (const failure of ["root unavailable", "authenticated listing behind", "public listing behind", "public catalog unavailable"]) {
    await t.test(failure, async (t) => {
      const { admittedConfiguration, configuration, makeRpc, swap } = await operationFixture(t);
      const base = configuration.bases[0];
      const repair = {
        baseCurrencyAddress: base.baseCurrencyAddress,
        poolId: base.poolId,
        fromBlock: (originBlock + 30n).toString(),
        fromTimestamp: "2026-08-27T00:30:00.000Z",
        untilBlock: (originBlock + 45n).toString(),
        untilTimestamp: "2026-08-27T00:45:00.000Z",
      };
      const github = new FakeGitHub();
      const catalogTag = "market-data-catalog";
      const publicReads = [];
      const events = [];
      const capture = (line) => events.push(JSON.parse(line.slice("market_data_diagnostic ".length)));
      setDiagnosticSink(capture);
      t.after(() => setDiagnosticSink(null));
      let elapsed = 0;
      t.mock.method(performance, "now", () => elapsed);
      let publicCatalogReads = 0;
      let nextRoot;
      let fault;
      const makeStore = () => new GitHubReleaseStore({
        repository: "owner/index", token: "fixture-token", maximumArtifactBytes: maximumBytes, userAgent: "offline-test",
        fetchImplementation: async (target, init) => {
          const url = new URL(target);
          const headers = new Headers(init.headers);
          const authenticated = headers.has("authorization");
          const response = await github.fetch(target, init);
          if (url.hostname === "github.com" && response.ok) {
            assert.equal(authenticated, false);
            const name = url.pathname.split("/").at(-1);
            publicReads.push(name);
            if (fault === "root unavailable" && name === nextRoot) {
              elapsed += 37;
              return new Response(null, { status: 404 });
            }
            const range = headers.get("range");
            if (range === null) return response;
            elapsed += 1;
            const [, from, until] = range.match(/^bytes=(\d+)-(\d+)$/u).map(Number);
            const bytes = Buffer.from(await response.arrayBuffer());
            return new Response(bytes.subarray(from, until + 1), {
              status: 206, headers: { "content-range": `bytes ${from}-${until}/${bytes.byteLength}` },
            });
          }
          if (!authenticated && url.pathname.endsWith(`/tags/${catalogTag}`)) {
            if (fault === "public catalog unavailable") return new Response(null, { status: 404 });
            const responseHeaders = new Headers(response.headers);
            responseHeaders.set("x-ratelimit-remaining", String(59 - publicCatalogReads++));
            responseHeaders.set("x-fixture-private", "do-not-log-this-header");
            return new Response(response.body, { headers: responseHeaders, status: response.status });
          }
          const catalogId = github.releases.get(catalogTag)?.id;
          if (url.pathname === `/repos/owner/index/releases/${catalogId}/assets`
            && init.method === "GET" && (authenticated ? fault === "authenticated listing behind" : fault === "public listing behind")) {
            return Response.json((await response.json()).filter(({ name }) => name !== nextRoot));
          }
          return response;
        },
      });
      const store = makeStore();
      const initialRpc = makeRpc(45, { logs: [swap(base)] });
      const getLogs = initialRpc.getLogs.bind(initialRpc);
      initialRpc.getLogs = async (range) => {
        elapsed += 17;
        return getLogs(range);
      };
      await runMarketDataCollectOperation({
        admittedConfiguration, store, rpcClients: [initialRpc],
      });
      assert.ok(publicCatalogReads > 1);
      assert.deepEqual(events.filter(({ event }) => event === "github_public_catalog_rate_limit"), [
        { event: "github_public_catalog_rate_limit", status: 200, remaining: "59" },
      ]);
      for (const { stageDurations } of events.filter(({ event, status }) => event === "phase_finished" && status === "published")) {
        assert.equal(stageDurations.collectionMilliseconds, 17);
        assert.ok(Number.isInteger(stageDurations.recordingMilliseconds));
        assert.ok(Number.isInteger(stageDurations.prewriteVerificationMilliseconds));
        assert.ok(stageDurations.publicVerificationMilliseconds > 0);
      }
      const makeReader = (store) => createMarketDataReader({ configuration, maximumBytes, store });
      const previous = await makeReader(store).selection();
      const mutationCount = () => github.requests.filter(({ method }) => method === "POST" || method === "DELETE").length;
      const deleteCount = () => github.requests.filter(({ method }) => method === "DELETE").length;
      const assets = () => [...github.releases.values()].flatMap(({ assets }) => [...assets.values()]);
      const deletesBefore = deleteCount();
      const write = store.writeMarketDataAsset.bind(store);
      store.writeMarketDataAsset = async (identity, bytes) => {
        await write(identity, bytes);
        if (!identity.assetName.startsWith("root-s")) return;
        nextRoot = identity.assetName;
        fault = failure;
        if (failure !== "root unavailable") throw new Error("Interrupted after root upload.");
      };
      const repairRpc = makeRpc(45, { logs: [swap(base, { quoteAmountRaw: 2_000_000n })] });
      await assert.rejects(runMarketDataRepairOperation({ admittedConfiguration, store, repair, rpcClients: [repairRpc] }),
        failure === "root unavailable" ? { reason: "not_found" } : /Interrupted after root upload/u);
      if (failure === "root unavailable") {
        const failedPhase = events.find(({ event }) => event === "phase_failed");
        assert.equal(failedPhase.stageDurations.publicVerificationMilliseconds, 37);
      }
      assert.equal(deleteCount(), deletesBefore);
      const pending = await store.readMarketDataPublication();
      assert.equal(pending.status, "uploaded");
      const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
      assert.ok(assets().some(({ name }) => name === record.previousRoot.assetName));
      const before = assets().map(({ name, digest }) => [name, digest]);
      const mutationsBefore = mutationCount();
      const recoveryStore = makeStore();
      const blockedRpc = makeRpc(50);
      blockedRpc.verifyChain = () => assert.fail("Unresolved publication must stop before RPC preparation.");
      events.length = 0;
      setDiagnosticSink(capture);
      await assert.rejects(runMarketDataCollectOperation({ admittedConfiguration, store: recoveryStore, rpcClients: [blockedRpc] }),
        failure.includes("unavailable") ? { reason: "not_found" } : { name: "StoredDataIntegrityError" });
      if (failure === "public catalog unavailable") {
        assert.deepEqual(events.filter(({ event }) => event === "github_public_catalog_rate_limit"), [
          { event: "github_public_catalog_rate_limit", status: 404, remaining: null },
        ]);
      }
      assert.equal(mutationCount(), mutationsBefore);
      assert.deepEqual(assets().map(({ name, digest }) => [name, digest]), before);
      assert.deepEqual((await recoveryStore.readMarketDataPublication()).bytes, pending.bytes);

      fault = undefined;
      publicReads.length = 0;
      const requestStart = github.requests.length;
      const ids = new Map(assets().map(({ name, id }) => [name, id]));
      const completed = await runMarketDataRepairOperation({
        admittedConfiguration, store: recoveryStore, repair, rpcClients: [blockedRpc],
      });
      assert.deepEqual(completed, { phases: [], recovery: { status: "next_selected" } });
      const recoveryRequests = github.requests.slice(requestStart);
      assert.ok(!recoveryRequests.some(({ method }) => method === "POST"));
      assert.deepEqual(recoveryRequests.filter(({ method }) => method === "DELETE").map(({ target }) => (
        Number(new URL(target).pathname.split("/").at(-1))
      )), [...record.supersededAssets, pending.identity].map(({ assetName }) => ids.get(assetName)));
      assert.equal(publicReads.filter((name) => name === nextRoot).length, 1);
      assert.ok(publicReads.some((name) => name.startsWith("index-")));
      const selected = await makeReader(recoveryStore).selection();
      assert.deepEqual(selected.identity, record.nextRoot);
      assert.deepEqual(selected.projection, previous.projection);
      assert.equal((await recoveryStore.readMarketDataPublication()).status, "absent");
    });
  }
});

test("the next current phase reuses recording inputs and independently verifies them before publication", async (t) => {
  for (const corruption of [null, "state", "day"]) {
    await t.test(corruption === null ? "intact members" : `corrupted ${corruption}`, async (t) => {
      const { admittedConfiguration, store, makeReader, makeRpc } = await operationFixture(t);
      const collect = (rpc) => runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store });
      await collect(makeRpc(30));
      const previous = await makeReader().selectedRoot();
      const nextSequence = previous.root.publicationSequence + 1;
      const rpc = makeRpc(75);
      const verifyChain = rpc.verifyChain.bind(rpc);
      const read = store.readMarketDataAsset.bind(store);
      const write = store.writeMarketDataAsset.bind(store);
      const remove = store.removeMarketDataAsset.bind(store);
      const rootsBetweenPhases = [];
      let rangesBetweenPhases = 0;
      let finishedPhases = 0;
      let preparingNext = false;
      let stateReference;
      let monthReference;
      let dayReference;
      let writtenRoot;
      let corruptedReads = 0;
      let monthReadsBeforeWrite = 0;
      let dayReadsBeforeWrite = 0;
      let nextWriteStarted = false;
      const matches = (reference, identity, range) => reference !== undefined && range != null
        && identity.sha256 === reference.assetSha256 && range.from === reference.from && range.until === reference.until;
      rpc.verifyChain = (...args) => {
        preparingNext = false;
        return verifyChain(...args);
      };
      store.readMarketDataAsset = async (identity, range) => {
        const bytes = await read(identity, range);
        if (preparingNext) {
          if (range != null) rangesBetweenPhases += 1;
          else if (identity.assetName.startsWith("root-s")) rootsBetweenPhases.push(identity.assetName);
        }
        if (finishedPhases === 0) {
          if (matches(stateReference, identity, range)) monthReference = decodeArtifact(bytes, maximumBytes).value.months[0];
          if (matches(monthReference, identity, range)) dayReference = decodeArtifact(bytes, maximumBytes).value.days[0];
        }
        if (finishedPhases === 1 && !nextWriteStarted) {
          if (matches(monthReference, identity, range)) monthReadsBeforeWrite += 1;
          if (matches(dayReference, identity, range)) dayReadsBeforeWrite += 1;
          if ((corruption === "state" && matches(stateReference, identity, range))
            || (corruption === "day" && matches(dayReference, identity, range))) {
            corruptedReads += 1;
            return Buffer.alloc(bytes.length);
          }
        }
        return bytes;
      };
      store.writeMarketDataAsset = async (identity, bytes) => {
        if (corruption !== null) assert.equal(finishedPhases, 0, "The next phase must stop before writing.");
        if (finishedPhases === 1) nextWriteStarted = true;
        if (identity.assetName.startsWith(`root-s${nextSequence}-`)) {
          stateReference = Object.values(decodeArtifact(bytes, maximumBytes).value.baseCurrencies)[0];
          writtenRoot = identity;
        }
        return write(identity, bytes);
      };
      store.removeMarketDataAsset = async (identity, options) => {
        if (corruption !== null) assert.equal(finishedPhases, 0, "The next phase must stop before deleting.");
        await remove(identity, options);
        if (identity.assetName === "publication.json.gz") {
          finishedPhases += 1;
          preparingNext = true;
        }
      };
      if (corruption !== null) {
        await assert.rejects(collect(rpc), { name: "StoredDataIntegrityError" });
        assert.equal(corruptedReads, 1);
        assert.equal(rpc.logRequests.length, 2);
        assert.deepEqual((await makeReader().selectedRoot()).identity, writtenRoot);
      } else {
        assert.equal((await collect(rpc)).phases.filter(({ status }) => status === "published").length, 3);
      }
      if (corruption !== "state") {
        assert.equal(monthReadsBeforeWrite, 1);
        assert.equal(dayReadsBeforeWrite, 1);
      }
      assert.equal(rangesBetweenPhases, 0);
      assert.ok(rootsBetweenPhases.includes(writtenRoot.assetName));
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

test("an interrupted third current slice leaves two selected phases and resumes the recorded slice", async (t) => {
  const { admittedConfiguration, configuration, store, makeReader, makeRpc } = await operationFixture(t);
  const collect = (rpc) => runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store });
  await collect(makeRpc(30));
  const previous = await makeReader().selectedRoot();
  const thirdSequence = previous.root.publicationSequence + 3;
  const write = store.writeMarketDataAsset.bind(store);
  store.writeMarketDataAsset = (identity, bytes) => {
    if (identity.assetName.startsWith(`root-s${thirdSequence}-`)) throw new Error("Interrupted third root upload.");
    return write(identity, bytes);
  };
  try {
    await assert.rejects(collect(makeRpc(75)), /Interrupted third root upload/);
  } finally {
    store.writeMarketDataAsset = write;
  }
  const committed = await makeReader().selectedRoot();
  assert.equal(committed.root.publicationSequence, thirdSequence - 1);
  assert.equal(committed.root.currentUntil.timestamp, "2026-08-27T01:00:00.000Z");
  const pending = await store.readMarketDataPublication();
  assert.equal(pending.status, "uploaded");
  const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
  assert.deepEqual(record.previousRoot, committed.identity);
  const rpc = makeRpc(80);
  const replay = await collect(rpc);
  assert.equal(replay.recovery.status, "replay_required");
  assert.deepEqual(replay.phases[0].root, record.nextRoot);
  assert.deepEqual(replay.phases[0].finalizedBlock, record.finalizedBlock);
  assert.deepEqual(rpc.logRequests[0], {
    fromBlock: originBlock + 60n, toBlock: originBlock + 74n, poolIds: configuration.poolIds,
  });
  assert.equal((await makeReader().selectedRoot()).root.currentUntil.timestamp, "2026-08-27T01:15:00.000Z");
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("a terminal history log limit preserves the current phase selected by the same command", async (t) => {
  const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
  await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
  const previous = await makeReader().selectedRoot();
  const [base] = configuration.bases;
  const historyBlock = originBlock - 1n;
  const logs = [swap(base), swap(base, { blockNumber: historyBlock }), swap(base, { blockNumber: historyBlock, logIndex: 1 })];
  let selectedBeforeHistory;
  const rpc = httpRpc(makeRpc(45, { logs }), async (envelope, results, request) => {
    if (request.toBlock <= historyBlock) selectedBeforeHistory ??= await makeReader().selectedRoot();
    return logCountLimitedResponse(envelope, results, 1);
  });
  await assert.rejects(runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc], store }), (error) => {
    assert.equal(error.reason, "all_endpoints_unavailable");
    assert.deepEqual(error.failures.map(({ reason, rpcMethod }) => ({ reason, rpcMethod })), [
      { reason: "log_result_limit_exceeded", rpcMethod: "eth_getLogs" },
    ]);
    return true;
  });
  const selected = await makeReader().selectedRoot();
  assert.deepEqual(selected.identity, selectedBeforeHistory?.identity);
  assert.equal(selected.root.publicationSequence, previous.root.publicationSequence + 1);
  assert.equal(selected.root.currentUntil.timestamp, "2026-08-27T00:45:00.000Z");
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("the writer rejects contradictory block positions before publication, including across PoolId pages", async (t) => {
  for (const { maximumPoolIds, logIndexes, zeroDelta } of [
    { logIndexes: [2, 2] },
    { logIndexes: [10, 2] },
    { maximumPoolIds: 1, logIndexes: [2, 2], zeroDelta: true },
    { maximumPoolIds: 1, logIndexes: [10, 2] },
  ]) {
    await t.test(`PoolId limit ${maximumPoolIds ?? "none"}, log indexes ${logIndexes.join(",")}`, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const before = (await makeReader().selectedRoot()).identity;
      const first = swap(configuration.bases[0], {
        transactionIndex: 0, logIndex: logIndexes[0], ...(zeroDelta ? { amount0: 0n } : {}),
      });
      const second = swap(configuration.bases[1], { transactionIndex: 1, logIndex: logIndexes[1] });
      const rpc = makeRpc(45, { logs: [second, first], maximumPoolIds });
      const fallback = makeRpc(45);
      fallback.verifyChain = async () => assert.fail("An inconsistent log must not switch endpoints.");
      store.writeMarketDataAsset = async () => assert.fail("An inconsistent phase must not write.");
      store.removeMarketDataAsset = async () => assert.fail("An inconsistent phase must not remove selected assets.");

      await assert.rejects(runMarketDataCollectOperation({
        admittedConfiguration, rpcClients: [rpc, fallback], store,
      }), { reason: "response_result_invalid", rpcMethod: "eth_getLogs" });
      assert.deepEqual((await makeReader().selectedRoot()).identity, before);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
      if (maximumPoolIds === 1) {
        for (const base of configuration.bases.slice(0, 2)) {
          assert.ok(rpc.logRequests.some((request) => (
            request.poolIds.length === 1 && request.poolIds[0] === base.poolId
            && request.fromBlock <= originBlock + 31n && request.toBlock >= originBlock + 31n
          )));
        }
      }
    });
  }
});

test("the writer admits ordered block positions regardless of response order or omitted logs", async (t) => {
  const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
  const [first, second] = configuration.bases;
  const logs = [
    swap(first, { blockNumber: originBlock + 32n, transactionIndex: 0, logIndex: 2 }),
    swap(second, { transactionIndex: 1, logIndex: 10, baseAmountRaw: 10n ** BigInt(second.decimals) }),
    swap(second, { transactionIndex: 1, logIndex: 11, baseAmountRaw: 10n ** BigInt(second.decimals), quoteAmountRaw: 2_000_000n }),
    swap(first, { transactionIndex: 0, logIndex: 4 }),
    swap(first, { transactionIndex: 0, logIndex: 2 }),
  ];
  await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(45, { logs })], store });
  const read = async (base, resolution = "1m") => {
    const response = await makeReader().readResolution({
      baseCurrencyAddress: base.baseCurrencyAddress, month: "2026-08", resolution,
    });
    assert.equal(response.status, "read");
    return response.files.flatMap((file) => file.value.candles);
  };
  assert.deepEqual((await read(first)).map((candle) => candle.tradeCount), [2, 1]);
  assert.deepEqual((await read(second)).map((candle) => candle.tradeCount), [2]);
  const [derived] = await read(second, "15m");
  assert.equal(derived.sourceCandleCount, 1);
  assert.equal(derived.tradeCount, "2");
  assert.deepEqual(derived.low, { numerator: "1", denominator: "1" });
  assert.deepEqual(derived.high, { numerator: "2", denominator: "1" });
});

test("the writer rejects inverted block timestamps across pools before publication", async (t) => {
  const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
  await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
  const previous = (await makeReader().selectedRoot()).identity;
  const logs = [
    swap(configuration.bases[0]),
    swap(configuration.bases[1], { blockNumber: originBlock + 32n }),
  ];
  const originSeconds = Date.parse(originTimestamp) / 1_000;
  const quantity = (number) => `0x${BigInt(number).toString(16)}`;
  const respond = ({ id, method, params }) => {
    const envelope = { jsonrpc: "2.0", id };
    if (method === "eth_chainId") return { ...envelope, result: quantity(configuration.numericChainId) };
    if (method === "eth_getBlockByNumber") {
      const number = params[0] === "finalized" ? originBlock + 45n : BigInt(params[0]);
      const offset = Number(number - originBlock);
      const seconds = originSeconds + 60 * (offset === 31 ? 32 : offset === 32 ? 31 : offset);
      return { ...envelope, result: {
        number: quantity(number), hash: marketDataBlockHash(number), timestamp: quantity(Math.max(0, seconds)),
      } };
    }
    assert.equal(method, "eth_getLogs");
    const [filter] = params;
    return { ...envelope, result: logs.filter((log) => (
      BigInt(filter.fromBlock) <= BigInt(log.blockNumber)
      && BigInt(log.blockNumber) <= BigInt(filter.toBlock)
      && filter.topics[1].includes(log.topics[1])
    )) };
  };
  let elapsed = 0n;
  const rpc = new RpcClient({
    ...marketDataRpcLimits,
    url: "https://rpc.example",
    elapsedNowImplementation: () => elapsed,
    sleepImplementation: async (milliseconds) => { elapsed += BigInt(milliseconds) * 1_000_000n; },
    fetchImplementation: async (_url, { body }) => {
      const request = JSON.parse(body);
      return Response.json(Array.isArray(request) ? request.map(respond).reverse() : respond(request));
    },
  });
  const fallback = makeRpc(45);
  fallback.verifyChain = async () => assert.fail("Inverted headers must not switch endpoints.");
  store.writeMarketDataAsset = async () => assert.fail("Inverted headers must not write any asset.");
  await assert.rejects(runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [rpc, fallback], store }), {
    reason: "response_result_invalid",
    rpcMethod: "eth_getBlockByNumber",
  });
  assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("the writer rejects a trade count beyond the observed same-block log span before writing", async (t) => {
  const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
  const [base] = configuration.bases;
  const rpc = makeRpc(45, { logs: [swap(base, { logIndex: 10 }), swap(base, { logIndex: 11 })] });
  store.writeMarketDataAsset = async () => assert.fail("An impossible trade count must not write any asset.");
  await assert.rejects(runMarketDataCollectOperation({
    admittedConfiguration,
    rpcClients: [rpc],
    store,
    async executeSharedPhase(input) {
      const collected = structuredClone(await executeSharedCollectionPhase(input));
      const [candle] = collected.result.bases.flatMap((result) => result.candles);
      assert.equal(candle.tradeCount, 2);
      candle.tradeCount = 3;
      return collected;
    },
  }), /trade count does not match its source span/);
  assert.equal(await makeReader().selectedRoot(), null);
});

test("the writer rejects a one-trade price that disagrees with its execution volume", async (t) => {
  for (const fields of [["high"], ["open", "high", "low", "close"]]) {
    await t.test(fields.join(", "), async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const base = configuration.bases.find(({ baseCurrencyAddress }) => baseCurrencyAddress === nativeEthAddress);
      const writes = [];
      const write = store.writeMarketDataAsset.bind(store);
      store.writeMarketDataAsset = (identity, bytes) => {
        writes.push(identity);
        return write(identity, bytes);
      };
      const outcome = await runMarketDataCollectOperation({
        admittedConfiguration,
        rpcClients: [makeRpc(45, { logs: [swap(base)] })],
        store,
        async executeSharedPhase(input) {
          const collected = structuredClone(await executeSharedCollectionPhase(input));
          const [candle] = collected.result.bases.flatMap((result) => result.candles);
          if (candle === undefined) return collected;
          assert.equal(candle.tradeCount, 1);
          assert.equal(candle.baseVolumeRaw, "1000000000000000000");
          assert.equal(candle.quoteVolumeRaw, "1000000");
          for (const field of fields) {
            assert.deepEqual(candle[field], { numerator: "1", denominator: "1" });
            candle[field] = { numerator: "2", denominator: "1" };
          }
          return collected;
        },
      }).then(() => null, (error) => error);
      assert.equal(writes.length, 0);
      assert.match(outcome?.message ?? "", /single-trade candle price/i);
      assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

test("the writer admits multi-trade candles only when amounts and OHLC can describe the same trades", async (t) => {
  const ether = 10n ** 18n;
  const usdg = 1_000_000n;
  const rawBaseUnit = ether / usdg;
  const signedMinimumMagnitude = 1n << 127n;
  const baseBoundaryTrades = [[1n, 1n], [signedMinimumMagnitude, 1n], [2n, 1n], [1n, 1n]];
  const ethTrades = (...prices) => prices.map((price) => [ether, BigInt(price) * usdg]);
  const cases = [
    { name: "mean above high", trades: ethTrades(1, 1), changes: { quoteVolumeRaw: "5000000" } },
    { name: "mean at low", trades: ethTrades(1, 3), changes: { quoteVolumeRaw: "2000000" } },
    { name: "unsupported high", trades: ethTrades(1, 3), changes: { high: { numerator: "4", denominator: "1" } } },
    { name: "two missing extremes require four trades", trades: ethTrades(2, 1, 2), changes: { high: { numerator: "3", denominator: "1" } } },
    { name: "fractional raw trade quantities", trades: ethTrades(1, 3), changes: { quoteVolumeRaw: "4000001" } },
    { name: "too few raw units", trades: [[1n, 1n], [1n, 1n]], changes: { baseVolumeRaw: "1", quoteVolumeRaw: "1" } },
    { name: "flat price without enough multiples", trades: [[2n, 3n], [2n, 3n]], changes: { baseVolumeRaw: "2", quoteVolumeRaw: "3" } },
    { name: "two equal prices", trades: ethTrades(1, 1) },
    { name: "two prices with different whole raw quantities", trades: [[1_000_001n * 10n ** 12n, 3_000_003n], [999_999n * 10n ** 12n, 999_999n]] },
    { name: "four trades support both extremes", trades: ethTrades(2, 1, 3, 2) },
    { name: "flat three trades need three minimal pairs", trades: [[2n, 3n], [2n, 3n], [2n, 3n]], changes: {
      baseVolumeRaw: "4", quoteVolumeRaw: "6",
    } },
    { name: "three priced trades need more raw base than their mean suggests", trades: [[3n, 2n], [2n, 1n], [3n, 2n]], changes: {
      baseVolumeRaw: "5", quoteVolumeRaw: "3",
    } },
    { name: "three fixed prices have no integer allocation", trades: [[2n * rawBaseUnit, 2n], [rawBaseUnit, 7n], [rawBaseUnit, 3n]], changes: {
      quoteVolumeRaw: "13",
    } },
    { name: "three fixed prices have only allocations with some negative extra amounts", trades: [[2n * rawBaseUnit, 2n], [rawBaseUnit, 7n], [rawBaseUnit, 3n]], changes: {
      quoteVolumeRaw: "16",
    } },
    { name: "three fixed prices at an interval endpoint", trades: [[2n * rawBaseUnit, 2n], [rawBaseUnit, 7n], [rawBaseUnit, 3n]] },
    { name: "unpriced fourth trade can supply a distinct price", trades: [[rawBaseUnit, 1n], [rawBaseUnit, 7n], [rawBaseUnit, 2n], [rawBaseUnit, 3n]] },
    { name: "four fixed prices cannot allocate the fifth raw pair", trades: [[2n * rawBaseUnit, 6n], [rawBaseUnit, 1n], [rawBaseUnit, 9n], [rawBaseUnit, 7n]], changes: {
      quoteVolumeRaw: "25",
    } },
    { name: "four fixed prices can allocate the fifth raw pair", trades: [[2n * rawBaseUnit, 6n], [rawBaseUnit, 1n], [rawBaseUnit, 9n], [rawBaseUnit, 7n]] },
    { name: "a known low requiring an out-of-range Swap with an unpriced trade", trades: baseBoundaryTrades, changes: {
      low: { numerator: "1000000000000", denominator: (signedMinimumMagnitude + 1n).toString() },
    } },
    { name: "joint Swap magnitude bound admits four valid opposite-sign amounts", trades: [
      [signedMinimumMagnitude, signedMinimumMagnitude - 1n], [signedMinimumMagnitude - 1n, signedMinimumMagnitude, true],
      [signedMinimumMagnitude, signedMinimumMagnitude - 1n], [signedMinimumMagnitude - 1n, signedMinimumMagnitude, true],
    ] },
    { name: "unpriced trades cannot exceed the joint Swap magnitude bound", trades: [
      [signedMinimumMagnitude, signedMinimumMagnitude - 1n], [signedMinimumMagnitude - 1n, signedMinimumMagnitude, true],
      [signedMinimumMagnitude, signedMinimumMagnitude - 1n], [signedMinimumMagnitude - 1n, signedMinimumMagnitude, true],
    ], changes: { baseVolumeRaw: (4n * signedMinimumMagnitude - 1n).toString(), quoteVolumeRaw: (4n * signedMinimumMagnitude - 1n).toString() } },
    { name: "remaining trades can all execute at the high", trades: [[2n, 1n], [3n, 2n], [3n, 2n], [3n, 2n]] },
    { name: "the remaining high cannot account for two trades with one pair", trades: [[2n, 1n], [3n, 2n], [3n, 2n], [3n, 2n]],
      changes: { baseVolumeRaw: "8", quoteVolumeRaw: "5" } },
    { name: "remaining trades can all execute at the low", trades: [[4n, 3n], [3n, 2n], [3n, 2n], [3n, 2n]] },
    { name: "the remaining low cannot account for two trades with one pair", trades: [[4n, 3n], [3n, 2n], [3n, 2n], [3n, 2n]],
      changes: { baseVolumeRaw: "10", quoteVolumeRaw: "7" } },
    { name: "an interior pair fits when both extreme-price pairs cost more", trades: [[100n, 99n], [1n, 1n], [1n, 1n], [100n, 101n]] },
    { name: "an interior average allows enough raw volume for two prices", trades: [[5n, 4n], [7n, 6n], [6n, 5n], [6n, 5n], [6n, 5n]] },
    { name: "an interior average cannot divide a single admissible pair into two trades", trades: [[5n, 4n], [7n, 6n], [6n, 5n], [6n, 5n], [6n, 5n]],
      changes: { baseVolumeRaw: "24", quoteVolumeRaw: "20" } },
    { name: "a narrow price range cannot allocate two single quote units", trades: [
      [1_500_000_002n, 3n], [1_000_000_001n, 2n], [1_000_000_001n, 2n], [1_500_000_001n, 3n],
    ], changes: { baseVolumeRaw: "4000000004", quoteVolumeRaw: "8" } },
    { name: "negative base raw amount at the signed boundary with an unpriced trade", trades: baseBoundaryTrades },
    { name: "negative quote raw amount at the signed boundary with an unpriced trade", trades: [
      [1n, 1n], [1n, signedMinimumMagnitude, true], [1n, 2n], [1n, 1n],
    ] },
    { name: "two equal-price trades at the shared signed amount bound", trades: [
      [signedMinimumMagnitude - 1n, signedMinimumMagnitude - 1n],
      [signedMinimumMagnitude - 1n, signedMinimumMagnitude - 1n],
    ] },
    { name: "equal prices cannot require both raw amounts to exceed the positive bound", trades: [
      [signedMinimumMagnitude - 1n, signedMinimumMagnitude - 1n],
      [signedMinimumMagnitude - 1n, signedMinimumMagnitude - 1n],
    ], changes: {
      baseVolumeRaw: (2n * signedMinimumMagnitude).toString(),
      quoteVolumeRaw: (2n * signedMinimumMagnitude).toString(),
    } },
  ];
  for (const { name, trades, changes } of cases) {
    await t.test(name, async (t) => {
      const { admittedConfiguration, configuration, store, makeReader, makeRpc, swap } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const base = configuration.bases.find(({ baseCurrencyAddress }) => baseCurrencyAddress === nativeEthAddress);
      const logs = trades.map(([baseAmountRaw, quoteAmountRaw, reverse], logIndex) => {
        const options = { baseAmountRaw, quoteAmountRaw, logIndex };
        if (reverse) {
          options.amount0 = base.baseIsCurrency0 ? baseAmountRaw : -quoteAmountRaw;
          options.amount1 = base.baseIsCurrency0 ? -quoteAmountRaw : baseAmountRaw;
        }
        return swap(base, options);
      });
      const writes = [];
      const write = store.writeMarketDataAsset.bind(store);
      store.writeMarketDataAsset = (identity, bytes) => {
        writes.push(identity);
        return write(identity, bytes);
      };
      const result = await runMarketDataCollectOperation({
        admittedConfiguration,
        rpcClients: [makeRpc(45, { logs })],
        store,
        async executeSharedPhase(input) {
          const collected = structuredClone(await executeSharedCollectionPhase(input));
          const [candle] = collected.result.bases.flatMap((result) => result.candles);
          if (candle !== undefined) {
            assert.equal(candle.tradeCount, trades.length);
            Object.assign(candle, changes);
          }
          return collected;
        },
      }).catch((error) => error);
      if (changes === undefined) {
        assert.equal(result.phases?.[0].status, "published");
        const selected = result.phases.findLast(({ status }) => status === "published").root;
        const reader = makeReader();
        for (const resolution of ["1m", "15m"]) {
          const read = await reader.readResolution({ baseCurrencyAddress: nativeEthAddress, month: "2026-08", resolution });
          assert.deepEqual(read.root, selected);
          const [candle] = read.files.flatMap(({ value }) => value.candles);
          assert.equal(BigInt(candle.tradeCount), BigInt(trades.length));
          assert.equal(candle.quoteVolumeRaw, trades.reduce((sum, [, amount]) => sum + amount, 0n).toString());
        }
      } else {
        assert.deepEqual(writes, []);
        assert.match(result.message, /(?:candle (?:trade count|volume|execution volume|price)|single-trade candle)/i);
        assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
        assert.equal((await store.readMarketDataPublication()).status, "absent");
      }
    });
  }
});

test("a GitHub wait beyond the budget leaves the previous root and pending record intact", async (t) => {
  for (const { name, status, retryAfter, rollback } of [
    { name: "429", status: 429, retryAfter: "120" },
    { name: "503", status: 503, retryAfter: "120" },
    { name: "503 with UTC rollback after waiting", status: 503, retryAfter: new Date(60_000).toUTCString(), rollback: true },
  ]) {
    await t.test(name, async (t) => {
      const { admittedConfiguration, store, makeReader, makeRpc } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const requests = [];
      let elapsed = 0;
      let utcOffset = 0;
      let corrected = false;
      const github = new GitHubReleaseStore({
        repository: "owner/index",
        token: "test-token",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: maximumBytes,
        elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
        utcNowImplementation: () => {
          const now = elapsed + utcOffset;
          if (rollback && !corrected && now === 60_000) {
            corrected = true;
            queueMicrotask(() => { utcOffset -= 1_000; });
          }
          return now;
        },
        fetchImplementation: async (_url, { method }) => {
          requests.push(method);
          return method === "POST"
            ? new Response(null, { status, headers: { "retry-after": retryAfter } })
            : new Response(null, { status: 404 });
        },
        waitImplementation: async (milliseconds) => {
          assert.equal(rollback, true, "A 120 second wait exceeds the existing budget.");
          elapsed += milliseconds;
        },
      });
      const writeLocal = store.writeMarketDataAsset.bind(store);
      let recordBytes;
      store.writeMarketDataAsset = (identity, bytes) => {
        if (identity.assetName !== "publication.json.gz") return github.writeMarketDataAsset(identity, bytes);
        recordBytes = Buffer.from(bytes);
        return writeLocal(identity, bytes);
      };
      const outcome = await runMarketDataCollectOperation({
        admittedConfiguration, rpcClients: [makeRpc(45)], store,
      }).then(() => null, (error) => error);
      if (rollback) assert.equal(corrected, true);
      assert.deepEqual(requests, ["GET", "POST"]);
      assert.equal(outcome?.reason, status === 429 ? "rate_limited" : "transient_http");
      assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
      const pending = await store.readMarketDataPublication();
      assert.equal(pending.status, "uploaded");
      assert.deepEqual(pending.bytes, recordBytes);
      const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
      store.writeMarketDataAsset = writeLocal;
      const recovered = await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(55)], store });
      assert.equal(recovered.recovery.status, "replay_required");
      assert.deepEqual(recovered.phases[0].finalizedBlock, record.finalizedBlock);
      assert.deepEqual(recovered.phases[0].root, record.nextRoot);
    });
  }
});

test("a 503 during post-selection deletion preserves the selected root and exact pending publication", async (t) => {
  const { admittedConfiguration, store, makeReader, makeRpc } = await operationFixture(t);
  await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
  const previous = (await makeReader().selectedRoot()).identity;
  const removeLocal = store.removeMarketDataAsset.bind(store);
  let captured;
  let github;
  let now = 0;
  const deletes = [];
  const afterFailure = [];
  store.removeMarketDataAsset = async (identity, options) => {
    if (captured === undefined) {
      const selected = (await makeReader().selectedRoot()).identity;
      const pending = await store.readMarketDataPublication();
      const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
      assert.deepEqual(selected, record.nextRoot);
      assert.notDeepEqual(selected, previous);
      assert.ok(record.supersededAssets.some((asset) => asset.assetName === identity.assetName));
      captured = { selected, recordBytes: Buffer.from(pending.bytes), identity };
      github = new GitHubReleaseStore({
        repository: "owner/index",
        token: "test-token",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: maximumBytes,
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        waitImplementation: async (milliseconds) => { now += milliseconds; },
        fetchImplementation: async (target, { method }) => {
          if (deletes.length > 0) afterFailure.push({ method, now });
          if (method === "DELETE") {
            deletes.push(now);
            return deletes.length === 1
              ? new Response(null, { status: 503, headers: { "retry-after": "120" } })
              : new Response(null, { status: 204 });
          }
          const value = new URL(target).pathname.endsWith("/assets")
            ? [{ id: 2, name: identity.assetName, size: identity.bytes, state: "uploaded", digest: `sha256:${identity.sha256}` }]
            : { id: 1, draft: false, immutable: false, tag_name: identity.releaseTag };
          return Response.json(value);
        },
      });
    }
    if (identity.assetName === captured.identity.assetName && identity.releaseTag === captured.identity.releaseTag) {
      await github.removeMarketDataAsset(identity, options);
    }
    return removeLocal(identity, options);
  };
  const outcome = await runMarketDataCollectOperation({
    admittedConfiguration, rpcClients: [makeRpc(45)], store,
  }).then(() => null, (error) => error);
  assert.deepEqual(afterFailure, []);
  assert.deepEqual(deletes, [0]);
  assert.equal(now, 0);
  assert.equal(outcome?.reason, "transient_http");
  assert.deepEqual((await makeReader().selectedRoot()).identity, captured.selected);
  assert.deepEqual((await store.readMarketDataPublication()).bytes, captured.recordBytes);
  assert.equal((await store.readMarketDataAsset(captured.identity)).length, captured.identity.bytes);
  now = 120_000;
  store.writeMarketDataAsset = () => assert.fail("Selected publication recovery must only clean up.");
  assert.deepEqual(await recoverMarketDataPublication({ admittedConfiguration, store, maximumBytes }), { status: "next_selected" });
  assert.deepEqual(deletes, [0, 120_000]);
  assert.deepEqual((await makeReader().selectedRoot()).identity, captured.selected);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("terminal verification failures after a successful upload stop publication and preserve replay", async (t) => {
  for (const reason of ["transient_http", "access_denied", "immutable_conflict"]) {
    await t.test(reason, async (t) => {
      const { admittedConfiguration, store, makeReader, makeRpc } = await operationFixture(t);
      await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const writeLocal = store.writeMarketDataAsset.bind(store);
      const github = new FakeGitHub();
      const requests = [];
      let now = 0;
      let failVerification = true;
      let candidate;
      let candidateAssetPath;
      let recordBytes;
      const createStore = () => new GitHubReleaseStore({
        repository: "owner/index",
        token: "test-token",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: maximumBytes,
        waitImplementation: async (ms) => { now += ms; },
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        fetchImplementation: async (target, init) => {
          const url = new URL(target);
          requests.push({ method: init.method, host: url.hostname, path: url.pathname, name: url.searchParams.get("name") });
          if (url.hostname === "objects.example") return new Response(candidate.bytes);
          if (failVerification && candidateAssetPath === url.pathname) {
            if (reason === "access_denied") return new Response(null, { status: 403 });
            if (reason === "immutable_conflict") return new Response(Buffer.alloc(candidate.bytes.length));
            return new Response(null, {
              status: 302, headers: { location: "https://objects.example/artifact", "retry-after": "120" },
            });
          }
          const response = await github.fetch(target, init);
          if (candidateAssetPath === undefined && url.hostname === "uploads.github.com" && response.status === 201) {
            const { id } = await response.clone().json();
            candidateAssetPath = `/repos/owner/index/releases/assets/${id}`;
            await writeLocal(candidate.identity, candidate.bytes);
          }
          return response;
        },
      });
      let remote = createStore();
      store.writeMarketDataAsset = async (identity, bytes) => {
        if (identity.assetName === "publication.json.gz") {
          recordBytes = Buffer.from(bytes);
        } else if (identity.assetName.startsWith("data-")) {
          candidate ??= { identity, bytes: Buffer.from(bytes) };
          await remote.writeMarketDataAsset(identity, bytes);
        }
        return writeLocal(identity, bytes);
      };
      const result = await runMarketDataCollectOperation({
        admittedConfiguration, rpcClients: [makeRpc(45)], store,
      }).catch((error) => error);
      const sent = requests.findIndex(({ name }) => name === candidate.identity.assetName);
      assert.ok(sent >= 0);
      assert.deepEqual(requests.slice(sent + 1), [
        { method: "GET", host: "api.github.com", path: candidateAssetPath, name: null },
      ]);
      assert.equal(result.reason, reason);
      assert.equal(now, 0);
      assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
      assert.deepEqual((await store.readMarketDataPublication()).bytes, recordBytes);
      assert.deepEqual(await store.readMarketDataAsset(candidate.identity), candidate.bytes);
      const { value: record } = decodeArtifact(recordBytes, maximumBytes);
      assert.equal((await store.listMarketDataAssets(record.nextRoot.releaseTag)).some(({ assetName }) => assetName === record.nextRoot.assetName), false);

      failVerification = false;
      now = 120_000;
      remote = createStore();
      const replay = await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(55)], store });
      assert.equal(replay.recovery.status, "replay_required");
      assert.deepEqual(replay.phases[0].root, record.nextRoot);
      assert.equal(requests.filter(({ name }) => name === candidate.identity.assetName).length, 1);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

async function repairFixture(t) {
  const fixture = await operationFixture(t);
  const { configuration, admittedConfiguration, store, makeReader, makeRpc, swap } = fixture;
  const base = configuration.bases[0];
  const original = swap(base);
  const changed = swap(base, { quoteAmountRaw: 2_000_000n });
  const repair = {
    baseCurrencyAddress: base.baseCurrencyAddress,
    poolId: base.poolId,
    fromBlock: (originBlock + 30n).toString(),
    fromTimestamp: "2026-08-27T00:30:00.000Z",
    untilBlock: (originBlock + 45n).toString(),
    untilTimestamp: "2026-08-27T00:45:00.000Z",
  };
  const input = { admittedConfiguration, store, repair };
  await runMarketDataCollectOperation({ ...input, rpcClients: [makeRpc(45, { logs: [original] })] });
  return { ...fixture, input, original, changed, previous: await makeReader().selection() };
}

test("collection and repair skip a throttled RPC throughout one operation", async (t) => {
  const scenarios = [
    { name: "first request", blockedMethod: "eth_chainId" },
    { name: "clock correction during fallback", blockedMethod: "eth_chainId", correctClock: true },
    { name: "block boundary", blockedMethod: "eth_getBlockByNumber" },
    { name: "log request", blockedMethod: "eth_getLogs" },
    { name: "no alternative", blockedMethod: "eth_chainId", noFallback: true },
    { name: "fixed repair range", blockedMethod: "eth_getBlockByNumber", repair: true },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const fixture = scenario.repair ? await repairFixture(t) : await operationFixture(t);
      const { admittedConfiguration, configuration, makeReader, makeRpc, store } = fixture;
      if (!scenario.repair) await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(30)], store });
      const previous = (await makeReader().selectedRoot()).identity;
      const logs = scenario.repair ? [fixture.changed] : [fixture.swap(configuration.bases[0])];
      const fallback = makeRpc(45, { logs });
      const requestsAfterLimit = [];
      const quantity = (value) => `0x${BigInt(value).toString(16)}`;
      const upstream = makeRpc(45, { logs });
      let now = 100_000;
      let rateLimitedAt;
      let utcCorrection = 0;
      if (scenario.correctClock) {
        const verifyChain = fallback.verifyChain.bind(fallback);
        fallback.verifyChain = async (chainId) => {
          await verifyChain(chainId);
          if (utcCorrection === 0) {
            now += 119_500;
            utcCorrection = 1_000;
          }
        };
      }
      const primary = new RpcClient({
        ...marketDataRpcLimits,
        url: "https://primary.example",
        utcNowImplementation: () => now + utcCorrection,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        sleepImplementation: async (milliseconds) => { now += milliseconds; },
        fetchImplementation: async (_url, { body }) => {
          const request = JSON.parse(body);
          const first = Array.isArray(request) ? request[0] : request;
          if (rateLimitedAt !== undefined) requestsAfterLimit.push([first.method, now - rateLimitedAt]);
          if (rateLimitedAt !== undefined || (
            first.method === scenario.blockedMethod && first.params[0] !== "finalized"
          )) {
            rateLimitedAt ??= now;
            return new Response(null, { status: 429, headers: { "retry-after": "120" } });
          }
          async function answer({ id, method, params }) {
            if (method === "eth_chainId") return { jsonrpc: "2.0", id, result: quantity(configuration.numericChainId) };
            if (method === "eth_getBlockByNumber") {
              const { number, hash, timestampSeconds } = await upstream.getBlock(params[0] === "finalized" ? params[0] : BigInt(params[0]));
              return { jsonrpc: "2.0", id, result: { number: quantity(number), hash, timestamp: quantity(Math.max(0, timestampSeconds)) } };
            }
            assert.fail(`Unexpected RPC method ${method}`);
          }
          return Response.json(Array.isArray(request) ? await Promise.all(request.map(answer)) : await answer(request));
        },
      });

      const rpcClients = scenario.noFallback ? [primary] : [primary, fallback];
      if (scenario.noFallback) {
        await assert.rejects(runMarketDataCollectOperation({ admittedConfiguration, rpcClients, store }), /All shared-collection RPC endpoints were unavailable/);
        assert.deepEqual((await makeReader().selectedRoot()).identity, previous);
      } else {
        const result = scenario.repair
          ? await runMarketDataRepairOperation({ ...fixture.input, rpcClients })
          : await runMarketDataCollectOperation({ admittedConfiguration, rpcClients, store });
        assert.ok(result.phases.some(({ status }) => status === "published"));
        assert.ok(result.phases.every(({ status, selectedEndpointIndex }) => status !== "published" || selectedEndpointIndex === 1));
        assert.notDeepEqual((await makeReader().selectedRoot()).identity, previous);
        if (scenario.repair) {
          const { repair } = fixture.input;
          assert.deepEqual(fallback.logRequests, [{
            fromBlock: BigInt(repair.fromBlock), toBlock: BigInt(repair.untilBlock) - 1n, poolIds: [repair.poolId],
          }]);
        }
      }
      assert.equal(typeof rateLimitedAt, "number");
      assert.deepEqual(requestsAfterLimit, []);
      assert.equal((await store.readMarketDataPublication()).status, "absent");
    });
  }
});

async function interruptRepair(t, { afterSelection = false, includeLaterSwap = false } = {}) {
  const fixture = await repairFixture(t);
  const { input, changed, makeReader, makeRpc, store, previous } = fixture;
  const repairLogs = [changed];
  if (includeLaterSwap) {
    repairLogs.push(fixture.swap(fixture.configuration.bases[0], { blockNumber: originBlock + 37n }));
  }
  const write = store.writeMarketDataAsset.bind(store);
  store.writeMarketDataAsset = async (identity, bytes) => {
    if (!identity.assetName.startsWith("root-s")) return write(identity, bytes);
    if (afterSelection) await write(identity, bytes);
    throw new Error("Interrupted at the root upload.");
  };
  try {
    await assert.rejects(runMarketDataRepairOperation({
      ...input, rpcClients: [makeRpc(45, { logs: repairLogs })],
    }), /Interrupted at the root upload/);
  } finally {
    store.writeMarketDataAsset = write;
  }
  const pending = await store.readMarketDataPublication();
  assert.equal(pending.status, "uploaded");
  const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
  assert.equal(record.phase, "repair");
  assert.deepEqual((await makeReader().selectedRoot()).identity, afterSelection ? record.nextRoot : previous.identity);
  return { ...fixture, pending, record, repairLogs };
}

function differentRepairRange(repair) {
  return {
    ...repair,
    fromBlock: (originBlock + 15n).toString(),
    fromTimestamp: "2026-08-27T00:15:00.000Z",
    untilBlock: (originBlock + 30n).toString(),
    untilTimestamp: "2026-08-27T00:30:00.000Z",
  };
}

test("the same manual repair resumes at the original finalized block and publishes the recorded root", async (t) => {
  const { input, changed, makeReader, makeRpc, pending, previous, record, store } = await interruptRepair(t);
  const rpc = makeRpc(55, { logs: [changed] });
  const getLogs = rpc.getLogs.bind(rpc);
  rpc.getLogs = async (request) => {
    assert.deepEqual(await store.readMarketDataPublication(), pending);
    return getLogs(request);
  };
  const result = await runMarketDataRepairOperation({ ...input, rpcClients: [rpc] });
  assert.equal(result.recovery.status, "replay_required");
  assert.deepEqual(result.phases[0].finalizedBlock, record.finalizedBlock);
  assert.deepEqual(rpc.logRequests, [{
    fromBlock: BigInt(input.repair.fromBlock),
    toBlock: BigInt(input.repair.untilBlock) - 1n,
    poolIds: [input.repair.poolId],
  }]);
  const selected = await makeReader().selection();
  assert.deepEqual(selected.identity, record.nextRoot);
  assert.deepEqual(selected.projection, previous.projection);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("manual repair replays the same publication when the RPC requires splitting on restart", async (t) => {
  const { input, repairLogs, makeReader, makeRpc, pending, previous, record, store } = await interruptRepair(t, {
    includeLaterSwap: true,
  });
  const upstream = makeRpc(55, { logs: repairLogs });
  const rpc = httpRpc(upstream, async (envelope, logs) => {
    assert.deepEqual(await store.readMarketDataPublication(), pending);
    return logCountLimitedResponse(envelope, logs, 1);
  });
  const result = await runMarketDataRepairOperation({ ...input, rpcClients: [rpc] });
  assert.equal(result.recovery.status, "replay_required");
  assert.deepEqual(result.phases[0].finalizedBlock, record.finalizedBlock);
  const whole = { fromBlock: originBlock + 30n, toBlock: originBlock + 44n, poolIds: [input.repair.poolId] };
  assert.deepEqual(upstream.logRequests, [
    whole,
    { ...whole, toBlock: originBlock + 36n },
    { ...whole, fromBlock: originBlock + 37n },
  ]);
  const selected = await makeReader().selection();
  assert.deepEqual(selected.identity, record.nextRoot);
  assert.deepEqual(selected.projection, previous.projection);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("a mismatched configuration or range cannot mutate a pending repair", async (t) => {
  const { input, makeReader, makeRpc, pending, previous, store } = await interruptRepair(t);
  const configuration = JSON.parse(await readFile(robinhoodRegistry, "utf8"));
  configuration.baseCurrencies[input.repair.baseCurrencyAddress].symbol = "DISPLAY";
  const changedConfiguration = decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(configuration));
  assert.notEqual(changedConfiguration.sha256, input.admittedConfiguration.sha256);
  const rpc = makeRpc(55);
  rpc.verifyChain = async () => assert.fail("A mismatched repair must not start an RPC read.");
  store.writeMarketDataAsset = async () => assert.fail("A mismatched repair must not write.");
  store.removeMarketDataAsset = async () => assert.fail("A mismatched repair must not delete.");
  await assert.rejects(runMarketDataRepairOperation({
    ...input, admittedConfiguration: changedConfiguration, rpcClients: [rpc],
  }), /different market-data configuration/);
  await assert.rejects(runMarketDataRepairOperation({
    ...input, repair: differentRepairRange(input.repair), rpcClients: [rpc],
  }), /differs from the pending publication/);
  assert.deepEqual(await store.readMarketDataPublication(), pending);
  assert.deepEqual((await makeReader().selectedRoot()).identity, previous.identity);
});

test("unavailable pinned input preserves a pending repair, while different regenerated bytes abort it", async (t) => {
  const { input, original, changed, makeReader, makeRpc, pending, previous, record, store } = await interruptRepair(t);
  const unavailable = makeRpc(55, { logs: [changed] });
  const getBlock = unavailable.getBlock.bind(unavailable);
  unavailable.getBlock = async (number) => {
    if (number === "finalized") return getBlock(number);
    assert.equal(number, BigInt(record.finalizedBlock.blockNumber));
    throw new RpcEndpointUnavailableError("required_resource_unavailable", { rpcMethod: "eth_getBlockByNumber" });
  };
  await assert.rejects(runMarketDataRepairOperation({ ...input, rpcClients: [unavailable] }), /unavailable/);
  assert.deepEqual(await store.readMarketDataPublication(), pending);
  store.writeMarketDataAsset = async () => assert.fail("Different replay bytes must not be published.");
  await assert.rejects(runMarketDataRepairOperation({
    ...input, rpcClients: [makeRpc(55, { logs: [original] })],
  }), PendingPublicationMismatchError);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
  assert.deepEqual((await makeReader().selectedRoot()).identity, previous.identity);
  for (const identity of record.newAssets) {
    assert.ok(!(await store.listMarketDataAssets(identity.releaseTag)).some((asset) => asset.assetName === identity.assetName));
  }
});

test("a selected repair finishes without RPC or another publication", async (t) => {
  const { input, makeReader, record, store } = await interruptRepair(t, { afterSelection: true });
  const { repair } = input;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  t.mock.method(DirectoryStore.prototype, "writeMarketDataAsset", async () => {
    assert.fail("An already selected repair must not write another asset.");
  });
  const output = [];
  const result = await main([
    "repair", "--base", repair.baseCurrencyAddress, "--pool-id", repair.poolId,
    "--from-block", repair.fromBlock, "--from-timestamp", repair.fromTimestamp,
    "--until-block", repair.untilBlock, "--until-timestamp", repair.untilTimestamp,
    "--store", "directory", "--root", store.root,
  ], {
    configurationPath: robinhoodRegistry,
    profile: robinhoodProfile,
    environment: {},
    writeOutput: (line) => output.push(line),
  });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(result, { ok: true, operation: "repair", result: { phases: [], recovery: { status: "next_selected" } } });
  assert.deepEqual(output.map((line) => JSON.parse(line)), [result]);
  assert.deepEqual((await makeReader().selectedRoot()).identity, record.nextRoot);
  assert.equal((await store.readMarketDataPublication()).status, "absent");
});

test("a different repair starts after selected-root cleanup, and collect does not replay an unselected repair", async (t) => {
  for (const afterSelection of [true, false]) {
    await t.test(afterSelection ? "new repair" : "current collect", async (t) => {
      const { input, configuration, makeReader, makeRpc, record, store, swap } = await interruptRepair(t, { afterSelection });
      const rpc = makeRpc(60, {
        logs: [swap(configuration.bases[0], { blockNumber: originBlock + 16n, quoteAmountRaw: 3_000_000n })],
      });
      const getLogs = rpc.getLogs.bind(rpc);
      rpc.getLogs = async (request) => {
        assert.equal((await store.readMarketDataPublication()).status, "absent");
        return getLogs(request);
      };
      const next = afterSelection
        ? await runMarketDataRepairOperation({ ...input, repair: differentRepairRange(input.repair), rpcClients: [rpc] })
        : await runMarketDataCollectOperation({ ...input, rpcClients: [rpc] });
      assert.equal(next.recovery.status, afterSelection ? "next_selected" : "previous_retained");
      assert.equal(next.phases[0].phase, afterSelection ? "repair" : "current");
      assert.equal(next.phases[0].status, "published");
      assert.notDeepEqual((await makeReader().selectedRoot()).identity, record.nextRoot);
    });
  }
});

test("an unchanged new manual repair does not create a publication", async (t) => {
  const { input, original, makeReader, makeRpc, previous, store } = await repairFixture(t);
  const result = await runMarketDataRepairOperation({ ...input, rpcClients: [makeRpc(45, { logs: [original] })] });
  assert.equal(result.phases[0].status, "unchanged");
  assert.equal((await store.readMarketDataPublication()).status, "absent");
  assert.deepEqual((await makeReader().selectedRoot()).identity, previous.identity);
});
