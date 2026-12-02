import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { sha256Hex } from "../collector/canonical.mjs";
import { DirectoryStore } from "../storage/directory-store.mjs";
import { GitHubReleaseStore, GitHubStorageError } from "../storage/github-release-store.mjs";
import { StoredDataIntegrityError } from "../storage/storage-error.mjs";
import { FakeGitHub } from "./github-storage-fixture.mjs";
import { jsonResponse } from "./github-storage-fixture.mjs";

function dataIdentity(bytes) {
  const sha256 = sha256Hex(bytes);
  return Object.freeze({
    assetName: `data-${sha256}.bin`,
    bytes: bytes.byteLength,
    releaseTag: "market-data-2026-08-s1",
    sha256,
  });
}

test("market-data storage writes immutable physical assets and reads exact ranges", async () => {
  const bytes = Buffer.from("first-membersecond-member");
  const identity = dataIdentity(bytes);
  const store = new DirectoryStore({
    maximumArtifactBytes: 1_000_000,
    root: await mkdtemp(join(tmpdir(), "market-data-storage-")),
  });

  assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
  assert.deepEqual(await store.listMarketDataAssets(identity.releaseTag), [{
    assetName: identity.assetName,
    bytes: identity.bytes,
    sha256: identity.sha256,
    state: "uploaded",
  }]);
  assert.equal((await store.readMarketDataAsset(identity, { from: 12, until: 18 })).toString("utf8"), "second");
  await assert.rejects(
    store.writeMarketDataAsset(identity, Buffer.from("different")),
    /asset bytes are invalid/,
  );
  await store.removeMarketDataAsset(identity);
  assert.deepEqual(await store.listMarketDataAssets(identity.releaseTag), []);
});

test("DirectoryStore removes crash staging files outside the Release asset namespace", async () => {
  const root = await mkdtemp(join(tmpdir(), "market-data-storage-staging-"));
  const temporary = join(root, ".market-data-temporary");
  await mkdir(temporary, { recursive: true });
  await writeFile(join(temporary, `${"a".repeat(64)}-1-1.tmp`), "incomplete");
  const store = new DirectoryStore({ maximumArtifactBytes: 1_000_000, root });
  assert.deepEqual(await store.listMarketDataAssets("market-data-2026-08-s1"), []);
  assert.deepEqual(await readdir(temporary), [`${"a".repeat(64)}-1-1.tmp`]);
  const bytes = Buffer.from("first mutation");
  await store.writeMarketDataAsset(dataIdentity(bytes), bytes);
  assert.deepEqual(await readdir(temporary), []);
});

test("GitHub market-data Range reads retain the exact range across redirects and reject fallback", async () => {
  const bytes = Buffer.from("first-membersecond-member");
  const identity = dataIdentity(bytes);
  const github = new FakeGitHub();
  const writer = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: github.fetch,
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await writer.writeMarketDataAsset(identity, bytes);

  const ranges = [];
  const encodings = [];
  const reader = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => {
      const url = new URL(target);
      if (url.hostname === "github.com") {
        ranges.push(new Headers(init.headers).get("range"));
        encodings.push(new Headers(init.headers).get("accept-encoding"));
        return new Response(null, { status: 302, headers: { location: "https://objects.example/asset" } });
      }
      if (url.hostname === "objects.example") {
        ranges.push(new Headers(init.headers).get("range"));
        encodings.push(new Headers(init.headers).get("accept-encoding"));
        return new Response(bytes.subarray(12, 18), {
          status: 206,
          headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
        });
      }
      return github.fetch(target, init);
    },
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  assert.equal((await reader.readMarketDataAsset(identity, { from: 12, until: 18 })).toString("utf8"), "second");
  assert.deepEqual(ranges, ["bytes=12-17", "bytes=12-17"]);
  assert.deepEqual(encodings, ["identity", "identity"]);

  const ignored = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => (
      new URL(target).hostname === "github.com" ? new Response(bytes) : github.fetch(target, init)
    ),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  await assert.rejects(
    ignored.readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof GitHubStorageError
      && error.operation === "download_public"
      && error.reason === "request_rejected",
  );

  const contradictory = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => (
      new URL(target).hostname === "github.com"
        ? new Response(bytes.subarray(12, 18), { status: 206, headers: { "content-range": `bytes 11-16/${bytes.byteLength}` } })
        : github.fetch(target, init)
    ),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  await assert.rejects(
    contradictory.readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof StoredDataIntegrityError,
  );

  const contradictoryLength = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => (
      new URL(target).hostname === "github.com"
        ? new Response(bytes.subarray(12, 18), {
          status: 206,
          headers: {
            "content-length": "7",
            "content-range": `bytes 12-17/${bytes.byteLength}`,
          },
        })
        : github.fetch(target, init)
    ),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  await assert.rejects(
    contradictoryLength.readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof StoredDataIntegrityError,
  );

  const invalidRedirect = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => (
      new URL(target).hostname === "github.com"
        ? new Response(null, { status: 302, headers: { location: "https://[" } })
        : github.fetch(target, init)
    ),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  await assert.rejects(
    invalidRedirect.readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof GitHubStorageError
      && error.reason === "invalid_response"
      && error.invalidResponseDetail === "redirect",
  );
});

