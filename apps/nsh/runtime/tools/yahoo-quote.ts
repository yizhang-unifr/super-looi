import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

export interface YahooEffects {
  fetch?: typeof fetch;
}

export interface YahooFailure {
  stage: string;
  code: string | number;
  reason: string;
  body?: string;
}

export interface YahooQuoteReceipt {
  symbol: string;
  regularMarketPrice: number;
  currency: string;
  regularMarketTime: number;
  exchangeName?: string;
  fullExchangeName?: string;
  instrumentType?: string;
  marketState?: string;
  previousClose?: number;
  chartPreviousClose?: number;
}

export type YahooQuoteOutcome = YahooQuoteReceipt | { failure: YahooFailure };

const YAHOO_CHART_BASE = "https://query2.finance.yahoo.com/v8/finance/chart";
const YAHOO_BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
const YAHOO_SYMBOL_RE = /^[A-Za-z0-9.^=-]{1,32}$/;
const REQUEST_TIMEOUT_MS = 15_000;

export const YAHOO_QUOTE_DESCRIPTION =
  "Fetch latest quote metadata (regularMarketPrice and regularMarketTime) for a ticker via a single Yahoo Finance chart GET. When the user speaks a company or asset name, translate it into a Yahoo ticker symbol first (for example Apple -> AAPL, S&P 500 -> ^GSPC, Tencent -> 0700.HK). Yahoo has no official real-time market data API and many symbols—especially options—are delayed; do not describe the returned figure as an exchange-licensed real-time price.";

const yahooQuoteParams = obj({
  symbol: str({
    description:
      "Yahoo Finance ticker symbol (1 to 32 characters of A-Z, 0-9, '.', '^', '=', or '-', e.g. 'AAPL', '^GSPC', 'BTC-USD', '0700.HK').",
  }),
});

/** Validates and uppercases an ASCII Yahoo Finance ticker symbol; returns null when invalid. */
export function parseYahooSymbol(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!YAHOO_SYMBOL_RE.test(trimmed) || trimmed === "." || trimmed === "..") {
    return null;
  }
  return trimmed.toUpperCase();
}

function fail(
  stage: string,
  code: string | number,
  reason: string,
  body?: string,
): { failure: YahooFailure } {
  return {
    failure: {
      stage,
      code,
      reason,
      ...(body !== undefined ? { body } : {}),
    },
  };
}

function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

function extractFetchFailure(
  error: unknown,
  callerSignal?: AbortSignal,
): { failure: YahooFailure } {
  if (callerSignal?.aborted) {
    return fail("yahoo.quote.fetch", "ERR_ABORTED", "Yahoo chart request was aborted");
  }
  if (error && typeof error === "object") {
    const errObj = error as {
      name?: unknown;
      code?: unknown;
      errno?: unknown;
      message?: unknown;
    };
    if (errObj.name === "TimeoutError") {
      return fail(
        "yahoo.quote.fetch",
        "ETIMEDOUT",
        `Yahoo chart request timed out after ${REQUEST_TIMEOUT_MS}ms`,
      );
    }
    const rawCode =
      (typeof errObj.code === "string" && errObj.code.length > 0) ||
      typeof errObj.code === "number"
        ? errObj.code
        : (typeof errObj.errno === "string" && errObj.errno.length > 0) ||
            typeof errObj.errno === "number"
          ? errObj.errno
          : "ERR_YAHOO_NETWORK";
    const rawReason =
      typeof errObj.message === "string" && errObj.message
        ? errObj.message
        : String(error);
    return fail("yahoo.quote.fetch", rawCode, rawReason);
  }
  return fail("yahoo.quote.fetch", "ERR_YAHOO_NETWORK", String(error));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChartResponse(
  bodyText: string,
  requestedSymbol: string,
): YahooQuoteOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (error) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_INVALID_JSON",
      error instanceof Error ? error.message : String(error),
      bodyText,
    );
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.chart)) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing chart object in Yahoo response",
      bodyText,
    );
  }

  const chart = parsed.chart;
  if (isPlainObject(chart.error)) {
    const errCode =
      (typeof chart.error.code === "string" && chart.error.code.length > 0) ||
      typeof chart.error.code === "number"
        ? chart.error.code
        : "ERR_YAHOO_CHART_ERROR";
    const errReason =
      typeof chart.error.description === "string" && chart.error.description.length > 0
        ? chart.error.description
        : JSON.stringify(chart.error);
    return fail("yahoo.quote.chart", errCode, errReason, bodyText);
  }

  const firstResult = Array.isArray(chart.result) ? chart.result[0] : undefined;
  const meta = isPlainObject(firstResult) ? firstResult.meta : undefined;
  if (!isPlainObject(meta)) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing chart.result[0].meta",
      bodyText,
    );
  }

  const regularMarketPrice = finiteNumber(meta.regularMarketPrice);
  if (regularMarketPrice === undefined) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing or invalid chart.result[0].meta.regularMarketPrice",
      bodyText,
    );
  }

  const currency = nonEmptyString(meta.currency);
  if (currency === undefined) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing or empty chart.result[0].meta.currency",
      bodyText,
    );
  }

  const regularMarketTime = finiteNumber(meta.regularMarketTime);
  if (regularMarketTime === undefined) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing or invalid chart.result[0].meta.regularMarketTime",
      bodyText,
    );
  }

  const exchangeName = nonEmptyString(meta.exchangeName);
  const fullExchangeName = nonEmptyString(meta.fullExchangeName);
  if (exchangeName === undefined && fullExchangeName === undefined) {
    return fail(
      "yahoo.quote.parse",
      "ERR_YAHOO_CHART_SHAPE",
      "missing both chart.result[0].meta.exchangeName and chart.result[0].meta.fullExchangeName",
      bodyText,
    );
  }

  const symbol = nonEmptyString(meta.symbol) ?? requestedSymbol;
  const instrumentType = nonEmptyString(meta.instrumentType);
  const marketState = nonEmptyString(meta.marketState);
  const previousClose = finiteNumber(meta.previousClose);
  const chartPreviousClose = finiteNumber(meta.chartPreviousClose);

  return {
    symbol,
    regularMarketPrice,
    currency,
    regularMarketTime,
    ...(exchangeName !== undefined ? { exchangeName } : {}),
    ...(fullExchangeName !== undefined ? { fullExchangeName } : {}),
    ...(instrumentType !== undefined ? { instrumentType } : {}),
    ...(marketState !== undefined ? { marketState } : {}),
    ...(previousClose !== undefined ? { previousClose } : {}),
    ...(chartPreviousClose !== undefined ? { chartPreviousClose } : {}),
  };
}

