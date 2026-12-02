import { parseYahooSymbol } from "./tools/yahoo-quote.js";

export const YAHOO_STREAM_DEFAULT_URL =
  "wss://streamer.finance.yahoo.com/?version=2";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_THROTTLE_MS = 2_000;
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 15_000;

export interface YahooStreamSocket {
  read(): Promise<string | Uint8Array | null>;
  write(value: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export type YahooStreamConnect = (
  url: string,
  options: { headers: Record<string, string> },
) => Promise<YahooStreamSocket>;

export interface YahooStreamFailure {
  stage: string;
  code: string | number;
  reason: string;
}

export interface YahooPricingData {
  id: string;
  price: number;
  time: number;
  currency: string;
  exchange: string;
}

export type YahooPricingDecodeResult =
  | { ok: true; data: YahooPricingData }
  | { ok: false; failure: YahooStreamFailure };

export interface YahooStreamController {
  subscribe(symbol: string): string[];
  unsubscribe(symbol: string): string[];
  subscribed(): string[];
}

export interface YahooStreamOptions {
  connect?: YahooStreamConnect;
  url?: string;
  heartbeatIntervalMs?: number;
  throttleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onMarketNote?: (line: string) => void;
  onError?: (failure: YahooStreamFailure) => void;
}

const BASE64_TABLE = new Int16Array(128).fill(-1);
{
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i += 1) {
    BASE64_TABLE[alphabet.charCodeAt(i)] = i;
  }
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function protoFailure(reason: string): { ok: false; failure: YahooStreamFailure } {
  return {
    ok: false,
    failure: {
      stage: "yahoo.stream.decode",
      code: "ERR_YAHOO_PROTO",
      reason,
    },
  };
}

function decodeBase64Strict(raw: string): Uint8Array {
  const input = raw.trim();
  if (input.length === 0) {
    throw new Error("Empty base64 payload");
  }
  if (input.length % 4 !== 0) {
    throw new Error(`Invalid base64 length ${input.length}`);
  }
  let padding = 0;
  if (input.endsWith("==")) padding = 2;
  else if (input.endsWith("=")) padding = 1;

  const outLen = (input.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outPos = 0;

  for (let i = 0; i < input.length; i += 4) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    const c3 = input.charCodeAt(i + 3);
    const isLast = i + 4 === input.length;

    const v0 = c0 < 128 ? BASE64_TABLE[c0] : -1;
    const v1 = c1 < 128 ? BASE64_TABLE[c1] : -1;
    const v2 = c2 === 61 && isLast && padding >= 2 ? 0 : c2 < 128 ? BASE64_TABLE[c2] : -1;
    const v3 = c3 === 61 && isLast && padding >= 1 ? 0 : c3 < 128 ? BASE64_TABLE[c3] : -1;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error(`Invalid base64 character at offset ${i}`);
    }

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (triple >> 16) & 0xff;
    if (outPos < outLen) out[outPos++] = (triple >> 8) & 0xff;
    if (outPos < outLen) out[outPos++] = triple & 0xff;
  }

  return out;
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;

  for (let i = 0; i < 10; i += 1) {
    if (pos >= bytes.length) {
      throw new Error("Truncated protobuf varint");
    }
    const byte = bytes[pos++];
    if (i === 9 && byte > 1) {
      throw new Error("Protobuf varint overflow");
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  throw new Error("Unterminated protobuf varint");
}

function readLengthDelimited(
  bytes: Uint8Array,
  offset: number,
): { slice: Uint8Array; nextOffset: number } {
  const { value: rawLen, nextOffset } = readVarint(bytes, offset);
  const len = Number(rawLen);
  if (!Number.isSafeInteger(len) || len < 0 || nextOffset + len > bytes.length) {
    throw new Error(`Truncated length-delimited protobuf field (length ${rawLen.toString()})`);
  }
  return {
    slice: bytes.subarray(nextOffset, nextOffset + len),
    nextOffset: nextOffset + len,
  };
}

/** Decodes Yahoo Finance PricingData protobuf bytes, extracting only fields 1–5. */
export function decodeYahooPricingProto(bytes: Uint8Array): YahooPricingDecodeResult {
  if (bytes.length === 0) {
    return protoFailure("Empty protobuf message");
  }

  let id: string | undefined;
  let price: number | undefined;
  let time: number | undefined;
  let currency: string | undefined;
  let exchange: string | undefined;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;

  try {
    while (pos < bytes.length) {
      const tagRes = readVarint(bytes, pos);
      pos = tagRes.nextOffset;
      const tag = tagRes.value;
      const wireType = Number(tag & 0x7n);
      const fieldNumber = Number(tag >> 3n);
      if (fieldNumber <= 0) {
        return protoFailure(`Invalid protobuf field number ${fieldNumber}`);
      }

      if (fieldNumber === 1) {
        if (wireType !== 2) return protoFailure(`Unexpected wire type ${wireType} for field 1 (id)`);
        const field = readLengthDelimited(bytes, pos);
        pos = field.nextOffset;
        id = UTF8_DECODER.decode(field.slice);
      } else if (fieldNumber === 2) {
        if (wireType !== 5) return protoFailure(`Unexpected wire type ${wireType} for field 2 (price)`);
        if (pos + 4 > bytes.length) {
          return protoFailure("Truncated float32 for field 2 (price)");
        }
        price = view.getFloat32(pos, true);
        pos += 4;
      } else if (fieldNumber === 3) {
        if (wireType !== 0) return protoFailure(`Unexpected wire type ${wireType} for field 3 (time)`);
        const v = readVarint(bytes, pos);
        pos = v.nextOffset;
        // ZigZag decode 64-bit signed integer (sint64) using BigInt.
        const decoded = (v.value >> 1n) ^ -(v.value & 1n);
        const asNumber = Number(decoded);
        if (!Number.isSafeInteger(asNumber)) {
          return protoFailure(`PricingData field 3 (time) out of safe integer range: ${decoded.toString()}`);
        }
        time = asNumber;
      } else if (fieldNumber === 4) {
        if (wireType !== 2) return protoFailure(`Unexpected wire type ${wireType} for field 4 (currency)`);
        const field = readLengthDelimited(bytes, pos);
        pos = field.nextOffset;
        currency = UTF8_DECODER.decode(field.slice);
      } else if (fieldNumber === 5) {
        if (wireType !== 2) return protoFailure(`Unexpected wire type ${wireType} for field 5 (exchange)`);
        const field = readLengthDelimited(bytes, pos);
        pos = field.nextOffset;
        exchange = UTF8_DECODER.decode(field.slice);
      } else {
        // Skip unknown/unused fields (including field 13 short_name) strictly by wire type.
        if (wireType === 0) {
          pos = readVarint(bytes, pos).nextOffset;
        } else if (wireType === 1) {
          if (pos + 8 > bytes.length) {
            return protoFailure(`Truncated 64-bit field ${fieldNumber}`);
          }
          pos += 8;
        } else if (wireType === 2) {
          pos = readLengthDelimited(bytes, pos).nextOffset;
        } else if (wireType === 5) {
          if (pos + 4 > bytes.length) {
            return protoFailure(`Truncated 32-bit field ${fieldNumber}`);
          }
          pos += 4;
        } else {
          return protoFailure(`Unsupported protobuf wire type ${wireType} at field ${fieldNumber}`);
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return protoFailure(message);
  }

  if (!id) return protoFailure("Missing PricingData field 1 (id)");
  if (typeof price !== "number" || !Number.isFinite(price)) {
    return protoFailure("Missing or non-finite PricingData field 2 (price)");
  }
  if (typeof time !== "number" || !Number.isFinite(time)) {
    return protoFailure("Missing PricingData field 3 (time)");
  }
  if (!currency) return protoFailure("Missing PricingData field 4 (currency)");
  if (!exchange) return protoFailure("Missing PricingData field 5 (exchange)");

  return {
    ok: true,
    data: { id, price, time, currency, exchange },
  };
}

/** Strictly decodes a base64-encoded Yahoo Finance PricingData protobuf frame. */
export function decodeYahooPricingBase64(base64: string): YahooPricingDecodeResult {
  try {
    const bytes = decodeBase64Strict(base64);
    return decodeYahooPricingProto(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return protoFailure(message);
  }
}

/** Formats the model-visible single-line market note without short_name or realtime labels. */
export function formatMarketNote(data: YahooPricingData): string {
  return `Yahoo ${data.id} ${data.price} ${data.currency} ${data.exchange} ${data.time}`;
}

function extractSocketFailure(stage: string, error: unknown): YahooStreamFailure {
  if (error && typeof error === "object") {
    const err = error as { code?: unknown; message?: unknown };
    const code =
      (typeof err.code === "string" && err.code.length > 0) ||
      (typeof err.code === "number" && Number.isFinite(err.code))
        ? err.code
        : "ERR_YAHOO_STREAM";
    const reason =
      typeof err.message === "string" && err.message.length > 0
        ? err.message
        : String(error);
    return { stage, code, reason };
  }
  return { stage, code: "ERR_YAHOO_STREAM", reason: String(error) };
}

/**
 * Foreground-only Yahoo Finance WebSocket streamer owned by MobileRuntime.
 * Keeps subscriptions in memory only, closes immediately when leaving foreground,
 * resends subscribe heartbeats every 15s while connected, throttles notes to 2s/symbol,
 * and reconnects with 1s->2s->4s->8s->15s exponential backoff while foreground + subscribed.
 */
export class YahooStream implements YahooStreamController {
  private readonly url: string;
  private readonly heartbeatIntervalMs: number;
  private readonly throttleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly connectFn?: YahooStreamConnect;
  private readonly onMarketNote?: (line: string) => void;
  private readonly onError?: (failure: YahooStreamFailure) => void;

  private readonly symbols = new Set<string>();
  private readonly lastEmitMsBySymbol = new Map<string, number>();
  private foregroundActive = false;
  private closed = false;
  private socket?: YahooStreamSocket;
  private writeChain: Promise<void> = Promise.resolve();
  private connecting = false;
  private generation = 0;
  private reconnectAttempt = 0;
  private heartbeatTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private latestNote = "";
  private latestFailure?: YahooStreamFailure;

  constructor(options: YahooStreamOptions = {}) {
    this.connectFn = options.connect;
    this.url = options.url ?? YAHOO_STREAM_DEFAULT_URL;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.onMarketNote = options.onMarketNote;
    this.onError = options.onError;
  }

  subscribed(): string[] {
    return Array.from(this.symbols);
  }

  lastNote(): string {
    return this.latestNote;
  }

  lastFailure(): YahooStreamFailure | undefined {
    return this.latestFailure;
  }

  subscribe(rawSymbol: string): string[] {
    const symbol = parseYahooSymbol(rawSymbol);
    if (!symbol) {
      throw new Error(
        "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen",
      );
    }
    if (this.closed) return this.subscribed();

    const existed = this.symbols.has(symbol);
    this.symbols.add(symbol);

    if (this.foregroundActive) {
      if (this.socket) {
        if (!existed) {
          this.sendJson(this.socket, { subscribe: [symbol] });
        }
      } else if (!this.connecting) {
        this.clearReconnectTimer();
        void this.openConnection();
      }
    }
    return this.subscribed();
  }

  unsubscribe(rawSymbol: string): string[] {
    const symbol = parseYahooSymbol(rawSymbol);
    if (!symbol) {
      throw new Error(
        "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen",
      );
    }
    const existed = this.symbols.delete(symbol);
    this.lastEmitMsBySymbol.delete(symbol);

    if (this.symbols.size === 0) {
      const activeSocket = this.socket;
      this.generation += 1;
      this.connecting = false;
      this.clearHeartbeatTimer();
      this.clearReconnectTimer();
      this.socket = undefined;
      if (activeSocket) {
        if (existed) {
          const payload = JSON.stringify({ unsubscribe: [symbol] });
          this.writeChain = this.writeChain
            .catch(() => {})
            .then(() => activeSocket.write(payload))
            .catch(() => {})
            .finally(() => {
              void activeSocket.close().catch(() => {});
            });
        } else {
          void activeSocket.close().catch(() => {});
        }
      }
    } else if (this.socket && existed) {
      this.sendJson(this.socket, { unsubscribe: [symbol] });
    }
    return this.subscribed();
  }

  setForegroundActive(active: boolean): void {
    if (this.closed || this.foregroundActive === active) return;
    this.foregroundActive = active;
    if (!active) {
      this.disconnect();
      return;
    }
    this.reconnectAttempt = 0;
    if (this.symbols.size > 0 && !this.socket && !this.connecting) {
      void this.openConnection();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.foregroundActive = false;
    this.symbols.clear();
    this.lastEmitMsBySymbol.clear();
    this.disconnect();
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== undefined) {
      this.clearTimer(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private disconnect(): void {
    this.generation += 1;
    this.connecting = false;
    this.clearHeartbeatTimer();
    this.clearReconnectTimer();
    const activeSocket = this.socket;
    this.socket = undefined;
    if (activeSocket) {
      void activeSocket.close().catch(() => {});
    }
  }

  private recordFailure(failure: YahooStreamFailure): void {
    this.latestFailure = failure;
    this.onError?.(failure);
  }

  private enqueueWrite(socket: YahooStreamSocket, payload: string): Promise<void> {
    const task = this.writeChain
      .catch(() => {})
      .then(async () => {
        if (this.socket !== socket) return;
        await socket.write(payload);
      });
    this.writeChain = task.catch(() => {});
    return task;
  }

  private sendJson(socket: YahooStreamSocket, payload: Record<string, unknown>): void {
    void this.enqueueWrite(socket, JSON.stringify(payload)).catch((error) => {
      if (this.socket === socket) {
        this.recordFailure(extractSocketFailure("yahoo.stream.write", error));
        // Tear down half-open socket so the read loop exits into backoff reconnect.
        void socket.close().catch(() => {});
      }
    });
  }

  private armHeartbeat(gen: number, socket: YahooStreamSocket): void {
    this.clearHeartbeatTimer();
    if (
      gen !== this.generation ||
      this.closed ||
      !this.foregroundActive ||
      this.symbols.size === 0 ||
      this.socket !== socket
    ) {
      return;
    }
    this.heartbeatTimer = this.setTimer(() => {
      this.heartbeatTimer = undefined;
      if (
        gen !== this.generation ||
        this.closed ||
        !this.foregroundActive ||
        this.symbols.size === 0 ||
        this.socket !== socket
      ) {
        return;
      }
      this.sendJson(socket, { subscribe: this.subscribed() });
      this.armHeartbeat(gen, socket);
    }, this.heartbeatIntervalMs);
  }

  private scheduleReconnect(gen: number): void {
    if (
      gen !== this.generation ||
      this.closed ||
      !this.foregroundActive ||
      this.symbols.size === 0
    ) {
      return;
    }
    this.clearReconnectTimer();
    const delayMs = Math.min(
      this.backoffBaseMs * 2 ** this.reconnectAttempt,
      this.backoffMaxMs,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = undefined;
      if (
        gen !== this.generation ||
        this.closed ||
        !this.foregroundActive ||
        this.symbols.size === 0
      ) {
        return;
      }
      void this.openConnection();
    }, delayMs);
  }

  private handleIncomingFrame(frame: string | Uint8Array): void {
    let decoded: YahooPricingDecodeResult;
    if (typeof frame === "string") {
      const trimmed = frame.trim();
      if (trimmed.startsWith("{")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          this.recordFailure(
            protoFailure(error instanceof Error ? error.message : String(error)).failure,
          );
          return;
        }
        if (parsed && typeof parsed === "object") {
          const envelope = parsed as { type?: unknown; message?: unknown };
          if (
            (envelope.type === undefined || envelope.type === "pricing") &&
            typeof envelope.message === "string"
          ) {
            decoded = decodeYahooPricingBase64(envelope.message);
          } else {
            // Non-pricing JSON control envelope (e.g. heartbeat); ignore silently.
            return;
          }
        } else {
          return;
        }
      } else {
        decoded = decodeYahooPricingBase64(trimmed);
      }
    } else {
      decoded = decodeYahooPricingProto(frame);
    }

    if (!decoded.ok) {
      this.recordFailure(decoded.failure);
      return;
    }

    // Valid decoded pricing frame resets reconnect backoff.
    this.reconnectAttempt = 0;

    if (!this.foregroundActive || this.closed) return;
    const normalizedId = decoded.data.id.toUpperCase();
    if (!this.symbols.has(normalizedId)) return;

    const currentMs = this.now();
    const lastEmit = this.lastEmitMsBySymbol.get(normalizedId);
    if (lastEmit !== undefined && currentMs - lastEmit < this.throttleMs) {
      return;
    }
    this.lastEmitMsBySymbol.set(normalizedId, currentMs);

    const line = formatMarketNote(decoded.data);
    this.latestNote = line;
    this.onMarketNote?.(line);
  }

  private async openConnection(): Promise<void> {
    if (this.closed || !this.foregroundActive || this.symbols.size === 0) return;
    if (!this.connectFn) {
      this.recordFailure({
        stage: "yahoo.stream.connect",
        code: "ERR_YAHOO_STREAM_UNAVAILABLE",
        reason: "WebSocket connect is not configured",
      });
      return;
    }

    const gen = ++this.generation;
    this.connecting = true;
    this.clearReconnectTimer();

    let socket: YahooStreamSocket;
    try {
      socket = await this.connectFn(this.url, { headers: {} });
    } catch (error) {
      if (gen !== this.generation) return;
      this.connecting = false;
      this.recordFailure(extractSocketFailure("yahoo.stream.connect", error));
      this.scheduleReconnect(gen);
      return;
    }

    if (gen !== this.generation) {
      void socket.close().catch(() => {});
      return;
    }

    this.connecting = false;

    if (this.closed || !this.foregroundActive || this.symbols.size === 0) {
      void socket.close().catch(() => {});
      return;
    }

    this.socket = socket;
    this.writeChain = Promise.resolve();

    try {
      await this.enqueueWrite(socket, JSON.stringify({ subscribe: this.subscribed() }));
    } catch (error) {
      if (gen !== this.generation) {
        void socket.close().catch(() => {});
        return;
      }
      this.recordFailure(extractSocketFailure("yahoo.stream.write", error));
      this.clearHeartbeatTimer();
      if (this.socket === socket) {
        this.socket = undefined;
      }
      void socket.close().catch(() => {});
      this.scheduleReconnect(gen);
      return;
    }

    if (gen !== this.generation) {
      void socket.close().catch(() => {});
      return;
    }

    if (this.closed || !this.foregroundActive || this.symbols.size === 0) {
      if (this.socket === socket) {
        this.socket = undefined;
      }
      void socket.close().catch(() => {});
      return;
    }

    this.armHeartbeat(gen, socket);

    try {
      while (
        gen === this.generation &&
        !this.closed &&
        this.foregroundActive &&
        this.symbols.size > 0
      ) {
        const frame = await socket.read();
        if (gen !== this.generation) return;
        if (frame === null) {
          break;
        }
        this.handleIncomingFrame(frame);
      }
    } catch (error) {
      if (gen !== this.generation) return;
      this.recordFailure(extractSocketFailure("yahoo.stream.read", error));
    } finally {
      if (gen === this.generation) {
        this.clearHeartbeatTimer();
        if (this.socket === socket) {
          this.socket = undefined;
        }
        void socket.close().catch(() => {});
        this.scheduleReconnect(gen);
      }
    }
  }
}
