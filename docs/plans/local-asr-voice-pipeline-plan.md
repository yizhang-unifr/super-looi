# iOS 本地语音级联闭环实施方案（Hey LOOI → 本地 VAD + ASR → LLM → 本地 TTS）

## 1. 背景与目标

`Super-LOOI` 已完成 iOS 本地 TTS（`LocalTtsHost` + `LocalTtsRuntime` + 横屏 UI）与 Zipformer 本地唤醒（`Hey LOOI` / `嘿露伊` / `你好露伊`）真机闭环，但在未配置云端实时语音（豆包 / MOSS-Live / OpenAI Realtime）API Key 时，唤醒后仍会尝试连接默认云端语音服务导致鉴权失败。

本方案复用已静态链接的 `sherpa-onnx` v2.0.3（内置 `SherpaOnnxVoiceActivityDetector` 与 `SherpaOnnxOfflineRecognizer`）和现有 `VoiceAudio` 单流音频通道，**不引入任何新的原生依赖库**，打通完整的本地语音级联闭环：

1. **唤醒待机**：`VoiceAudio` 运行本地 Zipformer KWS（16 kHz），监听 `Hey LOOI` / `嘿露伊` / `你好露伊`（无需任何云端实时语音 API Key）。
2. **本地监听与判停（VAD）**：唤醒命中或手动点「开始对话」后播放就绪提示音，切入 `VoiceAudio` 16 kHz 采集，将 PCM16LE 帧喂入 **Silero VAD**（`silero_vad.onnx`，629 KB），自动识别人声开始与说完判停；12 秒无人声自动回落 `Hey LOOI` 待机。
3. **本地离线识别（ASR）**：Silero VAD 吐出完整语段后，在后台工作线程执行 **SenseVoice int8**（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09`，158 MB，自动识别中/英/日/韩/粤并启用标点与 ITN），将转写文本即时展示在对话界面。
4. **LLM 推理与工具执行**：将识别出的用户文本直接交给当前已配置的文字模型执行器（例如 **xAI Grok**、OpenAI、DeepSeek 或后续本地 LLM），完整保留工具调用能力（智能家居、ArXiv、Yahoo、Deezer、狼人杀、底座控制等）。
5. **本地语音朗读与多轮续说**：LLM 返回回复后直接交给既有 `LocalTtsRuntime` 按句合成并通过同一 `VoiceAudio`（24 kHz）外放；播报完毕自动切回本地监听等待下一轮追问（12 秒静默自动回待机），播报或思考期间点「停止」立即打断。

## 2. 边界与约束

- **零新原生依赖**：复用 `sherpa-onnx` v2.0.3 `SherpaOnnxC.framework` + `onnxruntime` 1.28.2、`bzip2 = "0.6"`、`tar = "0.4"`、`sha2`、`reqwest` 与现有 `VoiceAudio`。
- **App 自有模型资产**：SenseVoice int8（158 MB）与 Silero VAD（629 KB）均由 App 直接从 `k2-fsa/sherpa-onnx` 官方 Release 流式下载并校验固定 SHA256，解压落盘至 `<data_dir>/asr/sense-voice-int8/`。
  - `sense-voice-int8`：`https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2`（SHA256 `7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63`）
  - `silero_vad.onnx`：`https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx`（SHA256 `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6`）
- **单平台闭环与诚实错误链**：本次聚焦 iOS 真机闭环；非 iOS 宿主调用 `LocalAsrHost` 返回结构化 `{ stage, code: "ERR_LOCAL_ASR_UNSUPPORTED_HOST", reason }`，全链路不吞错、不改写底层错误码。
- **不侵入云端实时语音**：现有 `LiveVoiceSession`（豆包 / MOSS-Live / OpenAI WebSocket）保持独立不掺杂级联逻辑；`local` 作为独立一等语音模式与 `VoiceRuntime` 清晰互斥。

## 3. 模块边界设计

### 3.1 原生层：`LocalAsrHost`（`apps/nsh/src/local_asr.rs`、`ffi.rs`、`pack.rs`）

对外暴露精简、深度的 JS 宿主对象（在 `apps/nsh/src/lib.rs` 注册为 `LocalAsrHost`）：

- `supported(): boolean` / `storageDir(): string`
- `packStatus(): LocalAsrPackStatus`（校验 `model.int8.onnx`、`tokens.txt`、`silero_vad.onnx`）
- `downloadStatus(): LocalAsrDownloadStatus`
- `installPack(asrUrl, asrSha256, vadUrl, vadSha256): Promise<LocalAsrOpResult>`（串行下载并 SHA256 校验两个文件，安全解压 `.tar.bz2` + 原子提交，支持 30 秒读超时与 `cancelDownload()` 即时取消）
- `cancelDownload(): void` / `removePack(): Promise<LocalAsrOpResult>`
- `modelStatus(): LocalAsrModelStatus`（`loaded`, `vadReady`, `recognizing`, `packId`）
- `loadModel(): Promise<LocalAsrLoadResult>` / `unloadModel(): Promise<LocalAsrModelStatus>`
- `resetVad(): void`
- `feedAudio(pcm16k: Uint8Array): LocalAsrVadPollResult`（同步喂入 16 kHz mono PCM16LE 到 Silero VAD，返回 `{ ok, speechDetected, hasSegment, bufferedSamples, failure? }`；单帧 <0.5 ms）
- `flushAndTranscribe(flush?: boolean, language?: string): Promise<LocalAsrTranscribeResult>`（取出已闭合的 VAD 语段或在手动结束时 `flush=true` 刷出尾帧，在后台线程执行 SenseVoice int8 解码，返回 `{ ok, text, lang, durationMs, decodeMs, rtf, failure? }`）

**关键并发与内存不变量**：
- 锁序固定为 `download_lock -> engine_lock -> vad_lock -> snapshot_lock`，避免死锁。
- `installPack` 与 `removePack` 在磁盘切换前先卸载常驻引擎（或等待当前解码结束），防止删除正在 mmap/读取的 ONNX 文件。
- 单次语段采样数硬上限 30 秒（480,000 samples），防止长时间环境噪音导致内存膨胀。

### 3.2 运行时层：`LocalVoiceCascadeRuntime`（`apps/nsh/runtime/local-voice-cascade.ts`）

纯 TypeScript 编排器，通过端口注入（`LocalAsrNativePort`、`LocalCascadeAudioPort`、`LocalCascadeTtsPort`、`LocalCascadeLlmPort`），支持 100% Node 单元测试覆盖：

- 状态集合对齐 UI 既有 `VoicePhase`：`idle` / `permission` / `standby` / `connecting`（加载本地模型） / `listening` / `speaking` / `error`，外加 `localAsr` 快照（包安装状态、下载进度、最近识别耗时/RTF、结构化错误）。
- 完整生命周期：
  1. `enterStandby()`：检查麦克风权限 → `audio.setCaptureMode("kws")` → 轮询 `audio.status().wakeWord` → 命中后自动 `start({ fromWakeWord: true })`。
  2. `start()`：确保 ASR 模型已加载 → `audio.playReadyCue()` → `audio.setCaptureMode("conversation")` → `asr.resetVad()` → 进入 `listening`，每 30 ms 调用 `audio.takeCapture()` 喂入 `asr.feedAudio()` 并上报实时音量电平。
  3. 静音超时：连续 12 秒未检测到人声（`!speechDetected`）自动结束监听回落 `standby`。
  4. 语段闭合：`hasSegment === true` 时静音麦克风采集（防 TTS 回灌与并发污染）→ `asr.flushAndTranscribe()` → 展示用户转写 → 调用 `sendTurn(text)` 获取 LLM 文本回复 → 切 `speaking` 并调用 `tts.speak(reply)` → 播报完成取消静音、重置 VAD 回到 `listening` 进行多轮续说。
  5. 打断与停止：`interrupt()` / `stop()` 递增代次 `generation`、立即停止 `LocalTtsRuntime`、中止进行中的 LLM 回合并清理录音队列。

### 3.3 状态层与横屏 UI（`store.ts`、`VoiceSpaceView.tsx`、`LocalTtsSection.tsx`、`extra-catalog.ts`）

- 在 `VOICE_PROVIDERS` 新增一等选项 **`local`（本地语音 / Local Voice）**，与 `doubao`、`moss`、`openai` 并列持久化。
- 当选中 `local` 时：
  - `store.ts` 将 `VoiceSpaceView`、`VoiceServiceBar`（首页顶栏麦克风按钮）、`Hey LOOI` 唤醒待机与前后台切换路由至 `LocalVoiceCascadeRuntime`，同时停止云端 `VoiceRuntime`（完全不触发豆包/MOSS/OpenAI 连接）。
  - 语音设置页第 1 节在 `local` 模式下隐藏云端 API Key 表单，直接展示**本地语音就绪卡片**：
    - **本地识别模型（SenseVoice + Silero VAD，158 MB）**：下载 / 进度 / 取消 / 删除 / 卸载按钮与状态徽章。
    - **文字推理模型（LLM）**：显示当前已选文字模型（如 `xAI · grok-4.7`），未配置时提供跳转「模型设置」按钮。
    - **本地语音合成（TTS）**：联动下方第 4 节已安装的 `Theresa` / `Supertonic 3 int8` / `looi-vits-zh`。

## 4. 分 PR 交付计划

1. **PR 1（`features/local-asr-native`）**：本方案文档 + `LocalAsrHost` 原生模块（`local_asr.rs` / `ffi.rs` / `pack.rs` / `lib.rs`）+ Rust 单元测试 + 独立子 agent 评审 + CI 全绿。
2. **PR 2（`features/local-voice-cascade-runtime`）**：`LocalVoiceCascadeRuntime` + `build-runtime.ts` 导出与声明 + `apps/nsh/tests/local-voice-cascade.node.ts` TDD 回归 + 独立子 agent 评审 + CI 全绿。
3. **PR 3（`features/local-voice-cascade-ui`）**：`store.ts` 路由与互斥、`VoiceSpaceView.tsx` 本地语音一等模式与 ASR 模型包管理 UI、i18n、`app_ui.rs` 横屏无头回归、`docs/arch/` 同步 + 独立子 agent 评审 + CI 全绿 + **iPhone 16 Pro Max 真机横屏实测**（`Hey LOOI` → 说话 → SenseVoice → xAI → 本地 TTS）。
