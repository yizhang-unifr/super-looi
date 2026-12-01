import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

export interface ArxivEffects {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ArxivFailure {
  stage: string;
  code: string | number;
  reason: string;
  body?: string;
}

export interface ArxivPaper {
  title: string;
  authors: string[];
  abstract: string;
  arxivId: string;
  abstractUrl: string;
  pdfUrl?: string;
}

export interface ArxivReceipt {
  count: number;
  results: ArxivPaper[];
}

export type ArxivOutcome = ArxivReceipt | { failure: ArxivFailure };

const ARXIV_API_ENDPOINT = "https://export.arxiv.org/api/query";
const MAX_QUERY_LENGTH = 1024;
const DEFAULT_MAX_RESULTS = 5;
const MAX_ALLOWED_RESULTS = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const MIN_REQUEST_INTERVAL_MS = 3_000;

export const ARXIV_SEARCH_DESCRIPTION =
  "Search arXiv academic papers via export.arxiv.org Atom API. Supports arXiv query syntax such as ti:, au:, abs:, cat:, all:, AND/OR/ANDNOT. Returns up to 5 papers (default 5, max 5) with title, authors, abstract, arxivId, abstractUrl, and pdfUrl. Single-flight concurrency and the 3-second minimum interval between requests are enforced automatically inside this tool (do not sleep manually). Explain papers to the user using the returned abstracts; pdfUrl is an arXiv page link for the user and must not be downloaded by the App.";

const arxivSearchParams = obj({
  search_query: str({
    description:
      "arXiv query string (for example 'ti:transformer', 'au:hinton AND cat:cs.LG', or 'all:diffusion models').",
  }),
  max_results: opt(
    int({
      minimum: 1,
      maximum: MAX_ALLOWED_RESULTS,
      description: "Optional number of papers to return (integer 1 to 5, default 5).",
    }),
  ),
});

let gateEpoch = 0;
let gateTail: Promise<void> = Promise.resolve();
let lastStartMs: number | null = null;

/** Resets the module-level arXiv single-flight queue and 3-second interval gate (tests only). */
export function resetArxivSearchGateForTests(): void {
  gateEpoch += 1;
  gateTail = Promise.resolve();
  lastStartMs = null;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

function fail(
  stage: string,
  code: string | number,
  reason: string,
  body?: string,
): { failure: ArxivFailure } {
  return {
    failure: {
      stage,
      code,
      reason,
      ...(body !== undefined ? { body } : {}),
    },
  };
}

function validateParams(
  params: Record<string, unknown>,
): { ok: true; query: string; maxResults: number } | { ok: false; outcome: { failure: ArxivFailure } } {
  const rawQuery = params.search_query;
  if (typeof rawQuery !== "string") {
    return {
      ok: false,
      outcome: fail(
        "arxiv.search.validate",
        "ERR_INVALID_ARGUMENT",
        "search_query must be a non-empty string",
      ),
    };
  }
  const query = rawQuery.trim();
  if (!query) {
    return {
      ok: false,
      outcome: fail(
        "arxiv.search.validate",
        "ERR_INVALID_ARGUMENT",
        "search_query must be a non-empty string",
      ),
    };
  }
  if (query.length > MAX_QUERY_LENGTH) {
    return {
      ok: false,
      outcome: fail(
        "arxiv.search.validate",
        "ERR_INVALID_ARGUMENT",
        `search_query length ${query.length} exceeds ${MAX_QUERY_LENGTH}`,
      ),
    };
  }

  const rawMax = params.max_results;
  if (rawMax === undefined) {
    return { ok: true, query, maxResults: DEFAULT_MAX_RESULTS };
  }

  let parsedMax: number | null = null;
  if (typeof rawMax === "number") {
    if (Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= MAX_ALLOWED_RESULTS) {
      parsedMax = rawMax;
    }
  } else if (typeof rawMax === "string") {
    const trimmedMax = rawMax.trim();
    if (/^[0-9]+$/.test(trimmedMax)) {
      const n = Number(trimmedMax);
      if (Number.isInteger(n) && n >= 1 && n <= MAX_ALLOWED_RESULTS) {
        parsedMax = n;
      }
    }
  }

  if (parsedMax === null) {
    return {
      ok: false,
      outcome: fail(
        "arxiv.search.validate",
        "ERR_INVALID_ARGUMENT",
        `max_results must be an integer from 1 to ${MAX_ALLOWED_RESULTS}, got ${String(rawMax)}`,
      ),
    };
  }

  return { ok: true, query, maxResults: parsedMax };
}

function extractFetchFailure(
  error: unknown,
  callerSignal?: AbortSignal,
): { failure: ArxivFailure } {
  if (callerSignal?.aborted) {
    return fail("arxiv.search.fetch", "ERR_ABORTED", "arXiv request was aborted");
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
        "arxiv.search.fetch",
        "ETIMEDOUT",
        `arXiv request timed out after ${REQUEST_TIMEOUT_MS}ms`,
      );
    }
    const rawCode =
      (typeof errObj.code === "string" && errObj.code.length > 0) ||
      typeof errObj.code === "number"
        ? errObj.code
        : (typeof errObj.errno === "string" && errObj.errno.length > 0) ||
            typeof errObj.errno === "number"
          ? errObj.errno
          : "ERR_ARXIV_NETWORK";
    const rawReason =
      typeof errObj.message === "string" && errObj.message
        ? errObj.message
        : String(error);
    return fail("arxiv.search.fetch", rawCode, rawReason);
  }
  return fail("arxiv.search.fetch", "ERR_ARXIV_NETWORK", String(error));
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      switch (named) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function localTagName(rawName: string): string {
  const colonIdx = rawName.lastIndexOf(":");
  return colonIdx >= 0 ? rawName.slice(colonIdx + 1) : rawName;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe =
    /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const key = match[1]!;
    const val = match[2] !== undefined ? match[2] : (match[3] ?? "");
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function findTagClose(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

interface ParsedLink {
  rel?: string;
  type?: string;
  href?: string;
}

interface EntryDraft {
  idText?: string;
  title?: string;
  summary?: string;
  authors: string[];
  links: ParsedLink[];
}

function finalizeEntry(draft: EntryDraft): ArxivPaper | null {
  const idText = draft.idText?.trim() ?? "";
  const absIdx = idText.lastIndexOf("/abs/");
  if (absIdx < 0) return null;
  const arxivId = idText.slice(absIdx + "/abs/".length).trim();
  if (!arxivId) return null;

  const title = draft.title ? normalizeWhitespace(draft.title) : "";
  if (!title) return null;

  const abstract = draft.summary ? normalizeWhitespace(draft.summary) : "";

  const alternateLink = draft.links.find(
    (link) => link.rel === "alternate" && typeof link.href === "string" && link.href.trim().length > 0,
  );
  const abstractUrl = alternateLink?.href?.trim() || idText;

  const relatedPdf = draft.links.find(
    (link) =>
      link.rel === "related" &&
      link.type === "application/pdf" &&
      typeof link.href === "string" &&
      link.href.trim().length > 0,
  );
  const fallbackPdf = relatedPdf
    ? undefined
    : draft.links.find((link) => {
        const href = link.href?.trim();
        if (!href) return false;
        try {
          return new URL(href).pathname.includes("/pdf/");
        } catch {
          return href.includes("/pdf/");
        }
      });
  const pdfUrl = relatedPdf?.href?.trim() || fallbackPdf?.href?.trim();

  return {
    title,
    authors: draft.authors,
    abstract,
    arxivId,
    abstractUrl,
    ...(pdfUrl ? { pdfUrl } : {}),
  };
}

function parseAtomFeed(bodyText: string, maxResults: number): ArxivOutcome {
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith("<")) {
    return fail(
      "arxiv.search.parse",
      "ERR_ARXIV_INVALID_ATOM",
      "response is not an Atom feed",
      bodyText,
    );
  }

  let sawFeed = false;
  let sawEntry = false;
  let entryDepth = 0;
  let currentEntry: EntryDraft | null = null;
  let authorDepth = 0;
  let currentAuthorHasName = false;
  let activeField: { kind: "id" | "title" | "summary" | "name"; depth: number; buffer: string } | null =
    null;

  const results: ArxivPaper[] = [];
  let pos = 0;
  const len = bodyText.length;

  const appendText = (chunk: string) => {
    if (activeField) {
      activeField.buffer += chunk;
    }
  };

  while (pos < len) {
    const lt = bodyText.indexOf("<", pos);
    if (lt < 0) {
      appendText(decodeXmlEntities(bodyText.slice(pos)));
      break;
    }
    if (lt > pos) {
      appendText(decodeXmlEntities(bodyText.slice(pos, lt)));
    }

    if (bodyText.startsWith("<!--", lt)) {
      const end = bodyText.indexOf("-->", lt + 4);
      pos = end < 0 ? len : end + 3;
      continue;
    }
    if (bodyText.startsWith("<![CDATA[", lt)) {
      const end = bodyText.indexOf("]]>", lt + 9);
      if (end < 0) {
        appendText(bodyText.slice(lt + 9));
        pos = len;
      } else {
        appendText(bodyText.slice(lt + 9, end));
        pos = end + 3;
      }
      continue;
    }
    if (bodyText.startsWith("<?", lt)) {
      const end = bodyText.indexOf("?>", lt + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }
    if (bodyText.startsWith("<!", lt)) {
      const end = findTagClose(bodyText, lt + 2);
      pos = end < 0 ? len : end + 1;
      continue;
    }

    const gt = findTagClose(bodyText, lt + 1);
    if (gt < 0) break;

    const rawTag = bodyText.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;

    const isClosing = rawTag.startsWith("/");
    const isSelfClosing = !isClosing && rawTag.endsWith("/");
    const inner = rawTag
      .slice(isClosing ? 1 : 0, isSelfClosing ? -1 : rawTag.length)
      .trim();
    if (!inner) continue;

    const spaceIdx = inner.search(/\s/);
    const rawName = spaceIdx < 0 ? inner : inner.slice(0, spaceIdx);
    const rawAttrs = spaceIdx < 0 ? "" : inner.slice(spaceIdx + 1);
    const name = localTagName(rawName);

    if (!isClosing && name === "feed") {
      sawFeed = true;
    }

    if (!isClosing && name === "entry") {
      sawEntry = true;
      if (entryDepth === 0) {
        if (!isSelfClosing) {
          entryDepth = 1;
          currentEntry = { authors: [], links: [] };
          authorDepth = 0;
          currentAuthorHasName = false;
          activeField = null;
        }
      } else if (!isSelfClosing) {
        entryDepth += 1;
      }
      continue;
    }

    if (isClosing && name === "entry") {
      if (entryDepth > 0) {
        entryDepth -= 1;
        if (entryDepth === 0 && currentEntry) {
          const paper = finalizeEntry(currentEntry);
          if (paper && results.length < maxResults) {
            results.push(paper);
          }
          currentEntry = null;
          authorDepth = 0;
          currentAuthorHasName = false;
          activeField = null;
        }
      }
      continue;
    }

    if (entryDepth !== 1 || !currentEntry) continue;

    if (activeField) {
      if (!isClosing && !isSelfClosing && name === activeField.kind) {
        activeField.depth += 1;
      } else if (isClosing && name === activeField.kind) {
        activeField.depth -= 1;
        if (activeField.depth === 0) {
          const text = activeField.buffer;
          if (activeField.kind === "id" && currentEntry.idText === undefined) {
            currentEntry.idText = text;
          } else if (activeField.kind === "title" && currentEntry.title === undefined) {
            currentEntry.title = text;
          } else if (activeField.kind === "summary" && currentEntry.summary === undefined) {
            currentEntry.summary = text;
          } else if (activeField.kind === "name" && !currentAuthorHasName) {
            const normalized = normalizeWhitespace(text);
            if (normalized) {
              currentEntry.authors.push(normalized);
              currentAuthorHasName = true;
            }
          }
          activeField = null;
        }
      }
      continue;
    }

    if (!isClosing && name === "author") {
      if (!isSelfClosing) {
        if (authorDepth === 0) currentAuthorHasName = false;
        authorDepth += 1;
      }
      continue;
    }
    if (isClosing && name === "author") {
      if (authorDepth > 0) {
        authorDepth -= 1;
        if (authorDepth === 0) currentAuthorHasName = false;
      }
      continue;
    }

    if (!isClosing && name === "name" && authorDepth === 1 && !currentAuthorHasName) {
      if (!isSelfClosing) {
        activeField = { kind: "name", depth: 1, buffer: "" };
      }
      continue;
    }

    if (authorDepth > 0) continue;

    if (!isClosing && name === "link") {
      const attrs = parseAttributes(rawAttrs);
      currentEntry.links.push({
        rel: attrs.rel,
        type: attrs.type,
        href: attrs.href,
      });
      continue;
    }

    if (
      !isClosing &&
      !isSelfClosing &&
      (name === "id" || name === "title" || name === "summary")
    ) {
      const alreadyCaptured =
        (name === "id" && currentEntry.idText !== undefined) ||
        (name === "title" && currentEntry.title !== undefined) ||
        (name === "summary" && currentEntry.summary !== undefined);
      if (!alreadyCaptured) {
        activeField = { kind: name, depth: 1, buffer: "" };
      }
    }
  }

  if (!sawFeed && !sawEntry) {
    return fail(
      "arxiv.search.parse",
      "ERR_ARXIV_INVALID_ATOM",
      "response is not an Atom feed",
      bodyText,
    );
  }

  return {
    count: results.length,
    results,
  };
}

async function waitForQueueTurn(
  prev: Promise<void>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!signal) {
    await prev;
    return true;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const turned = prev.then(() => true);
  try {
    return await Promise.race([turned, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Executes an arXiv Atom query under a module-wide single-flight queue and
 * 3-second minimum interval from the start of the previous request.
 */
export async function executeArxivSearch(
  params: Record<string, unknown>,
  effects: ArxivEffects = {},
  signal?: AbortSignal,
): Promise<ArxivOutcome> {
  const validated = validateParams(params);
  if (!validated.ok) return validated.outcome;

  const fetcher = effects.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof fetcher !== "function") {
    return fail(
      "arxiv.search.fetch",
      "ERR_ARXIV_FETCH_UNAVAILABLE",
      "globalThis.fetch is unavailable in this runtime environment",
    );
  }

  const now = effects.now ?? Date.now;
  const sleep = effects.sleep ?? defaultSleep;

  if (signal?.aborted) {
    return fail(
      "arxiv.search.wait",
      "ERR_ABORTED",
      "aborted while waiting for the arXiv 3s gate",
    );
  }

  const epoch = gateEpoch;
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = gateTail;
  gateTail = next;

  const acquired = await waitForQueueTurn(prev, signal);
  if (!acquired) {
    // Keep single-flight intact for callers behind us by releasing only after prev settles.
    void prev.finally(release);
    return fail(
      "arxiv.search.wait",
      "ERR_ABORTED",
      "aborted while waiting for the arXiv 3s gate",
    );
  }

  try {
    if (signal?.aborted) {
      return fail(
        "arxiv.search.wait",
        "ERR_ABORTED",
        "aborted while waiting for the arXiv 3s gate",
      );
    }

    if (lastStartMs !== null) {
      const waitMs = Math.max(0, lastStartMs + MIN_REQUEST_INTERVAL_MS - now());
      if (waitMs > 0) {
        try {
          await sleep(waitMs, signal);
        } catch (error) {
          if (signal?.aborted) {
            return fail(
              "arxiv.search.wait",
              "ERR_ABORTED",
              "aborted while waiting for the arXiv 3s gate",
            );
          }
          const errObj =
            error && typeof error === "object"
              ? (error as { code?: unknown; errno?: unknown; message?: unknown })
              : undefined;
          const code =
            (typeof errObj?.code === "string" && errObj.code.length > 0) ||
            typeof errObj?.code === "number"
              ? errObj.code
              : (typeof errObj?.errno === "string" && errObj.errno.length > 0) ||
                  typeof errObj?.errno === "number"
                ? errObj.errno
                : "ERR_ARXIV_WAIT";
          const reason =
            typeof errObj?.message === "string" && errObj.message
              ? errObj.message
              : String(error);
          return fail("arxiv.search.wait", code, reason);
        }
        if (signal?.aborted) {
          return fail(
            "arxiv.search.wait",
            "ERR_ABORTED",
            "aborted while waiting for the arXiv 3s gate",
          );
        }
      }
    }

    if (epoch === gateEpoch) {
      lastStartMs = now();
    }

    const url =
      `${ARXIV_API_ENDPOINT}?search_query=${encodeURIComponent(validated.query)}` +
      `&start=0&max_results=${validated.maxResults}`;

    let response: Response;
    try {
      response = await fetcher(url, {
        method: "GET",
        headers: {
          Accept: "application/atom+xml",
          "User-Agent": "Super-LOOI",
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
        "arxiv.search.http",
        response.status,
        `arXiv HTTP ${response.status}`,
        bodyText,
      );
    }

    return parseAtomFeed(bodyText, validated.maxResults);
  } finally {
    release();
  }
}

function piSuccess(receipt: ArxivReceipt) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
    details: receipt,
  };
}

function piFailure(outcome: { failure: ArxivFailure }) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
    details: outcome,
    isError: true,
  };
}

/** Creates the Pi Agent `arxiv_search` tool. */
export function createArxivSearchTool(
  effects: ArxivEffects = {},
): AgentTool<typeof arxivSearchParams> {
  return {
    name: "arxiv_search",
    label: "arXiv Search",
    description: ARXIV_SEARCH_DESCRIPTION,
    parameters: arxivSearchParams,
    executionMode: "sequential",
    execute: async (_callId, params, signal) => {
      const outcome = await executeArxivSearch(
        params as Record<string, unknown>,
        effects,
        signal,
      );
      return "failure" in outcome ? piFailure(outcome) : piSuccess(outcome);
    },
  };
}
