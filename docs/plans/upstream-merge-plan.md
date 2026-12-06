# 合并上游 GrinZero/super-looi main 实施计划

- 上游：`https://github.com/GrinZero/super-looi`（remote 名 `upstream`），`upstream/main` = `b79fe00`
- 本仓库：`origin/main` = `33ac4b9`
- 共同祖先（merge-base）：`f0918d2`（2026-11-25，`refactor(runtime): remove legacy Hub modules and tighten subpath exports`）
- 工作分支：`updates/merge-upstream-main`

## 1. 差异规模

| | 提交数（含 merge） | 非 merge 提交 | 改动文件 | 行数 |
| --- | --- | --- | --- | --- |
| 我们（`main` 独有） | 42 | 27 | 77 | +17,513 / −189 |
| 上游（`upstream/main` 独有） | 114 | 108 | 487 | +74,532 / −12,712 |

试合并（`git merge-tree`）结果：**26 个文件文本冲突**，其余文件自动合并。另有若干「无文本冲突但语义冲突」的位置（见 §4），合并后需要逐一修正才能编译和通过测试。

## 2. 上游新增内容（按主题）

| 主题 | 主要内容 |
| --- | --- |
| NSH 升级 | Native Shell 0.7.0，同步 `.agents/skills/nsh*`；无头测试 API 变化（如 `drag_and_hold` 新增参数） |
| 插件体系 | 插件微内核 v2.1（connector、secrets、websocket、多模态 LLM）；独立发版的签名插件模块（从 Release 发现、移动端加载、开发期热重载）；新插件：飞书、GitLab、日历、邮件；Codex 改为安装时下载 CLI 并通过 Cloud thread service 执行；插件权限请求 UI |
| 级联语音 `cascaded` | 第 4 个语音模式：Silero VAD v6.2 + Smart-Turn v3.2 门控、SenseVoice（ModelScope）+ 流式 Zipformer、云端 ASR、TTS 通道（MiMo / MiniMax / OpenAI / 自定义 / 系统 TTS）、两段式打断、原生回声消除（AEC）、Rust 流式模型下载器、Android AAudio ducking |
| 语音运行时重构 | `live-session.ts` 拆分为 `live-events` / `live-interrupt` / `live-notices` / `live-tick` / `live-options` 等；语音工具集中到 `tools/definitions.ts`；`run_agent_task` 更名为 `delegate_task` |
| 模型 | 决策模型（OpenAI / Gemini 原生、自定义网关）；模型工作台分为「文本 / 语音 / 决策」三个 Tab；OAuth 区块抽出为 `ModelsOAuthSection` |
| 其他功能 | Linux shell 从 Alpine 迁移到 Debian 13 arm64；原生日历；米家摄像头音频；LAN room；trace 按 call ID 关联；任务调用树/时间线；开发者工具注册表页；Markdown 记忆工具；调度设置移除 GitHub token |
| 工程化 | oxlint + husky + lint-staged pre-commit（含 rustfmt / Clippy、英文提交标题校验）；Kache 编译缓存；CI：`mobile-check` / `mobile-build`（IPA/APK 打包）/ `plugin-build` / `issue-lint` |
| iOS 构建 | 真机链接 thin arm64 ONNX Runtime archive（与我们的 `d91d64e` 解决同一问题） |

## 3. 我们独有的内容

| 主题 | 主要内容 |
| --- | --- |
| 客户端工具 | `arxiv_search`、`yahoo_quote`、`open_deezer`（含原生 `UrlOpener`）、`yahoo_stream`（前台 WebSocket + 语音 `marketNote`），同时注册到 Pi 与语音 |
| 模型 | xAI / Grok 品牌与 500k 模型目录（`llm-providers.ts`、Models UI） |
| 本地 TTS | `LocalTtsHost`（sherpa-onnx 端侧神经 TTS、多语种目录、模型包下载）+ `LocalTtsRuntime` + `LocalTtsSection` UI + 文字回复朗读 |
| 本地语音级联 | `LocalAsrHost`（Silero VAD + SenseVoice int8，GitHub Release 158 MB）+ `LocalVoiceCascadeRuntime` + `local` 语音模式 |
| iOS 构建 | thin onnxruntime、Swift rpath、蓝牙用途说明、`IOS_BUNDLE_ID` |
| 工程化 | `.github/workflows/ci.yml`（Node / QuickJS / NSH 无头 UI 三个 job）、AGENTS 规则 19/20、若干无头测试稳定性修复 |

## 4. 重叠与语义冲突

