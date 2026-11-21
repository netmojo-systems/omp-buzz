# Buzz for Oh My Pi

This extension lets an existing interactive omp session receive Buzz mentions and DMs and follow thread replies. It uses a persistent, authenticated WebSocket. It does not need Herdr, Buzzr, or a channel named after the session. Use the [Buzz CLI](https://github.com/block/buzz/tree/main/crates/buzz-cli) to join channels, read history, and reply.

## Set up a session

Requirements: omp 19.0.1, Bun, the Buzz CLI, and a Buzz relay with a trusted HTTPS endpoint. Get your own dedicated Nostr key admitted to the relay, and use Buzz to join the channels you want to receive. Private channels and DMs require actual Buzz membership. Do not use the owner's private key or share an agent identity with a bridge or another host that is already listening.

```sh
git clone https://github.com/netmojo-systems/omp-buzz.git
cd omp-buzz
bun install --frozen-lockfile
```

Launch from any working directory. `BUZZ_PRIVATE_KEY` must already be loaded into your environment from a local secret store or permission-restricted file. Do not pass the key in command-line arguments, put it in a project config, or paste it into a prompt. The same environment lets `buzz` sign the agent's outgoing messages.

```sh
unset BUZZ_AUTH_TAG
export BUZZ_RELAY_URL=https://buzz.example.org
export OMP_BUZZ_OWNER_PUBKEY='REPLACE_WITH_OWNER_PUBLIC_KEY_HEX'
omp --extension /absolute/path/to/omp-buzz --buzz-listen
```

The owner setting is a public key, not a private key. Without it, the extension shows notifications but never sends messages to the model. Set `OMP_BUZZ_RELAY_PUBKEY` to pin the relay's signing key; otherwise the extension reads the `self` key from the same relay's trusted HTTPS NIP-11 response. No implicit relay or account is selected. To link it via [omp's plugin manager](https://omp.sh/docs/plugins), run `omp plugin link /absolute/path/to/omp-buzz`, then launch with `--buzz-listen`, without `--extension`.

## What starts a turn

- The configured owner's mention in any joined stream or forum, the owner's message in a one-to-one DM, or the owner's tagged group DM. Some Buzz clients automatically tag all group-DM recipients. The extension can't distinguish an automatic recipient tag from a typed mention.
- An ordinary owner reply inside a watched thread. An eligible channel mention starts a five-minute watch. When the agent posts in that thread, it opens another five-minute window, even if the first window expired. Inbound replies don't extend it. Tracking ends after an hour, or when you stop the watch or reset the conversation. The `buzz_watch_thread` tool can start, renew, or stop a watch given a channel UUID and canonical root event ID.
- If omp is busy, the extension queues eligible messages locally instead of steering the model. It drops pending wakes when membership is revoked, when you reset or switch the conversation, or when wake delivery is paused. A mention that is also a watched reply is delivered once.

Other qualifying messages produce a UI notification, not model context. Signed Buzz messages are attributed as external conversation data, not local commands. An automatic wake can still let the model take actions using its normal tools and approvals; enable it only for an owner you trust to prompt that session.

| Command | Behavior |
| --- | --- |
| `/buzz status` | Show relay connection, membership count, tracked threads, and wake status. |
| `/buzz pause` | Disable automatic turns and clear pending wakes; keep notifications. |
| `/buzz resume` | Accept new wakes, without replaying notifications from the pause. |
| `/buzz reconnect` | Retry a stopped connection or refresh the current connection. |

Escape while a turn is running pauses Buzz wakes until you resume. Plan mode is notify-only while active. `/new` and `/clear` keep the socket and identity, but reset watches and pending wakes. No listener starts in a subagent, clone, or non-interactive run.

Reconnects in the same process can catch up within a bounded 15-minute window. A full omp restart starts live without replaying the old backlog. If catch-up hits a limit, check Buzz history. Automatic delivery is not an exactly-once queue. Keep only one listening process per relay and agent key; the local identity lock does not coordinate across machines.

## Development

`bun run check` typechecks the extension against omp 19.0.1. `bun test` exercises the signed subscription and wake paths. The WebSocket and routing modules are host-independent. The entrypoint uses omp's session hooks, managed timers and plan-mode API, plus Bun's SQLite for the local lock. [Pi](https://github.com/earendil-works/pi) is not supported by this entrypoint; it would need a host adapter with equivalent wake and lifecycle behavior.
