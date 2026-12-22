import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveMetadataCandidatesFromData } from "../server/model-resolver";
import {
  buildRecentFocusSource,
  buildSourceText,
  buildTitlePrompt,
  deriveProvisionalTitle,
  expandUserMessage,
  hasRepoTitleInstructions,
  isPlaceholderTitle,
  isLowSignalMessage,
  parseGeneratedTitle,
  parseGeneratedTitles,
  ZERO_WIDTH_GUARD,
} from "../server/prompt";
import {
  parseRenameTrigger,
  parseRetitleRequestMetadata,
  pickPreferredWorkspaceAgents,
} from "../server/retitle-trigger";
import {
  DEFAULT_MAX_LENGTH,
  DEFAULT_TITLE_INSTRUCTIONS,
  defaultTitleSettings,
  LEGACY_DEFAULT_TITLE_INSTRUCTIONS,
  PREVIOUS_DEFAULT_TITLE_INSTRUCTIONS,
  titleSettingsSchema,
} from "../shared/settings";
import {
  extractRecentAssistantSummary,
  extractWorkspaceContextFromTimeline,
} from "../server/workspace-context";

test("deriveProvisionalTitle takes first non-empty line and clamps to 60 chars", () => {
  assert.equal(deriveProvisionalTitle("\n  \n  修复   登录鉴权 bug \n第二行"), "修复 登录鉴权 bug");
  const long = "a".repeat(80);
  assert.equal(deriveProvisionalTitle(long)?.length, 60);
  assert.equal(deriveProvisionalTitle("   \n\t "), null);
});

test("buildSourceText combines prompt and attachment names", () => {
  const combined = buildSourceText({
    prompt: "检查部署日志",
    attachmentNames: ["daemon.log", "config.json"],
  });
  assert.ok(combined?.includes("检查部署日志"));
  assert.ok(combined?.includes("daemon.log, config.json"));
});

test("parseGeneratedTitle handles strict JSON, fenced JSON, think blocks, and plain text", () => {
  assert.equal(parseGeneratedTitle('{"title":"修复 Paseo 标题插件"}', 24), "修复 Paseo 标题插件");
  assert.equal(
    parseGeneratedTitle('<think>思考中</think>\n```json\n{"title": "「排查 PR #42 构建失败」"}\n```', 24),
    "排查 PR #42 构建失败",
  );
  assert.equal(parseGeneratedTitle("优化日志归档脚本", 24), "优化日志归档脚本");
  assert.equal(parseGeneratedTitle('{"title":"这是一个非常非常长的测试标题用于验证截断长度限制"}', 12), "这是一个非常非常长的测试");
  assert.equal(parseGeneratedTitle(`{"title":"含零宽${ZERO_WIDTH_GUARD}空格"}`, 24), "含零宽空格");
});

test("buildTitlePrompt embeds custom instructions, hard cap, and optional hint", () => {
  const prompt = buildTitlePrompt({
    instructions: "使用简洁中文动宾短语",
    maxLength: 18,
    sourceText: "请帮我检查服务器上的 nginx 证书续期问题",
    hint: "突出证书续期",
  });
  assert.ok(prompt.includes("使用简洁中文动宾短语"));
  assert.ok(prompt.includes("at most 18 characters"));
  assert.ok(prompt.includes("突出证书续期"));
  assert.ok(prompt.includes("服务器上的 nginx 证书续期问题"));
});

test("resolveMetadataCandidatesFromData honors manual mode strictly", () => {
  const resolved = resolveMetadataCandidatesFromData({
    configuredProviders: [{ provider: "pi", model: "newapi/deepseek-v4.1-flash" }],
    providerEntries: [
      {
        provider: "claude",
        enabled: true,
        models: [{ id: "claude-haiku-4-5", isDefault: false }],
      },
      {
        provider: "pi",
        enabled: true,
        models: [{ id: "newapi/deepseek-v4.1-flash", isDefault: true }],
      },
    ],
  });
  assert.equal(resolved.mode, "manual");
  assert.deepEqual(resolved.candidates, [
    { provider: "pi", model: "newapi/deepseek-v4.1-flash" },
  ]);
});

