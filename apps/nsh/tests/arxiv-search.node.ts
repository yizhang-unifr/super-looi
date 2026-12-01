import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  createArxivSearchTool,
  executeArxivSearch,
  resetArxivSearchGateForTests,
  type ArxivEffects,
} from "../runtime/tools/arxiv-search.js";
import { createVoiceArxivSearch } from "../runtime/voice/tools/arxiv-search.js";

const SAMPLE_ATOM_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query: ti:transformer</title>
  <entry>
    <id>http://arxiv.org/abs/1234.5678v2</id>
    <title>A Title
      with   space</title>
    <summary>  Line one &amp;
      line two  </summary>
    <author><name>Ada   Lovelace</name></author>
    <author><name>Alan
      Turing</name></author>
    <link href="http://arxiv.org/abs/1234.5678v2" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1234.5678v2" rel="related" type="application/pdf"/>
  </entry>
</feed>`;

const EMPTY_ATOM_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query: nothing</title>
</feed>`;

const PREFIXED_ATOM_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
  <atom:entry>
    <atom:id>https://arxiv.org/abs/2401.00001v1</atom:id>
    <atom:title>Prefixed &lt;Atom&gt; &#x26; &#39;Title&#39;</atom:title>
    <atom:summary>Prefixed summary</atom:summary>
    <atom:author><atom:name>Grace Hopper</atom:name></atom:author>
    <atom:link rel="alternate" href="https://arxiv.org/abs/2401.00001v1"/>
    <atom:link href="https://arxiv.org/pdf/2401.00001v1.pdf"/>
  </atom:entry>
</atom:feed>`;

const NO_PDF_ATOM_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2501.99999v1</id>
    <title>No PDF Entry</title>
    <summary>Only alternate link here.</summary>
    <author><name>Claude Shannon</name></author>
    <link rel="alternate" type="text/html" href="http://arxiv.org/abs/2501.99999v1"/>
  </entry>
</feed>`;

function makeResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/atom+xml; charset=utf-8" },
  });
}

beforeEach(() => {
  resetArxivSearchGateForTests();
});

test("1 & 2. default max_results=5 sends exact URL/headers and parses Atom fixture fields", async () => {
  resetArxivSearchGateForTests();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return makeResponse(SAMPLE_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const outcome = await executeArxivSearch({ search_query: "ti:transformer" }, effects);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]?.url,
    "https://export.arxiv.org/api/query?search_query=ti%3Atransformer&start=0&max_results=5",
  );
  assert.equal(calls[0]?.init?.method, "GET");
  assert.equal(calls[0]?.init?.redirect, "error");
  const headers = new Headers(calls[0]?.init?.headers);
  assert.equal(headers.get("Accept"), "application/atom+xml");
  assert.equal(headers.get("User-Agent"), "Super-LOOI");

  assert.deepEqual(outcome, {
    count: 1,
    results: [
      {
        title: "A Title with space",
        authors: ["Ada Lovelace", "Alan Turing"],
        abstract: "Line one & line two",
        arxivId: "1234.5678v2",
        abstractUrl: "http://arxiv.org/abs/1234.5678v2",
        pdfUrl: "http://arxiv.org/pdf/1234.5678v2",
      },
    ],
  });
});

