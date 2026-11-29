# Agent configuration

Use one YAML configuration for each Slack app and Unix user. `role: worker` (default) allows DMs, explicit mentions, and untagged replies in a worker-engaged thread. `role: manager` allows its own DMs and acts in a channel only on a direct mention. Both roles use existing permissions and Slack-origin action restrictions. An allowlisted human is required for either role.

Use the worker or manager example and replace the synthetic Slack IDs. Set `pi.transport: tmux` (the default), with absolute `cwd`, `agentDir` and `sessionDir` paths. `pi.turnTimeoutMs: 0` means no whole-turn deadline; `requestTimeoutMs` is still finite. Set a Pi provider/model/thinking level only if the instance should override the saved session defaults. Leave exact `pi.autoSelect` rules empty unless explicitly authorized.

`slack.nativeDmStreaming` defaults to `false`. For a pilot, set it to `true` only on the chosen worker (for example Support). It affects long final replies to DMs only. See [delivery and recovery](../docs/operations.md).

There is no `interAgent` configuration in the direct bridge. Legacy tmux YAML may retain the old keys temporarily; they are ignored and cannot enable delegation. Explicit `transport: rpc` is no longer supported.

Tokens should be supplied as systemd credentials. Do not put token values in YAML. See [setup and migration](../docs/guide.en.md).