test("a redirected public Range follows 503 Retry-After in its own retry budget", async (t) => {
  for (const seconds of [2, 120]) {
    await t.test(`${seconds}s`, async () => {
      const bytes = Buffer.from("first-membersecond-member");
      const identity = dataIdentity(bytes);
      const range = { from: 12, until: 18 };
      const requests = [];
      let now = 0;
      let unavailable = true;
      const store = new GitHubReleaseStore({
        repository: "owner/index",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: 1_000_000,
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        waitImplementation: async (milliseconds) => { now += milliseconds; },
        fetchImplementation: async (target, init) => {
          const host = new URL(target).hostname;
          requests.push({ host, now, range: new Headers(init.headers).get("range") });
          if (host === "github.com") {
            return new Response(null, { status: 302, headers: { location: "https://objects.example/asset" } });
          }
          if (unavailable) {
            unavailable = false;
            return new Response(null, { status: 503, headers: { "retry-after": String(seconds) } });
          }
          return new Response(bytes.subarray(range.from, range.until), {
            status: 206,
            headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
          });
        },
      });
      const result = await store.readMarketDataAsset(identity, range).catch((error) => error);
      const expected = [
        { host: "github.com", now: 0, range: "bytes=12-17" },
        { host: "objects.example", now: 0, range: "bytes=12-17" },
      ];
      if (seconds <= 60) {
        expected.push(...expected.map((request) => ({ ...request, now: seconds * 1_000 })));
        assert.deepEqual(result, bytes.subarray(range.from, range.until));
      }
      assert.deepEqual(requests, expected);
      if (seconds > 60) {
        assert.equal(now, 0);
        assert.ok(result instanceof GitHubStorageError);
        assert.equal(result.reason, "transient_http");
      }
    });
  }
});

test("a public Range answered with the asset host's non-standard 618 retries through a new redirect", async () => {
  const bytes = Buffer.from("first-membersecond-member");
  const identity = dataIdentity(bytes);
  const range = { from: 12, until: 18 };
  const requests = [];
  let now = 0;
  let signed = 0;
  const store = new GitHubReleaseStore({
    repository: "owner/index",
    userAgent: "robinhood-token-index",
    maximumArtifactBytes: 1_000_000,
    utcNowImplementation: () => now,
    elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
    waitImplementation: async (milliseconds) => { now += milliseconds; },
    fetchImplementation: async (target) => {
      const url = new URL(target);
      requests.push({ host: url.hostname, path: url.pathname, now });
      if (url.hostname === "github.com") {
        signed += 1;
        return new Response(null, { status: 302, headers: { location: `https://objects.example/signed-${signed}` } });
      }
      // Fetch's Response constructor refuses statuses above 599; the observed host still sends one.
      if (url.pathname === "/signed-1") {
        return { status: 618, ok: false, headers: new Headers({ "retry-after": "0" }), body: null };
      }
      return new Response(bytes.subarray(range.from, range.until), {
        status: 206,
        headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
      });
    },
  });
  assert.deepEqual(await store.readMarketDataAsset(identity, range), bytes.subarray(range.from, range.until));
  assert.deepEqual(requests.map(({ host, path, now }) => `${now} ${host}${path}`), [
    `0 github.com/owner/index/releases/download/${identity.releaseTag}/${identity.assetName}`,
    "0 objects.example/signed-1",
    `1000 github.com/owner/index/releases/download/${identity.releaseTag}/${identity.assetName}`,
    "1000 objects.example/signed-2",
  ]);
});

test("UTC correction does not shorten a relative GitHub redirect wait", async () => {
  const bytes = Buffer.from("first-membersecond-member");
  const identity = dataIdentity(bytes);
  let elapsed = 0;
  let utc = 10_000;
  const sent = [];
  const store = new GitHubReleaseStore({
    repository: "owner/index",
    userAgent: "robinhood-token-index",
    maximumArtifactBytes: 1_000_000,
    utcNowImplementation: () => utc,
    elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
    waitImplementation: async (milliseconds) => { elapsed += milliseconds; utc += milliseconds; },
    fetchImplementation: async (_url, init) => {
      sent.push(elapsed);
      assert.equal(new Headers(init.headers).get("range"), "bytes=12-17");
      if (sent.length === 1) {
        return new Response(new ReadableStream({ cancel() { utc += 1_000; } }), {
          status: 302, headers: { location: "https://objects.example/asset", "retry-after": "5" },
        });
      }
      return new Response(bytes.subarray(12, 18), {
        status: 206, headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
      });
    },
  });
  assert.deepEqual(await store.readMarketDataAsset(identity, { from: 12, until: 18 }), bytes.subarray(12, 18));
  assert.deepEqual(sent, [0, 5_000]);
});

