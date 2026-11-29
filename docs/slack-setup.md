# Slack app setup

Create a separate app from the corresponding [manifest](../manifests/README.md) for each Pi bot. Enable Socket Mode, install the app in your workspace, and enable the app's Messages tab for direct contact. Store its bot and Socket Mode app tokens as service credentials, never in YAML.

Subscribe to `message.im`, `app_mention`, `message.channels`, and `message.groups`. Both roles use the same events: workers continue engaged threads, while a manager starts a channel turn only on an explicit mention. In-channel events also provide bounded, volatile context if Slack does not allow the bot to fetch full thread replies. Do not add bots to a channel unless they should have visibility there.

Set `teamId`, `appId`, and human `allowedUserIds` in the agent's YAML. Invite the worker to the target channel, and invite the manager only where tagged requests can safely authorize its existing tools. Check both direct messages and app mentions in a canary channel. No apps need peer identities, bot-to-bot authorization or relay permissions.

Slack history and reply access depend on the workspace, channel membership, token kind and granted scopes. The direct bridge does not request a personal user token. See [the runtime contract](tmux-team.md).
