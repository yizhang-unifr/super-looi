import {
  ARXIV_SEARCH_DESCRIPTION,
  executeArxivSearch,
  type ArxivEffects,
} from "../../tools/arxiv-search.js";
import type { VoiceToolSchema } from "./types.js";

const arxivSearchSchema: VoiceToolSchema = {
  type: "function",
  name: "arxiv_search",
  description: ARXIV_SEARCH_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      search_query: {
        type: "string",
        description:
          "arXiv query string (supports ti:, au:, abs:, cat:, all:, AND/OR/ANDNOT).",
      },
      max_results: {
        type: "string",
        description:
          "Optional decimal integer string '1' to '5' (defaults to '5').",
      },
    },
    required: ["search_query"],
    additionalProperties: false,
  },
};

/** Creates the realtime voice definition for `arxiv_search` without throwing on tool failures. */
export function createVoiceArxivSearch(effects: ArxivEffects = {}) {
  return {
    schema: arxivSearchSchema,
    execute(args: Record<string, unknown>) {
      return executeArxivSearch(args, effects);
    },
  } as const;
}
