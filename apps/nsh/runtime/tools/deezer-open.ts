import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, str } from "@earendil-works/pi-schema";

export interface OpenUrlFailure {
  stage: string;
  code: string | number;
  reason: string;
}

export type OpenUrlResult =
  | { opened: true }
  | { opened: false; failure: OpenUrlFailure };

export interface DeezerEffects {
  openUrl?: (url: string) => Promise<OpenUrlResult>;
}

export type DeezerOpenOutcome = { opened: true } | { failure: OpenUrlFailure };

export type DeezerKind = "track" | "playlist" | "album" | "artist";

const DEEZER_ID_RE = /^[0-9]{1,20}$/;
const DEEZER_KINDS: readonly DeezerKind[] = ["track", "playlist", "album", "artist"];

export const OPEN_DEEZER_DESCRIPTION =
  "Open a Deezer track, playlist, album, or artist directly in the installed Deezer app using a numeric Deezer ID. Full playback happens in the Deezer app; tracks and playlists request autoplay while albums and artists open their page. Super-LOOI cannot bring itself back to the foreground and there is no x-success or x-callback-url return flow; the user must switch back manually.";

const openDeezerParams = obj({
  id: str({
    description: "Numeric Deezer ID (1 to 20 digits, passed as a string).",
  }),
  kind: oneOf(["track", "playlist", "album", "artist"], {
    description: "Deezer resource kind to open.",
  }),
});

function fail(
  stage: string,
  code: string | number,
  reason: string,
): { failure: OpenUrlFailure } {
  return { failure: { stage, code, reason } };
}

function isDeezerKind(value: unknown): value is DeezerKind {
  return typeof value === "string" && (DEEZER_KINDS as readonly string[]).includes(value);
}

function buildDeezerUrl(id: string, kind: DeezerKind): string {
  if (kind === "track" || kind === "playlist") {
    return `deezer://www.deezer.com/${kind}/${id}?autoplay=true`;
  }
  return `deezer://www.deezer.com/${kind}/${id}`;
}

function extractOpenError(error: unknown): { failure: OpenUrlFailure } {
  if (error && typeof error === "object") {
    const err = error as { code?: unknown; message?: unknown };
    const code =
      (typeof err.code === "string" && err.code.length > 0) ||
      (typeof err.code === "number" && Number.isFinite(err.code))
        ? err.code
        : "ERR_OPEN_FAILED";
    const reason =
      typeof err.message === "string" && err.message.length > 0
        ? err.message
        : String(error);
    return fail("deezer.open", code, reason);
  }
  return fail("deezer.open", "ERR_OPEN_FAILED", String(error));
}

/** Validates Deezer arguments and invokes the injected native URL opener without calling fetch. */
export async function executeOpenDeezer(
  args: Record<string, unknown>,
  effects: DeezerEffects = {},
): Promise<DeezerOpenOutcome> {
  const rawId = args && typeof args === "object" ? args.id : undefined;
  const trimmedId = typeof rawId === "string" ? rawId.trim() : "";
  if (!DEEZER_ID_RE.test(trimmedId)) {
    return fail("deezer.open.validate", "ERR_INVALID_ARGUMENT", "id must be 1 to 20 digits");
  }

  const rawKind = args && typeof args === "object" ? args.kind : undefined;
  if (!isDeezerKind(rawKind)) {
    return fail(
      "deezer.open.validate",
      "ERR_INVALID_ARGUMENT",
      "kind must be track, playlist, album, or artist",
    );
  }

  if (!effects.openUrl) {
    return fail(
      "deezer.open.host",
      "ERR_URL_OPEN_UNAVAILABLE",
      "UrlOpener is not attached",
    );
  }

  const url = buildDeezerUrl(trimmedId, rawKind);
  try {
    const result = await effects.openUrl(url);
    if (result.opened) {
      return { opened: true };
    }
    return { failure: result.failure };
  } catch (error) {
    return extractOpenError(error);
  }
}

/** Creates the Pi Agent tool for opening Deezer items in the installed Deezer app. */
export function createOpenDeezerTool(
  effects: DeezerEffects = {},
): AgentTool<typeof openDeezerParams, DeezerOpenOutcome> {
  return {
    name: "open_deezer",
    label: "打开 Deezer",
    description: OPEN_DEEZER_DESCRIPTION,
    parameters: openDeezerParams,
    execute: async (_toolCallId, params) => {
      const outcome = await executeOpenDeezer(
        params as unknown as Record<string, unknown>,
        effects,
      );
      if ("failure" in outcome) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
          details: outcome,
          isError: true,
        } as unknown as {
          content: [{ type: "text"; text: string }];
          details: DeezerOpenOutcome;
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
        details: outcome,
      };
    },
  };
}
