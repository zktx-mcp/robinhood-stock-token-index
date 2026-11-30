import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main } from "../cli.mjs";
import { decodeArtifact } from "../collector/canonical.mjs";
import { runMarketDataCollectOperation, runMarketDataRepairOperation } from "../collector/market-data-operation.mjs";
import { PendingPublicationMismatchError } from "../collector/market-data-publication.mjs";
import { createMarketDataReader } from "../collector/market-data-reader.mjs";
import { RpcEndpointUnavailableError } from "../collector/rpc-endpoint.mjs";
import { DirectoryStore } from "../storage/directory-store.mjs";
import { decodeRobinhoodFixtureConfiguration, loadRobinhoodFixtureConfiguration, robinhoodProfile, robinhoodRegistry } from "./index-profiles.mjs";
import { marketDataConfigurationBytes, marketDataSwapLog } from "./market-data-fixtures.mjs";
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
    swap(second, { transactionIndex: 1, logIndex: 10 }),
    swap(first, { transactionIndex: 0, logIndex: 4 }),
    swap(first, { transactionIndex: 0, logIndex: 2 }),
  ];
  await runMarketDataCollectOperation({ admittedConfiguration, rpcClients: [makeRpc(45, { logs })], store });
  const read = async (base) => {
    const response = await makeReader().readResolution({
      baseCurrencyAddress: base.baseCurrencyAddress, month: "2026-08", resolution: "1m",
    });
    assert.equal(response.status, "read");
    return response.files.flatMap((file) => file.value.candles);
  };
  assert.deepEqual((await read(first)).map((candle) => candle.tradeCount), [2, 1]);
  assert.deepEqual((await read(second)).map((candle) => candle.tradeCount), [1]);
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

async function interruptRepair(t, { afterSelection = false } = {}) {
  const fixture = await repairFixture(t);
  const { input, changed, makeReader, makeRpc, store, previous } = fixture;
  const write = store.writeMarketDataAsset.bind(store);
  store.writeMarketDataAsset = async (identity, bytes) => {
    if (!identity.assetName.startsWith("root-s")) return write(identity, bytes);
    if (afterSelection) await write(identity, bytes);
    throw new Error("Interrupted at the root upload.");
  };
  try {
    await assert.rejects(runMarketDataRepairOperation({
      ...input, rpcClients: [makeRpc(45, { logs: [changed] })],
    }), /Interrupted at the root upload/);
  } finally {
    store.writeMarketDataAsset = write;
  }
  const pending = await store.readMarketDataPublication();
  assert.equal(pending.status, "uploaded");
  const { value: record } = decodeArtifact(pending.bytes, maximumBytes);
  assert.equal(record.phase, "repair");
  assert.deepEqual((await makeReader().selectedRoot()).identity, afterSelection ? record.nextRoot : previous.identity);
  return { ...fixture, pending, record };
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
