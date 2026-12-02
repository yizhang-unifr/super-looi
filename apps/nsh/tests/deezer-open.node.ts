import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  createOpenDeezerTool,
  executeOpenDeezer,
  type OpenUrlResult,
} from "../runtime/tools/deezer-open.js";
import { createVoiceOpenDeezer } from "../runtime/voice/tools/deezer-open.js";

const originalFetch = globalThis.fetch;
let fetchCount = 0;

beforeEach(() => {
  fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error("open_deezer must never call fetch");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("track opens deezer:// track URL with autoplay=true and returns minimal receipt", async () => {
  const openedUrls: string[] = [];
  const receipt = await executeOpenDeezer(
    { id: " 3135556 ", kind: "track" },
    {
      openUrl: async (url) => {
        openedUrls.push(url);
        return { opened: true };
      },
    },
  );

  assert.deepEqual(openedUrls, ["deezer://www.deezer.com/track/3135556?autoplay=true"]);
  assert.deepEqual(receipt, { opened: true });
  const json = JSON.stringify(receipt);
  assert.equal(json, '{"opened":true}');
  assert.doesNotMatch(json, /title|artist|album|preview|api\.deezer\.com|autoplay/i);
  assert.equal(fetchCount, 0);
});

test("playlist uses autoplay=true while album and artist omit query parameters", async () => {
  const openedUrls: string[] = [];
  const openUrl = async (url: string): Promise<OpenUrlResult> => {
    openedUrls.push(url);
    return { opened: true };
  };

  // Use a 20-digit playlist ID (> Number.MAX_SAFE_INTEGER) to ensure string preservation.
  const playlistReceipt = await executeOpenDeezer(
    { id: "12345678901234567890", kind: "playlist" },
    { openUrl },
  );
  const albumReceipt = await executeOpenDeezer(
    { id: "1", kind: "album" },
    { openUrl },
  );
  const artistReceipt = await executeOpenDeezer(
    { id: "27", kind: "artist" },
    { openUrl },
  );

  assert.deepEqual(playlistReceipt, { opened: true });
  assert.deepEqual(albumReceipt, { opened: true });
  assert.deepEqual(artistReceipt, { opened: true });
  assert.deepEqual(openedUrls, [
    "deezer://www.deezer.com/playlist/12345678901234567890?autoplay=true",
    "deezer://www.deezer.com/album/1",
    "deezer://www.deezer.com/artist/27",
  ]);
  assert.equal(openedUrls[1].includes("?"), false);
  assert.equal(openedUrls[2].includes("?"), false);
  assert.equal(fetchCount, 0);
});

test("invalid id or kind fails validation without calling openUrl", async () => {
  let openCalls = 0;
  const openUrl = async (): Promise<OpenUrlResult> => {
    openCalls += 1;
    return { opened: true };
  };

  for (const badId of ["3135556abc", "", "   ", "123456789012345678901", "-1", 3135556]) {
    const out = await executeOpenDeezer({ id: badId, kind: "track" }, { openUrl });
    assert.deepEqual(out, {
      failure: {
        stage: "deezer.open.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "id must be 1 to 20 digits",
      },
    });
  }

  for (const badKind of ["song", "", "TRACK", null]) {
    const out = await executeOpenDeezer({ id: "3135556", kind: badKind }, { openUrl });
    assert.deepEqual(out, {
      failure: {
        stage: "deezer.open.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "kind must be track, playlist, album, or artist",
      },
    });
  }

  assert.equal(openCalls, 0);
  assert.equal(fetchCount, 0);
});

test("openUrl returning opened=false forwards failure verbatim with no extra keys", async () => {
  const hostFailure = {
    stage: "deezer.open",
    code: "ERR_OPEN_REJECTED",
    reason: "UIApplication.open completion returned false",
  };
  const out = await executeOpenDeezer(
    { id: "3135556", kind: "track" },
    {
      openUrl: async () => ({
        opened: false,
        failure: hostFailure,
      }),
    },
  );

  assert.deepEqual(out, { failure: hostFailure });
  assert.deepEqual(Object.keys(out), ["failure"]);
  assert.equal(JSON.stringify(out), JSON.stringify({ failure: hostFailure }));
  assert.equal(fetchCount, 0);
});

test("openUrl throwing error preserves error.code or defaults to ERR_OPEN_FAILED", async () => {
  const coded = await executeOpenDeezer(
    { id: "3135556", kind: "track" },
    {
      openUrl: async () => {
        throw Object.assign(new Error("no app"), { code: "ERR_OPEN_DENIED" });
      },
    },
  );
  assert.deepEqual(coded, {
    failure: {
      stage: "deezer.open",
      code: "ERR_OPEN_DENIED",
      reason: "no app",
    },
  });

  const uncoded = await executeOpenDeezer(
    { id: "3135556", kind: "track" },
    {
      openUrl: async () => {
        throw new Error("bridge crashed");
      },
    },
  );
  assert.deepEqual(uncoded, {
    failure: {
      stage: "deezer.open",
      code: "ERR_OPEN_FAILED",
      reason: "bridge crashed",
    },
  });
  assert.equal(fetchCount, 0);
});

test("missing openUrl returns ERR_URL_OPEN_UNAVAILABLE without throwing", async () => {
  const out = await executeOpenDeezer({ id: "3135556", kind: "track" });
  assert.deepEqual(out, {
    failure: {
      stage: "deezer.open.host",
      code: "ERR_URL_OPEN_UNAVAILABLE",
      reason: "UrlOpener is not attached",
    },
  });
  assert.equal(fetchCount, 0);
});

test("Pi tool and voice tool emit identical JSON on success and failure", async () => {
  const okEffects = { openUrl: async (): Promise<OpenUrlResult> => ({ opened: true }) };
  const piOkTool = createOpenDeezerTool(okEffects);
  const voiceOkTool = createVoiceOpenDeezer(okEffects);

  const piOkResult = await piOkTool.execute("call-1", { id: "3135556", kind: "track" });
  const voiceOkResult = await voiceOkTool.execute({ id: "3135556", kind: "track" });

  assert.equal("isError" in piOkResult, false);
  const piOkText = piOkResult.content[0]?.type === "text" ? piOkResult.content[0].text : "";
  assert.equal(piOkText, '{"opened":true}');
  assert.equal(JSON.stringify(voiceOkResult), '{"opened":true}');
  assert.equal(piOkText, JSON.stringify(voiceOkResult));

  const failEffects = {
    openUrl: async (): Promise<OpenUrlResult> => ({
      opened: false,
      failure: {
        stage: "deezer.open",
        code: "ERR_OPEN_REJECTED",
        reason: "UIApplication.open completion returned false",
      },
    }),
  };
  const piFailTool = createOpenDeezerTool(failEffects);
  const voiceFailTool = createVoiceOpenDeezer(failEffects);

  const piFailResult = (await piFailTool.execute("call-2", {
    id: "3135556",
    kind: "track",
  })) as {
    content: Array<{ type: string; text?: string }>;
    details: { failure: { stage: string; code: string | number; reason: string } };
    isError?: boolean;
  };
  const voiceFailResult = await voiceFailTool.execute({ id: "3135556", kind: "track" });

  assert.equal(piFailResult.isError, true);
  const piFailText = piFailResult.content[0]?.type === "text" ? piFailResult.content[0].text : "";
  assert.equal(piFailText, JSON.stringify(voiceFailResult));
  assert.deepEqual(piFailResult.details, voiceFailResult);
  assert.equal(fetchCount, 0);
});
