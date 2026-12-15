# Operations

```sh
pi-team list
pi-team watch support-agent
journalctl -u pi-slack-team@support-agent.service -n 100 --no-pager
```

- **No Slack turn:** check the workspace/app IDs, human allowlist, channel membership and subscribed events. For a manager, tag it explicitly inside the thread. For a worker, tag it once before untagged continuations.
- The native indicator starts on acceptance. Queued work has its own card. A running turn still open after 500 ms gets one progress card. It refreshes on changes and every 15 seconds of quiet. Actual delivery depends on [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits/). The bridge paces posts per channel, handles method-specific Retry-After delays and prioritizes final replies. Deployment counts only change on validated `PI_DEPLOY_PROGRESS` data (`preflight`, `apex` or `sql-files`).
- Verify a slow test in a private DM. Confirm the preview changes in place, the original final appears once, and the card stops refreshing. Test `!status` and `!stop` on a separate harmless request, then confirm a subsequent message runs. On a stop timeout inspect the pane before repeating any operation.
- The `slack_turn_delivery` log records API confirmation times in milliseconds since admission, without message text. `statusMs`, `cardMs`, `previewMs` and `finalMs` are omitted when that step was not confirmed. These times exclude the delay between Slack accepting the user's message and delivery of its event to the bridge.
- A `slack_native_stop_not_subscribed` warning means the app still needs the stop event subscription. For `slack_status_restore_failed`, check the Slack session and app permissions. The bridge follows [Slack's completion order](https://docs.slack.dev/ai/developing-agents/) by clearing the indicator after the answer and terminal card edit.
- **Unable to review history:** check channel membership and Slack API scope. On channel API errors the bridge uses only the bounded event cache of that thread. After restart it may be empty; continue in-thread or quote the needed context explicitly.
- **Answer absent after a tool run:** check `slack_final_delivery_pending`. A persisted final reply may be awaiting reconciliation (including if Slack omitted the delivery metadata). Do not repeat production actions just because delivery could not be confirmed.
- **Old formatting:** check a newly posted message and distinguish Pi’s native Markdown from the bridge-generated progress card. Restarting an agent does not change messages already posted; [examples and limits](tmux-team.md#what-slack-shows).
- **Stale pane:** check the dedicated agent socket/process and the service journal. Make sure the bridge and pane use the same release. Do not kill a different user's tmux session.
- **Rollout or rollback:** drain turns first, keep SQLite/JSONL, switch the release, and restart the matching bridge and pane. See [migration](guide.en.md#upgrade-from-the-relayrpc-version).

## Upgrading to 1.2

Run `pnpm build` and deploy the entire `dist` directory, including `dist/tmux/agent-entry.ts`. Pi loads this entry with its own SDK. Drain work and restart the service with its managed Pi pane. The `pst-ready` heartbeat must include `steering: "v1"`. No extra Slack scope or token is needed.

During a harmless slow request, reply with a new result to use and send `!queue` with a different task. Verify the acceptance count on the current card, the revised first answer and a separate second answer. Check `slack_steering` for `result` and `elapsedMs` from bridge receipt to acknowledgement. The log omits input text. If acknowledgement is missing, verify the result before repeating any action.

## Native DM streaming pilot

Keep `slack.nativeDmStreaming` off until testing the chosen worker. Verify a slow run in DM and a channel thread (one card, then unchanged final), a fast run (no card), and a long DM with the flag on (one final, same text). If Slack explicitly rejects opening an unsupported stream, the bridge switches to an ordinary Markdown post for the unsent suffix.

The SQLite table `slack_stream_finals` is separate from the ordinary outbox, so rolling back to an older build does not replay a partially streamed reply. For an uncertain `start` or `append`, the entry stays pending with `due IS NULL`, the last confirmed `offset` and the unresolved `intent`; it logs `slack_final_delivery_pending` with the delivery ID. Check the original DM/Slack evidence and the checkpoint before taking manual action. Do not reset the intent and resend on the basis of a timeout or differently rendered Slack text. A failed textless `stop` can retry on the same Slack timestamp without retransmitting any text. Disabling the flag leaves recovery of already-staged rows on the new release enabled.
