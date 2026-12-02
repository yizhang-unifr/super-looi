import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  YAHOO_STREAM_DEFAULT_URL,
  YahooStream,
  decodeYahooPricingBase64,
  formatMarketNote,
  type YahooStreamConnect,
  type YahooStreamFailure,
  type YahooStreamSocket,
} from "../runtime/yahoo-stream.js";
import {
  createYahooStreamTool,
  executeYahooStream,
} from "../runtime/tools/yahoo-stream.js";
import { createVoiceYahooStream } from "../runtime/voice/tools/yahoo-stream.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";

// yfinance tests/test_live.py PricingData fixture (BTC-USD, ~94745.08, 1736509140000, USD, CCC).
const YFINANCE_BTC_FIXTURE =
  "CgdCVEMtVVNEFYoMuUcYwLCVgIplIgNVU0QqA0NDQzApOAFFPWrEP0iAgOrxvANVx/25R12csrRHZYD8skR9/7i0R7ABgIDq8bwD2AEE4AGAgOrxvAPoAYCA6vG8A/IBA0JUQ4ECAAAAwPrjckGJAgAA2P5ZT3tC";

const originalFetch = globalThis.fetch;
let fetchCount = 0;

beforeEach(() => {
  fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error("yahoo_stream must never call fetch / chart GET");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function encodePricingFixture(input: {
  id: string;
  price: number;
  time: number;
  currency: string;
  exchange: string;
  shortName?: string;
}): string {
  const bytes: number[] = [];
  const writeVarint = (v: bigint) => {
    let cur = v;
    while (cur >= 0x80n) {
      bytes.push(Number((cur & 0x7fn) | 0x80n));
      cur >>= 7n;
    }
    bytes.push(Number(cur));
  };
  const writeString = (field: number, value: string) => {
    const encoded = new TextEncoder().encode(value);
    writeVarint(BigInt((field << 3) | 2));
    writeVarint(BigInt(encoded.length));
    for (const b of encoded) bytes.push(b);
  };
  writeString(1, input.id);
  writeVarint(BigInt((2 << 3) | 5));
  const f32 = new ArrayBuffer(4);
  new DataView(f32).setFloat32(0, input.price, true);
  for (const b of new Uint8Array(f32)) bytes.push(b);
  writeVarint(BigInt((3 << 3) | 0));
  const t = BigInt(input.time);
  const zigzag = (t << 1n) ^ (t >> 63n);
  writeVarint(BigInt.asUintN(64, zigzag));
  writeString(4, input.currency);
  writeString(5, input.exchange);
  if (input.shortName) {
    writeString(13, input.shortName);
  }
  return Buffer.from(bytes).toString("base64");
}

class FakeYahooSocket implements YahooStreamSocket {
  readonly writes: string[] = [];
  closeCount = 0;
  private readonly queue: Array<
    | { kind: "value"; value: string | Uint8Array | null }
    | { kind: "error"; error: Error }
  > = [];
  private waiter?: {
    resolve: (value: string | Uint8Array | null) => void;
    reject: (error: Error) => void;
  };
  private closed = false;

  pushFrame(value: string | Uint8Array | null): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve(value);
      return;
    }
    this.queue.push({ kind: "value", value });
  }

  failRead(error: Error): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.reject(error);
      return;
    }
    this.queue.push({ kind: "error", error });
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.kind === "error") throw next.error;
      return next.value;
    }
    if (this.closed) return null;
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  async write(value: string | Uint8Array): Promise<void> {
    this.writes.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8"));
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve(null);
    }
  }
}

class FakeScheduler {
  private nextId = 1;
  readonly active = new Map<number, { delayMs: number; fn: () => void }>();
  readonly scheduledDelays: number[] = [];

