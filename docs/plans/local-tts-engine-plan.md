# iOS 本地 TTS 引擎闭环实施方案

## 1. 目标与边界

本方案交付 Super-LOOI 在 iOS 端的本地文字转语音（TTS，Text-to-Speech）完整闭环：文本推理仍由当前选中的云端大语言模型（LLM，如 Grok 4.7、OpenAI、Kimi 等）生成，本地 TTS 引擎负责在手机端离线将文字按句合成为 24 kHz 单声道 PCM16LE 音频，并直接送入现有 `VoiceAudio` 播放队列。

明确边界：

- **目标平台**：当前仅实现 iOS 端本地 TTS 闭环；Android 同步升级 `sherpa-onnx` 至 `v2.0.3` 并保持 Zipformer KWS（Keyword Spotting，关键词唤醒）与 16 KB ELF 对齐检查通过，非 iOS 宿主调用本地 TTS 时返回结构化不可用错误 `ERR_LOCAL_TTS_UNSUPPORTED_HOST`。
- **Grok Voice**：`wss://api.x.ai/v1/realtime` 实时语音暂缓，不在本计划内实现。
- **本地 LLM**：后续另立计划接入，且仅用于本地推理（reasoning/inference），不纳入本轮。
- **自定义学生音色训练**：蒸馏与训练流程归属独立 macOS 项目 `/Users/justin/Projects/mac_app/sherpa-voice-student`，Super-LOOI 仅提供 `looi-vits-zh/` 槽位的目录校验、`manifest.json` 读取与离线合成加载。
- **模型包分发**：模型包约 240 MB，不打进 IPA，由 App 在运行期直接下载并解压至私有存储 `data_dir/tts/<packId>/`，不依赖开发机 CLI 或中转服务。

## 2. 依赖升级与复杂度审视

### 2.1 升级 `sherpa-onnx` `v1.12.26` → `v2.0.3`

- **必要性**：已核对 `v1.12.26` 与 `v2.0.3` 的 `c-api.h`。`v1.12.26` 的 `SherpaOnnxOfflineTtsModelConfig` 不含 `supertonic` 字段，且当前仓库链接的是裁剪掉合成代码的 `ios-no-tts` 产物。`v2.0.3` 完整提供 `SherpaOnnxOfflineTtsSupertonicModelConfig`、`SherpaOnnxGenerationConfig` 与 `SherpaOnnxOfflineTtsGenerateWithConfig`，同时 `SherpaOnnxOnlineModelConfig` 与 `SherpaOnnxKeywordSpotterConfig` 字段布局与现有 `apps/nsh/src/audio/kws.rs` 完全一致，Zipformer 唤醒词无 ABI 破坏。
- **精确产物与校验值**：
  - iOS 静态 XCFramework（`xcframework` release tag）：`sherpa-onnx-v2.0.3-ios-static.xcframework.zip`（SHA256: `36603efc0908a18a3b4b5ec1a81a15accddbe9948720bf4d931ee14506f42481`），内部静态库路径为 `sherpa-onnx.xcframework/ios-arm64/SherpaOnnxC.framework/SherpaOnnxC` 与 `ios-arm64_x86_64-simulator/SherpaOnnxC.framework/SherpaOnnxC`。
  - iOS ONNX Runtime 静态 XCFramework（`csukuangfj/onnxruntime-libs` `v1.28.2`，与 `v2.0.3` `build-ios.sh` 对齐）：`onnxruntime-ios-static-xcframework-1.28.2.xcframework.zip`（SHA256: `2c2299acbb461d26d4bac4bc85985d40e7c7177ed6072703ae0846d88b0b4599`），内部路径为 `onnxruntime.xcframework/<slice>/onnxruntime.framework/onnxruntime`。
  - Android `v2.0.3`：`sherpa-onnx-v2.0.3-android.tar.bz2`（SHA256: `2a30b222abae6d5cf544df4a1c27944279449c25dbb9c755097189cb45db1df0`），保留三 ABI 的 16 KB `PT_LOAD` 对齐检查。
  - `v2.0.0+` 起 `sherpa-onnx` 默认移除 GPL `espeak-ng` 强制依赖，中文 lexicon VITS 与 Supertonic `unicode_indexer.bin` 均不依赖 `espeak-ng`。

### 2.2 新增 Rust 纯解压依赖 `bzip2 = "0.6"`

- **必要性**：官方模型包（`vits-zh-hf-theresa.tar.bz2`、`sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2`）均为 `.tar.bz2`，单包 115–123 MiB。QuickJS 无内建 bzip2 解压且不能把百兆压缩包读入 JS 堆内存。
- **复杂度成本**：`bzip2 = "0.6"` 默认使用纯 Rust 后端 `libbz2-rs-sys`，无 C 编译器跨平台构建风险；配合仓库已有的 `tar = "0.4"`（从移动端限定提升至通用依赖，以便在 Linux CI 上直接执行单元测试）和 `reqwest`/`sha2`，可在原生层用小于 1 MiB 的固定流式缓冲完成下载、校验与防路径穿越解压。

### 2.3 模型包目录与 7 语言音色目录

所有模型包存放于 `data_dir/tts/<packId>/`，同一时刻内存中最多只驻留 **1 个** 已加载的 `OfflineTts` 实例；切换包或语言家族时先销毁旧实例再加载新实例。

