# Pi Slack Team

Use a Slack app to talk directly to a persistent [Pi](https://pi.dev) process in its own Unix user's tmux session. Each Slack app has exactly one Pi process; there is no manager-to-worker relay or delegation.

- **Worker:** send a DM or tag the worker in a channel. It answers in the originating thread. An untagged reply can continue a thread already opened with that worker; messages tagging someone else are not implicit requests.
- **Manager:** tag it inside the worker's thread to ask for a read-only review. It replies there from its own Slack account. It ignores untagged channel messages and cannot run tools in a channel review. Its own DM remains a separate way to address that manager's Pi.
- **Operator:** `sudo pi-team chat support-agent` talks directly to the same Pi without sending the answer to Slack. Use `pi-team watch`, `attach`, or `capture` for terminal access.

Slack progress messages show safe command previews in preformatted code blocks. Commands accepting arbitrary arguments show only a shortened preview; raw output stays private. Public Pi commentary and final replies are sent as the original Markdown and formatted by Slack, not rewritten by the bridge. Final replies use a durable SQLite outbox. Long answers are split to fit Slack’s per-message limit. The existing Pi JSONL remains the session history.

[Українською](docs/guide.uk.md) · [Setup and migration](docs/guide.en.md) · [Runtime and safety](docs/tmux-team.md) · [Slack app setup](docs/slack-setup.md)

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Node.js 24+, Pi, and tmux 3.5+ are required for the runtime. Tests use mock Slack endpoints; the tmux integration test uses two isolated real tmux sockets without network calls or model credentials.