  setTimer = (fn: () => void, delayMs: number) => {
    const id = this.nextId++;
    this.scheduledDelays.push(delayMs);
    this.active.set(id, { delayMs, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    this.active.delete(handle as unknown as number);
  };

  fireDelay(delayMs: number): boolean {
    for (const [id, entry] of this.active.entries()) {
      if (entry.delayMs === delayMs) {
        this.active.delete(id);
        entry.fn();
        return true;
      }
    }
    return false;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

test("decodes yfinance BTC-USD PricingData fixture and formats marketNote without short_name", () => {
  const decoded = decodeYahooPricingBase64(YFINANCE_BTC_FIXTURE);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;

  assert.equal(decoded.data.id, "BTC-USD");
  assert.equal(decoded.data.currency, "USD");
  assert.equal(decoded.data.exchange, "CCC");
  assert.ok(Math.abs(decoded.data.price - 94745.08) < 0.01);
  assert.equal(decoded.data.time, 1736509140000);

  const note = formatMarketNote(decoded.data);
  assert.equal(
    note,
    `Yahoo BTC-USD ${decoded.data.price} USD CCC 1736509140000`,
  );
  assert.doesNotMatch(note, /realtime|Bitcoin/i);

  // Also ensure field 13 short_name is skipped and never appears in marketNote.
  const withShortName = encodePricingFixture({
    id: "AAPL",
    price: 228.5,
    time: 1736509140000,
    currency: "USD",
    exchange: "NMS",
    shortName: "Apple Inc.",
  });
  const decodedAapl = decodeYahooPricingBase64(withShortName);
  assert.equal(decodedAapl.ok, true);
  if (decodedAapl.ok) {
    const aaplNote = formatMarketNote(decodedAapl.data);
    assert.equal(aaplNote, `Yahoo AAPL ${decodedAapl.data.price} USD NMS 1736509140000`);
    assert.equal(aaplNote.includes("Apple"), false);
  }
  assert.equal(fetchCount, 0);
});

test("truncated base64 and truncated protobuf fail with ERR_YAHOO_PROTO and no timeout wording", () => {
  for (const truncated of [
    YFINANCE_BTC_FIXTURE.slice(0, 15),
    YFINANCE_BTC_FIXTURE.slice(0, 16),
    "not!valid!base64",
    "",
  ]) {
    const res = decodeYahooPricingBase64(truncated);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.failure.stage, "yahoo.stream.decode");
      assert.equal(res.failure.code, "ERR_YAHOO_PROTO");
      assert.ok(res.failure.reason.length > 0);
      assert.doesNotMatch(res.failure.reason, /timeout/i);
    }
  }
});

test("subscribing in foreground connects, sends subscribe JSON, handles heartbeat, and closes on background", async () => {
  const sockets: FakeYahooSocket[] = [];
  const connectedUrls: string[] = [];
  const notes: string[] = [];
  const errors: YahooStreamFailure[] = [];
  const scheduler = new FakeScheduler();
  let nowMs = 10_000;

  const connect: YahooStreamConnect = async (url) => {
    connectedUrls.push(url);
    const socket = new FakeYahooSocket();
    sockets.push(socket);
    return socket;
  };

  const stream = new YahooStream({
    connect,
    now: () => nowMs,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    onMarketNote: (line) => notes.push(line),
    onError: (failure) => errors.push(failure),
  });

  // Subscribing while backgrounded records symbol but does NOT connect yet.
  assert.deepEqual(stream.subscribe("aapl"), ["AAPL"]);
  await flushMicrotasks();
  assert.equal(sockets.length, 0);

  // Entering foreground connects and sends {"subscribe":["AAPL"]}.
  stream.setForegroundActive(true);
  await flushMicrotasks();
  assert.equal(connectedUrls[0], YAHOO_STREAM_DEFAULT_URL);
  assert.equal(sockets.length, 1);
  assert.deepEqual(sockets[0].writes, ['{"subscribe":["AAPL"]}']);

  // 15-second heartbeat re-sends current full subscription set.
  assert.equal(scheduler.fireDelay(15_000), true);
  await flushMicrotasks();
  assert.deepEqual(sockets[0].writes, [
    '{"subscribe":["AAPL"]}',
    '{"subscribe":["AAPL"]}',
  ]);

  // Subscribing BTC-USD while connected sends incremental subscribe.
  assert.deepEqual(stream.subscribe("btc-usd"), ["AAPL", "BTC-USD"]);
  await flushMicrotasks();
  assert.equal(sockets[0].writes[2], '{"subscribe":["BTC-USD"]}');

  // Incoming raw base64 BTC-USD fixture updates marketNote.
  sockets[0].pushFrame(YFINANCE_BTC_FIXTURE);
  await flushMicrotasks();
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^Yahoo BTC-USD 94745\.\d+ USD CCC 1736509140000$/);

  // Incoming JSON v2 envelope within 2s for same symbol is throttled.
  nowMs += 1_500;
  sockets[0].pushFrame(
    JSON.stringify({ type: "pricing", message: YFINANCE_BTC_FIXTURE }),
  );
  await flushMicrotasks();
  assert.equal(notes.length, 1);

  // Different symbol within 2s is NOT throttled.
  sockets[0].pushFrame(
    encodePricingFixture({
      id: "AAPL",
      price: 229.25,
      time: 1736509142000,
      currency: "USD",
      exchange: "NMS",
    }),
  );
  await flushMicrotasks();
  assert.equal(notes.length, 2);
  assert.match(notes[1], /^Yahoo AAPL 229\.25 USD NMS 1736509142000$/);

  // Same symbol at >= 2000ms emits again.
  nowMs += 500; // total +2000ms since first BTC-USD emit
  sockets[0].pushFrame(
    JSON.stringify({ type: "pricing", message: YFINANCE_BTC_FIXTURE }),
  );
  await flushMicrotasks();
  assert.equal(notes.length, 3);

  // Truncated frame triggers ERR_YAHOO_PROTO via onError without crashing loop.
  sockets[0].pushFrame(YFINANCE_BTC_FIXTURE.slice(0, 15));
  await flushMicrotasks();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].stage, "yahoo.stream.decode");
  assert.equal(errors[0].code, "ERR_YAHOO_PROTO");

