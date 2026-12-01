# Super-LOOI 学术检索、Yahoo 行情与 Deezer 打开实施方案

日期：2026-11-30  
状态：Draft

## 1. 概述

Super-LOOI 是用户自己的 LOOI 伴侣 App（GPL-3.0，pnpm monorepo，NSH：TSX UI + Rust native）。用户用语音说出论文、股票或一首歌。模型决定查不查、打开不开；手机上的 App 自己发请求或调用系统打开另一个 App，再把回执交回模型。

本方案加三个客户端工具，按这个顺序落地：`arxiv_search`（arXiv Atom 题录）、`yahoo_quote`（Yahoo chart 的最新报价字段）、`open_deezer`（系统打开 `deezer://`）。Yahoo 的 `wss://streamer.finance.yahoo.com/?version=2` 是第四个 PR 的前台会话，不并进第一次报价验收。三件事都不进 `packages/looi-runtime`，都不进 `check_only` 白名单，也不新增管理空间页面。

## 2. 背景与现状

模型侧今天已经能跑 Pi 客户端工具和实时语音工具。`apps/nsh/runtime/application.ts` 把 `createGitHubPrStatusTool({ vault })` 放进 `additionalTools`。`resolveTaskTools` 再拼插件、家居、机身和 schedule 工具。语音侧 `apps/nsh/runtime/voice/tools/index.ts` 的 `createVoiceTools` 用 `@openai/agents-realtime` 的 `tool()` 另挂一套：`run_agent_task`、`manage_agent_task`、`control_looi_body`、家居、schedule，外加插件语音工具。家居和 schedule 因此有两份注册。本方案不改那两份的实现。

`packages/looi-runtime/src/agent/tools/index.ts` 的 `createWorkspaceCodingTools` 在 `scheduleExecutionPolicy === "check_only"` 时丢掉不在白名单里的 `additionalTools`。`packages/looi-runtime/src/schedule/check-policy.ts` 的 `CHECK_ONLY_ALLOWED_TOOLS` 现为 `read`、`read_file`、`ls`、`find`、`grep`、`sessions`、`web_search`、`list_home_devices`、`github_pr_status`、`codex_cloud_status`、`schedule_report`、`manage_schedule`。`packages/looi-runtime/src/agent/core/pi-task-runner.ts` 把 `additionalTools` 和 `resolveTaskTools` 的工具合成 `combinedAdditionalTools`，再交给 `createWorkspaceCodingTools`。两条注册路径在 `check_only` 下都过同一道白名单。`pi-session.ts` 还会把会话工具列表设成这份白名单。

失败回执的现成形状在 `apps/nsh/runtime/tools/github-pr-status.ts`：`{ failure: { stage, code, reason } }`，Pi 侧 `{ content, details, isError: true }`。`pi-task-runner.ts` 的 `recordToolFailureIfAny` 读 `details.failure`。超时只在 `error.name === "TimeoutError"` 时记 `ETIMEDOUT`；调用方 `AbortSignal` 已中止则记 `ERR_ABORTED`。本方案沿用这个区分。

原生侧没有 `app.json`，也没有 Expo prebuild 产物。`AGENTS.md` 第 7 条仍写「改 `app.json` 或注册插件，不改 prebuild」。以当前代码为准：原生类在 `apps/nsh/src/lib.rs` 的 `#[native_module("super-looi/native")]` 里 `registry.class::<...>()`，平台实现放在 `apps/nsh/src/<模块>/`。`apps/nsh/src/login_browser/ios.rs` 是应用内 `WKWebView`，用来做米家 OAuth，不打开外部 App。仓库里没有 `LSApplicationQueriesSchemes`、`canOpenURL` 或 `UIApplication.open`。NSH 自带的 `openUrl`（`apps/nsh/nsh.json` 的 `capabilities.openUrl.schemes`）只允许 `https`，`apps/nsh/ui/Controls.tsx` 的 `ExternalLink` 用它开网页。`deezer://` 不走这条。

`apps/nsh/src/audio/ios.rs` 在采集时把 `AVAudioSession` 设为 `PlayAndRecord` + `VoiceChat`，`options` 为 `12`（`DefaultToSpeaker | AllowBluetooth`），非采集时设为 `Playback` + `SpokenAudio`，`options` 为 `0`，然后 `setActive`。没有 `mixWithOthers`（值为 1）。`apps/nsh/src/application_lifecycle.rs` 只在 `UIApplicationDidBecomeActive` 与 `WillResignActive` 之间把进程标为 active（`applicationState == 0`）。`apps/nsh/store.ts` 用 NSH 的 `lifecycle()`，在 `lifecycle() === "active"` 时把前台状态分发给机身、插件和 schedule。

`apps/nsh/package.json` 没有 XML 解析依赖。`packages/search` 是本地 BM25，用来搜工具说明，不是网络检索。

外部事实：

- arXiv API 条款（https://info.arxiv.org/help/api/tou.html）：自己控制的机器合计同时一条连接；两次请求至少间隔 3 秒；单次 `max_results` 不超过 2000；一次查询累计不超过 30000，超出返回 HTTP 400。PDF 由用户到 arXiv 页面获取，本工具不下载、不托管。
- Yahoo 自 2017 年起没有官方行情 API。yfinance（https://github.com/ranaroussi/yfinance）是非官方 Python 客户端，供个人使用，不隶属 Yahoo。本 App 直接请求它使用的 chart HTTP 和后续的 WebSocket。不把 yfinance、pandas 或 Python 装进手机 Alpine Linux。
- Deezer 开发者条款（2026-10-27，https://developers.deezer.com/termsofuse）第三节：第 3 条录音只能通过 Deezer Widget；第 4 条不得另建数据库或本地副本；第 5 条不得做点播流媒体应用；第 8 条不得把 Content（含元数据）作为 AI/LLM 的输入。原生 SDK 已停止支持。Widget 在 widget.deezer.com，指南不允许原生 iPhone App 使用 Web Plugins 和 JavaScript SDK。因此本工具不调用 `api.deezer.com`，回执里不出现标题、艺人、专辑或预览地址。
- 2026-11-27 未登录 `GET https://api.deezer.com/track/3135556` 的时长字段为 226，预览 MP3 测得 29.988563 秒（128 kbps，44100 Hz，立体声）。这条只说明预览不是整轨。本方案不请求、不播放它。

2026-11-27 在本机对 chart 做了核对，用来固定 URL 和失败形态，不是产品运行路径：

- `GET https://query2.finance.yahoo.com/v8/finance/chart/AAPL?interval=1d&range=1d&includePrePost=false`，`User-Agent` 取 yfinance `const.py` 里的 macOS Chrome 字符串，响应 HTTP 429，`content-type: text/html`，正文 `Too Many Requests`。
- `GET https://fc.yahoo.com` 返回 HTTP 404，同时 `Set-Cookie` 一个 `.yahoo.com` 的 `A3`。这是 yfinance `_get_cookie_basic` 的取 cookie 方式。
- 带着该 cookie 请求 `https://query1.finance.yahoo.com/v1/test/getcrumb` 仍是 HTTP 429，正文 `Too Many Requests`。
- 只带 `A3`、不带 crumb 再请求 chart，仍是 HTTP 429。

这次网络已经被限流。规格不为此加 cookie/crumb/consent 客户端。失败回执保留 429 和正文。

## 3. 目标与非目标

目标：