test("public Range redirects confirm their absolute deadline at fetch handoff", async (t) => {
  for (const rollback of [false, true]) {
    await t.test(rollback ? "UTC moves back after the deadline check" : "UTC stays steady", async () => {
      const bytes = Buffer.from("first-membersecond-member");
      const epoch = Date.parse("2026-12-02T00:00:00.000Z");
      const deadline = epoch + 2_000;
      let elapsed = 0;
      let utcOffset = 0;
      let rollbackScheduled = false;
      const requests = [];
      const store = new GitHubReleaseStore({
        repository: "owner/index",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: 1_000_000,
        utcNowImplementation: () => {
          const utc = epoch + elapsed + utcOffset;
          if (rollback && !rollbackScheduled && utc === deadline) {
            rollbackScheduled = true;
            queueMicrotask(() => { utcOffset -= 1_000; });
          }
          return utc;
        },
        elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
        waitImplementation: async (milliseconds) => { elapsed += milliseconds; },
        fetchImplementation: async (target, init) => {
          requests.push({
            host: new URL(target).hostname,
            utc: epoch + elapsed + utcOffset,
            range: new Headers(init.headers).get("range"),
          });
          if (requests.length === 1) {
            return new Response(null, { status: 302, headers: {
              location: "https://objects.example/asset", "retry-after": new Date(deadline).toUTCString(),
            } });
          }
          return new Response(bytes.subarray(12, 18), {
            status: 206, headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
          });
        },
      });
      assert.deepEqual(await store.readMarketDataAsset(dataIdentity(bytes), { from: 12, until: 18 }), bytes.subarray(12, 18));
      assert.equal(utcOffset, rollback ? -1_000 : 0);
      assert.deepEqual(requests, [
        { host: "github.com", utc: epoch, range: "bytes=12-17" },
        { host: "objects.example", utc: deadline, range: "bytes=12-17" },
      ]);
      assert.equal(elapsed, rollback ? 3_000 : 2_000);
    });
  }
});

test("GitHub reconciliation checks relative waits and UTC resets before sending", async (t) => {
  const cases = [
    { name: "relative only", retryAfter: "5", shift: 1_000, expected: 5_000 },
    { name: "reset corrected into the wait budget", resetAfter: 61_000, shift: 1_000, expected: 60_000 },
    { name: "relative constraint is later", retryAfter: "5", resetAfter: 7_000, shift: 3_000, expected: 5_000 },
    { name: "UTC constraint is later", retryAfter: "5", resetAfter: 7_000, shift: -1_000, expected: 8_000 },
  ];
  for (const { name, retryAfter, resetAfter, shift, expected } of cases) {
    await t.test(name, async () => {
      const github = new FakeGitHub();
      const bytes = Buffer.from("clock correction");
      const identity = dataIdentity(bytes);
      let elapsed = 0;
      let utc = 1_800_000_000_000;
      let limited = false;
      const afterLimit = [];
      const store = new GitHubReleaseStore({
        repository: "owner/index", userAgent: "robinhood-token-index",
        maximumArtifactBytes: 1_000_000, token: "test-token",
        utcNowImplementation: () => utc,
        elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
        waitImplementation: async (milliseconds) => { elapsed += milliseconds; utc += milliseconds; },
        fetchImplementation: async (url, init) => {
          if (limited) afterLimit.push({ method: init.method, elapsed });
          if (!limited && init.method === "POST" && new URL(url).pathname === "/repos/owner/index/releases") {
            limited = true;
            const headers = {};
            if (retryAfter !== undefined) headers["retry-after"] = retryAfter;
            if (resetAfter !== undefined) {
              headers["x-ratelimit-remaining"] = "0";
              headers["x-ratelimit-reset"] = String((utc + resetAfter) / 1_000);
            }
            return new Response(new ReadableStream({ cancel() { utc += shift; } }), { status: 429, headers });
          }
          return github.fetch(url, init);
        },
      });
      assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
      assert.deepEqual(afterLimit[0], { method: "GET", elapsed: expected });
    });
  }
});

test("GitHub write spacing and full download timeout count elapsed time", async (t) => {
  const github = new FakeGitHub();
  const bytes = Buffer.from("elapsed clock");
  const identity = dataIdentity(bytes);
  const options = { repository: "owner/index", userAgent: "robinhood-token-index", maximumArtifactBytes: 1_000_000 };
  await t.test("writes", async () => {
    let elapsed = 0;
    let utc = 10_000;
    const writes = [];
    const store = new GitHubReleaseStore({
      ...options, token: "test-token", minimumMutationIntervalMilliseconds: 1_500,
      utcNowImplementation: () => utc,
      elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
      waitImplementation: async (milliseconds) => { elapsed += milliseconds; },
      fetchImplementation: (target, init) => {
        if (init.method === "POST") {
          writes.push(elapsed);
          if (writes.length === 1) utc += 2_000;
        }
        return github.fetch(target, init);
      },
    });
    assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
    assert.deepEqual(writes, [0, 1_500]);
  });
  for (const firstHop of [29_500, 30_000]) {
    await t.test(`download after ${firstHop}ms first hop`, async () => {
      let elapsed = 0;
      let utc = 10_000;
      const objects = [];
      const store = new GitHubReleaseStore({
        ...options,
        utcNowImplementation: () => utc,
        elapsedNowImplementation: () => BigInt(elapsed) * 1_000_000n,
        waitImplementation: async (milliseconds) => { elapsed += milliseconds; utc += milliseconds; },
        fetchImplementation: (target, init) => {
          const { hostname } = new URL(target);
          if (hostname === "github.com") {
            elapsed += firstHop;
            utc += firstHop + 1_000;
            return new Response(null, { status: 302, headers: { location: "https://objects.example/asset" } });
          }
          if (hostname === "objects.example") {
            objects.push(elapsed);
            return new Response(bytes);
          }
          return github.fetch(target, init);
        },
      });
      if (firstHop === 30_000) {
        await assert.rejects(store.readMarketDataAsset(identity), { reason: "transport" });
        assert.deepEqual(objects, []);
      } else {
        assert.deepEqual(await store.readMarketDataAsset(identity), bytes);
        assert.deepEqual(objects, [firstHop]);
      }
    });
  }
});

