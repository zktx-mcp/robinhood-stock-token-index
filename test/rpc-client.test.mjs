import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { diagnosticCounters, setDiagnosticSink } from "../collector/diagnostics.mjs";
import { marketDataRpcLimits, RpcEndpointUnavailableError, RpcResponseRejectedError } from "../collector/rpc-endpoint.mjs";
import { RpcClient } from "../collector/rpc-client.mjs";

function clientOptions(overrides = {}) {
  let elapsed = 0n;
  return {
    url: "https://rpc.example",
    requestDelayMilliseconds: 1,
    requestTimeoutMilliseconds: 1000,
    maximumResponseBytes: 4096,
    maximumRpcAttempts: 3,
    maximumRpcRetryDelayMilliseconds: 10_000,
    elapsedNowImplementation: () => elapsed,
    ...overrides,
    sleepImplementation: async (milliseconds, signal) => {
      elapsed += BigInt(milliseconds) * 1_000_000n;
      await overrides.sleepImplementation?.(milliseconds, signal);
    },
  };
}

function rpcBlock(number) {
  const value = BigInt(number);
  return {
    hash: `0x${(value + 1n).toString(16).padStart(64, "0")}`,
    number: `0x${value.toString(16)}`,
    timestamp: `0x${(value + 100n).toString(16)}`,
  };
}

function admittedBlock(number) {
  const value = BigInt(number);
  return {
    hash: rpcBlock(value).hash,
    number: value,
    timestampSeconds: Number(value + 100n),
  };
}

function blockExpectation(number) {
  const value = BigInt(number);
  return { hash: rpcBlock(value).hash, number: value };
}

const headerTimeRange = Object.freeze({
  minimumTimestampSeconds: 0,
  maximumTimestampSeconds: 10_000,
});

const logRequest = Object.freeze({
  address: `0x${"1".repeat(40)}`,
  poolIds: Object.freeze([`0x${"2".repeat(64)}`]),
  swapTopic: `0x${"3".repeat(64)}`,
  fromBlock: 1n,
  toBlock: 2n,
});

function captureDiagnostics(t) {
  const events = [];
  setDiagnosticSink((line) => events.push(JSON.parse(line.slice("market_data_diagnostic ".length))));
  t.after(() => setDiagnosticSink(null));
  return events;
}

test("RPC diagnostics distinguish a received batch limit from a locally skipped request", async (t) => {
  const events = captureDiagnostics(t);
  const requests = [];
  const client = new RpcClient(clientOptions({
    endpointIndex: 0,
    fetchImplementation: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      return new Response("fixture provider detail", { status: 429, headers: { "retry-after": "120" } });
    },
  }));
  await assert.rejects(client.getBlockHeaders([blockExpectation(1), blockExpectation(2)], 100, headerTimeRange), {
    reason: "http_unavailable", rpcMethod: "eth_getBlockByNumber",
  });
  await assert.rejects(client.getBlock(3n), { reason: "http_unavailable", rpcMethod: "eth_getBlockByNumber" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].length, 2);
  const received = events.filter(({ event }) => event === "rpc_http_failure");
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    event: "rpc_http_failure", endpointIndex: 0, rpcMethod: "eth_getBlockByNumber", requestType: "batch",
    itemCount: 2, blockSelector: "number", attempt: 1, httpStatus: 429, hasRetryDeadline: true,
    retryAfterKind: "delta", retryAfterMilliseconds: 120_000,
  });
  const skipped = events.filter(({ event }) => event === "rpc_request_skipped");
  assert.deepEqual(skipped.map(({ requestType, itemCount, attempt, reason }) => ({ requestType, itemCount, attempt, reason })), [
    { requestType: "batch", itemCount: 2, attempt: 2, reason: "retry_budget_exceeded" },
    { requestType: "single", itemCount: 1, attempt: 1, reason: "retry_deadline_pending" },
  ]);
  assert.ok(skipped.every(({ waitedMilliseconds, remainingRetryBudgetMilliseconds, requiredDelayMilliseconds }) => (
    waitedMilliseconds === 0 && remainingRetryBudgetMilliseconds === 10_000 && requiredDelayMilliseconds === 120_000
  )));
  assert.equal(diagnosticCounters().rpc_http_request_attempts, 1);
  assert.equal(diagnosticCounters().rpc_request_item_attempts, 2);
  assert.doesNotMatch(JSON.stringify(events), /fixture provider detail|https:\/\//u);
});

test("RPC diagnostics distinguish the delay budget from the attempt limit after identical 429 batches", async (t) => {
  const cases = [
    { maximumRpcAttempts: 7, maximumRpcRetryDelayMilliseconds: 60_000, reason: "retry_budget_exceeded" },
    { maximumRpcAttempts: 6, maximumRpcRetryDelayMilliseconds: 120_000, reason: "retry_attempts_exhausted" },
  ];
  const expectations = Array.from({ length: 100 }, (_, index) => blockExpectation(index + 1));
  for (const { reason, ...limits } of cases) {
    await t.test(reason, async (t) => {
      const events = captureDiagnostics(t);
      const bodies = [];
      const waits = [];
      const client = new RpcClient(clientOptions({
        ...marketDataRpcLimits,
        ...limits,
        endpointIndex: 0,
        sleepImplementation: async (milliseconds) => { waits.push(milliseconds); },
        fetchImplementation: async (_url, { body }) => {
          bodies.push(body);
          return new Response(null, { status: 429 });
        },
      }));
      await assert.rejects(client.getBlockHeaders(expectations, 100, headerTimeRange), {
        reason: "http_unavailable", rpcMethod: "eth_getBlockByNumber", httpStatus: 429,
      });
      assert.equal(bodies.length, 6);
      assert.equal(new Set(bodies).size, 1);
      assert.deepEqual(waits, [1500, 3000, 6000, 12000, 24000]);
      assert.equal(diagnosticCounters().rpc_http_request_attempts, 6);
      assert.equal(diagnosticCounters().rpc_request_item_attempts, 600);
      assert.deepEqual(events.filter(({ event }) => event === "rpc_request_skipped"), [{
        event: "rpc_request_skipped", endpointIndex: 0, rpcMethod: "eth_getBlockByNumber",
        requestType: "batch", itemCount: 100, blockSelector: "number", attempt: 7, reason,
        waitedMilliseconds: 46_500, remainingRetryBudgetMilliseconds: limits.maximumRpcRetryDelayMilliseconds - 46_500,
        ...(reason === "retry_budget_exceeded" ? { requiredDelayMilliseconds: 48_000 } : {}),
      }]);
    });
  }
});