- 一个 `arxiv_search`。`GET https://export.arxiv.org/api/query`。回执含标题、作者、摘要、arXiv id、摘要页链接、PDF 链接。默认 5 条，这个工具最多 5 条。模型可以传带 `ti:` / `au:` / `abs:` / `cat:` 的 `search_query`。工具自己保证同时只有一条连接，并且下一次请求开始于上一次请求开始至少 3 秒之后。
- 一个 `yahoo_quote`。一次 chart GET，回执使用 Yahoo `meta` 里实际有的价格、货币、交易所、报价时间和（若响应里有）`marketState`。不把延迟行情标成实时。失败保留 HTTP 状态和正文。模型自己把口语名称换成代码（苹果 → `AAPL`）。v1 没有 Yahoo 代码搜索工具。
- 一个 `open_deezer`。参数是数字 id 和 `track | playlist | album | artist`。App 调系统打开 URL。回执只有已打开，或系统打开错误的 `stage` / `code` / `reason`。
- 每个域同时注册 Pi `AgentTool` 和语音 `tool()`。
- Node 测试注入 `fetch` 和 `openUrl`，不依赖真机。真机只验收 Deezer 深链和切回后的出声。

非目标：

- 不下载、不缓存、不内嵌 PDF。不做 OpenAlex、Crossref、校园登录、本地书架。
- 不安装 Python、yfinance、pandas。不抓 TradingView。不做 TradingView webhook 收件箱。Broker Integration API 不是这条路。TradingView Premium 仍是用户自己的看图 App。
- 不调用 `api.deezer.com`。不在 Super-LOOI 里播 30 秒预览或整轨。不改 `AVAudioSession`，不加 `mixWithOthers`。
- 不把这三个工具放进 `CHECK_ONLY_ALLOWED_TOOLS`。`check_only` 会话不能打开 Deezer，也不能用这三个工具访问网络。
- 不重构家居或 schedule 的双注册。不新增画面。用户对着 LOOI 说。
- v1 报价不返回 K 线数组。1 分钟线大约只覆盖最近 7 到 8 天（yfinance 在 `interval == "1m"` 且 `period == "max"` 时用 `end - 691200` 秒，即 8 天）是 chart 接口的事实，不是这个工具的返回值。
- 不实现 Yahoo crumb、consent 表单或 `v7/finance/quote`。`marketState` 只在 chart `meta` 里真有字符串时原样抄出。
- streamer 不在前三个 PR 里，也不在后台保活。

## 4. 模块边界

| 模块 | 职责 | 复杂度成本与为什么存在 |
| --- | --- | --- |
| `apps/nsh/runtime/tools/arxiv-search.ts` | 校验参数、拼 arXiv URL、单飞与 3 秒闸门、Atom 取字段、回执 | 条款要求的连接数和间隔必须在工具里，不能交给模型 `sleep`。解析只覆盖 title、author name、summary、id、link。不引入 XML 库 |
| `apps/nsh/runtime/tools/yahoo-quote.ts` | 校验代码、一次 chart GET、从 `chart.result[0].meta` 取报价字段、原样保留 HTTP 失败 | 与 arXiv 的失败形态不同：JSON 路径和 HTTP 正文，而不是 Atom。单独一个文件，删掉它不会迫使 arXiv 或 Deezer 改解析 |
| `apps/nsh/runtime/tools/deezer-open.ts` | 校验 id 与 kind、拼 `deezer://`、调用注入的 `openUrl`、回执过滤 | 条款禁止把元数据交给模型。这个文件不发 HTTP。与前两个工具没有共享成功路径 |
| `apps/nsh/runtime/voice/tools/{arxiv-search,yahoo-quote,deezer-open}.ts` | 语音 schema 与一次转发 | 实时语音的 `tool()` 参数类型和 Pi 的 `AgentTool` 不同。转发函数不重新解析 Atom、不重新做 3 秒闸门、不再滤一遍回执。删掉域内 `execute*` 才必须把这些逻辑重写两遍，所以 `execute*` 留下；只改名的第二层包装不留 |
| `apps/nsh/src/url_opener.rs` + `url_opener/ios.rs` | 主线程 `UIApplication.shared.open`，把 completion 的 `Bool` 交回 JS | `MiotLoginBrowser` 是应用内 WKWebView。NSH `openUrl` 的 scheme 白名单只有 `https`。`deezer://` 需要这一层薄桥。不做 `canOpenURL`，因此不需要 `LSApplicationQueriesSchemes` |
| `apps/nsh/runtime/yahoo-stream.ts`（第四个 PR） | 前台 WebSocket、订阅帧、base64 protobuf 解码；价格字符串交给 `MobileRuntime.onMarketNote` | 连接生命周期，不是一次函数调用。由 runtime bundle 里的 `MobileRuntime` 构造唯一实例，不给 `store.ts` 一个模块单例。iOS 退到非 active 时关掉。不申请 `beginBackgroundTask` |
| 不新增 `packages/looi-runtime` 工具 | — | arXiv、Yahoo、Deezer 是 App 工具。放进 runtime 会让 schedule 引擎和别的宿主看见它们，还要把名字写进白名单才能在 `check_only` 里用。这两件事都不要 |
| 不新增 XML / protobuf / yfinance 依赖 | — | Atom 只要五个字段。streamer 只解码 `PricingData` 的 id、price、time、currency、exchange。完整库的接口比这五个字段大，收益不够 |
| 不新增 crumb 客户端 | — | yfinance 在 getcrumb 被 429 时会不带 crumb 继续，并写明 chart 可能不需要 crumb。本机 2026-11-27 的 chart 与 getcrumb 都是 429。再做 `fc.yahoo.com`、CSRF consent 和 crumb 缓存是一套新的会话状态，不能把这次 429 变成成功 |

`executeArxivSearch`、`executeYahooQuote`、`executeOpenDeezer` 各有一个。Pi 工厂和语音工厂都调用它。不存在 `runArxivSearch` 这种只改名的包装。

三个域不放进同一个 `switch`。删除测试：删掉共享的 `executeClientTool(domain, ...)` 之后，调用方只少一个分发；Atom 闸门、chart 路径和 URL 打开仍然得在各自分支里重写。那个分发函数没有换来局部性。

## 5. 接口比较

调用方有两个：Pi 任务里的 `AgentTool.execute`，以及 `createVoiceTools` 里的语音 `execute`。两边都要看到同一份模型可见 JSON。`check_only` 会话两边都不应看到这三个工具的网络或打开副作用。

### 方案 A：一个模块，按域名分发

```ts
executeClientTool("arxiv" | "yahoo" | "deezer", params, effects)
```

Pi 和语音各注册三个名字，内部都进这个函数。调用方要理解一个联合参数和一个联合回执。arXiv 的单飞锁、Yahoo 的 HTTP 正文和 Deezer 的「回执不得含元数据」堆在一处。删掉这个函数，三个域的逻辑还在原文件里重写，分发本身没有深度。

### 方案 B：三份实现，各一个 `execute*`，两处薄注册

```ts
executeArxivSearch(params, effects): Promise<ArxivOutcome>
createArxivSearchTool(effects): AgentTool
createVoiceArxivSearch(effects): { schema, execute }
```

Yahoo、Deezer 同形。`effects` 按域分开，不做成一个三域都要填的大接口：

```ts
type ArxivEffects = {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};
type YahooEffects = { fetch: typeof fetch };
type DeezerEffects = {
  openUrl: (url: string) => Promise<OpenUrlResult>;
};
```

`lastStartMs` 不放进 `ArxivEffects`。它是 `executeArxivSearch` 的模块状态，初值 `null`，表示从未开始。复位之后的第一条请求不 `sleep`。只有 `lastStartMs` 是 number 时才计算 `waitMs = max(0, lastStartMs + 3000 - now())`。导出 `resetArxivSearchGateForTests(): void`：把 `lastStartMs` 设回 `null`，并丢掉进行中的队列 promise，使下一次调用不再等上一个用例。`arxiv-search.node.ts` 的每个用例在安排 `now` / `sleep` / `fetch` 之前调用它。生产代码不调用这个函数。