  // Leaving foreground immediately closes socket and stops 15s heartbeat.
  stream.setForegroundActive(false);
  await flushMicrotasks();
  assert.equal(sockets[0].closeCount >= 1, true);
  assert.equal(scheduler.active.size, 0);

  // Returning to foreground reconnects with full in-memory subscription set.
  stream.setForegroundActive(true);
  await flushMicrotasks();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].writes[0], '{"subscribe":["AAPL","BTC-USD"]}');

  // Unsubscribing AAPL sends {"unsubscribe":["AAPL"]}; unsubscribing last closes socket.
  assert.deepEqual(stream.unsubscribe("AAPL"), ["BTC-USD"]);
  await flushMicrotasks();
  assert.equal(sockets[1].writes[1], '{"unsubscribe":["AAPL"]}');

  assert.deepEqual(stream.unsubscribe("BTC-USD"), []);
  await flushMicrotasks();
  assert.equal(sockets[1].closeCount >= 1, true);
  assert.equal(scheduler.active.size, 0);

  stream.close();
  assert.equal(fetchCount, 0);
});

test("reconnects with 1s, 2s, 4s, 8s, capped 15s backoff in foreground and cancels on background", async () => {
  const sockets: FakeYahooSocket[] = [];
  const scheduler = new FakeScheduler();

  const stream = new YahooStream({
    connect: async () => {
      const socket = new FakeYahooSocket();
      sockets.push(socket);
      return socket;
    },
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
  });

  stream.subscribe("BTC-USD");
  stream.setForegroundActive(true);
  await flushMicrotasks();
  assert.equal(sockets.length, 1);

  const expectedBackoffs = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000];
  for (const expectedDelay of expectedBackoffs) {
    const current = sockets[sockets.length - 1];
    current.failRead(new Error("ECONNRESET"));
    await flushMicrotasks();
    const fired = scheduler.fireDelay(expectedDelay);
    assert.equal(fired, true, `expected reconnect timer for ${expectedDelay}ms`);
    await flushMicrotasks();
  }
  assert.equal(sockets.length, 1 + expectedBackoffs.length);

  // Next successful frame resets backoff to 1000ms.
  sockets[sockets.length - 1].pushFrame(YFINANCE_BTC_FIXTURE);
  await flushMicrotasks();
  sockets[sockets.length - 1].pushFrame(null);
  await flushMicrotasks();
  assert.equal(
    Array.from(scheduler.active.values()).some((entry) => entry.delayMs === 1_000),
    true,
  );

  // Going inactive cancels pending reconnect timer.
  stream.setForegroundActive(false);
  await flushMicrotasks();
  assert.equal(scheduler.active.size, 0);
  stream.close();
});