test("RPC diagnostics report the server wait spent before a second error exhausts the budget", async (t) => {
  const events = captureDiagnostics(t);
  let requests = 0;
  const client = new RpcClient(clientOptions({
    ...marketDataRpcLimits,
    fetchImplementation: async () => {
      requests += 1;
      return requests === 1
        ? new Response(null, { status: 520, headers: { "retry-after": "60" } })
        : new Response(null, { status: 503 });
    },
  }));
  await assert.rejects(client.getBlockHeaders([blockExpectation(1)], 100, headerTimeRange), { httpStatus: 503 });
  assert.equal(requests, 2);
  assert.equal(events.find(({ event }) => event === "rpc_http_failure").retryAfterMilliseconds, 60_000);
  assert.equal(events.find(({ event }) => event === "rpc_request_retried").waitedMilliseconds, 60_000);
  const skipped = events.find(({ event }) => event === "rpc_request_skipped");
  assert.deepEqual({
    reason: skipped.reason, waited: skipped.waitedMilliseconds, remaining: skipped.remainingRetryBudgetMilliseconds,
    required: skipped.requiredDelayMilliseconds,
  }, { reason: "retry_budget_exceeded", waited: 60_000, remaining: 0, required: 3000 });
});

test("RPC diagnostics retain only recognized or unspecified provider hints through retry and exhaustion", async (t) => {
  const cases = [
    [-32005, "block range is too wide", "block_range_limit"],
    [-32005, "logs matched by query exceeds limit of 10", "log_result_limit"],
    [-32005, "too many requests", "request_rate_or_quota"],
    [-32005, "rate limit exceeded", "request_rate_or_quota"],
    [-32005, "rate limit not exceeded; reason unknown", "limit_unspecified"],
    [-32005, "not rate limited", "limit_unspecified"],
    [-32005, "a previous request reported rate limit exceeded; the current request is not rate limited", "limit_unspecified"],
    [-32005, "rate limit not exceeded; rate limit reached", "limit_unspecified"],
    [-32005, "block range is too wide and rate limit exceeded", "limit_unspecified"],
    [-32002, "historical state is not available", "historical_data_unavailable"],
    [-32002, "historical state is not available; request has not timed out", "historical_data_unavailable"],
    [-32002, "request timed out", "request_timeout"],
    [-32002, "request has not timed out", "resource_unspecified"],
    [-32002, "node is not syncing; node is syncing", "resource_unspecified"],
    [-32002, "temporarily unavailable", "resource_unspecified"],
  ];
  for (const [code, message, hint] of cases) {
    await t.test(hint, async (t) => {
      const events = captureDiagnostics(t);
      const secret = "private-response-not-an-error";
      const requestedBlock = 987654321n;
      let requests = 0;
      const client = new RpcClient(clientOptions({
        url: "https://rpc.example/?token=private-url-key",
        maximumRpcRetryDelayMilliseconds: 1000,
        fetchImplementation: async (_url, { body }) => {
          requests += 1;
          return Response.json({
            jsonrpc: "2.0", id: JSON.parse(body).id, error: { code, message: `${message}: ${secret} ${requestedBlock}` },
          });
        },
      }));
      await assert.rejects(code === -32005 ? client.getLogs(logRequest) : client.getBlock(requestedBlock), {
        reason: "rpc_error", rpcCode: code,
      });
      assert.equal(requests, 2);
      const results = events.filter(({ event }) => event === "rpc_request_retried" || event === "rpc_request_skipped");
      assert.equal(results.length, 2);
      assert.ok(results.every(({ rpcCode, rpcErrorHint, blockSelector }) => (
        rpcCode === code && rpcErrorHint === hint && blockSelector === (code === -32002 ? "number" : undefined)
      )));
      assert.doesNotMatch(JSON.stringify(events), /private-response-not-an-error|987654321|private-url-key|rpc\.example/u);
    });
  }
});

test("only admitted read operations can create an RPC request", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      throw new Error("network must not be reached");
    },
  }));
  assert.equal("call" in client, false);
  assert.equal("batch" in client, false);
  await assert.rejects(client.verifyChain(0), /chain ID/);
  await assert.rejects(client.getBlock("latest"), /selector/);
  await assert.rejects(client.getBlock(-1n), /selector/);
  await assert.rejects(client.getBlockHeaders([blockExpectation(1)], 0, headerTimeRange), /batch size/);
  await assert.rejects(client.getBlockHeaders([
    { ...blockExpectation(1), hash: [blockExpectation(1).hash] },
  ], 1, headerTimeRange), /expectations/);
  await assert.rejects(client.getBlockHeaders([
    blockExpectation(1),
    blockExpectation(1),
  ], 2, headerTimeRange), /expectations/);
  await assert.rejects(client.getBlockHeaders(
    [blockExpectation(1)],
    1,
    { minimumTimestampSeconds: 100, maximumTimestampSeconds: 100 },
  ), /timestamp range/);
  await assert.rejects(client.getLogs({ ...logRequest, fromBlock: 3n, toBlock: 2n }), /block range/);
  await assert.rejects(client.getLogs({ ...logRequest, poolIds: ["not-a-pool-id"] }), /pool IDs/);
  await assert.rejects(client.getLogs({ ...logRequest, address: [logRequest.address] }), /log source/);
  await assert.rejects(client.getLogs({ ...logRequest, swapTopic: [logRequest.swapTopic] }), /log source/);
  await assert.rejects(client.getLogs({ ...logRequest, poolIds: [[logRequest.poolIds[0]]] }), /pool IDs/);
  assert.equal(attempts, 0);
});