| # | 位置 | 情况 | 处理方式 |
| --- | --- | --- | --- |
| S1 | 本地 ASR + 级联 | 我们的 `local` 模式与上游 `cascaded` 模式功能重叠：同为 Silero VAD + SenseVoice → LLM → TTS；两套原生 ASR 代码、两份 SenseVoice 模型（我们 2025-09-09 版、上游 2024-07-17 版，落盘各约 230 MB） | **需要决策 D1** |
| S2 | sherpa-onnx v2.0.3 + ORT 1.28.2 | 双方升级到同一版本，下载 URL 与 SHA-256 完全一致，只是脚本结构和缓存目录不同 | 采用上游 `prepare-sherpa-kws.mjs`（含门控模型）；确认本地 TTS 的 C API 符号在上游链接路径下可用 |
| S3 | iOS fat ORT 修复 | 双方各自修了同一问题（我们 `arm64-device` + `ensureThinArchive`，上游 `arm64-device-thin`） | 采用上游 `build.rs` 与脚本，删除我们的重复实现；保留 Swift rpath / `IOS_BUNDLE_ID`（上游未改 `ios-device.mjs`） |
| S4 | 语音工具注册 | 上游把工具迁到 `tools/definitions.ts` 并改名 `delegate_task` | 4 个工具（arxiv / yahoo-quote / deezer / yahoo-stream）迁入 `definitions.ts`；测试期望列表改为 `delegate_task` + 我们的 4 个工具 |
| S5 | `LiveVoiceSessionOptions` | 我们新增 `openUrl` / `yahooStream` / `initialMarketNote` / `setMarketNote`；上游把选项拆到 `live-options.ts` | 字段移入 `live-options.ts`，`marketNote` 接入上游 notices / session 结构 |
| S6 | `src/audio/pcm.rs` | 上游删除 `Resampler` / `encode_sample`；我们的 `local_tts` 依赖它们 | 采用上游 `pcm.rs`，`Resampler` 移入 `local_tts` 模块（唯一调用方） |
| S7 | Models UI | 上游抽出 `ModelsOAuthSection`；我们在原位置加了 xAI 登录文案 | xAI 分支移入 `ModelsOAuthSection.tsx`；核对 xAI 与上游 `llm-providers.ts` 的 5 行改动 |
| S8 | `application.ts` `openRuntime` 选项 | 我们 `connect: YahooStreamConnect`，上游 `connect: PluginWebSocketConnector` + `developmentPackages` / `preparePluginUi` | 合并为一个选项对象，确认两种 connect 签名能共用同一实现 |
| S9 | GitHub PAT | 上游从调度设置中移除；我们一侧只是保留了旧代码 | 跟随上游删除 |
| S10 | NSH 0.7.0 | 我们新增的 `app_ui.rs` / `voice_failure_ui.rs` 用例和 TSX 组件基于 0.6.x | 合并后跑 `typecheck` 与无头测试，按 0.7.0 API 修正 |
| S11 | oxlint / pre-commit | 我们的新代码没有经过 oxlint | 合并后跑 `pnpm lint`，修正报错 |

## 5. 需要你决策的问题

### D1：本地语音级联 `local` 与上游 `cascaded` 如何共存

| 方案 | 做法 | 收益 | 复杂度成本 |
| --- | --- | --- | --- |
| **B（推荐）收敛到上游 `cascaded`** | 合并时语音模式接线采用上游 `cascaded`；删除 `LocalAsrHost`、`LocalVoiceCascadeRuntime`、`local` 模式及其测试和 UI；保留 `LocalTtsHost` / `LocalTtsRuntime` / 文字回复朗读，并在后续独立提交中把它作为 `cascaded` 的 `local` TTS 通道（与 MiMo / OpenAI / 系统 TTS 并列） | 只保留一套 ASR + 级联状态机；直接获得上游的 Smart-Turn 判停、打断、AEC、流式字幕、云端 ASR；后续同步上游冲突更少 | 删除约 5,100 行我们自己的代码（`local_asr*` 2,416 行 + `local-voice-cascade.ts` 1,391 行 + 其测试 1,294 行），以及 `store.ts` / `VoiceSpaceView.tsx` 中的 `local` 接线；端侧 TTS 接入需新写 `TtsBackend` 通道；SenseVoice 改用上游的 ModelScope 未压缩单文件（2024-07-17 版，下载 241 MB；我们现用 GitHub 2025-09-09 版 `.tar.bz2`，下载 158 MiB、解压后 237 MB，落盘大小相近） |
| A 两者并存 | `VoiceProviderId` = `doubao \| moss \| openai \| cascaded \| local`，`store.ts` 16 处冲突逐一保留两套接线 | 改动最少，现有 `local` 行为不变 | 两套 SenseVoice/VAD 原生代码与两份模型长期并存；`store.ts` 两条级联路径互斥逻辑；违背 AGENTS 规则 12 |

### D2：CI 工作流

推荐：保留我们的 `ci.yml`（覆盖无头 UI 测试与 QuickJS），同时原样引入上游四个工作流（`mobile-check` 与 `ci.yml` 在 lint / runtime typecheck 上有约 5 分钟重叠，换来与上游同步时零冲突）。备选：删除 `ci.yml` 只用上游工作流（会失去 NSH 无头 UI 测试）。