| 包 ID (`packId`) | 架构家族 | 语言覆盖 | 体积 / SHA256 | 关键文件 | 预置音色（2 男 2 女 / 自定义） |
| --- | --- | --- | --- | --- | --- |
| `zh-vits-theresa` | `vits` | `zh` | ~115 MiB (`vits-zh-hf-theresa.tar.bz2`) | `theresa.onnx`, `tokens.txt`, `lexicon.txt`, 可选 `*.fst` | 804 说话人（`0..803`），预置 4 组默认槽位并支持自定义 `sid` |
| `supertonic-3-int8` | `supertonic` | `en`, `de`, `fr`, `ja`, `it`, `ko` | 128,774,318 B (`82fa96f9...2c427`) | `duration_predictor.int8.onnx`, `text_encoder.int8.onnx`, `vector_estimator.int8.onnx`, `vocoder.int8.onnx`, `tts.json`, `unicode_indexer.bin`, `voice.bin` | `voice.bin` 共 10 音色：`F1..F5` (`sid 0..4`)、`M1..M5` (`sid 5..9`)；每语种默认 2 女 (`F1=0`, `F2=1`) + 2 男 (`M1=5`, `M2=6`)，通过 `extra={"lang":"<lang>"}` 切语种 |
| `looi-vits-zh` | `vits` | `zh`（学生音色槽） | 外部导入 | `model.onnx`, `tokens.txt`, `lexicon.txt`, `manifest.json`, 可选 `*.fst` | 说话人编号与采样率读取自 `manifest.json`（默认 `sid = 0`） |

## 3. 模块边界设计

按照深模块（deep module）原则划分三层，避免重复音频管线和零散胶水代码：

1. **原生层 `LocalTtsHost`（`apps/nsh/src/local_tts.rs` + `ffi.rs` + `pack.rs`，PR 1）**：
   - 负责模型包存储检查（`listPacks`）、流式下载校验解压（`installPack` / `downloadStatus` / `cancelDownload` / `removePack`）、单模型驻留生命周期（`loadModel` / `unloadModel` / `modelStatus`）、带进度回调取消令牌的句子合成与 24 kHz 重采样（`synthesize` / `cancel`）。
   - 复用 `apps/nsh/src/audio/pcm.rs` 的连续线性插值重采样器（扩展 `Resampler::with_rates(input_rate, output_rate)`），将 22050 Hz 或 44100 Hz 浮点样本直接转为 24000 Hz 单声道 PCM16LE，不新造播放链路。
   - 所有失败统一返回 `{ stage, code, reason }`，沿调用链原样透传底层错误。
2. **TypeScript 运行时 `LocalTtsRuntime`（`apps/nsh/runtime/local-tts.ts`，PR 2）**：
   - 持有 7 语种 × 2 男 2 女 + `looi-vits-zh` 音色目录、多语种分句器（中文/日文标点、西文句末标点与超长句切分）、模型包下载/安装进度轮询、偏好持久化（`Vault`）以及按句流水线播放调度。
   - 向共享 `VoiceAudio.enqueue(chunk, 24000)` 以 200 ms（9600 字节）分片喂入，依据 `audio.status().queuedPlaybackMs` 做 5 秒队列背压控制；打断或停止时原子调用 `host.cancel()` + `audio.clearPlayback()`。
   - 记录首包耗时（`firstChunkMs`）、合成耗时（`synthMs`）和实时因子（`rtf`），供 UI 展示与真机验收记录。
3. **横屏 UI 与 Store 接线（`apps/nsh/store.ts` + `apps/nsh/ui/VoiceSpaceView.tsx` + `i18n`，PR 3）**：
   - `store.ts` 统一协调 `VoiceAudio` 独占权（实时云端语音与本地 TTS 互斥，启动一方自动停止另一方），并支持“用本地语音朗读文字回复”开关（当 Grok 4.7 等文本模型完成前台回复时自动按句朗读）。
   - 在语音管理页提供横屏紧凑的本地 TTS 面板：模型包下载/进度/删除、7 语种与音色选择（含 `looi-vits-zh` 学生槽位状态）、短句试听与打断控制、首包耗时与 RTF 读数。

## 4. PR 拆分与验证计划

- **PR 1（`features/local-tts-native`）**：升级 `sherpa-onnx` 至 `v2.0.3`（`prepare-sherpa-kws.mjs`、`build.rs`），扩展 `audio/pcm.rs` 通用采样率重采样，实现并注册 `LocalTtsHost` 及 Rust 单元测试；通过全套 CI（TS & Node、QuickJS Compat、NSH Check & Headless UI）。
- **PR 2（`features/local-tts-runtime`）**：实现 `apps/nsh/runtime/local-tts.ts`、导出至 `build-runtime.ts` 及 `.d.ts`，编写完整 TDD Node 单元测试（`apps/nsh/tests/local-tts.node.ts`）；通过全套 CI。
- **PR 3（`features/local-tts-ui`）**：接入 `store.ts`、横屏 `VoiceSpaceView.tsx` 本地 TTS 面板与中英 `i18n`，补充横屏无头 UI 回归测试并同步更新 `docs/arch/index.html`；通过全套 CI，并在 `todo.md` 记录真机（iPhone 16 Pro Max 横屏）下载、试听首包耗时与 RTF 实测项。
