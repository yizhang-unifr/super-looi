import { pcm16Rms } from "./voice/audio-pipeline.js";
import { nativeAudioFailure } from "./voice/failure.js";
import type { VoiceState } from "./voice/types.js";
import type { LocalTtsSpeakResult } from "./local-tts.js";

export const LOCAL_ASR_PACK_ID = "sense-voice-int8" as const;
export const LOCAL_ASR_SAMPLE_RATE = 16_000;
const DEFAULT_CAPTURE_POLL_MS = 30;
const DEFAULT_STANDBY_POLL_MS = 60;
const DEFAULT_PERMISSION_POLL_MS = 250;
const DEFAULT_DOWNLOAD_POLL_MS = 100;
const DEFAULT_IDLE_SLEEP_MS = 12_000;

export interface LocalAsrPackSpec {
  readonly id: typeof LOCAL_ASR_PACK_ID;
  readonly asrUrl: string;
  readonly asrSha256: string;
  readonly vadUrl: string;
  readonly vadSha256: string;
  readonly approxBytes: number;
}

export const LOCAL_ASR_PACK: LocalAsrPackSpec = Object.freeze({
  id: LOCAL_ASR_PACK_ID,
  asrUrl:
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
  asrSha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
  vadUrl:
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
  vadSha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
  approxBytes: 166_427_732,
});

export interface LocalAsrFailure {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
}

/** Matches `nsh-macros` `#[derive(JsObject)]` output for `LocalAsrHost`. */
export interface LocalAsrPackStatus {
  readonly id: string;
  readonly installed: boolean;
  readonly complete: boolean;
  readonly missingFiles: string[];
  readonly bytesOnDisk: number;
}

export interface LocalAsrDownloadStatus {
  readonly active: boolean;
  readonly packId: string;
  readonly stage: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly errorCode: string;
  readonly errorReason: string;
}

export interface LocalAsrOpResult {
  readonly ok: boolean;
  readonly failure?: LocalAsrFailure | null;
}

export interface LocalAsrModelStatus {
  readonly loaded: boolean;
  readonly vadReady: boolean;
  readonly recognizing: boolean;
  readonly packId: string;
}

export interface LocalAsrLoadResult {
  readonly ok: boolean;
  readonly packId: string;
  readonly vadReady: boolean;
  readonly failure?: LocalAsrFailure | null;
}

export interface LocalAsrVadPollResult {
  readonly ok: boolean;
  readonly speechDetected: boolean;
  readonly hasSegment: boolean;
  readonly bufferedSamples: number;
  readonly failure?: LocalAsrFailure | null;
}

export interface LocalAsrTranscribeResult {
  readonly ok: boolean;
  readonly text: string;
  readonly lang: string;
  readonly durationMs: number;
  readonly decodeMs: number;
  readonly rtf: number;
  readonly failure?: LocalAsrFailure | null;
}

export interface LocalAsrNativePort {
  supported(): boolean;
  storageDir(): string;
  packStatus(): LocalAsrPackStatus;
  downloadStatus(): LocalAsrDownloadStatus;
  cancelDownload(): void;
  installPack(
    asrUrl: string,
    asrSha256: string | null | undefined,
    vadUrl: string,
    vadSha256: string | null | undefined,
  ): Promise<LocalAsrOpResult>;
  removePack(): Promise<LocalAsrOpResult>;
  modelStatus(): LocalAsrModelStatus;
  loadModel(): Promise<LocalAsrLoadResult>;
  unloadModel(): Promise<LocalAsrModelStatus>;
  resetVad(): void;
  feedAudio(pcm16k: Uint8Array): LocalAsrVadPollResult;
  flushAndTranscribe(
    flush?: boolean | null,
    language?: string | null,
  ): Promise<LocalAsrTranscribeResult>;
}

export interface LocalCascadeAudioPort {
  requestPermission(): string;
  start(capture: boolean): void;
  beginWake(): number;
  startWake(ticket: number, resumeFocus?: boolean): Promise<boolean>;
  stop(): void;
  setCaptureMode(mode: string): void;
  playReadyCue(): void;
  setMuted(muted: boolean): void;
  clearPlayback(): void;
  drainCapture(): Array<{
    readonly pcm: Uint8Array;
    readonly timestampMs: number;
    readonly sampleRate: number;
  }>;
  status(): {
    readonly state: string;
    readonly permission: string;
    readonly capture?: boolean;
    readonly error: string;
    readonly errorCode?: string;
    readonly wakeFocus?: string;
    readonly queuedPlaybackMs: number;
    readonly captureMode: string;
    readonly wakeWord: string;
    readonly kwsReady: boolean;
  };
}

export interface LocalCascadeTtsPort {
  speak(text: string): Promise<LocalTtsSpeakResult>;
  stop(): void;
}

export interface LocalCascadeLlmPort {
  isConfigured(): boolean;
  sendTurn(text: string, signal: AbortSignal): Promise<{ readonly answer: string }>;
  cancelTurn?(): void;
}

export interface LocalAsrSnapshot {
  readonly supported: boolean;
  readonly storageDir: string;
  readonly pack: LocalAsrPackStatus;
  readonly download: LocalAsrDownloadStatus;
  readonly model: LocalAsrModelStatus;
  readonly lastLang: string;
  readonly lastDurationMs: number | null;
  readonly lastDecodeMs: number | null;
  readonly lastRtf: number | null;
  readonly error: LocalAsrFailure | null;
}

