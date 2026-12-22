import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { TitleSettingsValues } from "../shared/settings";
import { resolveMetadataModels } from "./model-resolver";
import { buildTitlePrompt, parseGeneratedTitles } from "./prompt";

type PaseoApi = PluginHandlerContext["paseo"];

export const INTERNAL_META_KEY = "paseo-custom-title.internal";

const TITLE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 80 },
  },
  required: ["title"],
  additionalProperties: false,
};

const DUAL_TITLE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 80 },
    agentTitle: { type: "string", minLength: 1, maxLength: 80 },
  },
  required: ["title", "agentTitle"],
  additionalProperties: false,
};

export interface GenerateCustomTitleResult {
  title: string | null;
  agentTitle: string | null;
  provider: string | null;
  error: string | null;
}

export async function generateCustomTitle(options: {
  paseo: PaseoApi;
  cwd: string;
  sourceText: string;
  settings: TitleSettingsValues;
  hint?: string | null;
  workspaceContext?: string | null;
  timeoutMs?: number;
}): Promise<GenerateCustomTitleResult> {
  const { paseo, cwd, sourceText, settings, hint, workspaceContext, timeoutMs = 30_000 } = options;

  let resolution;
  try {
    resolution = await resolveMetadataModels(paseo, cwd);
  } catch (error) {
    return {
      title: null,
      agentTitle: null,
      provider: null,
      error: `Failed to resolve Paseo metadata model: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (resolution.candidates.length === 0) {
    return {
      title: null,
      agentTitle: null,
      provider: null,
      error: "No enabled metadata generation provider/model found in Paseo settings.",
    };
  }

  const splitAgentTitle = settings.renameAgentTab;
  const prompt = buildTitlePrompt({
    instructions: settings.promptInstructions,
    maxLength: settings.maxLength,
    sourceText,
    hint,
    workspaceContext,
    splitAgentTitle,
  });

  const errors: string[] = [];

  for (const candidate of resolution.candidates) {
    const providerSpec = `${candidate.provider}/${candidate.model}`;
    let agentHandle: Awaited<ReturnType<PaseoApi["agents"]["create"]>> | null = null;

    try {
      agentHandle = await paseo.agents.create({
        cwd,
        config: {
          provider: providerSpec,
          ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
        },
        title: "Custom title generator",
        prompt,
        outputSchema: splitAgentTitle ? DUAL_TITLE_OUTPUT_SCHEMA : TITLE_OUTPUT_SCHEMA,
        background: true,
        autoArchive: true,
        metadata: {
          [INTERNAL_META_KEY]: true,
        },
      });

      const finished = await agentHandle.waitForFinish(timeoutMs);
      let rawText = finished.lastMessage ?? "";

      if (finished.status !== "idle") {
        errors.push(
          `${providerSpec}: status=${finished.status}${finished.error ? ` (${finished.error})` : ""}`,
        );
        continue;
      }

      if (!rawText.trim()) {
        const timeline = await agentHandle.timeline
          .refetch({ direction: "tail", limit: 6 })
          .catch(() => null);
        if (timeline?.entries) {
          for (let i = timeline.entries.length - 1; i >= 0; i -= 1) {
            const item = timeline.entries[i]?.item;
            if (item && item.type === "assistant_message" && item.text.trim()) {
              rawText = item.text;
              break;
            }
          }
        }
      }

      if (/^\s*\[System Error\]/i.test(rawText)) {
        errors.push(`${providerSpec}: system error response (${rawText.slice(0, 120)})`);
        continue;
      }

      const parsed = parseGeneratedTitles(rawText, settings.maxLength);
      if (parsed) {
        return {
          title: parsed.title,
          agentTitle: parsed.agentTitle ?? parsed.title,
          provider: providerSpec,
          error: null,
        };
      }

      errors.push(`${providerSpec}: unparseable output`);
    } catch (error) {
      errors.push(`${providerSpec}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (agentHandle) {
        void agentHandle.archive().catch(() => {});
      }
    }
  }

  return {
    title: null,
    agentTitle: null,
    provider: null,
    error: errors.join("; ") || "Title generation failed",
  };
}
