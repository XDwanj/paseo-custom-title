import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSourceHash,
  selectPeriodicRefreshCandidates,
  type PeriodicAgentInput,
  type PeriodicRefreshMetaKeys,
  type PeriodicWorkspaceCandidateInput,
} from "../server/periodic-refresh";
import { defaultTitleSettings, titleSettingsSchema } from "../shared/settings";

const META_KEYS: PeriodicRefreshMetaKeys = {
  internalKey: "paseo-custom-title.internal",
  pendingKey: "paseo-custom-title.pending",
  generatedAtKey: "paseo-custom-title.generatedAt",
  generatedTitleKey: "paseo-custom-title.generatedTitle",
  checkedAtKey: "paseo-custom-title.checkedAt",
};

const NOW = Date.parse("2026-12-22T12:00:00.000Z");

test("periodic refresh defaults to enabled every 30 minutes and validates bounds", () => {
  const defaults = defaultTitleSettings();
  assert.equal(defaults.periodicRefreshEnabled, true);
  assert.equal(defaults.periodicRefreshIntervalMinutes, 30);
  assert.equal(
    titleSettingsSchema.parse({ periodicRefreshIntervalMinutes: 10 }).periodicRefreshIntervalMinutes,
    10,
  );
  assert.throws(() => titleSettingsSchema.parse({ periodicRefreshIntervalMinutes: 0 }));
  assert.throws(() => titleSettingsSchema.parse({ periodicRefreshIntervalMinutes: 2000 }));
});

test("computeSourceHash is stable and sensitive to both sourceText and workspaceContext", () => {
  const h1 = computeSourceHash("排查投放状态", "opened_folder: master");
  const h2 = computeSourceHash("  排查投放状态  ", "opened_folder: master ");
  const h3 = computeSourceHash("排查投放状态", "opened_folder: master\n- fix_wj_ad_play_state");
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 16);
});

test("selectPeriodicRefreshCandidates filters by recency, watermark, running state, and manual renames", () => {
  const workspaces: PeriodicWorkspaceCandidateInput[] = [
    // Eligible: active 10m ago, generated 1h ago, title matches last generated title
    {
      id: "ws_updated",
      title: "旧标题",
      workspaceDirectory: "/repo/master",
      status: "done",
      lastUserMessageAt: "2026-12-22T11:50:00.000Z",
      metadata: {
        [META_KEYS.generatedAtKey]: "2026-12-22T11:00:00.000Z",
        [META_KEYS.generatedTitleKey]: "旧标题",
      },
    },
    // Skip: already checked after last activity
    {
      id: "ws_already_checked",
      title: "旧标题",
      workspaceDirectory: "/repo/master",
      status: "done",
      lastUserMessageAt: "2026-12-22T11:00:00.000Z",
      metadata: {
        [META_KEYS.generatedAtKey]: "2026-12-22T10:00:00.000Z",
        [META_KEYS.checkedAtKey]: "2026-12-22T11:30:00.000Z",
        [META_KEYS.generatedTitleKey]: "旧标题",
      },
    },
    // Skip: currently running
    {
      id: "ws_running",
      title: "旧标题",
      workspaceDirectory: "/repo/master",
      status: "running",
      lastUserMessageAt: "2026-12-22T11:59:00.000Z",
      metadata: {
        [META_KEYS.generatedAtKey]: "2026-12-22T10:00:00.000Z",
        [META_KEYS.generatedTitleKey]: "旧标题",
      },
    },
    // Skip: older than 7 days lookback
    {
      id: "ws_stale_old",
      title: "很老的标题",
      workspaceDirectory: "/repo/master",
      status: "done",
      lastUserMessageAt: "2026-12-10T10:00:00.000Z",
      metadata: {},
    },
    // Skip: user manually renamed workspace away from lastGeneratedTitle
    {
      id: "ws_manual_rename",
      title: "我手动改的名字",
      workspaceDirectory: "/repo/master",
      status: "done",
      lastUserMessageAt: "2026-12-22T11:55:00.000Z",
      metadata: {
        [META_KEYS.generatedAtKey]: "2026-12-22T10:00:00.000Z",
        [META_KEYS.generatedTitleKey]: "插件生成的标题",
      },
    },
    // Skip: agent is running even though workspace status is not marked running
    {
      id: "ws_agent_running",
      title: "旧标题",
      workspaceDirectory: "/repo/master",
      status: "done",
      lastUserMessageAt: "2026-12-22T11:58:00.000Z",
      metadata: {
        [META_KEYS.generatedAtKey]: "2026-12-22T10:00:00.000Z",
        [META_KEYS.generatedTitleKey]: "旧标题",
      },
    },
    // Eligible: newer activity via agent.lastActivityAt and no generatedAt yet (within 7d)
    {
      id: "ws_recent_never_generated",
      title: null,
      workspaceDirectory: "/repo/master",
      status: "done",
      metadata: {},
    },
  ];

  const agents: PeriodicAgentInput[] = [
    {
      id: "ag_updated",
      workspaceId: "ws_updated",
      status: "idle",
      lastActivityAt: "2026-12-22T11:51:00.000Z",
    },
    {
      id: "ag_running",
      workspaceId: "ws_agent_running",
      status: "running",
      lastActivityAt: "2026-12-22T11:59:00.000Z",
    },
    {
      id: "ag_recent",
      workspaceId: "ws_recent_never_generated",
      status: "idle",
      lastActivityAt: "2026-12-22T11:55:00.000Z",
    },
  ];

  const selected = selectPeriodicRefreshCandidates({
    workspaces,
    agents,
    inFlightWorkspaceIds: new Set(),
    metaKeys: META_KEYS,
    nowMs: NOW,
    lookbackDays: 7,
    maxPerTick: 5,
  });

  assert.deepEqual(
    selected.map((c) => ({ id: c.workspace.id, agentId: c.primaryAgentId })),
    [
      { id: "ws_recent_never_generated", agentId: "ag_recent" },
      { id: "ws_updated", agentId: "ag_updated" },
    ],
  );
});

test("selectPeriodicRefreshCandidates respects maxPerTick cap and orders most recent first", () => {
  const workspaces: PeriodicWorkspaceCandidateInput[] = [1, 2, 3].map((idx) => ({
    id: `ws_${idx}`,
    title: "old",
    workspaceDirectory: "/repo/master",
    status: "done",
    lastUserMessageAt: `2026-12-22T11:5${idx}:00.000Z`,
    metadata: {
      [META_KEYS.generatedAtKey]: "2026-12-22T10:00:00.000Z",
      [META_KEYS.generatedTitleKey]: "old",
    },
  }));

  const selected = selectPeriodicRefreshCandidates({
    workspaces,
    agents: [],
    inFlightWorkspaceIds: new Set(),
    metaKeys: META_KEYS,
    nowMs: NOW,
    maxPerTick: 2,
  });

  assert.deepEqual(
    selected.map((c) => c.workspace.id),
    ["ws_3", "ws_2"],
  );
});