export interface LocalVoiceCascadeOptions {
  readonly asr: LocalAsrNativePort;
  readonly audio: LocalCascadeAudioPort;
  readonly tts: LocalCascadeTtsPort;
  readonly llm: LocalCascadeLlmPort;
  readonly wakeEnabled?: boolean;
  readonly canAutoStandby?: () => boolean;
  readonly onState?: (state: VoiceState) => void;
  readonly onAsrState?: (snapshot: LocalAsrSnapshot) => void;
  readonly onAudioLevel?: (level: number) => void;
  readonly onConversationActivity?: () => void;
  readonly onSessionEnd?: () => void;
  readonly capturePollMs?: number;
  readonly standbyPollMs?: number;
  readonly permissionPollMs?: number;
  readonly downloadPollMs?: number;
  readonly idleSleepMs?: number;
  readonly now?: () => number;
}

export function formatLocalVoiceFailure(failure: LocalAsrFailure): string {
  const code = failure.code.trim();
  const reason = failure.reason.trim();
  const stage = failure.stage.trim();
  const prefix = code ? `[${code}] ` : "";
  const suffix = stage ? ` (${stage})` : "";
  return `${prefix}${reason || code || "Unknown failure"}${suffix}`;
}

function failureFromUnknown(stage: string, defaultCode: string, error: unknown): LocalAsrFailure {
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    if (
      typeof obj.stage === "string" &&
      typeof obj.code === "string" &&
      typeof obj.reason === "string"
    ) {
      return { stage: obj.stage, code: obj.code, reason: obj.reason };
    }
  }

  let code = "";
  const details: string[] = [];
  const seen = new Set<unknown>();
  for (let current: unknown = error; current !== undefined && !seen.has(current); ) {
    seen.add(current);
    if (current && typeof current === "object") {
      const info = current as Record<string, unknown>;
      if (!code) {
        if (typeof info.code === "string" && info.code.trim()) {
          code = info.code.trim();
        } else if (typeof info.code === "number") {
          code = String(info.code);
        } else if (typeof info.statusCode === "number" || typeof info.status === "number") {
          code = String(info.statusCode ?? info.status);
        }
      }
      const message =
        current instanceof Error
          ? current.message
          : typeof info.message === "string"
            ? info.message
            : typeof info.reason === "string"
              ? info.reason
              : String(current);
      if (message) details.push(message);
      current = info.cause;
    } else {
      details.push(String(current));
      break;
    }
  }

  const finalCode = code || defaultCode;
  return {
    stage,
    code: finalCode,
    reason: details.length ? details.join("; caused by: ") : finalCode,
  };
}

/**
 * Coordinates the on-device voice cascade (`Hey LOOI` KWS -> Silero VAD + SenseVoice int8 ASR
 * -> configured text LLM -> `LocalTtsRuntime`) over the shared `VoiceAudio` channel without
 * requiring any cloud realtime voice credentials.
 */
export class LocalVoiceCascadeRuntime {
  private readonly asr: LocalAsrNativePort;
  private readonly audio: LocalCascadeAudioPort;
  private readonly tts: LocalCascadeTtsPort;
  private readonly llm: LocalCascadeLlmPort;
  private readonly canAutoStandby?: () => boolean;
  private readonly onState?: (state: VoiceState) => void;
  private readonly onAsrState?: (snapshot: LocalAsrSnapshot) => void;
  private readonly onAudioLevel?: (level: number) => void;
  private readonly onConversationActivity?: () => void;
  private readonly onSessionEnd?: () => void;
  private readonly capturePollMs: number;
  private readonly standbyPollMs: number;
  private readonly permissionPollMs: number;
  private readonly downloadPollMs: number;
  private readonly idleSleepMs: number;
  private readonly now: () => number;

  private state: VoiceState;
  private pack: LocalAsrPackStatus;
  private download: LocalAsrDownloadStatus;
  private model: LocalAsrModelStatus;
  private lastLang = "";
  private lastDurationMs: number | null = null;
  private lastDecodeMs: number | null = null;
  private lastRtf: number | null = null;
  private lastFailure: LocalAsrFailure | null = null;

  private sessionGeneration = 0;
  private turnGeneration = 0;
  private standbyGeneration = 0;
  private standbyPreparing?: number;
  private standbyTimer?: ReturnType<typeof setTimeout>;
  private captureTimer?: ReturnType<typeof setTimeout>;
  private downloadPollTimer?: ReturnType<typeof setInterval>;
  private activeDownloadCalls = 0;
  private activeTurnAbort?: AbortController;
  private inFlightTranscribe?: Promise<void>;
  private lastSpeechAt = 0;
  private processingTurn = false;
  private userMuted = false;
  private disposed = false;

