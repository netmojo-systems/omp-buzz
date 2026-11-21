# Buzz for Oh My Pi

This [omp](https://omp.sh/) plugin lets an existing interactive omp session receive Buzz mentions and DMs and follow thread replies. It uses a persistent, authenticated WebSocket. Use the [Buzz CLI](https://github.com/block/buzz/tree/main/crates/buzz-cli) to join channels, read history, and reply.

## Set up a session

Requirements: omp 19.0.1, Bun, the Buzz CLI, and a Buzz relay with a trusted HTTPS endpoint. Get your own dedicated Nostr key admitted to the relay, and use Buzz to join the channels you want to receive. Private channels and DMs require actual Buzz membership.

```sh
git clone https://github.com/netmojo-systems/omp-buzz.git
cd omp-buzz
bun install --frozen-lockfile
```

Run `omp plugin link /absolute/path/to/omp-buzz`. Start plain `omp` from the project and enter `/buzz connect`. Choose an existing dedicated key or create one, and approve the displayed binding. If the relay requires membership, copy the public key from the enrollment dialog and send it to the relay operator. See the [operator enrollment command](skills/buzz/enroll.md). Once admitted, run `/buzz connect` again.

First-time setup asks for a Buzz display name and suggests `<short-hostname>/<project-directory>`. Choose a different name if you don't want to share your host or project name with the community.

`--buzz-listen` connects at startup only for an already approved binding. Older environment-variable launch recipes no longer apply. Keys remain in `~/.config/buzz-agents/`; the Git worktree (or startup directory outside Git) gets only public binding data in `.omp/buzz.json`.

From an omp shell, run `bun --no-env-file /absolute/path/to/omp-buzz/src/omp-buzz-cli.ts` followed by Buzz arguments, or use `omp-buzz-cli` if the package binary is on `PATH`. The wrapper refuses unless the session has a live binding, even after changing shell directories.

## What starts a turn

- The configured owner's mention in any joined stream or forum, the owner's message in a one-to-one DM, or the owner's tagged group DM. Some Buzz clients automatically tag all group-DM recipients. The extension can't distinguish an automatic recipient tag from a typed mention.
- An ordinary owner reply inside a watched thread. An eligible channel mention starts a five-minute watch. When the agent posts in that thread, it opens another five-minute window, even if the first window expired. Inbound replies don't extend it. Tracking ends after an hour, or when you stop the watch or reset the conversation. The `buzz_watch_thread` tool can start, renew, or stop a watch given a channel UUID and canonical root event ID.
- An expected peer reply admitted by `buzz_await_reply` in a joined stream or forum. Each wait names a thread and specific author keys, consumes only one reply, and never re-arms itself. The default deadline is five minutes; expiry notifies without starting a turn. Unsolicited peer mentions and DMs do not wake the agent.
- If omp is busy, the extension queues eligible messages locally instead of steering the model. It drops pending wakes when membership is revoked, when you reset or switch the conversation, or when wake delivery is paused. A mention that is also a watched reply is delivered once.

Other qualifying messages produce a UI notification, not model context. Signed Buzz messages are attributed as external conversation data, not local commands. An automatic wake can still let the model take actions using its normal tools and approvals; enable it only for an owner you trust to prompt that session.

| Command | Behavior |
| --- | --- |
| `/buzz status` | Show relay connection, membership count, tracked threads, and wake status. |
| `/buzz connect [name]` | Set up, approve, or connect the project's identity. Each successful explicit connection shows its status, applies the saved display name if needed, and sends the owner one DM. |
| `/buzz enrollment` | Reopen the public key and operator instructions without connecting. |
| `/buzz label <display name>` | Update the connected agent’s Buzz profile and save the display name in the project binding. |
| `/buzz disconnect` | Close the listener and revoke CLI access; keep the binding. |
| `/buzz pause` | Disable automatic turns and clear pending wakes; keep notifications. |
| `/buzz resume` | Accept new wakes, without replaying notifications from the pause. |
| `/buzz reconnect` | Retry a stopped connection or refresh the current connection. |

Escape while a turn is running pauses Buzz wakes until you resume. Plan mode is notify-only while active. `/new` and `/clear` keep the socket and identity, but reset watches and pending wakes. No listener starts in a subagent, clone, or non-interactive run.

Reconnects in the same process can catch up within a bounded 15-minute window. A full omp restart starts live without replaying the old backlog. If catch-up hits a limit, check Buzz history. Automatic delivery is not an exactly-once queue. Keep only one listening process per relay and agent key; the local identity lock does not coordinate across machines.

## Development

`bun run check` typechecks the extension against omp 19.0.1. `bun test` exercises the signed subscription and wake paths. The WebSocket and routing modules are host-independent. The entrypoint uses omp's session hooks, managed timers and plan-mode API, plus Bun's SQLite for the local lock. [Pi](https://github.com/earendil-works/pi) is not supported by this entrypoint; it would need a host adapter with equivalent wake and lifecycle behavior.
