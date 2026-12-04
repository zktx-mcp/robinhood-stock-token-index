import { canonicalBytes, decodeArtifact, encodeArtifact, sha256Hex } from "./canonical.mjs";
import { measureDiagnosticDuration } from "./diagnostics.mjs";
import {
  applyAssetMembershipTransition,
  marketDataPublicationAssetName,
  maximumMarketDataAssetsPerRelease,
  parsePublicationAssetName,
  physicalAssetIdentity,
  validatePhysicalAssetIdentity,
} from "./market-data-assets.mjs";
import {
  projectPhysicalIdentities,
  publicationRecordAssetIdentity,
  parseRootAssetName,
  rootAssetIdentity,
  decodeStoredMember,
  validatePublicationRecord,
  validateSelectedRoot,
} from "./market-data-files.mjs";
import { createMarketDataReader } from "./market-data-reader.mjs";
import {
  validateLogicalTransition,
  validateMembershipTransitionAgainstLogical,
} from "./market-data-recording.mjs";
import {
  changedLogicalIds,
  expandChangedReferenceClosure,
  selectedLogicalAssetMap,
  validateMarketDataSelectionClosure,
  validateSelectionStateProjection,
} from "./market-data-selection.mjs";
import { StoredDataIntegrityError } from "../storage/storage-error.mjs";
import { baseDayLogicalId, baseMonthLogicalId, parseMarketDataLogicalId } from "./market-data-file-identity.mjs";
import { verifyMarketDataMonths } from "./market-data-verifier.mjs";
import { validateSharedCollectionRepair } from "./shared-collection-plan.mjs";

export class PendingPublicationMismatchError extends Error {
  constructor() {
    super("Regenerated publication differs from the pending replay.");
    this.name = "PendingPublicationMismatchError";
  }
}

function sameValue(left, right) {
  return canonicalBytes(left).equals(canonicalBytes(right));
}

function throwIfCancelled(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("Publication cancellation signal is invalid.");
  signal?.throwIfAborted();
}

function identityKey(value) {
  return `${value.sha256}:${value.releaseTag}:${value.assetName}:${value.bytes}`;
}

function sameIdentity(left, right) {
  return left !== null && right !== null && identityKey(left) === identityKey(right);
}

function sameSelection(left, right) {
  return left === null ? right === null : sameIdentity(left.identity, right?.identity ?? null);
}

function assetLocation(value) {
  return `${value.releaseTag}:${value.assetName}`;
}

function sortedIdentities(values) {
  return [...values].sort((left, right) => left.sha256.localeCompare(right.sha256));
}

function physicalByKey(values) {
  return new Map(values.map((value) => [identityKey(value), value]));
}

function validateMembershipTransition(previousAssets, nextAssets) {
  const previousByIdentity = new Map(previousAssets.map((entry) => [identityKey(entry), entry]));
  for (const next of nextAssets) {
    const previous = previousByIdentity.get(identityKey(next));
    if (previous === undefined) continue;
    const previousLogicalIds = new Set(previous.logicalIds);
    if (next.logicalIds.some((logicalId) => !previousLogicalIds.has(logicalId))) {
      throw new StoredDataIntegrityError();
    }
  }
}

function validatePublicationSequence(record, nextRoot = null) {
  const next = parseRootAssetName(record.nextRoot.assetName);
  const previous = record.previousRoot === null ? null : parseRootAssetName(record.previousRoot.assetName);
  const expected = previous === null ? 1 : previous.publicationSequence + 1;
  if (
    next === null
    || previous !== null && !Number.isSafeInteger(expected)
    || next.publicationSequence !== expected
    || nextRoot !== null && nextRoot.publicationSequence !== expected
  ) throw new StoredDataIntegrityError();
}

function validatePublicationEquation(record, nextRoot, configuration) {
  validatePublicationRecord(record);
  validatePublicationSequence(record, nextRoot);
  if (configuration.profile.format.revision !== null
    && !sameValue(record.finalizedBlock, nextRoot.finalizedBlock)) throw new StoredDataIntegrityError();
  validateMembershipTransition(record.previousAssets, nextRoot.assets);
  const previous = physicalByKey(projectPhysicalIdentities(record.previousAssets));
  const next = physicalByKey(projectPhysicalIdentities(nextRoot.assets));
  const expectedNew = sortedIdentities([...next].filter(([key]) => !previous.has(key)).map(([, value]) => value));
  const expectedSuperseded = sortedIdentities([
    ...[...previous].filter(([key]) => !next.has(key)).map(([, value]) => value),
    ...(record.previousRoot === null ? [] : [record.previousRoot]),
  ]);
  if (!sameValue(record.newAssets, expectedNew) || !sameValue(record.supersededAssets, expectedSuperseded)) {
    throw new StoredDataIntegrityError();
  }
}

function validatePendingOutsidePrevious(record) {
  validatePublicationSequence(record);
  const previous = physicalByKey(projectPhysicalIdentities(record.previousAssets));
  const nextRootKey = identityKey(record.nextRoot);
  if (previous.has(nextRootKey) || record.newAssets.some((identity) => previous.has(identityKey(identity)))) {
    throw new StoredDataIntegrityError();
  }
  if (record.newAssets.some((identity) => identityKey(identity) === nextRootKey)) throw new StoredDataIntegrityError();
}

