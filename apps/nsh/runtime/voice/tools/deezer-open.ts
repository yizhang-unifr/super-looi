import {
  OPEN_DEEZER_DESCRIPTION,
  executeOpenDeezer,
  type DeezerEffects,
} from "../../tools/deezer-open.js";
import type { VoiceToolSchema } from "./types.js";

const openDeezerSchema: VoiceToolSchema = {
  type: "function",
  name: "open_deezer",
  description: OPEN_DEEZER_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Numeric Deezer ID (1 to 20 digits, passed as a string).",
      },
      kind: {
        type: "string",
        enum: ["track", "playlist", "album", "artist"],
        description: "Deezer resource kind to open.",
      },
    },
    required: ["id", "kind"],
    additionalProperties: false,
  },
};

/** Creates the realtime voice definition for `open_deezer` without throwing on tool failures. */
export function createVoiceOpenDeezer(effects: DeezerEffects = {}) {
  return {
    schema: openDeezerSchema,
    execute(args: Record<string, unknown>) {
      return executeOpenDeezer(args, effects);
    },
  } as const;
}