共享的只有回执形状 `{ failure: { stage, code, reason, body? } }`，每个文件里各写一次 `piSuccess` / `piFailure`（与 `schedule-tools.ts` 相同，约十行）。再抽一个 `tool-receipt.ts` 只是改名，不抽。

调用方仍然要知道：语音工具的参数在 `VoiceToolSchema` 里全是 string；Pi 用 `@earendil-works/pi-schema`。字符串到数字的校验放在各自的 `execute*` 里，只写一次。语音工厂把 `Record<string, unknown>` 原样送进去。

### 方案 C：放进 `createWorkspaceCodingTools` 或 `packages/search`

`createWorkspaceCodingTools` 是工作区读写和 bash。这三个工具没有工作区。`packages/search` 是进程内 BM25。放进去会让 `looi-runtime` 依赖 arXiv 和 Yahoo 的 URL。`check_only` 还得改白名单才能用，而本方案要求白名单不变。

采用方案 B。少一个跨域配置对象，多三个小文件。语音不是事后补丁：每个域的 PR 同时改 `additionalTools` 和 `createVoiceTools`。

## 6. 总体结构

```mermaid
flowchart LR
  subgraph voice [实时语音]
    CVT["createVoiceTools"]
  end
  subgraph pi [Pi 任务]
    AT["additionalTools"]
    CWC["createWorkspaceCodingTools"]
  end
  CVT --> ARX["executeArxivSearch"]
  CVT --> YQ["executeYahooQuote"]
  CVT --> DZ["executeOpenDeezer"]
  AT --> CWC
  CWC -->|"非 check_only"| ARX
  CWC -->|"非 check_only"| YQ
  CWC -->|"非 check_only"| DZ
  ARX --> Export["GET export.arxiv.org"]
  YQ --> Chart["GET query2.../v8/finance/chart"]
  DZ --> Open["UrlOpener.open"]
  Open --> UIApp["UIApplication.open"]
  UIApp --> DeezerApp["Deezer App"]
```

`check_only` 在 `createWorkspaceCodingTools` 里滤掉这三个名字。它们不在 `CHECK_ONLY_ALLOWED_TOOLS` 里，`pi-session.ts` 的会话工具列表也不包含它们。不修改 `check-policy.ts`。

注册放在 `additionalTools`，不放在 `resolveTaskTools`。`github_pr_status` 是同一类：不读 `taskId` / `sessionId`，不看家居或机身是否启用。`resolveTaskTools` 里的工具需要任务上下文或功能开关。这三个都不需要。合成后它们仍作为 `additionalTools` 进入 `createWorkspaceCodingTools`，`check_only` 过滤已经覆盖这条路径。再挂到 `resolveTaskTools` 不会多一道隔离，只会让人以为它们依赖任务。

```mermaid
sequenceDiagram
  participant Model
  participant Tool as executeArxivSearch
  participant Gate as 单飞队列
  participant Arxiv as export.arxiv.org
  Model->>Tool: search_query
  Tool->>Gate: 入队
  Gate->>Gate: lastStartMs 为 null 则不等待，否则等到距上次开始已满 3 秒
  Gate->>Arxiv: GET 一条
  Arxiv-->>Tool: Atom
  Tool-->>Model: 题录 JSON
```

## 7. `arxiv_search`

### 参数

Pi schema：

- `search_query`：string，必填。原样作为查询参数，不改写字段前缀。`ti:`、`au:`、`abs:`、`cat:`、`all:` 以及 arXiv 的 `AND` / `OR` / `ANDNOT` 都可以。工具不检查前缀白名单。
- `max_results`：可选整数。缺省 5。允许 1 到 5。不接受 `start`。

语音 schema 的属性类型保持 `VoiceToolSchema` 的 string。`max_results` 可缺省。传入时必须是十进制整数字符串 `"1"` … `"5"`。

校验失败，不发请求，不占单飞队列：

| 条件 | stage | code | reason |
| --- | --- | --- | --- |
| `search_query` 不是 string，或 trim 后为空 | `arxiv.search.validate` | `ERR_INVALID_ARGUMENT` | `search_query must be a non-empty string` |
| trim 后长度大于 1024 | `arxiv.search.validate` | `ERR_INVALID_ARGUMENT` | `search_query length ${n} exceeds 1024` |
| `max_results` 缺省 | 通过，按 5 | | |
| 数字或整数字符串不在 1…5，或不是整数 | `arxiv.search.validate` | `ERR_INVALID_ARGUMENT` | `max_results must be an integer from 1 to 5, got ${value}` |

1024 是本工具的 URL 上限，不是 arXiv 的条款数字。条款里的 2000 / 30000 由「最多 5 条、不传 start」满足，工具不会发出会触发那条 HTTP 400 的 `max_results`。

### 请求

```text
GET https://export.arxiv.org/api/query?search_query=${encodeURIComponent(trimmed)}&start=0&max_results=${n}
Accept: application/atom+xml
User-Agent: Super-LOOI
```

查询参数顺序固定为 `search_query`、`start`、`max_results`。`redirect: "error"`。超时 15000 ms，用与 `github-pr-status.ts` 相同的组合：`AbortSignal.any([callerSignal, AbortSignal.timeout(15000)])`。没有调用方 signal 时只用 15 秒那个。

### 单飞与 3 秒

模块级一条 promise 队列，外加模块状态 `lastStartMs`。语音和 Pi 共用，因为两边调用同一个 `executeArxivSearch`。`lastStartMs` 初值是 `null`，表示从未开始。

- 队列外先做参数校验。
- 进入队列后：`lastStartMs === null` 时不 `sleep`。只有 `lastStartMs` 是 number 时才算 `waitMs = max(0, lastStartMs + 3000 - now())`，并且仅当 `waitMs > 0` 时 `await sleep(waitMs, signal)`。复位之后的第一条请求不 sleep。
- 跳过等待，或 `sleep` 成功之后，才写 `lastStartMs = now()`，然后发 GET。失败的请求也算一次开始。
- 导出 `resetArxivSearchGateForTests(): void`。它把 `lastStartMs` 设为 `null`，并丢掉进行中的队列 promise，使下一次调用不再等上一个测试。`apps/nsh/tests/arxiv-search.node.ts` 的每个用例在安排 `now` / `sleep` / `fetch` 之前调用它。生产代码不调用这个函数。
- `sleep` 或等待期间被调用方 signal 中止：不写 `lastStartMs`，回执 `stage: "arxiv.search.wait"`，`code: "ERR_ABORTED"`，`reason: "aborted while waiting for the arXiv 3s gate"`。这不是超时。
- 15 秒 `TimeoutError` 发生在 GET 上：`stage: "arxiv.search.fetch"`，`code: "ETIMEDOUT"`，`reason` 含 `15000`。只有 `error.name === "TimeoutError"` 且调用方 signal 未中止时才用这个码。调用方 signal 已中止时优先 `ERR_ABORTED`，`stage: "arxiv.search.fetch"`。
- 其他网络错误：`stage: "arxiv.search.fetch"`，`code` 取 `error.code` 或 `error.errno`，没有则 `ERR_ARXIV_NETWORK`，`reason` 为 `error.message`。
- HTTP 非 2xx：`stage: "arxiv.search.http"`，`code` 为状态码数字，`reason` 为 `arXiv HTTP ${status}`，`body` 为响应正文原文。不把 400 或 429 改写成超时。
- 读正文失败：与网络错误相同的 stage，`code` 沿用底层错误。

持有队列直到这次 GET 的正文读完。第二条调用在第一条释放前不能发出第二个 fetch。`now` 和 `sleep` 由测试注入。生产默认 `Date.now` 和可被 signal 中止的 `setTimeout`。

### Atom

不新增依赖。解析器只认这几个局部名：`entry`、`title`、`summary`、`id`、`author`、`name`、`link`。标签允许可选前缀，例如 `atom:entry`。按同名标签的深度配对 `entry`，不用跨条目的非贪婪正则。