test("resolveMetadataCandidatesFromData matches built-in fast models in automatic mode", () => {
  const resolved = resolveMetadataCandidatesFromData({
    configuredProviders: [],
    providerEntries: [
      {
        provider: "codex",
        enabled: true,
        models: [
          {
            id: "gpt-5.4-mini",
            thinkingOptions: [{ id: "low" }, { id: "medium" }],
          },
        ],
      },
      {
        provider: "claude",
        enabled: true,
        models: [{ id: "claude-haiku-4-5" }],
      },
    ],
  });
  assert.equal(resolved.mode, "automatic");
  assert.deepEqual(resolved.candidates, [
    { provider: "claude", model: "claude-haiku-4-5" },
    { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
  ]);
});

test("hasRepoTitleInstructions detects repo paseo.json and returns false for non-git dir", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-custom-title-test-"));
  try {
    const nonGit = join(base, "non-git");
    await mkdir(nonGit);
    await writeFile(
      join(nonGit, "paseo.json"),
      JSON.stringify({ metadataGeneration: { title: { instructions: "中文标题" } } }),
    );
    assert.equal(await hasRepoTitleInstructions(nonGit), false);

    const gitRepo = join(base, "git-repo");
    const subDir = join(gitRepo, "packages", "app");
    await mkdir(join(gitRepo, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await writeFile(
      join(gitRepo, "paseo.json"),
      JSON.stringify({ metadataGeneration: { title: { instructions: "英文标题" } } }),
    );
    assert.equal(await hasRepoTitleInstructions(subDir), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("parseRenameTrigger matches /ai and /ai <hint> without false positives", () => {
  assert.deepEqual(parseRenameTrigger("/ai"), { matched: true, hint: null });
  assert.deepEqual(parseRenameTrigger("  /AI  "), { matched: true, hint: null });
  assert.deepEqual(parseRenameTrigger("/ai 突出证书续期"), {
    matched: true,
    hint: "突出证书续期",
  });
  assert.deepEqual(parseRenameTrigger("/airbnb"), { matched: false, hint: null });
  assert.deepEqual(parseRenameTrigger("修复登录"), { matched: false, hint: null });
  assert.deepEqual(parseRenameTrigger(null), { matched: false, hint: null });
});

test("parseRetitleRequestMetadata parses object and scalar nonces", () => {
  assert.deepEqual(
    parseRetitleRequestMetadata({ at: 1764160000, hint: "聚焦权限", agentId: "ag_1" }),
    { nonce: "1764160000", hint: "聚焦权限", agentId: "ag_1" },
  );
  assert.deepEqual(parseRetitleRequestMetadata("2026-11-26T14:00:00Z"), {
    nonce: "2026-11-26T14:00:00Z",
    hint: null,
    agentId: null,
  });
  assert.equal(parseRetitleRequestMetadata({}), null);
  assert.equal(parseRetitleRequestMetadata(null), null);
});

test("pickPreferredWorkspaceAgents prioritizes active root agents and includes archived fallback", () => {
  const ranked = pickPreferredWorkspaceAgents(
    [
      {
        id: "ag_bg",
        workspaceId: "ws_1",
        background: true,
        updatedAt: "2026-11-26T12:00:00Z",
      },
      {
        id: "ag_internal",
        workspaceId: "ws_1",
        metadata: { "paseo-custom-title.internal": true },
        updatedAt: "2026-11-26T12:00:00Z",
      },
      {
        id: "ag_archived_root",
        workspaceId: "ws_1",
        archivedAt: "2026-11-26T11:00:00Z",
        updatedAt: "2026-11-26T11:00:00Z",
      },
      {
        id: "ag_active_child",
        workspaceId: "ws_1",
        parentAgentId: "ag_active_root",
        updatedAt: "2026-11-26T12:05:00Z",
      },
      {
        id: "ag_active_root",
        workspaceId: "ws_1",
        updatedAt: "2026-11-26T10:00:00Z",
      },
      {
        id: "ag_other_ws",
        workspaceId: "ws_2",
        updatedAt: "2026-11-26T13:00:00Z",
      },
    ],
    "ws_1",
    "paseo-custom-title.internal",
  );
  assert.deepEqual(
    ranked.map((a) => a.id),
    ["ag_active_root", "ag_active_child", "ag_archived_root"],
  );
});

test("isLowSignalMessage filters acknowledgements and slash commands", () => {
  for (const text of ["继续", "ok 的", "好的！", "go on", "LGTM", "/retitle 修复", "  ", "嗯嗯"]) {
    assert.equal(isLowSignalMessage(text), true, text);
  }
  for (const text of ["修复登录鉴权", "改成读最近消息", "fix the build", "可以把超时改成 30 秒"]) {
    assert.equal(isLowSignalMessage(text), false, text);
  }
});

test("buildRecentFocusSource keeps original as background and recent non-trivial messages", () => {
  const source = buildRecentFocusSource([
    "检查 Headscale DERP 证书",
    "继续",
    "顺便把 Gitea runner 也升级一下",
    "ok",
    "runner 升级后 CI 挂了，排查一下",
  ]);
  assert.ok(source);
  assert.match(source, /<original_task>\n检查 Headscale DERP 证书\n<\/original_task>/);
  assert.ok(source.includes("- 顺便把 Gitea runner 也升级一下\n- runner 升级后 CI 挂了，排查一下"));
  assert.ok(!source.includes("- 继续"));
  assert.ok(source.length <= 3000);

  const prompt = buildTitlePrompt({ instructions: "x", maxLength: 40, sourceText: source });
  assert.ok(prompt.includes("title what the user is working on now"));
});

test("buildRecentFocusSource falls back to the first message without recent signal", () => {
  assert.equal(buildRecentFocusSource(["修复鉴权", "继续", "ok"]), "修复鉴权");
  assert.equal(buildRecentFocusSource([]), null);
  const long = buildRecentFocusSource(["a".repeat(5000), "b".repeat(5000)]);
  assert.ok(long && long.length <= 3000);
  const prompt = buildTitlePrompt({ instructions: "x", maxLength: 40, sourceText: "修复鉴权" });
  assert.ok(!prompt.includes("recent_focus"));
});

test("title settings migrate the legacy default prompt and keep custom prompts", () => {
  assert.equal(defaultTitleSettings().promptInstructions, DEFAULT_TITLE_INSTRUCTIONS);
  assert.equal(defaultTitleSettings().maxLength, DEFAULT_MAX_LENGTH);
  assert.equal(defaultTitleSettings().autoUpdateOnFolderDetected, true);
  assert.equal(
    titleSettingsSchema.parse({ promptInstructions: LEGACY_DEFAULT_TITLE_INSTRUCTIONS }).promptInstructions,
    DEFAULT_TITLE_INSTRUCTIONS,
  );
  assert.equal(
    titleSettingsSchema.parse({ promptInstructions: PREVIOUS_DEFAULT_TITLE_INSTRUCTIONS }).promptInstructions,
    DEFAULT_TITLE_INSTRUCTIONS,
  );
  assert.equal(titleSettingsSchema.parse({ promptInstructions: "自定义风格" }).promptInstructions, "自定义风格");
  assert.ok(DEFAULT_TITLE_INSTRUCTIONS.length <= 2000);
});
test("expandUserMessage drops automation pokes and bare slash commands, keeps command args", () => {
  assert.deepEqual(expandUserMessage("Resume working."), []);
  assert.deepEqual(expandUserMessage("  /compact  "), []);
  assert.deepEqual(expandUserMessage("/asd-ste100 按照这个方案解释一下"), ["按照这个方案解释一下"]);
  assert.deepEqual(expandUserMessage("修复登录鉴权"), ["修复登录鉴权"]);
  assert.deepEqual(expandUserMessage(""), []);
});

test("expandUserMessage unpacks handoff summaries into user entries plus trailing text", () => {
  const handoff = [
    "<chat-history-summary>",
    "Chat history from a previous Paseo agent.",
    "Source agent: 侧边栏嵌套规则",
    "",
    "[User] 侧边栏插件的嵌套规则是怎样的？",
    "第二行补充",
    "[Shell] ls ~/.paseo",
    "[Assistant] 树逻辑在 shared/tree.ts。",
    "[User] /compact",
    "[User] 那改成按 workspace 分组吧",
    "[Assistant] 好的。",
    "</chat-history-summary>",
    "",
    "继续讨论多 type workspace 的侧栏逻辑",
  ].join("\n");
  assert.deepEqual(expandUserMessage(handoff), [
    "侧边栏插件的嵌套规则是怎样的？\n第二行补充",
    "那改成按 workspace 分组吧",
    "继续讨论多 type workspace 的侧栏逻辑",
  ]);
});

test("isPlaceholderTitle flags echoes of noise but not real titles", () => {
  for (const title of [null, "", "/compact", "Resume working.", "<chat-history-summary>", "\u200b"]) {
    assert.equal(isPlaceholderTitle(title), true, String(title));
  }
  assert.equal(isPlaceholderTitle("Gitea：合并 PR #74"), false);
});

test("buildRecentFocusSource skips a low-signal first message when choosing the original task", () => {
  const source = buildRecentFocusSource(["ok", "检查 Headscale 证书", "顺便升级 runner"]);
  assert.match(source ?? "", /<original_task>\n检查 Headscale 证书\n/);
  assert.ok(!(source ?? "").includes("- 检查 Headscale 证书"));
});

test("parseGeneratedTitle trims trailing period and truncates at a boundary", () => {
  assert.equal(parseGeneratedTitle('{"title":"Gitea：合并 PR #74。"}', 40), "Gitea：合并 PR #74");
  assert.equal(
    parseGeneratedTitle('{"title":"Vaultwarden 1.33：排查浏览器扩展 2FA 登录失败"}', 26),
    "Vaultwarden 1.33：排查浏览器扩展",
  );
  assert.equal(parseGeneratedTitle('{"title":"一二三四五六七八九十"}', 6), "一二三四五六");
});

test("extractWorkspaceContextFromTimeline identifies sibling feature folders from edits, shell, and mentions", () => {
  const cwd = "/home/xdwanj/Project/DADAO/Golang/backend/master";
  const entries = [
    {
      item: {
        type: "user_message",
        text: "https://project.feishu.cn/syi4nn/story/detail/7199721214 帮我改一下定时通知",
      },
    },
    {
      item: {
        type: "tool_call",
        name: "shell",
        detail: {
          type: "shell",
          command: "cd ../feat_jack_device_timed_notification && git status",
        },
      },
    },
    {
      item: {
        type: "tool_call",
        name: "edit_file",
        detail: {
          type: "edit",
          filePath: "/home/xdwanj/Project/DADAO/Golang/backend/feat_jack_device_timed_notification/device-admin/service.go",
        },
      },
    },
    {
      item: {
        type: "tool_call",
        name: "read_file",
        detail: {
          type: "read",
          filePath: "../release/s2612_04/README.md",
        },
      },
    },
    {
      item: {
        type: "assistant_message",
        text: "已在 feat_jack_device_timed_notification 中完成修改。",
      },
    },
  ];

  const ctx = extractWorkspaceContextFromTimeline(entries, cwd);
  assert.equal(ctx.openedFolder, "master");
  assert.equal(ctx.primaryAutoSyncFolder, "feat_jack_device_timed_notification");
  assert.equal(ctx.touchedFolders[0]?.folder, "feat_jack_device_timed_notification");
  assert.equal(ctx.touchedFolders[0]?.writes, 1);
  assert.equal(ctx.touchedFolders[0]?.shells, 1);
  assert.ok(ctx.contextBlock.includes("feat_jack_device_timed_notification"));
  assert.ok(ctx.contextBlock.includes("release/s2612_04"));

  const prompt = buildTitlePrompt({
    instructions: DEFAULT_TITLE_INSTRUCTIONS,
    maxLength: DEFAULT_MAX_LENGTH,
    sourceText: "修改定时通知",
    workspaceContext: ctx.contextBlock,
  });
  assert.ok(prompt.includes("<workspace_context>"));
  assert.ok(prompt.includes("feat_jack_device_timed_notification"));
});

test("extractWorkspaceContextFromTimeline returns null primaryAutoSyncFolder for plain master chat", () => {
  const cwd = "/home/xdwanj/Project/DADAO/Golang/backend/master";
  const entries = [
    { item: { type: "user_message", text: "排查 paseo retitle 插件问题" } },
    {
      item: {
        type: "tool_call",
        name: "read_file",
        detail: { type: "read", filePath: "/home/xdwanj/Project/DADAO/Golang/backend/master/Makefile" },
      },
    },
    { item: { type: "assistant_message", text: "已经查清楚原因。" } },
  ];

  const ctx = extractWorkspaceContextFromTimeline(entries, cwd);
  assert.equal(ctx.openedFolder, "master");
  assert.equal(ctx.primaryAutoSyncFolder, null);
  assert.equal(ctx.touchedFolders.length, 0);
});

test("extractWorkspaceContextFromTimeline handles unknown tool inputs and nested release folders", () => {
  const cwd = "/home/xdwanj/Project/DADAO/Golang/backend/master";
  const entries = [
    {
      item: {
        type: "tool_call",
        name: "edit_file",
        detail: {
          type: "unknown",
          input: {
            Path: "/home/xdwanj/Project/DADAO/Golang/backend/fix_wj_ad_play_state/advertising/handler.go",
          },
          output: null,
        },
      },
    },
  ];
  const ctx = extractWorkspaceContextFromTimeline(entries, cwd);
  assert.equal(ctx.primaryAutoSyncFolder, "fix_wj_ad_play_state");
  assert.equal(ctx.touchedFolders[0]?.writes, 1);
});

test("extractRecentAssistantSummary skips system error responses", () => {
  const entries = [
    { item: { type: "assistant_message", text: "第一条回复：已分析完成" } },
    { item: { type: "assistant_message", text: '[System Error] {"type":"error","status":400}' } },
  ];
  assert.equal(extractRecentAssistantSummary(entries), "第一条回复：已分析完成");
});

test("parseGeneratedTitles parses dual workspace title and semantic agentTitle", () => {
  assert.deepEqual(
    parseGeneratedTitles(
      '{"title":"feat_jack_device_timed_notification","agentTitle":"定时通知：核查测试环境部署状态"}',
      64,
    ),
    {
      title: "feat_jack_device_timed_notification",
      agentTitle: "定时通知：核查测试环境部署状态",
    },
  );
  assert.deepEqual(
    parseGeneratedTitles('{"title":"fix_wj_ad_play_state"}', 64),
    {
      title: "fix_wj_ad_play_state",
      agentTitle: null,
    },
  );
  const prompt = buildTitlePrompt({
    instructions: DEFAULT_TITLE_INSTRUCTIONS,
    maxLength: DEFAULT_MAX_LENGTH,
    sourceText: "排查投放状态",
    workspaceContext: "opened_folder: master\n- fix_wj_ad_play_state (edit/write=2)",
    splitAgentTitle: true,
  });
  assert.ok(prompt.includes('"agentTitle"'));
  assert.ok(prompt.includes("Agent tab title (`agentTitle`)"));
});
