import { canonicalBytes } from "./canonical.mjs";
import {
  executeSharedCollectionPhase,
  prepareSharedCollectionPhase,
} from "./shared-collection.mjs";
import {
  buildInitialMarketDataRecording,
  buildNextMarketDataRecording,
} from "./market-data-recording.mjs";
import { createMarketDataReader } from "./market-data-reader.mjs";
import {
  abortMarketDataPublication,
  PendingPublicationMismatchError,
  publishMarketDataRecording,
  readGitHubPublicationState,
  recoverMarketDataPublication,
} from "./market-data-publication.mjs";
import { maximumMarketDataAssetBytes } from "./market-data-assets.mjs";
import { diagnosticError, emitDiagnostic, measureDiagnosticDuration } from "./diagnostics.mjs";
import { standardCollectPhaseLimit } from "./index-profile.mjs";

function sameValue(left, right) {
  return canonicalBytes(left).equals(canonicalBytes(right));
}

function reader(admittedConfiguration, store) {
  return createMarketDataReader({
    configuration: admittedConfiguration.configuration,
    maximumBytes: maximumMarketDataAssetBytes,
    store,
  });
}

async function selectForNextPhase(admittedConfiguration, store, publishedSelection, fixedTarget) {
  const marketDataReader = reader(admittedConfiguration, store);
  if (publishedSelection !== undefined && publishedSelection.root.currentUntil.timestamp < fixedTarget.timestamp) {
    const latest = await marketDataReader.selectedRoot();
    if (latest !== null && sameValue(latest.identity, publishedSelection.identity)) return publishedSelection;
  }
  return marketDataReader.selection();
}

function requireReplayPlan(preparedPhase, publicationRecord) {
  if (
    preparedPhase.phase !== publicationRecord.phase
    || !sameValue(preparedPhase.finalizedBlock, publicationRecord.finalizedBlock)
    || !sameValue(preparedPhase.target, publicationRecord.target)
    || !sameValue(preparedPhase.ranges, publicationRecord.ranges)
  ) throw new Error("Prepared phase differs from the pending publication replay.");
}

function preparePhase({
  admittedConfiguration,
  fixedFinalizedBlock = null,
  onEndpointFailure,
  prepareSharedPhase,
  previousPreparation,
  repair = null,
  rpcClients,
  selected,
  signal,
}) {
  return prepareSharedPhase({
    admittedConfiguration,
    fixedFinalizedBlock,
    onEndpointFailure,
    previousPreparation,
    repair,
    rpcClients,
    signal,
    state: selected?.projection ?? null,
  });
}

async function executeDurablePhase(input) {
  const started = Date.now();
  const { preparedPhase } = input.preparation;
  const facts = {
    phase: preparedPhase.phase,
    previousSequence: input.selected?.root.publicationSequence ?? null,
    ranges: preparedPhase.ranges?.length ?? 0,
    replay: input.pendingPublicationRecord !== null,
  };
  emitDiagnostic("phase_started", facts);
  const collectionAttempts = [];
  const stageDurations = {};
  try {
    const result = await executeDurablePhaseOnce({ ...input, collectionAttempts, stageDurations });
    emitDiagnostic("phase_finished", {
      ...facts,
      collectionAttempts,
      stageDurations,
      durationMilliseconds: Date.now() - started,
      status: result.phase.status,
      currentUntil: result.selection?.root.currentUntil.timestamp,
    });
    return result;
  } catch (error) {
    emitDiagnostic("phase_failed", { ...facts, collectionAttempts, stageDurations, durationMilliseconds: Date.now() - started, error: diagnosticError(error) });
    throw error;
  }
}