function decodePublication(bytes, maximumBytes) {
  try {
    const decoded = decodeArtifact(bytes, maximumBytes);
    const value = validatePublicationRecord(decoded.value);
    return value;
  } catch (error) {
    if (error instanceof StoredDataIntegrityError) throw error;
    throw new StoredDataIntegrityError();
  }
}

function reader(configuration, store, maximumBytes) {
  return createMarketDataReader({ configuration, store, maximumBytes });
}

async function selectedRoot(configuration, store, maximumBytes) {
  return reader(configuration, store, maximumBytes).selectedRoot();
}

async function removeAll(store, identities, options, signal) {
  for (const identity of identities) {
    throwIfCancelled(signal);
    await store.removeMarketDataAsset(identity, options);
  }
}

async function optionalRoot(configuration, store, maximumBytes, identity) {
  const listed = (await store.listMarketDataAssets(identity.releaseTag))
    .find((asset) => asset.assetName === identity.assetName);
  if (listed === undefined) return null;
  if (listed.state !== "uploaded" || listed.bytes !== identity.bytes || listed.sha256 !== null && listed.sha256 !== identity.sha256) {
    throw new StoredDataIntegrityError();
  }
  const gzipBytes = await store.readMarketDataAsset(identity);
  try {
    const root = decodeArtifact(gzipBytes, maximumBytes).value;
    validateSelectedRoot(root, configuration);
    if (root.publicationSequence !== parseRootAssetName(identity.assetName)?.publicationSequence) throw new StoredDataIntegrityError();
    return Object.freeze({ gzipBytes, identity, root });
  } catch {
    throw new StoredDataIntegrityError();
  }
}

async function verifyRemoteSelectionTransition({
  configuration, maximumBytes, nextRoot, previousAssets, store, rootValue, expectedRoot, includeSelection = false,
}) {
  if (rootValue === null || !sameIdentity(rootValue.identity, nextRoot)
    || expectedRoot !== undefined && !sameValue(rootValue.root, expectedRoot)) throw new StoredDataIntegrityError();
  const marketDataReader = reader(configuration, store, maximumBytes);
  const selected = await marketDataReader.selection(rootValue);
  const statesByLogicalId = new Map(Object.entries(selected.root.baseCurrencies).map(([address, reference]) => (
    [reference.logicalId, { reference, value: selected.baseStates[address] }]
  )));
  const { references, values } = await validateMarketDataSelectionClosure({
    changedLogicalIds: changedLogicalIds(previousAssets, selected.root.assets),
    configuration,
    readLogicalFile: (reference) => {
      const state = statesByLogicalId.get(reference.logicalId);
      if (state !== undefined && sameValue(state.reference, reference)) return state.value;
      return marketDataReader.readLogicalMember(selected.root, reference);
    },
    root: selected.root,
  });
  if (!includeSelection) return selected;
  const day = selected.root.currentUntil.timestamp.slice(0, 10);
  const month = day.slice(0, 7);
  const verifiedCurrentFiles = new Map();
  for (const address of Object.keys(selected.baseStates)) {
    for (const logicalId of [baseDayLogicalId(address, day), baseMonthLogicalId(address, month)]) {
      const reference = references.get(logicalId);
      if (reference !== undefined) verifiedCurrentFiles.set(logicalId, Object.freeze({ reference, value: values.get(logicalId) }));
    }
  }
  return Object.freeze({ ...selected, verifiedCurrentFiles });
}

