import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createYahooQuoteTool,
  executeYahooQuote,
  type YahooEffects,
} from "../runtime/tools/yahoo-quote.js";
import { createVoiceYahooQuote } from "../runtime/voice/tools/yahoo-quote.js";

const EXPECTED_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";

function makeJsonResponse(body: unknown, status = 200): Response {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(raw, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const AAPL_META_FIXTURE = {
  chart: {
    result: [
      {
        meta: {
          currency: "USD",
          symbol: "AAPL",
          exchangeName: "NMS",
          fullExchangeName: "NasdaqGS",
          instrumentType: "EQUITY",
          regularMarketTime: 1732737600,
          regularMarketPrice: 228.52,
          previousClose: 228.22,
          chartPreviousClose: 228.22,
        },
        timestamp: [1732737600],
        indicators: { quote: [{ close: [228.52] }] },
      },
    ],
    error: null,
  },
};

test("1 & 2. normalizes lowercase symbol, sends exact query2 URL/headers without cookie or crumb, and parses AAPL meta without marketState", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const effects: YahooEffects = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return makeJsonResponse(AAPL_META_FIXTURE);
    }) as typeof fetch,
  };

  const outcome = await executeYahooQuote({ symbol: "aapl" }, effects);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]?.url,
    "https://query2.finance.yahoo.com/v8/finance/chart/AAPL?interval=1d&range=1d&includePrePost=false",
  );
  assert.equal(calls[0]?.init?.method, "GET");
  assert.equal(calls[0]?.init?.redirect, "error");
  const headers = new Headers(calls[0]?.init?.headers);
  assert.equal(headers.get("Accept"), "application/json");
  assert.equal(headers.get("User-Agent"), EXPECTED_UA);
  assert.equal(headers.has("Cookie"), false);
  assert.doesNotMatch(calls[0]!.url, /crumb/i);

  assert.deepEqual(outcome, {
    symbol: "AAPL",
    regularMarketPrice: 228.52,
    currency: "USD",
    regularMarketTime: 1732737600,
    exchangeName: "NMS",
    fullExchangeName: "NasdaqGS",
    instrumentType: "EQUITY",
    previousClose: 228.22,
    chartPreviousClose: 228.22,
  });
  assert.equal("marketState" in outcome, false);
  assert.doesNotMatch(JSON.stringify(outcome), /realtime/i);
});

test("1b. encodes caret and allows valid Yahoo ticker characters (^GSPC, BRK-B, BTC-USD, EURUSD=X, 0700.HK, ES=F)", async () => {
  const urls: string[] = [];
  const effects: YahooEffects = {
    fetch: (async (input: string | URL | Request) => {
      urls.push(String(input));
      return makeJsonResponse({
        chart: {
          result: [
            {
              meta: {
                currency: "USD",
                regularMarketPrice: 6000.5,
                regularMarketTime: 1732737600,
                exchangeName: "SNP",
              },
            },
          ],
          error: null,
        },
      });
    }) as typeof fetch,
  };

  for (const sym of ["^GSPC", "BRK-B", "BTC-USD", "EURUSD=X", "0700.HK", "ES=F"]) {
    const res = await executeYahooQuote({ symbol: sym }, effects);
    assert.ok(!("failure" in res), `Expected success for ${sym}`);
    assert.equal(res.symbol, sym);
  }
  assert.equal(
    urls[0],
    "https://query2.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=1d&range=1d&includePrePost=false",
  );
});

test("3. copies meta.marketState verbatim when present as a non-empty string", async () => {
  const effects: YahooEffects = {
    fetch: (async () =>
      makeJsonResponse({
        chart: {
          result: [
            {
              meta: {
                symbol: "AAPL",
                currency: "USD",
                regularMarketPrice: 228.52,
                regularMarketTime: 1732737600,
                exchangeName: "NMS",
                marketState: "REGULAR",
              },
            },
          ],
          error: null,
        },
      })) as typeof fetch,
  };

  const res = await executeYahooQuote({ symbol: "AAPL" }, effects);
  assert.ok(!("failure" in res));
  assert.equal(res.marketState, "REGULAR");
});

test("4. succeeds with fullExchangeName alone and omits exchangeName key", async () => {
  const effects: YahooEffects = {
    fetch: (async () =>
      makeJsonResponse({
        chart: {
          result: [
            {
              meta: {
                symbol: "VWCE.DE",
                currency: "EUR",
                regularMarketPrice: 132.4,
                regularMarketTime: 1732737600,
                fullExchangeName: "XETRA",
              },
            },
          ],
          error: null,
        },
      })) as typeof fetch,
  };

  const res = await executeYahooQuote({ symbol: "VWCE.DE" }, effects);
  assert.ok(!("failure" in res));
  assert.equal(res.fullExchangeName, "XETRA");
  assert.equal("exchangeName" in res, false);
});

