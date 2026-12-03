# 一等 xAI 品牌与 Grok Voice 接入方案

## 1. 背景与目标

当前仓库已可通过「兼容 API」使用 `https://api.x.ai/v1` + `grok-4.7`，但自定义入口默认 `contextWindow: 32768` 且关闭推理元数据，同时语音服务仅支持 `doubao`、`moss`、`openai`。

`@earendil-works/pi-ai` 1.5.0 已内置 `xaiProvider()`、`XAI_MODELS`（含 `grok-4.7` / `grok-4.6` / `grok-4.5` 500k 上下文与 `grok-4.3` 1M 上下文，全部启用 `reasoning: true` 与 `openai-responses`）以及 RFC 8628 设备码 `xaiOAuth`（已由 `registerBunOAuthFlows()` 静态注册）。本方案复用该内置供应商与现有 `RealtimeProtocolAdapter` 边界，分两个独立 PR 落地，不新增第三方依赖。

## 2. 复杂度与边界审视

| 变更 | 用途 | 成本与边界 |
| --- | --- | --- |
| 一等 `xai` 品牌 | 直接暴露 `https://api.x.ai/v1`、`grok-4.7` 500k 上下文、推理能力、模型目录与设备码 OAuth / API Key | 零新依赖；直接复用 `@earendil-works/pi-ai/providers/xai` |
| `createXaiRealtimeProtocol` | 通过 `wss://api.x.ai/v1/realtime` 接入 Grok Voice，输入直传原生 16 kHz PCM、输出 24 kHz PCM | 独立协议适配器，不污染 OpenAI Realtime 握手格式（xAI 无 `session.type: "realtime"`，且 `voice` / `turn_detection` 位于 `session` 顶层）；凭据复用 `VoiceCredentialStore` 的 `model` 槽位 `xai` API Key 回退机制 |
| xAI 服务端工具（`web_search` / `x_search`） | 不纳入本两轮 PR | 保留 `hasOpenAIWebSearch` 仅对 `api.openai.com/v1` 生效，避免未经显式开关即向 `api.x.ai` 注入额外计费工具 |

## 3. PR 拆分与规格

### PR 1：一等 xAI 品牌与模型目录（分支 `features/xai-brand`）

1. **`packages/looi-runtime/src/agent/llm-providers.ts`**
   - `LlmBrandId` 增加 `"xai"`。
   - `LLM_PROVIDER_CATALOG` 在 `"zai"` 与 `"custom"` 之间增加 `xai` 品牌：
     - `brandId: "xai"`, `label: "xAI / Grok"`, `shortLabel: "xAI"`
     - 渠道：`providerId: "xai"`, `label: "官方 API / SuperGrok 订阅"`, `baseUrl: "https://api.x.ai/v1"`, `protocolLabel: "OpenAI Responses"`, `authTypes: ["oauth", "api_key"]`, `defaultModelId: "grok-4.7"`
   - `getPresetProvider` 与 `PRESET_PROVIDER_IDS` 注册 `xaiProvider()`（来自 `@earendil-works/pi-ai/providers/xai`）。
2. **`apps/nsh`**
   - `scripts/build-runtime.ts` 手写 `LlmBrandId` 同步增加 `"xai"`。
   - `store.ts` `INITIAL_LLM_SNAPSHOT` 增加 `xai` 品牌初始项。
   - `ui/ModelsSpaceView.tsx` 为 `brandId() === "xai"` 提供 OAuth 登录按钮文案 `t("signInWithXai")`。
   - `i18n/catalog.ts`、`i18n/runtime-catalog.ts` 补齐中英文文案。
3. **测试**
   - `packages/looi-runtime/test/llm-providers.test.ts`：覆盖 7 品牌目录顺序、`resolveProviderBaseUrl("xai")`、`grok-4.7`（`500000` 上下文、`reasoning: true`、`openai-responses`）与 `grok-4.3`（`1000000` 上下文）、API Key 存储解析，以及 `xai` 设备码 OAuth 持久化。
   - `apps/nsh/tests/app_ui.rs`：断言模型页展示 `"xAI / Grok"` 且点击 `brand-xai` 显示 `https://api.x.ai/v1`。

### PR 2：Grok Voice 实时语音服务（分支 `features/grok-voice`）

1. **`packages/looi-runtime/src/voice/realtime-protocol.ts`**
   - `RealtimeProviderId` 增加 `"xai"`。
   - 新增 `createXaiRealtimeProtocol(options)`：
     - `providerId: "xai"`，默认 `model: "grok-voice-latest"`
     - `inputSampleRate: 16000`（直传本地采集的 16 kHz PCM16LE，免重采样），`outputSampleRate: 24000`
     - `connectTarget(apiKey)`：`wss://api.x.ai/v1/realtime?model=${encodeURIComponent(model)}`，Header `Authorization: Bearer ${apiKey.trim()}`
     - `createHandshakeMessages`：发送 `session.update`，`session` 顶层含 `voice`（默认 `"ara"`）、`instructions`、`turn_detection`（对话为 `{ type: "server_vad" }`，试听为 `null`）、`audio.input.format = { type: "audio/pcm", rate: 16000 }`、`audio.output.format = { type: "audio/pcm", rate: 24000 }`、`tools`
     - `encodeInstructionsUpdate`：`{ type: "session.update", session: { instructions } }`
     - `encodeAudioAppend`：原始 16 kHz PCM Base64 写入 `input_audio_buffer.append`
     - `encodeProactiveSpeech` / `encodePreviewSpeech` / `encodeToolReply` / `encodeInterrupt` / `encodeMute` / `parseServerEvent`：完整支持 `session.updated`、`response.output_audio.delta/done`、`response.output_audio_transcript.delta/done`、`input_audio_buffer.speech_started/stopped/committed`、`conversation.item.input_audio_transcription.completed/failed`、`response.function_call_arguments.done`、`response.done`、`error`。
   - `resolveRealtimeProtocol` 路由 `"xai"` / `"grok"` 到 `createXaiRealtimeProtocol`。
2. **`apps/nsh`**
   - `runtime/voice/protocol.ts` 导出 `createXaiRealtimeProtocol`。
   - `runtime/voice/credentials.ts` 支持 `"xai"`（`providerLabel: "Grok Voice (xAI)"`、默认音色 `"ara"`、`configuredProviders.xai`、`setVoiceId` 白名单；复用 `model` 凭据槽中 `xai` 的 `api_key`）。
   - `voice-defaults.ts` 增加 `XAI_DEFAULT_VOICE_ID = "ara"`；`ui/doubao-voices.ts` 增加 `VOICE_PROVIDERS` `"xai"` 与官方音色预设 `ara`、`eve`、`rex`、`leo`、`sal`；同步 `i18n` 文案。
3. **测试**
   - `packages/looi-runtime/test/realtime-protocol.test.ts`：覆盖 `createXaiRealtimeProtocol` 握手、16 kHz 直传音频、指令更新、主动播报、工具回传、打断与服务端事件解析。
   - `apps/nsh/tests/voice-openai-cases.ts`（或独立 `voice-xai-cases.ts` 并入 `test:voice-runtime`）：验证 `VoiceRuntime` 选定 `xai`、复用 `model` 槽 `xai` API Key、握手发送 `voice: "ara"` 与 `16000/24000` 音频格式以及音色试听。
