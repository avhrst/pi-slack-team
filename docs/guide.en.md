# Direct Slack-to-Pi setup and migration

## Setup

1. Give each bot its own Slack app and unprivileged Unix account. Configure the app following [Slack setup](slack-setup.md). Add the bot to each relevant channel, including the manager if reviews are desired.
2. Use the matching YAML in [`config/`](../config/README.md). Keep the workspace, app and allowed human IDs exact. Configure the working directory, Pi agent directory and session directory under the correct account.
3. Put bot/app tokens in owner-restricted credential files. Run `node dist/main.js doctor --config /absolute/path/agent.yaml` under the agent account with the service's credentials available. The service template is [`deploy/systemd/pi-slack-team@.service`](../deploy/systemd/pi-slack-team@.service).
4. Start one instance per agent. Verify `pi-team list`, DM the worker, then tag it in a shared channel and continue the same thread. Tag the manager in a reply to that thread. Check that only the intended bot answers each time.

## Change a running request

Reply in the active thread as the original requester to steer Pi as with Enter. The card and `!status` count updates accepted by Pi. A tool already in progress may finish first. An open Pi dialog consumes ordinary replies. Mention managers in channel replies, including updates and commands.

Use `!queue prepare a summary` (or `!черга підготуй підсумок`) for a separate job like Alt+Enter. It runs in order, even after `!stop` cancels the current request. If Pi is free, the job starts immediately. A new top-level DM is also a separate request.

## Upgrade from the relay/RPC version

- Drain in-flight turns before changing releases. Save the previous release/config references; leave SQLite state and JSONL histories in place. Restart each managed instance during a brief cutover so both the Slack bridge and the extension in its tmux pane are from the new release. The new bridge refuses to adopt an old-protocol pane (use the service's normal shutdown if it remains).
- `pi.transport` must be `tmux` or omitted. Remove `interAgent` and the old pool settings from YAML. Existing tmux configs with those retired keys load them as no-ops for migration. If migrating from RPC, it is a new persistent tmux session; old RPC session files remain on disk but are not combined automatically.
- Disable the old `pi-tmux-relay.service` once migrating. The new code has no relay or cross-bot transport. Check operator tools, Slack messages and history access before proceeding to another instance.
- Use `pi-team list`, `watch`, `attach`, `chat`, or `capture`. See [runtime details](tmux-team.md). The operator wrapper invokes `node /opt/pi-slack-team/current/dist/tmux/cli.js`.

Slack history retrieval is limited to the tagged thread and may be incomplete. Bot-token restrictions can prevent `conversations.replies` in a channel; the local, volatile Slack event cache is the fallback. Do not add a privileged personal Slack token just to work around this limitation.