async function executeDurablePhaseOnce({
  admittedConfiguration,
  collectionAttempts,
  executeSharedPhase,
  onEndpointFailure,
  pendingPublicationRecord,
  preparation,
  repairRunId,
  selected,
  signal,
  stageDurations,
  store,
}) {
  signal?.throwIfAborted();
  const { preparedPhase } = preparation;
  if (preparedPhase.phase === "idle") return { phase: Object.freeze({ phase: "idle", status: "idle" }) };
  const completed = await measureDiagnosticDuration(stageDurations, "collectionMilliseconds", () => executeSharedPhase({
    admittedConfiguration,
    collectionAttempts,
    onEndpointFailure,
    preparation,
    signal,
    state: selected?.projection ?? null,
  }));
  signal?.throwIfAborted();
  const marketDataReader = reader(admittedConfiguration, store);
  const gitHubState = await readGitHubPublicationState({
    configuration: admittedConfiguration.configuration, store, maximumBytes: maximumMarketDataAssetBytes,
  });
  const recording = await measureDiagnosticDuration(stageDurations, "recordingMilliseconds", () => selected === null
    ? buildInitialMarketDataRecording({
      admittedConfiguration,
      collectionResult: completed.result,
      preparedPhase,
    })
    : buildNextMarketDataRecording({
      admittedConfiguration,
      collectionResult: completed.result,
      marketDataReader,
      pendingPublicationRecord,
      retainedAssets: gitHubState?.reusableAssets.values(),
      preparedPhase,
      selected,
      store,
    }));
  signal?.throwIfAborted();
  let published;
  try {
    if (recording.status === "unchanged") {
      if (pendingPublicationRecord !== null) throw new PendingPublicationMismatchError();
      return {
        phase: Object.freeze({
          phase: completed.result.phase,
          selectedEndpointIndex: completed.selectedEndpointIndex,
          status: "unchanged",
        }),
      };
    }
    published = await publishMarketDataRecording({
      admittedConfiguration,
      includeSelection: preparedPhase.phase === "current",
      gitHubState,
      maximumBytes: maximumMarketDataAssetBytes,
      previousSelection: selected,
      recording,
      repairRunId,
      signal,
      stageDurations,
      store,
    });
  } catch (error) {
    if (error instanceof PendingPublicationMismatchError) {
      await abortMarketDataPublication({
        admittedConfiguration,
        maximumBytes: maximumMarketDataAssetBytes,
        signal,
        store,
      });
    }
    throw error;
  }
  return {
    phase: Object.freeze({
      finalizedBlock: completed.result.finalizedBlock,
      phase: completed.result.phase,
      root: published.root,
      selectedEndpointIndex: completed.selectedEndpointIndex,
      status: "published",
    }),
    selection: published.selection,
  };
}

