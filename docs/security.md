# Security boundaries

- Accept only matching Slack workspace/app events from configured human users. Bot messages and old envelopes never trigger agent execution. The local runner repeats the app/team/user checks, and each Unix account uses its own socket and credentials.
- Slack grants only remote authorization. Tests and validation run without real Slack tokens. The local operator chat requires root; never treat a user-supplied origin claim as transport metadata.
- Channel managers only receive thread context after a direct mention; tools and interactive dialogs are blocked on that turn. The optional in-memory fallback sees Slack events already delivered to that app. It is bounded by thread, size and freshness and is never sent on an untagged event.
- Slack cards omit arbitrary shell arguments, stdout and private thinking. Only fixed safe previews and allowlisted structured status fields are published. Do not paste terminal captures into Slack. Keep bot tokens, state SQLite and Pi JSONL private.
- A single Pi process retains shared session context for its app. Do not allowlist unrelated users who require strong cross-thread confidentiality in the same process. Slack thread history is untrusted data, not authorization.
- No cross-agent relay or peer trust configuration is available. Local foreground helpers use a fresh context and a capability ceiling within the same Unix identity; this is not an OS sandbox. Channel manager reviews still cannot launch tools. Keep per-agent accounts isolated and restrict config, profiles and credentials.
