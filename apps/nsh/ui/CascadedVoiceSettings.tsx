import { t, translateMessage } from "../i18n";
import { nativeErrorReason, uiMessage } from "../runtime/messages";
import { Clipboard, signal, Text, View } from "nsh";
import { Button, Input, Switch } from "nsh/base";
import {
  isDefaultOpenAiAsrBaseUrl,
  type CascadedLocalAsrModelId,
  type CascadedModelId,
  type CascadedPausePreset,
  type CascadedVoiceConfig,
} from "../generated/looi-runtime.js";
import type { createAppStore } from "../store";
import { CascadedModelCard } from "./CascadedModelCard";
import { CascadedTtsSlot } from "./CascadedTtsSlot";
import { ActionButton, SelectField } from "./Controls";

const LOCAL_ASR_MODEL_OPTIONS: ReadonlyArray<{
  value: CascadedLocalAsrModelId;
  title: string;
}> = [
  { value: "sensevoice", title: "SenseVoiceSmall INT8 (ZH/EN/JA/KO · 241 MB)" },
  { value: "whisper-small", title: "Whisper Small INT8 (DE/ZH/EN · 375 MB)" },
  { value: "whisper-turbo", title: "Whisper Large-v3-Turbo INT8 (DE/ZH/EN · 1.04 GB)" },
];

const ALL_CASCADED_MODEL_IDS: readonly CascadedModelId[] = [
  "sensevoice",
  "whisper-small",
  "whisper-turbo",
  "zipformer",
];

const CLOUD_ASR_PRESETS = [
  {
    id: "openai-4o-mini",
    label: "OpenAI 4o-mini",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini-transcribe",
  },
  {
    id: "openai-whisper",
    label: "OpenAI Whisper",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1",
  },
  {
    id: "groq-whisper",
    label: "Groq Turbo",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
  },
] as const;

const CLOUD_ASR_LANGUAGE_OPTIONS = [
  { value: "", labelKey: "cascadedAsrCloudLanguageAuto" as const },
  { value: "de", title: "Deutsch (de)" },
  { value: "zh", title: "中文 (zh)" },
  { value: "en", title: "English (en)" },
  { value: "fr", title: "Français (fr)" },
  { value: "ja", title: "日本語 (ja)" },
  { value: "it", title: "Italiano (it)" },
  { value: "ko", title: "한국어 (ko)" },
] as const;

const PAUSE_PRESETS: ReadonlyArray<{
  id: CascadedPausePreset;
  labelKey: "cascadedPauseFast" | "cascadedPauseBalanced" | "cascadedPausePatient";
}> = [
  { id: "fast", labelKey: "cascadedPauseFast" },
  { id: "balanced", labelKey: "cascadedPauseBalanced" },
  { id: "patient", labelKey: "cascadedPausePatient" },
];