  constructor(options: LocalVoiceCascadeOptions) {
    this.asr = options.asr;
    this.audio = options.audio;
    this.tts = options.tts;
    this.llm = options.llm;
    this.canAutoStandby = options.canAutoStandby;
    this.onState = options.onState;
    this.onAsrState = options.onAsrState;
    this.onAudioLevel = options.onAudioLevel;
    this.onConversationActivity = options.onConversationActivity;
    this.onSessionEnd = options.onSessionEnd;
    this.capturePollMs = Math.max(1, options.capturePollMs ?? DEFAULT_CAPTURE_POLL_MS);
    this.standbyPollMs = Math.max(1, options.standbyPollMs ?? DEFAULT_STANDBY_POLL_MS);
    this.permissionPollMs = Math.max(1, options.permissionPollMs ?? DEFAULT_PERMISSION_POLL_MS);
    this.downloadPollMs = Math.max(1, options.downloadPollMs ?? DEFAULT_DOWNLOAD_POLL_MS);
    this.idleSleepMs = Math.max(50, options.idleSleepMs ?? DEFAULT_IDLE_SLEEP_MS);
    this.now = options.now ?? (() => Date.now());

    this.state = {
      phase: "idle",
      muted: false,
      wakeEnabled: options.wakeEnabled ?? true,
      transcript: "",
      userTranscript: "",
      error: "",
    };
    this.pack = this.asr.packStatus();
    this.download = this.asr.downloadStatus();
    this.model = this.asr.modelStatus();
  }

  snapshot(): VoiceState {
    return { ...this.state };
  }

  asrSnapshot(): LocalAsrSnapshot {
    return {
      supported: this.asr.supported(),
      storageDir: this.asr.storageDir(),
      pack: {
        ...this.pack,
        missingFiles: [...this.pack.missingFiles],
      },
      download: { ...this.download },
      model: { ...this.model },
      lastLang: this.lastLang,
      lastDurationMs: this.lastDurationMs,
      lastDecodeMs: this.lastDecodeMs,
      lastRtf: this.lastRtf,
      error: this.lastFailure ? { ...this.lastFailure } : null,
    };
  }

  refreshAsr(): LocalAsrSnapshot {
    if (this.disposed) return this.asrSnapshot();
    this.pack = this.asr.packStatus();
    this.download = this.asr.downloadStatus();
    this.model = this.asr.modelStatus();
    this.emitAsr();
    return this.asrSnapshot();
  }

  isReadyForConversation(): boolean {
    if (this.disposed || !this.asr.supported()) return false;
    this.pack = this.asr.packStatus();
    return this.pack.installed && this.pack.complete && this.llm.isConfigured();
  }

  async installAsrPack(
    options: {
      asrUrl?: string;
      asrSha256?: string | null;
      vadUrl?: string;
      vadSha256?: string | null;
    } = {},
  ): Promise<LocalAsrOpResult> {
    if (this.disposed) {
      return {
        ok: false,
        failure: {
          stage: "local_asr.pack.download",
          code: "ERR_LOCAL_ASR_DISPOSED",
          reason: "LocalVoiceCascadeRuntime has been disposed",
        },
      };
    }

    const asrUrl = options.asrUrl?.trim() || LOCAL_ASR_PACK.asrUrl;
    const asrSha256 =
      options.asrSha256 !== undefined ? options.asrSha256 : LOCAL_ASR_PACK.asrSha256;
    const vadUrl = options.vadUrl?.trim() || LOCAL_ASR_PACK.vadUrl;
    const vadSha256 =
      options.vadSha256 !== undefined ? options.vadSha256 : LOCAL_ASR_PACK.vadSha256;

    this.lastFailure = null;
    this.activeDownloadCalls += 1;
    if (this.downloadPollTimer === undefined) {
      this.downloadPollTimer = setInterval(() => {
        if (this.disposed) return;
        this.pollDownloadStatus();
      }, this.downloadPollMs);
    }

    try {
      const opPromise = this.asr.installPack(asrUrl, asrSha256, vadUrl, vadSha256);
      this.pollDownloadStatus();
      const result = await opPromise;
      if (!this.disposed) {
        this.pack = this.asr.packStatus();
        this.download = this.asr.downloadStatus();
        this.model = this.asr.modelStatus();
        if (!result.ok && result.failure) {
          this.lastFailure = result.failure;
        } else if (result.ok) {
          this.lastFailure = null;
        }
        this.emitAsr();
      }
      return result;
    } catch (cause) {
      const failure = failureFromUnknown(
        "local_asr.pack.download",
        "ERR_LOCAL_ASR_DOWNLOAD_EXCEPTION",
        cause,
      );
      if (!this.disposed) {
        this.download = this.asr.downloadStatus();
        this.lastFailure = failure;
        this.emitAsr();
      }
      return { ok: false, failure };
    } finally {
      this.activeDownloadCalls = Math.max(0, this.activeDownloadCalls - 1);
      if (this.activeDownloadCalls === 0) {
        this.stopDownloadPoller();
      }
    }
  }

  cancelAsrDownload(): void {
    if (this.disposed) return;
    this.asr.cancelDownload();
    this.pollDownloadStatus();
  }

  async removeAsrPack(): Promise<LocalAsrOpResult> {
    if (this.disposed) {
      return {
        ok: false,
        failure: {
          stage: "local_asr.pack.remove",
          code: "ERR_LOCAL_ASR_DISPOSED",
          reason: "LocalVoiceCascadeRuntime has been disposed",
        },
      };
    }
    if (
      this.state.phase !== "idle" ||
      this.standbyPreparing !== undefined ||
      this.standbyTimer !== undefined
    ) {
      this.stop();
    }
    try {
      const result = await this.asr.removePack();
      if (!this.disposed) {
        this.pack = this.asr.packStatus();
        this.model = this.asr.modelStatus();
        if (!result.ok && result.failure) {
          this.lastFailure = result.failure;
        } else if (result.ok) {
          this.lastFailure = null;
        }
        this.emitAsr();
      }
      return result;
    } catch (cause) {
      const failure = failureFromUnknown(
        "local_asr.pack.remove",
        "ERR_LOCAL_ASR_REMOVE_EXCEPTION",
        cause,
      );
      if (!this.disposed) {
        this.pack = this.asr.packStatus();
        this.model = this.asr.modelStatus();
        this.lastFailure = failure;
        this.emitAsr();
      }
      return { ok: false, failure };
    }
  }