test("RPC block data must be primitive canonical strings", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { ...rpcBlock(1), hash: [rpcBlock(1).hash] },
      }));
    },
  }));
  await assert.rejects(client.getBlock("finalized"), (error) => (
    error instanceof RpcResponseRejectedError
      && error.reason === "response_result_invalid"
      && error.rpcMethod === "eth_getBlockByNumber"
  ));
  assert.equal(attempts, 1);
});

test("RPC block timestamps must fit the canonical UTC representation", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { ...rpcBlock(1), timestamp: "0x1fffffffffffff" },
      }));
    },
  }));
  await assert.rejects(client.getBlock("finalized"), (error) => (
    error instanceof RpcResponseRejectedError
      && error.reason === "response_result_invalid"
      && error.rpcMethod === "eth_getBlockByNumber"
  ));
  assert.equal(attempts, 1);
});

test("RPC block identity remains bijective across separate reads", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      const request = attempts === 1 ? rpcBlock(1) : { ...rpcBlock(1), hash: rpcBlock(2).hash };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: attempts, result: request }));
    },
  }));
  await client.getBlock(1n);
  await assert.rejects(client.getBlock(1n), (error) => (
    error instanceof RpcResponseRejectedError
      && error.reason === "response_result_invalid"
      && error.rpcMethod === "eth_getBlockByNumber"
  ));
  assert.equal(attempts, 2);
});

test("the RPC client correlates batch IDs rather than response order", async () => {
  const fetchImplementation = async (_url, init) => {
    const requests = JSON.parse(init.body);
    return new Response(JSON.stringify([...requests].reverse().map((request) => ({
      jsonrpc: "2.0",
      id: request.id,
      result: rpcBlock(request.params[0]),
    }))));
  };
  const client = new RpcClient(clientOptions({ fetchImplementation }));
  const headers = await client.getBlockHeaders(
    [blockExpectation(1), blockExpectation(2)],
    100,
    headerTimeRange,
  );
  assert.deepEqual([...headers.values()], [admittedBlock(1), admittedBlock(2)]);
});

test("the RPC client stops reading beyond the response byte boundary", async () => {
  const client = new RpcClient(clientOptions({
    maximumResponseBytes: 16,
    fetchImplementation: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(100) })),
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcResponseRejectedError && error.reason === "response_too_large"
  ));
});

test("the RPC client limits the decoded stream rather than its encoded Content-Length", async () => {
  const limit = marketDataRpcLimits.maximumResponseBytes;
  const envelope = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] });
  const decoded = Buffer.from(envelope.padEnd(limit, " "));
  const compressedBytes = gzipSync(decoded, { level: 0 }).byteLength;
  assert.ok(compressedBytes > limit);
  const compressed = new RpcClient(clientOptions({
    maximumResponseBytes: limit,
    fetchImplementation: async () => new Response(decoded, {
      headers: { "content-encoding": "gzip", "content-length": String(compressedBytes) },
    }),
  }));
  assert.deepEqual(await compressed.getLogs(logRequest), []);

  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(decoded);
      controller.enqueue(Buffer.from(" "));
    },
    cancel() {
      cancelled = true;
    },
  });
  const oversized = new RpcClient(clientOptions({
    maximumResponseBytes: limit,
    fetchImplementation: async () => new Response(body),
  }));
  await assert.rejects(oversized.getLogs(logRequest), { reason: "response_too_large" });
  assert.equal(cancelled, true);
});

test("the RPC transport uses the configured HTTPS URL with redirects disabled", async () => {
  const requests = [];
  const client = new RpcClient(clientOptions({
    fetchImplementation: async (url, options) => {
      requests.push({ url, redirect: options.redirect });
      return Response.json({ jsonrpc: "2.0", id: 1, result: rpcBlock(1) });
    },
  }));
  assert.deepEqual(await client.getBlock("finalized"), admittedBlock(1));
  assert.deepEqual(requests, [{ url: "https://rpc.example/", redirect: "error" }]);
});

test("the RPC client retries a 429 with the same request and honors Retry-After", async () => {
  const bodies = [];
  const waits = [];
  let attempts = 0;
  let now = 10_000;
  const client = new RpcClient(clientOptions({
    requestDelayMilliseconds: 1500,
    fetchImplementation: async (_url, init) => {
      bodies.push(init.body);
      attempts += 1;
      if (attempts === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "2" } });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
    },
    sleepImplementation: async (milliseconds) => { waits.push(milliseconds); now += milliseconds; },
    utcNowImplementation: () => now,
    elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
  }));
  await client.verifyChain(0x1237);
  assert.equal(attempts, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.deepEqual(waits, [2000]);
});

