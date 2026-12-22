import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_TITLE_INSTRUCTIONS = [
  "Priority 1 — Active feature/task workspace folder name: Check <workspace_context> and the conversation. If this session is working in or modifying a specific feature/task workspace folder (such as `feat_jack_device_timed_notification`, `fix_wj_ad_play_state`, `perf_wj_play_count`, `hotfix_...`, `release/s2612_04`, or a non-base sibling directory with file edits/shell commands), return ONLY that exact folder name verbatim as the title — no extra words, no colon, no prefix stripping.",
  "Do NOT use generic base directories (`master`, `main`, `develop`, `pretest`, `prod`, or a home directory) as a folder-only title.",
  "Priority 2 — Fallback summary: Only when no specific feature/task workspace folder applies, format as `<subject>：<current action>` in the user's language, 8–16 CJK characters (or 3–7 English words).",
  "Good (folder matched): `feat_jack_device_timed_notification` · `fix_wj_ad_play_state` · `release/s2612_04`",
  "Good (no folder matched): `Headscale：DERP 证书到期检查` · `auth 模块：修复 token 刷新 #42` · `CI runner：容器 DNS 解析失败`",
  "Bad: `讨论插件功能` (vague) · `用户询问配置问题` (narrates the chat instead of naming the work)",
].join("\n");

/** Previous defaults; settings saved with them unchanged migrate to the current default. */
export const PREVIOUS_DEFAULT_TITLE_INSTRUCTIONS = [
  "Format: `<subject>：<current action>` in the user's language, 8–16 CJK characters (or 3–7 English words) in total.",
  "Subject = the specific project, tool, or component as the user names it; the part after the colon = the concrete thing being done or asked now.",
  "Preserve Issue/PR numbers and key identifiers.",
  "Good: `Headscale：DERP 证书到期检查` · `auth 模块：修复 token 刷新 #42` · `CI runner：容器 DNS 解析失败` · `Outline：升级到 0.80`",
  "Bad: `讨论插件功能` (vague) · `关于 Paseo 标题生成提示词的改进建议与多方案测试` (too long) · `用户询问配置问题` (narrates the chat instead of naming the work)",
].join("\n");

export const LEGACY_DEFAULT_TITLE_INSTRUCTIONS =
  "Write a concise, actionable task title in the same language as the user's prompt (under 15 words or 15 CJK characters). Preserve explicit identifiers such as Issue/PR numbers, file names, or key technical terms.";

export const DEFAULT_MAX_LENGTH = 64;
export const DEFAULT_PERIODIC_REFRESH_INTERVAL_MINUTES = 30;

export const titleSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  promptInstructions: z
    .string()
    .trim()
    .min(1, "Enter custom title instructions")
    .max(2000, "Instructions must be at most 2000 characters")
    .default(DEFAULT_TITLE_INSTRUCTIONS)
    .transform((value) =>
      value === LEGACY_DEFAULT_TITLE_INSTRUCTIONS ||
      value === PREVIOUS_DEFAULT_TITLE_INSTRUCTIONS
        ? DEFAULT_TITLE_INSTRUCTIONS
        : value,
    ),
  maxLength: z
    .number()
    .int("Max length must be an integer")
    .min(8, "Max length must be at least 8 characters")
    .max(80, "Max length must be at most 80 characters")
    .default(DEFAULT_MAX_LENGTH),
  respectRepoPaseoJson: z.boolean().default(true),
  autoNameEmptyWorkspace: z.boolean().default(true),
  retitleFocusRecent: z.boolean().default(true),
  renameAgentTab: z.boolean().default(true),
  autoUpdateOnFolderDetected: z.boolean().default(true),
  periodicRefreshEnabled: z.boolean().default(true),
  periodicRefreshIntervalMinutes: z
    .number()
    .int("Refresh interval must be an integer")
    .min(1, "Refresh interval must be at least 1 minute")
    .max(1440, "Refresh interval must be at most 1440 minutes (24 hours)")
    .default(DEFAULT_PERIODIC_REFRESH_INTERVAL_MINUTES),
});

export type TitleSettingsValues = z.output<typeof titleSettingsSchema>;

export const titleSettings = defineSettings({
  id: "title-generation",
  scope: "host",
  version: 1,
  schema: titleSettingsSchema,
});

export function defaultTitleSettings(): TitleSettingsValues {
  return titleSettingsSchema.parse({});
}
