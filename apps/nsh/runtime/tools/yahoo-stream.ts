import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { parseYahooSymbol } from "./yahoo-quote.js";
import type { YahooStreamController, YahooStreamFailure } from "../yahoo-stream.js";

export type YahooStreamAction = "subscribe" | "unsubscribe";

export interface YahooStreamEffects {
  stream?: YahooStreamController;
}

export interface YahooStreamReceipt {
  subscribed: string[];
}

export type YahooStreamOutcome =
  | YahooStreamReceipt
  | { failure: YahooStreamFailure };

export const YAHOO_STREAM_DESCRIPTION =
  "Subscribe or unsubscribe a Yahoo Finance ticker symbol on the foreground price stream. Returns the current subscribed symbol list rather than a price; incoming ticks update the session's market note automatically while the app stays in the foreground. The stream closes immediately when the app leaves the foreground, and when the stream is unavailable use yahoo_quote for a one-shot quote.";

const yahooStreamParams = obj({
  action: oneOf(["subscribe", "unsubscribe"], {
    description: "Whether to subscribe to or unsubscribe from the symbol.",
  }),
  symbol: str({
    description:
      "Yahoo Finance ticker symbol (1 to 32 characters of A-Z, 0-9, '.', '^', '=', or '-', e.g. 'AAPL', 'BTC-USD', '^GSPC').",
  }),
});

function fail(
  stage: string,
  code: string | number,
  reason: string,
): { failure: YahooStreamFailure } {
  return { failure: { stage, code, reason } };
}

/** Validates action/symbol and mutates the foreground YahooStream subscription set without calling chart GET. */
export async function executeYahooStream(
  args: Record<string, unknown>,
  effects: YahooStreamEffects = {},
): Promise<YahooStreamOutcome> {
  const rawAction = args && typeof args === "object" ? args.action : undefined;
  if (rawAction !== "subscribe" && rawAction !== "unsubscribe") {
    return fail(
      "yahoo.stream.validate",
      "ERR_INVALID_ARGUMENT",
      "action must be subscribe or unsubscribe",
    );
  }

  const rawSymbol = args && typeof args === "object" ? args.symbol : undefined;
  const symbol = parseYahooSymbol(rawSymbol);
  if (!symbol) {
    return fail(
      "yahoo.stream.validate",
      "ERR_INVALID_ARGUMENT",
      "symbol must be 1 to 32 characters of A-Z, 0-9, dot, caret, equals, or hyphen",
    );
  }

  if (!effects.stream) {
    return fail(
      "yahoo.stream.host",
      "ERR_YAHOO_STREAM_UNAVAILABLE",
      "YahooStream is not attached",
    );
  }

  const subscribed =
    rawAction === "subscribe"
      ? effects.stream.subscribe(symbol)
      : effects.stream.unsubscribe(symbol);
  return { subscribed };
}

/** Creates the Pi Agent tool for managing foreground Yahoo Finance stream subscriptions. */
export function createYahooStreamTool(
  effects: YahooStreamEffects = {},
): AgentTool<typeof yahooStreamParams, YahooStreamOutcome> {
  return {
    name: "yahoo_stream",
    label: "订阅 Yahoo 行情流",
    description: YAHOO_STREAM_DESCRIPTION,
    parameters: yahooStreamParams,
    execute: async (_toolCallId, params) => {
      const outcome = await executeYahooStream(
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
          details: YahooStreamOutcome;
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
        details: outcome,
      };
    },
  };
}
