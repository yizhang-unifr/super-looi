# YouTube Music Optional Plugin & Generic `MediaWebPlayerHost` Design Plan

## 1. Goals & Product Requirements

Replace external music-app deep-linking (which pushes Super LOOI into the background and interrupts the robot stage) with an **in-app background companion music player** built on **YouTube / YouTube Music**, delivered as an **optional plugin** (`apps/nsh/plugins/youtube-music`).

### Confirmed User Requirements
1. **In-App Background Playback (No App Switching)**: Music plays continuously inside Super LOOI while LOOI's face stage remains in the foreground.
2. **YouTube Premium Support**: Provide an in-app YouTube sign-in flow sharing `WKWebsiteDataStore.default()` cookies with the hidden player so YouTube Premium subscribers enjoy ad-free playback without any external server or dev-machine proxy.
3. **Pluginized Architecture**:
   - Host provides only a thin, generic native capability (`MediaWebPlayerHost` + `media.web_player` permission) with zero YouTube-specific business logic.
   - `apps/nsh/plugins/youtube-music` is an optional plugin (`category: "utilities"`) owning YouTube search, queue management, IFrame Player HTML/JS control, voice/text AI tools, and Settings/Stage UI.
4. **LOOI Stage Subtitle Display**: While music is playing (and voice is not displaying an active live transcript), LOOI's face-stage subtitle capsule displays `"正在播放… {song_title}"` / `"Now playing… {song_title}"`.
5. **Prevent Song Audio From Triggering Continuous ASR**:
   - When music starts playing, active continuous voice listening automatically transitions to **standby** (`standby` if wake-word is enabled, `idle` otherwise) so song vocals/lyrics never trigger false ASR turns.
   - If LOOI is currently speaking a confirmation (e.g., `"好的，正在为你播放《晴天》"`), standby transition is deferred until LOOI finishes speaking that reply.
6. **Wake Button + `"Hey LOOI"` Wake-Word & Volume Ducking**:
   - Show a dedicated **Wake button** (`唤醒` / `Wake`) on LOOI's face stage whenever music is playing and voice is in standby/idle.
   - Pressing **Wake** or saying **"Hey LOOI"** wakes voice listening and immediately **ducks** (lowers) music volume to ~15% (`DUCKED_VOLUME = 15`).
   - When voice returns to `standby` / `idle`, music volume smoothly restores to the user's configured target volume (default `85`).

---

## 2. Why Official YouTube IFrame Player in `WKWebView` (Not Direct Stream Extraction)

- **PO Token / BotGuard Reality (2025–2026)**: Direct audio-stream extraction (`youtubei.js`, `rustypipe`, etc.) hits `403 Forbidden` on YouTube GVS media URLs unless paired with a BotGuard PO Token generator (headless browser / companion server), which violates Super LOOI's **App Self-Hosting Boundary** and breaks frequently on iOS.
- **Official YouTube IFrame Player API in Hidden `WKWebView`**:
  - Runs 100% on-device inside iOS WebKit with standard `allowsInlineMediaPlayback = YES` and `mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone`.
  - Shares `WKWebsiteDataStore.defaultDataStore` cookies with the in-app YouTube login sheet → full YouTube Premium ad-free playback.
  - YouTube **search** (`https://www.youtube.com/youtubei/v1/search` with standard `WEB` client context) returns structured video metadata (`videoId`, `title`, `artist`, `durationText`) without requiring PO tokens or API keys.

---

## 3. Architecture & Module Boundaries

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Optional Plugin: apps/nsh/plugins/youtube-music                         │
│  ├── manifest.ts           (id: "youtube-music", media.web_player, ...) │
│  ├── runtime/search.ts     (YouTube InnerTube search + metadata parse)  │
│  ├── runtime/iframe-html.ts(YouTube IFrame Player API HTML + bridge JS) │
│  ├── runtime/index.ts      (Queue, ducking, play/control AI tools)      │
│  └── ui/                   (SettingsView: Premium login + controls)     │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ PluginMediaWebPlayerCapability
                                   │ (permission: "media.web_player")
