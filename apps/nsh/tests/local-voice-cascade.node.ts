import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_ASR_PACK,
  LOCAL_ASR_PACK_ID,
  LOCAL_ASR_SAMPLE_RATE,
  LocalVoiceCascadeRuntime,
  formatLocalVoiceFailure,
  type LocalAsrDownloadStatus,
  type LocalAsrLoadResult,
  type LocalAsrModelStatus,
  type LocalAsrNativePort,
  type LocalAsrOpResult,
  type LocalAsrPackStatus,
  type LocalAsrSnapshot,
  type LocalAsrTranscribeResult,
  type LocalAsrVadPollResult,
  type LocalCascadeAudioPort,
  type LocalCascadeLlmPort,
  type LocalCascadeTtsPort,
} from "../runtime/local-voice-cascade.ts";
import type { LocalTtsSpeakResult } from "../runtime/local-tts.ts";
import type { VoiceState } from "../runtime/voice/types.ts";

function makePcmFrame(amplitude = 8000, samples = 320): Uint8Array {
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true);
  }
  return bytes;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 1_500,
  stepMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs} ms`);
}

function createFakeAudio(options: {
  permission?: string;
  requestResult?: string;
  kwsReady?: boolean;
} = {}) {
  let state = "idle";
  let permission = options.permission ?? "granted";
  let captureMode = "conversation";
  let muted = false;
  let wakeWord = "";
  let kwsReady = options.kwsReady ?? true;
  let error = "";
  let errorCode = "";
  let wakeFocus = "";
  let wakeTicket = 0;
  const captureQueue: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  const events: string[] = [];

  const port: LocalCascadeAudioPort = {
    requestPermission() {
      events.push("requestPermission");
      if (options.requestResult !== undefined) {
        permission = options.requestResult;
      }
      return permission;
    },
    start(capture: boolean) {
      events.push(`start:${capture}`);
      state = "running";
      error = "";
      errorCode = "";
    },
    beginWake() {
      wakeTicket += 1;
      events.push(`beginWake:${wakeTicket}`);
      return wakeTicket;
    },
    async startWake(ticket: number, resumeFocus = false) {
      events.push(`startWake:${ticket}:${resumeFocus}`);
      if (ticket !== wakeTicket) return false;
      state = "running";
      captureMode = "kws";
      muted = false;
      wakeWord = "";
      return true;
    },
    stop() {
      events.push("stop");
      state = "idle";
      muted = false;
      wakeWord = "";
      captureQueue.length = 0;
    },
    setCaptureMode(mode: string) {
      events.push(`setCaptureMode:${mode}`);
      state = "running";
      captureMode = mode;
      muted = false;
      wakeWord = "";
      captureQueue.length = 0;
    },
    playReadyCue() {
      events.push("playReadyCue");
    },
    setMuted(value: boolean) {
      events.push(`setMuted:${value}`);
      muted = value;
      if (muted) captureQueue.length = 0;
    },
    clearPlayback() {
      events.push("clearPlayback");
    },
    drainCapture() {
      return captureQueue.splice(0);
    },
    status() {
      return {
        state,
        permission,
        error,
        errorCode,
        wakeFocus,
        queuedPlaybackMs: 0,
        captureMode,
        wakeWord,
        kwsReady,
      };
    },
  };

  return {
    port,
    events,
    isMuted: () => muted,
    state: () => state,
    captureMode: () => captureMode,
    setPermission(next: string) {
      permission = next;
    },
    triggerWakeWord(word = "Hey LOOI") {
      wakeWord = word;
    },
    pushCapture(pcm: Uint8Array, sampleRate = LOCAL_ASR_SAMPLE_RATE) {
      if (!muted && state === "running" && captureMode === "conversation") {
        captureQueue.push({ pcm, timestampMs: Date.now(), sampleRate });
      }
    },
    setError(code: string, message: string, nextState = "error") {
      errorCode = code;
      error = message;
      state = nextState;
    },
    setKwsReady(next: boolean) {
      kwsReady = next;
    },
    setWakeFocus(next: string) {
      wakeFocus = next;
    },
  };
}

function createFakeAsr(options: {
  supported?: boolean;
  installed?: boolean;
  complete?: boolean;
  missingFiles?: string[];
  loadHandler?: () => Promise<LocalAsrLoadResult>;
  vadHandler?: (pcm: Uint8Array, callIndex: number) => LocalAsrVadPollResult;
  transcribeHandler?: (
    flush: boolean | null | undefined,
    language: string | null | undefined,
    callIndex: number,
  ) => Promise<LocalAsrTranscribeResult>;
  installHandler?: (
    asrUrl: string,
    asrSha256: string | null | undefined,
    vadUrl: string,
    vadSha256: string | null | undefined,
    setDownload: (next: LocalAsrDownloadStatus) => void,
    markInstalled: () => void,
  ) => Promise<LocalAsrOpResult>;
} = {}) {
  const supported = options.supported ?? true;
  let installed = options.installed ?? true;
  let complete = options.complete ?? installed;
  let missingFiles = options.missingFiles ?? (complete ? [] : ["silero_vad.onnx"]);
  let loaded = false;
  let vadReady = false;
  let recognizing = false;
  let feedCalls = 0;
  let transcribeCalls = 0;
  const calls: string[] = [];
  let download: LocalAsrDownloadStatus = {
    active: false,
    packId: "",
    stage: "",
    downloadedBytes: 0,
    totalBytes: 0,
    errorCode: "",
    errorReason: "",
  };

  const port: LocalAsrNativePort = {
    supported: () => supported,
    storageDir: () => "/app/data/asr",
    packStatus(): LocalAsrPackStatus {
      return {
        id: LOCAL_ASR_PACK_ID,
        installed,
        complete,
        missingFiles: [...missingFiles],
        bytesOnDisk: installed && complete ? LOCAL_ASR_PACK.approxBytes : 0,
      };
    },
    downloadStatus: () => ({ ...download }),
    cancelDownload() {
      calls.push("cancelDownload");
      download = {
        ...download,
        active: false,
        stage: "cancelled",
        errorCode: "ERR_LOCAL_ASR_CANCELLED",
        errorReason: "Cancelled by user",
      };
    },
    async installPack(asrUrl, asrSha256, vadUrl, vadSha256) {
      calls.push(`installPack:${asrUrl}:${asrSha256 ?? ""}:${vadUrl}:${vadSha256 ?? ""}`);
      if (options.installHandler) {
        return options.installHandler(
          asrUrl,
          asrSha256,
          vadUrl,
          vadSha256,
          (next) => {
            download = next;
          },
          () => {
            installed = true;
            complete = true;
            missingFiles = [];
          },
        );
      }
      installed = true;
      complete = true;
      missingFiles = [];
      download = {
        active: false,
        packId: LOCAL_ASR_PACK_ID,
        stage: "ready",
        downloadedBytes: LOCAL_ASR_PACK.approxBytes,
        totalBytes: LOCAL_ASR_PACK.approxBytes,
        errorCode: "",
        errorReason: "",
      };
      return { ok: true };
    },
    async removePack() {
      calls.push("removePack");
      installed = false;
      complete = false;
      missingFiles = ["model.int8.onnx", "tokens.txt", "silero_vad.onnx"];
      loaded = false;
      vadReady = false;
      return { ok: true };
    },
    modelStatus(): LocalAsrModelStatus {
      return {
        loaded,
        vadReady,
        recognizing,
        packId: loaded ? LOCAL_ASR_PACK_ID : "",
      };
    },
    async loadModel() {
      calls.push("loadModel");
      if (options.loadHandler) {
        const res = await options.loadHandler();
        if (res.ok) {
          loaded = true;
          vadReady = res.vadReady;
        }
        return res;
      }
      loaded = true;
      vadReady = true;
      return { ok: true, packId: LOCAL_ASR_PACK_ID, vadReady: true };
    },
    async unloadModel() {
      calls.push("unloadModel");
      loaded = false;
      vadReady = false;
      return port.modelStatus();
    },
    resetVad() {
      calls.push("resetVad");
    },
    feedAudio(pcm16k: Uint8Array) {
      feedCalls += 1;
      if (options.vadHandler) {
        return options.vadHandler(pcm16k, feedCalls);
      }
      return {
        ok: true,
        speechDetected: true,
        hasSegment: feedCalls % 2 === 0,
        bufferedSamples: 1600,
      };
    },
    async flushAndTranscribe(flush, language) {
      transcribeCalls += 1;
      calls.push(`flushAndTranscribe:${Boolean(flush)}:${language ?? ""}`);
      recognizing = true;
      try {
        if (options.transcribeHandler) {
          return await options.transcribeHandler(flush, language, transcribeCalls);
        }
        return {
          ok: true,
          text: `utterance-${transcribeCalls}`,
          lang: "zh",
          durationMs: 1100,
          decodeMs: 220,
          rtf: 0.2,
        };
      } finally {
        recognizing = false;
      }
    },
  };

  return {
    port,
    calls,
    feedCalls: () => feedCalls,
    transcribeCalls: () => transcribeCalls,
  };
}

function createFakeTts(options: {
  speakHandler?: (text: string) => Promise<LocalTtsSpeakResult>;
} = {}) {
  const spoken: string[] = [];
  let stopCount = 0;

  const port: LocalCascadeTtsPort = {
    async speak(text: string): Promise<LocalTtsSpeakResult> {
      spoken.push(text);
      if (options.speakHandler) {
        return options.speakHandler(text);
      }
      return {
        completed: true,
        cancelled: false,
        sentencesSpoken: 1,
        firstChunkMs: 45,
        synthMs: 80,
        rtf: 0.15,
      };
    },
    stop() {
      stopCount += 1;
    },
  };

  return {
    port,
    spoken,
    stopCount: () => stopCount,
  };
}

function createFakeLlm(options: {
  configured?: boolean;
  sendHandler?: (text: string, signal: AbortSignal) => Promise<{ readonly answer: string }>;
} = {}) {
  let configured = options.configured ?? true;
  const prompts: string[] = [];
  let cancelCount = 0;

  const port: LocalCascadeLlmPort = {
    isConfigured: () => configured,
    async sendTurn(text: string, signal: AbortSignal) {
      prompts.push(text);
      if (options.sendHandler) {
        return options.sendHandler(text, signal);
      }
      return { answer: `Reply to: ${text}` };
    },
    cancelTurn() {
      cancelCount += 1;
    },
  };

  return {
    port,
    prompts,
    cancelCount: () => cancelCount,
    setConfigured(next: boolean) {
      configured = next;
    },
  };
}

test("full Hey LOOI wake -> VAD -> SenseVoice -> LLM -> Local TTS multi-turn loop", async () => {
  const audio = createFakeAudio();
  let vadCount = 0;
  const asr = createFakeAsr({
    vadHandler: () => {
      vadCount += 1;
      return {
        ok: true,
        speechDetected: true,
        hasSegment: vadCount === 2 || vadCount === 4,
        bufferedSamples: vadCount * 320,
      };
    },
    transcribeHandler: async (_flush, _lang, idx) => ({
      ok: true,
      text: idx === 1 ? "今天天气怎么样" : "帮我把灯打开",
      lang: "zh",
      durationMs: 1200,
      decodeMs: 240,
      rtf: 0.2,
    }),
  });
  let mutedDuringLlm = false;
  const llm = createFakeLlm({
    sendHandler: async (text) => {
      mutedDuringLlm = audio.isMuted();
      return { answer: text === "今天天气怎么样" ? "今天晴天，22度。" : "好的，已经帮你开灯了。" };
    },
  });
  let mutedDuringTts = false;
  const tts = createFakeTts({
    speakHandler: async () => {
      mutedDuringTts = audio.isMuted();
      return {
        completed: true,
        cancelled: false,
        sentencesSpoken: 1,
        firstChunkMs: 40,
        synthMs: 90,
        rtf: 0.12,
      };
    },
  });

  const phases: string[] = [];
  const levels: number[] = [];
  let activityCount = 0;
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
    standbyPollMs: 5,
    idleSleepMs: 5_000,
    onState: (s) => {
      if (phases[phases.length - 1] !== s.phase) phases.push(s.phase);
    },
    onAudioLevel: (lvl) => levels.push(lvl),
    onConversationActivity: () => {
      activityCount += 1;
    },
  });

  await runtime.enterStandby();
  assert.equal(runtime.snapshot().phase, "standby");
  assert.equal(audio.captureMode(), "kws");

  // Trigger Hey LOOI wake word -> loads model -> ready cue -> listening
  audio.triggerWakeWord("Hey LOOI");
  await waitUntil(() => runtime.snapshot().phase === "listening");
  assert.ok(audio.events.includes("playReadyCue"));
  assert.equal(asr.calls.filter((c) => c === "loadModel").length, 1);
  assert.equal(audio.captureMode(), "conversation");

  // Turn 1 speech frames -> VAD closes segment -> ASR -> LLM -> TTS -> back to listening
  audio.pushCapture(makePcmFrame(12_000));
  audio.pushCapture(makePcmFrame(12_000));
  await waitUntil(() => tts.spoken.length === 1 && runtime.snapshot().phase === "listening");
  assert.equal(mutedDuringLlm, true);
  assert.equal(mutedDuringTts, true);
  assert.equal(audio.isMuted(), false);
  assert.deepEqual(llm.prompts, ["今天天气怎么样"]);
  assert.deepEqual(tts.spoken, ["今天晴天，22度。"]);
  assert.equal(runtime.snapshot().userTranscript, "今天天气怎么样");
  assert.equal(runtime.snapshot().transcript, "今天晴天，22度。");
  assert.equal(runtime.asrSnapshot().lastLang, "zh");
  assert.equal(runtime.asrSnapshot().lastRtf, 0.2);
  assert.ok(levels.some((l) => l > 0.1));

  // Turn 2 follow-up without re-waking (model stays resident, no second loadModel)
  audio.pushCapture(makePcmFrame(10_000));
  audio.pushCapture(makePcmFrame(10_000));
  await waitUntil(() => tts.spoken.length === 2 && runtime.snapshot().phase === "listening");
  assert.equal(asr.calls.filter((c) => c === "loadModel").length, 1);
  assert.deepEqual(llm.prompts, ["今天天气怎么样", "帮我把灯打开"]);
  assert.equal(activityCount, 2);
  assert.deepEqual(phases, [
    "standby",
    "connecting",
    "listening",
    "speaking",
    "listening",
    "speaking",
    "listening",
  ]);

  runtime.dispose();
});

test("auto-sleeps back to Hey LOOI standby after silence timeout, while speech resets timer", async () => {
  let fakeNow = 1_000;
  const audio = createFakeAudio();
  let emitSpeech = true;
  const asr = createFakeAsr({
    vadHandler: () => ({
      ok: true,
      speechDetected: emitSpeech,
      hasSegment: false,
      bufferedSamples: emitSpeech ? 640 : 0,
    }),
  });
  const tts = createFakeTts();
  const llm = createFakeLlm();

  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
    standbyPollMs: 5,
    idleSleepMs: 12_000,
    now: () => fakeNow,
  });

  await runtime.start();
  assert.equal(runtime.snapshot().phase, "listening");

  // Active speech at t=11_000 resets the silence timer -> stays listening at t=15_000
  fakeNow = 11_000;
  audio.pushCapture(makePcmFrame(9_000));
  await waitUntil(() => asr.feedCalls() >= 1);
  fakeNow = 15_000;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runtime.snapshot().phase, "listening");

  // Now silence beyond 12s from lastSpeechAt (11_000 + 12_000 = 23_000) -> returns to standby
  emitSpeech = false;
  fakeNow = 24_000;
  await waitUntil(() => runtime.snapshot().phase === "standby");
  assert.equal(audio.captureMode(), "kws");

  runtime.dispose();
});

test("empty ASR transcript skips LLM and TTS and resumes listening", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr({
    vadHandler: () => ({
      ok: true,
      speechDetected: false,
      hasSegment: true,
      bufferedSamples: 0,
    }),
    transcribeHandler: async () => ({
      ok: true,
      text: "   ",
      lang: "",
      durationMs: 400,
      decodeMs: 50,
      rtf: 0.12,
    }),
  });
  const llm = createFakeLlm();
  const tts = createFakeTts();

  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
    idleSleepMs: 5_000,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame(2_000));
  await waitUntil(() => asr.transcribeCalls() === 1 && !audio.isMuted());
  assert.equal(runtime.snapshot().phase, "listening");
  assert.equal(llm.prompts.length, 0);
  assert.equal(tts.spoken.length, 0);

  runtime.dispose();
});

test("interrupt() cancels in-flight LLM turn and resumes listening cleanly", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr({
    vadHandler: () => ({
      ok: true,
      speechDetected: false,
      hasSegment: true,
      bufferedSamples: 0,
    }),
  });
  let aborted = false;
  let resolveLlm!: (value: { answer: string }) => void;
  const llm = createFakeLlm({
    sendHandler: (_text, signal) =>
      new Promise((resolve) => {
        resolveLlm = resolve;
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ answer: "stale answer" });
        });
      }),
  });
  const tts = createFakeTts();

  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
    idleSleepMs: 5_000,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame(9_000));
  await waitUntil(() => llm.prompts.length === 1);

  runtime.interrupt();
  assert.equal(aborted, true);
  assert.equal(llm.cancelCount(), 1);
  assert.ok(tts.stopCount() >= 1);
  assert.equal(runtime.snapshot().phase, "listening");
  assert.equal(audio.isMuted(), false);

  // Even if the stale promise resolves, TTS must NOT play it.
  resolveLlm({ answer: "stale answer" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(tts.spoken.length, 0);

  runtime.dispose();
});

test("interrupt() during Local TTS speaking stops playback and resumes listening", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr({
    vadHandler: () => ({
      ok: true,
      speechDetected: false,
      hasSegment: true,
      bufferedSamples: 0,
    }),
  });
  const llm = createFakeLlm();
  let resolveSpeak!: (res: LocalTtsSpeakResult) => void;
  const tts = createFakeTts({
    speakHandler: () =>
      new Promise((resolve) => {
        resolveSpeak = resolve;
      }),
  });

  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
    idleSleepMs: 5_000,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame(8_000));
  await waitUntil(() => runtime.snapshot().phase === "speaking");

  runtime.interrupt();
  assert.equal(runtime.snapshot().phase, "listening");
  assert.ok(audio.events.includes("clearPlayback"));
  assert.equal(audio.isMuted(), false);

  resolveSpeak({
    completed: false,
    cancelled: true,
    sentencesSpoken: 0,
    firstChunkMs: null,
    synthMs: 0,
    rtf: null,
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(runtime.snapshot().phase, "listening");

  runtime.dispose();
});

test("preserves structured stage, code, and reason across prerequisite and pipeline failures", async () => {
  // 1. Unsupported host
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr({ supported: false });
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: createFakeTts().port,
      llm: createFakeLlm().port,
    });
    await runtime.start();
    assert.equal(runtime.snapshot().phase, "error");
    assert.equal(runtime.asrSnapshot().error?.code, "ERR_LOCAL_ASR_UNSUPPORTED_HOST");
    assert.match(runtime.snapshot().error, /ERR_LOCAL_ASR_UNSUPPORTED_HOST/);
    runtime.dispose();
  }

  // 2. Missing ASR pack
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr({ installed: false });
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: createFakeTts().port,
      llm: createFakeLlm().port,
    });
    await runtime.start();
    assert.equal(runtime.snapshot().phase, "error");
    assert.equal(runtime.asrSnapshot().error?.code, "ERR_LOCAL_ASR_PACK_NOT_INSTALLED");
    runtime.dispose();
  }

  // 3. Unconfigured LLM
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr();
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: createFakeTts().port,
      llm: createFakeLlm({ configured: false }).port,
    });
    await runtime.start();
    assert.equal(runtime.snapshot().phase, "error");
    assert.equal(runtime.asrSnapshot().error?.code, "ERR_LOCAL_VOICE_LLM_UNCONFIGURED");
    runtime.dispose();
  }

  // 4. Native ASR load failure preserved verbatim
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr({
      loadHandler: async () => ({
        ok: false,
        packId: LOCAL_ASR_PACK_ID,
        vadReady: false,
        failure: {
          stage: "local_asr.load.sense_voice",
          code: "ERR_LOCAL_ASR_ENGINE_INIT",
          reason: "ONNX session init failed: invalid protobuf",
        },
      }),
    });
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: createFakeTts().port,
      llm: createFakeLlm().port,
    });
    await runtime.start();
    assert.equal(runtime.snapshot().phase, "error");
    assert.deepEqual(runtime.asrSnapshot().error, {
      stage: "local_asr.load.sense_voice",
      code: "ERR_LOCAL_ASR_ENGINE_INIT",
      reason: "ONNX session init failed: invalid protobuf",
    });
    assert.equal(
      runtime.snapshot().error,
      formatLocalVoiceFailure(runtime.asrSnapshot().error!),
    );
    runtime.dispose();
  }

  // 5. LLM turn failure preserved with code & reason
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr({
      vadHandler: () => ({ ok: true, speechDetected: false, hasSegment: true, bufferedSamples: 0 }),
    });
    const llm = createFakeLlm({
      sendHandler: async () => {
        throw Object.assign(new Error("401 Invalid xAI API key"), { code: "ERR_XAI_AUTH" });
      },
    });
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: createFakeTts().port,
      llm: llm.port,
      capturePollMs: 5,
    });
    await runtime.start();
    audio.pushCapture(makePcmFrame());
    await waitUntil(() => runtime.snapshot().phase === "error");
    assert.equal(runtime.asrSnapshot().error?.stage, "local_voice.llm");
    assert.equal(runtime.asrSnapshot().error?.code, "ERR_XAI_AUTH");
    assert.match(runtime.asrSnapshot().error?.reason ?? "", /401 Invalid xAI API key/);
    runtime.dispose();
  }

  // 6. Local TTS playback failure preserved verbatim
  {
    const audio = createFakeAudio();
    const asr = createFakeAsr({
      vadHandler: () => ({ ok: true, speechDetected: false, hasSegment: true, bufferedSamples: 0 }),
    });
    const tts = createFakeTts({
      speakHandler: async () => ({
        completed: false,
        cancelled: false,
        sentencesSpoken: 0,
        firstChunkMs: null,
        synthMs: 0,
        rtf: null,
        failure: {
          stage: "local_tts.pack.resolve",
          code: "ERR_LOCAL_TTS_PACK_NOT_INSTALLED",
          reason: "Local TTS pack 'zh-vits-theresa' is not installed",
        },
      }),
    });
    const runtime = new LocalVoiceCascadeRuntime({
      asr: asr.port,
      audio: audio.port,
      tts: tts.port,
      llm: createFakeLlm().port,
      capturePollMs: 5,
    });
    await runtime.start();
    audio.pushCapture(makePcmFrame());
    await waitUntil(() => runtime.snapshot().phase === "error");
    assert.equal(runtime.asrSnapshot().error?.code, "ERR_LOCAL_TTS_PACK_NOT_INSTALLED");
    assert.equal(runtime.asrSnapshot().error?.stage, "local_tts.pack.resolve");
    runtime.dispose();
  }
});

test("enterStandby polls microphone permission until granted and does not prompt when not ready", async () => {
  // Not ready (ASR pack missing) -> enterStandby must NOT request microphone permission
  const audio1 = createFakeAudio({ permission: "undetermined", requestResult: "undetermined" });
  const rt1 = new LocalVoiceCascadeRuntime({
    asr: createFakeAsr({ installed: false }).port,
    audio: audio1.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
    permissionPollMs: 10,
  });
  await rt1.enterStandby();
  assert.equal(rt1.snapshot().phase, "idle");
  assert.equal(audio1.events.includes("requestPermission"), false);
  rt1.dispose();

  // Ready -> undetermined -> permission phase -> user grants -> transitions to standby
  const audio2 = createFakeAudio({ permission: "undetermined", requestResult: "undetermined" });
  const rt2 = new LocalVoiceCascadeRuntime({
    asr: createFakeAsr().port,
    audio: audio2.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
    permissionPollMs: 10,
    standbyPollMs: 10,
  });
  await rt2.enterStandby();
  assert.equal(rt2.snapshot().phase, "permission");
  audio2.setPermission("granted");
  await waitUntil(() => rt2.snapshot().phase === "standby");
  assert.equal(audio2.captureMode(), "kws");
  rt2.dispose();
});

test("ASR pack download progress polling, cancellation, removal, and model unload", async () => {
  const audio = createFakeAudio();
  const snapshots: LocalAsrSnapshot[] = [];
  let finishInstall!: (res: LocalAsrOpResult) => void;
  let capturedUrls = "";

  const asr = createFakeAsr({
    installed: false,
    installHandler: (asrUrl, asrSha256, vadUrl, vadSha256, setDownload, markInstalled) => {
      capturedUrls = `${asrUrl}|${asrSha256}|${vadUrl}|${vadSha256}`;
      setDownload({
        active: true,
        packId: LOCAL_ASR_PACK_ID,
        stage: "downloading_asr",
        downloadedBytes: 50_000_000,
        totalBytes: LOCAL_ASR_PACK.approxBytes,
        errorCode: "",
        errorReason: "",
      });
      return new Promise((resolve) => {
        finishInstall = (res) => {
          if (res.ok) markInstalled();
          setDownload({
            active: false,
            packId: LOCAL_ASR_PACK_ID,
            stage: res.ok ? "ready" : "error",
            downloadedBytes: res.ok ? LOCAL_ASR_PACK.approxBytes : 50_000_000,
            totalBytes: LOCAL_ASR_PACK.approxBytes,
            errorCode: res.failure?.code ?? "",
            errorReason: res.failure?.reason ?? "",
          });
          resolve(res);
        };
      });
    },
  });

  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
    downloadPollMs: 5,
    onAsrState: (s) => snapshots.push(s),
  });

  assert.equal(runtime.isReadyForConversation(), false);

  const installPromise = runtime.installAsrPack();
  await waitUntil(() => snapshots.some((s) => s.download.active && s.download.stage === "downloading_asr"));
  assert.equal(
    capturedUrls,
    `${LOCAL_ASR_PACK.asrUrl}|${LOCAL_ASR_PACK.asrSha256}|${LOCAL_ASR_PACK.vadUrl}|${LOCAL_ASR_PACK.vadSha256}`,
  );

  finishInstall({ ok: true });
  const installRes = await installPromise;
  assert.equal(installRes.ok, true);
  assert.equal(runtime.isReadyForConversation(), true);

  // Start session so model is loaded, then unloadAsrModel stops session and unloads
  await runtime.start();
  assert.equal(runtime.asrSnapshot().model.loaded, true);
  const unloaded = await runtime.unloadAsrModel();
  assert.equal(unloaded.model.loaded, false);
  assert.equal(runtime.snapshot().phase, "idle");

  // Re-enter standby then removeAsrPack stops standby and deletes pack
  await runtime.enterStandby();
  assert.equal(runtime.snapshot().phase, "standby");
  const removed = await runtime.removeAsrPack();
  assert.equal(removed.ok, true);
  assert.equal(runtime.snapshot().phase, "idle");
  assert.equal(runtime.asrSnapshot().pack.installed, false);

  runtime.dispose();
});

test("mute(true) suppresses VAD capture and ACTIVITY_PAUSED stops cleanly without error", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr();
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
    capturePollMs: 5,
  });

  await runtime.start();
  runtime.mute(true);
  assert.equal(runtime.snapshot().muted, true);
  assert.equal(audio.isMuted(), true);
  audio.pushCapture(makePcmFrame(12_000));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(asr.feedCalls(), 0);

  // ACTIVITY_PAUSED stops silently with no error banner
  audio.setError("ACTIVITY_PAUSED", "Activity paused", "idle");
  await waitUntil(() => runtime.snapshot().phase === "idle");
  assert.equal(runtime.snapshot().error, "");

  runtime.dispose();
});

test("stopStandby cancels standby without ending an active listening session", async () => {
  const audio = createFakeAudio();
  const runtime = new LocalVoiceCascadeRuntime({
    asr: createFakeAsr().port,
    audio: audio.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
    capturePollMs: 10,
    standbyPollMs: 10,
  });

  await runtime.enterStandby();
  assert.equal(runtime.snapshot().phase, "standby");
  runtime.stopStandby();
  assert.equal(runtime.snapshot().phase, "idle");

  await runtime.start();
  assert.equal(runtime.snapshot().phase, "listening");
  runtime.stopStandby();
  assert.equal(runtime.snapshot().phase, "listening");

  runtime.dispose();
});

test("external TTS cancellation recovers to listening without deadlocking in speaking", async () => {
  const audio = createFakeAudio();
  let vadCalls = 0;
  const asr = createFakeAsr({
    vadHandler: () => {
      vadCalls += 1;
      return { ok: true, speechDetected: true, hasSegment: vadCalls === 1, bufferedSamples: 320 };
    },
  });
  const tts = createFakeTts({
    speakHandler: async () => ({
      completed: false,
      cancelled: true,
      sentencesSpoken: 0,
      firstChunkMs: null,
      synthMs: 0,
      rtf: null,
    }),
  });
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: createFakeLlm().port,
    capturePollMs: 5,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame());
  await waitUntil(() => tts.spoken.length === 1 && runtime.snapshot().phase === "listening");
  assert.equal(audio.isMuted(), false);

  runtime.dispose();
});

test("interrupt() during in-flight flushAndTranscribe waits for decode and avoids ERR_LOCAL_ASR_BUSY", async () => {
  const audio = createFakeAudio();
  let vadCount = 0;
  const asr = createFakeAsr({
    vadHandler: () => {
      vadCount += 1;
      return { ok: true, speechDetected: true, hasSegment: true, bufferedSamples: 320 };
    },
  });
  let releaseFirstDecode!: () => void;
  let busyOverlap = false;
  let decoding = false;
  const originalFlush = asr.port.flushAndTranscribe;
  asr.port.flushAndTranscribe = async (flush, language) => {
    if (decoding) {
      busyOverlap = true;
      return {
        ok: false,
        text: "",
        lang: "",
        durationMs: 0,
        decodeMs: 0,
        rtf: 0,
        failure: {
          stage: "local_asr.transcribe",
          code: "ERR_LOCAL_ASR_BUSY",
          reason: "Another ASR transcription is already running",
        },
      };
    }
    decoding = true;
    try {
      if (asr.transcribeCalls() === 0) {
        await new Promise<void>((resolve) => {
          releaseFirstDecode = resolve;
        });
      }
      return await originalFlush(flush, language);
    } finally {
      decoding = false;
    }
  };

  const llm = createFakeLlm();
  const tts = createFakeTts();
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: llm.port,
    capturePollMs: 5,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame());
  await waitUntil(() => Boolean(releaseFirstDecode));

  // Interrupt while SenseVoice is still decoding utterance 1
  const resetCountBefore = asr.calls.filter((c) => c === "resetVad").length;
  runtime.interrupt();
  assert.equal(runtime.snapshot().phase, "listening");
  // Must not call resetVad synchronously while old decode is still running
  assert.equal(asr.calls.filter((c) => c === "resetVad").length, resetCountBefore);

  // Old decode finishes -> runtime resets VAD and resumes capture cleanly
  releaseFirstDecode();
  await waitUntil(() => asr.calls.filter((c) => c === "resetVad").length === resetCountBefore + 1);
  assert.equal(llm.prompts.length, 0);

  // Utterance 2 succeeds without ERR_LOCAL_ASR_BUSY
  audio.pushCapture(makePcmFrame());
  await waitUntil(() => tts.spoken.length === 1 && runtime.snapshot().phase === "listening");
  assert.equal(busyOverlap, false);
  assert.equal(llm.prompts.length, 1);

  runtime.dispose();
});

test("start() cancels in-flight startWake and shared TTS, and removeAsrPack stops pending standby", async () => {
  const audio = createFakeAudio();
  let resolveWake!: (started: boolean) => void;
  audio.port.startWake = async () =>
    new Promise<boolean>((resolve) => {
      resolveWake = resolve;
    });

  const tts = createFakeTts();
  const asr = createFakeAsr();
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: createFakeLlm().port,
    capturePollMs: 5,
  });

  const standbyPromise = runtime.enterStandby();
  await waitUntil(() => Boolean(resolveWake));

  // Manual start while startWake is still loading must stop audio & TTS
  await runtime.start();
  assert.equal(runtime.snapshot().phase, "listening");
  assert.ok(tts.stopCount() >= 1);
  assert.ok(audio.events.includes("stop"));

  // Late startWake completion must be ignored
  resolveWake(true);
  await standbyPromise;
  assert.equal(runtime.snapshot().phase, "listening");

  // Now verify removeAsrPack cancels pending standby preparation
  runtime.stop();
  let resolveWake2!: (started: boolean) => void;
  audio.port.startWake = async () =>
    new Promise<boolean>((resolve) => {
      resolveWake2 = resolve;
    });
  const standby2 = runtime.enterStandby();
  await waitUntil(() => Boolean(resolveWake2));
  await runtime.removeAsrPack();
  resolveWake2(true);
  await standby2;
  assert.equal(runtime.snapshot().phase, "idle");

  runtime.dispose();
});

test("interrupt() restarts conversation capture when shared tts.stop() stops VoiceAudio", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr({
    vadHandler: () => ({ ok: true, speechDetected: false, hasSegment: true, bufferedSamples: 0 }),
  });
  let resolveSpeak!: (res: LocalTtsSpeakResult) => void;
  const tts: LocalCascadeTtsPort = {
    speak: () =>
      new Promise((resolve) => {
        resolveSpeak = resolve;
      }),
    stop() {
      // Simulate LocalTtsRuntime releasing audio ownership on stop()
      audio.port.stop();
    },
  };
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts,
    llm: createFakeLlm().port,
    capturePollMs: 5,
  });

  await runtime.start();
  audio.pushCapture(makePcmFrame());
  await waitUntil(() => runtime.snapshot().phase === "speaking");

  runtime.interrupt();
  assert.equal(runtime.snapshot().phase, "listening");
  assert.equal(audio.state(), "running");
  assert.equal(audio.captureMode(), "conversation");

  resolveSpeak({
    completed: false,
    cancelled: true,
    sentencesSpoken: 0,
    firstChunkMs: null,
    synthMs: 0,
    rtf: null,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runtime.snapshot().phase, "listening");

  runtime.dispose();
});

test("requestPermission() throw is captured as structured error without unhandled rejection", async () => {
  const audio = createFakeAudio({ permission: "undetermined" });
  audio.port.requestPermission = () => {
    throw new Error("AVAudioSession unavailable");
  };
  const runtime = new LocalVoiceCascadeRuntime({
    asr: createFakeAsr().port,
    audio: audio.port,
    tts: createFakeTts().port,
    llm: createFakeLlm().port,
  });

  await runtime.enterStandby();
  assert.equal(runtime.snapshot().phase, "error");
  assert.equal(runtime.asrSnapshot().error?.stage, "local_voice.permission");
  assert.match(runtime.asrSnapshot().error?.reason ?? "", /AVAudioSession unavailable/);

  runtime.dispose();
});

test("mute(true) during speaking carries into next listening turn and repeated mute(false) is idempotent", async () => {
  const audio = createFakeAudio();
  const asr = createFakeAsr({
    vadHandler: () => ({ ok: true, speechDetected: false, hasSegment: true, bufferedSamples: 0 }),
  });
  let resolveSpeak!: (res: LocalTtsSpeakResult) => void;
  const tts = createFakeTts({
    speakHandler: () =>
      new Promise((resolve) => {
        resolveSpeak = resolve;
      }),
  });
  const runtime = new LocalVoiceCascadeRuntime({
    asr: asr.port,
    audio: audio.port,
    tts: tts.port,
    llm: createFakeLlm().port,
    capturePollMs: 5,
  });

  await runtime.start();
  const resetsBefore = asr.calls.filter((c) => c === "resetVad").length;
  // Redundant mute(false) when already unmuted must NOT reset VAD
  runtime.mute(false);
  assert.equal(asr.calls.filter((c) => c === "resetVad").length, resetsBefore);

  audio.pushCapture(makePcmFrame());
  await waitUntil(() => runtime.snapshot().phase === "speaking");
  runtime.mute(true);
  assert.equal(runtime.snapshot().muted, true);

  resolveSpeak({
    completed: true,
    cancelled: false,
    sentencesSpoken: 1,
    firstChunkMs: 20,
    synthMs: 40,
    rtf: 0.1,
  });
  await waitUntil(() => runtime.snapshot().phase === "listening");
  assert.equal(runtime.snapshot().muted, true);
  assert.equal(audio.isMuted(), true);

  runtime.dispose();
});