test("3. invalid search_query and max_results fail validation without calling fetch", async () => {
  resetArxivSearchGateForTests();
  let fetchCalls = 0;
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => {
      fetchCalls++;
      return makeResponse(SAMPLE_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const invalidCases: Array<Record<string, unknown>> = [
    { search_query: "ti:transformer", max_results: 6 },
    { search_query: "ti:transformer", max_results: "0" },
    { search_query: "ti:transformer", max_results: "1.5" },
    { search_query: "" },
    { search_query: "   " },
    { search_query: "a".repeat(1025) },
  ];

  for (const params of invalidCases) {
    const res = await executeArxivSearch(params, effects);
    assert.ok("failure" in res, `Expected failure for ${JSON.stringify(params)}`);
    assert.equal(res.failure.code, "ERR_INVALID_ARGUMENT");
    assert.equal(res.failure.stage, "arxiv.search.validate");
  }
  assert.equal(fetchCalls, 0);
});

test("4. valid Atom feed with zero entries succeeds with count=0", async () => {
  resetArxivSearchGateForTests();
  let fetchCalls = 0;
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => {
      fetchCalls++;
      return makeResponse(EMPTY_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "all:nonexistent" }, effects);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(res, { count: 0, results: [] });
});

test("5. HTTP 429 preserves status code and raw body without rewriting as timeout", async () => {
  resetArxivSearchGateForTests();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse("slow down", 429)) as typeof fetch,
  };

  const tool = createArxivSearchTool(effects);
  const piRes = await tool.execute("call_429", { search_query: "ti:llm" }, undefined);
  assert.equal(piRes.isError, true);
  const details = piRes.details as { failure: { stage: string; code: number; reason: string; body: string } };
  assert.equal(details.failure.code, 429);
  assert.equal(details.failure.stage, "arxiv.search.http");
  assert.equal(details.failure.body, "slow down");
  assert.doesNotMatch(details.failure.reason, /timeout/i);
});

test("6. non-XML response returns ERR_ARXIV_INVALID_ATOM with raw body", async () => {
  resetArxivSearchGateForTests();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse("not xml", 200)) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "ti:llm" }, effects);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "arxiv.search.parse");
  assert.equal(res.failure.code, "ERR_ARXIV_INVALID_ATOM");
  assert.equal(res.failure.body, "not xml");
});

test("7. TimeoutError without caller abort returns ETIMEDOUT at arxiv.search.fetch", async () => {
  resetArxivSearchGateForTests();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "ti:llm" }, effects);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "arxiv.search.fetch");
  assert.equal(res.failure.code, "ETIMEDOUT");
  assert.match(res.failure.reason, /15000/);
});

test("8. caller AbortSignal aborted returns ERR_ABORTED even when error.name is TimeoutError", async () => {
  resetArxivSearchGateForTests();
  const controller = new AbortController();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => {
      controller.abort();
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "ti:llm" }, effects, controller.signal);
  assert.ok("failure" in res);
  assert.equal(res.failure.stage, "arxiv.search.fetch");
  assert.equal(res.failure.code, "ERR_ABORTED");
});