  async unloadAsrModel(): Promise<LocalAsrSnapshot> {
    if (this.disposed) return this.asrSnapshot();
    if (
      this.state.phase === "connecting" ||
      this.state.phase === "listening" ||
      this.state.phase === "speaking"
    ) {
      this.stop();
    }
    await this.asr.unloadModel();
    if (!this.disposed) {
      this.model = this.asr.modelStatus();
      this.emitAsr();
    }
    return this.asrSnapshot();
  }

  setWakeEnabled(enabled: boolean, options: { autoStandby?: boolean } = {}): void {
    if (this.disposed) return;
    this.publish({ wakeEnabled: enabled });
    if (
      enabled &&
      options.autoStandby !== false &&
      ["idle", "error", "permission"].includes(this.state.phase) &&
      this.isReadyForConversation()
    ) {
      void this.enterStandby();
    }
    if (!enabled) {
      this.stopStandby();
      if (this.state.phase === "error" && !this.state.error) {
        this.publish({ phase: "idle" });
      }
    }
  }

  async enterStandby(): Promise<void> {
    if (
      this.disposed ||
      this.canAutoStandby?.() === false ||
      !this.state.wakeEnabled ||
      !this.isReadyForConversation()
    ) {
      return;
    }
    if (this.state.phase === "standby" || this.standbyPreparing !== undefined) return;
    if (["connecting", "listening", "speaking"].includes(this.state.phase)) return;

    const initial = this.audio.status();
    if (initial.errorCode === "AUDIOFOCUS_LOSS") {
      this.failStandby("local_voice.wake.focus", nativeAudioFailure(initial));
      return;
    }

    const permission = initial.permission;
    if (permission !== "granted") {
      let result = permission;
      if (["undetermined", "cancelled"].includes(permission) && this.state.phase !== "permission") {
        try {
          result = this.audio.requestPermission();
        } catch (cause) {
          this.clearStandbyTimer();
          this.failStandby("local_voice.permission", cause);
          return;
        }
      }
      if (result !== "granted") {
        if (result !== "undetermined") {
          this.clearStandbyTimer();
          this.audio.stop();
          const failure: LocalAsrFailure = {
            stage: "local_voice.permission",
            code:
              result === "cancelled"
                ? "ERR_LOCAL_VOICE_PERMISSION_CANCELLED"
                : "ERR_LOCAL_VOICE_PERMISSION_DENIED",
            reason:
              result === "cancelled"
                ? "Microphone permission request was cancelled"
                : `Microphone access unavailable (permission=${result})`,
          };
          this.recordFailure(failure);
          this.publish({
            phase: "error",
            error:
              result === "cancelled"
                ? "@looi:runtimeMicrophoneRequestCancelledEnableVoiceWakeupAgain"
                : "@looi:runtimeMicrophoneAccessUnavailableEnableItInSystemSettings",
          });
          return;
        }
        this.publish({
          phase: "permission",
          error: "@looi:runtimeAllowMicrophoneAccess",
        });
        const generation = ++this.standbyGeneration;
        this.clearStandbyTimer();
        this.standbyTimer = setTimeout(() => {
          this.standbyTimer = undefined;
          if (this.isStandbyGeneration(generation) && this.state.wakeEnabled) {
            void this.enterStandby();
          }
        }, this.permissionPollMs);
        return;
      }
    }

    if (initial.wakeFocus === "waiting") {
      this.waitForAudioFocus();
      return;
    }

    const generation = ++this.standbyGeneration;
    this.standbyPreparing = generation;
    try {
      const resumeFocus = initial.wakeFocus === "ready";
      const started = await this.audio.startWake(this.audio.beginWake(), resumeFocus);
      if (!this.isStandbyGeneration(generation)) return;
      const status = this.audio.status();
      if (!started) {
        if (status.wakeFocus) {
          this.waitForAudioFocus();
        } else if (resumeFocus) {
          this.failStandby("local_voice.wake.focus", nativeAudioFailure(status));
        } else if (status.state === "running") {
          this.audio.stop();
        }
        return;
      }
      if (status.wakeFocus) {
        this.failStandby("local_voice.wake.capture", nativeAudioFailure(status), true);
        this.waitForAudioFocus();
        return;
      }
      if (status.state !== "running" || status.captureMode !== "kws" || !status.kwsReady) {
        throw nativeAudioFailure(status);
      }
      this.clearStandbyTimer();
      this.standbyPreparing = undefined;
      this.publish({
        phase: "standby",
        muted: false,
        purpose: undefined,
        error: "",
      });
      this.pollStandby(generation);
    } catch (error) {
      if (!this.isStandbyGeneration(generation)) return;
      const status = this.audio.status();
      const detail = error instanceof Error ? error.message : String(error);
      const cause =
        status.errorCode && status.error && detail.includes(status.error)
          ? nativeAudioFailure(status)
          : error;
      this.failStandby("local_voice.wake.start", cause);
    } finally {
      if (this.standbyPreparing === generation) {
        this.standbyPreparing = undefined;
      }
    }
  }

