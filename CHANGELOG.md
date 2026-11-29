# Changelog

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
