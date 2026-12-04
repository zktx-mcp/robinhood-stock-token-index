import { hrtime } from "node:process";
import { setTimeout as wait } from "node:timers/promises";
import { isSha256Hex, sha256Hex } from "../collector/canonical.mjs";
import {
  maximumMarketDataAssetsPerRelease,
  parsePublicationAssetName,
  validateMarketDataReleaseTag,
  validatePhysicalAssetIdentity,
} from "../collector/market-data-assets.mjs";
import { nanosecondsPerMillisecond, parseRetryAfter, remainingRetryNanoseconds, roundUpToMilliseconds } from "../collector/http-retry-after.mjs";
import { countDiagnostic, diagnosticError, diagnosticHeaders, diagnosticHost, emitDiagnostic, emitDiagnosticOnce } from "../collector/diagnostics.mjs";
import { StoredDataIntegrityError } from "./storage-error.mjs";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const githubApiVersion = "2026-03-10";
const maximumRequestAttempts = 3;
const requestTimeoutMilliseconds = 30_000;
const maximumRetryDelayMilliseconds = 60_000;
const transientRetryDelayMilliseconds = 1_000;
const rateLimitRetryDelayMilliseconds = 60_000;
const contentRequestMethods = new Set(["DELETE", "PATCH", "POST", "PUT"]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const incompleteGitHubAssetStates = new Set(["open", "starter"]);
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const githubFailureReasons = new Set([
  "access_denied",
  "immutable_conflict",
  "invalid_response",
  "not_found",
  "public_catalog_limit",
  "rate_limited",
  "request_rejected",
  "storage_limit",
  "transient_http",
  "transport",
]);
const githubInvalidResponseDetails = new Set([
  "asset_list",
  "asset_metadata",
  "duplicate_asset_name",
  "redirect",
  "release_metadata",
]);
const githubTransportFailureKinds = new Map([
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["ETIMEDOUT", "timeout"],
  ["ENOTFOUND", "dns"],
  ["EAI_AGAIN", "dns"],
  ["ECONNRESET", "connection"],
  ["ECONNREFUSED", "connection"],
  ["EPIPE", "connection"],
  ["ENETUNREACH", "connection"],
  ["EHOSTUNREACH", "connection"],
  ["UND_ERR_SOCKET", "connection"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
  ["CERT_HAS_EXPIRED", "tls"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "tls"],
]);
const githubOperations = new Set([
  "create_release",
  "delete_asset",
  "download_asset",
  "download_public",
  "get_release",
  "list_assets",
  "upload_asset",
]);

function githubTransportFailureFacts(error) {
  try {
    if (error instanceof DOMException && error.name === "TimeoutError") return { kind: "timeout" };
    const code = error?.cause?.code ?? error?.code;
    const kind = githubTransportFailureKinds.get(code);
    if (kind !== undefined) return { kind, code };
  } catch {
    // A thrown value with an unreadable property still needs normal retry handling.
  }
  return { kind: "unknown" };
}

function githubStorageErrorMessage(operation, reason, invalidResponseDetail) {
  return `GitHub storage ${operation} failed: ${reason}${invalidResponseDetail === undefined ? "" : ` detail=${invalidResponseDetail}`}.`;
}

export class GitHubStorageError extends Error {
  constructor(operation, reason, { invalidResponseDetail, retryable = false, retryDeadline } = {}) {
    if (!githubOperations.has(operation) || !githubFailureReasons.has(reason)) {
      throw new Error("GitHub storage failure classification is invalid.");
    }
    if (typeof retryable !== "boolean") throw new Error("GitHub storage retry classification is invalid.");
    if (
      invalidResponseDetail !== undefined
      && (reason !== "invalid_response" || !githubInvalidResponseDetails.has(invalidResponseDetail))
    ) throw new Error("GitHub storage response detail is invalid.");
    super(githubStorageErrorMessage(operation, reason, invalidResponseDetail));
    this.name = "GitHubStorageError";
    this.operation = operation;
    this.reason = reason;
    this.invalidResponseDetail = invalidResponseDetail;
    this.retryable = retryable;
    this.retryDeadline = retryDeadline;
  }
}

class GitHubRepositoryConfigurationError extends Error {
  constructor() {
    super("GitHub repository identity is invalid.");
    this.name = "GitHubRepositoryConfigurationError";
  }
}

export function describeGitHubStorageError(error) {
  if (error instanceof GitHubRepositoryConfigurationError) {
    return {
      name: "GitHubRepositoryConfigurationError", message: error.message, reason: "invalid_repository", setting: "--repository",
    };
  }
  if (!(error instanceof GitHubStorageError)) return undefined;
  const { operation, reason, invalidResponseDetail, retryable } = error;
  return {
    name: "GitHubStorageError",
    message: githubStorageErrorMessage(operation, reason, invalidResponseDetail),
    operation,
    reason,
    invalidResponseDetail,
    retryable,
  };
}

class GitHubPostReconciliationRequired extends GitHubStorageError {
  constructor(failure) {
    super(failure.operation, failure.reason, {
      retryable: failure.retryable,
      retryDeadline: failure.retryDeadline,
    });
  }
}

function rateLimitDeadline(response, receivedAt, retryAfter) {
  const reset = response.headers?.get?.("x-ratelimit-reset") ?? "";
  if (response.headers?.get?.("x-ratelimit-remaining") === "0" && /^[0-9]+$/u.test(reset)) {
    const utcUntil = BigInt(reset) * 1_000n;
    if (retryAfter?.utcUntil > utcUntil) return retryAfter;
    return { ...retryAfter, utcUntil };
  }
  return retryAfter ?? {
    elapsedUntil: receivedAt + BigInt(rateLimitRetryDelayMilliseconds) * nanosecondsPerMillisecond,
  };
}

async function responseIndicatesSecondaryRateLimit(response) {
  if (response.status !== 403) return false;
  if (response.headers?.get?.("retry-after") !== null || response.headers?.get?.("x-ratelimit-remaining") === "0") return true;
  try {
    const bytes = await readBounded(response, 65_536);
    const value = JSON.parse(fatalUtf8Decoder.decode(bytes));
    return typeof value?.message === "string" && /secondary rate limit|abuse detection/i.test(value.message);
  } catch {
    return false;
  }
}

async function readBounded(response, maximumBytes) {
  const contentLength = response.headers?.get?.("content-length");
  if (contentLength && (!/^[0-9]+$/.test(contentLength) || BigInt(contentLength) > BigInt(maximumBytes))) {
    throw new Error("GitHub response exceeds the maximum byte size.");
  }
  const chunks = [];
  let byteLength = 0;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maximumBytes) {
        await reader.cancel();
        throw new Error("GitHub response exceeds the maximum byte size.");
      }
      chunks.push(Buffer.from(value));
    }
  } else {
    const value = Buffer.from(await response.arrayBuffer());
    byteLength = value.byteLength;
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks, byteLength);
  if (bytes.byteLength > maximumBytes) throw new Error("GitHub response exceeds the maximum byte size.");
  return bytes;
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(fatalUtf8Decoder.decode(bytes));
  } catch {
    throw new Error(`${label} is not JSON.`);
  }
}

