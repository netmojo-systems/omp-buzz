import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { Database } from 'bun:sqlite';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Buzz, type Delivery } from './buzz.ts';
import { type Timer } from './relay.ts';
import { approved, BuzzIdentityInUseError, claim, loadBinding, projectRoot, publishLease, readKey, relayUrl, saveLabel, type Binding } from './binding.ts';
import { askForInvite, claimInvite, parseInvite, prepareBinding, showEnrollment } from './setup.ts';
import { rememberProject } from './discovery.ts';
import { announceConnection, profileHasLabel } from './announce.ts';
import { channelName, label, parseNotice, profileName, wakeContent, type Names } from './notice.ts';
const wrapper = fileURLToPath(new URL('./omp-buzz-cli.ts', import.meta.url));

const MAX_PENDING = 32;
const MAX_PENDING_AGE = 15 * 60 * 1000;
/** A wake waits this long for display names, then goes out with the sender's key alone. */
const NAME_LOOKUP_MS = 3000;
const MAX_CACHED_NAMES = 128;

export default function ompBuzz(pi: ExtensionAPI) {
  pi.registerMessageRenderer('omp-buzz', (message, _options, theme) => {
    const notice = parseNotice(message.content);
    if (!notice) return undefined;
    const muted = (text: string) => theme.fg('muted', text);
    const body = (row: string) => theme.bg('customMessageBg', row);
    const from = notice.sender ? `${notice.sender}${muted(` (${notice.key})`)}` : notice.key;
    const header = `${theme.bold(theme.fg('customMessageLabel', '🐝 Buzz'))}${muted(` · ${notice.place} · From: `)}${from}`;
    const card = new pi.pi.Container();
    card.addChild(new pi.pi.Text(header, 1, 1, row => theme.bg('selectedBg', row)));
    card.addChild(new pi.pi.Markdown(notice.text, 1, 0, pi.pi.getMarkdownTheme(), {
      bgColor: body, color: row => theme.fg('customMessageText', row), proseFg: true,
    }));
    return card;
  });

  let ctx: ExtensionContext | undefined;
  let listener: Buzz | undefined;
  let lock: Database | undefined;
  let queue: { value: Delivery; queued: number; names?: Names }[] = [];
  const names = new Map<string, Promise<string | undefined>>();
  let nameLookups = new AbortController();
  let drainTimer: Timer | undefined;
  let paused = false;
  let lastStatus: string | undefined;
  let settling = false;
  let suppressUntil = 0;
  let root: string | undefined;
  let binding: Binding | undefined;
  let binary: string | undefined;
  let leasedId: string | undefined;
  let revoke: (() => void) | undefined;
  let changing = false;
  let ownerNotice: AbortController | undefined;
  /** What to report when the listener next reaches `connected`: nothing, the status, or the status and an owner DM. */
  let report: 'tool' | 'startup' | 'command' = 'tool';

  function showStatus(context: ExtensionContext) {
    if (!listener) {
      context.ui.notify('Buzz is not active. Run /buzz connect.', 'info');
      return;
    }
    const as = binding ? (label(binding.label) ?? label(binding.name)) : undefined;
    context.ui.notify(`Buzz ${listener.summary(as)}; ${queue.length} pending; ${paused ? 'paused' : inPlan() ? 'plan mode' : 'wakes enabled'}`, 'info');
  }

  async function buzz(sessionId: string, signal: AbortSignal, ...args: string[]): Promise<unknown> {
    if (signal.aborted || leasedId !== sessionId) throw new Error('Buzz is no longer connected for this session.');
    const result = await pi.exec('/usr/bin/env', [`PI_SESSION_ID=${sessionId}`, 'bun', '--no-env-file', wrapper, '--format', 'json', ...args], { signal });
    if (result.code !== 0) throw new Error('Buzz CLI call failed');
    const reply: unknown = JSON.parse(result.stdout);
    const read = args[1] === 'get' && (args[0] === 'users' || args[0] === 'channels');
    if (!read && (!reply || typeof reply !== 'object' || !('accepted' in reply) || reply.accepted !== true)) {
      throw new Error('Buzz did not accept the request');
    }
    return reply;
  }

  /** One CLI lookup per sender or channel per connection; a failed lookup is retried on the next wake. */
  function named(key: string, pick: (reply: unknown) => string | undefined, ...args: string[]) {
    let name = names.get(key);
    if (!name) {
      if (names.size >= MAX_CACHED_NAMES) {
        const oldest = names.keys().next().value;
        if (oldest !== undefined) names.delete(oldest);
      }
      const signal = AbortSignal.any([nameLookups.signal, AbortSignal.timeout(NAME_LOOKUP_MS)]);
      const request = buzz(leasedId ?? '', signal, ...args).then(pick).catch(() => undefined);
      name = request.then(found => {
        if (found === undefined && names.get(key) === name) names.delete(key);
        return found;
      });
      names.set(key, name);
    }
    return name;
  }

  async function resolveNames({ author, room, dm }: Delivery): Promise<Names> {
    const [sender, channel] = await Promise.all([
      named(author, profiles => profileName(profiles, author), 'users', 'get', '--pubkey', author),
      dm ? undefined : named(room, channelName, 'channels', 'get', '--channel', room),
    ]);
    return { sender, channel };
  }

  async function notifyOwner(candidate: Binding, sessionId: string, notice: AbortController) {
    try {
      await announceConnection(candidate, notice.signal,
        (signal, ...args) => buzz(sessionId, signal, ...args),
        message => ctx?.ui.notify(message, 'warning'));
    } catch {
      if (!notice.signal.aborted) ctx?.ui.notify('Buzz connected, but could not send the owner a DM. Check Buzz before retrying.', 'warning');
    } finally {
      if (ownerNotice === notice) ownerNotice = undefined;
    }
  }

  function lease(ready: boolean) {
    const id = ready ? ctx?.sessionManager.getSessionId() : undefined;
    if (id === leasedId) return;
    nameLookups.abort();
    nameLookups = new AbortController();
    names.clear();
    const release = revoke;
    ownerNotice?.abort();
    revoke = undefined;
    leasedId = undefined;
    release?.();
    if (id && binding && binary) {
      revoke = publishLease(id, binding, binary);
      leasedId = id;
    }
  }

  function teardown() {
    discard();
    ownerNotice?.abort();
    ownerNotice = undefined;
    try { lease(false); }
    finally {
      listener?.close();
      listener = undefined;
      lock?.close();
      lock = undefined;
      binding = undefined;
      binary = undefined;
      paused = settling = false;
      lastStatus = undefined;
      report = 'tool';
      suppressUntil = 0;
      ctx?.ui.setStatus('omp-buzz', undefined);
      ctx = undefined;
    }
  }

  const isMain = (context: ExtensionContext) => context.agent?.kind === 'main' && context.mode === 'tui';
  const inPlan = () => ctx?.sessionModes?.getState().plan.status !== 'inactive';

  function discard() {
    queue = [];
    drainTimer?.();
    drainTimer = undefined;
  }

  function scheduleDrain(ms: number) {
    if (!ctx || drainTimer !== undefined || !queue.length) return;
    const context = ctx;
    const timer = context.setTimeout(drain, ms);
    drainTimer = () => context.clearTimer(timer);
  }

  function drain() {
    drainTimer = undefined;
    if (!ctx || !listener || !queue.length) return;
    if (paused || inPlan()) { discard(); return; }
    if (Date.now() - queue[0].queued > MAX_PENDING_AGE) {
      queue = queue.filter(item => Date.now() - item.queued <= MAX_PENDING_AGE);
      ctx.ui.notify('Buzz wake queue expired; check Buzz for unread messages.', 'warning');
    }
    if (!queue.length) return;
    const head = queue[0];
    const awaitingNames = !head.names && Date.now() - head.queued < NAME_LOOKUP_MS + 500;
    if (awaitingNames || settling || !listener.membershipReady || !ctx.isIdle() || ctx.hasPendingMessages()) {
      // Local queue only. No network read, and the queue has a fixed age and size limit.
      scheduleDrain(250);
      return;
    }
    queue.shift();
    if (listener.eligible(head.value)) {
      listener.autoWatch(head.value);
      pi.sendMessage({
        customType: 'omp-buzz', display: true, attribution: 'agent',
        content: wakeContent(head.value, head.names),
      }, { deliverAs: 'followUp', triggerTurn: true });
    }
    scheduleDrain(250);
  }

  function skipReason(value: Delivery): string | undefined {
    if (!value.canWake) return 'not allowed to wake';
    if (paused) return 'paused, /buzz resume';
    if (inPlan()) return 'plan mode';
    if (value.time < suppressUntil) return 'before reset';
    return undefined;
  }

  function updateStatus() {
    if (!ctx) return;
    if (paused) ctx.ui.setStatus('omp-buzz', 'Buzz: wakes paused (/buzz resume)');
    else ctx.ui.setStatus('omp-buzz', lastStatus ? `Buzz: ${lastStatus}` : undefined);
  }

  function receive(value: Delivery): boolean {
    if (!ctx || !listener) return false;
    const skipped = skipReason(value);
    if (skipped) {
      ctx.ui.notify(`Buzz ${value.reason} · ${value.room} · ${value.author.slice(0, 8)} (no wake: ${skipped})`, 'info');
      return false;
    }
    if (queue.length >= MAX_PENDING) {
      ctx.ui.setStatus('omp-buzz', 'Buzz wake queue full; check Buzz');
      return false;
    }
    const item: (typeof queue)[number] = { value, queued: Date.now() };
    queue.push(item);
    void resolveNames(value).then(found => { item.names = found; scheduleDrain(0); });
    scheduleDrain(0);
    return true;
  }

  function pause() {
    paused = true;
    discard();
    updateStatus();
    ctx?.ui.notify('Buzz wakes paused. Use /buzz resume to receive new wakes.', 'info');
  }

  function newConversation(context: ExtensionContext) {
    if (!listener || !isMain(context)) return;
    discard();
    settling = false;
    suppressUntil = Math.floor(Date.now() / 1000) + 1;
    ctx = context;
    listener.clearWatches();
    lease(listener.membershipReady);
  }

  function connect(context: ExtensionContext, candidate: Binding, mode: 'tool' | 'startup' | 'command' = 'tool') {
    if (listener) {
      // The listener's key, relay, and owner (who may wake it and gets the connect DM) are fixed when it starts.
      if (binding?.agent !== candidate.agent || binding.relay !== candidate.relay || binding.owner !== candidate.owner) {
        return 'The Buzz binding changed since this listener started. Run /buzz disconnect, then /buzz connect.';
      }
      if (mode === 'command' && listener.stopped) {
        // A terminal rejection (for example, a key not yet admitted) stops the listener. Retry it in place so pause state, watches, and the lease carry over.
        report = 'command';
        listener.reconnect();
        return 'Reconnecting to Buzz; check /buzz status.';
      }
      if (mode === 'command') showStatus(context);
      return 'Buzz already has a listener.';
    }
    report = mode;
    const executable = Bun.which('buzz');
    if (!executable) throw new Error('Install the Buzz CLI before connecting.');
    const key = readKey(candidate.name);
    try {
      if (key.agent !== candidate.agent) throw new Error('The Buzz key does not match the project binding.');
      lock = claim(candidate);
      binding = candidate;
      binary = realpathSync(executable);
      const settings = { url: relayUrl(candidate.relay), secret: key.secret, self: key.agent, owner: candidate.owner };
      ctx = context;
      listener = new Buzz(settings, {
        later: (fn, ms) => {
          const owner = ctx ?? context;
          const timer = owner.setTimeout(fn, ms);
          return () => owner.clearTimer(timer);
        },
      }, {
        delivery: receive,
        waitExpired: (_room, root) => ctx?.ui.notify(`Buzz reply wait expired for thread ${root.slice(0, 12)}.`, 'info'),
        invalidated: room => {
          const before = queue.length;
          queue = queue.filter(item => room !== undefined && item.value.room !== room);
          if (queue.length < before) ctx?.ui.notify('Buzz discarded queued wakes after membership changed.', 'warning');
        },
        readiness: lease,
        status: (status, warn) => {
          lastStatus = status;
          if (!paused) ctx?.ui.setStatus('omp-buzz', `Buzz: ${status}`);
          if (warn) ctx?.ui.notify(`Buzz: ${status}`, 'warning');
          if (status.startsWith('Buzz rejected this identity')) report = 'tool';
          if (status === 'connected' && report !== 'tool' && leasedId && ctx) {
            const explicit = report === 'command';
            report = 'tool';
            showStatus(ctx);
            if (explicit && binding) {
              ownerNotice = new AbortController();
              void notifyOwner(binding, leasedId, ownerNotice);
            }
          }
        },
      });
      listener.start();
      if (root) rememberProject(root);
      return 'Connecting to Buzz; check /buzz status.';
    } catch (error) {
      key.secret.fill(0);
      teardown();
      throw error;
    }
  }

  function approvedBinding() {
    if (!root) return undefined;
    const candidate = loadBinding(root);
    if (candidate && !approved(root, candidate)) throw new Error('Run /buzz connect to approve this project binding first.');
    return candidate;
  }

  function connectApproved(context: ExtensionContext) {
    const candidate = approvedBinding();
    if (!candidate) throw new Error('Run /buzz connect to set up this project binding first.');
    return connect(context, candidate);
  }
  pi.registerFlag('no-buzz', { type: 'boolean', description: 'Do not connect to Buzz automatically in this session' });
  pi.on('session_start', (_event, context) => {
    if (!isMain(context) || root) return;
    try {
      root = projectRoot(context.cwd);
      if (pi.getFlag('no-buzz')) return;
      const candidate = approvedBinding();
      if (candidate) connect(context, candidate, 'startup');
    } catch (error) {
      if (error instanceof BuzzIdentityInUseError) {
        context.ui.notify(error.message, 'info');
      } else {
        const detail = error instanceof Error ? error.message : 'Unknown error.';
        context.ui.notify(`Buzz did not connect: ${detail}`, 'error');
      }
    }
  });
  pi.on('session_switch', (_event, context) => newConversation(context));
  pi.on('session_clear', (_event, context) => newConversation(context));
  pi.on('session_branch', (_event, context) => newConversation(context));
  pi.on('session_tree', (_event, context) => newConversation(context));
  pi.on('mode_changed', (event, context) => {
    if (!listener || !isMain(context)) return;
    if (event.state.plan.status !== 'inactive') discard();
    else if (event.previous.plan.status !== 'inactive') suppressUntil = Math.floor(Date.now() / 1000) + 1;
  });
  pi.on('agent_start', (_event, context) => { if (listener && isMain(context)) settling = true; });
  pi.on('agent_end', (event, context) => {
    if (!listener || !isMain(context)) return;
    settling = event.willContinue === true && !event.awaitingAsyncWork;
    scheduleDrain(0);
  });
  pi.on('session_shutdown', (_event, context) => { if (isMain(context)) teardown(); });

  pi.registerCommand('buzz', {
    description: 'Buzz listener: connect (DM owner on each new explicit connection), enrollment, label, disconnect, status, pause, resume, reconnect',
    handler: async (args, context) => {
      if (!isMain(context)) return;
      const [command, ...words] = args.trim().split(/\s+/);
      if (command === 'label') {
        const next = args.trim().slice(command.length).trim();
        const id = context.sessionManager.getSessionId();
        const active = binding;
        if (!next) {
          if (leasedId === id && active) {
            const savedLabel = label(active.label, Infinity);
            try {
              const profiles = await buzz(id, AbortSignal.timeout(15_000), 'users', 'get', '--pubkey', active.agent);
              const live = profileName(profiles, active.agent, Infinity);
              if (live) context.ui.notify(`Buzz display name: ${live}.`, 'info');
              else if (savedLabel) context.ui.notify(`No Buzz display name is set on the relay; saved project label is ${savedLabel}.`, 'info');
              else context.ui.notify(`No Buzz display name is set for ${label(active.name) ?? active.name}. Use /buzz label <display name>.`, 'info');
            } catch {
              if (savedLabel) context.ui.notify(`Could not reach Buzz; saved project label is ${savedLabel}.`, 'warning');
              else context.ui.notify('Could not read the Buzz display name.', 'warning');
            }
            return;
          }
          const saved = root ? loadBinding(root) : undefined;
          const savedLabel = label(saved?.label, Infinity);
          if (savedLabel) context.ui.notify(`Buzz is not connected; saved project label is ${savedLabel}.`, 'info');
          else if (saved) context.ui.notify(`Buzz is not connected; no display name is saved for ${label(saved.name) ?? saved.name}.`, 'info');
          else context.ui.notify('No Buzz identity bound to this project. Run /buzz connect first.', 'info');
          return;
        }
        if (leasedId !== id || !root || !active) { context.ui.notify('Connect to Buzz before changing the display name.', 'warning'); return; }
        if (ownerNotice) { context.ui.notify('Wait for the connect announcement to finish before changing the display name.', 'info'); return; }
        try {
          const signal = AbortSignal.timeout(15_000);
          await buzz(id, signal, 'users', 'set-profile', `--name=${next}`);
          const profiles = await buzz(id, signal, 'users', 'get', '--pubkey', active.agent);
          if (!profileHasLabel(profiles, active.agent, next)) throw new Error('The relay profile did not change.');
          if (binding === active) binding = { ...active, label: next };
          context.ui.notify(`Buzz display name updated to ${next}.`, 'info');
        } catch {
          context.ui.notify('Could not confirm the Buzz display name update. Check your Buzz profile before retrying.', 'warning');
          return;
        }
        try {
          saveLabel(root, active, next);
          rememberProject(root);
        } catch {
          context.ui.notify('The Buzz display name changed, but the project label could not be saved. Check .omp/buzz.json.', 'warning');
        }
        return;
      }
      if (command === 'connect' || command === 'enrollment' || command === 'disconnect') {
        if (changing) { context.ui.notify('A Buzz setup operation is in progress.', 'warning'); return; }
        changing = true;
        try {
          const usage = `Usage: /buzz ${command}${command === 'connect' ? ' [name] [invite link]' : ''}`;
          const link = command === 'connect' ? words.find((word) => word.includes(':')) : undefined;
          const names = words.filter((word) => word !== link);
          if (!root || names.length > (command === 'connect' ? 1 : 0)) throw new Error(usage);
          if (command === 'disconnect') {
            teardown();
            context.ui.notify('Disconnected from Buzz.', 'info');
          } else if (command === 'enrollment') {
            const candidate = loadBinding(root);
            if (!candidate) throw new Error('No Buzz identity bound to this project. Run /buzz connect first.');
            await showEnrollment(context, candidate);
          } else {
            let invite = link ? parseInvite(link) : undefined;
            if (!link && !loadBinding(root)) {
              const offered = await askForInvite(context);
              if (offered === undefined) return;
              invite = offered ?? undefined;
            }
            const candidate = await prepareBinding(context, root, names[0] ?? '', invite?.relay);
            // connect() retries a listener the relay stopped before admission and leaves a healthy one alone.
            if (candidate && invite) context.ui.notify(await claimInvite(candidate, invite.code), 'info');
            if (candidate) context.ui.notify(connect(context, candidate, 'command'), 'info');
          }
        } catch (error) {
          context.ui.notify(error instanceof Error ? error.message : 'Buzz operation failed.', 'error');
        } finally { changing = false; }
        return;
      }
      if (!listener || !isMain(context)) {
        context.ui.notify('Buzz is not active. Run /buzz connect.', 'info');
        return;
      }
      switch (args.trim()) {
        case '':
        case 'status':
          showStatus(context);
          break;
        case 'pause': pause(); break;
        case 'resume':
          if (paused) {
            suppressUntil = Math.floor(Date.now() / 1000) + 1;
            paused = false;
            updateStatus();
          }
          context.ui.notify(inPlan() ? 'Buzz remains notify-only in plan mode.' : 'Buzz will handle new messages without replaying paused wakes.', 'info');
          break;
        case 'reconnect': listener.reconnect(); break;
        default: context.ui.notify('Usage: /buzz connect [name] [invite link]|enrollment|label <display name>|disconnect|status|pause|resume|reconnect', 'info');
      }
    },
  });

  const z = pi.zod;
  pi.registerTool({
    name: 'buzz_connect', label: 'Connect to Buzz', approval: 'write',
    description: 'Connect to this project’s previously approved Buzz binding. First-time setup requires /buzz connect.',
    parameters: z.object({}),
    async execute(_id, _params, signal, _update, context) {
      if (!isMain(context) || changing || signal?.aborted) throw new Error('Buzz connect is unavailable.');
      return { content: [{ type: 'text', text: connectApproved(context) }], details: undefined };
    },
  });
  const parameters = z.object({ channel: z.string(), root: z.string(), action: z.enum(['start', 'renew', 'stop']) });
  pi.registerTool({
    name: 'buzz_watch_thread', label: 'Watch a Buzz thread', approval: 'read',
    description: 'Start, renew, or stop a five-minute watch for replies in a joined Buzz channel. Use the canonical root event ID, not the latest reply ID.',
    parameters,
    async execute(_id, params, _signal, _update, context) {
      if (!listener || !isMain(context)) throw new Error('Buzz listener is not active in this session');
      const { channel, root, action } = parameters.parse(params);
      const text = listener.watch(channel, root.toLowerCase(), action);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
  const waitParameters = z.object({
    action: z.enum(['arm', 'stop']),
    channel: z.string().describe('Joined non-DM channel UUID'),
    root: z.string().describe('Canonical thread root event ID'),
    authors: z.array(z.string()).optional().describe('Expected peer public keys in hex (required to arm)'),
    seconds: z.number().optional().describe('Wait duration, 1–3600 seconds; default 300'),
    after: z.string().optional().describe('Your question event ID; replay from its creation second'),
  });
  pi.registerTool({
    name: 'buzz_await_reply', label: 'Await one Buzz peer reply', approval: 'read',
    description: 'Arm or stop one background wait for a reply from specified peers in a Buzz thread. Returns once armed; the first eligible reply can wake this session. No message is sent.',
    parameters: waitParameters,
    async execute(_id, params, signal, _update, context) {
      const active = listener;
      if (!active || !isMain(context)) throw new Error('Buzz listener is not active in this session.');
      const { action, channel, root, authors, seconds, after } = waitParameters.parse(params);
      const room = channel.toLowerCase(), thread = root.toLowerCase();
      if (action === 'stop') active.stopAwaitReply(room, thread);
      else await active.awaitReply(room, thread, (authors ?? []).map(author => author.toLowerCase()), seconds ?? 300, after?.toLowerCase(), signal);
      return {
        content: [{ type: 'text', text: action === 'stop' ? 'Buzz reply wait stopped.' : 'One-shot Buzz reply wait armed. Do not poll.' }],
        details: undefined,
      };
    },
  });
}