async function validateLocalSelectionTransition({ admittedConfiguration, maximumBytes, previousSelected, previousSelection, recording, store }) {
  const expectedRoot = encodeArtifact(recording.root);
  const expectedPublication = encodeArtifact(recording.publicationRecord);
  const decodedRoot = decodeArtifact(recording.encodedRoot.gzipBytes, maximumBytes);
  const decodedPublication = decodeArtifact(recording.encodedPublicationRecord.gzipBytes, maximumBytes);
  if (
    !recording.encodedRoot.gzipBytes.equals(expectedRoot.gzipBytes)
    || !recording.encodedPublicationRecord.gzipBytes.equals(expectedPublication.gzipBytes)
    || !sameValue(decodedRoot.value, recording.root)
    || !sameValue(decodedPublication.value, recording.publicationRecord)
    || !sameIdentity(rootAssetIdentity(recording.root.publicationSequence, expectedRoot.gzipBytes), recording.publicationRecord.nextRoot)
  ) throw new Error("Encoded market-data publication is inconsistent.");
  const localMembers = new Map();
  const physical = [];
  for (const packed of recording.packedAssets) {
    const identity = physicalAssetIdentity(packed.selectedAsset);
    if (
      packed.bytes.byteLength !== identity.bytes
      || sha256Hex(packed.bytes) !== identity.sha256
      || packed.references.length !== packed.selectedAsset.logicalIds.length
    ) {
      throw new Error("Packed market-data asset is inconsistent.");
    }
    let offset = 0;
    for (let index = 0; index < packed.references.length; index += 1) {
      const reference = packed.references[index];
      if (
        reference.from !== offset
        || reference.assetSha256 !== identity.sha256
        || reference.logicalId !== packed.selectedAsset.logicalIds[index]
        || reference.until > packed.bytes.byteLength
      ) throw new Error("Packed market-data member range is inconsistent.");
      if (localMembers.has(reference.logicalId)) throw new Error("Packed market-data logical ID is duplicated.");
      localMembers.set(reference.logicalId, Object.freeze({
        gzipBytes: packed.bytes.subarray(reference.from, reference.until),
        reference,
        value: decodeStoredMember(
          reference,
          packed.bytes.subarray(reference.from, reference.until),
          maximumBytes,
          admittedConfiguration.configuration,
        ),
      }));
      offset = reference.until;
    }
    if (offset !== packed.bytes.byteLength) throw new Error("Packed market-data asset has unowned bytes.");
    physical.push(identity);
  }
  if (!sameValue(sortedIdentities(physical), recording.publicationRecord.newAssets)) {
    throw new Error("Packed market-data assets differ from the publication record.");
  }
  validateLogicalTransition(recording.logicalTransition);
  validateMembershipTransitionAgainstLogical(recording.logicalTransition, recording.membershipTransition);
  if (localMembers.size !== recording.logicalTransition.replacements.length) {
    throw new Error("Packed members differ from the exact logical transition.");
  }
  for (const replacement of recording.logicalTransition.replacements) {
    const local = localMembers.get(replacement.logicalId);
    if (
      local === undefined
      || !local.gzipBytes.equals(replacement.gzipBytes)
      || local.reference.gzipSha256 !== replacement.gzipSha256
      || local.reference.jsonBytes !== replacement.jsonBytes.byteLength
      || local.reference.jsonSha256 !== replacement.jsonSha256
    ) throw new Error("Packed member differs from the exact logical transition.");
  }
  const expectedMembership = applyAssetMembershipTransition({
    packedAssets: recording.packedAssets,
    previousAssets: recording.publicationRecord.previousAssets,
    transition: recording.membershipTransition,
  });
  const expectedSuperseded = sortedIdentities([
    ...expectedMembership.supersededAssets,
    ...(recording.publicationRecord.previousRoot === null ? [] : [recording.publicationRecord.previousRoot]),
  ]);
  if (
    !sameValue(expectedMembership.nextAssets, recording.root.assets)
    || !sameValue(expectedMembership.newAssets, recording.publicationRecord.newAssets)
    || !sameValue(expectedSuperseded, recording.publicationRecord.supersededAssets)
  ) throw new Error("Recording membership transition differs from the candidate publication.");
  const marketDataReader = reader(admittedConfiguration.configuration, store, maximumBytes);
  const readNext = async (reference) => {
    if (reference === undefined) return null;
    const local = localMembers.get(reference.logicalId);
    if (local !== undefined) {
      if (!sameValue(local.reference, reference)) throw new StoredDataIntegrityError();
      return local.value;
    }
    if (previousSelected === null) throw new StoredDataIntegrityError();
    return marketDataReader.readLogicalMember(recording.root, reference);
  };
  let previousClosure;
  if (previousSelected !== null) {
    const previousMembership = selectedLogicalAssetMap(previousSelected.root.assets);
    const previousReplacementIds = recording.logicalTransition.replacements
      .map((replacement) => replacement.logicalId)
      .filter((logicalId) => previousMembership.has(logicalId));
    previousClosure = await validateMarketDataSelectionClosure({
      changedLogicalIds: previousReplacementIds,
      configuration: admittedConfiguration.configuration,
      readLogicalFile: (reference) => marketDataReader.readLogicalMember(previousSelected.root, reference),
      root: previousSelected.root,
    });
    for (const replacement of recording.logicalTransition.replacements) {
      const previousReference = previousClosure.references.get(replacement.logicalId);
      if (
        previousReference !== undefined
        && previousReference.gzipSha256 === replacement.gzipSha256
        && previousReference.jsonBytes === replacement.jsonBytes.byteLength
        && previousReference.jsonSha256 === replacement.jsonSha256
      ) throw new Error("An unchanged logical file cannot be replaced.");
    }
  }
  const previousReferences = previousClosure?.references ?? new Map();
  const previousValues = previousClosure?.values ?? new Map();
  const readPrevious = async (reference) => {
    if (reference === undefined || previousSelected === null) return null;
    const { logicalId } = reference;
    const identity = parseMarketDataLogicalId(logicalId);
    if (identity.kind === "state" && previousSelection?.baseStates[identity.baseCurrencyAddress] !== undefined) {
      return previousSelection.baseStates[identity.baseCurrencyAddress];
    }
    const known = previousReferences.get(logicalId);
    if (known !== undefined && sameValue(known, reference)) return previousValues.get(logicalId);
    const value = await marketDataReader.readLogicalMember(previousSelected.root, reference);
    previousReferences.set(logicalId, reference);
    previousValues.set(logicalId, value);
    return value;
  };
  const changed = new Set();
  for (const logicalId of changedLogicalIds(recording.publicationRecord.previousAssets, recording.root.assets)) changed.add(logicalId);
  for (const logicalId of localMembers.keys()) changed.add(logicalId);
  for (const address of new Set([
    ...Object.keys(previousSelected?.root.baseCurrencies ?? {}),
    ...Object.keys(recording.root.baseCurrencies),
  ])) {
    const previousReference = previousSelected?.root.baseCurrencies[address];
    const nextReference = recording.root.baseCurrencies[address];
    if (!sameValue(previousReference ?? null, nextReference ?? null)) changed.add(`base/${address}/state`);
  }
  const expanded = await expandChangedReferenceClosure({
    changedLogicalIds: [...changed],
    nextRoot: recording.root,
    previousRoot: previousSelected?.root ?? null,
    readNext,
    readPrevious,
  });
  previousReferences.clear();
  previousValues.clear();
  await validateMarketDataSelectionClosure({
    changedLogicalIds: expanded,
    configuration: admittedConfiguration.configuration,
    readLogicalFile: readNext,
    root: recording.root,
  });
  const baseStates = {};
  for (const [address, reference] of Object.entries(recording.root.baseCurrencies)) {
    baseStates[address] = await readNext(reference);
  }
  validateSelectionStateProjection({
    baseStates,
    configuration: admittedConfiguration.configuration,
    root: recording.root,
  });
  await verifyMarketDataMonths({
    baseStates,
    months: recording.logicalTransition.verificationMonths,
    readLogicalFile: readNext,
  });
}

