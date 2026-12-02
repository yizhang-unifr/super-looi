import {
  YAHOO_STREAM_DESCRIPTION,
  executeYahooStream,
  type YahooStreamEffects,
} from "../../tools/yahoo-stream.js";
import type { VoiceToolSchema } from "./types.js";

const yahooStreamSchema: VoiceToolSchema = {
  type: "function",
  name: "yahoo_stream",
  description: YAHOO_STREAM_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["subscribe", "unsubscribe"],
        description: "Whether to subscribe to or unsubscribe from the symbol.",
      },
      symbol: {
        type: "string",
        description:
          "Yahoo Finance ticker symbol (e.g. 'AAPL', 'BTC-USD', '^GSPC').",
      },
    },
    required: ["action", "symbol"],
    additionalProperties: false,
  },
};

/** Creates the realtime voice definition for `yahoo_stream` without throwing on tool failures. */
export function createVoiceYahooStream(effects: YahooStreamEffects = {}) {
  return {
    schema: yahooStreamSchema,
    execute(args: Record<string, unknown>) {
      return executeYahooStream(args, effects);
    },
  } as const;
}