test("5. missing price, empty currency, string regularMarketTime, or missing both exchange names returns ERR_YAHOO_CHART_SHAPE with raw body", async () => {
  const badMetas = [
    {
      label: "missing price",
      expectedPath: "chart.result[0].meta.regularMarketPrice",
      meta: { currency: "USD", regularMarketTime: 1732737600, exchangeName: "NMS" },
    },
    {
      label: "empty currency",
      expectedPath: "chart.result[0].meta.currency",
      meta: { regularMarketPrice: 100, currency: "", regularMarketTime: 1732737600, exchangeName: "NMS" },
    },
    {
      label: "string regularMarketTime",
      expectedPath: "chart.result[0].meta.regularMarketTime",
      meta: { regularMarketPrice: 100, currency: "USD", regularMarketTime: "1732737600", exchangeName: "NMS" },
    },
    {
      label: "missing both exchange names",
      expectedPath: "exchangeName",
      meta: { regularMarketPrice: 100, currency: "USD", regularMarketTime: 1732737600 },
    },
  ];

  for (const item of badMetas) {
    const raw = JSON.stringify({ chart: { result: [{ meta: item.meta }], error: null } });
    const effects: YahooEffects = {
      fetch: (async () => makeJsonResponse(raw)) as typeof fetch,
    };
    const res = await executeYahooQuote({ symbol: "AAPL" }, effects);
    assert.ok("failure" in res, `Expected shape failure for ${item.label}`);
    assert.equal(res.failure.stage, "yahoo.quote.parse");
    assert.equal(res.failure.code, "ERR_YAHOO_CHART_SHAPE");
    assert.ok(
      res.failure.reason.includes(item.expectedPath),
      `Expected reason to include ${item.expectedPath}, got ${res.failure.reason}`,
    );
    assert.equal(res.failure.body, raw);
  }
});

test("5b. invalid JSON returns ERR_YAHOO_INVALID_JSON with raw body", async () => {
  const raw = "<html>not json</html>";
  const effects: YahooEffects = {
    fetch: (async () => makeJsonResponse(raw, 200)) as typeof fetch,
  };
  const res = await executeYahooQuote({ symbol: "AAPL" }, effects);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "yahoo.quote.parse");
  assert.equal(res.failure.code, "ERR_YAHOO_INVALID_JSON");
  assert.equal(res.failure.body, raw);
});

test("6. HTTP 429 preserves status code and 'Too Many Requests' body without timeout or realtime wording", async () => {
  const effects: YahooEffects = {
    fetch: (async () => new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/html" } })) as typeof fetch,
  };

  const res = await executeYahooQuote({ symbol: "AAPL" }, effects);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "yahoo.quote.http");
  assert.equal(res.failure.code, 429);
  assert.equal(res.failure.body, "Too Many Requests");
  assert.doesNotMatch(res.failure.reason, /timeout/i);
  assert.doesNotMatch(res.failure.reason, /realtime/i);
});

test("7. HTTP 200 with chart.error returns yahoo.quote.chart with error code, description, and raw body", async () => {
  const raw = JSON.stringify({
    chart: {
      result: null,
      error: {
        code: "Not Found",
        description: "No data found, symbol may be delisted",
      },
    },
  });
  const effects: YahooEffects = {
    fetch: (async () => makeJsonResponse(raw, 200)) as typeof fetch,
  };

  const res = await executeYahooQuote({ symbol: "NOSUCHTICKER" }, effects);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "yahoo.quote.chart");
  assert.equal(res.failure.code, "Not Found");
  assert.equal(res.failure.reason, "No data found, symbol may be delisted");
  assert.equal(res.failure.body, raw);
});