test("public Range redirect delays share the retry budget before the next request", async (t) => {
  const cases = [
    { name: "short redirect", responses: [[302, new Date(2_000).toUTCString()], [206]], times: [0, 2_000], hosts: ["github.com", "objects.example"] },
    { name: "long redirect", responses: [[302, "120"]], times: [0], hosts: ["github.com"], error: "transient_http" },
    { name: "redirect then over-budget retry", responses: [[302, "30"], [503, "40"]], times: [0, 30_000], hosts: ["github.com", "objects.example"], error: "transient_http" },
    { name: "retry then over-budget redirect", responses: [[503, "40"], [302, "30"]], times: [0, 40_000], hosts: ["github.com", "github.com"], error: "transient_http" },
    { name: "retry then redirect at the limit", responses: [[503, "30"], [302, "30"], [206]], times: [0, 30_000, 60_000], hosts: ["github.com", "github.com", "objects.example"] },
    { name: "cancelled while waiting", responses: [[302, "2"]], times: [0], hosts: ["github.com"], cancel: true },
  ];
  for (const { name, responses, times, hosts, error, cancel } of cases) {
    await t.test(name, async () => {
      const bytes = Buffer.from("first-membersecond-member");
      const identity = dataIdentity(bytes);
      const requests = [];
      const controller = new AbortController();
      const cancellation = new Error("fixture cancellation");
      let now = 0;
      const store = new GitHubReleaseStore({
        repository: "owner/index",
        userAgent: "robinhood-token-index",
        maximumArtifactBytes: 1_000_000,
        signal: controller.signal,
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        waitImplementation: async (milliseconds) => {
          if (cancel) controller.abort(cancellation);
          else now += milliseconds;
        },
        fetchImplementation: async (target, init) => {
          const [status, delay] = responses[requests.length] ?? [404];
          requests.push({ host: new URL(target).hostname, now, range: new Headers(init.headers).get("range") });
          const headers = {};
          if (status === 302) headers.location = "https://objects.example/asset";
          if (delay !== undefined) headers["retry-after"] = delay;
          if (status === 206) headers["content-range"] = `bytes 12-17/${bytes.byteLength}`;
          return new Response(status === 206 ? bytes.subarray(12, 18) : null, { status, headers });
        },
      });
      const result = await store.readMarketDataAsset(identity, { from: 12, until: 18 }).catch((failure) => failure);
      assert.deepEqual(requests, times.map((now, index) => ({ host: hosts[index], now, range: "bytes=12-17" })));
      if (cancel) assert.equal(result, cancellation);
      else if (error) assert.equal(result.reason, error);
      else assert.deepEqual(result, bytes.subarray(12, 18));
    });
  }
});

test("full asset downloads honor redirect waits and remove authorization across origins", async (t) => {
  for (const authenticated of [false, true]) {
    for (const seconds of [2, 120]) {
      await t.test(`${authenticated ? "authenticated" : "public"} with ${seconds}s`, async () => {
        const bytes = Buffer.from("packed-market-data");
        const identity = dataIdentity(bytes);
        const github = new FakeGitHub();
        const options = { repository: "owner/index", userAgent: "robinhood-token-index", maximumArtifactBytes: 1_000_000 };
        const seed = new GitHubReleaseStore({ ...options, token: "test-token", fetchImplementation: github.fetch });
        await seed.writeMarketDataAsset(identity, bytes);
        const trace = [];
        let now = 0;
        const origin = authenticated ? "api.github.com" : "github.com";
        const store = new GitHubReleaseStore({
          ...options,
          token: authenticated ? "test-token" : undefined,
          utcNowImplementation: () => now,
          elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
          waitImplementation: async (ms) => { now += ms; },
          fetchImplementation: async (target, init) => {
            const { hostname, pathname } = new URL(target);
            if (hostname === "github.com" || pathname === "/repos/owner/index/releases/assets/1" || pathname === "/artifact" || pathname === "/back") {
              trace.push({ host: hostname, now, authorized: new Headers(init.headers).has("authorization") });
              if (pathname === "/back") return new Response(bytes);
              if (pathname === "/artifact") {
                return new Response(null, { status: 302, headers: { location: `https://${origin}/back` } });
              }
              return new Response(null, {
                status: 302, headers: { location: "https://objects.example/artifact", "retry-after": String(seconds) },
              });
            }
            return github.fetch(target, init);
          },
        });
        const result = await store.readMarketDataAsset(identity).catch((error) => error);
        const starting = { host: origin, now: 0, authorized: authenticated };
        if (seconds > 60) {
          assert.deepEqual(trace, [starting]);
          assert.equal(result.reason, "transient_http");
          assert.equal(now, 0);
        } else {
          assert.deepEqual(trace, [
            starting, { host: "objects.example", now: 2_000, authorized: false },
            { host: origin, now: 2_000, authorized: false },
          ]);
          assert.deepEqual(result, bytes);
        }
      });
    }
  }
});

