import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { sha256Hex } from "../collector/canonical.mjs";
import { DirectoryStore } from "../storage/directory-store.mjs";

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