function proveListedIdentity(asset, identity, { allowIncomplete }) {
  if (asset.assetName !== identity.assetName) throw new StoredDataIntegrityError();
  if (asset.state === "incomplete") {
    if (!allowIncomplete) throw new StoredDataIntegrityError();
    return;
  }
  if (asset.state !== "uploaded" || asset.bytes !== identity.bytes || asset.sha256 !== null && asset.sha256 !== identity.sha256) {
    throw new StoredDataIntegrityError();
  }
}

async function validateExactStorageMutation({ pending, publicationIdentity, recording, reusedAssets, store }) {
  const byRelease = new Map();
  for (const identity of recording.publicationRecord.newAssets) {
    const values = byRelease.get(identity.releaseTag) ?? [];
    values.push(identity);
    byRelease.set(identity.releaseTag, values);
  }
  for (const [releaseTag, identities] of byRelease) {
    const listed = await store.listMarketDataAssets(releaseTag);
    let missing = 0;
    for (const identity of identities) {
      const asset = listed.find((candidate) => candidate.assetName === identity.assetName);
      if (reusedAssets.has(assetLocation(identity))) {
        if (asset === undefined) throw new StoredDataIntegrityError();
        proveListedIdentity(asset, identity, { allowIncomplete: false });
        continue;
      }
      if (asset === undefined) missing += 1;
      else {
        if (pending.status !== "uploaded") throw new StoredDataIntegrityError();
        proveListedIdentity(asset, identity, { allowIncomplete: true });
      }
    }
    if (listed.length + missing > maximumMarketDataAssetsPerRelease) {
      throw new Error("Market-data Release asset capacity is exceeded.");
    }
  }

  const catalog = await store.listMarketDataAssets("market-data-catalog");
  let missingCatalogAssets = 0;
  const listedRoot = catalog.find((asset) => asset.assetName === recording.publicationRecord.nextRoot.assetName);
  if (listedRoot === undefined) missingCatalogAssets += 1;
  else {
    if (pending.status !== "uploaded") throw new StoredDataIntegrityError();
    proveListedIdentity(listedRoot, recording.publicationRecord.nextRoot, { allowIncomplete: true });
  }
  const listedPublication = catalog.find((asset) => asset.assetName === publicationIdentity.assetName);
  if (pending.status === "absent") {
    if (listedPublication !== undefined) throw new StoredDataIntegrityError();
    missingCatalogAssets += 1;
  } else if (pending.status === "uploaded") {
    if (listedPublication === undefined) throw new StoredDataIntegrityError();
    proveListedIdentity(listedPublication, publicationIdentity, { allowIncomplete: false });
  } else throw new StoredDataIntegrityError();
  if (catalog.length + missingCatalogAssets > maximumMarketDataAssetsPerRelease) {
    throw new Error("Market-data catalog asset capacity is exceeded.");
  }
}

async function matchesRecordedRepair({ archive, repair, record, selected }) {
  const [range] = record.ranges;
  if (selected === null || record.ranges.length !== 1 || range.poolIds.length !== 1) {
    throw new StoredDataIntegrityError();
  }
  const base = await archive.baseState(selected, repair.baseCurrencyAddress);
  const requested = validateSharedCollectionRepair(repair, {
    baseCurrencies: base === null ? {} : { [repair.baseCurrencyAddress]: base.value },
  });
  return requested.poolId === range.poolIds[0]
    && requested.fromBlock === range.fromBlock
    && requested.untilBlock === range.untilBlock
    && requested.fromTimestamp === range.fromTimestamp
    && requested.untilTimestamp === range.untilTimestamp;
}

function gitHubPublicationBytes(record, reusedAssets, repairRunId) {
  return encodeArtifact({ record, reusedAssets: sortedIdentities(reusedAssets.values()), repairRunId }).gzipBytes;
}