test("9. single-flight queue prevents concurrent second fetch until first finishes", async () => {
  resetArxivSearchGateForTests();
  let fetchCalls = 0;
  let markFirstFetchStarted!: () => void;
  const firstFetchStarted = new Promise<void>((resolve) => {
    markFirstFetchStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let currentNow = 0;

  const effects: ArxivEffects = {
    now: () => currentNow,
    sleep: async (ms) => {
      currentNow += ms;
    },
    fetch: (async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        markFirstFetchStarted();
        await firstGate;
      }
      return makeResponse(EMPTY_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const p1 = executeArxivSearch({ search_query: "all:first" }, effects);
  const p2 = executeArxivSearch({ search_query: "all:second" }, effects);

  await firstFetchStarted;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCalls, 1);

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(fetchCalls, 2);
  assert.deepEqual(r1, { count: 0, results: [] });
  assert.deepEqual(r2, { count: 0, results: [] });
});

test("10. 3s gate skips sleep on first call after reset and waits remaining ms on second call", async () => {
  resetArxivSearchGateForTests();
  let currentNow = 0;
  const sleepCalls: number[] = [];
  let fetchCalls = 0;
  let resolveSleep!: () => void;
  const sleepEntered = new Promise<void>((resolve) => {
    resolveSleep = resolve;
  });
  let releaseSleep!: () => void;
  const sleepBarrier = new Promise<void>((resolve) => {
    releaseSleep = resolve;
  });

  const effects: ArxivEffects = {
    now: () => currentNow,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      resolveSleep();
      await sleepBarrier;
    },
    fetch: (async () => {
      fetchCalls++;
      return makeResponse(EMPTY_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const first = await executeArxivSearch({ search_query: "all:one" }, effects);
  assert.deepEqual(first, { count: 0, results: [] });
  assert.deepEqual(sleepCalls, []);
  assert.equal(fetchCalls, 1);

  currentNow = 1000;
  const secondPromise = executeArxivSearch({ search_query: "all:two" }, effects);
  await sleepEntered;
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(fetchCalls, 1);

  currentNow = 3000;
  releaseSleep();
  const second = await secondPromise;
  assert.deepEqual(second, { count: 0, results: [] });
  assert.equal(fetchCalls, 2);
});

test("11. aborting during 3s gate wait returns arxiv.search.wait ERR_ABORTED without advancing lastStartMs", async () => {
  resetArxivSearchGateForTests();
  let currentNow = 1000;
  let fetchCalls = 0;
  const sleepCalls: number[] = [];

  let markSleepEntered!: () => void;
  const sleepEntered = new Promise<void>((resolve) => {
    markSleepEntered = resolve;
  });

  const effects: ArxivEffects = {
    now: () => currentNow,
    sleep: async (ms, signal) => {
      sleepCalls.push(ms);
      markSleepEntered();
      if (signal) {
        return new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
    },
    fetch: (async () => {
      fetchCalls++;
      return makeResponse(EMPTY_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  // First call completes at t=1000 -> lastStartMs = 1000
  const first = await executeArxivSearch({ search_query: "all:seed" }, effects);
  assert.deepEqual(first, { count: 0, results: [] });
  assert.equal(fetchCalls, 1);

  // Second call at t=1500 enters sleep(2500) and gets aborted
  currentNow = 1500;
  const controller = new AbortController();
  const abortedPromise = executeArxivSearch({ search_query: "all:aborted" }, effects, controller.signal);
  await sleepEntered;
  controller.abort();
  const abortedRes = await abortedPromise;

  assert.equal(fetchCalls, 1);
  assert.ok("failure" in abortedRes);
  assert.equal(abortedRes.failure.stage, "arxiv.search.wait");
  assert.equal(abortedRes.failure.code, "ERR_ABORTED");
  assert.deepEqual(sleepCalls, [2500]);

  // Third call at same t=1500 still computes wait from original lastStartMs=1000 (2500ms, not 3000ms)
  const thirdEffects: ArxivEffects = {
    now: () => currentNow,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    fetch: effects.fetch,
  };
  const third = await executeArxivSearch({ search_query: "all:third" }, thirdEffects);
  assert.deepEqual(third, { count: 0, results: [] });
  assert.deepEqual(sleepCalls, [2500, 2500]);
  assert.equal(fetchCalls, 2);
});

test("12. atom:-prefixed entry parses title, entities, id, and fallback /pdf/ link", async () => {
  resetArxivSearchGateForTests();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse(PREFIXED_ATOM_FIXTURE)) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "au:hopper", max_results: "2" }, effects);
  assert.deepEqual(res, {
    count: 1,
    results: [
      {
        title: "Prefixed <Atom> & 'Title'",
        authors: ["Grace Hopper"],
        abstract: "Prefixed summary",
        arxivId: "2401.00001v1",
        abstractUrl: "https://arxiv.org/abs/2401.00001v1",
        pdfUrl: "https://arxiv.org/pdf/2401.00001v1.pdf",
      },
    ],
  });
});

test("13. entry with only alternate link omits pdfUrl key", async () => {
  resetArxivSearchGateForTests();
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse(NO_PDF_ATOM_FIXTURE)) as typeof fetch,
  };

  const res = await executeArxivSearch({ search_query: "au:shannon" }, effects);
  assert.ok(!("failure" in res));
  assert.equal(res.count, 1);
  assert.equal("pdfUrl" in res.results[0]!, false);
  assert.equal(res.results[0]?.abstractUrl, "http://arxiv.org/abs/2501.99999v1");
});

test("14. Pi tool and Voice tool return identical model-visible JSON for success and failure", async () => {
  resetArxivSearchGateForTests();
  const successEffects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse(SAMPLE_ATOM_FIXTURE)) as typeof fetch,
  };

  const piTool = createArxivSearchTool(successEffects);
  const voiceTool = createVoiceArxivSearch(successEffects);

  const piOk = await piTool.execute("c1", { search_query: "ti:transformer" }, undefined);
  resetArxivSearchGateForTests();
  const voiceOk = await voiceTool.execute({ search_query: "ti:transformer" });

  assert.equal("isError" in piOk && Boolean(piOk.isError), false);
  const piOkText = piOk.content[0]?.type === "text" ? piOk.content[0].text : "";
  assert.equal(piOkText, JSON.stringify(voiceOk));
  assert.deepEqual(piOk.details, voiceOk);

  resetArxivSearchGateForTests();
  const failureEffects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse("rate limited", 429)) as typeof fetch,
  };
  const piFailTool = createArxivSearchTool(failureEffects);
  const voiceFailTool = createVoiceArxivSearch(failureEffects);

  const piFail = await piFailTool.execute("c2", { search_query: "ti:transformer" }, undefined);
  resetArxivSearchGateForTests();
  const voiceFail = await voiceFailTool.execute({ search_query: "ti:transformer" });

  assert.equal(piFail.isError, true);
  const piFailText = piFail.content[0]?.type === "text" ? piFail.content[0].text : "";
  assert.equal(piFailText, JSON.stringify(voiceFail));
  assert.deepEqual(piFail.details, voiceFail);
});

test("15. truncates entries to max_results, skips malformed entries, and rejects HTML without feed/entry", async () => {
  resetArxivSearchGateForTests();
  const multiAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><id>http://arxiv.org/no-abs-segment</id><title>Dropped No Abs</title></entry>
  <entry><id>http://arxiv.org/abs/2501.00001</id><title>First Paper</title></entry>
  <entry><id>http://arxiv.org/abs/2501.00002</id><title>Second Paper</title></entry>
</feed>`;
  const effects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse(multiAtom)) as typeof fetch,
  };

  const truncated = await executeArxivSearch(
    { search_query: "cat:cs.AI", max_results: 1 },
    effects,
  );
  assert.deepEqual(truncated, {
    count: 1,
    results: [
      {
        title: "First Paper",
        authors: [],
        abstract: "",
        arxivId: "2501.00001",
        abstractUrl: "http://arxiv.org/abs/2501.00001",
      },
    ],
  });

  resetArxivSearchGateForTests();
  const htmlEffects: ArxivEffects = {
    now: () => 0,
    sleep: async () => {},
    fetch: (async () => makeResponse("<html><body>503</body></html>", 200)) as typeof fetch,
  };
  const htmlRes = await executeArxivSearch({ search_query: "cat:cs.AI" }, htmlEffects);
  assert.ok("failure" in htmlRes);
  assert.equal(htmlRes.failure.stage, "arxiv.search.parse");
  assert.equal(htmlRes.failure.code, "ERR_ARXIV_INVALID_ATOM");
  assert.equal(htmlRes.failure.body, "<html><body>503</body></html>");
});

test("16. failed request still advances lastStartMs and preserves underlying network error code", async () => {
  resetArxivSearchGateForTests();
  let currentNow = 500;
  const sleepCalls: number[] = [];
  let attempt = 0;

  const effects: ArxivEffects = {
    now: () => currentNow,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    fetch: (async () => {
      attempt++;
      if (attempt === 1) {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      }
      return makeResponse(EMPTY_ATOM_FIXTURE);
    }) as typeof fetch,
  };

  const first = await executeArxivSearch({ search_query: "ti:net" }, effects);
  assert.ok("failure" in first);
  assert.equal(first.failure.stage, "arxiv.search.fetch");
  assert.equal(first.failure.code, "ECONNREFUSED");
  assert.equal(first.failure.reason, "connect ECONNREFUSED");

  currentNow = 1500;
  const second = await executeArxivSearch({ search_query: "ti:net" }, effects);
  assert.deepEqual(second, { count: 0, results: [] });
  assert.deepEqual(sleepCalls, [2000]);
});