test("the RPC client retries bounded transport failures", async () => {
  let attempts = 0;
  const waits = [];
  const client = new RpcClient(clientOptions({
    url: "https://rpc.example/secret-token",
    fetchImplementation: async () => {
      attempts += 1;
      if (attempts < 3) throw new TypeError("network unavailable for https://rpc.example/secret-token");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
    },
    sleepImplementation: async (milliseconds) => { waits.push(milliseconds); },
    utcNowImplementation: () => 10_000,
  }));
  await client.verifyChain(0x1237);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test("RPC failures do not expose endpoint or untrusted provider text", async () => {
  const endpointToken = "private-endpoint-token";
  const transport = new RpcClient(clientOptions({
    url: `https://rpc.example/${endpointToken}`,
    maximumRpcAttempts: 1,
    fetchImplementation: async () => { throw new TypeError(`failed ${endpointToken}`); },
  }));
  await assert.rejects(transport.verifyChain(0x1237), (error) => {
    assert.ok(error instanceof RpcEndpointUnavailableError);
    assert.equal(error.message, "RPC endpoint is unavailable.");
    assert.equal(error.reason, "transport_unavailable");
    assert.equal(error.rpcMethod, "eth_chainId");
    assert.doesNotMatch(error.message, new RegExp(endpointToken));
    return true;
  });
  assert.doesNotMatch(JSON.stringify(transport), new RegExp(endpointToken));

  let providerAttempts = 0;
  const provider = new RpcClient(clientOptions({
    maximumRpcAttempts: 1,
    fetchImplementation: async () => {
      providerAttempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: `provider echoed ${endpointToken}`, data: endpointToken },
      }));
    },
  }));
  await assert.rejects(provider.verifyChain(0x1237), (error) => {
    assert.ok(error instanceof RpcResponseRejectedError);
    assert.equal(error.reason, "rpc_error");
    assert.equal(error.rpcCode, -32602);
    assert.equal(error.rpcMethod, "eth_chainId");
    assert.equal(error.message, "RPC response was rejected.");
    assert.doesNotMatch(error.message, new RegExp(endpointToken));
    assert.doesNotMatch(JSON.stringify(error), new RegExp(endpointToken));
    return true;
  });
  assert.equal(providerAttempts, 1);
});

test("the RPC client does not retry a non-transient HTTP failure", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response("bad request", { status: 400 });
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcResponseRejectedError
      && error.reason === "http_rejected"
      && error.httpStatus === 400
  ));
  assert.equal(attempts, 1);
});

test("endpoint access denial skips local retries without exposing provider text", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response("credential details", { status: 403 });
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => {
    assert.ok(error instanceof RpcEndpointUnavailableError);
    assert.equal(error.message, "RPC endpoint is unavailable.");
    assert.equal(error.reason, "access_denied");
    assert.equal(error.rpcMethod, "eth_chainId");
    assert.equal(error.httpStatus, 403);
    return true;
  });
  assert.equal(attempts, 1);
});

test("an endpoint without a required RPC capability skips local retries", async () => {
  for (const code of [-32601, -32004, -32006]) {
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async () => {
        attempts += 1;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code, message: "provider capability details" },
        }));
      },
    }));
    await assert.rejects(client.verifyChain(0x1237), (error) => error instanceof RpcEndpointUnavailableError);
    assert.equal(attempts, 1);
  }
});

test("pruned history makes only historical data reads immediately unavailable", async () => {
  for (const readHistoricalData of [
    (client) => client.getBlock(1n),
    (client) => client.getLogs(logRequest),
  ]) {
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async () => {
        attempts += 1;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: 4444, message: "pruned history details" },
        }));
      },
    }));
    await assert.rejects(readHistoricalData(client), (error) => error instanceof RpcEndpointUnavailableError);
    assert.equal(attempts, 1);
  }

  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: 4444, message: "pruned history details" },
      }));
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcResponseRejectedError
      && error.reason === "rpc_error"
      && error.rpcCode === 4444
      && error.rpcMethod === "eth_chainId"
  ));
  assert.equal(attempts, 1);
});

test("the RPC client bounds repeated transient failures", async () => {
  let attempts = 0;
  const waits = [];
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response("unavailable", { status: 503 });
    },
    sleepImplementation: async (milliseconds) => { waits.push(milliseconds); },
    utcNowImplementation: () => 10_000,
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => {
    assert.ok(error instanceof RpcEndpointUnavailableError);
    assert.equal(error.reason, "http_unavailable");
    assert.equal(error.rpcMethod, "eth_chainId");
    assert.equal(error.httpStatus, 503);
    return true;
  });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test("backoff and Retry-After share one retry budget for each RPC request", async () => {
  const scenarios = [
    {
      async respond(_attempt, id) {
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "unavailable" } });
      },
      calls: 6,
      waits: [1500, 3000, 6000, 12000, 24000],
    },
    {
      async respond() {
        return new Response(null, { status: 429, headers: { "retry-after": "60" } });
      },
      calls: 2,
      waits: [60000],
      cooldown: 60_000,
    },
    {
      async respond(attempt, id) {
        if (attempt === 1) throw new TypeError("offline");
        if (attempt === 2) return new Response(null, { status: 429, headers: { "retry-after": "54" } });
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "unavailable" } });
      },
      calls: 3,
      waits: [1500, 54000],
    },
  ];
  for (const { respond, calls, waits, cooldown } of scenarios) {
    let now = 100000;
    const actualWaits = [];
    const requests = [];
    let nextRequestAttempts = 0;
    const client = new RpcClient(clientOptions({
      ...marketDataRpcLimits,
      utcNowImplementation: () => now,
      elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
      sleepImplementation: async (milliseconds) => {
        actualWaits.push(milliseconds);
        now += milliseconds;
      },
      fetchImplementation: async (_url, { body }) => {
        const { id } = JSON.parse(body);
        if (id === 1) {
          requests.push(body);
          return respond(requests.length, id);
        }
        nextRequestAttempts += 1;
        if (nextRequestAttempts === 1) {
          return new Response(null, { status: 429, headers: { "retry-after": "60" } });
        }
        return Response.json({ jsonrpc: "2.0", id, result: [] });
      },
    }));
    await assert.rejects(client.getLogs(logRequest), RpcEndpointUnavailableError);
    assert.equal(requests.length, calls);
    assert.equal(new Set(requests).size, 1);
    assert.deepEqual(actualWaits, waits);
    if (cooldown !== undefined) {
      now += cooldown - 1;
      await assert.rejects(client.verifyChain(4663), { reason: "http_unavailable", httpStatus: 429, rpcMethod: "eth_chainId" });
      assert.equal(nextRequestAttempts, 0);
      assert.deepEqual(actualWaits, waits);
      now += 1;
    } else {
      now += marketDataRpcLimits.requestDelayMilliseconds;
    }
    assert.deepEqual(await client.getLogs(logRequest), []);
    assert.equal(nextRequestAttempts, 2);
    assert.deepEqual(actualWaits, [...waits, 60000]);
  }
});