function decodeGitHubPublication(bytes, maximumBytes) {
  try {
    const { value } = decodeArtifact(bytes, maximumBytes);
    const { record, reusedAssets, repairRunId } = value;
    if (Object.keys(value).sort().join(",") !== "record,repairRunId,reusedAssets"
      || !Array.isArray(reusedAssets)
      || repairRunId !== null && (record?.phase !== "repair" || typeof repairRunId !== "string" || !/^[1-9][0-9]*$/u.test(repairRunId))) {
      throw new StoredDataIntegrityError();
    }
    validatePublicationRecord(record);
    validatePublicationSequence(record);
    const newAssets = physicalByKey(record.newAssets);
    let previous = "";
    for (const identity of reusedAssets) {
      validatePhysicalAssetIdentity(identity);
      if (identity.sha256 <= previous || !newAssets.has(identityKey(identity))) throw new StoredDataIntegrityError();
      previous = identity.sha256;
    }
    return value;
  } catch {
    throw new StoredDataIntegrityError();
  }
}

function recordIdentity(record, bytes) {
  const sha256 = sha256Hex(bytes);
  const { publicationSequence } = parseRootAssetName(record.nextRoot.assetName);
  return { assetName: `publication-s${publicationSequence}-${sha256}.json.gz`, bytes: bytes.byteLength, releaseTag: "market-data-catalog", sha256 };
}

function rememberAsset(assets, identity) {
  const location = assetLocation(identity);
  const existing = assets.get(location);
  if (existing !== undefined && !sameIdentity(existing, identity)) throw new StoredDataIntegrityError();
  assets.set(location, identity);
}

export async function readGitHubPublicationState({ configuration, store, maximumBytes, fresh = false }) {
  if (store.readPublicMarketDataAsset === undefined) return undefined;
  const catalog = await store.listMarketDataAssets("market-data-catalog", {
    requireFreshRelease: fresh, allowMissingRelease: true,
  });
  if (catalog.some(({ assetName }) => assetName === marketDataPublicationAssetName)) {
    throw new Error("The previous GitHub writer must finish its pending publication before switching writers.");
  }
  const selected = await reader(configuration, store, maximumBytes).selectedRoot({ catalog });
  const selectedSequence = selected?.root.publicationSequence ?? 0;
  const roots = new Map();
  if (selected !== null) roots.set(selected.identity.assetName, selected);
  const reusableAssets = new Map();
  const completed = [];
  const seen = new Set();
  let pending = { status: "absent" };
  for (const asset of catalog) {
    const parsed = parsePublicationAssetName(asset.assetName);
    if (parsed === null) continue;
    const { sequence, sha256 } = parsed;
    if (seen.has(sequence) || sequence > selectedSequence + 1) throw new StoredDataIntegrityError();
    seen.add(sequence);
    if (asset.state === "incomplete" && sequence === selectedSequence + 1) {
      pending = { status: "incomplete", assetName: asset.assetName };
      continue;
    }
    const identity = { assetName: asset.assetName, bytes: asset.bytes, releaseTag: "market-data-catalog", sha256 };
    proveListedIdentity(asset, identity, { allowIncomplete: false });
    const bytes = await store.readMarketDataAsset(identity);
    const publication = decodeGitHubPublication(bytes, maximumBytes);
    if (!sameIdentity(identity, recordIdentity(publication.record, bytes))) throw new StoredDataIntegrityError();
    const entry = { status: "uploaded", identity, bytes, sequence, ...publication };
    if (sequence === selectedSequence + 1) pending = entry;
    else completed.push(entry);
  }
  completed.sort((left, right) => left.sequence - right.sequence);
  async function readRoot(identity) {
    if (identity === null) return null;
    if (!roots.has(identity.assetName)) roots.set(identity.assetName, await optionalRoot(configuration, store, maximumBytes, identity));
    const value = roots.get(identity.assetName);
    if (value !== null && !sameIdentity(value.identity, identity)) throw new StoredDataIntegrityError();
    return value;
  }
  let expected = selected?.identity ?? null;
  for (const entry of [...completed].reverse()) {
    const { record } = entry;
    if (!sameIdentity(record.nextRoot, expected)) throw new StoredDataIntegrityError();
    entry.next = await readRoot(record.nextRoot);
    if (entry.next === null) throw new StoredDataIntegrityError();
    validatePublicationEquation(record, entry.next.root, configuration);
    const previous = await readRoot(record.previousRoot);
    if (previous !== null && !sameValue(previous.root.assets, record.previousAssets)) throw new StoredDataIntegrityError();
    for (const asset of projectPhysicalIdentities(record.previousAssets)) rememberAsset(reusableAssets, asset);
    expected = record.previousRoot;
  }
  for (const asset of catalog) {
    if (asset.state === "uploaded" && parseRootAssetName(asset.assetName) !== null && !roots.has(asset.assetName)) {
      throw new StoredDataIntegrityError();
    }
  }
  const referencedAssets = new Map();
  for (const snapshot of roots.values()) {
    if (snapshot !== null) {
      for (const asset of projectPhysicalIdentities(snapshot.root.assets)) {
        rememberAsset(referencedAssets, asset);
        rememberAsset(reusableAssets, asset);
      }
    }
  }
  if (pending.status === "uploaded") {
    const { record } = pending;
    if (record.previousRoot === null ? selected !== null
      : !sameIdentity(record.previousRoot, selected?.identity ?? null) || !sameValue(record.previousAssets, selected.root.assets)) {
      throw new StoredDataIntegrityError();
    }
    validatePendingOutsidePrevious(record);
    const reused = new Map(pending.reusedAssets.map((asset) => [assetLocation(asset), asset]));
    for (const asset of record.newAssets) {
      const location = assetLocation(asset);
      const knownAsset = reusableAssets.get(location);
      if (reused.has(location) ? !sameIdentity(asset, knownAsset ?? null)
        : referencedAssets.has(location) || knownAsset !== undefined && !sameIdentity(asset, knownAsset)) {
        throw new StoredDataIntegrityError();
      }
    }
  }
  return { completed, pending, reusableAssets, roots, selected };
}