test("GitHub retry waits share one cumulative delay budget", async () => {
  const waits = [];
  let now = 1_700_000_000_000;
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async () => new Response(null, {
      status: 429,
      headers: { "retry-after": "60" },
    }),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    utcNowImplementation: () => now,
    elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
    waitImplementation: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
    },
  });
  await assert.rejects(
    store.listMarketDataAssets("market-data-2026-08-s1"),
    (error) => error instanceof GitHubStorageError && error.reason === "rate_limited",
  );
  assert.deepEqual(waits, [60_000]);
});

test("GitHub creation and upload reconcile only after an admissible server wait", async (t) => {
  const responses = [
    { status: 429, header: "2", seconds: 2 },
    { status: 429, header: "120", seconds: 120 },
    { status: 503, header: "2", seconds: 2 },
    { status: 503, header: new Date(2_000).toUTCString(), seconds: 2 },
    { status: 503, header: "120", seconds: 120 },
  ];
  for (const creation of [true, false]) {
    for (const { status, header, seconds } of responses) {
      await t.test(`${creation ? "Release creation" : "asset upload"} after ${status} with ${header}`, async () => {
        const bytes = Buffer.from("packed-market-data");
        const identity = dataIdentity(bytes);
        const github = new FakeGitHub();
        if (!creation) {
          await github.fetch("https://api.github.com/repos/owner/index/releases", {
            method: "POST",
            body: JSON.stringify({ tag_name: identity.releaseTag }),
          });
        }
        let now = 0;
        let limited = false;
        const afterLimit = [];
        const store = new GitHubReleaseStore({
          userAgent: "robinhood-token-index",
          fetchImplementation: async (target, init) => {
            if (limited) afterLimit.push({ method: init.method, now });
            if (!limited && init.method === "POST") {
              limited = true;
              return new Response(null, { status, headers: { "retry-after": header } });
            }
            return github.fetch(target, init);
          },
          maximumArtifactBytes: 1_000_000,
          repository: "owner/index",
          token: "test-token",
          utcNowImplementation: () => now,
          elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
          waitImplementation: async (milliseconds) => { now += milliseconds; },
        });
        if (seconds > 60) {
          const error = await store.writeMarketDataAsset(identity, bytes).then(() => null, (failure) => failure);
          assert.deepEqual(afterLimit, []);
          assert.equal(now, 0);
          assert.ok(error instanceof GitHubStorageError);
          assert.equal(error.reason, status === 429 ? "rate_limited" : "transient_http");
        } else {
          assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
          assert.deepEqual(afterLimit.slice(0, 2), [{ method: "GET", now: 2_000 }, { method: "POST", now: 2_000 }]);
        }
      });
    }
  }
});

test("GitHub honors both retry headers when the primary quota is exhausted", async () => {
  for (const remaining of ["0", "1"]) {
    const requestTimes = [];
    let now = 1_700_000_000_000;
    const reset = now / 1_000 + 120;
    const store = new GitHubReleaseStore({
      userAgent: "robinhood-token-index",
      fetchImplementation: async () => {
        requestTimes.push(now);
        return requestTimes.length > 1 ? new Response(null, { status: 404 }) : new Response(null, {
          status: 429,
          headers: { "retry-after": "1", "x-ratelimit-remaining": remaining, "x-ratelimit-reset": String(reset) },
        });
      },
      maximumArtifactBytes: 1_000_000,
      repository: "owner/index",
      utcNowImplementation: () => now,
      elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
      waitImplementation: async (milliseconds) => { now += milliseconds; },
    });
    const listed = store.listMarketDataAssets("market-data-catalog");
    if (remaining === "0") {
      await assert.rejects(listed, { reason: "rate_limited" });
      assert.deepEqual(requestTimes, [1_700_000_000_000]);
    } else {
      assert.deepEqual(await listed, []);
      assert.deepEqual(requestTimes, [1_700_000_000_000, 1_700_000_001_000]);
    }
  }
});

test("GitHub upload and its recovery listing share the same remaining delay budget", async (t) => {
  for (const [uploadStatus, recoveryStatus] of [[429, 429], [503, 429], [429, 503]]) {
    await t.test(`${uploadStatus} upload then ${recoveryStatus} recovery`, async () => {
      const bytes = Buffer.from("packed-market-data");
      const identity = dataIdentity(bytes);
      const github = new FakeGitHub();
      await github.fetch("https://api.github.com/repos/owner/index/releases", {
        method: "POST",
        body: JSON.stringify({ tag_name: identity.releaseTag }),
      });
      let now = 0;
      let uploadAttempted = false;
      const recoveryRequests = [];
      const store = new GitHubReleaseStore({
        userAgent: "robinhood-token-index",
        fetchImplementation: async (target, init) => {
          if (uploadAttempted) {
            recoveryRequests.push({ method: init.method, now });
            return new Response(null, { status: recoveryStatus, headers: { "retry-after": "30" } });
          }
          if (init.method === "POST") {
            uploadAttempted = true;
            return new Response(null, { status: uploadStatus, headers: { "retry-after": "40" } });
          }
          return github.fetch(target, init);
        },
        maximumArtifactBytes: 1_000_000,
        repository: "owner/index",
        token: "test-token",
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        waitImplementation: async (milliseconds) => { now += milliseconds; },
      });
      const error = await store.writeMarketDataAsset(identity, bytes).then(() => null, (failure) => failure);
      assert.deepEqual(recoveryRequests, [{ method: "GET", now: 40_000 }]);
      assert.equal(now, 40_000);
      assert.ok(error instanceof GitHubStorageError);
      assert.equal(error.reason, recoveryStatus === 429 ? "rate_limited" : "transient_http");
    });
  }
});

