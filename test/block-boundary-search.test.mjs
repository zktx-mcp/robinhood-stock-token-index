import assert from "node:assert/strict";
import test from "node:test";

import { RpcClient } from "../collector/rpc-client.mjs";
import { RpcEndpointUnavailableError, RpcResponseRejectedError } from "../collector/rpc-endpoint.mjs";

const rpcQuantity = (number) => `0x${BigInt(number).toString(16)}`;

function searchFixture({ timestampAt, availableFrom = 0n, rejectedBlock }) {
  const probes = [];
  const header = (number) => ({
    number,
    hash: `0x${(number + 1n).toString(16).padStart(64, "0")}`,
    timestampSeconds: timestampAt(number),
  });
  let elapsed = 0n;
  const rpc = new RpcClient({
    url: "https://rpc.example",
    requestDelayMilliseconds: 1,
    requestTimeoutMilliseconds: 1_000,
    maximumResponseBytes: 4_096,
    maximumRpcAttempts: 3,
    maximumRpcRetryDelayMilliseconds: 10_000,
    elapsedNowImplementation: () => elapsed,
    sleepImplementation: async (milliseconds) => { elapsed += BigInt(milliseconds) * 1_000_000n; },
    fetchImplementation: async (_url, { body }) => {
      const { id, method, params } = JSON.parse(body);
      assert.equal(method, "eth_getBlockByNumber");
      const number = BigInt(params[0]);
      probes.push(number);
      const reply = { jsonrpc: "2.0", id };
      if (number < availableFrom || number === rejectedBlock) {
        return Response.json({ ...reply, error: { code: number === rejectedBlock ? -32602 : 4444, message: "Fixture RPC error" } });
      }
      const block = header(number);
      return Response.json({ ...reply, result: {
        number: rpcQuantity(number),
        hash: block.hash,
        timestamp: rpcQuantity(block.timestampSeconds),
      } });
    },
  });
  return { header, probes, rpc };
}

test("a recent boundary does not probe distant pruned history", async () => {
  const { rpc, header, probes } = searchFixture({
    timestampAt: (number) => 1_000 + Number(number),
    availableFrom: 900n,
  });
  assert.equal(await rpc.findFirstBlockAtOrAfterTimestamp(1_990, 0n, 1_000n, {
    maximumBlockHeader: header(1_000n),
  }), 990n);
  assert.ok(probes.every((number) => number >= 900n));
});

test("a pruned exploratory probe still allows the first block at a repeated timestamp to be proved", async () => {
  const { rpc, header, probes } = searchFixture({
    timestampAt: (number) => number >= 990n && number <= 995n ? 1_990 : 1_000 + Number(number),
    availableFrom: 989n,
  });
  assert.equal(await rpc.findFirstBlockAtOrAfterTimestamp(1_990, 0n, 1_000n, {
    maximumBlockHeader: header(1_000n),
  }), 990n);
  assert.ok(probes.some((number) => number < 989n));
  assert.ok(probes.includes(989n));
});

test("the collector cannot infer a boundary when its predecessor is pruned", async () => {
  const { rpc, header } = searchFixture({
    timestampAt: (number) => 1_000 + Number(number),
    availableFrom: 990n,
  });
  await assert.rejects(rpc.findFirstBlockAtOrAfterTimestamp(1_990, 0n, 1_000n, {
    maximumBlockHeader: header(1_000n),
  }), (error) => error instanceof RpcEndpointUnavailableError && error.rpcCode === 4444);
});

test("an admitted anchor hint brackets a historical boundary across a long gap", async () => {
  const { rpc, header, probes } = searchFixture({
    timestampAt: (number) => (number < 250n ? 1_000 : 8_000) + Number(number),
    availableFrom: 240n,
  });
  assert.equal(await rpc.findFirstBlockAtOrAfterTimestamp(4_000, 0n, 1_000n, {
    maximumBlockHeader: header(1_000n),
    upperBlockHint: 254n,
  }), 250n);
  assert.equal(probes[0], 254n);
  assert.ok(probes.every((number) => number <= 254n));
  assert.ok(probes.includes(249n));
});

test("a rejected search probe does not silently narrow the search", async () => {
  const { rpc, header, probes } = searchFixture({
    timestampAt: (number) => 1_000 + Number(number),
    rejectedBlock: 999n,
  });
  await assert.rejects(rpc.findFirstBlockAtOrAfterTimestamp(1_990, 0n, 1_000n, {
    maximumBlockHeader: header(1_000n),
  }), (error) => error instanceof RpcResponseRejectedError && error.rpcCode === -32602);
  assert.deepEqual(probes, [999n]);
});

test("a nearby recorded lower header brackets the first block of a repeated timestamp", async () => {
  const { rpc, header, probes } = searchFixture({
    timestampAt: (number) => 1_000 + Math.floor(Number(number) / 4),
  });
  assert.equal(await rpc.findFirstBlockAtOrAfterTimestamp(1_025, 0n, 1_000n, {
    lowerBlockHeader: header(91n),
    maximumBlockHeader: header(1_000n),
  }), 100n);
  assert.ok(probes.every((number) => number > 91n && number <= 107n));
});