test("Retry-After is honored even when its duration cannot be stored in milliseconds", async (t) => {
  const cases = [
    { header: "60", wait: 60000 },
    { header: "61", wait: null },
    { header: "9007199254741", wait: null },
    { header: undefined, wait: 1500 },
    { header: "not a date", wait: 1500 },
  ];
  for (const { header, wait } of cases) {
    await t.test(header ?? "no header", async () => {
      let now = 100000;
      const requests = [];
      const waits = [];
      const client = new RpcClient(clientOptions({
        ...marketDataRpcLimits,
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        sleepImplementation: async (milliseconds) => {
          waits.push(milliseconds);
          now += milliseconds;
        },
        fetchImplementation: async (_url, { body }) => {
          requests.push(body);
          if (requests.length === 1) {
            const headers = header === undefined ? {} : { "retry-after": header };
            return new Response(null, { status: 429, headers });
          }
          return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: [] });
        },
      }));
      if (wait === null) {
        await assert.rejects(client.getLogs(logRequest), (error) => (
          error instanceof RpcEndpointUnavailableError && error.reason === "http_unavailable" && error.httpStatus === 429
        ));
        assert.equal(requests.length, 1);
        assert.deepEqual(waits, []);
      } else {
        assert.deepEqual(await client.getLogs(logRequest), []);
        assert.equal(requests.length, 2);
        assert.equal(requests[0], requests[1]);
        assert.deepEqual(waits, [wait]);
      }
    });
  }
});

test("Retry-After on the last attempt excludes later RPC methods until the exact deadline", async (t) => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const until = start + 120_000;
  const cases = [{ header: "120" }, { header: new Date(until).toUTCString() }, { header: "9007199254741", stillBlocked: true }];
  for (const { header, stillBlocked } of cases) {
    await t.test(header, async (t) => {
      const events = captureDiagnostics(t);
      let now = start;
      const sent = [];
      const controller = new AbortController();
      const client = new RpcClient(clientOptions({
        maximumRpcAttempts: 1,
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        signal: controller.signal,
        sleepImplementation: async () => assert.fail("A fresh request must skip a cooling endpoint."),
        fetchImplementation: async (_url, { body }) => {
          const { id, method } = JSON.parse(body);
          sent.push([method, now]);
          if (sent.length === 1) return new Response(null, { status: 503, headers: { "retry-after": header } });
          return Response.json({ jsonrpc: "2.0", id, result: "0x1237" });
        },
      }));

      await assert.rejects(client.getLogs(logRequest), { reason: "http_unavailable", httpStatus: 503 });
      const received = events.find(({ event }) => event === "rpc_http_failure");
      assert.equal(received.retryAfterMilliseconds, stillBlocked ? undefined : 120_000);
      if (received.retryAfterKind === "http_date") assert.ok(!JSON.stringify(events).includes(header));
      now = until - 1;
      await assert.rejects(client.verifyChain(4663), { reason: "http_unavailable", httpStatus: 503, rpcMethod: "eth_chainId" });
      assert.deepEqual(sent, [["eth_getLogs", start]]);
      assert.deepEqual(events.filter(({ event }) => event === "rpc_request_skipped")
        .map(({ rpcMethod, attempt, reason }) => ({ rpcMethod, attempt, reason })), [
        { rpcMethod: "eth_getLogs", attempt: 2, reason: "retry_attempts_exhausted" },
        { rpcMethod: "eth_chainId", attempt: 1, reason: "retry_deadline_pending" },
      ]);

      now = until;
      if (stillBlocked) {
        await assert.rejects(client.verifyChain(4663), { reason: "http_unavailable", httpStatus: 503 });
        controller.abort();
        await assert.rejects(client.verifyChain(4663), { name: "AbortError" });
        assert.deepEqual(sent, [["eth_getLogs", start]]);
      } else {
        await client.verifyChain(4663);
        assert.deepEqual(sent, [["eth_getLogs", start], ["eth_chainId", until]]);
      }
    });
  }
});

