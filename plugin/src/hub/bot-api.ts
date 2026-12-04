import type { TelegramUpdate } from "@gramio/types";
import type { Logger } from "../shared/log.ts";
import type { Entity } from "../shared/markdown.ts";
import type { OutFile } from "../shared/media.ts";
import type { Priority } from "./pace.ts";
import type { Block, RichText } from "./rich-out.ts";
import type { Timers } from "../shared/timers.ts";
import type { Attachment, Button, ButtonPress, Chat, ErrorCategory, ErrorTrait, Message, Origin, Person, RichBlock, RichButton, RichFile, RichMessage, RichText as InboundRichText, TelegramApi, Update } from "./telegram.ts";

import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { z } from "zod";
import { API_BASE } from "../shared/config.ts";
import { field } from "../shared/guards.ts";
import { nullLogger } from "../shared/log.ts";
import { Pace } from "./pace.ts";
import { realTimers } from "../shared/timers.ts";
import { loadPollOffset, savePollOffset } from "./poll-offset.ts";
import { TelegramError } from "./telegram.ts";

const MS_PER_SECOND = 1000;
const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const ATTEMPT_TIMEOUT_MS = 5000;
const SEND_ATTEMPT_TIMEOUT_MS = 60_000;
const NETWORK_RETRY_MS = 300;
const DEADLINE_MS = 120_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
// An upload attempt may take as long as sending its bytes at this rate
// (64 KB/s), on top of the usual attempt timeout.
const UPLOAD_BYTES_PER_MS = 64;
// Telegram lets a bot post about 20 messages a minute in a group, edits
// included; past that it answers 429 and makes the bot wait some 40 s. So
// posts and edits are paced here instead of running into the limit.
const GROUP_POSTS = 20;
const GROUP_POSTS_PER_MS = 60_000;
const GENERAL_TOPIC_ID = 1;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const TOO_LARGE = 413;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;

// The envelope of every Bot API answer.
const answerSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().optional(),
  description: z.string().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

// Results are checked for the fields the hub reads.
const meSchema = z.object({ id: z.number(), username: z.string().optional() });
const sentSchema = z.object({ message_id: z.number() });
const topicSchema = z.object({ message_thread_id: z.number(), name: z.string() });
const fileSchema = z.object({ file_path: z.string().optional(), file_unique_id: z.string().optional() });
// An update keeps every field Telegram sent, typed by the Bot API
// documentation; what routing relies on is checked.
export type WireUpdate = TelegramUpdate;
export const updateSchema = z.custom<WireUpdate>(isUpdate);
const updatesSchema = z.array(updateSchema);

function isUpdate(v: unknown): v is TelegramUpdate {
  if (typeof field(v, "update_id") !== "number") return false;
  const m = field(v, "message");
  return m === undefined || (typeof field(m, "message_id") === "number" && typeof field(field(m, "chat"), "id") === "number");
}

function errorCategory(code: number): ErrorCategory {
  if (code === UNAUTHORIZED) return "unauthorized";
  if (code === FORBIDDEN) return "forbidden";
  if (code === NOT_FOUND) return "not-found";
  if (code === TOO_LARGE) return "too-large";
  if (code === TOO_MANY_REQUESTS) return "flood";
  if (code === CONFLICT) return "conflict";
  if (code >= SERVER_ERROR) return "server";
  return code === BAD_REQUEST ? "bad-request" : "other";
}