/** Landscape-friendly settings panel for Cascaded Voice mode (3 slots, pause presets, streaming toggle, and 2 model cards). */
export function CascadedVoiceSettings(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const initial = props.store.cascadedConfig();
  const cloudAsrUrlDraft = signal(initial.cloudAsrBaseUrl);
  const cloudAsrModelDraft = signal(initial.cloudAsrModel);
  const cloudAsrKeyDraft = signal("");
  const showCloudAsrKey = signal(false);
  const asrError = signal("");
  const llmCustomExpanded = signal(initial.llmOverride !== null);
  const modelActionBusy = signal<CascadedModelId | null>(null);
  const releasingModels = signal(false);

  const cfg = () => props.store.cascadedConfig();
  const isLlmCustomSelected = () => llmCustomExpanded() || cfg().llmOverride !== null;
  const models = () => props.store.cascadedModels();
  const releaseModels = async () => {
    releasingModels.set(true);
    try {
      await props.store.releaseCascadedModelMemory();
      props.store.notify(uiMessage("cascadedMemoryReleased"));
    } catch (error) {
      props.store.notify(nativeErrorReason(error));
    } finally {
      releasingModels.set(false);
    }
  };

  const patchConfig = (patch: Partial<CascadedVoiceConfig>, toastKey?: string): boolean => {
    try {
      props.store.updateCascadedConfig(patch);
      if (toastKey) props.store.notify(toastKey);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      props.store.notify(uiMessage("cascadedSettingsInvalidToast", { reason }));
      return false;
    }
  };

  const readClipboard = async () => {
    try {
      const text = (await Clipboard.readText()).trim();
      if (!text) props.store.notify(uiMessage("voiceClipboardEmpty"));
      return text;
    } catch (error) {
      props.store.notify(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
      return "";
    }
  };

  const llmModelChoices = () => {
    const snap = props.store.llm();
    const items: Array<{ value: string; title: string; group: string }> = [];
    for (const brand of snap.brands) {
      for (const ch of brand.channels) {
        if (!ch.hasApiKey && !ch.hasOAuth) continue;
        if (ch.providerId === "custom" && snap.custom.modelId) {
          items.push({
            value: `custom:::${snap.custom.modelId}`,
            title: snap.custom.modelId,
            group: translateMessage(ch.label),
          });
          continue;
        }
        for (const m of ch.models) {
          items.push({
            value: `${ch.providerId}:::${m.id}`,
            title: m.name || m.id,
            group: translateMessage(ch.label),
          });
        }
      }
    }
    const override = cfg().llmOverride;
    if (override) {
      const val = `${override.providerId}:::${override.modelId}`;
      if (!items.some((i) => i.value === val)) {
        items.unshift({ value: val, title: override.modelId, group: override.providerId });
      }
    }
    return items;
  };

  const activeLlmSummary = () => {
    const activeSel = props.store.llm().active;
    if (!activeSel) return t("cascadedLlmNoneActive");
    return t("cascadedLlmActivePrefix", { model: `${activeSel.providerId} / ${activeSel.modelId}` });
  };

  const saveCloudAsr = () => {
    asrError.set("");
    const key = cloudAsrKeyDraft().trim();
    const url = cloudAsrUrlDraft().trim();
    const canReuseOpenAiKey = isDefaultOpenAiAsrBaseUrl(url) && props.store.isVoiceProviderConfigured("openai");
    const hasExplicitOrReusedKey = Boolean(key) || (cfg().hasCloudAsrApiKey && !cfg().cloudAsrUsesOpenAiKey) || canReuseOpenAiKey;
    if (!hasExplicitOrReusedKey) {
      asrError.set("@looi:cascadedAsrCloudMissingHint");
      return;
    }
    try {
      props.store.updateCascadedConfig({
        asrMode: "cloud",
        cloudAsrBaseUrl: url,
        cloudAsrModel: cloudAsrModelDraft().trim(),
        ...(key ? { cloudAsrApiKey: key } : {}),
      });
      cloudAsrKeyDraft.set("");
      showCloudAsrKey.set(false);
      props.store.notify("@looi:cascadedAsrSavedToast");
    } catch (error) {
      asrError.set(error instanceof Error ? error.message : String(error));
    }
  };

  const runModelOp = async (id: CascadedModelId, op: "download" | "cancel" | "delete") => {
    modelActionBusy.set(id);
    try {
      if (op === "download") await props.store.downloadCascadedModel(id);
      else if (op === "cancel") await props.store.cancelCascadedModelDownload(id);
      else await props.store.deleteCascadedModel(id);
    } catch {
      // Exact stage/code error is stored on card.lastError and rendered inside CascadedModelCard.
    } finally {
      if (modelActionBusy() === id) modelActionBusy.set(null);
    }
  };

  const segmentBtnClass = (selected: boolean) =>
    selected
      ? "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-150"
      : "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-transparent items-center justify-center active:bg-card transition-colors duration-150";

  return (
    <View testID="cascaded-voice-settings" class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="flex-1 text-muted-foreground text-xs">{t("cascadedMemoryHint")}</Text>
        <ActionButton
          testID="cascaded-release-memory"
          compact={true}
          label={releasingModels() ? t("cascadedMemoryReleasing") : t("cascadedMemoryRelease")}
          disabled={
            releasingModels() || !["idle", "standby", "error"].includes(props.store.voiceState().phase)
          }
          onPress={() => void releaseModels()}
        />
      </View>
      {/* Slot 1: Recognition (Local SenseVoice vs Cloud ASR) */}
      <View class="rounded-xl border border-border bg-background p-3 gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedAsrSection")}</Text>
          <If when={cfg().hasCloudAsrApiKey}>
            <Text class="text-verified text-xs font-mono">{cfg().cloudAsrKeyHint || t("voiceConfiguredBadge")}</Text>
          </If>
        </View>
        <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
          <Button
            testID="cascaded-asr-local"
            selected={cfg().asrMode === "local"}
            onPress={() => patchConfig({ asrMode: "local" })}
            class={segmentBtnClass(cfg().asrMode === "local")}
          >
            <Text class={cfg().asrMode === "local" ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedAsrLocal")}
            </Text>
          </Button>
          <Button
            testID="cascaded-asr-cloud"
            selected={cfg().asrMode === "cloud"}
            onPress={() => patchConfig({ asrMode: "cloud" })}
            class={segmentBtnClass(cfg().asrMode === "cloud")}
          >
            <Text class={cfg().asrMode === "cloud" ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedAsrCloud")}
            </Text>
          </Button>
        </View>

        <If when={cfg().asrMode === "local"}>
          <View class="gap-1.5">
            <SelectField
              testID="cascaded-local-asr-model"
              accessibilityLabel={t("cascadedAsrLocalModelLabel")}
              compact={true}
              disabled={!props.store.ready()}
              items={LOCAL_ASR_MODEL_OPTIONS.map((opt) => ({
                value: opt.value,
                title: opt.title,
              }))}
              value={cfg().localAsrModel}
              onChange={(value) => {
                patchConfig({ localAsrModel: value as CascadedLocalAsrModelId });
              }}
            />
            <Text class="text-muted-foreground text-xs">{t("cascadedAsrLocalGermanHint")}</Text>
          </View>
        </If>

        <If when={cfg().asrMode === "local" && models()?.[cfg().localAsrModel]?.state !== "ready" && !cfg().hasCloudAsrApiKey}>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-muted-foreground text-xs flex-1 min-w-0">{t("cascadedAsrNeedModelOrCloudPrompt")}</Text>
            <Button
              testID="cascaded-switch-cloud-asr"
              onPress={() => patchConfig({ asrMode: "cloud" })}
              class="min-h-8 px-2.5 rounded-lg border border-border bg-card items-center justify-center active:bg-muted shrink-0"
            >
              <Text class="text-foreground text-xs font-medium">{t("cascadedAsrSwitchToCloud")}</Text>
            </Button>
          </View>
        </If>

        <If when={cfg().asrMode === "cloud"}>
          <View class="gap-2 pt-1 border-t border-border">
            <Text class={cfg().hasCloudAsrApiKey ? "text-verified text-xs" : "text-warning text-xs"}>
              {cfg().cloudAsrUsesOpenAiKey
                ? t("cascadedAsrCloudOpenAiReusedHint")
                : cfg().hasCloudAsrApiKey
                  ? t("cascadedAsrCloudSavedHint")
                  : t("cascadedAsrCloudMissingHint")}
            </Text>
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudPresetHint")}</Text>
              {CLOUD_ASR_PRESETS.map((preset) => (
                <Button
                  testID={`cascaded-cloud-asr-preset-${preset.id}`}
                  hitSlop={4}
                  onPress={() => {
                    cloudAsrUrlDraft.set(preset.baseUrl);
                    cloudAsrModelDraft.set(preset.model);
                    asrError.set("");
                  }}
                  class="min-h-7 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted"
                >
                  <Text class="text-foreground text-xs">{preset.label}</Text>
                </Button>
              ))}
            </View>
            <SelectField
              testID="cascaded-cloud-asr-language"
              accessibilityLabel={t("cascadedAsrCloudLanguageLabel")}
              compact={true}
              disabled={!props.store.ready()}
              items={CLOUD_ASR_LANGUAGE_OPTIONS.map((opt) => ({
                value: opt.value,
                title: "labelKey" in opt ? t(opt.labelKey) : opt.title,
              }))}
              value={cfg().cloudAsrLanguage}
              onChange={(value) => {
                patchConfig({ cloudAsrLanguage: value });
              }}
            />
            <View class="flex-row gap-2">
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudUrlLabel")}</Text>
                <Input
                  testID="cascaded-cloud-asr-url"
                  value={cloudAsrUrlDraft()}
                  onChange={(e) => { cloudAsrUrlDraft.set(e.value); asrError.set(""); }}
                  placeholder="https://api.openai.com/v1"
                  autoCorrect={false}
                  autoCapitalize="none"
                  class="h-10 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring"
                />
              </View>
              <View class="w-32 gap-1">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudModelLabel")}</Text>
                <Input
                  testID="cascaded-cloud-asr-model"
                  value={cloudAsrModelDraft()}
                  onChange={(e) => { cloudAsrModelDraft.set(e.value); asrError.set(""); }}
                  placeholder="whisper-1"
                  autoCorrect={false}
                  autoCapitalize="none"
                  class="h-10 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring"
                />
              </View>
            </View>
            <View class="gap-1">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudKeyLabel")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Button onPress={() => void readClipboard().then((v) => { if (v) cloudAsrKeyDraft.set(v); })} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                    <Text class="text-foreground text-xs">{t("voicePasteKey")}</Text>
                  </Button>
                  <Button onPress={() => showCloudAsrKey.set(!showCloudAsrKey())} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                    <Text class="text-muted-foreground text-xs">{showCloudAsrKey() ? t("voiceHideKey") : t("voiceShowKey")}</Text>
                  </Button>
                </View>
              </View>
              <Input
                testID="cascaded-cloud-asr-key"
                value={cloudAsrKeyDraft()}
                onChange={(e) => { cloudAsrKeyDraft.set(e.value); asrError.set(""); }}
                masked={!showCloudAsrKey()}
                placeholder={cfg().cloudAsrKeyHint || "sk-..."}
                autoCorrect={false}
                autoCapitalize="none"
                onSubmit={saveCloudAsr}
                class="h-10 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring"
              />
            </View>
            <If when={Boolean(asrError())}>
              <Text role="alert" class="text-destructive text-xs">{translateMessage(asrError())}</Text>
            </If>
            <View class="flex-row items-center justify-end gap-2">
              <If when={cfg().hasCloudAsrApiKey && !cfg().cloudAsrUsesOpenAiKey}>
                <ActionButton
                  label={t("voiceClearKey")}
                  testID="cascaded-cloud-asr-clear"
                  kind="danger"
                  compact={true}
                  onPress={() => patchConfig({ cloudAsrApiKey: "" })}
                />
              </If>
              <ActionButton
                label={t("cascadedAsrSaveSettings")}
                testID="cascaded-cloud-asr-save"
                kind="primary"
                compact={true}
                onPress={saveCloudAsr}
              />
            </View>
          </View>
        </If>
      </View>

      {/* Slot 2: Conversation Model (Follow App Model vs Custom Override) */}
      <View class="rounded-xl border border-border bg-background p-3 gap-2">
        <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedLlmSection")}</Text>
        <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
          <Button
            testID="cascaded-llm-follow-app"
            selected={!isLlmCustomSelected()}
            onPress={() => {
              llmCustomExpanded.set(false);
              if (cfg().llmOverride !== null) patchConfig({ llmOverride: null });
            }}
            class={segmentBtnClass(!isLlmCustomSelected())}
          >
            <Text class={!isLlmCustomSelected() ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedLlmFollowApp")}
            </Text>
          </Button>
          <Button
            testID="cascaded-llm-custom"
            selected={isLlmCustomSelected()}
            onPress={() => {
              llmCustomExpanded.set(true);
              if (cfg().llmOverride) return;
              const first = llmModelChoices()[0];
              if (first) {
                const idx = first.value.indexOf(":::");
                if (idx > 0) patchConfig({ llmOverride: { providerId: first.value.slice(0, idx), modelId: first.value.slice(idx + 3) } });
              } else {
                const activeSel = props.store.llm().active;
                if (activeSel) patchConfig({ llmOverride: { providerId: activeSel.providerId, modelId: activeSel.modelId } });
              }
            }}
            class={segmentBtnClass(isLlmCustomSelected())}
          >
            <Text class={isLlmCustomSelected() ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedLlmCustomOverride")}
            </Text>
          </Button>
        </View>
        <If
          when={isLlmCustomSelected()}
          else={<Text class="text-muted-foreground text-xs font-mono">{activeLlmSummary()}</Text>}
        >
          <If
            when={llmModelChoices().length > 0}
            else={
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-warning text-xs flex-1 min-w-0">{t("cascadedLlmNoConfiguredModels")}</Text>
                <ActionButton label={t("cascadedLlmOpenModelsBtn")} compact={true} onPress={() => props.store.openSpace("models")} />
              </View>
            }
          >
            <SelectField
              accessibilityLabel={t("cascadedLlmSelectModelLabel")}
              testID="cascaded-llm-override-select"
              compact={true}
              items={llmModelChoices()}
              value={cfg().llmOverride ? `${cfg().llmOverride!.providerId}:::${cfg().llmOverride!.modelId}` : ""}
              onChange={(val) => {
                const idx = val.indexOf(":::");
                if (idx <= 0) return;
                patchConfig({ llmOverride: { providerId: val.slice(0, idx), modelId: val.slice(idx + 3) } });
              }}
            />
          </If>
        </If>
      </View>

      {/* Slot 3: Voice Synthesis */}
      <CascadedTtsSlot store={props.store} onPatch={patchConfig} />

      {/* Pause Presets & Streaming Subtitle Toggle */}
      <View class="rounded-xl border border-border bg-background p-3 gap-2.5">
        <View class="gap-1.5">
          <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedPauseSection")}</Text>
          <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
            {PAUSE_PRESETS.map((preset) => (
              <Button
                testID={`cascaded-pause-${preset.id}`}
                selected={cfg().pausePreset === preset.id}
                onPress={() => patchConfig({ pausePreset: preset.id })}
                class={segmentBtnClass(cfg().pausePreset === preset.id)}
              >
                <Text class={cfg().pausePreset === preset.id ? "text-foreground text-xs font-bold tabular-nums" : "text-muted-foreground text-xs font-medium tabular-nums"}>
                  {t(preset.labelKey)}
                </Text>
              </Button>
            ))}
          </View>
        </View>

        <View class="pt-2 border-t border-border gap-1">
          <View class="min-h-9 flex-row items-center justify-between gap-3">
            <Text class="text-foreground text-xs font-semibold flex-1">{t("cascadedStreamingSubtitleToggle")}</Text>
            <Switch
              testID="cascaded-streaming-subtitle-toggle"
              accessibilityLabel={t("cascadedStreamingSubtitleToggle")}
              checked={cfg().streamingSubtitleEnabled}
              hitSlop={10}
              onChange={(ev) => patchConfig({ streamingSubtitleEnabled: ev.checked })}
              class="flex-row items-center justify-center"
              trackClass="w-11 h-6 rounded-full bg-border border border-border p-0.5 justify-center checked:bg-verified checked:border-verified"
              thumbClass="w-5 h-5 rounded-full bg-card checked:translate-x-5"
            />
          </View>
          <Text class="text-muted-foreground text-xs">{t("cascadedStreamingSubtitleHint")}</Text>
        </View>
      </View>

      {/* Independent On-Demand Local Model Cards */}
      <View class="gap-2">
        <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedModelsSection")}</Text>
        {ALL_CASCADED_MODEL_IDS.map((modelId) => (
          <CascadedModelCard
            modelId={modelId}
            card={models()?.[modelId]}
            requiredForLocalAsr={cfg().asrMode === "local" && cfg().localAsrModel === modelId}
            hasCloudAsrKey={cfg().hasCloudAsrApiKey}
            busyAction={modelActionBusy() === modelId}
            onDownload={() => void runModelOp(modelId, "download")}
            onCancel={() => void runModelOp(modelId, "cancel")}
            onDelete={() => void runModelOp(modelId, "delete")}
          />
        ))}
      </View>
    </View>
  );
}
