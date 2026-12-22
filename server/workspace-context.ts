import { basename, dirname, relative, resolve, sep } from "node:path";

export type FolderTouchKind = "write" | "shell" | "read" | "mention";

export interface TouchedWorkspaceFolder {
  folder: string;
  writes: number;
  shells: number;
  reads: number;
  mentions: number;
  lastIndex: number;
}

export interface WorkspaceContextSummary {
  openedFolder: string;
  parentDirectory: string;
  touchedFolders: TouchedWorkspaceFolder[];
  /**
   * Top detected non-base workspace folder eligible for one-time post-turn auto-sync,
   * or null if no strong feature/task workspace folder signal was found.
   */
  primaryAutoSyncFolder: string | null;
  /** Formatted `<workspace_context>...</workspace_context>` block for the title prompt. */
  contextBlock: string;
}

const GENERIC_BASE_FOLDERS = new Set([
  "master",
  "main",
  "develop",
  "dev",
  "pretest",
  "staging",
  "prod",
  "production",
  "share-release",
  "node_modules",
  ".git",
  ".agents",
  ".gemini",
  ".claude",
  ".paseo",
  "_archive",
  "tmp",
  "temp",
]);

const CONTAINER_PARENT_FOLDERS = new Set(["release", "releases", "worktrees", "branches"]);

const FEATURE_FOLDER_PATTERN =
  /\b((?:feat|fix|hotfix|perf|bugfix|refactor|chore|docs|test)_[a-zA-Z0-9][a-zA-Z0-9._-]{2,})\b/g;

const RELATIVE_SIBLING_PATH_PATTERN =
  /(?:^|[\s"'`(\[=:,;])(\.\.\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)/g;

const PATH_LIKE_OBJECT_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "targetpath",
  "target_path",
  "cwd",
  "workdir",
  "workingdirectory",
  "working_directory",
  "dir",
  "directory",
  "searchdirectory",
  "search_directory",
  "worktreepath",
  "worktree_path",
]);

const COMMAND_LIKE_OBJECT_KEYS = new Set(["command", "commandline", "command_line", "cmd", "script"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isGenericBaseFolder(folder: string): boolean {
  const normalized = folder.trim().toLowerCase();
  if (!normalized || normalized.startsWith(".")) {
    return true;
  }
  return GENERIC_BASE_FOLDERS.has(normalized);
}

export function isFeatureStyleFolder(folder: string): boolean {
  const leaf = folder.includes("/") ? folder.slice(folder.lastIndexOf("/") + 1) : folder;
  return /^(?:feat|fix|hotfix|perf|bugfix|refactor|chore|docs|test)_[a-zA-Z0-9][a-zA-Z0-9._-]{2,}$/i.test(
    leaf,
  );
}

function normalizeCandidateFolderFromResolved(
  resolvedPath: string,
  parentDir: string,
): string | null {
  const rel = relative(parentDir, resolvedPath);
  if (!rel || rel === "." || rel.startsWith("..") || rel.startsWith(sep)) {
    return null;
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  const first = segments[0];
  if (!first || first.startsWith(".")) {
    return null;
  }
  if (CONTAINER_PARENT_FOLDERS.has(first.toLowerCase())) {
    const second = segments[1];
    if (!second || second.startsWith(".")) {
      return null;
    }
    return `${first}/${second}`;
  }
  return first;
}

function cleanRawPathToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`(<\[{]+/, "")
    .replace(/["'`>)\]},;:!?]+$/, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/#L\d+(?:-L?\d+)?$/i, "");
}

function extractFolderCandidatesFromPath(
  rawPath: string,
  normalizedCwd: string,
  parentDir: string,
): string | null {
  const cleaned = cleanRawPathToken(rawPath);
  if (!cleaned) {
    return null;
  }
  if (cleaned.startsWith("../") || cleaned === "..") {
    const resolved = resolve(normalizedCwd, cleaned);
    return normalizeCandidateFolderFromResolved(resolved, parentDir);
  }
  if (cleaned.startsWith("/")) {
    const resolved = resolve(cleaned);
    return normalizeCandidateFolderFromResolved(resolved, parentDir);
  }
  return null;
}

function extractFoldersFromText(
  text: string,
  normalizedCwd: string,
  parentDir: string,
): string[] {
  const found: string[] = [];
  if (!text) {
    return found;
  }

  // 1. Relative sibling paths such as `../feat_jack_device_timed_notification/sale-admin-go`
  for (const match of text.matchAll(RELATIVE_SIBLING_PATH_PATTERN)) {
    const token = match[1];
    if (!token) continue;
    const folder = extractFolderCandidatesFromPath(token, normalizedCwd, parentDir);
    if (folder) {
      found.push(folder);
    }
  }

  // 2. Absolute paths under the same parent directory as `cwd`
  if (parentDir && parentDir !== "/") {
    const absRegex = new RegExp(
      `${escapeRegExp(parentDir)}\\/([a-zA-Z0-9._-]+(?:\\/[a-zA-Z0-9._-]+)?)`,
      "g",
    );
    for (const match of text.matchAll(absRegex)) {
      const sub = match[1];
      if (!sub) continue;
      const folder = extractFolderCandidatesFromPath(`${parentDir}/${sub}`, normalizedCwd, parentDir);
      if (folder) {
        found.push(folder);
      }
    }
  }

  // 3. Explicit feature-style workspace directory names mentioned in prose or commands
  for (const match of text.matchAll(FEATURE_FOLDER_PATTERN)) {
    const token = match[1];
    if (token) {
      found.push(cleanRawPathToken(token));
    }
  }

  return found;
}

