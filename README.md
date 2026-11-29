# Pi Slack Team

Use a Slack app to talk directly to a persistent [Pi](https://pi.dev) process in its own Unix user's tmux session. Each Slack app has exactly one Pi process; there is no manager-to-worker relay or delegation.

- **Worker:** send a DM or tag the worker in a channel. It answers in the originating thread. An untagged reply can continue a thread already opened with that worker; messages tagging someone else are not implicit requests.
- **Manager:** tag it inside a thread to ask for a review or an action, such as creating a Jira issue. It acts through its own Pi and replies in the same thread. An untagged channel message does not start a manager turn; a pending dialog can accept a reply from the original requester. DMs work separately.
- **Operator:** `sudo pi-team chat support-agent` talks directly to the same Pi without sending the answer to Slack. Use `pi-team watch`, `attach`, or `capture` for terminal access.

Both roles can act on explicit allowlisted Slack requests under their existing account and project permissions. Requests from Slack may not delete database objects or Slack messages. See [security](docs/security.md) for the application-level guard and its limits.

Slack uses a native working indicator and at most one live progress card per request. The card shows safe command previews in code blocks; raw output stays private. Public Pi commentary and finals are sent as original Markdown. Final replies use a durable SQLite outbox and take priority over progress edits, without holding Pi's queue. Long answers are split without dropping text. The existing Pi JSONL remains the session history.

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