/** Executes a single Yahoo Finance chart GET and extracts quote metadata. */
export async function executeYahooQuote(
  params: Record<string, unknown>,
  effects: YahooEffects = {},
  signal?: AbortSignal,
): Promise<YahooQuoteOutcome> {
  const symbol = parseYahooSymbol(params.symbol);
  if (symbol === null) {
    return fail(
      "yahoo.quote.validate",
      "ERR_INVALID_ARGUMENT",
      "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen",
    );
  }

  if (signal?.aborted) {
    return fail("yahoo.quote.fetch", "ERR_ABORTED", "Yahoo chart request was aborted");
  }

  const fetcher = effects.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof fetcher !== "function") {
    return fail(
      "yahoo.quote.fetch",
      "ERR_YAHOO_FETCH_UNAVAILABLE",
      "globalThis.fetch is unavailable in this runtime environment",
    );
  }

  const url = `${YAHOO_CHART_BASE}/${encodeURIComponent(symbol)}?interval=1d&range=1d&includePrePost=false`;

  let response: Awaited<ReturnType<typeof fetcher>>;
  try {
    response = await fetcher(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": YAHOO_BROWSER_UA,
      },
      redirect: "error",
      signal: buildRequestSignal(REQUEST_TIMEOUT_MS, signal),
    });
  } catch (error) {
    return extractFetchFailure(error, signal);
  }

  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (error) {
    return extractFetchFailure(error, signal);
  }

  if (!response.ok) {
    return fail(
      "yahoo.quote.http",
      response.status,
      `Yahoo chart HTTP ${response.status}`,
      bodyText,
    );
  }

  return parseChartResponse(bodyText, symbol);
}

function piSuccess(receipt: YahooQuoteReceipt) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
    details: receipt,
  };
}

function piFailure(outcome: { failure: YahooFailure }) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
    details: outcome,
    isError: true,
  };
}

/** Creates the Pi Agent `yahoo_quote` tool. */
export function createYahooQuoteTool(
  effects: YahooEffects = {},
): AgentTool<typeof yahooQuoteParams> {
  return {
    name: "yahoo_quote",
    label: "Yahoo Quote",
    description: YAHOO_QUOTE_DESCRIPTION,
    parameters: yahooQuoteParams,
    executionMode: "sequential",
    execute: async (_callId, params, signal) => {
      const outcome = await executeYahooQuote(
        params as Record<string, unknown>,
        effects,
        signal,
      );
      return "failure" in outcome ? piFailure(outcome) : piSuccess(outcome);
    },
  };
}