test("RPC delay and UTC date retain their own clocks at dispatch", async (t) => {
  const target = Date.parse("2026-12-01T12:01:00Z");
  const cases = [
    { latency: 0, shift: 1_000, header: "60", expected: 60_000 },
    { latency: 0, shift: -1_000, header: "60", expected: 60_000 },
    { latency: 0, shift: -1_000, duringWait: true, header: "60", expected: 60_000 },
    { latency: 61_000, shift: 1_000, header: new Date(target).toUTCString(), expected: 60_000 },
    { latency: -500, shift: -3_000, header: new Date(target).toUTCString(), expected: 2_500 },
  ];
  for (const { latency, shift, duringWait = false, header, expected } of cases) {
    await t.test(`${header}, UTC adjustment ${shift} ${duringWait ? "during wait" : "on receipt"}`, async () => {
      let elapsed = 0;
      let utc = target - latency;
      const sent = [];
      const client = new RpcClient(clientOptions({
        ...marketDataRpcLimits,
        utcNowImplementation: () => utc,
        elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
        sleepImplementation: async (milliseconds) => {
          if (duringWait && elapsed === 0) utc += shift;
          elapsed += milliseconds;
          utc += milliseconds;
        },
        fetchImplementation: async (_url, { body }) => {
          sent.push(elapsed);
          if (sent.length === 1) {
            const responseBody = new ReadableStream({ cancel() { if (!duringWait) utc += shift; } });
            return new Response(responseBody, { status: 429, headers: { "retry-after": header } });
          }
          return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x1237" });
        },
      }));
      await client.verifyChain(0x1237);
      assert.deepEqual(sent, [0, expected]);
    });
  }
});

test("RPC minimum spacing uses elapsed time when UTC steps forward", async () => {
  let elapsed = 0;
  let utc = 10_000;
  const sent = [];
  const client = new RpcClient(clientOptions({
    ...marketDataRpcLimits,
    utcNowImplementation: () => utc,
    elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
    sleepImplementation: async (milliseconds) => { elapsed += milliseconds; },
    fetchImplementation: async (_url, { body }) => {
      sent.push(elapsed);
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x1237" });
    },
  }));
  await client.verifyChain(0x1237);
  utc += 2_000;
  await client.verifyChain(0x1237);
  assert.deepEqual(sent, [0, 1_500]);
});

test("RPC minimum spacing survives a slow retry diagnostic", async (t) => {
  let elapsed = 0;
  const sent = [];
  setDiagnosticSink((line) => {
    if (JSON.parse(line.slice("market_data_diagnostic ".length)).event === "rpc_request_retried") elapsed += 900;
  });
  t.after(() => setDiagnosticSink(null));
  const client = new RpcClient(clientOptions({
    ...marketDataRpcLimits,
    elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
    sleepImplementation: async (milliseconds) => { elapsed += milliseconds; },
    fetchImplementation: async (_url, { body }) => {
      sent.push(elapsed);
      if (sent.length === 1) return new Response(null, { status: 429 });
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x1237" });
    },
  }));
  await client.verifyChain(0x1237);
  await client.verifyChain(0x1237);
  assert.deepEqual(sent, [0, 1_500, 3_000]);
  assert.equal(diagnosticCounters().rpc_http_request_attempts, sent.length);
});

test("RPC checks an HTTP date at handoff even when UTC changes as waits complete", async () => {
  const start = Date.parse("2026-12-02T00:00:00Z");
  const deadline = start + 2_000;
  let elapsed = 0;
  let utcOffset = 0;
  let correctionScheduled = false;
  const sent = [];
  const client = new RpcClient(clientOptions({
    ...marketDataRpcLimits,
    elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
    utcNowImplementation: () => {
      const utc = start + elapsed + utcOffset;
      if (utc === deadline && !correctionScheduled) {
        correctionScheduled = true;
        // Let pending wait continuations run before correcting UTC.
        queueMicrotask(() => {
          queueMicrotask(() => {
            queueMicrotask(() => { utcOffset -= 1_000; });
          });
        });
      }
      return utc;
    },
    sleepImplementation: async (milliseconds) => { elapsed += milliseconds; },
    fetchImplementation: async (_url, { body }) => {
      sent.push(start + elapsed + utcOffset);
      if (sent.length === 1) {
        return new Response(null, { status: 429, headers: { "retry-after": new Date(deadline).toUTCString() } });
      }
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x1237" });
    },
  }));
  await client.verifyChain(0x1237);
  assert.equal(utcOffset, -1_000);
  assert.deepEqual(sent, [start, deadline]);
});

test("RPC records a retry after invoking a transport that throws synchronously", async (t) => {
  let handoffs = 0;
  const retryHandoffs = [];
  setDiagnosticSink((line) => {
    if (JSON.parse(line.slice("market_data_diagnostic ".length)).event !== "rpc_request_retried") return;
    retryHandoffs.push(handoffs);
    throw new Error("unavailable diagnostic sink");
  });
  t.after(() => setDiagnosticSink(null));
  const client = new RpcClient(clientOptions({
    maximumRpcAttempts: 2,
    fetchImplementation: () => {
      handoffs += 1;
      throw new TypeError("unavailable transport");
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), { reason: "transport_unavailable" });
  assert.deepEqual(retryHandoffs, [2]);
  assert.equal(diagnosticCounters().rpc_http_request_attempts, 2);
  assert.equal(diagnosticCounters().rpc_request_item_attempts, 2);
});

test("all server-side HTTP failures receive the configured retries", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    maximumRpcAttempts: 2,
    fetchImplementation: async () => {
      attempts += 1;
      return new Response("upstream timed out", { status: 524 });
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => error instanceof RpcEndpointUnavailableError);
  assert.equal(attempts, 2);
});

test("validated read server errors retry the identical admitted request", async () => {
  for (const code of [-32099, -32007, -32000]) {
    const bodies = [];
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async (_url, init) => {
        bodies.push(init.body);
        attempts += 1;
        if (attempts < 3) {
          return new Response(JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code, message: "provider server details must remain private" },
          }));
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
      },
      sleepImplementation: async () => {},
      utcNowImplementation: () => 10_000,
    }));
    await client.verifyChain(0x1237);
    assert.equal(attempts, 3);
    assert.equal(new Set(bodies).size, 1);
  }

  let exhaustedAttempts = 0;
  const exhausted = new RpcClient(clientOptions({
    maximumRpcAttempts: 2,
    fetchImplementation: async () => {
      exhaustedAttempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "provider server details must remain private" },
      }));
    },
    sleepImplementation: async () => {},
  }));
  await assert.rejects(
    exhausted.getLogs(logRequest),
    (error) => (
      error instanceof RpcEndpointUnavailableError
        && error.reason === "rpc_error"
        && error.rpcCode === -32000
        && error.rpcMethod === "eth_getLogs"
    ),
  );
  assert.equal(exhaustedAttempts, 2);
});

