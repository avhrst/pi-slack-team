# Slack routing roles

| Human input from this app's allowlist | Worker | Manager |
| --- | --- | --- |
| DM to that bot | Direct turn | Direct turn |
| Channel mention of that bot | Direct turn, engage source thread | One read-only review turn |
| Untagged reply in a worker-engaged channel thread | Continue the worker turn | Ignore |
| Channel post without an explicit mention, outside engaged threads | Ignore | Ignore |
| Bot-authored traffic or old delegation envelope | Ignore | Ignore |

A reply mentioning anyone is not an untagged follow-up. A single explicit mention is handled once even if Slack delivers both a message event and `app_mention`. If you explicitly tag multiple apps, each may answer for itself. Managers never take over or engage worker threads. Tag the manager inside the specific worker thread, not in a new channel post.

There is no manager-to-worker delegation. A manager review can explain and summarize, but no tools run in that turn. See [security](security.md) for isolation and history limits.