  async start(_options: { fromWakeWord?: boolean } = {}): Promise<void> {
    if (this.disposed) {
      throw new Error("LocalVoiceCascadeRuntime has been disposed");
    }
    if (["connecting", "listening", "speaking"].includes(this.state.phase)) {
      return;
    }

    const prereqFailure = this.checkPrerequisites();
    if (prereqFailure) {
      this.recordFailure(prereqFailure);
      const hadStandby =
        this.state.phase === "standby" ||
        this.state.phase === "permission" ||
        this.standbyPreparing !== undefined ||
        this.standbyTimer !== undefined;
      if (hadStandby) {
        this.stop(formatLocalVoiceFailure(prereqFailure));
      } else {
        this.publish({
          phase: "error",
          muted: false,
          purpose: undefined,
          error: formatLocalVoiceFailure(prereqFailure),
        });
      }
      return;
    }

    const fromActiveStandby =
      this.state.phase === "standby" && this.standbyPreparing === undefined;
    ++this.standbyGeneration;
    this.standbyPreparing = undefined;
    this.clearStandbyTimer();

    // Stop any shared TTS playback (e.g. reply readback or preview) so it cannot enqueue
    // over conversation audio or release VoiceAudio underneath the active session.
    this.tts.stop();
    this.audio.clearPlayback();

    // When not transitioning directly from live KWS standby (including when startWake() is
    // still loading off-thread), stop VoiceAudio so Rust increments wake_generation and cancels
    // any in-flight startWake() before conversation capture begins.
    if (!fromActiveStandby) {
      this.audio.stop();
    }

    if (this.audio.status().permission !== "granted") {
      let permission: string;
      try {
        permission = this.audio.requestPermission();
      } catch (cause) {
        this.failSession(
          failureFromUnknown("local_voice.permission", "ERR_LOCAL_VOICE_PERMISSION_FAILED", cause),
        );
        return;
      }
      if (permission !== "granted") {
        this.publish({
          phase: "permission",
          error: "@looi:runtimeAllowMicrophoneAccessThenTapLiveAgainIf",
        });
        return;
      }
    }

    const sessionGen = ++this.sessionGeneration;
    this.turnGeneration += 1;
    this.processingTurn = false;
    this.userMuted = false;
    this.lastFailure = null;
    this.emitAsr();

    this.publish({
      phase: "connecting",
      muted: false,
      purpose: "conversation",
      userTranscript: "",
      transcript: "",
      error: "",
    });

    this.model = this.asr.modelStatus();
    if (!this.model.loaded || !this.model.vadReady) {
      let loadRes: LocalAsrLoadResult;
      try {
        loadRes = await this.asr.loadModel();
      } catch (cause) {
        if (!this.isSessionGeneration(sessionGen)) return;
        this.failSession(
          failureFromUnknown("local_asr.load", "ERR_LOCAL_ASR_LOAD_EXCEPTION", cause),
        );
        return;
      }
      if (!this.isSessionGeneration(sessionGen)) return;
      this.model = this.asr.modelStatus();
      this.emitAsr();
      if (!loadRes.ok || !loadRes.vadReady) {
        this.failSession(
          loadRes.failure ?? {
            stage: "local_asr.load",
            code: "ERR_LOCAL_ASR_ENGINE_INIT",
            reason: "Failed to initialize local SenseVoice ASR and Silero VAD",
          },
        );
        return;
      }
    }

    if (!this.isSessionGeneration(sessionGen)) return;

    try {
      this.audio.setCaptureMode("conversation");
      this.audio.setMuted(false);
      this.audio.drainCapture();
      this.audio.playReadyCue();
      this.asr.resetVad();
    } catch (cause) {
      if (!this.isSessionGeneration(sessionGen)) return;
      this.failSession(
        failureFromUnknown("local_voice.audio.start", "ERR_LOCAL_VOICE_AUDIO_START", cause),
      );
      return;
    }

    this.lastSpeechAt = this.now();
    this.publish({
      phase: "listening",
      muted: false,
      purpose: "conversation",
      error: "",
    });
    this.scheduleCaptureTick(sessionGen, this.turnGeneration);
  }

  mute(value: boolean): void {
    if (this.disposed) return;
    if (!["listening", "speaking"].includes(this.state.phase)) return;
    const next = Boolean(value);
    if (next === this.userMuted) return;
    this.userMuted = next;
    if (!this.processingTurn && this.state.phase === "listening") {
      this.audio.setMuted(this.userMuted);
      if (this.userMuted) {
        this.audio.drainCapture();
        this.onAudioLevel?.(0);
      } else {
        this.asr.resetVad();
        this.lastSpeechAt = this.now();
      }
    }
    this.publish({ muted: this.userMuted });
  }

  /**
   * Immediately interrupts active ASR/LLM/TTS work without tearing down the conversation session,
   * returning to `listening` so the user can speak a new turn right away.
   */
  interrupt(): void {
    if (this.disposed) return;
    if (this.state.phase === "connecting") {
      this.endSession();
      return;
    }
    if (this.state.phase !== "listening" && this.state.phase !== "speaking") {
      return;
    }

    const sessionGen = this.sessionGeneration;
    const nextTurnGen = ++this.turnGeneration;
    this.processingTurn = false;
    this.clearCaptureTimer();
    this.abortActiveTurn();
    this.tts.stop();
    this.audio.clearPlayback();
    this.onAudioLevel?.(0);

    const pendingTranscribe = this.inFlightTranscribe;
    if (pendingTranscribe) {
      // Wait for the non-cancellable Rust SenseVoice decode to release `engine` & finish
      // `vad.take_segment()` before resetting VAD and resuming capture, preventing
      // ERR_LOCAL_ASR_BUSY or losing new speech frames.
      this.publish({
        phase: "listening",
        muted: this.userMuted,
        error: "",
      });
      void pendingTranscribe.finally(() => {
        if (!this.isTurnGeneration(sessionGen, nextTurnGen)) return;
        this.resumeListening(sessionGen, nextTurnGen);
      });
      return;
    }

    this.resumeListening(sessionGen, nextTurnGen);
  }