test("an uncertain market-data upload is reconciled without a duplicate mutation", async (t) => {
  for (const [retryAfter, reconcileAt] of [[undefined, 0], ["-1", 0], ["2", 2_000]]) {
    await t.test(retryAfter ?? "no Retry-After", async () => {
      const bytes = Buffer.from("packed-market-data");
      const identity = dataIdentity(bytes);
      const github = new FakeGitHub();
      let responseLost = false;
      let now = 0;
      const afterFailure = [];
      const store = new GitHubReleaseStore({
        userAgent: "robinhood-token-index",
        fetchImplementation: async (target, init = {}) => {
          if (responseLost) afterFailure.push({ method: init.method, now });
          if (!responseLost && init.method === "POST" && new URL(target).hostname === "uploads.github.com") {
            const response = await github.fetch(target, init);
            assert.equal(response.status, 201);
            responseLost = true;
            return new Response(null, {
              status: 503,
              headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
            });
          }
          return github.fetch(target, init);
        },
        maximumArtifactBytes: 1_000_000,
        repository: "owner/index",
        token: "test-token",
        utcNowImplementation: () => now,
        elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
        waitImplementation: async (milliseconds) => { now += milliseconds; },
      });
      assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
      assert.deepEqual(afterFailure[0], { method: "GET", now: reconcileAt });
      assert.equal(github.requests.filter((request) => (
        request.method === "POST" && new URL(request.target).hostname === "uploads.github.com"
      )).length, 1);
    });
  }
});

test("GitHub distinguishes unsent, rejected, unacknowledged, and acknowledged POSTs", async (t) => {
  const scenarios = [
    { kind: "before send", reason: "transport" },
    { kind: "access denied", reason: "access_denied" },
    { kind: "lost acknowledgement" },
    { kind: "body lost after acknowledgement", reason: "transport" },
  ];
  for (const operation of ["Release creation", "asset upload"]) {
    for (const { kind, reason } of scenarios) {
      await t.test(`${operation}: ${kind}`, async () => {
        const bytes = Buffer.from("new candidate artifact");
        const identity = dataIdentity(bytes);
        const github = new FakeGitHub();
        const requests = [];
        let stoppedBeforeSend = false;
        let scenarioApplied = false;
        let observedStart = 0;
        const upload = operation === "asset upload";
        const store = new GitHubReleaseStore({
          userAgent: "robinhood-token-index",
          repository: "owner/index",
          token: "test-token",
          maximumArtifactBytes: 1_000_000,
          utcNowImplementation: () => 0,
          elapsedNowImplementation: () => BigInt(0) * 1_000_000n,
          minimumMutationIntervalMilliseconds: kind === "before send" ? 1_500 : 0,
          waitImplementation: async () => {
            if (!stoppedBeforeSend) observedStart = requests.length;
            stoppedBeforeSend = true;
            throw new Error("fixture send delay interrupted");
          },
          fetchImplementation: async (target, init) => {
            const { hostname, pathname } = new URL(target);
            requests.push({ method: init.method, hostname, pathname });
            const candidatePost = init.method === "POST" && (upload
              ? hostname === "uploads.github.com" && Buffer.from(init.body).equals(bytes)
              : pathname === "/repos/owner/index/releases" && JSON.parse(init.body).tag_name === identity.releaseTag);
            if (candidatePost && !scenarioApplied) {
              scenarioApplied = true;
              observedStart = requests.length;
              if (kind === "access denied") return new Response(null, { status: 403 });
              const response = await github.fetch(target, init);
              assert.equal(response.status, 201);
              if (kind === "lost acknowledgement") throw new Error("fixture response lost before headers");
              if (kind === "body lost after acknowledgement") {
                return new Response(new ReadableStream({
                  start(controller) { controller.error(new Error("fixture response body lost")); },
                }), { status: 201 });
              }
              return response;
            }
            return github.fetch(target, init);
          },
        });
        if (upload || kind === "before send") {
          const seedTag = upload ? identity.releaseTag : "market-data-2026-09-s1";
          await github.fetch("https://api.github.com/repos/owner/index/releases", {
            method: "POST",
            body: JSON.stringify({ tag_name: seedTag }),
          });
          if (kind === "before send") {
            const seedBytes = Buffer.from("previous artifact");
            await store.writeMarketDataAsset({ ...dataIdentity(seedBytes), releaseTag: seedTag }, seedBytes);
          }
        }
        const result = await store.writeMarketDataAsset(identity, bytes).catch((error) => error);
        assert.equal(kind === "before send" ? stoppedBeforeSend : scenarioApplied, true);
        if (reason !== undefined) {
          assert.deepEqual(requests.slice(observedStart), []);
          assert.equal(result.reason, reason);
        } else {
          assert.deepEqual(result, bytes);
          assert.equal(requests.slice(observedStart).filter(({ method, hostname }) => (
            method === "POST" && (upload || hostname === "api.github.com")
          )).length, 0);
        }
      });
    }
  }
});

