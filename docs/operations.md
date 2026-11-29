# Operations

```sh
pi-team list
pi-team watch support-agent
journalctl -u pi-slack-team@support-agent.service -n 100 --no-pager
```

- **No Slack turn:** check the workspace/app IDs, human allowlist, channel membership and subscribed events. For a manager, tag it explicitly inside the thread. For a worker, tag it once before untagged continuations.
- **Unable to review history:** check channel membership and Slack API scope. On channel API errors the bridge uses only the bounded event cache of that thread. After restart it may be empty; continue in-thread or quote the needed context explicitly.
- **Answer absent after a tool run:** check `slack_final_delivery_pending`. A persisted final reply may be awaiting reconciliation (including if Slack omitted the delivery metadata). Do not repeat production actions just because delivery could not be confirmed.
- **Old formatting:** check a newly posted message and distinguish Pi’s native Markdown from bridge-generated command cards. Restarting an agent does not change messages already posted; [examples and limits](tmux-team.md#what-slack-shows).
- **Stale pane:** check the dedicated agent socket/process and the service journal. Make sure the bridge and pane use the same release. Do not kill a different user's tmux session.
- **Rollout or rollback:** drain turns first, keep SQLite/JSONL, switch the release, and restart the matching bridge and pane. See [migration](guide.en.md#upgrade-from-the-relayrpc-version).
