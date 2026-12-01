# 学术、金融、音乐：Grok 能做什么，iPhone 上两个 App 能交换什么

日期：2026-11-27。本文只记录调研。没有接 TradingView，没有接 Deezer，也没有改模型请求。

## 结论

Grok 负责决定要不要查、要不要算、要不要让 App 做一个已经定义好的动作，再把结果说成一句人话。它拿不到 TradingView 或 Deezer 沙箱里的数据。

| 需求 | Grok 现在就能承担的部分 | App 要自己做的部分 | 这次不引入的东西 |
| --- | --- | --- | --- |
| 学术 | 读工具回执里的题录和摘要，讲给用户听 | 一个 `arxiv_search`：请求 arXiv 的 Atom 接口，返回标题、作者、摘要、摘要页和 PDF 链接 | 文献库、校园账号、把 PDF 存到自己的服务器 |
| 金融 | 把用户说的名字换成代码，解释 App 取回的数字，并用 `code_interpreter` 计算 | App 直接请求 yfinance 所使用的 Yahoo 行情地址。不在手机里安装 yfinance | TradingView 的账户数据；把 pandas 和 yfinance 装进手机 Linux |
| 音乐 | 听懂歌名，决定要不要打开 Deezer | 完整曲目的出声在 Deezer App 里。Super-LOOI 播不了整轨 | 自建点播播放器；把曲目或音频交回 Grok |

## Grok API 的两层工具

