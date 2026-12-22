import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  modelStatusRpc,
  RETITLE_REQUEST_META_KEY,
  retitleWorkspaceRpc,
  workspaceWatchSub,
  type WorkspaceWatchEvent,
} from "./shared/contracts";
import { defaultTitleSettings, titleSettings, type TitleSettingsValues } from "./shared/settings";
import { resolveMetadataModels } from "./server/model-resolver";
import {
  buildRecentFocusSource,
  buildSourceText,
  deriveProvisionalTitle,
  expandUserMessage,
  hasRepoTitleInstructions,
  isLowSignalMessage,
  isPlaceholderTitle,
  ZERO_WIDTH_GUARD,
} from "./server/prompt";
import {
  parseRenameTrigger,
  parseRetitleRequestMetadata,
  pickPreferredWorkspaceAgents,
} from "./server/retitle-trigger";
import {
  extractUserMessagesFromTimeline,
  RECENT_TAIL_WINDOWS,
} from "./server/source";
import { generateCustomTitle, INTERNAL_META_KEY } from "./server/title-generator";
import { pickSoleTabAgent, renameAgent } from "./server/agent-rename";
import {
  extractRecentAssistantSummary,
  extractWorkspaceContextFromTimeline,
} from "./server/workspace-context";
import {
  computeSourceHash,
  selectPeriodicRefreshCandidates,
  type PeriodicAgentInput,
  type PeriodicWorkspaceCandidateInput,
} from "./server/periodic-refresh";

type PaseoApi = PluginHandlerContext["paseo"];

const PENDING_META_KEY = "paseo-custom-title.pending";
const GENERATED_AT_META_KEY = "paseo-custom-title.generatedAt";
const GENERATED_TITLE_META_KEY = "paseo-custom-title.generatedTitle";
const FOLDER_SYNCED_META_KEY = "paseo-custom-title.folderSynced";
const SOURCE_HASH_META_KEY = "paseo-custom-title.sourceHash";
const CHECKED_AT_META_KEY = "paseo-custom-title.checkedAt";

const PERIODIC_INITIAL_DELAY_MS = 60_000;

interface PendingTitlePayload {
  sourceText: string;
  placeholderTitle: string | null;
  cwd: string;
}

interface WorkspaceLike {
  id: string;
  title?: string | null;
  name?: string | null;
  workspaceDirectory?: string | null;
  archivedAt?: string | null;
  background?: boolean;
  metadata?: Record<string, unknown> | null;
}

function parsePendingPayload(value: unknown): PendingTitlePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sourceText !== "string" || !record.sourceText.trim()) {
    return null;
  }
  if (typeof record.cwd !== "string" || !record.cwd.trim()) {
    return null;
  }
  const placeholderTitle =
    typeof record.placeholderTitle === "string" ? record.placeholderTitle : null;
  return {
    sourceText: record.sourceText,
    placeholderTitle,
    cwd: record.cwd,
  };
}

function extractAttachmentNames(firstAgentContext: unknown): string[] {
  if (!firstAgentContext || typeof firstAgentContext !== "object") {
    return [];
  }
  const ctx = firstAgentContext as {
    attachments?: Array<{ name?: string; filename?: string; path?: string }>;
  };
  if (!Array.isArray(ctx.attachments)) {
    return [];
  }
  return ctx.attachments
    .map((item) => item?.name ?? item?.filename ?? item?.path ?? "")
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
}

