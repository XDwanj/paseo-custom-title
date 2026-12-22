import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, TextInput, View } from "react-native";
import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { modelStatusRpc } from "../shared/contracts";
import {
  DEFAULT_MAX_LENGTH,
  DEFAULT_PERIODIC_REFRESH_INTERVAL_MINUTES,
  DEFAULT_TITLE_INSTRUCTIONS,
  titleSettings,
} from "../shared/settings";

type ReadySettings = Extract<SettingsState<typeof titleSettings.schema>, { status: "ready" }>;

interface ModelStatusView {
  loading: boolean;
  summary: string;
  error: string | null;
}

function SettingsControls({
  settings,
  theme,
}: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const callModelStatus = useRpc(modelStatusRpc);
  const [promptDraft, setPromptDraft] = useState(settings.values.promptInstructions);
  const [maxLenDraft, setMaxLenDraft] = useState(String(settings.values.maxLength));
  const [refreshIntervalDraft, setRefreshIntervalDraft] = useState(
    String(settings.values.periodicRefreshIntervalMinutes),
  );
  const [draftRevision, setDraftRevision] = useState(settings.revision);
  const [localError, setLocalError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshSavedNotice, setRefreshSavedNotice] = useState<string | null>(null);
  const [modelStatus, setModelStatus] = useState<ModelStatusView>({
    loading: true,
    summary: "Reading Paseo Metadata Generation configuration...",
    error: null,
  });

  useEffect(() => {
    if (settings.revision !== draftRevision) {
      setPromptDraft(settings.values.promptInstructions);
      setMaxLenDraft(String(settings.values.maxLength));
      setRefreshIntervalDraft(String(settings.values.periodicRefreshIntervalMinutes));
      setDraftRevision(settings.revision);
    }
  }, [
    settings.revision,
    settings.values.promptInstructions,
    settings.values.maxLength,
    settings.values.periodicRefreshIntervalMinutes,
    draftRevision,
  ]);

  const loadModelStatus = useCallback(async () => {
    setModelStatus({
      loading: true,
      summary: "Reading Paseo Metadata Generation configuration...",
      error: null,
    });
    try {
      const res = await callModelStatus({});
      if (res.error) {
        setModelStatus({ loading: false, summary: "Unavailable", error: res.error });
        return;
      }
      const modeLabel = res.mode === "manual" ? "Manual" : "Automatic";
      const first = res.candidates[0];
      const summary = first
        ? `${modeLabel} · ${first.provider}/${first.model}${first.thinkingOptionId ? ` (${first.thinkingOptionId})` : ""}`
        : `${modeLabel} · No enabled provider/model found`;
      setModelStatus({ loading: false, summary, error: null });
    } catch (error) {
      setModelStatus({
        loading: false,
        summary: "Unavailable",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [callModelStatus]);

  useEffect(() => {
    void loadModelStatus();
  }, [loadModelStatus]);

  const styles = useMemo(
    () => ({
      text: { color: theme.colors.foreground, fontSize: 14 },
      notice: { color: theme.colors.foregroundMuted, fontSize: 13, marginTop: 6 },
      promptBox: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
        minHeight: 110,
        fontSize: 14,
        textAlignVertical: "top" as const,
      },
    }),
    [theme],
  );

  const saveBoolean = useCallback(
    (
      key:
        | "enabled"
        | "respectRepoPaseoJson"
        | "autoNameEmptyWorkspace"
        | "retitleFocusRecent"
        | "renameAgentTab"
        | "autoUpdateOnFolderDetected"
        | "periodicRefreshEnabled",
      value: boolean,
    ) => {
      setSavedNotice(null);
      void settings.save({ ...settings.values, [key]: value }, settings.revision);
    },
    [settings],
  );

  const handleSavePrompt = useCallback(async () => {
    setLocalError(null);
    setSavedNotice(null);

    const trimmedPrompt = promptDraft.trim();
    if (!trimmedPrompt) {
      setLocalError("Custom title instructions cannot be empty.");
      return;
    }

    const parsedMax = Number.parseInt(maxLenDraft.trim(), 10);
    if (!Number.isFinite(parsedMax) || parsedMax < 8 || parsedMax > 80) {
      setLocalError("Max length must be an integer between 8 and 80.");
      return;
    }

    const ok = await settings.save(
      {
        ...settings.values,
        promptInstructions: trimmedPrompt,
        maxLength: parsedMax,
      },
      draftRevision,
    );
    if (ok) {
      setSavedNotice("Saved and active immediately.");
    }
  }, [promptDraft, maxLenDraft, settings, draftRevision]);

  const handleSaveRefreshInterval = useCallback(async () => {
    setRefreshError(null);
    setRefreshSavedNotice(null);

    const parsedInterval = Number.parseInt(refreshIntervalDraft.trim(), 10);
    if (!Number.isFinite(parsedInterval) || parsedInterval < 1 || parsedInterval > 1440) {
      setRefreshError("Refresh interval must be an integer between 1 and 1440 minutes.");
      return;
    }

    const ok = await settings.save(
      {
        ...settings.values,
        periodicRefreshIntervalMinutes: parsedInterval,
      },
      draftRevision,
    );
    if (ok) {
      setRefreshSavedNotice("Saved and rescheduled.");
    }
  }, [refreshIntervalDraft, settings, draftRevision]);

  const handleResetDefaults = useCallback(async () => {
    setLocalError(null);
    setSavedNotice(null);
    const ok = await settings.save(
      {
        ...settings.values,
        promptInstructions: DEFAULT_TITLE_INSTRUCTIONS,
        maxLength: DEFAULT_MAX_LENGTH,
        periodicRefreshIntervalMinutes: DEFAULT_PERIODIC_REFRESH_INTERVAL_MINUTES,
      },
      settings.revision,
    );
    if (ok) {
      setPromptDraft(DEFAULT_TITLE_INSTRUCTIONS);
      setMaxLenDraft(String(DEFAULT_MAX_LENGTH));
      setRefreshIntervalDraft(String(DEFAULT_PERIODIC_REFRESH_INTERVAL_MINUTES));
      setSavedNotice("Restored default instructions.");
    }
  }, [settings]);

  const dirty =
    promptDraft.trim() !== settings.values.promptInstructions ||
    maxLenDraft.trim() !== String(settings.values.maxLength);
  const refreshDirty =
    refreshIntervalDraft.trim() !== String(settings.values.periodicRefreshIntervalMinutes);

  return (
    <View>
      <SettingsSection title="Model (from Paseo Metadata Generation)">
        <SettingsCard>
          <SettingsRow
            label="Active model"
            hint="Reuses the model configured under Settings > Host > Metadata. No separate API key needed."
            error={modelStatus.error ?? undefined}
          >
            <Text style={styles.text}>{modelStatus.summary}</Text>
          </SettingsRow>
          <SettingsAction
            label="Refresh model status"
            actionLabel={modelStatus.loading ? "Refreshing..." : "Refresh"}
            disabled={modelStatus.loading}
            onPress={() => void loadModelStatus()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Behavior">
        <SettingsCard>
          <SettingsSwitch
            label="Enable custom workspace titles"
            hint="Automatically generate sidebar titles using the prompt below for all workspaces, including non-Git directories."
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("enabled", v)}
          />
          <SettingsSwitch
            label="Respect repository paseo.json"
            hint="When a Git repository defines metadataGeneration.title.instructions in paseo.json, defer to that repository configuration."
            value={settings.values.respectRepoPaseoJson}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("respectRepoPaseoJson", v)}
          />
          <SettingsSwitch
            label="Auto-title empty workspaces"
            hint="When an empty workspace receives its first message later, generate a title after the first turn completes."
            value={settings.values.autoNameEmptyWorkspace}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("autoNameEmptyWorkspace", v)}
          />
          <SettingsSwitch
            label="Retitle from recent messages"
            hint="When regenerating a title (/retitle, /ai, Command Center), title the latest user messages and use the first message only as background. Turn off to title from the start of the conversation."
            value={settings.values.retitleFocusRecent}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("retitleFocusRecent", v)}
          />
          <SettingsSwitch
            label="Rename the agent Tab too"
            hint="Generate a concise semantic task summary for the agent Tab title while keeping the workspace title focused on the detected workspace folder."
            value={settings.values.renameAgentTab}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("renameAgentTab", v)}
          />
          <SettingsSwitch
            label="Auto-update title on sibling folder activity"
            hint="After an agent turn finishes, if it edited or ran commands in a sibling feature folder (such as ../feat_*) not yet reflected in the auto-generated title, re-run title generation once."
            value={settings.values.autoUpdateOnFolderDetected}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("autoUpdateOnFolderDetected", v)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Periodic Refresh">
        <SettingsCard>
          <SettingsSwitch
            label="Periodically refresh updated workspaces"
            hint="Re-check workspaces active within the last 7 days on a schedule, and regenerate titles only when conversation or folder context actually changed."
            value={settings.values.periodicRefreshEnabled}
            disabled={settings.saving}
            onValueChange={(v) => saveBoolean("periodicRefreshEnabled", v)}
          />
          <SettingsInput
            key={`refreshInterval-${settings.revision}`}
            label="Check interval in minutes (1-1440)"
            initialValue={refreshIntervalDraft}
            onChangeText={(text) => {
              setRefreshIntervalDraft(text);
              setRefreshSavedNotice(null);
              setRefreshError(null);
            }}
            disabled={settings.saving || !settings.values.periodicRefreshEnabled}
          />
          {refreshError ? (
            <SettingsRow label="Invalid interval" error={refreshError}>
              <View />
            </SettingsRow>
          ) : null}
          {refreshSavedNotice ? (
            <SettingsRow label="Status">
              <Text style={styles.notice}>{refreshSavedNotice}</Text>
            </SettingsRow>
          ) : null}
          <SettingsAction
            label="Save refresh interval"
            actionLabel={settings.saving ? "Saving..." : refreshDirty ? "Save interval" : "Saved"}
            disabled={settings.saving || !refreshDirty || !settings.values.periodicRefreshEnabled}
            onPress={() => void handleSaveRefreshInterval()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Custom Prompt">
        <SettingsCard>
          <SettingsRow
            label="Title style instructions"
            hint="Replaces the style guidance only; safety rules (no tools, JSON-only output) remain enforced."
            error={localError ?? settings.saveError ?? undefined}
          >
            <TextInput
              multiline
              value={promptDraft}
              onChangeText={(text) => {
                setPromptDraft(text);
                setSavedNotice(null);
              }}
              placeholder={DEFAULT_TITLE_INSTRUCTIONS}
              placeholderTextColor={theme.colors.foregroundMuted}
              editable={!settings.saving}
              style={styles.promptBox}
            />
            {savedNotice ? <Text style={styles.notice}>{savedNotice}</Text> : null}
          </SettingsRow>
          <SettingsInput
            key={`maxLen-${settings.revision}`}
            label="Max title length (8-80)"
            initialValue={maxLenDraft}
            onChangeText={(text) => {
              setMaxLenDraft(text);
              setSavedNotice(null);
            }}
            disabled={settings.saving}
          />
          <SettingsAction
            label="Save prompt and length"
            actionLabel={settings.saving ? "Saving..." : dirty ? "Save changes" : "Saved"}
            disabled={settings.saving || !dirty}
            onPress={() => void handleSavePrompt()}
          />
          <SettingsAction
            label="Reset prompt to defaults"
            actionLabel="Reset"
            disabled={settings.saving}
            onPress={() => void handleResetDefaults()}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function CustomTitleSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(titleSettings);
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading") {
    return <Text style={textStyle}>Loading settings...</Text>;
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Custom Title">
        <SettingsCard>
          <SettingsRow label="Failed to load settings" error={settings.error}>
            <Text style={textStyle}>Reload or reset plugin settings to recover.</Text>
          </SettingsRow>
          <SettingsAction label="Retry" actionLabel="Reload" onPress={() => void settings.reload()} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Restore defaults"
              actionLabel="Reset"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return <SettingsControls settings={settings} theme={theme} />;
}
