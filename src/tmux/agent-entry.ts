// Pi's bundled CLI maps SDK imports to the host runtime when loading a TS
// extension. A compiled JS entry can resolve the project's second SDK copy.
// Ship this small entry unchanged so the managed sender binds the live session.
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import tmuxAgent from "./agent-extension.js";

export default function managedPi(pi: ExtensionAPI): void {
  tmuxAgent(pi, AgentSession);
}