文档：[Tools Overview](https://docs.x.ai/developers/tools/overview)（2026-10-10）、[Function Calling](https://docs.x.ai/developers/tools/function-calling)（2026-11-23）。模型是 `grok-4.7`，端点是 `https://api.x.ai/v1/responses`。

两类工具可以出现在同一次请求里：

| 类型 | 谁执行 | Responses API 里的名字 | 适合做什么 |
| --- | --- | --- | --- |
| 内置工具 | xAI 的服务器跑完再把结果交回模型 | `web_search`、`x_search`、`code_interpreter`，以及 collections | 查公开资料、查 X 上的帖子、跑一段 Python、查用户事先上传的文档 |
| 函数调用 | 模型只给出函数名和参数，App 在手机上执行，再把回执送回去 | `type: "function"` | 打开 Deezer、读 App 自己的钥匙串、控制已经接好的家居 |

内置工具的循环在服务器上完成。函数调用会停下来等 App。xAI SDK 里要用 `client_side_tool` 把已经在服务器跑完的调用剔掉，只执行自己的函数。`x_search` 按抓到的帖子和用户主页计费，学术和音乐默认不必打开它。

App 今天的代码还不会替 xAI 打开这些内置工具。`packages/looi-runtime/src/agent/core/openai-web-search.ts` 里的 `hasOpenAIWebSearch` 要求提供方是 `openai`，并且基址是 `https://api.openai.com/v1`。兼容 API 填 `https://api.x.ai/v1` 时，这条注入不会发生。Pi 原有的客户端工具（家居、定时、shell）仍按现有工具回路交给模型。要让 Grok 自己搜网页或跑代码，得在发往 xAI 的 Responses 请求里带上对应的 `tools` 项。那是接入时的改动。

凭据放在 App 的钥匙串。开发机上的登录态、CLI 和中转进程不作为运行依赖。

## iPhone 上两个 App 能不能互通

不能读对方的数据。iOS 给每个第三方 App 单独的沙箱目录，文件、钥匙串和数据库都在里面。App Group 只在同一个开发者团队的 App 之间共享。TradingView、Deezer、Super-LOOI 是三家开发者。依据是 Apple 的 [File System Overview](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/FileSystemProgrammingGuide/FileSystemOverview/FileSystemOverview.html) 对 sandbox container 的说明。

实际存在的通道，以及它们交得出什么：

| 通道 | 能做的事 | 交不出的东西 |
| --- | --- | --- |
| 自定义 URL scheme、Universal Link | Super-LOOI 请系统打开另一个 App 的某个页面，参数写在 URL 里 | 对方的曲库、自选、持仓、登录态。对方没有实现回传，就没有回传 |
| 系统分享单 | 用户主动交出一条内容 | 后台批量读取 |
| 快捷指令 | 用户事先做好的捷径可以用 `shortcuts://run-shortcut` 跑起来 | 对方没有公开的意图时，捷径无数据可交 |
| 剪贴板 | 用户复制一条文本 | 持续的账户数据。读取剪贴板会触发系统提示 |
| 通知、正在播放信息 | 留在发出它们的那个 App 里 | 第三方 App 没有读取 Deezer 正在播放、或 TradingView 推送正文的公开接口 |

本次没有在已安装的 iPhone 上枚举这两个 App 注册的 App Intents。公开资料里没有它们把账户数据做成可供其他 App 调用的接口。

## 学术

先只做 arXiv。一个客户端工具 `arxiv_search` 向 [arXiv API](https://info.arxiv.org/help/api/user-manual.html) 发 GET：

```text
https://export.arxiv.org/api/query?search_query=all:关键词&start=0&max_results=5
```

`search_query` 可以用 `ti:`、`au:`、`abs:`、`cat:`。返回是 Atom XML。工具回执里保留标题、作者、摘要、arXiv id、摘要页链接和 PDF 链接。Grok 根据摘要讲解。一次默认 5 条。

[API 条款](https://info.arxiv.org/help/api/tou.html) 要求：所有自己控制的机器加起来，同一时间一条连接，两次请求至少间隔 3 秒。单次 `max_results` 不超过 2000，一次查询累计不超过 30000，再多会返回 HTTP 400。条款还要求把用户带到 arXiv 自己的页面取 PDF，不在自己的服务器上保存并分发全文。所以这个工具不下载 PDF。

OpenAlex、Crossref、校园登录和本地书架先不加。偶发的网页资料仍可以走 Grok 的 `web_search`，那不是这条工具的职责。

## 金融

TradingView Premium 是图表和预警的订阅，不是一份给第三方读账户的 API。

官方 [Broker Integration API](https://www.tradingview.com/broker-api-docs/) 的方向是券商把订单和持仓接口做出来，供 TradingView 调用。用户拿 Premium 账号不能反方向把图表、自选或持仓拉走。

预警能离开 TradingView 的官方方式是 webhook。[配置说明](https://www.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/) 写的是：

- 触发时向用户填写的 URL 发 HTTP POST，正文是预警消息。正文是合法 JSON 时，`Content-Type` 为 `application/json`。
- 只接受端口 80 和 443，不支持 IPv6。见[端口说明](https://www.tradingview.com/support/solutions/43000529314-i-cannot-send-webhook-to-a-url-with-a-port-number/)。
- 对方超过 3 秒没有处理完，请求被取消。
- 账号打开两步验证之后，webhook 才允许发送。
- 出口 IP 是 `52.89.214.238`、`34.212.75.30`、`54.218.53.128`、`52.32.178.7`。

iPhone 没有一个 TradingView 能访问的公网 443。预警要让 LOOI 说出来，中间得有一个收件地址：它在 3 秒内收下 POST，把消息存好，再由手机上的 App 来取。这是一个新的云端组件，要保管 webhook 密钥，还要处理重复投递。LOOI 只是念 TradingView 自己的系统通知时，不需要这个组件。本次不建收件地址。

行情改走 Yahoo Finance，也就是 yfinance 包住的那组接口。TradingView Premium 继续只作为看图和预警的账号，不作为 App 的数据源。

[yfinance](https://github.com/ranaroussi/yfinance) 是 Python 库，不是 Yahoo 的官方 API。Yahoo 自 2017 年停掉公开行情 API 后没有再发过开发者密钥。库的说明写明：数据供个人使用，库本身不隶属 Yahoo。它的 `WebSocket` 默认连 `wss://streamer.finance.yahoo.com/?version=2`，文档把这条流称作实时价格。历史 K 线走网站用的 chart 接口；1 分钟线大约只保留最近 7 天，日线有时会晚一个交易日才补上。页面上不少品种标着延迟，期权延迟更常见。所以这不是交易所授权的实时行情，接口也会在没有通知时改变。

手机里的 Alpine Linux 没有预装 Python。yfinance 还依赖 pandas。为了请求同一个地址而把这套解释器装进手机，成本高于收益。App 直接请求 chart 和上面的 WebSocket，失败时保留 HTTP 状态码和响应正文。Grok 只把用户说的名字换成代码，并解释取回的数字。

用登录后的 cookie 去调 TradingView 网站自己的接口，会跟着对方的私有路径一起失效。产品路径不采用它。

## 音乐

付费 Deezer 账号把整轨播放权留在 Deezer 自己的客户端里。REST 给出的是目录和用户数据。2026-10-27 更新的[开发者条款](https://developers.deezer.com/termsofuse)写明：

- 开发者访问要经过 Deezer 审核，用途限于申请里写明的私人、非商业用途。
- 录音只能通过 Deezer Widget 播放。条款第三节第 3 条。
- 不得用这些内容做点播流媒体服务。第三节第 5 条。
- 不得把任何 Content 用于人工智能或大模型，包括把 Content 当作输入。Content 在条款里包含文本、图像、音频和元数据。第三节第 8 条。
- 不得把内容另存成自己的数据库，也不得做本地副本。第三节第 4 条。

因此曲目、歌单、收藏和音频都不进入 Grok 的上下文，也不进训练。

[开发者指南](https://developers.deezer.com/guidelines) 的内容权限表把 API 的音频限制写成 30 秒试听；付费用户的完整点播写在插件一侧。同一页注明 API 除 30 秒试听外不提供音频流。Deezer 支持页面写明：付费账号通过 API 仍然只有 30 秒试听，整轨文件不从 API 给出，需要 SDK；原生 SDK 已经停止支持。iOS SDK 文档页现在要登录并接受条款才能打开，本次没有拿到一份现行的 SDK 播放说明。

2026-11-27 对未登录的 `GET https://api.deezer.com/track/3135556` 做了核对。曲目时长 226 秒，`preview` 是一条 `cdnt-preview.dzcdn.net` 的 MP3。下载后 `afinfo` 测得 29.99 秒、128 kbps、44100 Hz。付费订阅没有出现在这个响应里，响应里也没有整轨地址。

因此三件事要分开：

| 想听的内容 | 结果 |
| --- | --- |
| 整首歌在 Super-LOOI 里出声 | 做不到。官方 API 不给整轨，原生 SDK 已停止支持，条款禁止自建点播 |
| API 返回的 30 秒试听 | 文件存在，未登录就能下到。用自己的播放器播它，和条款「录音只能通过 Deezer Widget」冲突。这条不接 |
| 整首歌出声，播放器是 Deezer | 可以。Super-LOOI 打开 `deezer://`，出声的是 Deezer App，不是 LOOI 的播放队列 |

条款里的 Widget 是网页嵌入播放器，页面在 [widget.deezer.com](https://widget.deezer.com/)。开发者指南的平台表写明：原生 iPhone / iPad 应用不能用 Web Plugins，也不能用 JavaScript SDK。它不是一个藏在 LOOI 后面的后台音源。Deezer 主屏幕小组件是另一回事，点下去会打开 Deezer App。2023 年 Deezer 员工在社区里说明：API 只提供元数据，不再向个人开发者提供公开的曲目播放方式。

跳去 Deezer 再回到 Super-LOOI，听的仍然是 Deezer 自己的播放器：

- Super-LOOI 调用系统打开 `deezer://`。系统把 Deezer 调到前台并开始播放。Super-LOOI 不能把自己再调回前台。Deezer 的深链没有文档化的 `x-success` 回跳地址，所以回得来要靠用户切换 App。
- 用户切回来之后，Deezer 若仍占着系统的播放会话，音乐会继续。音频数据不到 Super-LOOI，进度、暂停和切歌也留在 Deezer。
- LOOI 开口时会把 `AVAudioSession` 设成 `PlayAndRecord` / `Playback` 并 `setActive`。`apps/nsh/src/audio/ios.rs` 里这次激活没有带 `mixWithOthers`。这一步会打断正在响的 Deezer。说完后 Deezer 会不会自己恢复，取决于 Deezer，本 App 控制不了。

打开 Deezer App 的长期用法是：

```text
deezer://www.deezer.com/track/{id}?autoplay=true
deezer://www.deezer.com/playlist/{id}?autoplay=true
```

这个格式来自 [Deezer 社区对快捷指令的讨论](https://en.deezercommunity.com/ideas/siri-shortcuts-13730) 和开发者在 Android intent 里的用法，不是本次从已登录的 SDK 页抄下来的。App 实现时先在真机上打开一条链接，确认当前 Deezer 版本仍接受它。

和条款相容的做法：用户说出歌名或贴上链接；App 在本机查到 id，调用系统打开上面的 URL；函数回执只有「已打开」或打开失败时的系统错误。查到的标题、专辑和预览地址留在 App 里，不写进回执。

## 复杂度

| 提议 | 用途 | 成本 | 判断 |
| --- | --- | --- | --- |
| `arxiv_search` | 按关键词取最多 5 条题录和摘要 | 一次 GET 加 Atom 解析，两次请求间隔至少 3 秒 | 学术的第一件工具。本次未写代码 |
| Yahoo chart 与 `wss://streamer.finance.yahoo.com` | 用户点名的行情，数据来源与 yfinance 相同 | 手机直接请求。不引入 Python、pandas、yfinance | 行情的第一件工具。本次未写代码 |
| 把 yfinance 装进手机 Linux | 与上一行相同的数据 | 要在 Alpine 里装 Python 和 pandas，只为再请求同一个地址 | 不装 |
| collections | 用户自己的 PDF | xAI 侧的文件和检索费用，外加上传入口 | 有稳定的一批文档再加 |
| TradingView webhook 收件地址 | LOOI 念出预警 | 新的公网服务、密钥、去重、手机来取 | 单独立项之前不做 |
| Deezer 打开动作 | 说出歌名后由 Deezer App 播放整首 | 一个客户端函数，加一次真机深链确认 | 回执保持「已打开」。不在本 App 播放 |
| 读另一个 App 的沙箱 | 想直接拿到图表或曲库 | 系统不提供这条路 | 不做 |