## 6. 其余冲突文件的处理

| 文件 | 处理 |
| --- | --- |
| `AGENTS.md` | 保留我们的 19、20，上游 19–21 重新编号为 21–23 |
| `apps/nsh/Cargo.toml` | 保留我们把 `tar` / `bzip2` 放在通用依赖（本地 TTS 包解压在宿主测试中也要用），删除上游在移动端 target 下的重复 `tar` |
| `apps/nsh/native/plugins.json`、`scripts/native-plugins.mjs` | 两边都保留：蓝牙 + 日历用途说明 |
| `apps/nsh/package.json` | 脚本取并集：保留我们的 `test` → `test:node` 拆分和新测试脚本，加入上游 `test:feishu` / `gitlab` / `calendar` / `mail` / `codex`（含 Go 测试）；`test:schedule-runtime` 采用上游写法后验证是否仍需先 `build:runtime` |
| `apps/nsh/scripts/build-runtime.ts` | 采用上游结构（development plugins），追加我们的运行时导出与类型声明 |
| `apps/nsh/i18n/extra-catalog.ts` | 取并集，删除 GitHub PAT 文案（跟随上游），按 D1 删除或保留 `local` 模式文案 |
| `apps/nsh/store.ts`（16 处）、`ui/VoiceSpaceView.tsx`（5 处）、`ui/doubao-voices.ts` | 按 D1 结果处理；`yahoo_stream` 的 `onMarketNote`、`openUrl` 接线保留 |
| `apps/nsh/runtime/voice/live-session.ts`、`tools/index.ts` | 采用上游版本，按 S4 / S5 迁移我们的改动 |
| `apps/nsh/src/audio.rs`、`src/audio/pcm.rs` | 采用上游版本，按 S6 迁移 `Resampler` |
| `apps/nsh/tests/home_grid.rs` | 采用上游（NSH 0.7.0 API）；如仍偶发失败，再按 0.7.0 API 重新加入我们的 `wait_until` 稳定性修复 |
| `apps/nsh/tests/voice-runtime-cases.ts`、`schedule-voice-tools.node.ts` | 期望工具列表改为 `delegate_task` + 我们的 4 个工具 |
| `apps/nsh/DESIGN.md` | 采用上游文本，在模型服务商列表中补 xAI |
| `docs/arch/architecture.js`、`sources.js` | 节点与锚点取并集，并更新 `docs/arch/index.html`（AGENTS 规则 14） |
| `progress.md`、`todo.md` | 以上游内容为基础，追加我们仍未完成的条目；本次合并进度写入 `progress.md` |

## 7. 执行步骤

1. [ ] 合并：在 `updates/merge-upstream-main` 上执行 `git merge --no-ff upstream/main`（保留上游完整历史，以后同步只需增量合并；不使用 squash / rebase）
   1. [ ] 解决 26 个文本冲突（§6），按 D1 处理语音模式
   2. [ ] 修正语义冲突 S2–S11
   3. [ ] `pnpm install`（lockfile 以上游为准，确认 husky 钩子安装）
   4. [ ] 提交 merge commit（英文提交信息，描述冲突处理与删除内容）
2. [ ] 本地校验
   1. [ ] `pnpm lint`
   2. [ ] `pnpm --filter "./packages/*" build && typecheck && test`
   3. [ ] `pnpm --filter @super-looi/nsh typecheck`、`exec tsc -p tsconfig.runtime.json`
   4. [ ] `pnpm --filter @super-looi/nsh test:node`（含 local-tts、arxiv、yahoo、deezer、上游新插件测试）
   5. [ ] `cargo test`（`apps/nsh`）与 NSH 无头 UI 测试（`home_grid`、`app_ui`、`voice_failure_ui`）
3. [ ] （D1 选 B 时）独立提交：`LocalTtsRuntime` 接入 `cascaded` 作为 `local` TTS 通道，补 Node 测试与设置 UI
4. [ ] iPhone 真机横屏验证（AGENTS 规则 6）
   1. [ ] 首页加载、模型页三个 Tab、xAI 登录入口
   2. [ ] `cascaded` 模式：唤醒 → SenseVoice 识别 → LLM → TTS（含本地 TTS 通道）
   3. [ ] 客户端工具：arxiv / yahoo quote / deezer 打开 / yahoo stream
   4. [ ] 文字回复本地朗读
5. [ ] 独立子 agent review 合并结果
6. [ ] 更新 `docs/arch/index.html`、`todo.md`，推送分支并向 `origin/main` 开 PR

## 8. 后续同步方式

保留 `upstream` remote。以后同步执行 `git fetch upstream && git merge upstream/main`，由于本次保留了上游历史，下一次只会处理增量冲突。