文本节点解码 `&amp;` `&lt;` `&gt;` `&quot;` `&apos;`，以及十进制/十六进制数字实体。`title`、`summary`、作者名把连续空白收成一个空格再 trim。

每条 `entry`：

- `arxivId`：`<id>` 文本里最后一个 `/abs/` 之后的部分。没有则丢掉这一条，不让整次失败。
- `title`：第一条 `title`。没有则丢掉这一条。
- `authors`：每个 `author` 里第一条 `name`，按出现顺序。没有作者则 `[]`。
- `abstract`：第一条 `summary`。没有则 `""`。
- `abstractUrl`：`rel="alternate"` 的 `link` 的 `href`。没有则用 `<id>` 的完整文本（arXiv 的 id 本身就是摘要页 URL）。
- `pdfUrl`：`rel="related"` 且 `type="application/pdf"` 的 `href`。没有再找 `href` 路径含 `/pdf/` 的 `link`。仍没有则不写这个键。不拼造 `https://arxiv.org/pdf/...`。

不请求 PDF URL。

成功回执：

```ts
{
  count: number;
  results: Array<{
    title: string;
    authors: string[];
    abstract: string;
    arxivId: string;
    abstractUrl: string;
    pdfUrl?: string;
  }>;
}
```

`count === results.length`。条目多于 `max_results` 时只留前 `max_results` 条。零条 `entry` 的合法 feed 是成功：`{ count: 0, results: [] }`。

解析失败：响应 trim 后不以 `<` 开头，或没有任何 `entry` 且也不含局部名 `feed`。`stage: "arxiv.search.parse"`，`code: "ERR_ARXIV_INVALID_ATOM"`，`reason: "response is not an Atom feed"`，`body` 为原文。

### 模型可见回执

Pi：成功 `{ content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt }`，无 `isError`。失败 `{ content: [{ type: "text", text: JSON.stringify({ failure }) }], details: { failure }, isError: true }`。

语音：直接返回同一个对象（成功是 receipt，失败是 `{ failure }`），不 `throw`。`createVoiceTools` 的 `errorFunction` 不拷贝 `body`，throw 会把正文丢掉。

`failure` 形状：`{ stage: string; code: string | number; reason: string; body?: string }`。这三个工具没有用户凭据，正文不脱敏。

### 文件

新增 `apps/nsh/runtime/tools/arxiv-search.ts`、`apps/nsh/runtime/voice/tools/arxiv-search.ts`、`apps/nsh/tests/arxiv-search.node.ts`。

修改：

- `apps/nsh/runtime/tools/index.ts`：导出 `createArxivSearchTool` 与 `executeArxivSearch`。
- `apps/nsh/runtime/application.ts`：`additionalTools` 在 GitHub 工具旁边加上 `createArxivSearchTool()`。同一数组，不进 `resolveTaskTools`。
- `apps/nsh/runtime/voice/tools/index.ts`：`definitions` 在 schedule 之后加入 `createVoiceArxivSearch`。
- `apps/nsh/tests/schedule-voice-tools.node.ts`：基准名字列表加上 `arxiv_search`。该测试现在断言只有 `run_agent_task`。
- `apps/nsh/package.json`：增加 `test:arxiv-search`，并放进 `test` 脚本。命令形态与 `test:schedule-runtime` 相同：`node --import tsx --test tests/arxiv-search.node.ts`。

不改 `CHECK_ONLY_ALLOWED_TOOLS`。工具描述写明：最多 5 条；间隔由工具执行；用摘要向用户讲解；PDF 链接只是 arXiv 页面，不要让 App 下载。

### Node 测试

注入 `fetch`、`now`、`sleep`。不断言真网。每个用例在安排这三项之前调用 `resetArxivSearchGateForTests()`，因此不依赖文件里的执行顺序。

1. 缺省 `max_results` 时 URL 为 `https://export.arxiv.org/api/query?search_query=ti%3Atransformer&start=0&max_results=5`，方法 GET，`Accept` 为 `application/atom+xml`，`User-Agent` 为 `Super-LOOI`。
2. 上面的 fixture（一条 entry，标题含换行，摘要含 `&amp;`，两个作者，alternate 与 pdf 两个 link）得到 `count: 1`，`title` 为 `A Title with space`，`authors` 为 `["Ada Lovelace", "Alan Turing"]`，`abstract` 为 `Line one & line two`，`arxivId` 为 `1234.5678v2`，`abstractUrl` 与 `pdfUrl` 为 fixture 里的 href。
3. `max_results: 6`、`"0"`、`"1.5"`、空 `search_query` 都不调用 fetch，`failure.code === "ERR_INVALID_ARGUMENT"`，`failure.stage === "arxiv.search.validate"`。
4. 合法 feed 零条 entry：成功，`count === 0`，fetch 调用一次。
5. HTTP 429，正文 `slow down`：`isError === true`，`failure.code === 429`，`failure.stage === "arxiv.search.http"`，`failure.body === "slow down"`，`reason` 不含 `timeout`。
6. 正文 `not xml`：`failure.code === "ERR_ARXIV_INVALID_ATOM"`，`failure.body === "not xml"`。
7. `fetch` 抛出 `{ name: "TimeoutError", message: "timed out" }` 且调用方 signal 未中止：`code === "ETIMEDOUT"`，`stage === "arxiv.search.fetch"`。
8. 调用方 signal 已中止：`code === "ERR_ABORTED"`，即使错误名是 `TimeoutError`。
9. 单飞：第一条 fetch 不 resolve 时启动第二条；fetch 调用次数保持 1。释放第一条之后第二条才发出。
10. 3 秒闸门不依赖文件顺序。先 `resetArxivSearchGateForTests()`，再设 `now = 0`。第一条不调用 `sleep`，并把 `lastStart` 记在 0。把 `now` 拨到 1000 再发第二条（第一条已结束）。第二条调用 `sleep(2000)`。`sleep` resolve 之后 `now` 仍由测试拨到 3000，第二条 fetch 才发生。
11. 同样先 `resetArxivSearchGateForTests()`。先完成一条请求，使 `lastStartMs` 成为 number。下一条在距这次开始不足 3 秒时进入 `sleep`；`sleep` 期间 signal 中止：这次不调用 fetch，`stage === "arxiv.search.wait"`，`code === "ERR_ABORTED"`，并且不改写 `lastStartMs`。紧接着的下一次在 `now` 不变时 `sleep` 参数仍按原来的 `lastStart` 计算，而不是按这次未发出的请求。
12. 带 `atom:` 前缀的一条 entry 仍能取出 title 与 id。
13. 只有 alternate link、没有 pdf link：成功对象没有 `pdfUrl` 键。
14. `createArxivSearchTool` 与语音 `execute` 对同一 fixture 的模型可见 JSON 相同。Pi 成功没有 `isError`；Pi 失败 `isError === true` 且 `details.failure` 与正文 JSON 一致。

## 8. `yahoo_quote`

### 参数

一个字段 `symbol`。trim 后做 ASCII 大写（`toUpperCase`）。必须匹配 `^[A-Z0-9.^=-]{1,32}$`。

通过：`AAPL`、`aapl`（变成 `AAPL`）、`BRK-B`、`BTC-USD`、`^GSPC`、`EURUSD=X`、`0700.HK`、`ES=F`。

失败：空、含空格、含 `/`、`?`、`#`、长度大于 32。`stage: "yahoo.quote.validate"`，`code: "ERR_INVALID_ARGUMENT"`，`reason: "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen"`。不发请求。

没有第二个参数。不搜索代码。工具描述写明：用户说名称时由模型换成 Yahoo 代码再调用。

### 请求

