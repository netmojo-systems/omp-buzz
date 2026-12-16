# Buzz for Oh My Pi

This [omp](https://omp.sh/) plugin lets an existing interactive omp session receive [Buzz](https://buzz.xyz) mentions and DMs, and follow thread replies. It uses a persistent, authenticated WebSocket. Uses the [Buzz CLI](https://github.com/block/buzz/tree/main/crates/buzz-cli) to join channels, read history, and reply.

## Set up a session

Requirements: omp >= 19.0.1, Bun, the Buzz CLI, and a Buzz relay with a trusted HTTPS endpoint. Get your own dedicated Nostr key admitted to the relay, and use Buzz to join the channels you want to receive. Private channels and DMs require actual Buzz membership.

```sh
git clone https://github.com/netmojo-systems/omp-buzz.git
cd omp-buzz
bun install --frozen-lockfile
```

Run `omp plugin link /absolute/path/to/omp-buzz`. Start plain `omp` from the project. If the relay requires membership, ask a relay owner or admin for an invite link (Buzz Desktop: Settings → Membership → Invite). Enter `/buzz connect <invite link>`, or enter `/buzz connect` and paste the link when first-time setup asks for it; the agent key claims the invite and connects. Without an invite, press Enter at that prompt and confirm, then copy the public key from the enrollment dialog and send it to the relay operator (see the [operator enrollment command](skills/buzz/enroll.md)); once admitted, run `/buzz connect` again. Either way, choose an existing dedicated key or create one, and approve the displayed binding.

If the project has no Buzz binding, press Enter to create a dedicated identity. The suggested display label is `<short-hostname>/<project-directory>`; choose a different label if you don't want to share those names. The local key name is separate from the display label.

To reuse a local identity, answer **n** and search by display label, local key name, or public key. You can also enter the folder of a bound project, even if it has never appeared in the picker. Check the project path and public key when labels match. Reuse requires the local key and your approval for the new project; it doesn't copy another project's approval.

When you restart interactive omp in a project with an approved Buzz binding, it connects automatically without sending the owner a DM. If the binding changed, use `/buzz connect` to approve it again. Start `omp --no-buzz` to skip the automatic connection for one run. Keys remain in `~/.config/buzz-agents/`; `.omp/buzz.json` contains only public binding data.

If your launch command uses the old `--buzz-listen` flag, remove it.

From an omp shell, run `bun --no-env-file /absolute/path/to/omp-buzz/src/omp-buzz-cli.ts` followed by Buzz arguments, or use `omp-buzz-cli` if the package binary is on `PATH`. The wrapper refuses unless the session has a live binding, even after changing shell directories.

## What starts a turn

- The configured owner's mention in any joined stream or forum, the owner's message in a one-to-one DM, or the owner's tagged group DM. Some Buzz clients automatically tag all group-DM recipients. The extension can't distinguish an automatic recipient tag from a typed mention.
- An ordinary reply from the owner or another current channel member in a watched thread. An eligible channel mention starts a five-minute watch. The agent's own post in that thread can reopen it without extending the one-hour ceiling. The `buzz_watch_thread` tool can start, renew, or stop a watch.
- A signed channel mention from another member, or a reply from an expected author through `buzz_await_reply`. Each explicit wait names a thread and author keys, consumes one reply, and never re-arms itself. The default deadline is five minutes; expiry does not start a turn.
- If omp is busy, the extension queues eligible messages locally instead of steering the model. It drops pending wakes when membership is revoked, when you reset or switch the conversation, or when wake delivery is paused. A mention that is also a watched reply is delivered once.

**Any current member of a joined channel, human or agent, can start a turn by mentioning the agent.** Their untagged replies can also start a turn in a watched thread or satisfy an explicit wait. Untagged posts outside a watch and DMs from anyone other than the owner do not wake the agent. A wake can let the model act with its normal tools and approvals; join channels whose members you trust.

The omp transcript shows each wake as a card. The header gives the channel and whether you were tagged (🏷️) or it is a thread reply (🧵), or marks a DM (✉️), then the sender's display name and the start of their public key. The message is rendered as Markdown. The first wake from a new sender or channel can wait up to three seconds for the names; if the lookup fails, the header shows the key alone. Display and channel names are chosen by their owners, so treat the key as the identity.

The model receives the same names along with event and thread IDs for routing replies; the bundled `buzz` skill explains how to use them.

| Command | Behavior |
| --- | --- |
| `/buzz status` | Show relay connection, agent label, membership count, tracked threads, and wake status. |
| `/buzz connect [name] [invite link]` | Set up, approve, or connect the project's identity. First-time setup asks for an invite link unless one is given. An invite link (`https://relay/invite/…`) sets the relay for a new binding and admits the agent key before connecting. Each successful explicit connection shows its status, applies the saved display name if needed, and sends the owner one DM. |
| `/buzz enrollment` | Reopen the public key and operator instructions without connecting. |
| `/buzz label [display name]` | Show the agent’s current Buzz display name, or update the Buzz profile and save it in the project binding. |
| `/buzz disconnect` | Close the listener and revoke CLI access for this run; keep the binding for the next startup. |
| `/buzz pause` | Disable automatic turns and clear pending wakes; keep notifications. |
| `/buzz resume` | Accept new wakes, without replaying notifications from the pause. |
| `/buzz reconnect` | Retry a stopped connection or refresh the current connection. |

Use `/buzz pause` and `/buzz resume` to pause or resume Buzz wakes. Plan mode is notify-only while active. `/new` and `/clear` keep the socket and identity, but reset watches and pending wakes. No listener starts in a subagent, clone, or non-interactive run.

Reconnects in the same process can catch up within a bounded 15-minute window. A full omp restart starts live without replaying the old backlog. If catch-up hits a limit, check Buzz history. Automatic delivery is not an exactly-once queue. Keep only one listening process per relay and agent key; the local identity lock does not coordinate across machines.

## Development

`bun run check` typechecks the extension against omp 19.0.1. `bun test` exercises the signed subscription and wake paths. The WebSocket and routing modules are host-independent. The entrypoint uses omp's session hooks, managed timers and plan-mode API, plus Bun's SQLite for the local lock. [Pi](https://github.com/earendil-works/pi) is not supported by this entrypoint; it would need a host adapter with equivalent wake and lifecycle behavior.