  endSession(preserveError = ""): void {
    ++this.sessionGeneration;
    ++this.turnGeneration;
    ++this.standbyGeneration;
    this.standbyPreparing = undefined;
    this.processingTurn = false;
    this.userMuted = false;
    this.clearStandbyTimer();
    this.clearCaptureTimer();
    this.abortActiveTurn();
    this.tts.stop();
    this.audio.clearPlayback();
    this.onAudioLevel?.(0);

    const canResumeWake =
      !preserveError &&
      this.state.wakeEnabled &&
      !this.disposed &&
      this.canAutoStandby?.() !== false &&
      this.isReadyForConversation();

    if (canResumeWake) {
      this.onSessionEnd?.();
      this.publish({
        phase: "idle",
        muted: false,
        purpose: undefined,
        error: "",
      });
      if (
        !this.disposed &&
        this.state.wakeEnabled &&
        this.canAutoStandby?.() !== false &&
        this.isReadyForConversation()
      ) {
        void this.enterStandby();
      } else {
        this.audio.stop();
      }
    } else {
      this.stop(preserveError);
    }
  }

  /** Cancel pending or active local wake standby without ending a live conversation. */
  stopStandby(): void {
    if (
      this.standbyPreparing !== undefined ||
      this.standbyTimer !== undefined ||
      this.state.phase === "standby" ||
      this.state.phase === "permission"
    ) {
      this.stop();
    }
  }