test("an explicit RPC log result limit rejects the first request for capacity", async () => {
  for (const limit of [10_000, 25]) {
    let attempts = 0;
    const message = `logs matched by query exceeds limit of ${limit}`;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async (_url, { body }) => {
        attempts += 1;
        const { id } = JSON.parse(body);
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message, data: "provider details" },
        });
      },
    }));

    await assert.rejects(client.getLogs(logRequest), (error) => {
      assert.equal(attempts, 1);
      assert.ok(error instanceof RpcResponseRejectedError);
      assert.equal(error.reason, "log_result_limit_exceeded");
      assert.equal(error.rpcMethod, "eth_getLogs");
      assert.doesNotMatch(error.message, /logs matched|provider details/);
      return true;
    });
  }
});

test("RPC log result limits require the admitted method, error, and envelope", async (t) => {
  const limitMessage = "logs matched by query exceeds limit of 10000";
  const scenarios = [
    { name: "ordinary same-code error", message: "backend unavailable", reason: "rpc_error", attempts: 3 },
    { name: "different code", code: -32005, reason: "rpc_error", attempts: 3 },
    { name: "limit followed by additional text", message: `${limitMessage}: backend unavailable`, reason: "rpc_error", attempts: 3 },
    { name: "zero limit", message: "logs matched by query exceeds limit of 0", reason: "rpc_error", attempts: 3 },
    { name: "different method", method: "eth_chainId", reason: "rpc_error", attempts: 3 },
    { name: "wrong response ID", idOffset: 1, reason: "response_envelope_invalid", attempts: 1 },
    { name: "unexpected successful HTTP status", status: 201, reason: "rpc_error", attempts: 3 },
    { name: "HTTP rate limit", status: 429, headers: { "retry-after": "120" }, reason: "http_unavailable", attempts: 1 },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const bodies = [];
      const client = new RpcClient(clientOptions({
        fetchImplementation: async (_url, { body }) => {
          bodies.push(body);
          const { id } = JSON.parse(body);
          return Response.json({
            jsonrpc: "2.0",
            id: id + (scenario.idOffset ?? 0),
            error: { code: scenario.code ?? -32000, message: scenario.message ?? limitMessage },
          }, { status: scenario.status ?? 200, headers: scenario.headers });
        },
      }));
      const method = scenario.method ?? "eth_getLogs";
      const response = method === "eth_getLogs" ? client.getLogs(logRequest) : client.verifyChain(0x1237);
      await assert.rejects(response, { reason: scenario.reason, rpcMethod: method });
      assert.equal(bodies.length, scenario.attempts);
      assert.equal(new Set(bodies).size, 1);
    });
  }
});

test("invalid request, invalid parameters, and transaction rejection remain fatal", async () => {
  for (const code of [-32600, -32602, -32003]) {
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async () => {
        attempts += 1;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code, message: "untrusted invalid-input details" },
        }));
      },
      sleepImplementation: async () => {},
    }));
    await assert.rejects(client.getLogs(logRequest), (error) => (
      error instanceof RpcResponseRejectedError
        && error.reason === "rpc_error"
        && error.rpcCode === code
        && error.rpcMethod === "eth_getLogs"
    ));
    assert.equal(attempts, 1);
  }
});

test("a missing required block is retried by the endpoint before it is validated", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: attempts === 1 ? null : rpcBlock(1),
      }));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  assert.equal((await client.getBlock("finalized")).number, 1n);
  assert.equal(attempts, 2);
});

test("an endpoint that temporarily lacks the required block receives bounded retries", async () => {
  const bodies = [];
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async (_url, init) => {
      bodies.push(init.body);
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -39001, message: "unknown block details" },
        }));
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: rpcBlock(1) }));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  assert.equal((await client.getBlock("finalized")).number, 1n);
  assert.equal(attempts, 2);
  assert.equal(bodies[0], bodies[1]);
});

test("a batch retries as one request and never returns partial success", async () => {
  const bodies = [];
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async (_url, init) => {
      bodies.push(init.body);
      attempts += 1;
      const requests = JSON.parse(init.body);
      if (attempts === 1) {
        return new Response(JSON.stringify([
          { jsonrpc: "2.0", id: requests[0].id, result: rpcBlock(1) },
          { jsonrpc: "2.0", id: requests[1].id, error: { code: -32002, message: "resource unavailable" } },
        ]));
      }
      return new Response(JSON.stringify(requests.map((request) => ({
        jsonrpc: "2.0",
        id: request.id,
        result: rpcBlock(request.params[0]),
      }))));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  const headers = await client.getBlockHeaders(
    [blockExpectation(1), blockExpectation(2)],
    100,
    headerTimeRange,
  );
  assert.deepEqual([...headers.values()], [admittedBlock(1), admittedBlock(2)]);
  assert.equal(attempts, 2);
  assert.equal(bodies[0], bodies[1]);
});

test("fatal batch errors take precedence over availability errors", async () => {
  for (const availabilityCode of [-32002, -32601]) {
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async (_url, init) => {
        attempts += 1;
        const requests = JSON.parse(init.body);
        return new Response(JSON.stringify([
          { jsonrpc: "2.0", id: requests[0].id, error: { code: availabilityCode, message: "availability details" } },
          { jsonrpc: "2.0", id: requests[1].id, result: rpcBlock(3) },
        ]));
      },
      sleepImplementation: async () => {},
    }));
    await assert.rejects(client.getBlockHeaders(
      [blockExpectation(1), blockExpectation(2)],
      100,
      headerTimeRange,
    ), (error) => (
      error instanceof RpcResponseRejectedError
        && error.reason === "response_result_invalid"
        && error.rpcMethod === "eth_getBlockByNumber"
    ));
    assert.equal(attempts, 1);
  }
});