test("yahoo_stream Pi and voice tools validate arguments, return subscribed set, and handle unattached host", async () => {
  const stream = new YahooStream({
    connect: async () => new FakeYahooSocket(),
  });
  const piTool = createYahooStreamTool({ stream });
  const voiceTool = createVoiceYahooStream({ stream });

  const piSub = await piTool.execute("call-1", { action: "subscribe", symbol: "aapl" });
  assert.equal("isError" in piSub, false);
  const piSubText = piSub.content[0]?.type === "text" ? piSub.content[0].text : "";
  assert.equal(piSubText, '{"subscribed":["AAPL"]}');

  const voiceSub = await voiceTool.execute({ action: "subscribe", symbol: "btc-usd" });
  assert.deepEqual(voiceSub, { subscribed: ["AAPL", "BTC-USD"] });

  const voiceUnsub = await voiceTool.execute({ action: "unsubscribe", symbol: "AAPL" });
  assert.deepEqual(voiceUnsub, { subscribed: ["BTC-USD"] });

  // Validation failures match across Pi and voice.
  const badActionPi = (await piTool.execute("call-2", {
    action: "poll" as "subscribe",
    symbol: "AAPL",
  })) as {
    content: Array<{ type: string; text?: string }>;
    details: { failure: { stage: string; code: string; reason: string } };
    isError?: boolean;
  };
  const badActionVoice = await voiceTool.execute({ action: "poll", symbol: "AAPL" });
  assert.equal(badActionPi.isError, true);
  assert.equal(
    badActionPi.content[0]?.type === "text" ? badActionPi.content[0].text : "",
    JSON.stringify(badActionVoice),
  );
  assert.deepEqual(badActionVoice, {
    failure: {
      stage: "yahoo.stream.validate",
      code: "ERR_INVALID_ARGUMENT",
      reason: "action must be subscribe or unsubscribe",
    },
  });

  const badSym = await executeYahooStream({ action: "subscribe", symbol: "../AAPL" }, { stream });
  assert.deepEqual(badSym, {
    failure: {
      stage: "yahoo.stream.validate",
      code: "ERR_INVALID_ARGUMENT",
      reason: "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen",
    },
  });

  const unattached = await executeYahooStream({ action: "subscribe", symbol: "AAPL" });
  assert.deepEqual(unattached, {
    failure: {
      stage: "yahoo.stream.host",
      code: "ERR_YAHOO_STREAM_UNAVAILABLE",
      reason: "YahooStream is not attached",
    },
  });

  stream.close();
  assert.equal(fetchCount, 0);
});

test("VoiceRuntime setMarketNote updates an independent instruction slice without clobbering contextNote or pluginContext or auto-speaking", async () => {
  const slots = new Map<string, string>();
  const writes: Array<Record<string, any>> = [];
  const queue: Array<string | null> = [];
  let waiter: ((value: string | null) => void) | undefined;

  const pushServerEvent = (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(raw);
    } else {
      queue.push(raw);
    }
  };

  let audioState = "idle";
  let captureMode = "idle";
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {
      audioState = "running";
      captureMode = "conversation";
    },
    beginWake: () => 1,
    startWake: async () => false,
    stop: () => {
      audioState = "idle";
      captureMode = "idle";
    },
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: (mode) => {
      if (audioState !== "running") {
        audioState = "running";
      }
      captureMode = mode;
    },
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: audioState,
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode,
      wakeWord: "",
      kwsReady: true,
    }),
  };

  const voice = new VoiceRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    audio,
    connect: async (): Promise<VoiceSocket> => ({
      read: () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise((resolve) => {
              waiter = resolve;
            }),
      write: async (raw) => {
        if (typeof raw === "string") writes.push(JSON.parse(raw));
      },
      close: async () => {
        if (waiter) {
          const resolve = waiter;
          waiter = undefined;
          resolve(null);
        }
      },
    }),
    onState: () => {},
  });

  try {
    voice.setWakeEnabled(false);
    voice.configure("TEST_ONLY_KEY");

    // Pre-session notes are retained across all three independent slices.
    voice.setContextNote("[Background Task Receipt] task-1 ok", false);
    voice.setPluginContext("[Plugin Summary] werewolf idle", true);
    voice.setMarketNote("Yahoo BTC-USD 94745.08 USD CCC 1736509140000");

    await voice.start();
    const initialInstructions = String(writes[0]?.session?.instructions ?? "");
    assert.ok(initialInstructions.includes("[Background Task Receipt] task-1 ok"));
    assert.ok(initialInstructions.includes("[Plugin Summary] werewolf idle"));
    assert.ok(
      initialInstructions.includes("Yahoo BTC-USD 94745.08 USD CCC 1736509140000"),
    );

    pushServerEvent({ type: "session.created" });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Updating marketNote during an active session syncs instructions immediately
    // while keeping contextNote and pluginContext intact and without emitting response.create.
    voice.setMarketNote("Yahoo AAPL 229.25 USD NMS 1736509142000");
    await new Promise((resolve) => setTimeout(resolve, 25));

    const updates = writes.filter((w) => w.type === "session.update");
    assert.equal(updates.length, 1);
    const updatedInstructions = String(updates[0]?.session?.instructions ?? "");
    assert.ok(updatedInstructions.includes("[Background Task Receipt] task-1 ok"));
    assert.ok(updatedInstructions.includes("[Plugin Summary] werewolf idle"));
    assert.ok(updatedInstructions.includes("Yahoo AAPL 229.25 USD NMS 1736509142000"));
    assert.equal(
      updatedInstructions.includes("Yahoo BTC-USD 94745.08 USD CCC 1736509140000"),
      false,
    );
    assert.equal(
      writes.some((w) => w.type === "response.create"),
      false,
    );
  } finally {
    voice.close();
  }
});