  stop(error = ""): void {
    ++this.sessionGeneration;
    ++this.turnGeneration;
    ++this.standbyGeneration;
    this.standbyPreparing = undefined;
    this.processingTurn = false;
    this.userMuted = false;
    this.clearStandbyTimer();
    this.clearCaptureTimer();
    this.abortActiveTurn();
    this.tts.stop();
    this.audio.stop();
    this.onAudioLevel?.(0);
    this.onSessionEnd?.();
    this.publish({
      phase: error ? "error" : "idle",
      muted: false,
      purpose: undefined,
      error,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.stopDownloadPoller();
    this.asr.cancelDownload();
    this.stop();
  }

  private checkPrerequisites(): LocalAsrFailure | null {
    if (!this.asr.supported()) {
      return {
        stage: "local_asr.host",
        code: "ERR_LOCAL_ASR_UNSUPPORTED_HOST",
        reason: "Local offline ASR/VAD via sherpa-onnx is currently supported on iOS hosts only",
      };
    }
    this.pack = this.asr.packStatus();
    if (!this.pack.installed) {
      return {
        stage: "local_asr.pack.resolve",
        code: "ERR_LOCAL_ASR_PACK_NOT_INSTALLED",
        reason: `Local ASR pack '${LOCAL_ASR_PACK_ID}' is not installed`,
      };
    }
    if (!this.pack.complete) {
      return {
        stage: "local_asr.pack.resolve",
        code: "ERR_LOCAL_ASR_PACK_INCOMPLETE",
        reason: `Local ASR pack '${LOCAL_ASR_PACK_ID}' is missing files: ${this.pack.missingFiles.join(", ")}`,
      };
    }
    if (!this.llm.isConfigured()) {
      return {
        stage: "local_voice.llm",
        code: "ERR_LOCAL_VOICE_LLM_UNCONFIGURED",
        reason: "No text LLM provider is configured for local voice",
      };
    }
    return null;
  }

  private scheduleCaptureTick(sessionGen: number, turnGen: number): void {
    this.clearCaptureTimer();
    this.captureTimer = setTimeout(() => {
      this.captureTimer = undefined;
      this.pollCapture(sessionGen, turnGen);
    }, this.capturePollMs);
  }

  private pollCapture(sessionGen: number, turnGen: number): void {
    if (
      !this.isTurnGeneration(sessionGen, turnGen) ||
      this.processingTurn ||
      this.state.phase !== "listening"
    ) {
      return;
    }

    const status = this.audio.status();
    if (
      status.state !== "running" ||
      status.captureMode !== "conversation" ||
      status.capture === false
    ) {
      if (status.errorCode === "ACTIVITY_PAUSED") {
        this.stop();
        return;
      }
      this.failSession(
        failureFromUnknown(
          "local_voice.audio.capture",
          status.errorCode || "ERR_LOCAL_VOICE_AUDIO_STOPPED",
          nativeAudioFailure(status),
        ),
      );
      return;
    }

    let packets: Array<{
      readonly pcm: Uint8Array;
      readonly timestampMs: number;
      readonly sampleRate: number;
    }>;
    try {
      packets = this.audio.drainCapture();
    } catch (cause) {
      this.failSession(
        failureFromUnknown("local_voice.audio.capture", "ERR_LOCAL_VOICE_CAPTURE_DRAIN", cause),
      );
      return;
    }

    if (this.userMuted) {
      this.onAudioLevel?.(0);
      this.lastSpeechAt = this.now();
      this.scheduleCaptureTick(sessionGen, turnGen);
      return;
    }

    let peakLevel = 0;
    let speechDetected = false;
    let hasSegment = false;

    for (const packet of packets) {
      if (packet.sampleRate !== LOCAL_ASR_SAMPLE_RATE || packet.pcm.byteLength === 0) {
        continue;
      }
      peakLevel = Math.max(peakLevel, pcm16Rms(packet.pcm));
      const poll = this.asr.feedAudio(packet.pcm);
      if (!poll.ok) {
        this.failSession(
          poll.failure ?? {
            stage: "local_asr.vad",
            code: "ERR_LOCAL_ASR_VAD_FAILED",
            reason: "Silero VAD failed while consuming audio frames",
          },
        );
        return;
      }
      if (poll.speechDetected) speechDetected = true;
      if (poll.hasSegment) hasSegment = true;
    }

    this.onAudioLevel?.(peakLevel);
    if (speechDetected || hasSegment) {
      this.lastSpeechAt = this.now();
    }

    if (hasSegment) {
      void this.runCapturedTurn(sessionGen, turnGen);
      return;
    }

    if (!speechDetected && this.now() - this.lastSpeechAt >= this.idleSleepMs) {
      this.endSession();
      return;
    }

    this.scheduleCaptureTick(sessionGen, turnGen);
  }

  private async runCapturedTurn(sessionGen: number, turnGen: number): Promise<void> {
    if (!this.isTurnGeneration(sessionGen, turnGen) || this.processingTurn) return;
    this.processingTurn = true;
    this.clearCaptureTimer();
    this.onAudioLevel?.(0);

    // Mute microphone during ASR + LLM + TTS so speaker output never feeds back into VAD.
    try {
      this.audio.setMuted(true);
      this.audio.drainCapture();
    } catch (cause) {
      this.failSession(
        failureFromUnknown("local_voice.audio.mute", "ERR_LOCAL_VOICE_AUDIO_MUTE", cause),
      );
      return;
    }

    if (this.inFlightTranscribe) {
      await this.inFlightTranscribe;
      if (!this.isTurnGeneration(sessionGen, turnGen)) return;
    }

    let transcribeRes: LocalAsrTranscribeResult;
    let settleInFlight!: () => void;
    const tracker = new Promise<void>((resolve) => {
      settleInFlight = resolve;
    });
    this.inFlightTranscribe = tracker;
    try {
      transcribeRes = await this.asr.flushAndTranscribe(false, null);
    } catch (cause) {
      if (this.inFlightTranscribe === tracker) this.inFlightTranscribe = undefined;
      settleInFlight();
      if (!this.isTurnGeneration(sessionGen, turnGen)) return;
      this.failSession(
        failureFromUnknown("local_asr.transcribe", "ERR_LOCAL_ASR_TRANSCRIBE_EXCEPTION", cause),
      );
      return;
    } finally {
      if (this.inFlightTranscribe === tracker) this.inFlightTranscribe = undefined;
      settleInFlight();
    }

    if (!this.isTurnGeneration(sessionGen, turnGen)) return;
    this.model = this.asr.modelStatus();

    if (!transcribeRes.ok) {
      this.failSession(
        transcribeRes.failure ?? {
          stage: "local_asr.transcribe",
          code: "ERR_LOCAL_ASR_TRANSCRIBE_FAILED",
          reason: "SenseVoice transcription failed",
        },
      );
      return;
    }

    this.lastLang = transcribeRes.lang;
    this.lastDurationMs = transcribeRes.durationMs;
    this.lastDecodeMs = transcribeRes.decodeMs;
    this.lastRtf = transcribeRes.rtf;
    this.emitAsr();

    const userText = transcribeRes.text.trim();
    if (!userText) {
      this.resumeListening(sessionGen, turnGen);
      return;
    }

    this.onConversationActivity?.();
    this.publish({
      userTranscript: userText,
      transcript: "",
      error: "",
    });

    const controller = new AbortController();
    this.activeTurnAbort = controller;

    let replyText = "";
    try {
      const turnResult = await this.llm.sendTurn(userText, controller.signal);
      replyText = turnResult.answer.trim();
    } catch (cause) {
      if (!this.isTurnGeneration(sessionGen, turnGen) || controller.signal.aborted) return;
      this.failSession(
        failureFromUnknown("local_voice.llm", "ERR_LOCAL_VOICE_LLM_FAILED", cause),
      );
      return;
    } finally {
      if (this.activeTurnAbort === controller) {
        this.activeTurnAbort = undefined;
      }
    }

    if (!this.isTurnGeneration(sessionGen, turnGen)) return;

    this.publish({
      transcript: replyText,
      error: "",
    });

    if (replyText) {
      this.publish({
        phase: "speaking",
        transcript: replyText,
        error: "",
      });

      let speakRes: LocalTtsSpeakResult;
      try {
        speakRes = await this.tts.speak(replyText);
      } catch (cause) {
        if (!this.isTurnGeneration(sessionGen, turnGen)) return;
        this.failSession(
          failureFromUnknown("local_voice.tts", "ERR_LOCAL_VOICE_TTS_EXCEPTION", cause),
        );
        return;
      }

      if (!this.isTurnGeneration(sessionGen, turnGen)) return;
      if (speakRes.cancelled) {
        // Shared LocalTtsRuntime was stopped or preempted externally while this turn was still
        // active; recover to listening instead of stranding the state machine in "speaking".
        this.resumeListening(sessionGen, turnGen);
        return;
      }
      if (!speakRes.completed) {
        this.failSession(
          speakRes.failure ?? {
            stage: "local_voice.tts",
            code: "ERR_LOCAL_VOICE_TTS_FAILED",
            reason: "Local TTS playback did not complete",
          },
        );
        return;
      }
    }

    if (!this.isTurnGeneration(sessionGen, turnGen)) return;
    this.resumeListening(sessionGen, turnGen);
  }

  private resumeListening(sessionGen: number, turnGen: number): void {
    if (!this.isTurnGeneration(sessionGen, turnGen)) return;
    this.processingTurn = false;
    try {
      const status = this.audio.status();
      if (
        status.state !== "running" ||
        status.captureMode !== "conversation" ||
        status.capture === false
      ) {
        this.audio.setCaptureMode("conversation");
      }
      this.audio.setMuted(this.userMuted);
      this.audio.drainCapture();
      this.asr.resetVad();
    } catch (cause) {
      this.failSession(
        failureFromUnknown("local_voice.audio.resume", "ERR_LOCAL_VOICE_AUDIO_RESUME", cause),
      );
      return;
    }
    this.lastSpeechAt = this.now();
    this.publish({
      phase: "listening",
      muted: this.userMuted,
      error: "",
    });
    this.scheduleCaptureTick(sessionGen, turnGen);
  }

  private pollStandby(generation: number): void {
    if (!this.isStandbyGeneration(generation) || this.state.phase !== "standby") {
      return;
    }
    const status = this.audio.status();
    if (status.state !== "running" || status.captureMode !== "kws" || !status.kwsReady) {
      if (status.errorCode === "ACTIVITY_PAUSED") {
        this.stop();
        return;
      }
      this.failStandby(
        "local_voice.wake.capture",
        nativeAudioFailure(status),
        Boolean(status.wakeFocus),
      );
      if (status.wakeFocus) void this.enterStandby();
      return;
    }
    if (status.wakeWord) {
      void this.start({ fromWakeWord: true });
      return;
    }
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      this.pollStandby(generation);
    }, this.standbyPollMs);
  }