test("GitHub reconciles a duplicate target and rejects an unrelated Release creation error", async (t) => {
  for (const mode of ["Release tag conflict", "asset filename conflict", "generic Release validation failure"]) {
    await t.test(mode, async () => {
      const bytes = Buffer.from("packed-market-data");
      const identity = dataIdentity(bytes);
      const github = new FakeGitHub();
      const requestsAfterFailure = [];
      const assetConflict = mode === "asset filename conflict";
      let observed = false;
      if (assetConflict) {
        await github.fetch("https://api.github.com/repos/owner/index/releases", {
          method: "POST",
          body: JSON.stringify({ tag_name: identity.releaseTag }),
        });
      }
      const store = new GitHubReleaseStore({
        userAgent: "robinhood-token-index",
        repository: "owner/index",
        token: "test-token",
        maximumArtifactBytes: 1_000_000,
        fetchImplementation: async (target, init) => {
          const { hostname } = new URL(target);
          if (observed) requestsAfterFailure.push({ method: init.method, hostname });
          const response = await github.fetch(target, init);
          if (observed || init.method !== "POST") return response;
          assert.equal(response.status, 201);
          observed = true;
          if (assetConflict) return jsonResponse({ message: "already_exists" }, 422);
          const code = mode === "Release tag conflict" ? "already_exists" : "invalid";
          return jsonResponse({ errors: [{ resource: "Release", field: "tag_name", code }] }, 422);
        },
      });
      const result = await store.writeMarketDataAsset(identity, bytes).catch((error) => error);
      assert.equal(observed, true);
      if (mode === "generic Release validation failure") {
        assert.deepEqual(requestsAfterFailure, []);
        assert.equal(result.reason, "request_rejected");
      } else {
        assert.equal(requestsAfterFailure[0].method, "GET");
        assert.deepEqual(result, bytes);
        assert.equal(github.requests.filter(({ method, target }) => (
          method === "POST" && new URL(target).hostname === (assetConflict ? "uploads.github.com" : "api.github.com")
        )).length, 1);
      }
    });
  }
});

test("GitHub stops after the first contradictory verification of an acknowledged upload", async (t) => {
  for (const failure of ["403", "different bytes", "wrong asset identity"]) {
    await t.test(failure, async () => {
      const bytes = Buffer.from("packed-market-data");
      const identity = dataIdentity(bytes);
      const github = new FakeGitHub();
      const requestsAfterFailure = [];
      let observedFailure = false;
      let assetPath;
      const store = new GitHubReleaseStore({
        userAgent: "robinhood-token-index",
        repository: "owner/index",
        token: "test-token",
        maximumArtifactBytes: 1_000_000,
        fetchImplementation: async (target, init) => {
          const { hostname, pathname } = new URL(target);
          if (observedFailure) requestsAfterFailure.push({ method: init.method, pathname });
          const response = await github.fetch(target, init);
          if (hostname === "uploads.github.com" && init.method === "POST") {
            assert.equal(response.status, 201);
            const asset = await response.clone().json();
            assetPath = `/repos/owner/index/releases/assets/${asset.id}`;
            if (failure === "wrong asset identity") {
              observedFailure = true;
              return jsonResponse({ ...asset, name: "different.bin" }, 201);
            }
          }
          if (pathname === assetPath && !observedFailure) {
            observedFailure = true;
            return failure === "403" ? new Response(null, { status: 403 }) : new Response(Buffer.alloc(bytes.length));
          }
          return response;
        },
      });
      const result = await store.writeMarketDataAsset(identity, bytes).catch((error) => error);
      assert.equal(observedFailure, true);
      assert.deepEqual(requestsAfterFailure, []);
      assert.equal(result.reason, { "403": "access_denied", "different bytes": "immutable_conflict", "wrong asset identity": "invalid_response" }[failure]);
    });
  }
});

test("GitHub storage normalizes every admitted unfinished upload state", async () => {
  const releaseTag = "market-data-index-s1";
  const storeForState = (providerState) => new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target) => {
      const url = new URL(target);
      if (url.pathname.includes("/releases/tags/")) {
        return jsonResponse({ draft: false, id: 1, immutable: false, tag_name: releaseTag });
      }
      return jsonResponse([{
        digest: null,
        id: 2,
        name: "index-incomplete.bin",
        size: 1,
        state: providerState,
      }]);
    },
    maximumArtifactBytes: 2_000_000,
    repository: "owner/index",
  });
  for (const providerState of ["open", "starter"]) {
    assert.deepEqual(await storeForState(providerState).listMarketDataAssets(releaseTag), [{
      assetName: "index-incomplete.bin",
      bytes: 1,
      sha256: null,
      state: "incomplete",
    }]);
  }
  await assert.rejects(storeForState("unknown").listMarketDataAssets(releaseTag), (error) => (
    error instanceof GitHubStorageError
      && error.reason === "invalid_response"
      && error.invalidResponseDetail === "asset_metadata"
      && error.message.includes("detail=asset_metadata")
  ));
});

