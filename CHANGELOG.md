# Changelog

## Unreleased

## 1.2.0 — 2026-12-15

- Send the requester's replies in the active Slack thread to Pi's native steering queue. The original progress card and `!status` count confirmed clarifications. A running tool can finish before Pi acts on the update.
- Use `!черга <task>` or `!queue <task>` for a separate follow-up with its own progress and answer. Stopping the current request clears its outstanding edits and keeps explicit follow-ups.
- Rebuild and restart both the bridge and its managed Pi pane. The release includes a TypeScript entry point for Pi's host SDK and checks steering support before adopting a pane.

## 1.1.1 — 2026-12-15

- Clear Slack's working indicator after the final response and card update. A previous turn cannot clear a newer turn's indicator.

## 1.1.0 — 2026-12-15

- Signal acceptance immediately, show queued turns and update a single live card with public Pi text, elapsed time, safe tool previews and validated deployment counts. Refresh quiet cards every 15 seconds.
- Support requester-only `!status`, `!статус`, `!stop`, `!стоп` and Slack's native stop event. Confirm interruptions by request ID. Localize Pi questions and acknowledgements in Ukrainian.
- Pace Slack writes per channel and method. Keep the exact public Markdown in the durable final delivery path.

- Allow explicitly tagged managers to act through their own tools in Slack threads. Block known attempts to remove database objects or Slack messages on Slack-origin turns and keep Slack-launched helpers inspection-only.

- Forward Pi's public commentary and final replies as native Slack Markdown, preserving code fences, links, and whitespace in the payload. Show separate command previews in preformatted blocks.
- Keep repeated commentary intact. When delivery metadata is missing and a matching Markdown send is plausible, leave the reply queued instead of risking a duplicate.
- Remove the retired Slack text converter, unused direct dependency, and obsolete routing hooks.
- Show a native working indicator and one live progress card per request, with prioritized finals and no Slack delivery wait in Pi's queue.
- Preserve oversized Pi finals through private result receipts. An opt-in native Slack stream for long worker DM replies checkpoints each confirmed text write.

## 1.0.0

### Breaking changes

- Slack connects directly to one persistent Pi process in the bot's own Unix account. The tmux relay, inter-agent delegation and legacy RPC transport are removed. Existing `interAgent` and RPC pool options have no effect; explicit `pi.transport: rpc` must be changed to `tmux`.
- Managers no longer watch channels proactively. Tag one inside a worker's thread for a read-only review. Workers reply inline, without opening a second Slack thread.

### Included

- Direct Slack DMs and mentions, and `pi-team chat`, `watch`, `attach` and `capture` for operators.
- Local foreground `scout`, `reviewer` and `worker` helpers when `pi-subagents` is installed. Cross-account and deferred execution remain disabled.
- In-thread progress cards with safe command previews, and durable final replies staged in SQLite.

### Upgrade

Follow [the migration guide](docs/guide.en.md#upgrade-from-the-relayrpc-version). Keep Pi JSONL, SQLite and credentials. Version 1 uses only active direct-routing tables; it leaves existing legacy tables untouched for retention or rollback. Stop and remove the retired `pi-tmux-relay.service` after draining old work. No new Slack scopes or tokens are required.