function validateRelease(value, tag) {
  if (
    value === null
    || typeof value !== "object"
    || Array.isArray(value)
    || !Number.isSafeInteger(value.id)
    || value.id <= 0
    || value.tag_name !== tag
    || value.draft !== false
    || typeof value.immutable !== "boolean"
  ) {
    throw new Error("GitHub release response is invalid.");
  }
  return { id: value.id, immutable: value.immutable, tag };
}

function requireMutableRelease(release, operation = "create_release") {
  if (release.immutable) throw new GitHubStorageError(operation, "immutable_conflict");
  return release;
}

function validateAsset(value) {
  const digestIsValid = value?.digest === null
    || typeof value?.digest === "string"
      && value.digest.startsWith("sha256:")
      && isSha256Hex(value.digest.slice("sha256:".length));
  const state = value?.state === "uploaded"
    ? "uploaded"
    : incompleteGitHubAssetStates.has(value?.state) ? "incomplete" : null;
  if (
    value === null
    || typeof value !== "object"
    || Array.isArray(value)
    || !Number.isSafeInteger(value.id)
    || value.id <= 0
    || typeof value.name !== "string"
    || !Number.isSafeInteger(value.size)
    || value.size < 0
    || !digestIsValid
    || state === null
  ) {
    throw new Error("GitHub release asset response is invalid.");
  }
  return { id: value.id, name: value.name, size: value.size, state, digest: value.digest };
}