function collectStringsFromUnknownInput(
  value: unknown,
  outPaths: string[],
  outCommands: string[],
  depth = 0,
): void {
  if (!value || depth > 3) {
    return;
  }
  if (typeof value === "string") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 20)) {
      collectStringsFromUnknownInput(item, outPaths, outCommands, depth + 1);
    }
    return;
  }
  if (typeof value !== "object") {
    return;
  }
  for (const [key, fieldVal] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    if (typeof fieldVal === "string" && fieldVal.trim()) {
      if (PATH_LIKE_OBJECT_KEYS.has(lowerKey)) {
        outPaths.push(fieldVal);
      } else if (COMMAND_LIKE_OBJECT_KEYS.has(lowerKey)) {
        outCommands.push(fieldVal);
      }
    } else if (Array.isArray(fieldVal) && PATH_LIKE_OBJECT_KEYS.has(lowerKey)) {
      for (const entry of fieldVal.slice(0, 20)) {
        if (typeof entry === "string" && entry.trim()) {
          outPaths.push(entry);
        }
      }
    } else if (fieldVal && typeof fieldVal === "object") {
      collectStringsFromUnknownInput(fieldVal, outPaths, outCommands, depth + 1);
    }
  }
}

function scoreFolder(item: TouchedWorkspaceFolder): number {
  const nonBaseBonus = isGenericBaseFolder(item.folder) ? 0 : 100;
  const featureBonus = isFeatureStyleFolder(item.folder) ? 20 : 0;
  return (
    nonBaseBonus +
    featureBonus +
    item.writes * 6 +
    item.shells * 4 +
    item.reads * 2 +
    item.mentions * 1
  );
}

/**
 * Extracts workspace folder signals from timeline entries (`tool_call`, `assistant_message`,
 * `user_message`) relative to the workspace `cwd`, so the title model can accurately identify
 * sibling feature workspaces such as `../feat_jack_device_timed_notification` even when the
 * session was opened in `master`.
 */
