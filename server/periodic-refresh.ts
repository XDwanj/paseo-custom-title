import { createHash } from "node:crypto";
import { isPlaceholderTitle, ZERO_WIDTH_GUARD } from "./prompt";

export const DEFAULT_PERIODIC_LOOKBACK_DAYS = 7;
export const DEFAULT_PERIODIC_MAX_PER_TICK = 5;
export const PERIODIC_TIMESTAMP_GRACE_MS = 1_500;

export interface PeriodicWorkspaceCandidateInput {
  id: string;
  title?: string | null;
  name?: string | null;
  workspaceDirectory?: string | null;
  archivedAt?: string | null;
  background?: boolean;
  status?: string | null;
  lastUserMessageAt?: string | null;
  lastPromptAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface PeriodicAgentInput {
  id: string;
  workspaceId?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  status?: string | null;
  lastActivityAt?: string | null;
  createdAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface PeriodicRefreshMetaKeys {
  internalKey: string;
  pendingKey: string;
  generatedAtKey: string;
  generatedTitleKey: string;
  checkedAtKey: string;
}

export interface PeriodicRefreshCandidate<T extends PeriodicWorkspaceCandidateInput> {
  workspace: T;
  latestActivityMs: number;
  primaryAgentId: string | null;
}

function parseTimestamp(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stripGuardAndTrim(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value.replace(new RegExp(ZERO_WIDTH_GUARD, "g"), "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Computes a short deterministic fingerprint of the effective title-generation inputs
 * (`sourceText` + `workspaceContext`). When the fingerprint matches the last generated one,
 * periodic refresh skips calling the LLM.
 */
export function computeSourceHash(
  sourceText: string,
  workspaceContext?: string | null,
): string {
  const normalized = `${sourceText.trim()}\0${(workspaceContext ?? "").trim()}`;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * Selects active, non-running workspaces that have new conversation activity within
 * `lookbackDays` since their last title generation or periodic check, while respecting
 * manual user renames and capping batch size per tick.
 */
export function selectPeriodicRefreshCandidates<T extends PeriodicWorkspaceCandidateInput>(options: {
  workspaces: readonly T[];
  agents: readonly PeriodicAgentInput[];
  inFlightWorkspaceIds: ReadonlySet<string>;
  metaKeys: PeriodicRefreshMetaKeys;
  nowMs?: number;
  lookbackDays?: number;
  maxPerTick?: number;
}): Array<PeriodicRefreshCandidate<T>> {
  const {
    workspaces,
    agents,
    inFlightWorkspaceIds,
    metaKeys,
    nowMs = Date.now(),
    lookbackDays = DEFAULT_PERIODIC_LOOKBACK_DAYS,
    maxPerTick = DEFAULT_PERIODIC_MAX_PER_TICK,
  } = options;

  const lookbackMs = Math.max(1, lookbackDays) * 86_400_000;

  // Group visible non-internal agents per workspace
  const agentsByWorkspace = new Map<string, PeriodicAgentInput[]>();
  for (const agent of agents) {
    if (!agent.workspaceId || agent.background || agent.metadata?.[metaKeys.internalKey]) {
      continue;
    }
    const list = agentsByWorkspace.get(agent.workspaceId);
    if (list) list.push(agent);
    else agentsByWorkspace.set(agent.workspaceId, [agent]);
  }

  const candidates: Array<PeriodicRefreshCandidate<T>> = [];

  for (const workspace of workspaces) {
    if (
      workspace.background ||
      workspace.archivedAt ||
      workspace.metadata?.[metaKeys.internalKey] ||
      workspace.metadata?.[metaKeys.pendingKey] ||
      inFlightWorkspaceIds.has(workspace.id) ||
      !workspace.workspaceDirectory
    ) {
      continue;
    }

    if (workspace.status === "running") {
      continue;
    }

    const wsAgents = agentsByWorkspace.get(workspace.id) ?? [];
    const activeRootAgents = wsAgents.filter((a) => !a.archivedAt && !a.parentAgentId);
    if (activeRootAgents.some((a) => a.status === "running")) {
      continue;
    }

    // Use real conversation activity timestamps only (never workspace.updatedAt or agent.updatedAt,
    // which are bumped by our own setTitle/setMetadata calls).
    let latestActivityMs = Math.max(
      parseTimestamp(workspace.lastUserMessageAt),
      parseTimestamp(workspace.lastPromptAt),
    );
    let primaryAgentId: string | null = null;
    let primaryAgentActivity = -1;

    for (const agent of activeRootAgents) {
      const agentTs = parseTimestamp(agent.lastActivityAt) || parseTimestamp(agent.createdAt);
      if (agentTs > latestActivityMs) {
        latestActivityMs = agentTs;
      }
      if (agentTs > primaryAgentActivity) {
        primaryAgentActivity = agentTs;
        primaryAgentId = agent.id;
      }
    }

    if (latestActivityMs <= 0) {
      continue;
    }

    // Only refresh workspaces active within the lookback window (default: 7 days)
    if (nowMs - latestActivityMs > lookbackMs) {
      continue;
    }

    const generatedAtMs = parseTimestamp(workspace.metadata?.[metaKeys.generatedAtKey]);
    const checkedAtMs = parseTimestamp(workspace.metadata?.[metaKeys.checkedAtKey]);
    const watermarkMs = Math.max(generatedAtMs, checkedAtMs);

    if (watermarkMs > 0 && latestActivityMs <= watermarkMs + PERIODIC_TIMESTAMP_GRACE_MS) {
      continue;
    }

    // Respect manual user renames: if we recorded our last generated title and the user changed it
    // to something else (not empty/placeholder/guarded), do not overwrite.
    const currentTitle = stripGuardAndTrim(workspace.title);
    const lastGeneratedTitle =
      typeof workspace.metadata?.[metaKeys.generatedTitleKey] === "string"
        ? stripGuardAndTrim(workspace.metadata[metaKeys.generatedTitleKey] as string)
        : null;
    const userManuallyRenamed =
      Boolean(currentTitle) &&
      !isPlaceholderTitle(currentTitle) &&
      !workspace.title?.endsWith(ZERO_WIDTH_GUARD) &&
      lastGeneratedTitle !== null &&
      currentTitle !== lastGeneratedTitle;

    if (userManuallyRenamed) {
      continue;
    }

    candidates.push({
      workspace,
      latestActivityMs,
      primaryAgentId,
    });
  }

  candidates.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
  return candidates.slice(0, Math.max(1, maxPerTick));
}