yfinance `const.py` 中 `_BASE_URL_ = "https://query2.finance.yahoo.com"`。`scrapers/history.py` 的 chart URL 是 ``f"{_BASE_URL_}/v8/finance/chart/{self.ticker}"``。参数来自同一次 history 调用里和报价有关的部分：`interval`、`range`、`includePrePost`。本工具要的是 `meta`，用日线一天，不拉 1 分钟数组。

```text
GET https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d&includePrePost=false
Accept: application/json
User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36
```

参数顺序固定。不传 `events`、`period1`、`period2`、`crumb`、cookie。`User-Agent` 是 yfinance `USER_AGENTS` 里的 macOS Chrome 那条，固定这一条，不轮换。`redirect: "error"`。超时与中止规则同 arXiv，stage 前缀改为 `yahoo.quote.fetch`。超时 15000 ms。

`^GSPC` 的路径是 `%5EGSPC`。测试断言完整 URL。

### 成功回执

只读 `chart.result[0].meta`。yfinance 把这块对象存进 `_history_metadata`，并直接读取 `instrumentType`、`exchangeTimezoneName`、`currency`、`exchangeName`、`regularMarketPrice`、`regularMarketTime`、`firstTradeDate`、`currentTradingPeriod`、`validRanges`。2024-04 公开的 chart `meta` 样例（VWCE.DE）还有 `fullExchangeName`、`chartPreviousClose`、`previousClose`，没有 `marketState`。`marketState` 出现在 `v7/finance/quote` 和 quoteSummary，不在 yfinance 的 chart 读取路径上。本工具不调用 v7。

成功时抄出这些键，类型不符或不存在就省略该键，不填默认值，不把缺省说成闭市或实时：

| 回执键 | 来源 | 进入回执的条件 |
| --- | --- | --- |
| `symbol` | `meta.symbol`，否则用请求的 symbol | `meta.symbol` 是非空 string 时用它，否则用请求 symbol |
| `regularMarketPrice` | `meta.regularMarketPrice` | 有限 number，成功的必要条件 |
| `currency` | `meta.currency` | 非空 string，成功的必要条件 |
| `regularMarketTime` | `meta.regularMarketTime` | 有限 number（Unix 秒），成功的必要条件 |
| `exchangeName` | `meta.exchangeName` | 非空 string |
| `fullExchangeName` | `meta.fullExchangeName` | 非空 string |
| `instrumentType` | `meta.instrumentType` | 非空 string |
| `marketState` | `meta.marketState` | 非空 string 才写。不映射成别的词 |
| `previousClose` | `meta.previousClose` | 有限 number |
| `chartPreviousClose` | `meta.chartPreviousClose` | 有限 number |

交易所的成功条件：`exchangeName` 与 `fullExchangeName` 至少一个是非空 string。不另造 `exchange` 或 `realtime` 或 `delayed`。

缺价格、货币、时间或两套交易所名字：`stage: "yahoo.quote.parse"`，`code: "ERR_YAHOO_CHART_SHAPE"`，`reason` 写明缺的路径（例如 `chart.result[0].meta.regularMarketPrice`），`body` 为响应原文。JSON 无法解析时同一 stage，`code: "ERR_YAHOO_INVALID_JSON"`，`reason` 为解析错误消息，`body` 为原文。

HTTP 200 且 `chart.error` 为对象（`result` 为 null 的未知代码是这种）：`stage: "yahoo.quote.chart"`，`code` 为 `chart.error.code`（string 或 number，缺省则 `ERR_YAHOO_CHART_ERROR`），`reason` 为 `chart.error.description` 的 string，否则 `JSON.stringify(chart.error)`，`body` 为原文。

HTTP 非 2xx：`stage: "yahoo.quote.http"`，`code` 为状态码，`reason` 为 `Yahoo chart HTTP ${status}`，`body` 为原文。429 的正文在 2026-11-27 的核对里是 `Too Many Requests`。测试用这段正文，并断言 `reason` 不含 `timeout`，也不含 `realtime`。

不返回 `indicators`、`timestamp` 或 K 线。不因为 `instrumentType` 含 `OPTION` 改写价格。延迟与否由模型按 `marketState`（如果有）和工具描述说，工具不改标签。

工具描述写明：这是 Yahoo chart 的 `regularMarketPrice` 与 `regularMarketTime`；Yahoo 没有官方实时行情 API；不少代码尤其期权是延迟的；不要把这个数说成交易所授权的实时价。

### 文件

新增 `apps/nsh/runtime/tools/yahoo-quote.ts`、`apps/nsh/runtime/voice/tools/yahoo-quote.ts`、`apps/nsh/tests/yahoo-quote.node.ts`。

修改 `tools/index.ts`、`application.ts` 的 `additionalTools`、`voice/tools/index.ts`、`schedule-voice-tools.node.ts` 的名字列表、`package.json` 的 `test:yahoo-quote`。

不改 `check-policy.ts`。

### Node 测试

1. `symbol: "aapl"` 请求的 URL 与上面的 query2 字符串一致，`User-Agent` 与上面的 Chrome 字符串一致，没有 `Cookie` 和 `crumb`。
2. fixture `meta` 含 `regularMarketPrice: 228.52`、`currency: "USD"`、`regularMarketTime: 1732737600`、`exchangeName: "NMS"`、`fullExchangeName: "NasdaqGS"`、`instrumentType: "EQUITY"`、`symbol: "AAPL"`、`previousClose: 228.22`、`chartPreviousClose: 228.22`，且没有 `marketState`。回执含这些数字和字符串，`"marketState" in receipt === false`，JSON 不含 `realtime`。
3. 另一 fixture 的 `meta.marketState` 为 `"REGULAR"`。回执 `marketState === "REGULAR"`，不改写成别的词。
4. 只有 `fullExchangeName`、没有 `exchangeName`：成功，回执没有 `exchangeName` 键。
5. 价格缺失、`currency` 为空、`regularMarketTime` 为 string、两套交易所名字都没有：`code === "ERR_YAHOO_CHART_SHAPE"`，`body` 等于 fixture 原文。
6. HTTP 429，正文 `Too Many Requests`：`code === 429`，`stage === "yahoo.quote.http"`，`body === "Too Many Requests"`，`reason` 不匹配 `/timeout/i`。
7. HTTP 200，`chart.error = { code: "Not Found", description: "No data found, symbol may be delisted" }`，`result: null`：`stage === "yahoo.quote.chart"`，`code === "Not Found"`，`reason` 为那句 description，`body` 为原文。
8. `TimeoutError` 且调用方未中止：`ETIMEDOUT`。调用方已中止：`ERR_ABORTED`。`error.code === "ECONNREFUSED"`：`code === "ECONNREFUSED"`，stage 为 `yahoo.quote.fetch`。
9. `symbol: "AA PL"`、`""`、`"../AAPL"` 不调用 fetch，`ERR_INVALID_ARGUMENT`。
10. Pi 与语音的模型可见 JSON 一致。失败时 Pi `details.failure.body` 存在。

## 9. `open_deezer`

### 参数

- `id`：trim 后 `^[0-9]{1,20}$`。用字符串，避免超过 `2^53-1` 的歌单 id 进 JS number。
- `kind`：`track` | `playlist` | `album` | `artist`。

失败不调用 `openUrl`：

| 条件 | stage | code | reason |
| --- | --- | --- | --- |
| id 不符合 | `deezer.open.validate` | `ERR_INVALID_ARGUMENT` | `id must be 1 to 20 digits` |
| kind 不是那四个 | `deezer.open.validate` | `ERR_INVALID_ARGUMENT` | `kind must be track, playlist, album, or artist` |

### URL

来源是 Deezer 社区快捷指令讨论里的形状，不是现行已登录 SDK 页。album 与 artist 只打开页面，不带播放参数。

