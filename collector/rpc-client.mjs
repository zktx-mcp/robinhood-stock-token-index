import { hrtime } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { countDiagnostic, emitDiagnostic } from "./diagnostics.mjs";
import { nanosecondsPerMillisecond, parseRetryAfter, remainingRetryNanoseconds, roundUpToMilliseconds } from "./http-retry-after.mjs";
import { isCanonicalAddress, isCanonicalBytes32 } from "./hex-data.mjs";
import { isCanonicalHexQuantity, parseHexQuantity, safeHexQuantityNumber } from "./hex-quantity.mjs";
import {
  validateRpcUrl,
  maximumRpcBatchSize,
  rpcMethods,
  RpcEndpointUnavailableError,
  RpcResponseRejectedError,
} from "./rpc-endpoint.mjs";
import { validateUnixTimestampSeconds } from "./utc-time.mjs";

const accessDeniedHttpStatuses = new Set([401, 403]);
const immediateUnavailableRpcErrorCodes = new Set([-32601, -32004, -32006]);
const historicalDataRpcMethods = new Set([
  rpcMethods.getBlockByNumber,
  rpcMethods.getLogs,
]);
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const retryableValidatedReadRpcErrorCodes = new Set([-32603, -32000, -32001, -32002, -32005]);
const rpcErrorNegation = /(?<![\w-])(?:no|not|never|without|cannot|[a-z]+n['’]t)(?![\w-])/giu;
const rpcErrorHints = new Map([
  [-32005, {
    unknown: "limit_unspecified",
    patterns: [
      ["block_range_limit", /\b(?:block range (?:is )?(?:too (?:wide|large)|exceeds)|max(?:imum)? (?:allowed )?block range)\b/iu],
      ["log_result_limit", /\b(?:logs matched by query exceeds limit|too many (?:logs|results)|log (?:count|result) limit exceeded|query returned more than [0-9]+ (?:logs|results))\b/iu],
      ["request_rate_or_quota", /\b(?:rate limited|rate limit (?:exceeded|reached)|too many requests|(?:request|compute unit|daily|monthly) quota (?:exceeded|reached))\b/iu],
    ],
  }],
  [-32002, {
    unknown: "resource_unspecified",
    patterns: [
      ["historical_data_unavailable", /\b(?:missing trie node|(?:historical|archive) (?:state|data) (?:is )?(?:unavailable|not available|pruned)|(?:state|history|data) (?:is |has been )?pruned)\b/iu],
      ["block_unavailable", /\b(?:block (?:not found|unavailable|not available)|unknown block|header not found)\b/iu],
      ["node_syncing", /\b(?:node|provider|server) (?:is )?(?:still )?syncing\b/iu],
      ["request_timeout", /\b(?:timed out|timeout)\b/iu],
    ],
  }],
]);

function rpcErrorHint(code, message) {
  const rules = rpcErrorHints.get(code);
  if (rules === undefined) return undefined;
  // Only fixed labels leave this boundary. A hint never changes the RPC disposition.
  const clauses = message.slice(0, 512).match(/[^.!?;:\r\n]+[.!?]?/gu) ?? [];
  const hints = new Set();
  const uncertain = new Set();
  for (const clause of clauses) {
    const stripped = clause.replace(rpcErrorNegation, "");
    const negatedPhrase = stripped === clause ? undefined : stripped.replace(/\s+/gu, " ");
    for (const [hint, pattern] of rules.patterns) {
      const match = pattern.exec(clause);
      if (match === null) {
        // A denial inside the phrase can hide an otherwise recognized signal.
        if (negatedPhrase !== undefined && pattern.test(negatedPhrase)) uncertain.add(hint);
        continue;
      }
      // A phrase such as "state not available" describes an error directly.
      const surrounding = `${clause.slice(0, match.index)} ${clause.slice(match.index + match[0].length)}`;
      if (clause.endsWith("?") || surrounding !== surrounding.replace(rpcErrorNegation, "")) {
        uncertain.add(hint);
      } else {
        hints.add(hint);
      }
    }
  }
  const [hint] = hints;
  return hints.size === 1 && !uncertain.has(hint) ? hint : rules.unknown;
}

function diagnosticMilliseconds(duration) {
  if (duration === undefined) return undefined;
  const milliseconds = roundUpToMilliseconds(duration);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function diagnosticRetryAfterMilliseconds(deadline, receivedAt, utcNow) {
  if (deadline === undefined) return undefined;
  try {
    return diagnosticMilliseconds(remainingRetryNanoseconds(deadline, () => receivedAt, utcNow));
  } catch {
    // Observation can fail independently of the deadline used for retry.
    return undefined;
  }
}

function responseRejected(reason, rpcMethod, facts = {}) {
  return new RpcResponseRejectedError(reason, { ...facts, rpcMethod });
}

function endpointFailure(reason, rpcMethod, facts = {}) {
  return Object.freeze({ reason, rpcMethod, ...facts });
}

function endpointUnavailable(failure) {
  return new RpcEndpointUnavailableError(failure.reason, failure);
}

function rpcErrorDisposition(rpcMethod, rpcCode) {
  if (immediateUnavailableRpcErrorCodes.has(rpcCode)) return "unavailable";
  if (rpcCode === 4444 && historicalDataRpcMethods.has(rpcMethod)) return "unavailable";
  if (retryableValidatedReadRpcErrorCodes.has(rpcCode) || (rpcCode >= -32099 && rpcCode <= -32007)) return "retryable";
  if (rpcMethod === rpcMethods.getBlockByNumber && rpcCode === -39001) return "retryable";
  return "rejected";
}

function exactBlock(candidate, rpcMethod) {
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw responseRejected("response_result_invalid", rpcMethod);
  }
  if (!isCanonicalBytes32(candidate.hash)) {
    throw responseRejected("response_result_invalid", rpcMethod);
  }
  let number;
  let timestampSeconds;
  try {
    number = parseHexQuantity(candidate.number, "block number");
    timestampSeconds = validateUnixTimestampSeconds(
      safeHexQuantityNumber(candidate.timestamp, "block timestamp"),
      "Block timestamp",
    );
  } catch {
    throw responseRejected("response_result_invalid", rpcMethod);
  }
  return Object.freeze({ hash: candidate.hash, number, timestampSeconds });
}

function validateAdmittedBlock(candidate, label) {
  if (
    candidate === null
    || typeof candidate !== "object"
    || Array.isArray(candidate)
    || JSON.stringify(Object.keys(candidate).sort()) !== JSON.stringify(["hash", "number", "timestampSeconds"])
    || typeof candidate.number !== "bigint"
    || candidate.number < 0n
    || !isCanonicalBytes32(candidate.hash)
  ) {
    throw new Error(`${label} is invalid.`);
  }
  validateUnixTimestampSeconds(candidate.timestampSeconds, `${label} timestamp`);
  return candidate;
}

function validateRpcResult(result, request) {
  if (request.method === rpcMethods.chainId) {
    try {
      parseHexQuantity(result, "chain ID");
    } catch {
      throw responseRejected("response_result_invalid", request.method);
    }
    return { result };
  }
  if (request.method === rpcMethods.getBlockByNumber) {
    if (result === null) {
      return {
        retryable: endpointFailure("required_resource_unavailable", request.method),
      };
    }
    const block = exactBlock(result, request.method);
    const selector = request.params?.[0];
    if (isCanonicalHexQuantity(selector) && block.number !== BigInt(selector)) {
      throw responseRejected("response_result_invalid", request.method);
    }
    if (
      request.expectedBlockHash !== undefined
      && (
        block.hash !== request.expectedBlockHash
        || block.timestampSeconds < request.minimumTimestampSeconds
        || block.timestampSeconds >= request.maximumTimestampSeconds
      )
    ) {
      throw responseRejected("response_result_invalid", request.method);
    }
    return { result: block };
  }
  if (request.method === rpcMethods.getLogs) {
    if (!Array.isArray(result)) throw responseRejected("response_result_invalid", request.method);
    return { result };
  }
  throw new Error("RPC response method is unsupported.");
}

function validateRpcEntry(entry, request, httpStatus) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) || entry.jsonrpc !== "2.0" || entry.id !== request.id) {
    throw responseRejected("response_envelope_invalid", request.method);
  }
  const hasResult = Object.hasOwn(entry, "result");
  const hasError = Object.hasOwn(entry, "error");
  if (hasResult === hasError) throw responseRejected("response_envelope_invalid", request.method);
  if (hasResult) return validateRpcResult(entry.result, request);
  if (entry.error === null || typeof entry.error !== "object" || Array.isArray(entry.error) || !Number.isSafeInteger(entry.error.code) || typeof entry.error.message !== "string") {
    throw responseRejected("response_envelope_invalid", request.method);
  }
  if (
    request.method === rpcMethods.getLogs
    && httpStatus === 200
    && entry.error.code === -32000
    && /^logs matched by query exceeds limit of [1-9][0-9]*$/u.test(entry.error.message)
  ) {
    throw responseRejected("log_result_limit_exceeded", request.method);
  }
  const disposition = rpcErrorDisposition(request.method, entry.error.code);
  const failure = endpointFailure("rpc_error", request.method, {
    rpcCode: entry.error.code,
    rpcErrorHint: rpcErrorHint(entry.error.code, entry.error.message),
  });
  if (disposition === "unavailable") return { unavailable: failure };
  if (disposition === "retryable") return { retryable: failure };
  throw responseRejected("rpc_error", request.method, { rpcCode: entry.error.code });
}