function publicAssetUrl(repository, tag, name) {
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

export class GitHubReleaseStore {
  #token;
  #maximumArtifactBytes;
  #releases = new Map();
  #assets = new Map();
  #verifiedAssets = new Map();
  #wait;
  #elapsedNow;
  #utcNow;
  #minimumMutationInterval;
  #userAgent;
  #nextMutationAt = 0n;
  #apiRetry = null;
  #isPublicReadView = false;
  #cleanupView;
  #forCleanup = false;
  #publicCatalogDeadline;

  constructor({
    repository,
    token,
    maximumArtifactBytes,
    minimumMutationIntervalMilliseconds = 0,
    fetchImplementation = fetch,
    elapsedNowImplementation = hrtime.bigint,
    utcNowImplementation = Date.now,
    signal,
    userAgent,
    waitImplementation = (milliseconds, waitSignal) => wait(milliseconds, undefined, { signal: waitSignal }),
  }) {
    if (typeof repository !== "string" || !repositoryPattern.test(repository)) throw new GitHubRepositoryConfigurationError();
    if (token !== undefined && (typeof token !== "string" || token.length === 0)) throw new Error("GitHub token is invalid.");
    if (typeof userAgent !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(userAgent)) throw new Error("GitHub user agent is invalid.");
    if (!Number.isSafeInteger(maximumArtifactBytes) || maximumArtifactBytes <= 0) throw new Error("Maximum artifact bytes is invalid.");
    if (!Number.isSafeInteger(minimumMutationIntervalMilliseconds) || minimumMutationIntervalMilliseconds < 0) {
      throw new Error("GitHub mutation interval is invalid.");
    }
    if (typeof waitImplementation !== "function") throw new Error("GitHub retry wait implementation is invalid.");
    if (typeof elapsedNowImplementation !== "function" || typeof utcNowImplementation !== "function") {
      throw new Error("GitHub clock implementation is invalid.");
    }
    this.repository = repository;
    this.#token = token;
    this.#maximumArtifactBytes = maximumArtifactBytes;
    this.#minimumMutationInterval = BigInt(minimumMutationIntervalMilliseconds) * nanosecondsPerMillisecond;
    this.#userAgent = userAgent;
    this.#wait = waitImplementation;
    this.#elapsedNow = elapsedNowImplementation;
    this.#utcNow = utcNowImplementation;
    this.fetch = fetchImplementation;
    this.signal = signal;
  }

  publicReadView({ forCleanup = false } = {}) {
    if (forCleanup && this.#cleanupView !== undefined) return this.#cleanupView;
    const view = new GitHubReleaseStore({
      repository: this.repository,
      maximumArtifactBytes: this.#maximumArtifactBytes,
      fetchImplementation: this.fetch,
      elapsedNowImplementation: this.#elapsedNow,
      utcNowImplementation: this.#utcNow,
      signal: this.signal,
      userAgent: this.#userAgent,
      waitImplementation: this.#wait,
    });
    view.#isPublicReadView = true;
    if (forCleanup) {
      view.#forCleanup = true;
      this.#cleanupView = view;
    }
    return view;
  }

  #requireWriteToken() {
    if (this.#token === undefined) throw new Error("GitHub token is required for storage mutation.");
  }

  async #paceMutation(operation) {
    let remaining;
    while ((remaining = this.#nextMutationAt - this.#elapsedNow()) > 0n) {
      try {
        await this.#wait(roundUpToMilliseconds(remaining), this.signal);
        this.signal?.throwIfAborted();
      } catch {
        this.signal?.throwIfAborted();
        throw new GitHubStorageError(operation, "transport", { retryable: true });
      }
    }
  }

  async #fetchResponse(target, operation, {
    method = "GET",
    body,
    headers,
    redirect,
    redirectHop,
    retryBudget,
    assetWait,
    responseTimeout,
  } = {}) {
    const paceMutation = contentRequestMethods.has(method) && this.#minimumMutationInterval > 0n;
    // Recheck every applicable gate after waiting and hand off without yielding once ready.
    while (true) {
      this.signal?.throwIfAborted();
      const apiRetry = retryBudget === undefined ? null : this.#apiRetry;
      if (apiRetry !== null && remainingRetryNanoseconds(apiRetry.deadline, this.#elapsedNow, this.#utcNow) > 0n) {
        const failure = new GitHubStorageError(operation, apiRetry.reason, { retryDeadline: apiRetry.deadline });
        await this.#waitForRetry(operation, failure, 1, retryBudget);
      } else if (paceMutation && this.#nextMutationAt > this.#elapsedNow()) {
        await this.#paceMutation(operation);
      } else if (assetWait !== undefined
        && remainingRetryNanoseconds(assetWait.error.retryDeadline, this.#elapsedNow, this.#utcNow) > 0n) {
        await this.#waitForRetry(operation, assetWait.error, 1, assetWait.budget);
      } else {
        break;
      }
    }
    this.signal?.throwIfAborted();
    const availableMilliseconds = responseTimeout === undefined
      ? requestTimeoutMilliseconds
      : Number(responseTimeout.remainingNanoseconds / nanosecondsPerMillisecond);
    if (availableMilliseconds <= 0) throw new GitHubStorageError(operation, "transport", { retryable: true });
    const timeout = AbortSignal.timeout(availableMilliseconds);
    const sentAt = this.#elapsedNow();
    if (retryBudget !== undefined) this.#apiRetry = null;
    if (paceMutation) this.#nextMutationAt = sentAt + this.#minimumMutationInterval;
    try {
      return await this.fetch(target, {
        method,
        headers,
        body,
        redirect,
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      });
    } catch (error) {
      this.signal?.throwIfAborted();
      emitDiagnostic("github_transport_failed", {
        operation,
        stage: "response_headers",
        redirectHop,
        elapsedMilliseconds: Number((this.#elapsedNow() - sentAt) / nanosecondsPerMillisecond),
        ...githubTransportFailureFacts(error),
      });
      const failure = new GitHubStorageError(operation, "transport", { retryable: true });
      // Only this catch observes a failure after handing the POST to the transport.
      throw method === "POST" ? new GitHubPostReconciliationRequired(failure) : failure;
    } finally {
      if (responseTimeout !== undefined) responseTimeout.remainingNanoseconds -= this.#elapsedNow() - sentAt;
    }
  }

  async #fetchAssetResponse(url, operation, initialHeaders, budget, { ranged = false, retryFailure, trace } = {}) {
    let target = new URL(url);
    const headers = { ...initialHeaders };
    const maximumRedirects = ranged ? 5 : 20;
    // Full downloads previously shared Fetch's timeout across redirects. Server-directed waits use a separate budget.
    const responseTimeout = ranged ? undefined
      : { remainingNanoseconds: BigInt(requestTimeoutMilliseconds) * nanosecondsPerMillisecond };
    let assetWait = retryFailure === undefined ? undefined : { error: retryFailure, budget };
    const invalidRedirect = () => ranged
      ? new GitHubStorageError(operation, "invalid_response", { invalidResponseDetail: "redirect" })
      : new GitHubStorageError(operation, "transport", { retryable: true });
    for (let redirects = 0; redirects <= maximumRedirects; redirects += 1) {
      const response = await this.#fetchResponse(target.href, operation, {
        headers,
        redirect: "manual",
        redirectHop: redirects,
        retryBudget: operation === "download_asset" && redirects === 0 ? budget : undefined,
        assetWait,
        responseTimeout,
      });
      trace?.push({ host: diagnosticHost(target.href), status: response.status });
      if (!redirectStatuses.has(response.status)) return response;
      const location = response.headers?.get?.("location");
      if (!ranged && (location === null || location === undefined)) return response;
      const retryDeadline = parseRetryAfter(response.headers?.get?.("retry-after"), this.#elapsedNow());
      await response.body?.cancel?.().catch(() => {});
      if (typeof location !== "string" || redirects === maximumRedirects) throw invalidRedirect();

      let redirected;
      try {
        redirected = new URL(location, target);
      } catch {
        throw invalidRedirect();
      }
      if (redirected.protocol !== "https:" && (ranged || redirected.protocol !== "http:")) throw invalidRedirect();
      if (target.origin !== redirected.origin) delete headers.authorization;

      assetWait = retryDeadline === undefined ? undefined : {
        error: new GitHubStorageError(operation, "transient_http", { retryDeadline }),
        budget,
      };
      target = redirected;
    }
    throw invalidRedirect();
  }

  #serverRetryFailure(operation, reason, deadline) {
    if (operation !== "download_public") this.#apiRetry = { deadline, reason };
    return new GitHubStorageError(operation, reason, { retryable: true, retryDeadline: deadline });
  }

  async #httpFailure(response, operation) {
    const failure = await this.#classifyHttpFailure(response, operation);
    emitDiagnostic("github_http_failure", {
      headers: diagnosticHeaders(response),
      operation,
      reason: failure.reason,
      retryable: failure.retryable,
      status: response.status,
    });
    return failure;
  }

  async #classifyHttpFailure(response, operation) {
    const receivedAt = this.#elapsedNow();
    if (response.status === 429 || await responseIndicatesSecondaryRateLimit(response)) {
      const retryAfter = parseRetryAfter(response.headers?.get?.("retry-after"), receivedAt);
      return this.#serverRetryFailure(operation, "rate_limited", rateLimitDeadline(response, receivedAt, retryAfter));
    }
    if (response.status === 503) {
      const deadline = parseRetryAfter(response.headers?.get?.("retry-after"), receivedAt);
      if (deadline !== undefined) return this.#serverRetryFailure(operation, "transient_http", deadline);
    }
    if (response.status === 401 || response.status === 403) return new GitHubStorageError(operation, "access_denied");
    if (response.status === 404) return new GitHubStorageError(operation, "not_found");
    if (response.status === 408 || response.status >= 500 && response.status <= 599) {
      return new GitHubStorageError(operation, "transient_http", { retryable: true });
    }
    // The release asset host has answered a freshly signed object URL with the undocumented status 618.
    // Statuses above 599 have no standard meaning; a new attempt starts again with a new redirect.
    if (response.status >= 600 && (operation === "download_public" || operation === "download_asset")) {
      return new GitHubStorageError(operation, "transient_http", { retryable: true });
    }
    if (response.status === 413) return new GitHubStorageError(operation, "storage_limit");
    return new GitHubStorageError(operation, "request_rejected");
  }

  async #retry(operation, action, budget = { waitedNanoseconds: 0n }) {
    let publicRetry;
    for (let attempt = 1; attempt <= maximumRequestAttempts; attempt += 1) {
      this.signal?.throwIfAborted();
      try {
        return await action(publicRetry);
      } catch (error) {
        this.signal?.throwIfAborted();
        const willRetry = error instanceof GitHubStorageError && error.retryable && attempt < maximumRequestAttempts;
        emitDiagnostic("github_attempt_failed", {
          attempt,
          error: diagnosticError(error, describeGitHubStorageError),
          hasRetryDeadline: error?.retryDeadline !== undefined,
          operation,
          waitedMilliseconds: Number(budget.waitedNanoseconds / nanosecondsPerMillisecond),
          willRetry,
        });
        if (!willRetry) throw error;
        publicRetry = undefined;
        if (error.retryDeadline === undefined) {
          await this.#waitForRetry(operation, error, attempt, budget);
        } else if (operation === "download_public") {
          await this.#waitForRetry(operation, error, attempt, budget);
          publicRetry = new GitHubStorageError(operation, error.reason, { retryDeadline: error.retryDeadline });
        }
      }
    }
    throw new GitHubStorageError(operation, "transport");
  }

  async #waitForRetry(operation, error, attempt, budget) {
    if (typeof budget?.waitedNanoseconds !== "bigint" || budget.waitedNanoseconds < 0n) {
      throw new Error("GitHub retry delay budget is invalid.");
    }
    const maximumWait = BigInt(maximumRetryDelayMilliseconds) * nanosecondsPerMillisecond;
    do {
      this.signal?.throwIfAborted();
      const duration = error.retryDeadline === undefined
        ? BigInt(transientRetryDelayMilliseconds * 2 ** (attempt - 1)) * nanosecondsPerMillisecond
        : remainingRetryNanoseconds(error.retryDeadline, this.#elapsedNow, this.#utcNow);
      if (duration === 0n) return;
      if (budget.waitedNanoseconds + duration > maximumWait) throw error;
      const started = this.#elapsedNow();
      try {
        await this.#wait(roundUpToMilliseconds(duration), this.signal);
      } catch {
        this.signal?.throwIfAborted();
        throw new GitHubStorageError(operation, "transport", { retryable: true });
      }
      const elapsed = this.#elapsedNow() - started;
      budget.waitedNanoseconds += elapsed < duration ? elapsed : duration;
    } while (error.retryDeadline !== undefined);
  }

  async #readResponse(response, maximumBytes, operation, { boundsFailure = "storage_limit" } = {}) {
    if (boundsFailure !== "storage_limit" && boundsFailure !== "integrity") {
      throw new Error("GitHub response bounds classification is invalid.");
    }
    try {
      return await readBounded(response, maximumBytes);
    } catch (error) {
      if (error instanceof GitHubStorageError) throw error;
      if (error instanceof Error && error.message === "GitHub response exceeds the maximum byte size.") {
        if (boundsFailure === "integrity") throw new StoredDataIntegrityError();
        throw new GitHubStorageError(operation, "storage_limit");
      }
      this.signal?.throwIfAborted();
      throw new GitHubStorageError(operation, "transport", { retryable: true });
    }
  }

  async #apiRequest(path, {
    operation,
    method = "GET",
    accept = "application/vnd.github+json",
    allowNotFound = false,
    allowDeleted = false,
    maximumBytes = 2_097_152,
    budget = { waitedNanoseconds: 0n },
  } = {}) {
    if (!githubOperations.has(operation)) throw new Error("GitHub API operation classification is required.");
    const headers = {
      accept,
      "user-agent": this.#userAgent,
      "x-github-api-version": githubApiVersion,
    };
    if (this.#token !== undefined) headers.authorization = `Bearer ${this.#token}`;
    const request = async () => {
      const url = `https://api.github.com${path}`;
      if (this.#publicCatalogDeadline !== undefined
        && remainingRetryNanoseconds(this.#publicCatalogDeadline, this.#elapsedNow, this.#utcNow) > 0n) {
        throw new GitHubStorageError(operation, "public_catalog_limit");
      }
      const response = operation === "download_asset"
        ? await this.#fetchAssetResponse(url, operation, headers, budget)
        : await this.#fetchResponse(url, operation, { method, headers, retryBudget: budget });
      if (operation === "get_release" && path.endsWith("/releases/tags/market-data-catalog")) {
        if (this.#isPublicReadView) {
          const remaining = diagnosticHeaders(response)["x-ratelimit-remaining"];
          emitDiagnosticOnce("github_public_catalog_rate_limit", { status: response.status, remaining: remaining ?? null });
        } else if (this.#token !== undefined && response.ok) {
          const rateLimit = diagnosticHeaders(response);
          emitDiagnosticOnce("github_authenticated_catalog_rate_limit", {
            status: response.status,
            limit: rateLimit["x-ratelimit-limit"] ?? null,
            remaining: rateLimit["x-ratelimit-remaining"] ?? null,
          });
        }
      }
      if (allowNotFound && response.status === 404) {
        await response.body?.cancel?.().catch(() => {});
        return null;
      }
      if (allowDeleted && response.status === 404) {
        await response.body?.cancel?.().catch(() => {});
        return null;
      }
      if (!response.ok) {
        const reset = response.headers?.get?.("x-ratelimit-reset") ?? "";
        if (this.#forCleanup && (response.status === 403 || response.status === 429)
          && response.headers.get("x-ratelimit-resource") === "core"
          && response.headers.get("x-ratelimit-limit") === "60"
          && response.headers.get("x-ratelimit-remaining") === "0" && /^[0-9]+$/u.test(reset)) {
          const receivedAt = this.#elapsedNow();
          this.#publicCatalogDeadline = rateLimitDeadline(response, receivedAt, parseRetryAfter(response.headers.get("retry-after"), receivedAt));
          await response.body?.cancel?.().catch(() => {});
          throw new GitHubStorageError(operation, "public_catalog_limit");
        }
        const failure = await this.#httpFailure(response, operation);
        await response.body?.cancel?.().catch(() => {});
        throw failure;
      }
      return this.#readResponse(response, maximumBytes, operation);
    };
    return this.#retry(operation, request, budget);
  }

  async #postResponse(target, operation, body, requestContentType, budget) {
    this.#requireWriteToken();
    const response = await this.#fetchResponse(target, operation, {
      method: "POST",
      body,
      retryBudget: budget,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.#token}`,
        "content-type": requestContentType,
        "user-agent": this.#userAgent,
        "x-github-api-version": githubApiVersion,
      },
    });
    if (response.ok) return response;

    const failure = await this.#httpFailure(response, operation);
    let duplicate = false;
    if (response.status === 422) {
      if (operation === "upload_asset") duplicate = true;
      else {
        try {
          const value = parseJson(await readBounded(response, 65_536), "GitHub Release conflict response");
          duplicate = Array.isArray(value?.errors) && value.errors.some((entry) => (
            entry?.code === "already_exists" && entry.resource === "Release" && entry.field === "tag_name"
          ));
        } catch {
          this.signal?.throwIfAborted();
        }
      }
    }
    await response.body?.cancel?.().catch(() => {});
    this.signal?.throwIfAborted();
    if (failure.retryable || duplicate) throw new GitHubPostReconciliationRequired(failure);
    throw failure;
  }

  async #downloadPublic(tag, name) {
    const budget = { waitedNanoseconds: 0n };
    return this.#retry("download_public", async (retryFailure) => {
      const response = await this.#fetchAssetResponse(publicAssetUrl(this.repository, tag, name), "download_public", {
        accept: "application/octet-stream",
        "user-agent": this.#userAgent,
      }, budget, { retryFailure });
      if (!response.ok) {
        const failure = await this.#httpFailure(response, "download_public");
        await response.body?.cancel?.().catch(() => {});
        throw failure;
      }
      return this.#readResponse(response, this.#maximumArtifactBytes, "download_public");
    }, budget);
  }

  async #downloadPublicRange(identity, range) {
    if (!Number.isSafeInteger(range?.from) || !Number.isSafeInteger(range?.until) || range.from < 0 || range.from >= range.until || range.until > identity.bytes) {
      throw new Error("Market-data byte range is invalid.");
    }
    const budget = { waitedNanoseconds: 0n };
    const request = {
      assetBytes: identity.bytes,
      assetName: identity.assetName,
      range: `${range.from}-${range.until - 1}`,
      releaseTag: identity.releaseTag,
    };
    return this.#retry("download_public", async (retryFailure) => {
      countDiagnostic("range_request");
      const trace = [];
      const response = await this.#fetchAssetResponse(publicAssetUrl(this.repository, identity.releaseTag, identity.assetName), "download_public", {
        accept: "application/octet-stream",
        "accept-encoding": "identity",
        range: `bytes=${range.from}-${range.until - 1}`,
        "user-agent": this.#userAgent,
      }, budget, { ranged: true, retryFailure, trace });
      const invalid = (problem) => emitDiagnostic("range_response_invalid", {
        ...request, headers: diagnosticHeaders(response), hops: trace, problem, status: response.status,
      });
      if (response.status !== 206) {
        emitDiagnostic("range_unexpected_status", { ...request, headers: diagnosticHeaders(response), hops: trace, status: response.status });
        const failure = response.ok
          ? new GitHubStorageError("download_public", "request_rejected")
          : await this.#httpFailure(response, "download_public");
        await response.body?.cancel?.().catch(() => {});
        throw failure;
      }
      if (
        response.headers?.get?.("content-range") !== `bytes ${range.from}-${range.until - 1}/${identity.bytes}`
        || ![null, "identity"].includes(response.headers?.get?.("content-encoding"))
      ) {
        invalid("content_range_or_encoding");
        await response.body?.cancel?.().catch(() => {});
        throw new StoredDataIntegrityError();
      }
      const expectedBytes = range.until - range.from;
      const contentLength = response.headers?.get?.("content-length");
      if (contentLength !== null && (!/^[0-9]+$/u.test(contentLength) || BigInt(contentLength) !== BigInt(expectedBytes))) {
        invalid("content_length");
        await response.body?.cancel?.().catch(() => {});
        throw new StoredDataIntegrityError();
      }
      let bytes;
      try {
        bytes = await this.#readResponse(
          response,
          expectedBytes,
          "download_public",
          { boundsFailure: "integrity" },
        );
      } catch (error) {
        emitDiagnostic("range_body_read_failed", {
          ...request, error: diagnosticError(error, describeGitHubStorageError), hops: trace, status: response.status,
        });
        throw error;
      }
      if (bytes.byteLength !== expectedBytes) {
        emitDiagnostic("range_response_invalid", {
          ...request, hops: trace, problem: "body_length", receivedBytes: bytes.byteLength, status: response.status,
        });
        throw new StoredDataIntegrityError();
      }
      countDiagnostic("range_ok");
      return bytes;
    }, budget);
  }

  #validateResponse(operation, invalidResponseDetail, action) {
    try {
      return action();
    } catch {
      throw new GitHubStorageError(operation, "invalid_response", { invalidResponseDetail });
    }
  }

  async #getRelease(tag, budget) {
    if (this.#releases.has(tag)) return this.#releases.get(tag);
    const bytes = await this.#apiRequest(`/repos/${this.repository}/releases/tags/${encodeURIComponent(tag)}`, {
      operation: "get_release",
      allowNotFound: true,
      budget,
    });
    const release = bytes === null
      ? null
      : this.#validateResponse("get_release", "release_metadata", () => validateRelease(parseJson(bytes, "GitHub release response"), tag));
    this.#releases.set(tag, release);
    return release;
  }

  async #ensureRelease(tag) {
    this.#requireWriteToken();
    const budget = { waitedNanoseconds: 0n };
    const existing = await this.#getRelease(tag, budget);
    if (existing) return requireMutableRelease(existing);
    const requestBody = Buffer.from(JSON.stringify({ tag_name: tag, name: tag, draft: false, prerelease: false }), "utf8");
    for (let attempt = 1; attempt <= maximumRequestAttempts; attempt += 1) {
      let response;
      try {
        response = await this.#postResponse(
          `https://api.github.com/repos/${this.repository}/releases`,
          "create_release",
          requestBody,
          "application/vnd.github+json",
          budget,
        );
      } catch (error) {
        if (!(error instanceof GitHubPostReconciliationRequired)) throw error;
        this.#releases.delete(tag);
        const reconciled = await this.#getRelease(tag, budget);
        if (reconciled !== null) return requireMutableRelease(reconciled);
        if (!error.retryable || attempt === maximumRequestAttempts) throw error;
        if (error.retryDeadline === undefined) await this.#waitForRetry("create_release", error, attempt, budget);
        continue;
      }
      const bytes = await this.#readResponse(response, 2_097_152, "create_release");
      const release = this.#validateResponse(
        "create_release",
        "release_metadata",
        () => validateRelease(parseJson(bytes, "GitHub release creation response"), tag),
      );
      const mutable = requireMutableRelease(release);
      this.#releases.set(tag, mutable);
      return mutable;
    }
    throw new GitHubStorageError("create_release", "transport");
  }

  async #listAssets(releaseId, budget) {
    if (this.#assets.has(releaseId)) return this.#assets.get(releaseId);
    const output = [];
    for (let page = 1; page <= 11; page += 1) {
      const bytes = await this.#apiRequest(`/repos/${this.repository}/releases/${releaseId}/assets?per_page=100&page=${page}`, {
        operation: "list_assets",
        budget,
      });
      const values = this.#validateResponse("list_assets", "asset_list", () => {
        const values = parseJson(bytes, "GitHub release asset list");
        if (!Array.isArray(values)) throw new Error("GitHub release asset list is invalid.");
        return values;
      });
      const part = values.map((value) => this.#validateResponse("list_assets", "asset_metadata", () => validateAsset(value)));
      output.push(...part);
      if (output.length > maximumMarketDataAssetsPerRelease) throw new GitHubStorageError("list_assets", "storage_limit");
      if (part.length < 100) break;
      if (page === 11) throw new GitHubStorageError("list_assets", "storage_limit");
    }
    const names = new Set();
    for (const asset of output) {
      if (names.has(asset.name)) {
        throw new GitHubStorageError("list_assets", "invalid_response", { invalidResponseDetail: "duplicate_asset_name" });
      }
      names.add(asset.name);
    }
    this.#assets.set(releaseId, output);
    return output;
  }

  async #refreshAssets(releaseId, budget) {
    this.#assets.delete(releaseId);
    return this.#listAssets(releaseId, budget);
  }

  async #downloadAsset(asset, budget) {
    if (asset.size > this.#maximumArtifactBytes) throw new GitHubStorageError("download_asset", "storage_limit");
    return this.#apiRequest(`/repos/${this.repository}/releases/assets/${asset.id}`, {
      operation: "download_asset",
      accept: "application/octet-stream",
      maximumBytes: this.#maximumArtifactBytes,
      budget,
    });
  }

  #verifiedAssetKey(releaseId, asset) {
    return `${releaseId}:${asset.id}:${asset.name}:${asset.size}:${asset.state}`;
  }

  #verifiedAsset(releaseId, asset, expectedDigest) {
    const evidence = this.#verifiedAssets.get(this.#verifiedAssetKey(releaseId, asset));
    return evidence?.digest === expectedDigest ? evidence : null;
  }

  #rememberVerifiedAsset(releaseId, asset, digest, bytes = null) {
    this.#verifiedAssets.set(this.#verifiedAssetKey(releaseId, asset), {
      digest,
      bytes: bytes === null ? null : Buffer.from(bytes),
    });
  }

  async #readAdmittedUploadedAsset(releaseId, asset) {
    if (asset.state !== "uploaded" || asset.size <= 0 || asset.size > this.#maximumArtifactBytes) {
      throw new StoredDataIntegrityError();
    }
    const metadataDigest = asset.digest?.slice("sha256:".length) ?? null;
    const evidence = this.#verifiedAssets.get(this.#verifiedAssetKey(releaseId, asset));
    if (evidence !== undefined && metadataDigest !== null && evidence.digest !== metadataDigest) {
      throw new StoredDataIntegrityError();
    }
    if (evidence?.bytes !== null && evidence?.bytes !== undefined) return Buffer.from(evidence.bytes);
    const bytes = await this.#downloadAsset(asset);
    const digest = sha256Hex(bytes);
    if (bytes.byteLength !== asset.size || metadataDigest !== null && digest !== metadataDigest) {
      throw new StoredDataIntegrityError();
    }
    this.#rememberVerifiedAsset(releaseId, asset, digest, bytes);
    return bytes;
  }

  async #verifyImmutableAsset(releaseId, asset, bytes, budget) {
    if (asset.state !== "uploaded" || asset.size !== bytes.byteLength) {
      throw new GitHubStorageError("upload_asset", "immutable_conflict");
    }
    const expectedDigest = sha256Hex(bytes);
    const evidence = this.#verifiedAsset(releaseId, asset, expectedDigest);
    if (evidence?.bytes !== null && evidence?.bytes !== undefined) return Buffer.from(evidence.bytes);
    const stored = await this.#downloadAsset(asset, budget);
    if (!stored.equals(bytes)) throw new GitHubStorageError("upload_asset", "immutable_conflict");
    if (asset.digest !== null && asset.digest !== `sha256:${expectedDigest}`) {
      throw new GitHubStorageError("upload_asset", "immutable_conflict");
    }
    this.#rememberVerifiedAsset(releaseId, asset, expectedDigest, stored);
    return stored;
  }

  async #confirmAssetAbsent(releaseId, name, budget) {
    const assets = await this.#refreshAssets(releaseId, budget);
    if (assets.some((asset) => asset.name === name)) throw new GitHubStorageError("upload_asset", "immutable_conflict");
    return assets;
  }

  async #reconcileUpload(release, name, bytes, budget) {
    const assets = await this.#refreshAssets(release.id, budget);
    const asset = assets.find((candidate) => candidate.name === name);
    if (asset === undefined) return { status: "absent", assets };
    if (asset.state === "incomplete") return { status: "incomplete", asset, assets };
    return {
      status: "uploaded",
      bytes: await this.#verifyImmutableAsset(release.id, asset, bytes, budget),
      asset,
      assets,
    };
  }

  async #uploadImmutable(release, name, bytes) {
    this.#requireWriteToken();
    const budget = { waitedNanoseconds: 0n };
    let assets = await this.#listAssets(release.id, budget);
    let existing = assets.find((asset) => asset.name === name);
    if (existing?.state === "uploaded") return this.#verifyImmutableAsset(release.id, existing, bytes, budget);
    if (existing?.state === "incomplete") {
      await this.#deleteAsset(release.id, existing, budget);
      assets = await this.#confirmAssetAbsent(release.id, name, budget);
    }
    if (assets.length >= maximumMarketDataAssetsPerRelease) throw new GitHubStorageError("upload_asset", "storage_limit");

    for (let attempt = 1; attempt <= maximumRequestAttempts; attempt += 1) {
      let response;
      try {
        response = await this.#postResponse(
          `https://uploads.github.com/repos/${this.repository}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
          "upload_asset",
          bytes,
          "application/octet-stream",
          budget,
        );
      } catch (error) {
        if (!(error instanceof GitHubPostReconciliationRequired)) throw error;
        const reconciled = await this.#reconcileUpload(release, name, bytes, budget);
        if (reconciled.status === "uploaded") return reconciled.bytes;
        assets = reconciled.assets;
        if (reconciled.status === "incomplete") {
          await this.#deleteAsset(release.id, reconciled.asset, budget);
          assets = await this.#confirmAssetAbsent(release.id, name, budget);
        }
        if (assets.length >= maximumMarketDataAssetsPerRelease) throw new GitHubStorageError("upload_asset", "storage_limit");
        if (!error.retryable || attempt === maximumRequestAttempts) throw error;
        if (error.retryDeadline === undefined) await this.#waitForRetry("upload_asset", error, attempt, budget);
        continue;
      }
      const uploadedBytes = await this.#readResponse(response, 2_097_152, "upload_asset");
      const uploaded = this.#validateResponse("upload_asset", "asset_metadata", () => {
        const value = validateAsset(parseJson(uploadedBytes, "GitHub asset upload response"));
        if (value.name !== name || value.size !== bytes.byteLength) {
          throw new Error("GitHub asset upload identity is invalid.");
        }
        return value;
      });
      const stored = await this.#verifyImmutableAsset(release.id, uploaded, bytes, budget);
      assets.push(uploaded);
      this.#assets.set(release.id, assets);
      return stored;
    }
    throw new GitHubStorageError("upload_asset", "transport");
  }

  async #deleteAsset(releaseId, asset, budget) {
    this.#requireWriteToken();
    const response = await this.#apiRequest(`/repos/${this.repository}/releases/assets/${asset.id}`, {
      operation: "delete_asset",
      method: "DELETE",
      allowDeleted: true,
      maximumBytes: 1_024,
      budget,
    });
    if (response === null) await this.#confirmAssetAbsent(releaseId, asset.name, budget);
    const assets = this.#assets.get(releaseId);
    if (assets) {
      const index = assets.findIndex((candidate) => candidate.id === asset.id);
      if (index !== -1) assets.splice(index, 1);
    }
    for (const key of this.#verifiedAssets.keys()) {
      if (key.startsWith(`${releaseId}:${asset.id}:`)) this.#verifiedAssets.delete(key);
    }
  }

  async #proveUploadedAsset(releaseId, asset, expectedSize, expectedDigest) {
    if (asset.state !== "uploaded" || asset.size !== expectedSize) throw new StoredDataIntegrityError();
    if (this.#verifiedAsset(releaseId, asset, expectedDigest) !== null) return;
    if (asset.digest !== null) {
      if (asset.digest !== `sha256:${expectedDigest}`) throw new StoredDataIntegrityError();
      this.#rememberVerifiedAsset(releaseId, asset, expectedDigest);
      return;
    }
    const bytes = await this.#downloadAsset(asset);
    if (bytes.byteLength !== expectedSize || sha256Hex(bytes) !== expectedDigest) throw new StoredDataIntegrityError();
    this.#rememberVerifiedAsset(releaseId, asset, expectedDigest, bytes);
  }

  async #assetByName(tag, name) {
    const release = await this.#getRelease(tag);
    if (release === null) return { release: null, asset: null };
    const asset = (await this.#listAssets(release.id)).find((candidate) => candidate.name === name) ?? null;
    return { release, asset };
  }

  async #removeExactAsset({ tag, name, expectedSize, expectedDigest, allowIncomplete = false }) {
    const { release, asset } = await this.#assetByName(tag, name);
    if (release === null || asset === null) return;
    requireMutableRelease(release, "delete_asset");
    if (asset.state === "incomplete") {
      if (!allowIncomplete) throw new StoredDataIntegrityError();
      await this.#deleteAsset(release.id, asset);
      await this.#confirmAssetAbsent(release.id, name);
      return;
    }
    await this.#proveUploadedAsset(release.id, asset, expectedSize, expectedDigest);
    await this.#deleteAsset(release.id, asset);
  }

  async listMarketDataAssets(releaseTag, { requireFreshRelease = false, allowMissingRelease = false } = {}) {
    validateMarketDataReleaseTag(releaseTag);
    if (requireFreshRelease) this.#releases.delete(releaseTag);
    const release = await this.#getRelease(releaseTag);
    if (release === null) {
      if (requireFreshRelease && !allowMissingRelease) throw new GitHubStorageError("get_release", "not_found");
      return Object.freeze([]);
    }
    const assets = requireFreshRelease ? await this.#refreshAssets(release.id) : await this.#listAssets(release.id);
    return Object.freeze(assets.map((asset) => Object.freeze({
      assetName: asset.name,
      bytes: asset.size,
      sha256: asset.digest?.slice("sha256:".length) ?? null,
      state: asset.state,
    })).sort((left, right) => left.assetName.localeCompare(right.assetName)));
  }

  async removeIncompleteMarketDataPublication(assetName) {
    this.#requireWriteToken();
    if (parsePublicationAssetName(assetName) === null) throw new StoredDataIntegrityError();
    const { release, asset } = await this.#assetByName("market-data-catalog", assetName);
    if (release === null || asset === null) return;
    requireMutableRelease(release, "delete_asset");
    if (asset.state !== "incomplete") throw new StoredDataIntegrityError();
    await this.#deleteAsset(release.id, asset);
    await this.#confirmAssetAbsent(release.id, assetName);
  }

  async readPublicMarketDataAsset(identity) {
    validatePhysicalAssetIdentity(identity);
    const bytes = await this.#downloadPublic(identity.releaseTag, identity.assetName);
    if (bytes.byteLength !== identity.bytes || sha256Hex(bytes) !== identity.sha256) throw new StoredDataIntegrityError();
    return bytes;
  }

  async readMarketDataAsset(identity, range = null) {
    validatePhysicalAssetIdentity(identity);
    if (range !== null) return this.#downloadPublicRange(identity, range);
    const { release, asset } = await this.#assetByName(identity.releaseTag, identity.assetName);
    if (release === null || asset === null || asset.state !== "uploaded") throw new StoredDataIntegrityError();
    const bytes = this.#token === undefined
      ? await this.#downloadPublic(identity.releaseTag, identity.assetName)
      : await this.#readAdmittedUploadedAsset(release.id, asset);
    if (bytes.byteLength !== identity.bytes || sha256Hex(bytes) !== identity.sha256) throw new StoredDataIntegrityError();
    return bytes;
  }

  async writeMarketDataAsset(identity, bytes) {
    this.#requireWriteToken();
    validatePhysicalAssetIdentity(identity);
    if (!Buffer.isBuffer(bytes) || bytes.byteLength !== identity.bytes || sha256Hex(bytes) !== identity.sha256) throw new Error("Market-data asset bytes are invalid.");
    const release = await this.#ensureRelease(identity.releaseTag);
    return this.#uploadImmutable(release, identity.assetName, bytes);
  }

  async removeMarketDataAsset(identity, { allowIncomplete = false } = {}) {
    this.#requireWriteToken();
    validatePhysicalAssetIdentity(identity);
    await this.#removeExactAsset({
      tag: identity.releaseTag,
      name: identity.assetName,
      expectedSize: identity.bytes,
      expectedDigest: identity.sha256,
      allowIncomplete,
    });
  }
}