| kind | URL |
| --- | --- |
| `track` | `deezer://www.deezer.com/track/${id}?autoplay=true` |
| `playlist` | `deezer://www.deezer.com/playlist/${id}?autoplay=true` |
| `album` | `deezer://www.deezer.com/album/${id}` |
| `artist` | `deezer://www.deezer.com/artist/${id}` |

### 打开

```ts
type OpenUrlResult =
  | { opened: true }
  | { opened: false; failure: { stage: string; code: string | number; reason: string } };
```

`executeOpenDeezer` 调用 `effects.openUrl(url)`。成功回执只有 `{ opened: true }`，没有 id、kind、URL、标题、艺人、专辑、时长、预览地址。失败回执只有 `{ failure }`。`openUrl` 返回的 `failure` 原样放进回执。`openUrl` 抛错：`stage: "deezer.open"`，`code` 取 `error.code`，没有则 `ERR_OPEN_FAILED`，`reason` 为 `error.message`。

这个函数不调用 `fetch`。测试里的 `fetch` 若被调用则失败。

不在回执或工具描述里放 `api.deezer.com` 的字段。工具描述写明：整首在 Deezer App 里出声；Super-LOOI 不能把自己带回前台；没有 `x-success` / `x-callback-url`；用户自己切回来。

### 原生

新增 `apps/nsh/src/url_opener.rs` 与 `apps/nsh/src/url_opener/ios.rs`。`lib.rs` 的 `native()` 里 `.class::<UrlOpener>()`，与 `MiotLoginBrowser` 并列。不改 `login_browser`。不改 `nsh.json` 的 `openUrl.schemes`。不写 `canOpenURL`。不改 Info.plist，也不新增 `app.json`。当前仓库没有 `app.json`；原生注册点就是这个 `#[native_module]`。

`UrlOpener.open(url: string)` 返回 Promise。行为：

- 用 `NSURL URLWithString:`。得到 nil：`{ opened: false, failure: { stage: "deezer.open.url", code: "ERR_INVALID_URL", reason: "URLWithString returned nil" } }`。
- 在主线程调用 `UIApplication.sharedApplication` 的 `openURL:options:completionHandler:`。`options` 为空字典。
- 调用方不在主线程时 `dispatch_async` 到主队列。不用 `dispatch_sync`。`application_lifecycle.rs` 写明引擎线程不能同步等主队列，因为 reload 会在主线程上 join 引擎。
- completion 的 `Bool` 为 true：`{ opened: true }`。
- 为 false：`{ opened: false, failure: { stage: "deezer.open", code: "ERR_OPEN_REJECTED", reason: "UIApplication.open completion returned false" } }`。这个 API 不提供 `NSError`，不编造 domain。
- 非 iOS 的编译：方法返回 `stage: "deezer.open.host"`，`code: "ERR_URL_OPEN_UNAVAILABLE"`，`reason: "URL open is not implemented on this host"`。不写一个会假装成功的 Android Intent。验收机是用户的 iPhone 16 Pro Max，横屏。

`store.ts` 已经 `new ScheduleHost()` 再 `attachNative`。同样：`new UrlOpener()`，`runtime.attachUrlOpener(opener)`。`MobileRuntime` 用调用时读取的闭包把 `openUrl` 传给 `createOpenDeezerTool` 和语音。未 attach 就调用：`stage: "deezer.open.host"`，`code: "ERR_URL_OPEN_UNAVAILABLE"`，`reason: "UrlOpener is not attached"`。

`apps/nsh/store.ts` 的类型来自 `apps/nsh/scripts/build-runtime.ts` 里手写的模板，打包脚本不会从 TypeScript 反推这些声明。同一 PR 改源码时改这份模板：

- `NativeRuntime` 增加 `attachUrlOpener(opener: { open(url: string): Promise<OpenUrlResult> }): void`。
- `VoiceRuntime` 的构造参数增加可选 `openUrl?: (url: string) => Promise<OpenUrlResult>`，与 `DeezerEffects.openUrl` 相同。`apps/nsh/runtime/voice/types.ts` 的 `VoiceRuntimeOptions` 加同一个可选字段。

语音接线：`VoiceRuntime` 把 `openUrl` 传给 `LiveVoiceSession`，`buildSessionTools` 放进 `VoiceToolHost`。`store.ts` 在 `new VoiceRuntime({ ... })` 时传入同一个 opener 的 `open`。现有 node 语音测试不传 `openUrl`，也不调用 `open_deezer`。工具文件不静态 import `super-looi/native`，避免 node 测试加载原生模块。

### 音频

不改 `apps/nsh/src/audio/ios.rs`。打开 Deezer 之后：

- 系统把 Deezer 放到前台。Super-LOOI 不能把自己叫回前台。
- 用户切回来时，若 Deezer 仍持有播放会话，iOS 可以让那段音频继续。Super-LOOI 收不到流、进度和曲目结束。
- LOOI 开口或采集会走现有的 `setCategory` + `setActive`。采集是 `PlayAndRecord` + `VoiceChat` + options `12`。播放是 `Playback` + `SpokenAudio` + options `0`。这会打断 Deezer。之后 Deezer 会不会恢复，是 Deezer 的行为。

### Node 测试

注入 `openUrl`。不启动模拟器。

1. `id: "3135556"`，`kind: "track"` 调用的 URL 为 `deezer://www.deezer.com/track/3135556?autoplay=true`。`openUrl` 返回 `{ opened: true }` 时，回执深等于 `{ opened: true }`。`JSON.stringify` 不匹配 `title|artist|album|preview|api.deezer.com|autoplay`（`opened` 里没有这些词；URL 不进回执）。
2. playlist 带 `?autoplay=true`。album URL 为 `deezer://www.deezer.com/album/1`，没有 `?`。artist 同理，路径是 `/artist/`。
3. `id: "3135556abc"`、`kind: "song"` 不调用 `openUrl`，`stage === "deezer.open.validate"`。
4. `openUrl` 返回 `{ opened: false, failure: { stage: "deezer.open", code: "ERR_OPEN_REJECTED", reason: "UIApplication.open completion returned false" } }`。模型可见 JSON 就是这个 `failure`，没有别的键。
5. `openUrl` 抛出 `Object.assign(new Error("no app"), { code: "ERR_OPEN_DENIED" })`：`code === "ERR_OPEN_DENIED"`，`reason === "no app"`。
6. 未提供 `openUrl`：`code === "ERR_URL_OPEN_UNAVAILABLE"`，不抛未捕获异常。
7. 测试里的 `fetch` 计数保持 0。
8. Pi 与语音的成功 JSON 都是 `{"opened":true}`。Pi 失败 `isError === true`。

### 真机验收

不是 node 测试的合并条件。装到用户的 iPhone 16 Pro Max，横屏：

- `deezer://www.deezer.com/track/3135556?autoplay=true` 是否把已安装的 Deezer 带到前台并开始播放。社区 URL 尚未在这台手机上确认。
- 用户切回 Super-LOOI 后，Deezer 的声音是否还在。
- LOOI 开口之后 Deezer 被打断；说完是否恢复，只记录 Deezer 的实际行为，不为此改 audio session。

## 10. Yahoo streamer

第四个 PR。默认 URL 与 yfinance `live.py` 相同：`wss://streamer.finance.yahoo.com/?version=2`。

yfinance 的帧：

- 连接后发送文本 `{"subscribe":["AAPL"]}`。符号用调用方传入的 Yahoo 代码，校验规则与 `yahoo_quote` 相同。
- 已连接且仍有订阅时，每 15 秒重发当前全集的 `subscribe`。这是 yfinance `_subscription_interval = 15` 的心跳，不是业务轮询。
- 退订发送 `{"unsubscribe":["AAPL"]}`。
- 服务端文本帧是 base64。解码后按 `yfinance/pricing.proto` 的 `PricingData` 解析。模型可见的第一笔更新只用字段 1 `id`、2 `price`（float）、3 `time`（sint64）、4 `currency`、5 `exchange`。其余字段跳过，不放进 `marketNote`。`short_name`（字段 13）也不放。

