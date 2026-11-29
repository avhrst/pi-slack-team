import type { ConversationRecord } from "../storage/registry.js";
import type { PiEvent } from "./events.js";

export interface PiTurnResult { text: string; sessionFile: string; sessionId: string }
export interface PiUiRequestContext { conversation: ConversationRecord; request: PiEvent; signal: AbortSignal }
export type PiUiHandler = (context: PiUiRequestContext) => Promise<Record<string, unknown>>;