async function publicCatalogRoot(configuration, store, maximumBytes) {
  const view = store.publicReadView({ forCleanup: true });
  const candidate = await reader(configuration, view, maximumBytes).selectedRootIdentity({ requireFreshCatalog: true });
  return candidate === null ? null : { identity: candidate.identity };
}

async function verifyGitHubSelection({ entry, configuration, store, maximumBytes, includeSelection }) {
  const { next, record } = entry;
  const bytes = await store.readPublicMarketDataAsset(next.identity);
  if (!bytes.equals(next.gzipBytes)) throw new StoredDataIntegrityError();
  return verifyRemoteSelectionTransition({
    configuration, maximumBytes, nextRoot: record.nextRoot, previousAssets: record.previousAssets,
    store, rootValue: next, includeSelection,
  });
}

async function cleanGitHubPublications({ state, configuration, store, maximumBytes, signal }) {
  if (state.completed.length === 0 || state.pending.status !== "absent") return;
  let publicRoot;
  try {
    publicRoot = await publicCatalogRoot(configuration, store, maximumBytes);
  } catch (error) {
    if (error.reason === "public_catalog_limit") return;
    throw error;
  }
  if (!sameSelection(state.selected, publicRoot)) {
    if (publicRoot !== null && sameSelection(state.roots.get(publicRoot.identity.assetName) ?? null, publicRoot)) return;
    throw new StoredDataIntegrityError();
  }
  // Retire one transition at each existing recovery or publication boundary.
  // A cleared quota must not turn a queued collection into an unbounded deletion pass.
  const { identity, record } = state.completed[0];
  const protectedAssets = new Set();
  for (const snapshot of state.roots.values()) {
    if (snapshot === null || sameIdentity(snapshot.identity, record.previousRoot)) continue;
    for (const asset of snapshot.root.assets) protectedAssets.add(identityKey(asset));
  }
  if (record.previousRoot !== null) {
    await removeAll(store, [record.previousRoot], { allowIncomplete: false }, signal);
  }
  await removeAll(store, record.supersededAssets.filter((asset) => (
    asset.releaseTag !== "market-data-catalog" && !protectedAssets.has(identityKey(asset))
  )), { allowIncomplete: false }, signal);
  await removeAll(store, [identity], { allowIncomplete: false }, signal);
}

function ownedNewAssets(record, reusedAssets = []) {
  const reused = new Set(reusedAssets.map(identityKey));
  return record.newAssets.filter((identity) => !reused.has(identityKey(identity)));
}

async function discardPublication({ store, signal, identity, record, reusedAssets }) {
  await removeAll(store, [record.nextRoot, ...ownedNewAssets(record, reusedAssets), identity], { allowIncomplete: true }, signal);
  return Object.freeze({ status: "previous_retained" });
}

async function recoverUnselectedPublication({ admittedConfiguration, archive, pending, repair, repairRunId, selected, store, signal }) {
  const { record } = pending;
  if (selected !== null && !sameValue(selected.root.assets, record.previousAssets)) throw new StoredDataIntegrityError();
  validatePendingOutsidePrevious(record);
  if (repair !== null) {
    if (record.phase !== "repair") throw new Error(`Pending ${record.phase} publication must be handled by collect before repair.`);
    if (record.configurationSha256 !== admittedConfiguration.sha256) {
      throw new Error("Pending repair publication uses a different market-data configuration.");
    }
    if (pending.repairRunId !== undefined && pending.repairRunId !== repairRunId
      || !await matchesRecordedRepair({ archive, repair, record, selected })) {
      throw new Error("The requested repair differs from the pending publication.");
    }
  } else if (record.configurationSha256 !== admittedConfiguration.sha256) {
    return discardPublication({ ...pending, store, signal });
  }
  return Object.freeze({ publicationIdentity: pending.identity, publicationRecord: record, status: "replay_required" });
}

async function recoverGitHubPublication({ admittedConfiguration, state, store, maximumBytes, signal, repair, repairRunId, abort }) {
  const { completed, pending, selected } = state;
  const { configuration } = admittedConfiguration;
  const archive = reader(configuration, store, maximumBytes);
  const matching = repair === null || repairRunId === null ? [] : completed.filter((entry) => entry.repairRunId === repairRunId);
  if (matching.length > 1) throw new StoredDataIntegrityError();
  const resumed = matching[0];
  if (resumed !== undefined && (resumed.record.configurationSha256 !== admittedConfiguration.sha256
    || !await matchesRecordedRepair({ archive, repair, record: resumed.record, selected: resumed.next }))) {
    throw new Error("The requested repair differs from the completed publication.");
  }
  if (pending.status !== "absent" && resumed === undefined) {
    if (!sameSelection(selected, await publicCatalogRoot(configuration, store, maximumBytes))) throw new StoredDataIntegrityError();
    if (selected !== null) await store.readPublicMarketDataAsset(selected.identity);
    if (pending.status === "incomplete") {
      throwIfCancelled(signal);
      await store.removeIncompleteMarketDataPublication(pending.assetName);
      return Object.freeze({ status: "incomplete_removed" });
    }
    const result = await recoverUnselectedPublication({ admittedConfiguration, archive, pending, repair, repairRunId, selected, store, signal });
    if (abort && result.status === "replay_required") return discardPublication({ ...pending, store, signal });
    return result;
  }
  const latest = completed.at(-1);
  if (latest === undefined) return Object.freeze({ status: "absent" });
  await verifyGitHubSelection({ entry: latest, configuration, store, maximumBytes });
  await cleanGitHubPublications({ state, configuration, store, maximumBytes, signal });
  return Object.freeze({ status: "next_selected", ...(resumed === undefined ? {} : { completedRepair: true }) });
}