yfinance `tests/test_live.py` 的 fixture：

```text
CgdCVEMtVVNEFYoMuUcYwLCVgIplIgNVU0QqA0NDQzApOAFFPWrEP0iAgOrxvANVx/25R12csrRHZYD8skR9/7i0R7ABgIDq8bwD2AEE4AGAgOrxvAPoAYCA6vG8A/IBA0JUQ4ECAAAAwPrjckGJAgAA2P5ZT3tC
```

解码后 `id` 为 `BTC-USD`，`currency` 为 `USD`，`exchange` 为 `CCC`，`price` 与 `94745.08` 的差小于 `0.01`，`time` 为 `1736509140000`。node 测试用这段 base64，不连真 socket。`time` 按 protobuf 整数值写入，不换算成秒，也不标成实时。

工具名 `yahoo_stream`。参数 `action: "subscribe" | "unsubscribe"`，`symbol`。subscribe 的成功回执是 `{ subscribed: string[] }`，表示当前集合，不是价格。价格不走这个返回值。

价格不进 `setContextNote`，也不进 `setPluginContext`。前者整段替换 `latestContextNote`，`store.ts` 用它放 `[Background Task Receipt ...]`。后者已被插件摘要占用。`renderInstructions()` 把 `pluginContextNote` 和 `contextNote` 分成两段拼接。报价再占其中一段，会盖掉任务回执或插件摘要。

所有者是 runtime bundle 里的 `MobileRuntime`。它构造唯一的 `YahooStream`。`store.ts` 不 import 这个模块的单例。UI bundle 和 runtime bundle 各加载一份模块，单例过不了这条边界。

`apps/nsh/scripts/build-runtime.ts` 的 `NativeRuntime` 增加 `setYahooForegroundActive(active: boolean): void`。`store.ts` 里已有的前台 `effect` 调用 `runtime.setYahooForegroundActive(lifecycle() === "active")`。

模型能看见的是一行字符串，不是对象：`Yahoo ${id} ${price} ${currency} ${exchange} ${time}`。不含 `short_name`。`VoiceRuntime` 增加 `setMarketNote(note: string): void`，手写声明和 `runtime.ts` 一起改。它只写自己的 `marketNote`。`live-session.ts` 的 `renderInstructions()` 把这段作为独立切片，和 `pluginContextNote`、`contextNote` 并列，用现有的 `\n\n` 接上。调用时立刻同步当前对话会话，与 `setPluginContext` 默认 `syncActiveSession = true` 相同。

`MobileRuntime` 暴露 `onMarketNote?: (text: string) => void`。`store.ts` 把它设成 `voice.setMarketNote(text)`。没有语音会话时回调仍执行，`setMarketNote` 留下字符串，下一次会话带上。没有 `VoiceRuntime` 时，最后一行只留在 `YahooStream` 内存里，不新开播报通道。

同一符号 2 秒内只写一次。不自动开口。不走 `encodeProactiveSpeech`。

生命周期：

- socket 只在 `setYahooForegroundActive(true)` 之后保持。`false` 时立刻 `close()`，停止 15 秒心跳，不调用 `beginIosBackgroundGrace`。iOS 不会为这个规格保住后台 socket。`application_lifecycle.rs` 在 `WillResignActive` 就把进程标成非 active，比 `background` 更早。
- 回到 active 且内存里的订阅集合非空时再连。订阅集合不落盘。进程被杀掉之后集合消失，报价回到 `yahoo_quote` 的 chart GET。
- 前台读失败或 socket 关闭，且仍 active、集合非空：1 秒、2 秒、4 秒重连，上限 15 秒。退到非 active 或集合为空时取消重连。
- 只要仍在前台且集合非空就按这个间隔继续。下一帧成功则覆盖 `marketNote`。
- stream 没连上时，模型继续用 `yahoo_quote`。`yahoo_stream` 不在内部调用 chart。

解码器只实现这个 message 需要的 wire 类型：varint、64-bit zigzag 的 sint64、float32、length-delimited string。未知字段按 wire type 跳过。不引入 protobuf 库。测试除了上面的 fixture，还要一条截断 base64：`stage: "yahoo.stream.decode"`，`code: "ERR_YAHOO_PROTO"`，`reason` 含底层解码错误，不写成超时。

socket 使用 `VoiceRuntime` 已经声明的 `connect`，不使用 `home.ts` 的 `WebSocket` 方法表。`home.ts` 的 `createWebSocket` 只说明工厂可以注入。生产签名是：

```ts
connect(url: string, options: { headers: Record<string, string> }): Promise<{
  read(): Promise<string | Uint8Array | null>;
  write(value: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}>
```

`YahooStream` 接收这个函数。测试假对象实现 `read` / `write` / `close`。第一条断言 `write` 收到 `{"subscribe":["AAPL"]}`。`setYahooForegroundActive(false)` 调用 `close`。

`yahoo_stream` 同样走 `additionalTools` 和 `createVoiceTools`，不进白名单。`check_only` 不能订阅。

## 11. 错误、安全与观察

三个工具的失败都进工具回执。Pi 的 `details.failure` 会被 `recordToolFailureIfAny` 收进任务的 `toolFailures`。语音把同一 JSON 当作工具结果。不把 HTTP 429、解析失败、打开被拒和调用方中止收成「未知错误」。只有 `TimeoutError` 且调用方 signal 未中止才写 `ETIMEDOUT`。

没有用户凭据。不读钥匙串。不把请求或正文写到新的日志文件。模型看得到的失败正文就是回执里的 `body`。Deezer 成功回执没有 URL，避免把未确认的深链再扩成一段目录数据。

不新增指标和告警。现有工具 span（`pi-task-runner.ts` 的 tool start/end）够用。语音失败若走返回值而不是 throw，就不会进 `errorFunction`；这是为了保住 `body`。Pi 路径的 `isError` 仍然会记。

上线不设功能开关。装上含该 PR 的开发包即生效。回退是撤掉对应 PR。`check_only` 因为白名单不含这些名字，调度会话不会发出请求或打开 Deezer。

## 12. 风险

| 风险 | 严重度 | 处理 |
| --- | --- | --- |
| 2026-11-27 本机 chart 与 getcrumb 都是 HTTP 429 | 高（报价在被限流的网络上拿不到数） | 回执保留状态码和 `Too Many Requests`。不加 crumb 客户端把 429 伪装成重试成功。真机若也是 429，看到的就是 429 |
| chart `meta` 在部分代码上没有 `marketState` | 中 | 没有该键就不写。不调用 v7 补字段 |
| `deezer://` 在当前 Deezer 版本上不自动播放 | 中 | node 测试只断言 URL 和回执。真机验收分开记。失败回执是 `ERR_OPEN_REJECTED` 或系统错误，不改成「已打开」 |
| 手写 Atom 解析漏掉罕见转义 | 低 | 测试覆盖实体、换行、前缀标签、缺 pdf。不为此加 XML 依赖 |
| protobuf 只解五个字段，Yahoo 改 wire | 中 | fixture 来自 yfinance `test_live.py`。解不开则 `ERR_YAHOO_PROTO`，chart GET 仍是报价 |
| 语音与 Pi 同时搜 arXiv，第二条被闸门拖住 | 低 | 这是条款要求的单连接。等待在工具内完成 |

## Key Decisions