function stripGuardAndTrim(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value.replace(/​/g, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

interface AgentSourceSnapshot {
  sourceText: string | null;
  workspaceContext: string | null;
  primaryAutoSyncFolder: string | null;
}

function mergeTimelineEntries(
  head: ReadonlyArray<{ id?: string; item?: unknown }> | undefined,
  tail: ReadonlyArray<{ id?: string; item?: unknown }> | undefined,
): Array<{ id?: string; item?: unknown }> {
  const merged: Array<{ id?: string; item?: unknown }> = [];
  const seen = new Set<string>();
  for (const list of [head ?? [], tail ?? []]) {
    for (const entry of list) {
      const itemId =
        entry.id ??
        (entry.item && typeof entry.item === "object" && "id" in entry.item
          ? String((entry.item as { id?: unknown }).id ?? "")
          : "");
      if (itemId) {
        if (seen.has(itemId)) continue;
        seen.add(itemId);
      }
      merged.push(entry);
    }
  }
  return merged;
}

function appendAssistantSummary(sourceText: string, assistantSummary: string | null): string {
  if (!assistantSummary) {
    return sourceText;
  }
  const suffix = `\n\n<recent_assistant_reply>\n${assistantSummary}\n</recent_assistant_reply>`;
  if (sourceText.length + suffix.length <= 3000) {
    return `${sourceText}${suffix}`;
  }
  const budget = Math.max(400, 3000 - suffix.length);
  return `${sourceText.slice(0, budget)}${suffix}`;
}

async function readAgentSourceSnapshot(
  paseo: PaseoApi,
  agentId: string,
  cwd: string,
  focusRecent: boolean,
): Promise<AgentSourceSnapshot> {
  const timelineHandle = paseo.agents.ref(agentId).timeline;
  const fetchEntries = async (options: {
    direction: "after" | "tail";
    limit: number;
    wholeTurns?: boolean;
  }): Promise<ReadonlyArray<{ id?: string; item?: unknown }>> => {
    try {
      const timeline = await timelineHandle.refetch(options);
      return (timeline.entries ?? []) as ReadonlyArray<{ id?: string; item?: unknown }>;
    } catch (error) {
      console.warn(
        `[paseo-custom-title] failed to read agent timeline (${options.direction}):`,
        error,
      );
      return [];
    }
  };

  const headEntries = await fetchEntries({ direction: "after", limit: 30 });
  const headMessages = extractUserMessagesFromTimeline(headEntries);

  let tailEntries: ReadonlyArray<{ id?: string; item?: unknown }> = [];
  let tailMessages: string[] = [];
  const tailWindows = focusRecent ? RECENT_TAIL_WINDOWS : ([80] as const);
  for (const limit of tailWindows) {
    tailEntries = await fetchEntries({ direction: "tail", limit, wholeTurns: true });
    tailMessages = extractUserMessagesFromTimeline(tailEntries);
    if (
      !focusRecent ||
      tailMessages.some((message) => message !== headMessages[0] && !isLowSignalMessage(message))
    ) {
      break;
    }
  }

  const mergedEntries = mergeTimelineEntries(headEntries, tailEntries);
  const wsCtx = extractWorkspaceContextFromTimeline(mergedEntries, cwd);
  const assistantSummary = extractRecentAssistantSummary(tailEntries, 500);

  let baseSource: string | null = null;
  if (focusRecent) {
    const first = headMessages[0] ?? tailMessages[0];
    if (first) {
      const recent = tailMessages[0] === first ? tailMessages.slice(1) : tailMessages;
      baseSource = buildRecentFocusSource([first, ...recent]);
    }
  } else if (headMessages.length > 0) {
    baseSource = headMessages.slice(0, 3).join("\n\n").slice(0, 3000);
  } else if (tailMessages.length > 0) {
    baseSource = tailMessages.slice(0, 3).join("\n\n").slice(0, 3000);
  }

  return {
    sourceText: baseSource ? appendAssistantSummary(baseSource, assistantSummary) : null,
    workspaceContext: wsCtx.contextBlock,
    primaryAutoSyncFolder: wsCtx.primaryAutoSyncFolder,
  };
}

async function resolveSourceTextForWorkspace(options: {
  paseo: PaseoApi;
  workspace: WorkspaceLike;
  cwd: string;
  agentId?: string | null;
  hint?: string | null;
  fallbackTitle?: string | null;
  focusRecent?: boolean;
}): Promise<AgentSourceSnapshot> {
  const { paseo, workspace, cwd, agentId, hint, fallbackTitle, focusRecent = false } = options;

  if (agentId) {
    const direct = await readAgentSourceSnapshot(paseo, agentId, cwd, focusRecent);
    if (direct.sourceText) {
      return direct;
    }
  }

  const agentsResult = await paseo.agents
    .list({ filter: { includeArchived: true }, page: { limit: 200 } })
    .catch(() => paseo.agents.list().catch(() => null));

  const rankedAgents = pickPreferredWorkspaceAgents(
    (agentsResult?.entries ?? []).map((entry) => entry.agent),
    workspace.id,
    INTERNAL_META_KEY,
  );

  let bestWorkspaceContext: string | null = null;
  let bestAutoSyncFolder: string | null = null;

  for (const candidate of rankedAgents) {
    if (candidate.id === agentId) {
      continue;
    }
    const snap = await readAgentSourceSnapshot(paseo, candidate.id, cwd, focusRecent);
    if (!bestWorkspaceContext && snap.workspaceContext) {
      bestWorkspaceContext = snap.workspaceContext;
      bestAutoSyncFolder = snap.primaryAutoSyncFolder;
    }
    if (snap.sourceText) {
      return snap;
    }
  }

  const fallbackCtx = bestWorkspaceContext ?? extractWorkspaceContextFromTimeline([], cwd).contextBlock;

  for (const candidate of rankedAgents) {
    const candidateTitle = stripGuardAndTrim(candidate.title);
    if (
      candidateTitle &&
      !parseRenameTrigger(candidateTitle).matched &&
      !isPlaceholderTitle(candidateTitle)
    ) {
      return {
        sourceText: candidateTitle,
        workspaceContext: fallbackCtx,
        primaryAutoSyncFolder: bestAutoSyncFolder,
      };
    }
  }

  const trimmedHint = hint?.trim();
  if (trimmedHint) {
    return {
      sourceText: trimmedHint,
      workspaceContext: fallbackCtx,
      primaryAutoSyncFolder: bestAutoSyncFolder,
    };
  }

  const cleanFallback = stripGuardAndTrim(fallbackTitle);
  if (
    cleanFallback &&
    !parseRenameTrigger(cleanFallback).matched &&
    !isPlaceholderTitle(cleanFallback)
  ) {
    return {
      sourceText: cleanFallback,
      workspaceContext: fallbackCtx,
      primaryAutoSyncFolder: bestAutoSyncFolder,
    };
  }

  const cleanWorkspaceTitle = stripGuardAndTrim(workspace.title);
  if (
    cleanWorkspaceTitle &&
    !parseRenameTrigger(cleanWorkspaceTitle).matched &&
    !isPlaceholderTitle(cleanWorkspaceTitle)
  ) {
    return {
      sourceText: cleanWorkspaceTitle,
      workspaceContext: fallbackCtx,
      primaryAutoSyncFolder: bestAutoSyncFolder,
    };
  }

  const cleanWorkspaceName = stripGuardAndTrim(workspace.name);
  if (
    cleanWorkspaceName &&
    !parseRenameTrigger(cleanWorkspaceName).matched &&
    !isPlaceholderTitle(cleanWorkspaceName)
  ) {
    return {
      sourceText: cleanWorkspaceName,
      workspaceContext: fallbackCtx,
      primaryAutoSyncFolder: bestAutoSyncFolder,
    };
  }

  return {
    sourceText: null,
    workspaceContext: fallbackCtx,
    primaryAutoSyncFolder: bestAutoSyncFolder,
  };
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(titleSettings);
  const inFlightWorkspaces = new Set<string>();
  const knownWorkspaceIds = new Set<string>();
  const lastNonTriggerTitle = new Map<string, string | null>();
  const handledRequestNonces = new Map<string, string>();
  const subscribers = new Set<(event: WorkspaceWatchEvent) => void>();

  let watcherStartPromise: Promise<void> | null = null;
  let releaseWorkspaceWatcher: (() => Promise<void>) | null = null;
  let activePaseo: PaseoApi | null = null;
  let periodicTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicInitialized = false;
  let periodicTickRunning = false;
  let disposed = false;

  function broadcast(event: WorkspaceWatchEvent): void {
    for (const push of subscribers) {
      try {
        push(event);
      } catch {
        // Ignore closed subscriber errors
      }
    }
  }

  function setInFlight(workspaceId: string, active: boolean): void {
    if (active) {
      inFlightWorkspaces.add(workspaceId);
    } else {
      inFlightWorkspaces.delete(workspaceId);
    }
    broadcast({ type: "status", workspaceId, inFlight: active });
  }

  async function readCurrentSettings(): Promise<TitleSettingsValues> {
    try {
      const state = await settingsHandle.read();
      if (state.status === "ready") {
        return state.values;
      }
    } catch {
      // fall back to defaults
    }
    return defaultTitleSettings();
  }

  async function runAndApplyTitle(options: {
    paseo: PaseoApi;
    workspaceId: string;
    cwd: string;
    sourceText: string;
    workspaceContext?: string | null;
    placeholderTitle?: string | null;
    restoreTitleOnError?: string | null;
    forceOverwrite?: boolean;
    hint?: string | null;
    clearPending?: boolean;
    syncedFolder?: string | null;
    targetAgentId?: string | null;
  }): Promise<{ title: string | null; provider: string | null; error: string | null }> {
    const {
      paseo,
      workspaceId,
      cwd,
      sourceText,
      workspaceContext = null,
      placeholderTitle = null,
      restoreTitleOnError = undefined,
      forceOverwrite = false,
      hint = null,
      clearPending = false,
      syncedFolder = null,
      targetAgentId = null,
    } = options;

    if (inFlightWorkspaces.has(workspaceId)) {
      return { title: null, provider: null, error: "Title generation already in progress." };
    }
    setInFlight(workspaceId, true);

    try {
      const cfg = await readCurrentSettings();
      const result = await generateCustomTitle({
        paseo,
        cwd,
        sourceText,
        settings: cfg,
        hint,
        workspaceContext,
      });

      const wsRef = paseo.workspaces.ref(workspaceId);

      if (!result.title) {
        if (restoreTitleOnError !== undefined) {
          await wsRef.setTitle(restoreTitleOnError).catch(() => {});
        } else if (placeholderTitle && placeholderTitle.endsWith(ZERO_WIDTH_GUARD)) {
          const current = await wsRef.refresh().catch(() => null);
          if ((current?.title ?? current?.name) === placeholderTitle) {
            const cleanFallback = stripGuardAndTrim(placeholderTitle);
            if (cleanFallback) {
              await wsRef.setTitle(cleanFallback).catch(() => {});
            }
          }
        }
        if (clearPending) {
          await wsRef.setMetadata({ [PENDING_META_KEY]: null }).catch(() => {});
        }
        console.warn("[paseo-custom-title] generation failed:", result.error);
        return { title: null, provider: result.provider, error: result.error };
      }

      if (!forceOverwrite) {
        const current = await wsRef.refresh().catch(() => null);
        const currentTitle = current?.title ?? null;
        // Skip only if user manually renamed the workspace to something else while generating
        const stillMatchesPlaceholder =
          !currentTitle ||
          (placeholderTitle !== null && currentTitle === placeholderTitle) ||
          currentTitle.endsWith(ZERO_WIDTH_GUARD);

        if (!stillMatchesPlaceholder) {
          if (clearPending) {
            await wsRef.setMetadata({ [PENDING_META_KEY]: null }).catch(() => {});
          }
          return { title: currentTitle, provider: result.provider, error: null };
        }
      }

      await wsRef.setTitle(result.title);
      lastNonTriggerTitle.set(workspaceId, result.title);
      const agentTitle = result.agentTitle ?? result.title;
      if (cfg.renameAgentTab) {
        await mirrorTitleToSoleAgent(paseo, workspaceId, agentTitle, targetAgentId);
      }
      const nowIso = new Date().toISOString();
      const sourceHash = computeSourceHash(sourceText, workspaceContext);
      await wsRef
        .setMetadata({
          ...(clearPending ? { [PENDING_META_KEY]: null } : {}),
          [GENERATED_AT_META_KEY]: nowIso,
          [CHECKED_AT_META_KEY]: nowIso,
          [GENERATED_TITLE_META_KEY]: result.title,
          [SOURCE_HASH_META_KEY]: sourceHash,
          ...(syncedFolder ? { [FOLDER_SYNCED_META_KEY]: syncedFolder } : {}),
        })
        .catch(() => {});

      console.log(
        `[paseo-custom-title] workspace=${workspaceId} provider=${result.provider} title=${JSON.stringify(result.title)} agentTitle=${JSON.stringify(agentTitle)}`,
      );
      return { title: result.title, provider: result.provider, error: null };
    } finally {
      setInFlight(workspaceId, false);
    }
  }

  async function mirrorTitleToSoleAgent(
    paseo: PaseoApi,
    workspaceId: string,
    title: string,
    targetAgentId?: string | null,
  ): Promise<void> {
    try {
      const agentsResult = await paseo.agents.list({ page: { limit: 200 } });
      const ranked = pickPreferredWorkspaceAgents(
        (agentsResult?.entries ?? []).map((entry) => entry.agent),
        workspaceId,
        INTERNAL_META_KEY,
      );
      const agent =
        (targetAgentId ? ranked.find((item) => item.id === targetAgentId) : null) ??
        pickSoleTabAgent(ranked);
      if (!agent || stripGuardAndTrim(agent.title) === title) {
        return;
      }
      const via = await renameAgent(paseo, agent.id, title);
      console.log(
        `[paseo-custom-title] agent=${agent.id} tab title=${JSON.stringify(title)} via=${via}`,
      );
    } catch (error) {
      console.warn("[paseo-custom-title] failed to rename agent tab:", error);
    }
  }

  async function retitleWorkspaceById(options: {
    paseo: PaseoApi;
    workspaceId: string;
    agentId?: string | null;
    hint?: string | null;
    restoreTitleOnError?: string | null;
  }): Promise<{ title: string | null; provider: string | null; error: string | null }> {
    const { paseo, workspaceId, agentId, hint, restoreTitleOnError } = options;
    const wsRef = paseo.workspaces.ref(workspaceId);
    const workspace = await wsRef.refresh().catch(() => null);
    if (!workspace) {
      return { title: null, provider: null, error: "Workspace not found." };
    }

    const cwd = workspace.workspaceDirectory;
    if (!cwd) {
      if (restoreTitleOnError !== undefined) {
        await wsRef.setTitle(restoreTitleOnError).catch(() => {});
      }
      return { title: null, provider: null, error: "Workspace directory is unavailable." };
    }

    const cfg = await readCurrentSettings();
    const resolved = await resolveSourceTextForWorkspace({
      paseo,
      workspace,
      cwd,
      agentId,
      hint,
      fallbackTitle: restoreTitleOnError ?? lastNonTriggerTitle.get(workspaceId) ?? null,
      focusRecent: cfg.retitleFocusRecent,
    });

    if (!resolved.sourceText) {
      if (restoreTitleOnError !== undefined) {
        await wsRef.setTitle(restoreTitleOnError).catch(() => {});
      }
      return {
        title: null,
        provider: null,
        error: "No conversation message found in this workspace. Pass a hint like: /retitle 修复鉴权",
      };
    }

    return runAndApplyTitle({
      paseo,
      workspaceId,
      cwd,
      sourceText: resolved.sourceText,
      workspaceContext: resolved.workspaceContext,
      restoreTitleOnError,
      forceOverwrite: true,
      hint: hint ?? null,
      syncedFolder: resolved.primaryAutoSyncFolder,
      targetAgentId: agentId ?? null,
    });
  }

  function handleWorkspaceUpsert(
    paseo: PaseoApi,
    workspace: WorkspaceLike,
    isSnapshot: boolean,
  ): void {
    if (workspace.background || workspace.metadata?.[INTERNAL_META_KEY]) {
      return;
    }

    if (workspace.archivedAt) {
      if (knownWorkspaceIds.delete(workspace.id)) {
        broadcast({ type: "remove", workspaceId: workspace.id });
      }
      lastNonTriggerTitle.delete(workspace.id);
      handledRequestNonces.delete(workspace.id);
      return;
    }

    const wasKnown = knownWorkspaceIds.has(workspace.id);
    knownWorkspaceIds.add(workspace.id);
    if (!wasKnown && !isSnapshot) {
      broadcast({ type: "upsert", workspaceId: workspace.id });
    }

    const reqSignal = parseRetitleRequestMetadata(workspace.metadata?.[RETITLE_REQUEST_META_KEY]);
    const renameTrigger = parseRenameTrigger(workspace.title);

    if (isSnapshot) {
      // Seed state on initial snapshot so stale metadata/titles from before restart never auto-fire.
      if (reqSignal) {
        handledRequestNonces.set(workspace.id, reqSignal.nonce);
      }
      if (!renameTrigger.matched) {
        lastNonTriggerTitle.set(workspace.id, stripGuardAndTrim(workspace.title));
      }
      return;
    }

    if (!renameTrigger.matched) {
      lastNonTriggerTitle.set(workspace.id, stripGuardAndTrim(workspace.title));
    }

    // Trigger 1: Zero-dependency soft-link via workspace.metadata["paseo-custom-title.retitleRequest"]
    if (reqSignal && handledRequestNonces.get(workspace.id) !== reqSignal.nonce) {
      handledRequestNonces.set(workspace.id, reqSignal.nonce);
      void paseo.workspaces
        .ref(workspace.id)
        .setMetadata({ [RETITLE_REQUEST_META_KEY]: null })
        .catch(() => {});
      void retitleWorkspaceById({
        paseo,
        workspaceId: workspace.id,
        agentId: reqSignal.agentId,
        hint: reqSignal.hint,
      }).catch((error) => {
        console.error("[paseo-custom-title] metadata retitleRequest error:", error);
      });
      return;
    }

    // Trigger 2: Universal rename-dialog trigger (`/ai` or `/ai <hint>`)
    if (renameTrigger.matched && !inFlightWorkspaces.has(workspace.id)) {
      const previousTitle = lastNonTriggerTitle.get(workspace.id) ?? null;
      void retitleWorkspaceById({
        paseo,
        workspaceId: workspace.id,
        hint: renameTrigger.hint,
        restoreTitleOnError: previousTitle,
      }).catch((error) => {
        console.error("[paseo-custom-title] rename trigger error:", error);
      });
    }
  }

  function clearPeriodicTimer(): void {
    if (periodicTimer) {
      clearTimeout(periodicTimer);
      periodicTimer = null;
    }
  }

  async function schedulePeriodicRefresh(
    paseo: PaseoApi,
    overrideDelayMs?: number,
  ): Promise<void> {
    clearPeriodicTimer();
    if (disposed) {
      return;
    }
    const cfg = await readCurrentSettings();
    if (disposed || !cfg.enabled || !cfg.periodicRefreshEnabled) {
      return;
    }
    const delayMs =
      overrideDelayMs ?? Math.max(60_000, cfg.periodicRefreshIntervalMinutes * 60_000);
    periodicTimer = setTimeout(() => {
      periodicTimer = null;
      void runPeriodicRefreshTick(paseo);
    }, delayMs);
    periodicTimer.unref?.();
  }

  async function runPeriodicRefreshTick(paseo: PaseoApi): Promise<void> {
    if (disposed || periodicTickRunning) {
      return;
    }
    periodicTickRunning = true;
    try {
      const cfg = await readCurrentSettings();
      if (!cfg.enabled || !cfg.periodicRefreshEnabled) {
        return;
      }

      const [wsResult, agentsResult] = await Promise.all([
        paseo.workspaces.list({ page: { limit: 200 } }).catch(() => null),
        paseo.agents.list({ page: { limit: 200 } }).catch(() => null),
      ]);
      if (!wsResult) {
        return;
      }

      const candidates = selectPeriodicRefreshCandidates({
        workspaces: (wsResult.entries ?? []) as ReadonlyArray<PeriodicWorkspaceCandidateInput>,
        agents: ((agentsResult?.entries ?? []).map((entry) => entry.agent) ??
          []) as ReadonlyArray<PeriodicAgentInput>,
        inFlightWorkspaceIds: inFlightWorkspaces,
        metaKeys: {
          internalKey: INTERNAL_META_KEY,
          pendingKey: PENDING_META_KEY,
          generatedAtKey: GENERATED_AT_META_KEY,
          generatedTitleKey: GENERATED_TITLE_META_KEY,
          checkedAtKey: CHECKED_AT_META_KEY,
        },
      });

      let updatedCount = 0;
      let skippedUnchangedCount = 0;

      for (const candidate of candidates) {
        if (disposed) {
          break;
        }
        const workspace = candidate.workspace;
        const cwd = workspace.workspaceDirectory;
        if (!cwd) {
          continue;
        }
        if (cfg.respectRepoPaseoJson && (await hasRepoTitleInstructions(cwd))) {
          continue;
        }

        const resolved = await resolveSourceTextForWorkspace({
          paseo,
          workspace,
          cwd,
          agentId: candidate.primaryAgentId,
          focusRecent: cfg.retitleFocusRecent,
        });

        const wsRef = paseo.workspaces.ref(workspace.id);
        if (!resolved.sourceText) {
          await wsRef
            .setMetadata({ [CHECKED_AT_META_KEY]: new Date().toISOString() })
            .catch(() => {});
          continue;
        }

        const nextHash = computeSourceHash(resolved.sourceText, resolved.workspaceContext);
        const prevHash =
          typeof workspace.metadata?.[SOURCE_HASH_META_KEY] === "string"
            ? (workspace.metadata[SOURCE_HASH_META_KEY] as string)
            : null;

        if (prevHash !== null && prevHash === nextHash) {
          skippedUnchangedCount += 1;
          await wsRef
            .setMetadata({ [CHECKED_AT_META_KEY]: new Date().toISOString() })
            .catch(() => {});
          continue;
        }

        const res = await runAndApplyTitle({
          paseo,
          workspaceId: workspace.id,
          cwd,
          sourceText: resolved.sourceText,
          workspaceContext: resolved.workspaceContext,
          forceOverwrite: true,
          syncedFolder: resolved.primaryAutoSyncFolder,
          targetAgentId: candidate.primaryAgentId,
        });
        if (res.title) {
          updatedCount += 1;
        } else {
          await wsRef
            .setMetadata({ [CHECKED_AT_META_KEY]: new Date().toISOString() })
            .catch(() => {});
        }
      }

      if (updatedCount > 0 || skippedUnchangedCount > 0) {
        console.log(
          `[paseo-custom-title] periodic refresh done (candidates=${candidates.length}, updated=${updatedCount}, unchanged=${skippedUnchangedCount})`,
        );
      }
    } catch (error) {
      console.warn("[paseo-custom-title] periodic refresh tick failed:", error);
    } finally {
      periodicTickRunning = false;
      if (!disposed) {
        void schedulePeriodicRefresh(paseo);
      }
    }
  }

  const unsubscribeSettings = settingsHandle.subscribe(() => {
    if (activePaseo && !disposed) {
      void schedulePeriodicRefresh(activePaseo);
    }
  });

  async function ensureWorkspaceWatcher(paseo: PaseoApi): Promise<void> {
    if (disposed) {
      return;
    }
    activePaseo = paseo;
    if (!periodicInitialized) {
      periodicInitialized = true;
      void schedulePeriodicRefresh(paseo, PERIODIC_INITIAL_DELAY_MS);
    }
    if (watcherStartPromise) {
      return watcherStartPromise;
    }

    watcherStartPromise = (async () => {
      try {
        const result = await paseo.workspaces.list({
          page: { limit: 200 },
          subscribe: {},
        });
        for (const ws of result.entries ?? []) {
          handleWorkspaceUpsert(paseo, ws, true);
        }

        const subscription = result.subscription;
        if (subscription) {
          subscription.subscribe({
            snapshot: (snap) => {
              knownWorkspaceIds.clear();
              for (const ws of snap.entries ?? []) {
                handleWorkspaceUpsert(paseo, ws, true);
              }
              broadcast({
                type: "snapshot",
                workspaceIds: [...knownWorkspaceIds],
                inFlightIds: [...inFlightWorkspaces],
              });
            },
            update: (message) => {
              if (message.type !== "workspace_update") {
                return;
              }
              if (message.payload.kind === "remove") {
                const removedId = message.payload.id;
                knownWorkspaceIds.delete(removedId);
                lastNonTriggerTitle.delete(removedId);
                handledRequestNonces.delete(removedId);
                broadcast({ type: "remove", workspaceId: removedId });
              } else if (message.payload.kind === "upsert") {
                handleWorkspaceUpsert(paseo, message.payload.workspace, false);
              }
            },
          });
          releaseWorkspaceWatcher = () => subscription.release();
        }
        console.log(
          `[paseo-custom-title] workspace watcher ready (${knownWorkspaceIds.size} workspaces)`,
        );
      } catch (error) {
        console.warn("[paseo-custom-title] failed to start workspace watcher:", error);
        watcherStartPromise = null;
      }
    })();

    return watcherStartPromise;
  }

  // Must stay synchronous (returning void, not a Promise): Paseo closes a plugin
  // subscription as soon as a returned Promise settles.
  server.handle(workspaceWatchSub, (_input, { paseo, push, signal }) => {
    const safePush = (event: WorkspaceWatchEvent) => {
      if (signal.aborted) {
        return;
      }
      void push(event).catch(() => {});
    };

    subscribers.add(safePush);
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(safePush);
      },
      { once: true },
    );

    void ensureWorkspaceWatcher(paseo).then(() => {
      safePush({
        type: "snapshot",
        workspaceIds: [...knownWorkspaceIds],
        inFlightIds: [...inFlightWorkspaces],
      });
    });
  });

  server.addHook("workspace.create.before", async ({ request }) => {
    const cfg = await readCurrentSettings();
    if (!cfg.enabled) {
      return request;
    }
    if (request.background) {
      return request;
    }
    if (request.metadata?.[INTERNAL_META_KEY]) {
      return request;
    }
    if (typeof request.title === "string" && request.title.trim().length > 0) {
      return request;
    }

    const promptMessages = expandUserMessage(request.firstAgentContext?.prompt ?? "");
    // A handoff block expands into several messages: title where it is heading now.
    const firstPrompt =
      promptMessages.length > 1 ? buildRecentFocusSource(promptMessages) : (promptMessages[0] ?? null);
    const attachmentNames = extractAttachmentNames(request.firstAgentContext);
    const sourceText = buildSourceText({ prompt: firstPrompt, attachmentNames });
    if (!sourceText) {
      return request;
    }

    const targetCwd =
      request.source.kind === "directory" ? request.source.path : (request.source.cwd ?? "");

    if (cfg.respectRepoPaseoJson && targetCwd && (await hasRepoTitleInstructions(targetCwd))) {
      return request;
    }

    const latestPrompt = promptMessages.at(-1);
    const provisional = latestPrompt ? deriveProvisionalTitle(latestPrompt) : null;
    // Append a zero-width space so current.title !== promptTitle, preventing Paseo's
    // built-in WorkspaceAutoName from overwriting our custom title while still allowing
    // worktrees to auto-name their English git branch.
    const guardedTitle = provisional ? `${provisional}${ZERO_WIDTH_GUARD}` : undefined;

    return {
      ...request,
      ...(guardedTitle ? { title: guardedTitle } : {}),
      metadata: {
        ...(request.metadata ?? {}),
        [PENDING_META_KEY]: {
          sourceText,
          placeholderTitle: guardedTitle ?? null,
          cwd: targetCwd,
        },
      },
    };
  });

  server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    if (workspace.metadata?.[INTERNAL_META_KEY]) {
      return;
    }
    const pending = parsePendingPayload(workspace.metadata?.[PENDING_META_KEY]);
    if (!pending) {
      return;
    }
    const cwd = workspace.cwd || pending.cwd;
    if (!cwd) {
      return;
    }

    const initialCtx = extractWorkspaceContextFromTimeline([], cwd);
    void runAndApplyTitle({
      paseo,
      workspaceId: workspace.id,
      cwd,
      sourceText: pending.sourceText,
      workspaceContext: initialCtx.contextBlock,
      placeholderTitle: pending.placeholderTitle,
      clearPending: true,
      syncedFolder: initialCtx.primaryAutoSyncFolder,
    }).catch((error) => {
      console.error("[paseo-custom-title] workspace.create.after error:", error);
    });
  });

  server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    const cfg = await readCurrentSettings();
    if (!cfg.enabled || (!cfg.autoNameEmptyWorkspace && !cfg.autoUpdateOnFolderDetected)) {
      return;
    }
    if (agent.background || agent.metadata?.[INTERNAL_META_KEY]) {
      return;
    }
    const workspaceId =
      agent.workspaceId ??
      (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent?.workspaceId ??
      null;
    if (!workspaceId || inFlightWorkspaces.has(workspaceId)) {
      return;
    }

    const wsRef = paseo.workspaces.ref(workspaceId);
    const workspace = await wsRef.refresh().catch(() => null);
    if (!workspace) {
      return;
    }
    if (workspace.metadata?.[INTERNAL_META_KEY] || workspace.metadata?.[PENDING_META_KEY]) {
      return;
    }

    const cwd = workspace.workspaceDirectory || agent.cwd;
    if (!cwd) {
      return;
    }

    if (cfg.respectRepoPaseoJson && (await hasRepoTitleInstructions(cwd))) {
      return;
    }

    const snapshot = await readAgentSourceSnapshot(paseo, agent.id, cwd, cfg.retitleFocusRecent);
    const agentTitle = stripGuardAndTrim(agent.title);
    const promptText =
      snapshot.sourceText ??
      (agentTitle && !isPlaceholderTitle(agentTitle) ? agentTitle : null);
    if (!promptText) {
      return;
    }

    const provisional = deriveProvisionalTitle(promptText);
    const currentTitle = stripGuardAndTrim(workspace.title);
    const alreadyGenerated = Boolean(workspace.metadata?.[GENERATED_AT_META_KEY]);
    const untitled =
      !currentTitle ||
      currentTitle === provisional ||
      (isPlaceholderTitle(currentTitle) && !parseRenameTrigger(currentTitle).matched);

    // Case 1: Empty/untitled workspace getting its first auto-generated title
    if (!alreadyGenerated && cfg.autoNameEmptyWorkspace) {
      if (!untitled) {
        return;
      }
      void runAndApplyTitle({
        paseo,
        workspaceId,
        cwd,
        sourceText: promptText,
        workspaceContext: snapshot.workspaceContext,
        placeholderTitle: workspace.title?.trim() || null,
        syncedFolder: snapshot.primaryAutoSyncFolder,
        targetAgentId: agent.id,
      }).catch((error) => {
        console.error("[paseo-custom-title] agent.turn.after error:", error);
      });
      return;
    }

    // Case 2: Post-turn one-time auto-update when the agent worked in a sibling feature folder
    // (e.g. opened in `master` and edited `../feat_jack_device_timed_notification`).
    const targetFolder = snapshot.primaryAutoSyncFolder;
    if (!cfg.autoUpdateOnFolderDetected || !targetFolder) {
      return;
    }
    if (workspace.metadata?.[FOLDER_SYNCED_META_KEY] === targetFolder) {
      return;
    }
    if (currentTitle && (currentTitle === targetFolder || currentTitle.includes(targetFolder))) {
      return;
    }

    // Respect manual user renames: only overwrite if title is still auto-generated or provisional.
    const lastGeneratedTitle =
      typeof workspace.metadata?.[GENERATED_TITLE_META_KEY] === "string"
        ? stripGuardAndTrim(workspace.metadata[GENERATED_TITLE_META_KEY])
        : null;
    const safeToAutoUpdate =
      untitled ||
      Boolean(workspace.title?.endsWith(ZERO_WIDTH_GUARD)) ||
      (lastGeneratedTitle !== null && currentTitle === lastGeneratedTitle) ||
      (lastGeneratedTitle === null && alreadyGenerated);

    if (!safeToAutoUpdate) {
      return;
    }

    void runAndApplyTitle({
      paseo,
      workspaceId,
      cwd,
      sourceText: promptText,
      workspaceContext: snapshot.workspaceContext,
      forceOverwrite: true,
      syncedFolder: targetFolder,
      targetAgentId: agent.id,
    }).catch((error) => {
      console.error("[paseo-custom-title] agent.turn.after folder sync error:", error);
    });
  });

  server.handle(retitleWorkspaceRpc, async (input, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    return retitleWorkspaceById({
      paseo,
      workspaceId: input.workspaceId,
      agentId: input.agentId ?? null,
      hint: input.hint ?? null,
    });
  });

  server.handle(modelStatusRpc, async (input, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    try {
      const resolved = await resolveMetadataModels(paseo, input.cwd);
      return {
        mode: resolved.mode,
        candidates: resolved.candidates.map((c) => ({
          provider: c.provider,
          model: c.model,
          thinkingOptionId: c.thinkingOptionId ?? null,
        })),
        error: null,
      };
    } catch (error) {
      return {
        mode: "automatic" as const,
        candidates: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return async () => {
    disposed = true;
    clearPeriodicTimer();
    await Promise.resolve(unsubscribeSettings()).catch(() => {});
    subscribers.clear();
    inFlightWorkspaces.clear();
    knownWorkspaceIds.clear();
    lastNonTriggerTitle.clear();
    handledRequestNonces.clear();
    await releaseWorkspaceWatcher?.().catch(() => {});
  };
}