export async function recoverMarketDataPublication({ admittedConfiguration, store, maximumBytes, signal, repair = null, repairRunId = null }) {
  throwIfCancelled(signal);
  const state = await readGitHubPublicationState({ configuration: admittedConfiguration.configuration, store, maximumBytes, fresh: true });
  if (state !== undefined) return recoverGitHubPublication({ admittedConfiguration, state, store, maximumBytes, signal, repair, repairRunId });
  const pending = await store.readMarketDataPublication();
  if (pending.status === "absent") return Object.freeze({ status: "absent" });
  if (pending.status === "incomplete") {
    throwIfCancelled(signal);
    await store.removeIncompleteMarketDataPublication();
    return Object.freeze({ status: "incomplete_removed" });
  }
  const record = decodePublication(pending.bytes, maximumBytes);
  const configuration = admittedConfiguration.configuration;
  const archive = reader(configuration, store, maximumBytes);
  const selected = await archive.selectedRoot({ requireFreshCatalog: true });
  const previousSelected = record.previousRoot === null
    ? selected === null
    : selected !== null && sameIdentity(selected.identity, record.previousRoot);
  const nextSelected = selected !== null && sameIdentity(selected.identity, record.nextRoot);
  if (previousSelected) {
    return recoverUnselectedPublication({ admittedConfiguration, archive, pending: { ...pending, record }, repair, selected, store, signal });
  }
  if (!nextSelected) throw new StoredDataIntegrityError();
  validatePublicationEquation(record, selected.root, admittedConfiguration.configuration);
  const completedRepair = repair !== null && record.phase === "repair"
    && await matchesRecordedRepair({ archive, repair, record, selected });
  await verifyRemoteSelectionTransition({
    configuration,
    maximumBytes,
    nextRoot: record.nextRoot,
    previousAssets: record.previousAssets,
    rootValue: selected,
    store,
  });
  if (record.previousRoot !== null) {
    const previous = await optionalRoot(
      admittedConfiguration.configuration,
      store,
      maximumBytes,
      record.previousRoot,
    );
    if (previous !== null && !sameValue(previous.root.assets, record.previousAssets)) throw new StoredDataIntegrityError();
  }
  await removeAll(store, record.supersededAssets, { allowIncomplete: true }, signal);
  throwIfCancelled(signal);
  await store.removeMarketDataAsset(pending.identity);
  return Object.freeze({ status: "next_selected", ...(completedRepair ? { completedRepair } : {}) });
}

export async function abortMarketDataPublication({ admittedConfiguration, store, maximumBytes, signal }) {
  throwIfCancelled(signal);
  const state = await readGitHubPublicationState({ configuration: admittedConfiguration.configuration, store, maximumBytes, fresh: true });
  if (state !== undefined) return recoverGitHubPublication({ admittedConfiguration, state, store, maximumBytes, signal, repair: null, repairRunId: null, abort: true });
  const recovery = await recoverMarketDataPublication({ admittedConfiguration, store, maximumBytes, signal });
  if (recovery.status !== "replay_required") return recovery;
  await removeAll(
    store,
    [recovery.publicationRecord.nextRoot, ...recovery.publicationRecord.newAssets],
    { allowIncomplete: true },
    signal,
  );
  throwIfCancelled(signal);
  await store.removeMarketDataAsset(recovery.publicationIdentity);
  return Object.freeze({ status: "previous_retained" });
}