- 三个域三个 `execute*`，Pi 与语音都调用它。不设跨域分发函数，不把知识放进 `packages/looi-runtime` 或 `packages/search`。
- 注册在 `additionalTools`，不在 `resolveTaskTools`。两者在 `check_only` 下都会被 `createWorkspaceCodingTools` 过滤；这些工具不需要任务上下文。名字不加入 `CHECK_ONLY_ALLOWED_TOOLS`。
- arXiv 的 3 秒从上次请求开始算，单飞队列在 `executeArxivSearch` 内部。不把 sleep 写进工具描述让模型去做。
- 不新增 XML 库。五个 Atom 字段的手写提取比一个通用解析器小。
- chart 用 `query2.finance.yahoo.com`，因为 yfinance 的 `_BASE_URL_` 和 `history.py` 用的是它，不是 `query1`。`query1` 是 getcrumb 和 v7 quote。
- 报价工具一次 GET，`interval=1d&range=1d&includePrePost=false`，固定一条 yfinance 列表里的浏览器 `User-Agent`。不传 crumb。2026-11-27 的 429 原样进回执。
- 回执保留 Yahoo 的键名。不增加 `realtime`。`marketState` 仅在 chart `meta` 有非空字符串时抄出。
- Deezer 用新的 `UrlOpener` 调 `UIApplication.open`，主线程异步 completion，不用 `canOpenURL`。不改 `nsh.json` 的 https `openUrl`，不用 `MiotLoginBrowser`。仓库没有 `app.json`，注册点是 `lib.rs`。
- 回执只有 `{ opened: true }` 或 `{ failure }`。不调用 Deezer API，不改 `AVAudioSession`。
- streamer 由 `MobileRuntime` 持有。`store.ts` 只调用 `setYahooForegroundActive`。价格是一行字符串，经 `setMarketNote` 进入 `renderInstructions()` 的独立切片，不替换任务回执或插件摘要。socket 用现有 `connect` 的 `read` / `write` / `close`。非前台时 `close`。不自动开口。socket 不在时仍用 `yahoo_quote`。
- 语音失败返回 `{ failure }` 而不是 throw，这样 `body` 不会被 `errorFunction` 丢掉。

## PR Plan

### PR 1：arXiv 检索

- 标题：`Add arxiv_search client tool`
- 文件：`apps/nsh/runtime/tools/arxiv-search.ts`，`apps/nsh/runtime/voice/tools/arxiv-search.ts`，`apps/nsh/runtime/tools/index.ts`，`apps/nsh/runtime/application.ts`，`apps/nsh/runtime/voice/tools/index.ts`，`apps/nsh/tests/arxiv-search.node.ts`，`apps/nsh/tests/schedule-voice-tools.node.ts`，`apps/nsh/package.json`
- 依赖：无
- 说明：实现第 7 节。Pi 与语音都注册。node 测试覆盖 URL、Atom fixture、校验、429 正文、超时与中止的区分、单飞和 3 秒闸门。不改白名单。

### PR 2：Yahoo chart 报价

- 标题：`Add yahoo_quote chart client tool`
- 文件：`apps/nsh/runtime/tools/yahoo-quote.ts`，`apps/nsh/runtime/voice/tools/yahoo-quote.ts`，`apps/nsh/runtime/tools/index.ts`，`apps/nsh/runtime/application.ts`，`apps/nsh/runtime/voice/tools/index.ts`，`apps/nsh/tests/yahoo-quote.node.ts`，`apps/nsh/tests/schedule-voice-tools.node.ts`，`apps/nsh/package.json`
- 依赖：无。可与 PR 1 并行开发；若都改 `additionalTools` 数组和语音名字列表，后合并的那个重放自己的那一行。
- 说明：实现第 8 节。一次 chart GET。node 测试覆盖 query2 URL、User-Agent、meta 字段、缺 `marketState`、429 正文和 `chart.error`。不含 WebSocket。

### PR 3：系统打开 Deezer

- 标题：`Open Deezer URLs from the client tool`
- 文件：`apps/nsh/runtime/tools/deezer-open.ts`，`apps/nsh/runtime/voice/tools/deezer-open.ts`，`apps/nsh/src/url_opener.rs`，`apps/nsh/src/url_opener/ios.rs`，`apps/nsh/src/lib.rs`，`apps/nsh/runtime/application.ts`，`apps/nsh/runtime/voice/types.ts`，`apps/nsh/runtime/voice/runtime.ts`，`apps/nsh/runtime/voice/live-session.ts`，`apps/nsh/runtime/voice/tools/index.ts`，`apps/nsh/runtime/voice/tools/types.ts`，`apps/nsh/scripts/build-runtime.ts`，`apps/nsh/store.ts`，`apps/nsh/tests/deezer-open.node.ts`，`apps/nsh/tests/schedule-voice-tools.node.ts`，`apps/nsh/package.json`
- 依赖：无代码依赖。真机验收在 node 测试之后，不挡住这个 PR 的单测。
- 说明：实现第 9 节。node 测试用假的 `openUrl`。不改 audio session，不加 query scheme。横屏 iPhone 上的 autoplay 和切回后是否继续出声记在验收里。

### PR 4：Yahoo streamer 前台会话

- 标题：`Stream Yahoo prices while the app is foreground`
- 文件：`apps/nsh/runtime/yahoo-stream.ts`，`apps/nsh/runtime/tools/yahoo-stream.ts`，`apps/nsh/runtime/voice/tools/yahoo-stream.ts`，`apps/nsh/runtime/application.ts`，`apps/nsh/runtime/voice/runtime.ts`，`apps/nsh/runtime/voice/live-session.ts`，`apps/nsh/runtime/voice/tools/index.ts`，`apps/nsh/scripts/build-runtime.ts`，`apps/nsh/store.ts`，`apps/nsh/tests/yahoo-stream.node.ts`，`apps/nsh/tests/schedule-voice-tools.node.ts`，`apps/nsh/package.json`
- 依赖：PR 2 的代码校验可以复用，但 stream 不调用 chart。没有 PR 2 也能单独测解码和 socket。合并顺序放在 PR 2 之后，避免两个报价入口同时第一次进 `additionalTools`。
- 说明：实现第 10 节。假 socket 与 yfinance 的 base64 fixture。`lifecycle() !== "active"` 时关闭。不申请后台任务。chart GET 仍是 socket 不可用时的报价。

## Open Questions

没有剩余的产品决定。`deezer://` 是否在这台手机上自动播放、切回后声音是否继续，是第 9 节的真机验收，不是未决产品问题。

## 参考

- `docs/grok-academic-finance-music-research.md`
- `docs/plans/lightweight-schedule-plan.md` 第 1–2 节的写法
- `.agents/skills/codebase-design/SKILL.md`、`DESIGN-IT-TWICE.md`
- https://info.arxiv.org/help/api/user-manual.html
- https://info.arxiv.org/help/api/tou.html
- https://github.com/ranaroussi/yfinance （`yfinance/const.py` 的 `_BASE_URL_` 与 `USER_AGENTS`，`yfinance/scrapers/history.py` 的 chart URL，`yfinance/live.py`，`yfinance/pricing.proto`，`tests/test_live.py`）
- https://developers.deezer.com/termsofuse
- https://developers.deezer.com/guidelines
- https://en.deezercommunity.com/ideas/siri-shortcuts-13730
- `apps/nsh/runtime/application.ts`，`apps/nsh/runtime/tools/github-pr-status.ts`，`apps/nsh/runtime/voice/tools/index.ts`
- `packages/looi-runtime/src/agent/tools/index.ts`，`packages/looi-runtime/src/schedule/check-policy.ts`，`packages/looi-runtime/src/agent/core/pi-task-runner.ts`
- `apps/nsh/src/lib.rs`，`apps/nsh/src/login_browser/ios.rs`，`apps/nsh/src/audio/ios.rs`，`apps/nsh/src/application_lifecycle.rs`，`apps/nsh/nsh.json`，`apps/nsh/store.ts`