┌──────────────────────────────────▼──────────────────────────────────────┐
│ Host Runtime: apps/nsh/runtime/media-web-player.ts & PluginController   │
│  ├── MediaWebPlayerBroker  (Single active lease, EffectScope cleanup)   │
│  ├── Presence Bridge       (Now Playing subtitle -> AppStore)           │
│  └── Voice Coordination    (yieldToMediaPlayback + audioFocus ducking)  │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ NativeMediaWebPlayerPort
┌──────────────────────────────────▼──────────────────────────────────────┐
│ Native Host Layer (Rust + iOS Objective-C)                              │
│  ├── apps/nsh/src/media_web_player.rs  (#[class] MediaWebPlayerHost)    │
│  ├── apps/nsh/native/ios/MediaWebPlayer.m (Hidden WKWebView + Login UI) │
│  └── apps/nsh/src/audio/ios.rs (AVAudioSessionCategoryOptionMixWithOthers)
└─────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Generic Host Interface (`PluginMediaWebPlayerCapability`)

Defined in `apps/nsh/runtime/plugins/contracts.ts` and gated behind `"media.web_player"` permission:

```ts
export interface MediaPlaybackPresence {
  readonly status: "playing" | "paused" | "buffering";
  readonly title: string;
  readonly artist?: string;
  readonly ducked?: boolean;
  readonly sourceLabel?: string;
}

export type MediaAudioFocus = "full" | "ducked";

export interface MediaWebPlayerEvent {
  readonly kind: "message" | "login_opened" | "login_closed" | "error";
  readonly payload?: Record<string, unknown>;
  readonly message?: string;
  readonly code?: string;
}

export interface PluginMediaWebPlayerCapability {
  supported(): boolean;
  loadHtml(html: string, baseUrl: string): Promise<void>;
  evalJs(script: string): Promise<void>;
  stop(): Promise<void>;
  openLogin(url: string, title?: string): Promise<void>;
  closeLogin(): Promise<void>;
  onEvent(listener: (event: MediaWebPlayerEvent) => void, scope?: EffectScope): Dispose;
  audioFocus(): MediaAudioFocus;
  onAudioFocusChange(listener: (focus: MediaAudioFocus) => void, scope?: EffectScope): Dispose;
  setPlaybackPresence(presence: MediaPlaybackPresence | null): void;
  requestVoiceStandby(): void;
}
```

### 3.2 iOS Native Layer (`MediaWebPlayer.m` + `media_web_player.rs` + `audio/ios.rs`)

1. **Hidden Persistent `WKWebView`** (`apps/nsh/native/ios/MediaWebPlayer.m`):
   - Configured with `WKWebsiteDataStore.defaultDataStore`, `allowsInlineMediaPlayback = YES`, `mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone`.
   - Attached as a `1x1` transparent non-interactive subview (`alpha = 0.01`, `userInteractionEnabled = NO`) in the active key window so iOS WebKit does not suspend media decoding.
   - Registers `WKScriptMessageHandler` named `looiMediaPlayer`; messages are serialized as JSON into a mutex-protected queue drained by `MediaWebPlayerBroker` (100ms polling while active).
2. **In-App Login Sheet (`openLogin`)**:
   - Presents a modal `UINavigationController` + `WKWebView` sharing `WKWebsiteDataStore.defaultDataStore`, with a `"Done"` button in the top bar.
   - Dismissing emits `{ kind: "login_closed" }` so the plugin can refresh/update its login status.
3. **iOS `AVAudioSession` Coexistence (`apps/nsh/src/audio/ios.rs`)**:
   - Add `AVAudioSessionCategoryOptionMixWithOthers` (`1usize`) to `setCategory` options:
     - `capture == true`: `1 | 4 | 8 = 13usize` (`MixWithOthers | AllowBluetooth | DefaultToSpeaker`)
     - `capture == false`: `1usize` (`MixWithOthers`)
   - Allows `WKWebView` media audio and Super LOOI's `AVAudioEngine` (KWS wake-word standby + voice sessions) to run concurrently without interrupting each other.

---

## 4. Playback, Standby, Wake & Ducking State Machine

| Event | Voice Phase | Audio Focus | Music Volume | Stage Subtitle & Wake Button |
| :--- | :--- | :--- | :--- | :--- |
| User asks via voice: `"放一首晴天"` | `speaking` (LOOI confirms) | `ducked` | `15%` | LOOI's spoken transcript |
| LOOI finishes confirmation reply | `speaking` → `standby` (auto via `pendingMediaStandby`) | `full` | `85%` (target) | `"正在播放… 晴天 - 周杰伦"` + **Wake (`唤醒`)** button |
| Music started via text / UI | `standby` or `idle` | `full` | `85%` (target) | `"正在播放… 晴天 - 周杰伦"` + **Wake (`唤醒`)** button |
| User taps **Wake** or says **"Hey LOOI"** | `connecting` → `listening` | `ducked` | `15%` | Live voice transcript (Wake button hides while active) |
| User says `"下一首"` / `"暂停"` / finishes chat | `standby` or `idle` | `full` | `85%` (or paused) | Updated `"正在播放… {next_title}"` + **Wake (`唤醒`)** button |
| Track ends (`ended` event from IFrame) | unchanged | unchanged | unchanged | Auto-advances queue; clears presence if queue empty |
| User stops music / disables plugin | unchanged | `full` | stopped | Restores normal subtitle / `WakeGuideBar` |

---

## 5. Plugin Tools & UI (`apps/nsh/plugins/youtube-music`)

### 5.1 AI Tools (Registered for both Voice & Task Agent)
- `play_youtube_music`:
  - Parameters: `query` (required string, e.g. `"周杰伦 晴天"` or `"lofi hip hop"`), `action` (`"play_now"` | `"enqueue"`, default `"play_now"`), `volume` (optional `0..100`).
  - Searches YouTube, resolves playable tracks, starts playback (or appends to queue), updates `setPlaybackPresence(...)`, and calls `requestVoiceStandby()` on `play_now`.
  - Returns structured track info (`videoId`, `title`, `artist`, `queueLength`) or transparent failure (`stage`, `code`, `reason`).
- `control_youtube_music`:
  - Parameters: `action` (`"pause"` | `"resume"` | `"next"` | `"previous"` | `"stop"` | `"set_volume"` | `"status"`), `volume` (optional `0..100` for `set_volume`).
  - Controls the active IFrame player, updates queue/presence, and calls `requestVoiceStandby()` on `resume` / `next` / `previous`.

### 5.2 Plugin Settings UI (`ui/SettingsView.tsx`)
- **YouTube Premium Login Card**: Opens `https://music.youtube.com` / Google login in the in-app `WKWebView` sheet (`openLogin`), with status indicator and re-login action.
- **Now Playing & Transport Controls**: Displays current track title/artist, Play/Pause, Previous, Next, Stop, volume slider, and quick search/play input for testing directly from Settings.
- **Up Next Queue**: Displays queued tracks with tap-to-play and clear queue.

### 5.3 LOOI Stage Subtitle & Wake Button (`app.tsx` + `MorphableStage.tsx`)
- When `store.mediaPlayback()` has `status === "playing"` (or `"buffering"`):
  - If voice is NOT actively displaying a live transcript (`!["listening", "speaking"].includes(voiceState.phase) || !voiceState.transcript`), LOOI's subtitle capsule shows `"正在播放… {title}"` / `"Now playing… {title}"`.
  - Alongside the subtitle capsule (when voice is NOT actively `connecting`/`listening`/`speaking`), render a landscape-friendly **Wake button** (`唤醒` / `Wake`, `testID="media-wake-button"`, min 44pt touch target) that invokes `onToggleVoice` (wakes LOOI and ducks music).

---

## 6. Error Transparency & Verification Plan

### Error Transparency
- `ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST` (`stage: "media.host"`): Non-iOS / headless host without native `MediaWebPlayerHost`.
- `ERR_YOUTUBE_SEARCH_HTTP` / `ERR_YOUTUBE_SEARCH_PARSE` / `ERR_YOUTUBE_NO_RESULTS` (`stage: "youtube.search"`): Preserves HTTP status and response reason.
- `ERR_YOUTUBE_IFRAME_ERROR` (`stage: "youtube.player"`): Preserves YouTube IFrame error codes (`2` invalid param, `5` HTML5 error, `100` not found, `101/150` embed restricted — auto-skips to next search candidate if available, otherwise surfaces exact code & reason).

### Verification
1. **Unit & Integration Tests** (`apps/nsh/tests/youtube-music-plugin.node.ts`):
   - YouTube InnerTube search JSON parsing + error transparency.
   - Queue management, `play_now` / `enqueue`, `next` / `previous`, auto-advance on `ended`.
   - Voice standby handoff (`requestVoiceStandby`) including deferred standby while `speaking`.
   - Audio focus ducking (`full` → `ducked` at 15% on wake → `full` restore on standby).
   - `plugin-release-pipeline.node.ts` updated for 16 optional plugins including `"youtube-music"`.
2. **Static & Build Checks**:
   - `oxlint`, `pnpm check:guards`, `pnpm check:arch`, `buildRuntime()`, `nsh.ts check`, `tsc` (runtime + UI), Rust `cargo test -p app_ui`.
3. **Independent Code Review**:
   - Read-only `research` subagent reviews full diff before PR.
4. **Physical iPhone 16 Pro Max Verification (Landscape)**:
   - Install & launch on connected iPhone (`00008140-000A55103CDB001C`), sign in to YouTube Premium, play a song via voice, verify background playback, `"正在播放… {title}"` subtitle, standby silence, Wake button + `"Hey LOOI"` ducking.
