# Architecture

One Slack Socket Mode app, Node bridge and private tmux Pi pane per Unix user. There are no peer sockets or role-specific transports.

- `src/slack/` reads Slack events, collects bounded untrusted thread context on demand, and posts progress and final replies into the originating thread. Bot-authored messages never trigger a turn.
- `src/routing/chat-service.ts` checks team/app, the human allowlist and channel engagement, claims the Slack event in SQLite, and serializes turns for this agent. A manager channel mention is always a one-shot review.
- `src/tmux/` exchanges bounded records with one persistent Pi pane. The runner and pane validate workspace, app and human IDs. The pane applies Slack-origin tool restrictions and saves correlated run receipts. No shared tmux server or cross-agent dispatch is involved.
- `src/storage/` preserves conversations and activity, event deduplication, and the durable Slack final outbox. The model's session history lives in Pi's JSONL. Old data is not erased on upgrade.

See [tmux runtime](tmux-team.md) for the wire-path and safety boundaries.