export function extractWorkspaceContextFromTimeline(
  entries: ReadonlyArray<{ item?: unknown }> | undefined,
  cwd: string,
): WorkspaceContextSummary {
  const normalizedCwd = resolve(cwd);
  const openedFolder = basename(normalizedCwd) || normalizedCwd;
  const parentDirectory = dirname(normalizedCwd);
  const stats = new Map<string, TouchedWorkspaceFolder>();

  const record = (folder: string | null, kind: FolderTouchKind, index: number): void => {
    if (!folder || folder === openedFolder) {
      return;
    }
    const existing = stats.get(folder) ?? {
      folder,
      writes: 0,
      shells: 0,
      reads: 0,
      mentions: 0,
      lastIndex: index,
    };
    if (kind === "write") existing.writes += 1;
    else if (kind === "shell") existing.shells += 1;
    else if (kind === "read") existing.reads += 1;
    else existing.mentions += 1;
    existing.lastIndex = Math.max(existing.lastIndex, index);
    stats.set(folder, existing);
  };

  const recordFromText = (text: string | undefined, kind: FolderTouchKind, index: number): void => {
    if (!text) return;
    const seenInItem = new Set<string>();
    for (const folder of extractFoldersFromText(text, normalizedCwd, parentDirectory)) {
      if (seenInItem.has(folder)) continue;
      seenInItem.add(folder);
      record(folder, kind, index);
    }
  };

  for (let i = 0; i < (entries?.length ?? 0); i += 1) {
    const item = entries?.[i]?.item as
      | {
          type?: string;
          name?: string;
          text?: string;
          detail?: {
            type?: string;
            filePath?: string;
            filePaths?: string[];
            command?: string;
            cwd?: string;
            query?: string;
            worktreePath?: string;
            input?: unknown;
          };
        }
      | undefined;

    if (!item) continue;

    if (item.type === "user_message" || item.type === "assistant_message") {
      recordFromText(item.text, "mention", i);
      continue;
    }

    if (item.type !== "tool_call" || !item.detail) {
      continue;
    }

    const detail = item.detail;
    if (detail.type === "edit" || detail.type === "write") {
      if (typeof detail.filePath === "string") {
        record(extractFolderCandidatesFromPath(detail.filePath, normalizedCwd, parentDirectory), "write", i);
      }
    } else if (detail.type === "read") {
      if (typeof detail.filePath === "string") {
        record(extractFolderCandidatesFromPath(detail.filePath, normalizedCwd, parentDirectory), "read", i);
      }
    } else if (detail.type === "shell") {
      if (typeof detail.cwd === "string") {
        record(extractFolderCandidatesFromPath(detail.cwd, normalizedCwd, parentDirectory), "shell", i);
      }
      if (typeof detail.command === "string") {
        recordFromText(detail.command, "shell", i);
      }
    } else if (detail.type === "search") {
      const seen = new Set<string>();
      for (const fp of detail.filePaths ?? []) {
        const folder = extractFolderCandidatesFromPath(fp, normalizedCwd, parentDirectory);
        if (folder && !seen.has(folder)) {
          seen.add(folder);
          record(folder, "read", i);
        }
      }
      if (typeof detail.query === "string") {
        recordFromText(detail.query, "read", i);
      }
    } else if (detail.type === "worktree_setup") {
      if (typeof detail.worktreePath === "string") {
        record(
          extractFolderCandidatesFromPath(detail.worktreePath, normalizedCwd, parentDirectory),
          "write",
          i,
        );
      }
    } else if (detail.type === "unknown" && detail.input) {
      const paths: string[] = [];
      const commands: string[] = [];
      collectStringsFromUnknownInput(detail.input, paths, commands);
      const toolName = (item.name ?? "").toLowerCase();
      const pathKind: FolderTouchKind =
        toolName.includes("edit") || toolName.includes("write") ? "write" : "read";
      const seen = new Set<string>();
      for (const rawPath of paths) {
        const folder = extractFolderCandidatesFromPath(rawPath, normalizedCwd, parentDirectory);
        if (folder && !seen.has(folder)) {
          seen.add(folder);
          record(folder, pathKind, i);
        }
      }
      for (const cmd of commands) {
        recordFromText(cmd, "shell", i);
      }
    }
  }

  const touchedFolders = [...stats.values()].sort((a, b) => {
    const diff = scoreFolder(b) - scoreFolder(a);
    if (diff !== 0) return diff;
    return b.lastIndex - a.lastIndex;
  });

  // Determine if there is a strong feature/task workspace folder worth auto-syncing after a turn.
  let primaryAutoSyncFolder: string | null = null;
  const topNonBase = touchedFolders.find((item) => !isGenericBaseFolder(item.folder));
  if (topNonBase) {
    const hasOperationalTouch =
      topNonBase.writes > 0 || topNonBase.shells > 0 || topNonBase.reads >= 2;
    const isStrongFeatureName =
      isFeatureStyleFolder(topNonBase.folder) &&
      (topNonBase.writes > 0 ||
        topNonBase.shells > 0 ||
        topNonBase.reads > 0 ||
        topNonBase.mentions > 0);
    if (hasOperationalTouch || isStrongFeatureName) {
      primaryAutoSyncFolder = topNonBase.folder;
    }
  } else if (isFeatureStyleFolder(openedFolder)) {
    primaryAutoSyncFolder = openedFolder;
  }

  const lines = [`opened_folder: ${openedFolder}`];
  if (touchedFolders.length > 0) {
    lines.push("touched_sibling_folders (ordered by activity and recency):");
    for (const item of touchedFolders.slice(0, 6)) {
      const parts: string[] = [];
      if (item.writes > 0) parts.push(`edit/write=${item.writes}`);
      if (item.shells > 0) parts.push(`shell=${item.shells}`);
      if (item.reads > 0) parts.push(`read=${item.reads}`);
      if (item.mentions > 0) parts.push(`mention=${item.mentions}`);
      lines.push(`- ${item.folder} (${parts.join(", ")})`);
    }
  } else {
    lines.push("touched_sibling_folders: none");
  }

  return {
    openedFolder,
    parentDirectory,
    touchedFolders,
    primaryAutoSyncFolder,
    contextBlock: lines.join("\n"),
  };
}

/**
 * Extracts a short recent assistant message excerpt (excluding system errors) so the title model
 * still has topic context when the user only pasted a URL or short command.
 */
export function extractRecentAssistantSummary(
  entries: ReadonlyArray<{ item?: unknown }> | undefined,
  maxChars = 500,
): string | null {
  const texts: string[] = [];
  for (let i = (entries?.length ?? 0) - 1; i >= 0 && texts.length < 2; i -= 1) {
    const item = entries?.[i]?.item as { type?: string; text?: string } | undefined;
    if (item?.type !== "assistant_message" || typeof item.text !== "string") {
      continue;
    }
    const trimmed = item.text.trim();
    if (!trimmed || /^\s*\[System Error\]/i.test(trimmed)) {
      continue;
    }
    texts.unshift(trimmed);
  }
  if (texts.length === 0) {
    return null;
  }
  const perItem = Math.max(150, Math.floor(maxChars / texts.length));
  return texts.map((t) => t.slice(0, perItem)).join("\n---\n").slice(0, maxChars);
}