test("block timestamps cannot decrease across separate reads in reverse block order", async () => {
  for (const timestamp of [103, 104]) {
    const client = new RpcClient(clientOptions({
      fetchImplementation: async (_url, { body }) => {
        const request = JSON.parse(body);
        const reply = ({ id, params }) => ({
          jsonrpc: "2.0",
          id,
          result: params[0] === "0x1" ? { ...rpcBlock(1), timestamp: `0x${timestamp.toString(16)}` } : rpcBlock(3),
        });
        return Response.json(Array.isArray(request) ? request.map(reply) : reply(request));
      },
      sleepImplementation: async () => {},
    }));
    assert.equal((await client.getBlock(3n)).timestampSeconds, 103);
    const earlier = client.getBlockHeaders([blockExpectation(1)], 100, headerTimeRange);
    if (timestamp === 103) assert.equal((await earlier).get("1").timestampSeconds, 103);
    else await assert.rejects(earlier, { reason: "response_result_invalid", rpcMethod: "eth_getBlockByNumber" });
  }
});

test("contradictory timestamps in successful batch entries take precedence over availability", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async (_url, { body }) => {
      attempts += 1;
      const [first, second, missing] = JSON.parse(body);
      return Response.json([
        { jsonrpc: "2.0", id: missing.id, error: { code: -32002, message: "Unavailable history" } },
        { jsonrpc: "2.0", id: second.id, result: rpcBlock(2) },
        { jsonrpc: "2.0", id: first.id, result: { ...rpcBlock(1), timestamp: rpcBlock(3).timestamp } },
      ]);
    },
    sleepImplementation: async () => {},
  }));
  await assert.rejects(client.getBlockHeaders(
    [blockExpectation(1), blockExpectation(2), blockExpectation(3)],
    100,
    headerTimeRange,
  ), { reason: "response_result_invalid", rpcMethod: "eth_getBlockByNumber" });
  assert.equal(attempts, 1);
});

test("batch header identity and time validation precede sibling availability", async () => {
  for (const malformed of [
    { ...rpcBlock(2), hash: `0x${"f".repeat(64)}` },
    { ...rpcBlock(2), timestamp: "0x2710" },
  ]) {
    let attempts = 0;
    const client = new RpcClient(clientOptions({
      fetchImplementation: async (_url, init) => {
        attempts += 1;
        const requests = JSON.parse(init.body);
        return new Response(JSON.stringify([
          { jsonrpc: "2.0", id: requests[0].id, error: { code: -32002, message: "availability details" } },
          { jsonrpc: "2.0", id: requests[1].id, result: malformed },
        ]));
      },
      sleepImplementation: async () => {},
    }));
    await assert.rejects(client.getBlockHeaders(
      [blockExpectation(1), blockExpectation(2)],
      100,
      headerTimeRange,
    ), (error) => (
      error instanceof RpcResponseRejectedError
        && error.reason === "response_result_invalid"
        && error.rpcMethod === "eth_getBlockByNumber"
    ));
    assert.equal(attempts, 1);
  }
});

test("repeated JSON-RPC resource-not-found errors exhaust to the endpoint availability signal", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32001, message: "missing resource with provider details" },
      }));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => {
    assert.ok(error instanceof RpcEndpointUnavailableError);
    assert.equal(error.message, "RPC endpoint is unavailable.");
    assert.equal(error.reason, "rpc_error");
    assert.equal(error.rpcMethod, "eth_chainId");
    assert.equal(error.rpcCode, -32001);
    return true;
  });
  assert.equal(attempts, 3);
});

test("JSON-RPC internal errors receive the configured retries", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    maximumRpcAttempts: 2,
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: "provider internal details" },
      }));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcEndpointUnavailableError
      && error.reason === "rpc_error"
      && error.rpcMethod === "eth_chainId"
      && error.rpcCode === -32603
  ));
  assert.equal(attempts, 2);
});

test("an oversized 429 is retried without validating its body", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    maximumResponseBytes: 64,
    fetchImplementation: async () => {
      attempts += 1;
      if (attempts === 1) return new Response("x".repeat(1000), { status: 429 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
    },
    sleepImplementation: async () => {},
    utcNowImplementation: () => 10_000,
  }));
  await client.verifyChain(0x1237);
  assert.equal(attempts, 2);
});

test("malformed success responses remain fatal and are not retried", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: "0x1237",
        error: { code: -32005, message: "limit" },
      }));
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcResponseRejectedError && error.reason === "response_envelope_invalid"
  ));
  assert.equal(attempts, 1);
});

test("invalid UTF-8 RPC bytes remain fatal and are not replaced during JSON decoding", async () => {
  let attempts = 0;
  const client = new RpcClient(clientOptions({
    fetchImplementation: async () => {
      attempts += 1;
      return new Response(Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    },
  }));
  await assert.rejects(client.verifyChain(0x1237), (error) => (
    error instanceof RpcResponseRejectedError && error.reason === "response_not_json"
  ));
  assert.equal(attempts, 1);
});
