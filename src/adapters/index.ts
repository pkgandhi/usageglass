import type { Adapter } from "../types.js";
import { claudeCode } from "./claude.js";
import { codex } from "./codex.js";
import { geminiCli } from "./gemini.js";

/** To support another harness, write an Adapter and add it here. */
export const ADAPTERS: Adapter[] = [claudeCode, codex, geminiCli];
