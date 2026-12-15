# Pi Slack Team

Use a Slack app to talk directly to a persistent [Pi](https://pi.dev) process in its own Unix user's tmux session. Each Slack app has exactly one Pi process; there is no manager-to-worker relay or delegation.

- **Worker:** send a DM or tag the worker in a channel. It answers in the originating thread. An untagged reply can continue a thread already opened with that worker; messages tagging someone else are not implicit requests.
- **Manager:** tag it inside a thread to ask for a review or an action, such as creating a Jira issue. It acts through its own Pi and replies in the same thread. An untagged channel message does not start a manager turn; a pending dialog can accept a reply from the original requester. DMs work separately.
- **Operator:** `sudo pi-team chat support-agent` talks directly to the same Pi without sending the answer to Slack. Use `pi-team watch`, `attach`, or `capture` for terminal access.

Both roles can act on explicit allowlisted Slack requests under their existing account and project permissions. Requests from Slack may not delete database objects or Slack messages. See [security](docs/security.md) for the application-level guard and its limits.

The bridge immediately signals work in Slack. A single card in the original thread shows the queue, elapsed time, safe command previews and the public text Pi is writing. Type `!status` or `!stop` in that thread to check or interrupt your request. The final message contains the original Markdown. A durable SQLite outbox prioritizes final replies and lets Pi accept the next request while Slack finishes delivery. Long replies are split without losing text.

While Pi is working, reply in the same thread to change your request, just like pressing [Enter in Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/usage.md#change-direction). The card counts accepted updates. Pi can finish the current tool call first. Use `!queue summarize the findings` or `!черга підготуй підсумок` to run a separate task afterward. In channels, mention a manager on each update and follow-up.

[Українською](docs/guide.uk.md) · [Setup and migration](docs/guide.en.md) · [Runtime and safety](docs/tmux-team.md) · [Slack app setup](docs/slack-setup.md)

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Node.js 24+, Pi, and tmux 3.5+ are required for the runtime. Tests use mock Slack endpoints, isolated tmux sockets and Pi's offline test provider. No model credentials are needed.