function validateRpcResponse(value, requests, batch, httpStatus) {
  const rpcMethod = requests[0].method;
  const entries = batch ? value : [value];
  if (!Array.isArray(entries) || entries.length !== requests.length) {
    throw responseRejected("response_envelope_invalid", rpcMethod);
  }
  const expectedIds = new Set(requests.map((request) => request.id));
  const byId = new Map();
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || !Number.isSafeInteger(entry.id) || !expectedIds.has(entry.id) || byId.has(entry.id)) {
      throw responseRejected("response_envelope_invalid", rpcMethod);
    }
    byId.set(entry.id, entry);
  }
  const results = [];
  let unavailable = null;
  let retryable = null;
  for (const request of requests) {
    const entry = byId.get(request.id);
    if (entry === undefined) throw responseRejected("response_envelope_invalid", rpcMethod);
    const validated = validateRpcEntry(entry, request, httpStatus);
    if (validated.unavailable !== undefined && unavailable === null) unavailable = validated.unavailable;
    if (validated.retryable !== undefined && retryable === null) retryable = validated.retryable;
    results.push(validated.result);
  }
  return { results, unavailable, retryable };
}

async function readBoundedResponse(response, maximumResponseBytes, rpcMethod) {
  if (response.body === null) return Buffer.alloc(0);
  const chunks = [];
  let byteLength = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maximumResponseBytes) {
        try {
          await reader.cancel();
        } catch {
          // The response-size boundary remains authoritative over stream cleanup.
        }
        throw responseRejected("response_too_large", rpcMethod);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, byteLength);
}