  private waitForAudioFocus(): void {
    const generation = ++this.standbyGeneration;
    this.clearStandbyTimer();
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      if (
        !this.isStandbyGeneration(generation) ||
        !this.state.wakeEnabled ||
        this.canAutoStandby?.() === false
      ) {
        return;
      }
      const status = this.audio.status();
      if (status.wakeFocus) void this.enterStandby();
      else if (status.errorCode === "ACTIVITY_PAUSED") this.stop();
      else this.failStandby("local_voice.wake.focus", nativeAudioFailure(status));
    }, this.permissionPollMs);
  }

  private failStandby(stage: string, cause: unknown, recovering = false): void {
    const failure = failureFromUnknown(stage, "ERR_LOCAL_VOICE_WAKE_FAILED", cause);
    this.recordFailure(failure);
    if (!recovering) {
      this.audio.stop();
    }
    this.publish({
      phase: "error",
      muted: false,
      purpose: undefined,
      error: formatLocalVoiceFailure(failure),
    });
  }

  private failSession(failure: LocalAsrFailure): void {
    this.recordFailure(failure);
    this.stop(formatLocalVoiceFailure(failure));
  }

  private recordFailure(failure: LocalAsrFailure): void {
    this.lastFailure = failure;
    this.emitAsr();
  }

  private abortActiveTurn(): void {
    if (this.activeTurnAbort) {
      const controller = this.activeTurnAbort;
      this.activeTurnAbort = undefined;
      controller.abort();
      try {
        this.llm.cancelTurn?.();
      } catch {
        // Isolate external cancel errors during teardown/interrupt.
      }
    }
  }

  private pollDownloadStatus(): void {
    const next = this.asr.downloadStatus();
    if (
      next.active !== this.download.active ||
      next.packId !== this.download.packId ||
      next.stage !== this.download.stage ||
      next.downloadedBytes !== this.download.downloadedBytes ||
      next.totalBytes !== this.download.totalBytes ||
      next.errorCode !== this.download.errorCode ||
      next.errorReason !== this.download.errorReason
    ) {
      this.download = next;
      this.emitAsr();
    }
  }

  private stopDownloadPoller(): void {
    if (this.downloadPollTimer !== undefined) {
      clearInterval(this.downloadPollTimer);
      this.downloadPollTimer = undefined;
    }
  }

  private clearStandbyTimer(): void {
    if (this.standbyTimer !== undefined) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = undefined;
    }
  }

  private clearCaptureTimer(): void {
    if (this.captureTimer !== undefined) {
      clearTimeout(this.captureTimer);
      this.captureTimer = undefined;
    }
  }

  private isStandbyGeneration(generation: number): boolean {
    return !this.disposed && generation === this.standbyGeneration;
  }

  private isSessionGeneration(generation: number): boolean {
    return !this.disposed && generation === this.sessionGeneration;
  }

  private isTurnGeneration(sessionGen: number, turnGen: number): boolean {
    return (
      !this.disposed &&
      sessionGen === this.sessionGeneration &&
      turnGen === this.turnGeneration
    );
  }

  private publish(patch: Partial<VoiceState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.onState?.(this.snapshot());
  }

  private emitAsr(): void {
    if (this.disposed) return;
    this.onAsrState?.(this.asrSnapshot());
  }
}
