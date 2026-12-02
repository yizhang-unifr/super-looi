import {
  YAHOO_QUOTE_DESCRIPTION,
  executeYahooQuote,
  type YahooEffects,
} from "../../tools/yahoo-quote.js";
import type { VoiceToolSchema } from "./types.js";

const yahooQuoteSchema: VoiceToolSchema = {
  type: "function",
  name: "yahoo_quote",
  description: YAHOO_QUOTE_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      symbol: {
        type: "string",
        description:
          "Yahoo Finance ticker symbol (e.g. 'AAPL', '^GSPC', 'BTC-USD', '0700.HK'). Translate spoken names to ticker symbols before calling.",
      },
    },
    required: ["symbol"],
    additionalProperties: false,
  },
};

/** Creates the realtime voice definition for `yahoo_quote` without throwing on tool failures. */
export function createVoiceYahooQuote(effects: YahooEffects = {}) {
  return {
    schema: yahooQuoteSchema,
    execute(args: Record<string, unknown>) {
      return executeYahooQuote(args, effects);
    },
  } as const;
}