test("handles concurrent subscribe during connect and stale generation connect/write races safely", async () => {
  // (a) Subscribe called while connect is pending includes all symbols in initial subscribe frame.
  let resolveConnect1!: (socket: YahooStreamSocket) => void;
  let resolveConnect2!: (socket: YahooStreamSocket) => void;
  let connectCount = 0;

  const streamA = new YahooStream({
    connect: () => {
      connectCount += 1;
      if (connectCount === 1) {
        return new Promise<YahooStreamSocket>((resolve) => {
          resolveConnect1 = resolve;
        });
      }
      return new Promise<YahooStreamSocket>((resolve) => {
        resolveConnect2 = resolve;
      });
    },
  });

  streamA.setForegroundActive(true);
  streamA.subscribe("AAPL");
  streamA.subscribe("BTC-USD");
  assert.equal(connectCount, 1);

  const socketA = new FakeYahooSocket();
  resolveConnect1(socketA);
  await flushMicrotasks();
  assert.deepEqual(socketA.writes, ['{"subscribe":["AAPL","BTC-USD"]}']);
  streamA.close();

  // (b) Stale connect resolving after background->foreground toggle does NOT clear new connecting flag.
  connectCount = 0;
  const streamB = new YahooStream({
    connect: () => {
      connectCount += 1;
      if (connectCount === 1) {
        return new Promise<YahooStreamSocket>((resolve) => {
          resolveConnect1 = resolve;
        });
      }
      return new Promise<YahooStreamSocket>((resolve) => {
        resolveConnect2 = resolve;
      });
    },
  });

  streamB.subscribe("AAPL");
  streamB.setForegroundActive(true); // starts connect #1 (gen=1)
  streamB.setForegroundActive(false); // disconnect (gen=2)
  streamB.setForegroundActive(true); // starts connect #2 (gen=3)
  assert.equal(connectCount, 2);

  // Stale connect #1 resolves while connect #2 is still pending.
  const staleSocket = new FakeYahooSocket();
  resolveConnect1(staleSocket);
  await flushMicrotasks();
  assert.equal(staleSocket.closeCount, 1);

  // Subscribing another symbol must NOT start a duplicate connect #3 because #2 is still connecting.
  streamB.subscribe("BTC-USD");
  assert.equal(connectCount, 2);

  const liveSocket2 = new FakeYahooSocket();
  resolveConnect2(liveSocket2);
  await flushMicrotasks();
  assert.deepEqual(liveSocket2.writes, ['{"subscribe":["AAPL","BTC-USD"]}']);
  streamB.close();

  // (c) Stale initial write resolving after reconnect does NOT clear the live socket2 reference.
  let releaseStaleWrite!: () => void;
  let staleSocket3Closed = 0;
  const staleWriteSocket: YahooStreamSocket = {
    read: () => new Promise(() => {}),
    write: () =>
      new Promise<void>((resolve) => {
        releaseStaleWrite = resolve;
      }),
    close: async () => {
      staleSocket3Closed += 1;
    },
  };
  const liveSocket3 = new FakeYahooSocket();
  let c3 = 0;
  const streamC = new YahooStream({
    connect: async () => {
      c3 += 1;
      return c3 === 1 ? staleWriteSocket : liveSocket3;
    },
  });

  streamC.subscribe("AAPL");
  streamC.setForegroundActive(true); // connects staleWriteSocket, pauses in initial write
  await flushMicrotasks();
  streamC.setForegroundActive(false); // disconnect (gen=2)
  streamC.setForegroundActive(true); // connects liveSocket3 (gen=3)
  await flushMicrotasks();
  assert.deepEqual(liveSocket3.writes, ['{"subscribe":["AAPL"]}']);

  // Now stale initial write resolves: must NOT clear this.socket (liveSocket3).
  releaseStaleWrite();
  await flushMicrotasks();
  assert.equal(staleSocket3Closed >= 1, true);

  // Subsequent subscribe must still reach liveSocket3.
  streamC.subscribe("BTC-USD");
  await flushMicrotasks();
  assert.deepEqual(liveSocket3.writes, [
    '{"subscribe":["AAPL"]}',
    '{"subscribe":["BTC-USD"]}',
  ]);
  streamC.close();
});