test("8. distinguishes TimeoutError, caller abort, and ECONNREFUSED at yahoo.quote.fetch", async () => {
  const timeoutEffects: YahooEffects = {
    fetch: (async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch,
  };
  const timeoutRes = await executeYahooQuote({ symbol: "AAPL" }, timeoutEffects);
  assert.ok("failure" in timeoutRes);
  assert.equal(timeoutRes.failure.stage, "yahoo.quote.fetch");
  assert.equal(timeoutRes.failure.code, "ETIMEDOUT");
  assert.match(timeoutRes.failure.reason, /15000/);

  const controller = new AbortController();
  const abortEffects: YahooEffects = {
    fetch: (async () => {
      controller.abort();
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch,
  };
  const abortRes = await executeYahooQuote({ symbol: "AAPL" }, abortEffects, controller.signal);
  assert.ok("failure" in abortRes);
  assert.equal(abortRes.failure.stage, "yahoo.quote.fetch");
  assert.equal(abortRes.failure.code, "ERR_ABORTED");

  const netEffects: YahooEffects = {
    fetch: (async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    }) as typeof fetch,
  };
  const netRes = await executeYahooQuote({ symbol: "AAPL" }, netEffects);
  assert.ok("failure" in netRes);
  assert.equal(netRes.failure.stage, "yahoo.quote.fetch");
  assert.equal(netRes.failure.code, "ECONNREFUSED");
});

test("9. invalid symbols fail validation without calling fetch", async () => {
  let fetchCalls = 0;
  const effects: YahooEffects = {
    fetch: (async () => {
      fetchCalls++;
      return makeJsonResponse(AAPL_META_FIXTURE);
    }) as typeof fetch,
  };

  for (const bad of ["AA PL", "", "   ", ".", "..", "../AAPL", "AAPL?x=1", "AAPL#frag", "ß", "A".repeat(33)]) {
    const res = await executeYahooQuote({ symbol: bad }, effects);
    assert.ok("failure" in res, `Expected validation failure for ${JSON.stringify(bad)}`);
    assert.equal(res.failure.stage, "yahoo.quote.validate");
    assert.equal(res.failure.code, "ERR_INVALID_ARGUMENT");
  }
  assert.equal(fetchCalls, 0);
});

test("9b. omits wrong-typed optional fields and falls back on sparse chart.error", async () => {
  const mixedEffects: YahooEffects = {
    fetch: (async () =>
      makeJsonResponse({
        chart: {
          result: [
            {
              meta: {
                symbol: "AAPL",
                currency: "USD",
                regularMarketPrice: 228.52,
                regularMarketTime: 1732737600,
                exchangeName: "NMS",
                marketState: 123,
                previousClose: "228.22",
                instrumentType: "   ",
              },
            },
          ],
          error: null,
        },
      })) as typeof fetch,
  };
  const mixedRes = await executeYahooQuote({ symbol: "AAPL" }, mixedEffects);
  assert.ok(!("failure" in mixedRes));
  assert.equal("marketState" in mixedRes, false);
  assert.equal("previousClose" in mixedRes, false);
  assert.equal("instrumentType" in mixedRes, false);

  const sparseErrRaw = JSON.stringify({ chart: { result: null, error: { detail: "bad" } } });
  const sparseErrEffects: YahooEffects = {
    fetch: (async () => makeJsonResponse(sparseErrRaw, 200)) as typeof fetch,
  };
  const errRes = await executeYahooQuote({ symbol: "BAD" }, sparseErrEffects);
  assert.ok("failure" in errRes);
  assert.equal(errRes.failure.stage, "yahoo.quote.chart");
  assert.equal(errRes.failure.code, "ERR_YAHOO_CHART_ERROR");
  assert.equal(errRes.failure.reason, JSON.stringify({ detail: "bad" }));
  assert.equal(errRes.failure.body, sparseErrRaw);
});

test("10. Pi tool and Voice tool produce identical model-visible JSON for success and failure", async () => {
  const okEffects: YahooEffects = {
    fetch: (async () => makeJsonResponse(AAPL_META_FIXTURE)) as typeof fetch,
  };
  const piTool = createYahooQuoteTool(okEffects);
  const voiceTool = createVoiceYahooQuote(okEffects);

  const piOk = await piTool.execute("c1", { symbol: "AAPL" }, undefined);
  const voiceOk = await voiceTool.execute({ symbol: "AAPL" });
  assert.equal("isError" in piOk && Boolean(piOk.isError), false);
  const piOkText = piOk.content[0]?.type === "text" ? piOk.content[0].text : "";
  assert.equal(piOkText, JSON.stringify(voiceOk));
  assert.deepEqual(piOk.details, voiceOk);

  const failEffects: YahooEffects = {
    fetch: (async () => new Response("Too Many Requests", { status: 429 })) as typeof fetch,
  };
  const piFailTool = createYahooQuoteTool(failEffects);
  const voiceFailTool = createVoiceYahooQuote(failEffects);

  const piFail = await piFailTool.execute("c2", { symbol: "AAPL" }, undefined);
  const voiceFail = await voiceFailTool.execute({ symbol: "AAPL" });
  assert.equal(piFail.isError, true);
  const piFailText = piFail.content[0]?.type === "text" ? piFail.content[0].text : "";
  assert.equal(piFailText, JSON.stringify(voiceFail));
  assert.deepEqual(piFail.details, voiceFail);
  assert.equal(
    (piFail.details as { failure: { body?: string } }).failure.body,
    "Too Many Requests",
  );
});
