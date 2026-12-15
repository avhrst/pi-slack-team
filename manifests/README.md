# Slack app manifests

Start with one generic public example:

- [`worker-agent.example.yaml`](worker-agent.example.yaml) for DMs, mentions and replies in engaged threads;
- [`manager-agent.example.yaml`](manager-agent.example.yaml) for its own DMs and explicitly requested read-only thread reviews.

Both files are importable Slack app manifests and contain no workspace IDs, app IDs, user IDs, or credentials. Customize display names, descriptions, colors, and suggested prompts before creating the app.

## Event subscriptions and role policy

Both roles subscribe to:

```yaml
- agent_session_stopped
- app_home_opened
- app_mention
- assistant_thread_started
- message.channels
- message.groups
- message.im
```

The first authorized mention engages a worker in that thread so untagged human replies can continue the conversation. Managers review only when directly tagged; they do not engage the thread. No bot can trigger another bot. For an existing Slack App, update these event subscriptions as well as the runtime; a code update alone cannot enable events Slack does not send.

The native stop button requires `agent_session_stopped`. Typed controls work without changing existing subscriptions.

## Scopes

The generic manifests use the same minimal base scopes because both roles may bootstrap channel-thread context:

- `app_mentions:read`
- `assistant:write`
- `channels:history`
- `chat:write`
- `groups:history`
- `im:history`

Add `files:read` only when the corresponding runtime explicitly sets `slack.fileUploads: true`. The four environment-specific Pinet manifests enable this bounded attachment support; the generic examples keep it opt-in.

## Environment-specific examples

The other manifests demonstrate customized specialist/manager descriptions and optional scopes. They remain secret-free, but external deployments should usually copy a generic example rather than inheriting environment-specific names.

See [Slack app setup](../docs/slack-setup.md) for import, Socket Mode, installation, credential storage, channel invitations, canary tests, and troubleshooting.