function apiError(code: number, description: string, retryAfter?: number): TelegramError {
  const category = errorCategory(code);
  const traits: ErrorTrait[] = [];
  if (/thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(description) && code === BAD_REQUEST) traits.push("topic-not-found");
  if (/message is not modified/i.test(description)) traits.push("not-modified");
  if (/message to edit not found/i.test(description) || (code === BAD_REQUEST && /message to unpin not found|message not found/i.test(description))) traits.push("message-not-found");
  if (/PHOTO_|IMAGE_PROCESS_FAILED/i.test(description)) traits.push("invalid-photo");
  if (code === BAD_REQUEST && /message can't be edited/i.test(description)) traits.push("cannot-edit");
  if (code === BAD_REQUEST && /chat not found/i.test(description)) traits.push("chat-not-found");
  if (code === BAD_REQUEST && /not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|bot was kicked/i.test(description)) traits.push("no-rights");
  if (code === BAD_REQUEST && /upgraded to a supergroup/i.test(description)) traits.push("chat-migrated");
  return new TelegramError(category, traits, description, retryAfter, `Telegram ${code}: ${description}`);
}

const personSchema = z.object({ id: z.number(), is_bot: z.boolean().optional(), first_name: z.string().optional(), last_name: z.string().optional(), username: z.string().optional() });
const chatSchema = z.object({ id: z.number(), type: z.string().optional(), title: z.string().optional(), first_name: z.string().optional(), last_name: z.string().optional(), username: z.string().optional() });
const attachmentSchema = z.object({ file_id: z.string(), file_name: z.string().optional(), mime_type: z.string().optional(), file_size: z.number().optional(), title: z.string().optional(), emoji: z.string().optional() });
const callbackSchema = z.object({ id: z.string(), from: z.object({ id: z.number() }), data: z.string().optional(), message: z.object({ message_id: z.number(), chat: z.object({ id: z.number() }) }).optional() });
const messageSchema = z.object({ message_id: z.number(), date: z.number().optional(), chat: chatSchema.optional(), from: z.unknown().optional(), sender_chat: z.unknown().optional(), message_thread_id: z.number().optional(), is_topic_message: z.boolean().optional(), text: z.string().optional(), caption: z.string().optional(), entities: z.array(z.object({ type: z.string() })).optional(), caption_entities: z.array(z.object({ type: z.string() })).optional(), media_group_id: z.string().optional(), reply_to_message: z.unknown().optional(), forum_topic_created: z.unknown().optional(), quote: z.object({ text: z.string(), is_manual: z.boolean().optional() }).optional(), external_reply: z.unknown().optional(), forward_origin: z.unknown().optional(), rich_message: z.unknown().optional(), location: z.object({ latitude: z.number(), longitude: z.number() }).optional() }).passthrough();
const envelope = new Set(["message_id", "date", "edit_date", "chat", "from", "sender_chat", "message_thread_id", "is_topic_message", "reply_to_message", "external_reply", "quote", "forward_origin", "via_bot", "author_signature", "has_protected_content"]);

function person(value: unknown): Person | undefined {
  const parsed = personSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const p = parsed.data;
  return { id: p.id, isBot: p.is_bot ?? false, firstName: p.first_name ?? "", lastName: p.last_name, username: p.username };
}

function chat(value: unknown): Chat | undefined {
  const parsed = chatSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const c = parsed.data;
  return { id: c.id, type: c.type ?? "", title: c.title, firstName: c.first_name, lastName: c.last_name, username: c.username };
}

function attachment(value: unknown): Attachment | undefined {
  const parsed = attachmentSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const f = parsed.data;
  return { reference: f.file_id, name: f.file_name, mimeType: f.mime_type, size: f.file_size, title: f.title, emoji: f.emoji };
}

function media(value: unknown): Pick<Message, "photo" | "document" | "voice" | "audio" | "video" | "videoNote" | "sticker"> {
  const photos = field(value, "photo");
  return { photo: attachment(Array.isArray(photos) ? photos.at(-1) : undefined), document: attachment(field(value, "document")), voice: attachment(field(value, "voice")), audio: attachment(field(value, "audio")), video: attachment(field(value, "video")), videoNote: attachment(field(value, "video_note")), sticker: attachment(field(value, "sticker")) };
}

function origin(value: unknown): Origin {
  const kind = field(value, "type");
  if (kind === "user") {
    const sender = person(field(value, "sender_user"));
    if (sender) return { kind: "user", person: sender };
  }
  if (kind === "hidden_user") {
    const name = field(value, "sender_user_name");
    if (typeof name === "string") return { kind: "hiddenUser", name };
  }
  if (kind === "chat" || kind === "channel") {
    const source = chat(field(value, kind === "chat" ? "sender_chat" : "chat"));
    const signature = field(value, "author_signature");
    if (source) return { kind, chat: source, ...(typeof signature === "string" ? { signature } : {}) };
  }
  return { kind: "unknown" };
}

function camel(value: string): string {
  return value.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function stringField(value: unknown, key: string): string | undefined {
  const result = field(value, key);
  return typeof result === "string" ? result : undefined;
}

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function inboundText(value: unknown): InboundRichText {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(inboundText);
  if (typeof value !== "object" || value === null) return "";
  const inner = field(value, "text");
  const text = inner === undefined ? undefined : inboundText(inner);
  const kind = camel(stringField(value, "type") ?? "");
  switch (kind) {
    case "bold": case "italic": case "strikethrough": case "code": return { kind, text };
    case "url": return { kind, text, url: stringField(value, "url") };
    case "customEmoji": return { kind, alternativeText: stringField(value, "alternative_text") };
    case "mathematicalExpression": return { kind, expression: stringField(value, "expression") };
    case "button": { const button = field(value, "button"); return { kind, button: button === undefined ? undefined : inboundButton(button) }; }
    case "anchor": return { kind };
    default: return { kind: "unknown", text };
  }
}

function inboundButton(value: unknown): RichButton {
  return { text: inboundText(field(value, "text")), url: stringField(value, "url") };
}

function richFile(value: unknown): RichFile {
  return { reference: stringField(value, "file_id"), name: stringField(value, "file_name"), title: stringField(value, "title") };
}

function inboundBlock(value: unknown): RichBlock {
  const kind = stringField(value, "type") ?? "";
  const text = field(value, "text");
  const credit = field(value, "credit");
  const caption = field(value, "caption");
  const captionCredit = field(caption, "credit");
  const summary = field(value, "summary");
  const location = field(value, "location");
  const latitude = field(location, "latitude");
  const longitude = field(location, "longitude");
  const rawSize = field(value, "size");
  const size = typeof rawSize === "number" || typeof rawSize === "string" ? Number(rawSize) : undefined;
  const content = text === undefined ? undefined : inboundText(text);
  const by = credit === undefined ? undefined : inboundText(credit);
  const cap = typeof caption === "object" && caption !== null ? { text: inboundText(field(caption, "text")), credit: captionCredit === undefined ? undefined : inboundText(captionCredit) } : undefined;
  const blocks = () => values(field(value, "blocks")).map(inboundBlock);
  switch (kind) {
    case "paragraph": case "footer": return { kind, text: content };
    case "heading": return { kind, text: content, size };
    case "pre": return { kind, text: content, language: stringField(value, "language") };
    case "divider": case "anchor": case "thinking": return { kind };
    case "mathematical_expression": return { kind: "mathematicalExpression", expression: stringField(value, "expression") };
    case "list": return { kind, items: values(field(value, "items")).map(item => ({ label: stringField(item, "label"), hasCheckbox: Boolean(field(item, "has_checkbox")), isChecked: Boolean(field(item, "is_checked")), blocks: values(field(item, "blocks")).map(inboundBlock) })) };
    case "blockquote": return { kind, blocks: blocks(), credit: by };
    case "expandable_blockquote": return { kind: "expandableBlockquote", text: content, credit: by };
    case "pullquote": return { kind, text: content, credit: by };
    case "collage": case "slideshow": return { kind, blocks: blocks(), caption: cap };
    case "table": return { kind, cells: values(field(value, "cells")).map(row => values(row).map(cell => inboundText(field(cell, "text")))) };
    case "details": return { kind, summary: summary === undefined ? undefined : inboundText(summary), blocks: blocks() };
    case "map": return { kind, location: typeof location === "object" && location !== null ? { latitude: typeof latitude === "number" ? latitude : undefined, longitude: typeof longitude === "number" ? longitude : undefined } : undefined, caption: cap };
    case "buttons": return { kind, buttons: values(field(value, "buttons")).map(inboundButton) };
    case "photo": return { kind, photo: values(field(value, "photo")).map(richFile), caption: cap };
    case "video": case "animation": case "audio": case "document": return { kind, file: richFile(field(value, kind)), caption: cap };
    case "voice_note": return { kind: "voiceNote", file: richFile(field(value, kind)), caption: cap };
    default: return { kind: "unknown", text: content, blocks: blocks() };
  }
}

function inboundRich(blocks: unknown): RichMessage {
  const photos: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (typeof value !== "object" || value === null) return;
    if (field(value, "type") === "photo") {
      const reference = richFile(values(field(value, "photo")).at(-1)).reference;
      if (reference) photos.push(reference);
    }
    Object.values(value).forEach(walk);
  };
  walk(blocks);
  return { blocks: values(blocks).map(inboundBlock), photos };
}

// A nested message (a reply) without its own chat takes the enclosing message's chat; the hub reads only its id.
function message(value: unknown, enclosing?: Chat): Message | undefined {
  const parsed = messageSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  const c = chat(m.chat) ?? enclosing;
  if (!c) return undefined;
  const external = m.external_reply;
  const blocks = field(m.rich_message, "blocks");
  return { id: m.message_id, date: m.date ?? 0, chat: c, sender: person(m.from), senderChat: chat(m.sender_chat), topicId: m.is_topic_message === true && m.message_thread_id !== GENERAL_TOPIC_ID ? m.message_thread_id : undefined, text: m.text, caption: m.caption, entities: m.entities, captionEntities: m.caption_entities, albumId: m.media_group_id, reply: message(m.reply_to_message, c), isTopicCreated: m.forum_topic_created !== undefined, quote: m.quote ? { text: m.quote.text, isManual: m.quote.is_manual === true } : undefined, externalReply: external ? { ...media(external), origin: origin(field(external, "origin")) } : undefined, forward: m.forward_origin ? origin(m.forward_origin) : undefined, rich: blocks === undefined ? undefined : inboundRich(blocks), location: m.location, serviceFields: Object.keys(m).filter(key => !envelope.has(key)).map(camel), ...media(m) };
}

// Bot API update in, contract update out; the single place the wire shape is read.
export function mapUpdate(update: TelegramUpdate): Update {
  const parsed = callbackSchema.safeParse(update.callback_query);
  const buttonPress: ButtonPress | undefined = parsed.success ? { id: parsed.data.id, senderId: parsed.data.from.id, data: parsed.data.data ?? "", message: parsed.data.message ? { id: parsed.data.message.message_id, chatId: parsed.data.message.chat.id } : undefined } : undefined;
  return { id: update.update_id, message: message(update.message), buttonPress, invalidButtonPress: update.callback_query !== undefined && !parsed.success };
}

function entity(e: Entity): object {
  return { type: e.type, offset: e.offset, length: e.length, ...(e.url === undefined ? {} : { url: e.url }), ...(e.language === undefined ? {} : { language: e.language }) };
}

function richText(text: RichText): unknown {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(richText);
  return text.type === "url" ? { type: text.type, text: richText(text.text), url: text.url } : { type: text.type, text: richText(text.text) };
}

function richBlock(block: Block): object {
  switch (block.type) {
    case "paragraph": return { type: block.type, text: richText(block.text) };
    case "heading": return { type: block.type, text: richText(block.text), size: block.size };
    case "pre": return { type: block.type, text: block.text, ...(block.language === undefined ? {} : { language: block.language }) };
    case "blockquote": return { type: block.type, blocks: block.blocks.map(richBlock) };
    case "list": return { type: block.type, items: block.items.map(({ hasCheckbox, isChecked, ...item }) => ({ ...item, ...(hasCheckbox === undefined ? {} : { has_checkbox: hasCheckbox }), ...(isChecked === undefined ? {} : { is_checked: isChecked }), blocks: item.blocks.map(richBlock) })) };
    case "table": return { type: block.type, cells: block.cells.map(row => row.map(({ isHeader, ...cell }) => ({ ...cell, ...(isHeader === undefined ? {} : { is_header: isHeader }), text: richText(cell.text) }))), ...(block.isBordered === undefined ? {} : { is_bordered: block.isBordered }), ...(block.isStriped === undefined ? {} : { is_striped: block.isStriped }) };
    case "divider": return { type: block.type };
  }
}

// A request body: JSON params, or a multipart form built anew for each attempt.
type Body = object | (() => FormData);

type ApiOptions = {
  token: string;
  pollOffsetFile?: string;
  base?: string;
  log?: Logger;
  // Telegram API errors (5xx, 429): attempts with exponential backoff.
  maxAttempts?: number;
  baseDelayMs?: number;
  // Network errors. Some networks let only a fraction of connects to the Bot
  // API through, while an established connection works fine and is reused. So
  // an attempt that gets no answer is abandoned quickly instead of waiting for
  // the OS connect timeout (~21 s on Windows), and retried until the deadline.
  attemptTimeoutMs?: number;
  // A send that may already be in the chat is not abandoned that quickly: a
  // slow answer to it is waited for, as a retry would post the message twice.
  sendAttemptTimeoutMs?: number;
  networkRetryMs?: number;
  deadlineMs?: number;
  groupPace?: { count: number; perMs: number };
  // The clock and the waits (flood, retries, pace); real ones when not given.
  timers?: Timers;
};

// Calls that go on while the bot waits out a flood limit: polling, and
// answers to button presses, which are not messages in a chat.
const FLOOD_FREE = new Set(["getUpdates", "getMe", "answerCallbackQuery"]);
// Calls that put something in the group or change it, and so count towards
// its limit; a new message goes before an edit.
const PACED: Record<string, Priority> = {
  sendMessage: "send",
  sendRichMessage: "send",
  sendPhoto: "send",
  sendVideo: "send",
  sendAudio: "send",
  sendAnimation: "send",
  sendDocument: "send",
  sendMediaGroup: "send",
  createForumTopic: "send",
  editMessageText: "edit",
  editMessageReplyMarkup: "edit",
  deleteMessage: "edit",
  editForumTopic: "edit",
  pinChatMessage: "edit",
  unpinChatMessage: "edit",
};

export class BotApi implements TelegramApi {
  private base: string;
  private log: Logger;
  private maxAttempts: number;
  private baseDelayMs: number;
  private attemptTimeoutMs: number;
  private sendAttemptTimeoutMs: number;
  private networkRetryMs: number;
  private deadlineMs: number;
  // Until when Telegram asked the bot to wait (429 retry_after).
  private floodUntil = 0;
  private pace: Pace;
  private timers: Timers;
  private offset = 0;
  private botId: number | undefined;

  constructor(private opts: ApiOptions) {
    this.base = opts.base ?? API_BASE;
    this.log = opts.log ?? nullLogger;
    this.maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
    this.baseDelayMs = opts.baseDelayMs ?? BASE_DELAY_MS;
    this.attemptTimeoutMs = opts.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
    this.sendAttemptTimeoutMs = opts.sendAttemptTimeoutMs ?? SEND_ATTEMPT_TIMEOUT_MS;
    this.networkRetryMs = opts.networkRetryMs ?? NETWORK_RETRY_MS;
    this.deadlineMs = opts.deadlineMs ?? DEADLINE_MS;
    this.timers = opts.timers ?? realTimers;
    this.pace = new Pace(opts.groupPace?.count ?? GROUP_POSTS, opts.groupPace?.perMs ?? GROUP_POSTS_PER_MS, this.timers);
  }

  // When the current flood wait ends; in the past if there is none.
  floodEndsAt(): number {
    return this.floodUntil;
  }

  // Retries network errors until the deadline, and 5xx and 429 (honouring
  // retry_after) up to maxAttempts; other API errors are thrown at once.
  // `waitMs` is how long Telegram may legitimately hold the request (long poll).
  // A 429 holds every call to chats until retry_after passes: more requests
  // meanwhile only get more 429s. A call without retries is not held but fails.
  // A paced call takes one slot of the group's pace, whatever its attempts:
  // during an outage they mostly never reach Telegram.
  async call<T>(method: string, params: Body, result: z.ZodType<T>, o: { signal?: AbortSignal; retry?: boolean; waitMs?: number; sends?: boolean } = {}): Promise<T> {
    const priority = PACED[method];
    if (priority) await this.pace.take(priority);
    const deadline = this.timers.now() + this.deadlineMs;
    const timeoutMs = (o.sends ? this.sendAttemptTimeoutMs : this.attemptTimeoutMs) + (o.waitMs ?? 0);
    let apiFailures = 0;
    let netFailures = 0;
    for (;;) {
      const flood = FLOOD_FREE.has(method) ? 0 : this.floodUntil - this.timers.now();
      if (flood > 0) {
        if (o.retry === false) throw apiError(TOO_MANY_REQUESTS, "Too Many Requests: waiting out the flood limit", Math.ceil(flood / MS_PER_SECOND));
        await this.timers.sleep(flood);
      }
      let wait: number;
      try {
        const answer = await this.callOnce(method, params, result, timeoutMs, o.signal);
        if (netFailures) this.log.info(`telegram ${method} got through after ${netFailures} failed attempt(s)`);
        return answer;
      } catch (e) {
        if (e instanceof TelegramError && e.category === "flood" && e.retryAfter != null) this.floodUntil = Math.max(this.floodUntil, this.timers.now() + e.retryAfter * MS_PER_SECOND);
        if (o.retry === false || o.signal?.aborted) throw e;
        if (e instanceof TelegramError) {
          if (!(e.category === "flood" || e.category === "server") || ++apiFailures >= this.maxAttempts) throw e;
          wait = e.retryAfter != null ? e.retryAfter * MS_PER_SECOND : Math.min(this.baseDelayMs * 2 ** (apiFailures - 1), MAX_DELAY_MS);
          this.log.warn(`telegram ${method} failed (${e.message}), retry ${apiFailures}/${this.maxAttempts - 1} in ${wait}ms`);
        } else {
          if (this.timers.now() + this.networkRetryMs >= deadline) throw e;
          wait = this.networkRetryMs;
          // One line per streak, not one per attempt.
          if (++netFailures === 1) this.log.warn(`telegram ${method}: no connection (${e instanceof Error ? e.message : e}), retrying`);
        }
      }
      await this.timers.sleep(wait);
    }
  }

  private async callOnce<T>(method: string, params: Body, result: z.ZodType<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    // The attempt timeout runs on the injected timers, so a test can fire it by hand.
    const timeoutController = new AbortController();
    const timeout = timeoutController.signal;
    const timer = this.timers.setTimer(() => timeoutController.abort(new DOMException("The operation timed out.", "TimeoutError")), timeoutMs);
    try {
      return await this.fetchOnce(method, params, result, timeout, signal);
    } finally {
      this.timers.clearTimer(timer);
    }
  }

  private async fetchOnce<T>(method: string, params: Body, result: z.ZodType<T>, timeout: AbortSignal, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.base}/bot${this.opts.token}/${method}`, {
      method: "POST",
      ...(typeof params === "function" ? { body: params() } : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    let json: unknown;
    try {
      json = await res.json();
    } catch (e) {
      if (timeout.aborted || signal?.aborted) throw e;
      throw apiError(res.status, `non-JSON response (HTTP ${res.status})`);
    }
    const answer = answerSchema.safeParse(json);
    if (!answer.success) throw apiError(res.status, `not a Bot API response (HTTP ${res.status})`);
    const body = answer.data;
    if (!body.ok) throw apiError(body.error_code ?? res.status, body.description ?? "unknown error", body.parameters?.retry_after);
    const parsed = result.safeParse(body.result);
    if (!parsed.success) throw apiError(res.status, `unexpected ${method} result: ${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }

  async getMe(signal?: AbortSignal): Promise<{ id: number; username?: string }> {
    const me = await this.call("getMe", {}, meSchema, { signal });
    if (this.botId !== me.id) {
      this.botId = me.id;
      this.offset = this.opts.pollOffsetFile ? loadPollOffset(this.opts.pollOffsetFile, me.id) : 0;
    }
    return me;
  }

  async receive(timeoutSec: number, handler: (update: Update) => Promise<void>, signal?: AbortSignal): Promise<void> {
    if (this.botId === undefined) await this.getMe(signal);
    const updates = await this.call("getUpdates", { offset: this.offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] }, updatesSchema, { signal, retry: false, waitMs: timeoutSec * MS_PER_SECOND });
    for (const update of updates) {
      if (signal?.aborted) return;
      await handler(mapUpdate(update));
      this.offset = Math.max(this.offset, update.update_id + 1);
      if (this.opts.pollOffsetFile && this.botId !== undefined) {
        try { savePollOffset(this.opts.pollOffsetFile, this.botId, this.offset); }
        catch (error) { this.log.warn(`saving the update offset failed: ${error}`); }
      }
    }
  }

  async sendMessage(chatId: string, threadId: number | undefined, text: string, silent: boolean, entities?: Entity[], buttons?: Button[][], replyTo?: number): Promise<{ messageId: number }> {
    const sent = await this.call(
      "sendMessage",
      { chat_id: chatId, ...(threadId === undefined ? {} : { message_thread_id: threadId }), text, disable_notification: silent, ...(entities?.length ? { entities: entities.map(entity) } : {}), ...keyboard(buttons), ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }) },
      sentSchema,
      { sends: true },
    );
    return { messageId: sent.message_id };
  }

  // Without buttons the message loses its keyboard.
  editMessageText(chatId: string, messageId: number, text: string, entities?: Entity[], buttons?: Button[][]): Promise<unknown> {
    return this.call("editMessageText", { chat_id: chatId, message_id: messageId, text, ...(entities?.length ? { entities: entities.map(entity) } : {}), ...keyboard(buttons) }, z.unknown());
  }

  removeKeyboard(chatId: string, messageId: number): Promise<unknown> {
    return this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId }, z.unknown());
  }

  pinMessage(chatId: string, messageId: number): Promise<unknown> {
    return this.call("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true }, z.unknown());
  }

  unpinMessage(chatId: string, messageId: number): Promise<unknown> {
    return this.call("unpinChatMessage", { chat_id: chatId, message_id: messageId }, z.unknown());
  }

  deleteMessage(chatId: string, messageId: number): Promise<unknown> {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId }, z.unknown());
  }

  answerButtonPress(id: string, text?: string): Promise<unknown> {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) }, z.unknown());
  }

  // "typing…" in a topic for up to 5 seconds. One attempt: the next one is
  // seconds away anyway.
  sendTyping(chatId: string, threadId: number): Promise<unknown> {
    return this.call("sendChatAction", { chat_id: chatId, message_thread_id: threadId, action: "typing" }, z.unknown(), { retry: false });
  }

  // Without an emoji the bot's reaction comes off.
  setMessageReaction(chatId: string, messageId: number, emoji?: string): Promise<unknown> {
    return this.call("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: emoji ? [{ type: "emoji", emoji }] : [] }, z.unknown());
  }

  async sendRichMessage(chatId: string, threadId: number, blocks: Block[], silent: boolean): Promise<{ messageId: number }> {
    const sent = await this.call("sendRichMessage", { chat_id: chatId, message_thread_id: threadId, rich_message: { blocks: blocks.map(richBlock) }, disable_notification: silent }, sentSchema, { sends: true });
    return { messageId: sent.message_id };
  }

  // One file by the method of its kind, several as a media group with the
  // caption on the first item (Telegram shows it under the album).
  sendFiles(chatId: string, threadId: number | undefined, files: OutFile[], caption: string, captionEntities: Entity[] | undefined, silent: boolean): Promise<unknown> {
    const cap = caption ? { caption, ...(captionEntities?.length ? { caption_entities: captionEntities.map(entity) } : {}) } : {};
    const single = files.length === 1 ? files[0] : undefined;
    const form = () => {
      const f = new FormData();
      f.set("chat_id", chatId);
      if (threadId !== undefined) f.set("message_thread_id", String(threadId));
      f.set("disable_notification", String(silent));
      if (single) {
        f.set(single.kind, Bun.file(single.path), single.name);
        for (const [k, v] of Object.entries({ ...cap, ...videoFields(single) })) f.set(k, typeof v === "string" ? v : JSON.stringify(v));
        const thumb = thumbOf(single);
        if (thumb) f.set("thumbnail", Bun.file(thumb), "thumbnail.jpg");
      } else {
        const media = files.map((file, i) => ({
          type: file.kind,
          media: `attach://file${i}`,
          ...videoFields(file),
          ...(thumbOf(file) ? { thumbnail: `attach://thumb${i}` } : {}),
          ...(i === 0 ? cap : {}),
        }));
        f.set("media", JSON.stringify(media));
        files.forEach((file, i) => {
          f.set(`file${i}`, Bun.file(file.path), file.name);
          const thumb = thumbOf(file);
          if (thumb) f.set(`thumb${i}`, Bun.file(thumb), "thumbnail.jpg");
        });
      }
      return f;
    };
    const method = single ? `send${single.kind.charAt(0).toUpperCase()}${single.kind.slice(1)}` : "sendMediaGroup";
    const bytes = files.reduce((n, file) => n + file.size, 0);
    return this.call(method, form, z.unknown(), { waitMs: bytes / UPLOAD_BYTES_PER_MS, sends: true });
  }

  setCommands(commands: { command: string; description: string }[], signal?: AbortSignal): Promise<true> {
    return this.call("setMyCommands", { commands }, z.literal(true), { signal });
  }

  async createForumTopic(chatId: string, name: string): Promise<{ topicId: number; name: string }> {
    const topic = await this.call("createForumTopic", { chat_id: chatId, name }, topicSchema, { sends: true });
    return { topicId: topic.message_thread_id, name: topic.name };
  }

  editForumTopic(chatId: string, threadId: number, name: string): Promise<true> {
    return this.call("editForumTopic", { chat_id: chatId, message_thread_id: threadId, name }, z.literal(true));
  }

  async downloadFile(fileId: string, destDir: string): Promise<string> {
    const file = await this.call("getFile", { file_id: fileId }, fileSchema);
    if (!file.file_path) throw new Error("Telegram returned no file_path — the file may have expired");
    // The download timeout runs on the injected timers, as the attempt timeout does, and covers the body too.
    const timeoutController = new AbortController();
    const timer = this.timers.setTimer(() => timeoutController.abort(new DOMException("The operation timed out.", "TimeoutError")), DOWNLOAD_TIMEOUT_MS);
    let buf: Buffer;
    try {
      const res = await fetch(`${this.base}/file/bot${this.opts.token}/${file.file_path}`, { signal: timeoutController.signal });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
    } finally {
      this.timers.clearTimer(timer);
    }
    const rawExt = file.file_path.includes(".") ? (file.file_path.split(".").at(-1) ?? "") : "";
    const ext = rawExt.replace(/[^a-zA-Z0-9]/g, "") || "bin";
    const unique = (file.file_unique_id ?? "").replace(/[^a-zA-Z0-9_-]/g, "") || "dl";
    mkdirSync(destDir, { recursive: true });
    const path = join(destDir, `${Date.now()}-${unique}.${ext}`);
    writeFileSync(path, buf);
    return path;
  }
}

// Without these Telegram shows a big video as a black square with no duration
// that must be downloaded before it plays.
function videoFields(file: OutFile): { width?: number; height?: number; duration?: number; supports_streaming?: true } {
  const v = file.kind === "video" ? file.video : undefined;
  if (!v?.width || !v.height) return {};
  return { width: v.width, height: v.height, ...(v.duration ? { duration: v.duration } : {}), supports_streaming: true };
}

function keyboard(buttons: Button[][] | undefined): { reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } } {
  if (!buttons?.length) return {};
  return { reply_markup: { inline_keyboard: buttons.map(row => row.map(b => ({ text: b.text, callback_data: b.data }))) } };
}

function thumbOf(file: OutFile): string | undefined {
  return file.kind === "video" ? file.video?.thumb : undefined;
}
