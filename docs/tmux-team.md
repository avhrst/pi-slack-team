# Persistent tmux agents

Each `pi-slack-team@<unix-user>` instance owns one private tmux socket, one interactive Pi pane, and one Slack application. The serialized route is:

```text
Slack app → human/team/app authorization → this agent's queue
          → private tmux mailbox → this Unix user's Pi
          → safe progress + persisted final reply → originating Slack thread
```

The same configured Pi process handles Slack and `pi-team chat` requests. It does not enqueue work on another agent. The mailbox is exchanged without inserting user text into a command line, sending tmux keystrokes, or sharing tmux sockets. Heartbeats and correlated results prevent a stale or different Pi process from satisfying a request. Receipts prevent replay of interrupted work. Progress is transient; final responses use the SQLite outbox and never rerun Pi to repair delivery. If an ambiguous send cannot be verified against Slack, the reply stays queued rather than being posted twice.

## What Slack shows

- **Pi’s public text** (progress commentary and final answers) is passed to Slack as native Markdown, without rewriting, redaction, or removal of code fences. Only unusually long text is split at Slack’s 12,000-character limit; a single code block larger than that limit can span multiple messages.
- **Working status:** after two seconds the bridge can show Slack's native thread indicator, without posting a placeholder. Tool activity uses at most one card per request, updated in place with the observed stage, elapsed time, tool counts, and the three most recent safe command previews (approved commands verbatim, otherwise abbreviated). It does not show raw stdout, arbitrary tool arguments, or private model reasoning.
- **Final replies:** the bridge persists the answer before releasing the Pi queue. Slack delivers the original commentary before the final; outdated progress edits don't hold it up. Oversized tmux results are read from the same-account private receipt instead of being clipped.
- **Native streaming pilot:** `slack.nativeDmStreaming: true` opts a worker's DMs into native `startStream` / `appendStream` / `stopStream` for finals longer than 1,200 characters. It delivers chunks of already-settled public text, not live model deltas. Short answers, channels and manager DMs use ordinary Markdown.
- Formatting applies to new messages; an agent restart does not modify previously posted messages.

## Operations

```sh
pi-team list
sudo pi-team chat support-agent
pi-team watch support-agent
pi-team attach support-agent
pi-team capture support-agent
```

`chat` is root-only and returns responses in the terminal, not in Slack. `/exit` or Ctrl+D leaves; Ctrl+C requests cancellation, not rollback. Use `attach` for interactive dialogs; `watch` is read-only. Detach with Ctrl+b, then d. Terminal views may show sensitive commands/output never forwarded to Slack.

## Boundaries

- Slack is remote and does not grant local/TUI authorization. Worker tools have the Unix account's existing rights. There is no peer delegation tool or relay. If `pi-subagents` is installed, direct requests may run local foreground `scout`, `reviewer`, or `worker` helpers under the same Unix identity. The managed bridge uses fresh child context, limits child tools to a subset of the parent's local tools, and disables child extensions. Slack-origin children can inspect only. Background jobs, workflows, external runners, and nested launches are not part of this mode. The parent posts the result in the original Slack thread.
- Direct messages and explicit mentions must be from a human on this app's allowlist. Bot-authored events cannot request execution. Workers accept untagged replies only to their engaged channel threads. Channel managers start a turn only on an explicit mention; on that turn they can act with their own tools. Database object removal and Slack message deletion are forbidden for both roles on all Slack-origin turns.
- Manager channel context is restricted to the tagged thread. A bounded, in-memory cache of events the Slack app already receives can serve as incomplete fallback if the live Slack API fails. It is not loaded into Pi unless the manager is tagged. Thread history is untrusted input. The bot must be a member of the relevant channel.
- Each app/Unix account is separate, but a single Pi JSONL session is shared across that app's requests. Thread routing is not model-context isolation: use different app/accounts for mutually untrusted audiences.

See [migration instructions](guide.en.md#upgrade-from-the-relayrpc-version) for existing tmux deployments.