test("a non-empty unfinished upload is removed before the same asset is retried", async () => {
  const bytes = Buffer.from("packed-market-data");
  const identity = dataIdentity(bytes);
  const github = new FakeGitHub();
  let leaveIncompleteUpload = true;
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => {
      if (leaveIncompleteUpload && init.method === "POST" && new URL(target).hostname === "uploads.github.com") {
        const response = await github.fetch(target, init);
        assert.equal(response.status, 201);
        const asset = github.releases.get(identity.releaseTag).assets.get(identity.assetName);
        asset.state = "starter";
        asset.digest = null;
        leaveIncompleteUpload = false;
        return jsonResponse({ message: "Bad Gateway" }, 502);
      }
      return github.fetch(target, init);
    },
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
    waitImplementation: async () => {},
  });
  assert.deepEqual(await store.writeMarketDataAsset(identity, bytes), bytes);
  assert.equal(github.requests.filter((request) => (
    request.method === "POST" && new URL(request.target).hostname === "uploads.github.com"
  )).length, 2);
  assert.equal(github.requests.some((request) => request.method === "DELETE"), true);
});

test("exact market-data deletion rejects contradictory remote identity", async () => {
  const bytes = Buffer.from("packed-market-data");
  const identity = dataIdentity(bytes);
  const github = new FakeGitHub();
  const writer = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: github.fetch,
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await writer.writeMarketDataAsset(identity, bytes);
  github.releases.get(identity.releaseTag).assets.get(identity.assetName).digest = `sha256:${"0".repeat(64)}`;
  const restarted = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: github.fetch,
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await assert.rejects(restarted.removeMarketDataAsset(identity), (error) => error instanceof StoredDataIntegrityError);
  assert.equal(github.releases.get(identity.releaseTag).assets.has(identity.assetName), true);
});

test("GitHub storage rejects a draft Release before writing an asset", async () => {
  const bytes = Buffer.from("packed-market-data");
  const identity = dataIdentity(bytes);
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async () => jsonResponse({
      draft: true,
      id: 1,
      immutable: false,
      tag_name: identity.releaseTag,
    }),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await assert.rejects(store.writeMarketDataAsset(identity, bytes), (error) => (
    error instanceof GitHubStorageError && error.reason === "invalid_response"
  ));
});

test("GitHub storage cannot admit an immutable Release through creation reconciliation", async () => {
  const bytes = Buffer.from("packed-market-data");
  const identity = dataIdentity(bytes);
  let created = false;
  const requests = [];
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => {
      const url = new URL(target);
      const method = init.method ?? "GET";
      requests.push({ host: url.hostname, method, path: url.pathname });
      if (method === "GET" && url.pathname.includes("/releases/tags/")) {
        return created
          ? jsonResponse({ draft: false, id: 1, immutable: false, tag_name: identity.releaseTag })
          : jsonResponse({ message: "Not Found" }, 404);
      }
      if (method === "POST" && url.pathname === "/repos/owner/index/releases") {
        created = true;
        return jsonResponse({ draft: false, id: 1, immutable: true, tag_name: identity.releaseTag }, 201);
      }
      throw new Error(`Unexpected request: ${method} ${target}`);
    },
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await assert.rejects(store.writeMarketDataAsset(identity, bytes), (error) => (
    error instanceof GitHubStorageError && error.reason === "immutable_conflict"
  ));
  assert.equal(requests.some((request) => request.host === "uploads.github.com"), false);
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "POST"]);
});

test("GitHub storage cannot delete from an immutable Release", async () => {
  const bytes = Buffer.from("packed-market-data");
  const identity = dataIdentity(bytes);
  const methods = [];
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async (target, init = {}) => {
      const url = new URL(target);
      const method = init.method ?? "GET";
      methods.push(method);
      if (url.pathname.includes("/releases/tags/")) {
        return jsonResponse({ draft: false, id: 1, immutable: true, tag_name: identity.releaseTag });
      }
      if (url.pathname === "/repos/owner/index/releases/1/assets") {
        return jsonResponse([{
          digest: `sha256:${identity.sha256}`,
          id: 1,
          name: identity.assetName,
          size: identity.bytes,
          state: "uploaded",
        }]);
      }
      throw new Error(`Unexpected request: ${method} ${target}`);
    },
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token: "test-token",
  });
  await assert.rejects(store.removeMarketDataAsset(identity), (error) => (
    error instanceof GitHubStorageError && error.reason === "immutable_conflict"
  ));
  assert.equal(methods.includes("DELETE"), false);
});

test("GitHub storage rejects invalid UTF-8 in a successful API response", async () => {
  const tag = "market-data-2026-08-s1";
  const bytes = Buffer.concat([
    Buffer.from(`{"draft":false,"id":1,"tag_name":"${tag}","ignored":"`, "utf8"),
    Buffer.from([0x80]),
    Buffer.from('"}', "utf8"),
  ]);
  const store = new GitHubReleaseStore({
    userAgent: "robinhood-token-index",
    fetchImplementation: async () => new Response(bytes),
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
  });
  await assert.rejects(store.listMarketDataAssets(tag), (error) => (
    error instanceof GitHubStorageError && error.reason === "invalid_response"
  ));
});
