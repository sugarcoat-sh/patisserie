import type { Envelope, Item } from "@patisserie/core";

import { downloadText } from "@/lib/utils";
import type { Message, Messages } from "./messages";
import type { Servers } from "./servers";
import type { Settings } from "./settings";
import type { Threads } from "./threads";

/** See `Dev.transcript` */
export type TranscriptFormat = 'standard' | 'raw';

export type DevDeps = {
  settings: Settings;
  threads: Threads;
  servers: Servers;
  messages: Messages;
}

/** Taps on the logo that turn developer mode on, and how quickly they must follow each other */
const TAPS_TO_ENABLE = 7;
const TAP_WINDOW_MS = 600;
/** Attachments are summarised rather than copied: base64 longer than this is cut */
const MAX_INLINE_DATA = 200;

/**
 * Developer mode: thread transcripts to hand over when something goes wrong. A transcript is
 * everything this device knows of a thread (the node's events, what's still streaming, what the
 * app made of it) plus the server it runs on, as JSON.
 */
export class Dev {
  public readonly settings: Settings;
  public readonly threads: Threads;
  public readonly servers: Servers;
  public readonly messages: Messages;

  private taps = 0;
  private lastTap = 0;

  public constructor(deps: DevDeps) {
    this.settings = deps.settings;
    this.threads = deps.threads;
    this.servers = deps.servers;
    this.messages = deps.messages;
  }

  /** A tap on the logo. Returns true on the tap that turns developer mode on */
  public tap(): boolean {
    const now = Date.now();
    this.taps = now - this.lastTap <= TAP_WINDOW_MS ? this.taps + 1 : 1;
    this.lastTap = now;
    if (this.taps < TAPS_TO_ENABLE || this.settings.devMode.value) return false;
    this.taps = 0;
    this.settings.devMode.value = true;
    return true;
  }

  /**
   * The thread as JSON, in one of two formats.
   * - standard: trimmed to what matters for debugging. The provider's raw payloads dropped, an
   *   item's start cut to its id once it has finished, long outputs cut in the middle, attachments
   *   summarised, one event per line, and the conversation summarised (the events rebuild it)
   * - raw: everything this device holds, untouched
   */
  public transcript(threadId: string, format: TranscriptFormat = 'standard'): string {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error('No such thread');
    const server = this.servers.get(thread.serverId);
    const { events, messages, ...state } = this.messages.snapshot(threadId);
    const header = {
      kind: 'patisserie-transcript',
      version: 1,
      format,
      exportedAt: new Date().toISOString(),
      app: { url: location.origin, userAgent: navigator.userAgent },
      thread,
      server: server ? { id: server.id, name: server.name, state: server.state, capabilities: server.capabilities, info: server.info } : null,
      ...state,
    };
    if (format === 'raw') return JSON.stringify({ ...header, messages, events }, null, 2);

    const finished = new Set(events.flatMap((event) => (event.type === 'item.completed' ? [event.item.id] : [])));
    const lines = events.map((event) => JSON.stringify(compactEvent(event, finished), compactValue));
    const head = JSON.stringify({ ...header, messages: messages.map(summarise) }, compactValue, 1);
    return `${head.slice(0, -2)},\n "events": [\n${lines.join(',\n')}\n ]\n}\n`;
  }

  public async copy(threadId: string, format: TranscriptFormat = 'standard'): Promise<void> {
    await navigator.clipboard.writeText(this.transcript(threadId, format));
  }

  public download(threadId: string, format: TranscriptFormat = 'standard'): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadText(`patisserie-transcript-${threadId.slice(0, 8)}-${stamp}-${format}.json`, this.transcript(threadId, format));
  }
}

/** Long text keeps its start and end, which is where errors and results usually are */
const KEEP_HEAD = 1_500;
const KEEP_TAIL = 500;

/** An item's start says nothing its end won't, once it has ended: keep only which item it was */
function compactEvent(event: Envelope, finished: Set<string>): unknown {
  if (!('item' in event)) return event;
  const { raw: _raw, ...item } = event.item as Item & { raw?: unknown };
  if (event.type === 'item.started' && finished.has(item.id)) return { ...event, item: { id: item.id, kind: item.kind } };
  return { ...event, item };
}

/** A message as the app showed it, in brief */
function summarise(message: Message) {
  return {
    id: message.id,
    role: message.role,
    turn: message.turn,
    parts: message.parts.map((part) => {
      switch (part.type) {
        case 'text': case 'reasoning': return { type: part.type, chars: part.text.length };
        case 'tool': return { type: 'tool', name: part.name, state: part.state };
        case 'media': return { type: 'media', mimeType: part.mimeType };
        case 'image': return { type: 'image', source: part.source, state: part.state, path: part.path };
      }
    }),
  };
}

function compactValue(key: string, value: unknown): unknown {
  const shortened = shortenData(key, value);
  if (typeof shortened !== 'string' || shortened.length <= KEEP_HEAD + KEEP_TAIL) return shortened;
  const cut = shortened.length - KEEP_HEAD - KEEP_TAIL;
  return `${shortened.slice(0, KEEP_HEAD)}\n[… ${cut} chars cut …]\n${shortened.slice(-KEEP_TAIL)}`;
}

/** JSON replacer (standard format): images and other attachments become a note of their size, not megabytes of base64 */
function shortenData(key: string, value: unknown): unknown {
  if (typeof value !== 'string' || value.length <= MAX_INLINE_DATA) return value;
  if (key === 'data') return `[${value.length} chars of base64]`;
  if (value.startsWith('data:')) return `${value.slice(0, value.indexOf(',') + 1)}[${value.length} chars]`;
  return value;
}