export async function runMarketDataCollectOperation({
  admittedConfiguration,
  executeSharedPhase = executeSharedCollectionPhase,
  onEndpointFailure,
  prepareSharedPhase = prepareSharedCollectionPhase,
  rpcClients,
  signal,
  store,
}) {
  signal?.throwIfAborted();
  let recovery = await recoverMarketDataPublication({
    admittedConfiguration,
    maximumBytes: maximumMarketDataAssetBytes,
    signal,
    store,
  });
  emitDiagnostic("recovery_finished", { status: recovery.status, pendingPhase: recovery.publicationRecord?.phase ?? null });
  let selected = await reader(admittedConfiguration, store).selection();
  let preparation;
  let pendingPublicationRecord = null;

  if (recovery.status === "replay_required") {
    const record = recovery.publicationRecord;
    if (record.phase === "current") {
      preparation = await preparePhase({
        admittedConfiguration,
        fixedFinalizedBlock: record.finalizedBlock,
        onEndpointFailure,
        prepareSharedPhase,
        rpcClients,
        selected,
        signal,
      });
      requireReplayPlan(preparation.preparedPhase, record);
      pendingPublicationRecord = record;
    } else {
      const currentCandidate = await preparePhase({
        admittedConfiguration,
        onEndpointFailure,
        prepareSharedPhase,
        rpcClients,
        selected,
        signal,
      });
      if (record.phase === "history" && currentCandidate.preparedPhase.phase !== "current") {
        preparation = await preparePhase({
          admittedConfiguration,
          fixedFinalizedBlock: record.finalizedBlock,
          onEndpointFailure,
          prepareSharedPhase,
          rpcClients,
          selected,
          signal,
        });
        requireReplayPlan(preparation.preparedPhase, record);
        pendingPublicationRecord = record;
      } else {
        recovery = await abortMarketDataPublication({
          admittedConfiguration,
          maximumBytes: maximumMarketDataAssetBytes,
          signal,
          store,
        });
        if (recovery.status === "previous_retained") {
          preparation = currentCandidate;
        } else {
          selected = await reader(admittedConfiguration, store).selection();
        }
      }
    }
  }
  if (preparation === undefined) {
    preparation = await preparePhase({
      admittedConfiguration,
      onEndpointFailure,
      prepareSharedPhase,
      rpcClients,
      selected,
      signal,
    });
  }

  const { currentCatchUpPhaseLimit } = admittedConfiguration.configuration.profile;
  const fixedTarget = preparation.preparedPhase.target;
  const phases = [];
  while (phases.length < currentCatchUpPhaseLimit) {
    const { phase, selection: publishedSelection } = await executeDurablePhase({
      admittedConfiguration,
      executeSharedPhase,
      onEndpointFailure,
      pendingPublicationRecord,
      preparation,
      selected,
      signal,
      store,
    });
    phases.push(phase);
    if (phase.status !== "published" || phases.length === currentCatchUpPhaseLimit) break;

    const currentOnly = phases.length >= standardCollectPhaseLimit;
    if (currentOnly && phase.phase !== "current") break;
    selected = await selectForNextPhase(admittedConfiguration, store, publishedSelection, fixedTarget);
    if (currentOnly && (selected === null || selected.root.currentUntil.timestamp >= fixedTarget.timestamp)) break;

    const sameCurrentSelection = phase.phase === "current" && selected !== null
      && selected.root.currentUntil.timestamp < fixedTarget.timestamp && sameValue(selected.identity, phase.root);
    preparation = await preparePhase({
      admittedConfiguration,
      fixedFinalizedBlock: phases[0].finalizedBlock,
      onEndpointFailure,
      prepareSharedPhase,
      previousPreparation: sameCurrentSelection && phase.selectedEndpointIndex === preparation.endpointIndex ? preparation : undefined,
      rpcClients,
      selected,
      signal,
    });
    pendingPublicationRecord = null;
  }
  return Object.freeze({ phases: Object.freeze(phases), recovery });
}

export async function runMarketDataRepairOperation({
  admittedConfiguration,
  executeSharedPhase = executeSharedCollectionPhase,
  onEndpointFailure,
  prepareSharedPhase = prepareSharedCollectionPhase,
  repair,
  repairRunId = null,
  rpcClients,
  signal,
  store,
}) {
  signal?.throwIfAborted();
  const recovery = await recoverMarketDataPublication({
    admittedConfiguration,
    maximumBytes: maximumMarketDataAssetBytes,
    repair,
    repairRunId,
    signal,
    store,
  });
  if (recovery.completedRepair === true) {
    return Object.freeze({
      phases: Object.freeze([]),
      recovery: Object.freeze({ status: recovery.status }),
    });
  }
  const selected = await reader(admittedConfiguration, store).selection();
  if (selected === null) throw new Error("Repair requires selected market data.");
  const pendingPublicationRecord = recovery.status === "replay_required" ? recovery.publicationRecord : null;
  const preparation = await preparePhase({
    admittedConfiguration,
    fixedFinalizedBlock: pendingPublicationRecord?.finalizedBlock,
    onEndpointFailure,
    prepareSharedPhase,
    repair,
    rpcClients,
    selected,
    signal,
  });
  const { preparedPhase } = preparation;
  if (preparedPhase.phase !== "repair") throw new Error("Prepared repair phase is invalid.");
  if (pendingPublicationRecord !== null) requireReplayPlan(preparedPhase, pendingPublicationRecord);
  const { phase } = await executeDurablePhase({
    admittedConfiguration,
    executeSharedPhase,
    onEndpointFailure,
    pendingPublicationRecord,
    preparation,
    repairRunId,
    selected,
    signal,
    store,
  });
  return Object.freeze({ phases: Object.freeze([phase]), recovery });
}