async function sleep(milliseconds, signal) {
  await delay(milliseconds, undefined, signal ? { signal } : undefined);
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // HTTP status remains authoritative over response-body cleanup.
  }
}

function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || status >= 500 && status <= 599;
}

function requestEnvelope({ jsonrpc, id, method, params }) {
  return { jsonrpc, id, method, params };
}

export class RpcClient {
  #blockByNumber = new Map();
  #blockNumberByHash = new Map();
  #blocksInNumberOrder = [];
  #id = 0;
  #lastRequestAt = null;
  #serverRetry = null;
  #url;
  #endpointIndex;

  constructor({
    url,
    endpointIndex,
    requestDelayMilliseconds,
    requestTimeoutMilliseconds,
    maximumResponseBytes,
    maximumRpcAttempts,
    maximumRpcRetryDelayMilliseconds,
    fetchImplementation = fetch,
    sleepImplementation = sleep,
    elapsedNowImplementation = hrtime.bigint,
    utcNowImplementation = Date.now,
    signal,
  }) {
    this.#url = validateRpcUrl(url);
    if (endpointIndex !== undefined && (!Number.isSafeInteger(endpointIndex) || endpointIndex < 0)) {
      throw new Error("RPC endpoint index is invalid.");
    }
    this.#endpointIndex = endpointIndex;
    for (const [label, value] of [
      ["request delay", requestDelayMilliseconds],
      ["request timeout", requestTimeoutMilliseconds],
      ["maximum response bytes", maximumResponseBytes],
      ["maximum RPC attempts", maximumRpcAttempts],
      ["maximum RPC retry delay", maximumRpcRetryDelayMilliseconds],
    ]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`RPC ${label} must be a positive safe integer.`);
    }
    this.requestDelayMilliseconds = requestDelayMilliseconds;
    this.requestTimeoutMilliseconds = requestTimeoutMilliseconds;
    this.maximumResponseBytes = maximumResponseBytes;
    this.maximumRpcAttempts = maximumRpcAttempts;
    this.maximumRpcRetryDelayMilliseconds = maximumRpcRetryDelayMilliseconds;
    this.fetch = fetchImplementation;
    this.sleep = sleepImplementation;
    this.elapsedNow = elapsedNowImplementation;
    this.utcNow = utcNowImplementation;
    this.signal = signal;
  }

  #backoff(attempt) {
    return Math.max(1000, this.requestDelayMilliseconds) * (2 ** (attempt - 1));
  }

  async #execute(requests, batch) {
    const rpcMethod = requests[0]?.method;
    if (rpcMethod === undefined || requests.some((request) => request.method !== rpcMethod)) {
      throw new Error("An RPC transport request must contain one method.");
    }
    const payload = batch ? requests.map(requestEnvelope) : requestEnvelope(requests[0]);
    const body = JSON.stringify(payload);
    const requestFacts = {
      endpointIndex: this.#endpointIndex, rpcMethod, requestType: batch ? "batch" : "single", itemCount: requests.length,
    };
    if (rpcMethod === rpcMethods.getBlockByNumber) {
      requestFacts.blockSelector = !batch && requests[0].params[0] === "finalized" ? "finalized" : "number";
    }
    const requestSpacing = BigInt(this.requestDelayMilliseconds) * nanosecondsPerMillisecond;
    let retryBudget = BigInt(this.maximumRpcRetryDelayMilliseconds) * nanosecondsPerMillisecond;
    let waitedForRetry = 0n;
    let lastFailure;
    const skipRequest = (attempt, failure, reason, requiredDelay) => {
      emitDiagnostic("rpc_request_skipped", {
        ...requestFacts, attempt, reason,
        rpcCode: failure.rpcCode, rpcErrorHint: failure.rpcErrorHint,
        waitedMilliseconds: diagnosticMilliseconds(waitedForRetry),
        remainingRetryBudgetMilliseconds: diagnosticMilliseconds(retryBudget),
        requiredDelayMilliseconds: diagnosticMilliseconds(requiredDelay),
      });
      throw endpointUnavailable(failure);
    };
    const requireNextAttempt = (attempt, failure) => {
      const nextAttempt = attempt + 1;
      if (attempt === this.maximumRpcAttempts) skipRequest(nextAttempt, failure, "retry_attempts_exhausted");
      lastFailure = failure;
      return nextAttempt;
    };
    const waitForRetry = async (attempt, failure, duration) => {
      if (duration > retryBudget) skipRequest(attempt, failure, "retry_budget_exceeded", duration);
      const started = this.elapsedNow();
      await this.sleep(roundUpToMilliseconds(duration), this.signal);
      this.signal?.throwIfAborted();
      const elapsed = this.elapsedNow() - started;
      waitedForRetry += elapsed;
      retryBudget -= elapsed < duration ? elapsed : duration;
    };
    const retry = async (attempt, failure) => {
      const nextAttempt = requireNextAttempt(attempt, failure);
      await waitForRetry(nextAttempt, failure, BigInt(this.#backoff(attempt)) * nanosecondsPerMillisecond);
    };
    for (let attempt = 1; attempt <= this.maximumRpcAttempts; attempt += 1) {
      while (true) {
        this.signal?.throwIfAborted();
        const serverWait = remainingRetryNanoseconds(this.#serverRetry?.deadline, this.elapsedNow, this.utcNow);
        if (serverWait > 0n) {
          const failure = endpointFailure("http_unavailable", rpcMethod, { httpStatus: this.#serverRetry.httpStatus });
          if (attempt === 1) skipRequest(attempt, failure, "retry_deadline_pending", serverWait);
          await waitForRetry(attempt, failure, serverWait);
          continue;
        }
        const spacingWait = this.#lastRequestAt === null ? 0n : this.#lastRequestAt + requestSpacing - this.elapsedNow();
        if (spacingWait <= 0n) break;
        await this.sleep(roundUpToMilliseconds(spacingWait), this.signal);
      }
      // Once ready, hand off the request in this turn before observing the attempt.
      this.signal?.throwIfAborted();
      let response;
      try {
        const timeout = AbortSignal.timeout(this.requestTimeoutMilliseconds);
        const options = {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body,
          signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
        };
        let pendingResponse;
        this.#lastRequestAt = this.elapsedNow();
        this.#serverRetry = null;
        try {
          pendingResponse = this.fetch(this.#url, options);
        } finally {
          countDiagnostic("rpc_http_request_attempts");
          countDiagnostic("rpc_request_item_attempts", requests.length);
          if (attempt > 1) emitDiagnostic("rpc_request_retried", {
            ...requestFacts, attempt,
            rpcCode: lastFailure?.rpcCode, rpcErrorHint: lastFailure?.rpcErrorHint,
            waitedMilliseconds: diagnosticMilliseconds(waitedForRetry),
          });
        }
        response = await pendingResponse;
      } catch (error) {
        this.signal?.throwIfAborted();
        await retry(attempt, endpointFailure("transport_unavailable", rpcMethod));
        continue;
      }
      if (!response.ok) {
        const retryable = isRetryableHttpStatus(response.status);
        const retryAfter = retryable ? response.headers?.get?.("retry-after") : undefined;
        const receivedAt = retryable ? this.elapsedNow() : undefined;
        const deadline = retryable ? parseRetryAfter(retryAfter, receivedAt) : undefined;
        if (deadline !== undefined) this.#serverRetry = { deadline, httpStatus: response.status };
        emitDiagnostic("rpc_http_failure", {
          ...requestFacts, attempt, httpStatus: response.status, hasRetryDeadline: deadline !== undefined,
          retryAfterKind: deadline === undefined ? undefined : deadline.elapsedUntil === undefined ? "http_date" : "delta",
          retryAfterMilliseconds: diagnosticRetryAfterMilliseconds(deadline, receivedAt, this.utcNow),
        });
        await cancelResponseBody(response);
        this.signal?.throwIfAborted();
        if (accessDeniedHttpStatuses.has(response.status)) {
          throw endpointUnavailable(endpointFailure("access_denied", rpcMethod, { httpStatus: response.status }));
        }
        if (!retryable) {
          throw responseRejected("http_rejected", rpcMethod, { httpStatus: response.status });
        }
        const failure = endpointFailure("http_unavailable", rpcMethod, { httpStatus: response.status });
        if (deadline === undefined) {
          await retry(attempt, failure);
        } else {
          requireNextAttempt(attempt, failure);
        }
        continue;
      }
      let bytes;
      try {
        bytes = await readBoundedResponse(response, this.maximumResponseBytes, rpcMethod);
      } catch (error) {
        this.signal?.throwIfAborted();
        if (error instanceof RpcResponseRejectedError) throw error;
        await retry(attempt, endpointFailure("transport_unavailable", rpcMethod));
        continue;
      }
      let value;
      try {
        value = JSON.parse(fatalUtf8Decoder.decode(bytes));
      } catch {
        throw responseRejected("response_not_json", rpcMethod);
      }
      const validated = validateRpcResponse(value, requests, batch, response.status);
      if (rpcMethod === rpcMethods.getBlockByNumber) {
        // Successful siblings can establish a contradiction even when the batch must be retried.
        for (const block of validated.results) {
          if (block !== undefined) this.#admitBlock(block);
        }
      }
      if (validated.unavailable !== null) throw endpointUnavailable(validated.unavailable);
      if (validated.retryable !== null) {
        await retry(attempt, validated.retryable);
        continue;
      }
      return validated.results;
    }
    throw new Error("RPC attempts were exhausted.");
  }

  async #call(method, params) {
    const id = ++this.#id;
    const [result] = await this.#execute([{ jsonrpc: "2.0", id, method, params }], false);
    return result;
  }

  async #batch(calls) {
    if (!Array.isArray(calls) || calls.length === 0 || calls.length > maximumRpcBatchSize) throw new Error("RPC batch size is invalid.");
    const requests = calls.map((call) => ({ ...call, jsonrpc: "2.0", id: ++this.#id }));
    return this.#execute(requests, true);
  }

  async verifyChain(numericChainId) {
    if (!Number.isSafeInteger(numericChainId) || numericChainId <= 0) throw new Error("RPC chain ID is invalid.");
    const observed = BigInt(await this.#call(rpcMethods.chainId, []));
    if (observed !== BigInt(numericChainId)) {
      throw responseRejected("chain_identity_mismatch", rpcMethods.chainId);
    }
  }

  #admitBlock(block) {
    const number = block.number.toString();
    const knownBlock = this.#blockByNumber.get(number);
    const knownNumber = this.#blockNumberByHash.get(block.hash);
    if (
      knownBlock !== undefined
        && (
          knownBlock.hash !== block.hash
          || knownBlock.timestampSeconds !== block.timestampSeconds
        )
      || knownNumber !== undefined && knownNumber !== number
    ) {
      throw responseRejected("response_result_invalid", rpcMethods.getBlockByNumber);
    }
    if (knownBlock !== undefined) return;

    const ordered = this.#blocksInNumberOrder;
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (ordered[middle].number < block.number) low = middle + 1;
      else high = middle;
    }
    const previous = ordered[low - 1];
    const next = ordered[low];
    if (
      previous !== undefined && previous.timestampSeconds > block.timestampSeconds
      || next !== undefined && next.timestampSeconds < block.timestampSeconds
    ) throw responseRejected("response_result_invalid", rpcMethods.getBlockByNumber);

    ordered.splice(low, 0, block);
    this.#blockByNumber.set(number, block);
    this.#blockNumberByHash.set(block.hash, number);
  }

  async getBlock(selector) {
    if (selector !== "finalized" && (typeof selector !== "bigint" || selector < 0n)) {
      throw new Error("RPC block selector is invalid.");
    }
    const encoded = typeof selector === "bigint" ? `0x${selector.toString(16)}` : selector;
    return this.#call(rpcMethods.getBlockByNumber, [encoded, false]);
  }

  async getBlockHeaders(expectations, batchSize, { minimumTimestampSeconds, maximumTimestampSeconds } = {}) {
    if (!Array.isArray(expectations) || expectations.length === 0) throw new Error("RPC block header expectations are invalid.");
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0 || batchSize > maximumRpcBatchSize) {
      throw new Error("RPC block header batch size is invalid.");
    }
    validateUnixTimestampSeconds(minimumTimestampSeconds, "RPC block header minimum timestamp");
    validateUnixTimestampSeconds(maximumTimestampSeconds, "RPC block header maximum timestamp");
    if (minimumTimestampSeconds >= maximumTimestampSeconds) throw new Error("RPC block header timestamp range is invalid.");
    const byNumber = new Map();
    for (const expectation of expectations) {
      if (
        expectation === null
        || typeof expectation !== "object"
        || Array.isArray(expectation)
        || JSON.stringify(Object.keys(expectation).sort()) !== JSON.stringify(["hash", "number"])
        || typeof expectation.number !== "bigint"
        || expectation.number < 0n
        || !isCanonicalBytes32(expectation.hash)
        || byNumber.has(expectation.number.toString())
      ) {
        throw new Error("RPC block header expectations are invalid.");
      }
      byNumber.set(expectation.number.toString(), expectation);
    }
    const ordered = [...byNumber.values()].sort((left, right) => (
      left.number < right.number ? -1 : left.number > right.number ? 1 : 0
    ));
    const output = new Map();
    for (let offset = 0; offset < ordered.length; offset += batchSize) {
      const part = ordered.slice(offset, offset + batchSize);
      const results = await this.#batch(part.map(({ number, hash }) => ({
        method: rpcMethods.getBlockByNumber,
        params: [`0x${number.toString(16)}`, false],
        expectedBlockHash: hash,
        minimumTimestampSeconds,
        maximumTimestampSeconds,
      })));
      for (let index = 0; index < part.length; index += 1) {
        output.set(part[index].number.toString(), results[index]);
      }
    }
    return output;
  }

  async getLogs({ address, poolIds, swapTopic, fromBlock, toBlock }) {
    if (!isCanonicalAddress(address) || !isCanonicalBytes32(swapTopic)) {
      throw new Error("RPC log source is invalid.");
    }
    if (!Array.isArray(poolIds) || poolIds.length === 0 || poolIds.some((value) => !isCanonicalBytes32(value)) || new Set(poolIds).size !== poolIds.length) {
      throw new Error("RPC log pool IDs are invalid.");
    }
    if (typeof fromBlock !== "bigint" || typeof toBlock !== "bigint" || fromBlock < 0n || fromBlock > toBlock) {
      throw new Error("RPC log block range is invalid.");
    }
    return this.#call(rpcMethods.getLogs, [{
      address,
      fromBlock: `0x${fromBlock.toString(16)}`,
      toBlock: `0x${toBlock.toString(16)}`,
      topics: [swapTopic, poolIds],
    }]);
  }

  async findFirstBlockAtOrAfterTimestamp(timestamp, minimumBlock, maximumBlock, {
    lowerBlockHeader,
    maximumBlockHeader,
    upperBlockHint,
    readBlock = (number) => this.getBlock(number),
  } = {}) {
    validateUnixTimestampSeconds(timestamp, "Block search timestamp");
    if (typeof minimumBlock !== "bigint" || typeof maximumBlock !== "bigint") {
      throw new Error("Block search bounds are invalid.");
    }
    let low = minimumBlock;
    let high = maximumBlock;
    if (low < 0n || low > high) throw new Error("Block search bounds are invalid.");
    if (upperBlockHint !== undefined && typeof upperBlockHint !== "bigint") {
      throw new Error("Block search hint is invalid.");
    }
    let upper = maximumBlockHeader === undefined
      ? await readBlock(high)
      : validateAdmittedBlock(maximumBlockHeader, "Block search upper-bound header");
    if (upper.number !== high) throw new Error("Block search header does not match its upper bound.");
    if (upper.timestampSeconds < timestamp) return high + 1n;

    let lower;
    if (lowerBlockHeader !== undefined) {
      lower = validateAdmittedBlock(lowerBlockHeader, "Block search lower-bound header");
      if (lower.number < low || lower.number >= high || lower.timestampSeconds >= timestamp) {
        throw new Error("Block search lower-bound header does not precede its target.");
      }
      low = lower.number + 1n;
    }

    let pruned;
    const probe = async (number) => {
      try {
        const block = await readBlock(number);
        if (block.number !== number) throw responseRejected("response_result_invalid", rpcMethods.getBlockByNumber);
        if (pruned?.number === number) pruned = undefined;
        return block;
      } catch (error) {
        if (!(error instanceof RpcEndpointUnavailableError)
          || error.rpcMethod !== rpcMethods.getBlockByNumber || error.rpcCode !== 4444) throw error;
        pruned = { number, error };
        return null;
      }
    };

    if (upperBlockHint !== undefined && upperBlockHint >= low && upperBlockHint < high) {
      const hint = await probe(upperBlockHint);
      if (hint !== null) {
        if (hint.timestampSeconds < timestamp) {
          lower = hint;
          low = hint.number + 1n;
        } else {
          upper = hint;
          high = hint.number;
        }
      }
    }

    if (lower !== undefined && timestamp - lower.timestampSeconds < upper.timestampSeconds - timestamp) {
      for (let distance = 1n; lower.number + distance < high; distance <<= 1n) {
        const number = lower.number + distance;
        const block = await probe(number);
        if (block === null) break;
        if (block.timestampSeconds >= timestamp) {
          high = number;
          break;
        }
        low = number + 1n;
      }
    } else {
      for (let distance = 1n; low < high; distance <<= 1n) {
        const number = upper.number - distance < low ? low : upper.number - distance;
        const block = await probe(number);
        if (block === null || block.timestampSeconds < timestamp) {
          low = number + 1n;
          break;
        }
        high = number;
      }
    }
    while (low < high) {
      const middle = (low + high) >> 1n;
      const block = await probe(middle);
      if (block === null || block.timestampSeconds < timestamp) low = middle + 1n;
      else high = middle;
    }
    // A pruned probe narrows the search but cannot prove the required predecessor.
    if (pruned?.number === low - 1n) throw pruned.error;
    return low;
  }
}