export async function publishMarketDataRecording({
  admittedConfiguration, store, maximumBytes, previousSelection = null, recording, signal, includeSelection = false, stageDurations,
  gitHubState, repairRunId = null,
}) {
  throwIfCancelled(signal);
  const configuration = admittedConfiguration.configuration;
  const github = gitHubState ?? await readGitHubPublicationState({ configuration, store, maximumBytes });
  const { pending, publicationIdentity, recordBytes, reusedAssets } = await measureDiagnosticDuration(stageDurations, "prewriteVerificationMilliseconds", async () => {
    const pending = github?.pending ?? await store.readMarketDataPublication();
    const previousSelected = github === undefined ? await selectedRoot(configuration, store, maximumBytes) : github.selected;
    if (
      recording.publicationRecord.configurationSha256 !== admittedConfiguration.sha256
      || recording.publicationRecord.previousRoot === null && previousSelected !== null
      || recording.publicationRecord.previousRoot !== null && (
        previousSelected === null
        || !sameIdentity(recording.publicationRecord.previousRoot, previousSelected.identity)
        || !sameValue(recording.publicationRecord.previousAssets, previousSelected.root.assets)
      )
    ) throw new StoredDataIntegrityError();
    if (previousSelection !== null && !sameIdentity(previousSelection.identity, previousSelected?.identity)) throw new StoredDataIntegrityError();
    validatePublicationEquation(recording.publicationRecord, recording.root, configuration);
    await validateLocalSelectionTransition({ admittedConfiguration, maximumBytes, previousSelected, previousSelection, recording, store });
    throwIfCancelled(signal);
    const reusedAssets = new Map();
    if (github !== undefined) {
      const originallyReused = pending.status === "uploaded"
        ? new Set(pending.reusedAssets.map(identityKey)) : null;
      for (const packed of recording.packedAssets) {
        const identity = physicalAssetIdentity(packed.selectedAsset);
        if (originallyReused !== null ? !originallyReused.has(identityKey(identity))
          : !sameIdentity(github.reusableAssets.get(assetLocation(identity)) ?? null, identity)) continue;
        const listed = (await store.listMarketDataAssets(identity.releaseTag)).find((asset) => asset.assetName === identity.assetName);
        if (listed === undefined && originallyReused === null) continue;
        if (listed === undefined) throw new StoredDataIntegrityError();
        proveListedIdentity(listed, identity, { allowIncomplete: false });
        if (!(await store.readMarketDataAsset(identity)).equals(packed.bytes)) throw new StoredDataIntegrityError();
        reusedAssets.set(assetLocation(identity), identity);
      }
    }
    const recordBytes = github === undefined ? recording.encodedPublicationRecord.gzipBytes
      : gitHubPublicationBytes(recording.publicationRecord, reusedAssets, repairRunId);
    const publicationIdentity = github === undefined ? publicationRecordAssetIdentity(recordBytes)
      : recordIdentity(recording.publicationRecord, recordBytes);
    if (pending.status === "incomplete") throw new Error("Incomplete pending publication must be recovered before collection.");
    if (pending.status === "uploaded") {
      const pendingRecord = github === undefined ? decodePublication(pending.bytes, maximumBytes) : pending.record;
      if (
        !sameIdentity(pending.identity, publicationIdentity)
        || !pending.bytes.equals(recordBytes)
        || !sameValue(pendingRecord, recording.publicationRecord)
      ) {
        throw new PendingPublicationMismatchError();
      }
    } else if (pending.status !== "absent") throw new StoredDataIntegrityError();
    if (recordBytes.byteLength > maximumBytes) throw new StoredDataIntegrityError();
    if (github !== undefined) decodeGitHubPublication(recordBytes, maximumBytes);
    await validateExactStorageMutation({ pending, publicationIdentity, recording, reusedAssets, store });
    return { pending, publicationIdentity, recordBytes, reusedAssets };
  });
  throwIfCancelled(signal);
  if (pending.status === "absent") {
    await store.writeMarketDataAsset(publicationIdentity, recordBytes);
  }
  const packedByIdentity = new Map(recording.packedAssets.map((asset) => [identityKey(physicalAssetIdentity(asset.selectedAsset)), asset]));
  for (const identity of ownedNewAssets(recording.publicationRecord, [...reusedAssets.values()])) {
    throwIfCancelled(signal);
    const packed = packedByIdentity.get(identityKey(identity));
    if (packed === undefined) throw new Error("Publication has no regenerated bytes for a new asset.");
    await store.writeMarketDataAsset(identity, packed.bytes);
  }
  throwIfCancelled(signal);
  await store.writeMarketDataAsset(recording.publicationRecord.nextRoot, recording.encodedRoot.gzipBytes);

  throwIfCancelled(signal);
  let state;
  const selected = await measureDiagnosticDuration(stageDurations, "publicVerificationMilliseconds", async () => {
    if (github !== undefined) {
      // The writer is serialized. A successful immutable write has already verified
      // and included the asset in this store's catalog. A later listing can lag it.
      state = await readGitHubPublicationState({ configuration, store, maximumBytes });
      const entry = state.completed.at(-1);
      if (state.pending.status !== "absent" || entry === undefined || !sameIdentity(publicationIdentity, entry.identity)
        || !sameIdentity(recording.publicationRecord.nextRoot, state.selected?.identity ?? null)
        || !sameValue(recording.root, state.selected.root)) throw new StoredDataIntegrityError();
      return verifyGitHubSelection({ entry, configuration, store, maximumBytes, includeSelection });
    }
    return verifyRemoteSelectionTransition({
      configuration, expectedRoot: recording.root, includeSelection, maximumBytes,
      nextRoot: recording.publicationRecord.nextRoot, previousAssets: recording.publicationRecord.previousAssets,
      rootValue: await reader(configuration, store, maximumBytes).selectedRoot({ requireFreshCatalog: true }), store,
    });
  });
  if (state !== undefined) await cleanGitHubPublications({ state, configuration, store, maximumBytes, signal });
  else {
    await removeAll(store, recording.publicationRecord.supersededAssets, { allowIncomplete: true }, signal);
    await removeAll(store, [publicationIdentity], { allowIncomplete: false }, signal);
  }
  return Object.freeze({
    root: selected.identity,
    status: "published",
    ...(includeSelection ? { selection: selected } : {}),
  });
}
