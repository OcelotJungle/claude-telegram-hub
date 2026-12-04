import type { OutFile } from "../src/shared/media.ts";
import type { Update } from "../src/hub/telegram.ts";
import type { DownloadHang } from "./fake-telegram.ts";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { BotApi, DOWNLOAD_TIMEOUT_MS, mapUpdate, updateSchema } from "../src/hub/bot-api.ts";
import { blockSchema } from "../src/hub/rich-out.ts";
import { richPhotos, richToMarkdown } from "../src/hub/rich.ts";
import { TelegramError } from "../src/hub/telegram.ts";
import { field } from "../src/shared/guards.ts";
import { noAttemptTimeouts } from "./api-timers.ts";
import { FakeTelegram, topicMsg } from "./fake-telegram.ts";
import { tempDir as makeTempDir, waitFor } from "./helpers.ts";
import { manualClock, turn } from "./manual-clock.ts";

const RETRY_AFTER_MS = 1000;
// Loopback I/O settles within a few thousand event-loop turns; the cap only turns a lost wake-up into a failure.
const MAX_SPIN_TURNS = 100_000;

// Waits for a condition by yielding the event loop, with no wall-clock sleep.
async function spin(pred: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < MAX_SPIN_TURNS; i++) {
    if (await pred()) return;
    await turn();
  }
  throw new Error("condition not reached");
}

let fake: FakeTelegram;
let api: BotApi;
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}

// An api on a manual clock; `sleeps` lists the waits it has put on that clock so far.
function clockedApi() {
  const clock = manualClock();
  const sleeps: number[] = [];
  const timers = {
    ...clock,
    sleep: (ms: number) => {
      sleeps.push(ms);
      return clock.sleep(ms);
    },
  };
  const clocked = new BotApi({ token: fake.token, base: fake.url, baseDelayMs: 1, maxAttempts: 3, timers });
  return { api: clocked, clock, sleeps };
}

beforeEach(() => {
  fake = new FakeTelegram();
  api = new BotApi({ token: fake.token, base: fake.url, baseDelayMs: 1, maxAttempts: 3, timers: noAttemptTimeouts });
});
afterEach(() => {
  try { fake.stop(); }
  finally { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); }
});
describe("TelegramApi", () => {
  test("sendMessage targets the topic and maps silent to disable_notification", async () => {
    await api.sendMessage("-100", 7, "hi", true);
    await api.sendMessage("-100", 7, "loud", false);
    expect(fake.callsOf("sendMessage")).toEqual([
      { chat_id: "-100", message_thread_id: 7, text: "hi", disable_notification: true },
      { chat_id: "-100", message_thread_id: 7, text: "loud", disable_notification: false },
    ]);
  });

  test("429 is retried after retry_after", async () => {
    fake.failNext("sendMessage", { code: 429, description: "Too Many Requests: retry after 0", retry_after: 0 });
    const res = await api.sendMessage("-100", 7, "hi", true);
    expect(res.messageId).toBeGreaterThan(0);
    expect(fake.callsOf("sendMessage").length).toBe(2);
  });

  test("after a 429 the other calls to chats wait out retry_after too", async () => {
    fake.failNext("sendMessage", { code: 429, description: "Too Many Requests: retry after 1", retry_after: 1 });
    const { api: flooded, clock, sleeps } = clockedApi();
    const send = flooded.sendMessage("-100", 7, "hi", true);
    await waitFor(() => flooded.floodEndsAt() > clock.now());
    const edit = flooded.editMessageText("-100", 1, "edited");
    // Both the send (its retry) and the edit (the flood) are waiting on the clock.
    await waitFor(() => sleeps.length >= 2);
    expect(fake.callsOf("editMessageText")).toEqual([]);
    await clock.advance(RETRY_AFTER_MS);
    await Promise.all([send, edit]);
    expect(fake.callsOf("editMessageText").length).toBe(1);
  });

  test("a call without retries fails during a flood wait without asking Telegram", async () => {
    fake.failNext("sendMessage", { code: 429, description: "Too Many Requests: retry after 1", retry_after: 1 });
    const { api: flooded, clock, sleeps } = clockedApi();
    const send = flooded.sendMessage("-100", 7, "hi", true);
    await waitFor(() => sleeps.length >= 1);
    const err = await flooded.sendTyping("-100", 7).catch(e => e);
    expect(err instanceof TelegramError && err.category).toBe("flood");
    expect(fake.callsOf("sendChatAction")).toEqual([]);
    await flooded.receive(0, async () => {});
    await clock.advance(RETRY_AFTER_MS);
    await send;
  });

  test("posts and edits keep to the group's pace; other calls do not wait", async () => {
    const clock = manualClock();
    const paced = new BotApi({ token: fake.token, base: fake.url, groupPace: { count: 2, perMs: 300 }, timers: clock });
    const posts = [paced.sendMessage("-100", 7, "1", true), paced.editMessageText("-100", 1, "2"), paced.sendMessage("-100", 7, "3", true)];
    await paced.sendTyping("-100", 7);
    // The typing call went through and the two posts within the pace; the third post waits for the clock.
    await waitFor(() => fake.callsOf("sendMessage").length + fake.callsOf("editMessageText").length >= 2);
    expect(fake.callsOf("sendMessage").length + fake.callsOf("editMessageText").length).toBe(2);
    await clock.advance(300);
    await Promise.all(posts);
    expect(fake.callsOf("sendMessage").length).toBe(2);
  });

  test("failed attempts of a call do not use up the pace", async () => {
    const paced = new BotApi({ token: fake.token, base: fake.url, baseDelayMs: 1, groupPace: { count: 2, perMs: 60_000 }, timers: noAttemptTimeouts });
    fake.failNext("sendMessage", { code: 502, description: "Bad Gateway" });
    fake.failNext("sendMessage", { code: 502, description: "Bad Gateway" });
    await paced.sendMessage("-100", 7, "a", true);
    await paced.sendMessage("-100", 7, "b", true);
    expect(fake.callsOf("sendMessage").length).toBe(4);
  });

  test("a send waiting for the pace goes before a waiting edit", async () => {
    const clock = manualClock();
    const paced = new BotApi({ token: fake.token, base: fake.url, groupPace: { count: 1, perMs: 150 }, timers: clock });
    const posts = Promise.all([paced.sendMessage("-100", 7, "a", true), paced.editMessageText("-100", 1, "e"), paced.sendMessage("-100", 7, "b", true)]);
    for (const reached of [1, 2]) {
      await waitFor(() => fake.calls.length >= reached);
      await clock.advance(150);
    }
    await posts;
    expect(fake.calls.map(c => c.method)).toEqual(["sendMessage", "sendMessage", "editMessageText"]);
  });

  test("5xx is retried", async () => {
    fake.failNext("createForumTopic", { code: 502, description: "Bad Gateway" });
    const t = await api.createForumTopic("-100", "proj · title");
    expect(t.topicId).toBe(100);
  });

  test("other 4xx errors are thrown without retry", async () => {
    fake.failNext("sendMessage", { code: 400, description: "Bad Request: chat not found" });
    const err = await api.sendMessage("-100", 7, "hi", true).catch(e => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect(err.traits).toContain("chat-not-found");
    expect(fake.callsOf("sendMessage").length).toBe(1);
  });

  test("gives up after maxAttempts", async () => {
    for (let i = 0; i < 3; i++) fake.failNext("sendMessage", { code: 500, description: "Internal" });
    const err = await api.sendMessage("-100", 7, "hi", true).catch(e => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect(fake.callsOf("sendMessage").length).toBe(3);
  });

  // The Bot API is reachable only now and then from some networks: a connect
  // attempt hangs, the next one may get through, and then the connection is reused.
  describe("flaky network", () => {
    const ATTEMPT_TIMEOUT_MS = 100;
    const NETWORK_RETRY_MS = 5;
    const BEYOND_ATTEMPT_TIMEOUT_MS = 2 * ATTEMPT_TIMEOUT_MS;
    const LONG_SEND_TIMEOUT_MS = 1000;
    const HUNG_ATTEMPTS = 4;

    // An api on a manual clock: attempt timeouts and retry pauses fire only when the test advances it.
    const flaky = (o: object = {}) => {
      const base = manualClock();
      let sleeps = 0;
      const clock = { ...base, sleep: (ms: number) => { sleeps++; return base.sleep(ms); }, sleepsStarted: () => sleeps };
      const flakyApi = new BotApi({ token: fake.token, base: fake.url, baseDelayMs: 1, maxAttempts: 2, attemptTimeoutMs: ATTEMPT_TIMEOUT_MS, sendAttemptTimeoutMs: ATTEMPT_TIMEOUT_MS, networkRetryMs: NETWORK_RETRY_MS, timers: clock, ...o });
      return { api: flakyApi, clock };
    };
    const received = (method: string, count: number) => spin(() => fake.callsOf(method).length >= count);
    // The server got `count` calls and the last one hangs: time it out, wait until the api pauses
    // before its retry, pass that pause once, and wait until the next attempt reaches the server.
    // The clock moves only by these two steps, so the next attempt's own timeout stays armed.
    const abandonAttempt = async (clock: ReturnType<typeof flaky>["clock"], method: string, count: number) => {
      await received(method, count);
      const pausesBefore = clock.sleepsStarted();
      await clock.advance(ATTEMPT_TIMEOUT_MS);
      await spin(() => clock.sleepsStarted() > pausesBefore);
      await clock.advance(NETWORK_RETRY_MS);
      await received(method, count + 1);
    };

    test("a hung attempt is abandoned quickly and retried", async () => {
      fake.hangNext("sendMessage");
      const { api: hung, clock } = flaky();
      const sent = hung.sendMessage("-100", 7, "hi", true);
      await abandonAttempt(clock, "sendMessage", 1);
      await sent;
      expect(fake.callsOf("sendMessage").length).toBe(2);
    });

    // An edit is safe to repeat; a send that took long may already be in the chat.
    test("a slow answer to a send is waited for, so the message is not posted twice", async () => {
      const releaseSend = fake.holdNext("sendMessage");
      const releaseEdit = fake.holdNext("editMessageText");
      const { api: slow, clock } = flaky({ sendAttemptTimeoutMs: LONG_SEND_TIMEOUT_MS });
      const sent = slow.sendMessage("-100", 7, "hi", true);
      await received("sendMessage", 1);
      await clock.advance(BEYOND_ATTEMPT_TIMEOUT_MS);
      releaseSend();
      await sent;
      const edited = slow.editMessageText("-100", 1, "edited");
      await abandonAttempt(clock, "editMessageText", 1);
      releaseEdit();
      await edited;
      expect(fake.callsOf("sendMessage").length).toBe(1);
      expect(fake.callsOf("editMessageText").length).toBe(2);
    });

    test("network failures are retried past maxAttempts until the deadline", async () => {
      fake.hangNext("sendMessage", HUNG_ATTEMPTS);
      const { api: hung, clock } = flaky({ deadlineMs: 5000 });
      const sent = hung.sendMessage("-100", 7, "hi", true);
      for (let attempt = 1; attempt <= HUNG_ATTEMPTS; attempt++) {
        await abandonAttempt(clock, "sendMessage", attempt);
      }
      await sent;
      expect(fake.callsOf("sendMessage").length).toBe(HUNG_ATTEMPTS + 1);
    });

    test("network failures give up at the deadline", async () => {
      const { api: dead, clock } = flaky({ token: "x", base: "http://127.0.0.1:1", deadlineMs: 300 });
      let settled = false;
      const outcome = dead.sendMessage("-100", 1, "x", true).then(() => "resolved", () => "rejected").finally(() => { settled = true; });
      // A refused connection fails at once; only the pauses between attempts are on the clock.
      await spin(async () => {
        await clock.advance(NETWORK_RETRY_MS);
        return settled;
      });
      expect(await outcome).toBe("rejected");
    });

    test("getUpdates may wait for the long poll beyond the attempt timeout", async () => {
      const { api: polling, clock } = flaky();
      const updates: Update[] = [];
      const polled = polling.receive(1, async update => { updates.push(update); });
      await received("getUpdates", 1);
      await clock.advance(BEYOND_ATTEMPT_TIMEOUT_MS);
      fake.pushUpdate(Object.assign({ message: undefined }, { update_id: 0 }));
      await polled;
      expect(updates.length).toBe(1);
    });
  });

  test("deleted topic is recognised", async () => {
    fake.deleteTopic(7);
    const err = await api.sendMessage("-100", 7, "hi", true).catch(e => e);
    expect(err instanceof TelegramError && err.traits).toContain("topic-not-found");
  });

  test("editForumTopic sends the new name", async () => {
    await api.editForumTopic("-100", 7, "new");
    expect(fake.callsOf("editForumTopic")).toEqual([{ chat_id: "-100", message_thread_id: 7, name: "new" }]);
  });

  test("getUpdates long-polls until an update arrives", async () => {
    const updates: Update[] = [];
    const p = api.receive(2, async update => { updates.push(update); });
    await waitFor(() => fake.callsOf("getUpdates").length > 0);
    fake.pushUpdate(topicMsg({ chatId: -100, threadId: 7, fromId: 1, text: "yo" }));
    await p;
    expect(updates.length).toBe(1);
    expect(updates[0].message?.text).toBe("yo");
  });

  test("maps topic, reply, quote, forward, album and attachments", async () => {
    fake.pushUpdate(updateSchema.parse({ update_id: 0, message: {
      message_id: 11, date: 100, chat: { id: -100, type: "supergroup", title: "Group" },
      from: { id: 9, is_bot: false, first_name: "Ada" }, message_thread_id: 1, is_topic_message: true,
      caption: "hello", caption_entities: [{ type: "bold", offset: 0, length: 5 }], media_group_id: "album",
      photo: [{ file_id: "small" }, { file_id: "large", file_size: 40 }],
      document: { file_id: "document", file_name: "note.txt", mime_type: "text/plain", file_size: 50 },
      reply_to_message: { message_id: 10, date: 99, chat: { id: -100, type: "supergroup" }, text: "original" },
      quote: { text: "quoted", is_manual: true },
      forward_origin: { type: "hidden_user", sender_user_name: "Source" },
      external_reply: { origin: { type: "hidden_user", sender_user_name: "Elsewhere" }, voice: { file_id: "voice" } },
    } }));
    const updates: Update[] = [];
    await api.receive(0, async update => { updates.push(update); });
    expect(updates[0]?.message).toMatchObject({ id: 11, date: 100, chat: { id: -100, title: "Group" }, sender: { id: 9, firstName: "Ada", isBot: false }, topicId: undefined, caption: "hello", captionEntities: [{ type: "bold" }], albumId: "album", photo: { reference: "large", size: 40 }, document: { reference: "document", name: "note.txt", mimeType: "text/plain", size: 50 }, reply: { id: 10, text: "original" }, quote: { text: "quoted", isManual: true }, forward: { kind: "hiddenUser", name: "Source" }, externalReply: { origin: { kind: "hiddenUser", name: "Elsewhere" }, voice: { reference: "voice" } } });
  });

  test("maps button presses and rich attachment references", async () => {
    fake.pushUpdate(updateSchema.parse({ update_id: 0, callback_query: { id: "press", from: { id: 9 }, data: "go", message: { message_id: 11, chat: { id: -100 } } } }));
    fake.pushUpdate(updateSchema.parse({ update_id: 0, message: { message_id: 12, date: 100, chat: { id: -100, type: "supergroup" }, message_thread_id: 7, is_topic_message: true, rich_message: { blocks: [{ type: "document", document: { file_id: "file", file_name: "a.txt" } }, { type: "blockquote", blocks: [{ type: "photo", photo: [{ file_id: "small" }, { file_id: "big" }] }] }] } } }));
    const updates: Update[] = [];
    await api.receive(0, async update => { updates.push(update); });
    expect(updates[0]?.buttonPress).toEqual({ id: "press", senderId: 9, data: "go", message: { id: 11, chatId: -100 } });
    expect(updates[1]?.message).toMatchObject({ topicId: 7, rich: { blocks: [{ kind: "document", file: { reference: "file", name: "a.txt" } }, { kind: "blockquote", blocks: [{ kind: "photo", photo: [{ reference: "small" }, { reference: "big" }] }] }], photos: ["big"] } });
  });

  test("keeps origins structured and normalizes topic membership", async () => {
    const origins = [
      { type: "user", sender_user: { id: 5, is_bot: false, first_name: "Ada", last_name: "Lovelace", username: "ada" } },
      { type: "hidden_user", sender_user_name: "Hidden" },
      { type: "chat", sender_chat: { id: -5, type: "supergroup", title: "Chat" }, author_signature: "Editor" },
      { type: "channel", chat: { id: -6, type: "channel", title: "Channel" }, author_signature: "Author" },
    ];
    for (const [index, forward_origin] of origins.entries()) {
      fake.pushUpdate(updateSchema.parse({ update_id: 0, message: { message_id: index + 1, date: 100, chat: { id: -100, type: "supergroup" }, message_thread_id: index < 2 ? 1 : 7, is_topic_message: index !== 2, forward_origin } }));
    }
    const updates: Update[] = [];
    await api.receive(0, async update => { updates.push(update); });
    expect(updates.map(update => update.message?.topicId)).toEqual([undefined, undefined, undefined, 7]);
    expect(updates.map(update => update.message?.forward)).toEqual([
      { kind: "user", person: { id: 5, isBot: false, firstName: "Ada", lastName: "Lovelace", username: "ada" } },
      { kind: "hiddenUser", name: "Hidden" },
      { kind: "chat", chat: { id: -5, type: "supergroup", title: "Chat", firstName: undefined, lastName: undefined, username: undefined }, signature: "Editor" },
      { kind: "channel", chat: { id: -6, type: "channel", title: "Channel", firstName: undefined, lastName: undefined, username: undefined }, signature: "Author" },
    ]);
  });

  test("maps each supported media kind and unnamed button presses", async () => {
    fake.pushUpdate(updateSchema.parse({ update_id: 0, message: { message_id: 3, date: 100, chat: { id: -100, type: "supergroup" }, audio: { file_id: "audio", title: "Song", file_name: "song.ogg" }, video: { file_id: "video", file_name: "clip.mp4" }, video_note: { file_id: "note" }, sticker: { file_id: "sticker", emoji: "🙂" }, location: { latitude: 1, longitude: 2 } } }));
    fake.pushUpdate(updateSchema.parse({ update_id: 0, callback_query: { id: "press", from: { id: 9 } } }));
    const updates: Update[] = [];
    await api.receive(0, async update => { updates.push(update); });
    expect(updates[0]?.message).toMatchObject({ audio: { reference: "audio", title: "Song", name: "song.ogg" }, video: { reference: "video", name: "clip.mp4" }, videoNote: { reference: "note" }, sticker: { reference: "sticker", emoji: "🙂" }, location: { latitude: 1, longitude: 2 } });
    expect(updates[1]?.buttonPress).toEqual({ id: "press", senderId: 9, data: "", message: undefined });
  });

  test("maps formatted rich text, lists, tables and captions", async () => {
    fake.pushUpdate(updateSchema.parse({ update_id: 0, message: { message_id: 13, date: 100, chat: { id: -100, type: "supergroup" }, rich_message: { blocks: [
      { type: "paragraph", text: [{ type: "bold", text: "bold" }, { type: "custom_emoji", alternative_text: "star" }] },
      { type: "list", items: [{ label: "1.", has_checkbox: true, is_checked: true, blocks: [{ type: "paragraph", text: "item" }] }] },
      { type: "table", cells: [[{ text: "cell" }]] },
      { type: "voice_note", voice_note: { file_id: "voice", title: "memo" }, caption: { text: "caption", credit: "credit" } },
    ] } } }));
    const updates: Update[] = [];
    await api.receive(0, async update => { updates.push(update); });
    expect(updates[0]?.message?.rich).toMatchObject({ blocks: [
      { kind: "paragraph", text: [{ kind: "bold", text: "bold" }, { kind: "customEmoji", alternativeText: "star" }] },
      { kind: "list", items: [{ label: "1.", hasCheckbox: true, isChecked: true, blocks: [{ kind: "paragraph", text: "item" }] }] },
      { kind: "table", cells: [["cell"]] },
      { kind: "voiceNote", file: { reference: "voice", title: "memo" }, caption: { text: "caption", credit: "credit" } },
    ], photos: [] });
  });

  test("persists the position after a handler finishes and associates it with the bot", async () => {
    const positionFile = join(tempDir(), "position.json");
    const first = new BotApi({ token: fake.token, base: fake.url, pollOffsetFile: positionFile, timers: noAttemptTimeouts });
    fake.pushUpdate(topicMsg({ chatId: -100, threadId: 7, fromId: 1, text: "one" }));
    let release = (): void => {};
    let started = false;
    const pending = first.receive(0, async () => {
      started = true;
      await new Promise<void>(resolve => { release = resolve; });
    });
    await spin(() => started);
    expect(existsSync(positionFile)).toBe(false);
    release();
    await pending;
    expect(JSON.parse(readFileSync(positionFile, "utf8"))).toEqual({ botId: 1, offset: 2 });
    const restarted = new BotApi({ token: fake.token, base: fake.url, pollOffsetFile: positionFile, timers: noAttemptTimeouts });
    await restarted.receive(0, async () => {});
    expect(fake.callsOf("getUpdates").at(-1)?.offset).toBe(2);
    expect(fake.callsOf("getMe").length).toBe(2);
    writeFileSync(positionFile, JSON.stringify({ botId: 2, offset: 50 }));
    const otherBot = new BotApi({ token: fake.token, base: fake.url, pollOffsetFile: positionFile, timers: noAttemptTimeouts });
    await otherBot.receive(0, async () => {});
    expect(fake.callsOf("getUpdates").at(-1)?.offset).toBe(0);
  });

  test("leaves the position on a failed handler, and retains overlapping error classifications", async () => {
    fake.pushUpdate(topicMsg({ chatId: -100, threadId: 7, fromId: 1, text: "one" }));
    await expect(api.receive(0, async () => { throw new Error("failed"); })).rejects.toThrow("failed");
    await api.receive(0, async () => {});
    expect(fake.callsOf("getUpdates").at(-1)?.offset).toBe(0);
    fake.failNext("sendMessage", { code: 500, description: "IMAGE_PROCESS_FAILED" });
    const once = new BotApi({ token: fake.token, base: fake.url, maxAttempts: 1, timers: noAttemptTimeouts });
    const error: unknown = await once.sendMessage("-100", 7, "hi", true).catch(e => e);
    expect(error instanceof TelegramError && error.category).toBe("server");
    expect(error instanceof TelegramError && error.traits).toContain("invalid-photo");
  });

  test.each([
    [401, "Unauthorized", "unauthorized", []], [403, "Forbidden", "forbidden", []], [404, "Not found", "not-found", []],
    [400, "chat not found", "bad-request", ["chat-not-found"]], [400, "bad request", "bad-request", []], [400, "thread not found", "bad-request", ["topic-not-found"]],
    [400, "TOPIC_DELETED", "bad-request", ["topic-not-found"]], [400, "TOPIC_ID_INVALID", "bad-request", ["topic-not-found"]],
    [400, "message is not modified", "bad-request", ["not-modified"]], [400, "message to edit not found", "bad-request", ["message-not-found"]],
    [400, "message to unpin not found", "bad-request", ["message-not-found"]], [400, "message not found", "bad-request", ["message-not-found"]],
    [400, "message can't be edited", "bad-request", ["cannot-edit"]], [400, "PHOTO_INVALID", "bad-request", ["invalid-photo"]],
    [400, "not enough rights", "bad-request", ["no-rights"]], [400, "have no rights", "bad-request", ["no-rights"]],
    [400, "CHAT_WRITE_FORBIDDEN", "bad-request", ["no-rights"]], [400, "CHAT_ADMIN_REQUIRED", "bad-request", ["no-rights"]],
    [400, "bot was kicked", "bad-request", ["no-rights"]], [400, "upgraded to a supergroup", "bad-request", ["chat-migrated"]],
    [500, "message to edit not found", "server", ["message-not-found"]], [500, "message is not modified", "server", ["not-modified"]],
    [500, "message to unpin not found", "server", []], [500, "message can't be edited", "server", []],
    [500, "chat not found", "server", []], [500, "not enough rights", "server", []], [500, "upgraded to a supergroup", "server", []], [500, "thread not found", "server", []],
    [413, "too large", "too-large", []], [429, "flood", "flood", []], [409, "conflict", "conflict", []],
    [500, "server", "server", []], [418, "other", "other", []],
  ] as const)("maps error %i %s to %s", async (code, description, category, traits) => {
    fake.failNext("sendMessage", { code, description });
    const once = new BotApi({ token: fake.token, base: fake.url, maxAttempts: 1, timers: noAttemptTimeouts });
    const error: unknown = await once.sendMessage("-100", 7, "hi", true).catch(e => e);
    expect(error instanceof TelegramError && error.category).toBe(category);
    expect(error instanceof TelegramError && error.traits).toEqual(traits);
    expect(error instanceof TelegramError && error.reason).toBe(description);
  });

  test("downloadFile saves into the destination dir with a safe name", async () => {
    fake.files.set("F1", { path: "photos/file_1.jpg", body: new Uint8Array([1, 2, 3]) });
    const dir = tempDir();
    const path = await api.downloadFile("F1", dir);
    expect(path.startsWith(dir)).toBe(true);
    expect(basename(path)).toMatch(/^\d+-uF1\.jpg$/);
    expect(existsSync(path)).toBe(true);
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
  });
});

test("outbound rich list and table flags use wire keys", async () => {
  await api.sendRichMessage("-100", 7, [
    { type: "list", items: [{ blocks: [{ type: "paragraph", text: "task" }], hasCheckbox: true, isChecked: true }] },
    { type: "table", cells: [[{ text: "head", isHeader: true, align: "center", valign: "middle" }]], isBordered: true, isStriped: true },
  ], false);
  expect(field(fake.callsOf("sendRichMessage")[0].rich_message, "blocks")).toEqual([
    { type: "list", items: [{ blocks: [{ type: "paragraph", text: "task" }], has_checkbox: true, is_checked: true }] },
    { type: "table", cells: [[{ text: "head", is_header: true, align: "center", valign: "middle" }]], is_bordered: true, is_striped: true },
  ]);
});

test("queued rich blocks read the existing snake case format", () => {
  expect(blockSchema.parse({ type: "list", items: [{ has_checkbox: true, is_checked: true, blocks: [{ type: "table", is_bordered: true, is_striped: true, cells: [[{ text: "head", is_header: true, align: "center", valign: "middle" }]] }] }] })).toEqual({
    type: "list", items: [{ hasCheckbox: true, isChecked: true, blocks: [{ type: "table", isBordered: true, isStriped: true, cells: [[{ text: "head", isHeader: true, align: "center", valign: "middle" }]] }] }],
  });
});

describe("downloadFile on a manual clock", () => {
  const PATH = "photos/file_9.jpg";
  const BODY = new Uint8Array([4, 5, 6]);
  const HANG_POINTS: readonly DownloadHang[] = ["headers", "body"];
  // Restores the fetch spy of the running test, also when the test is cut off by its timeout.
  let restoreFetch = (): void => {};
  afterEach(() => restoreFetch());

  for (const where of HANG_POINTS) {
    test(`a download whose ${where} never finishes fails with a timeout once the download deadline passes`, async () => {
      fake.files.set("F9", { path: PATH, body: BODY });
      fake.hangDownload(PATH, where);
      const { api: clocked, clock } = clockedApi();
      const fetchSpy = spyOn(globalThis, "fetch");
      restoreFetch = () => fetchSpy.mockRestore();
      let settled = false;
      const outcome = clocked
        .downloadFile("F9", tempDir())
        .then(() => undefined, (e: unknown) => e)
        .finally(() => { settled = true; });
      // The server has the request, so the deadline is armed.
      await spin(() => fake.downloads.includes(PATH));
      // With a hung body, the client must have its response headers before the deadline: fetch has resolved then.
      if (where === "body") {
        const last = fetchSpy.mock.results.at(-1);
        if (last?.type !== "return") throw new Error("the download's fetch did not return");
        await last.value;
      }
      await clock.advance(DOWNLOAD_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await clock.advance(1);
      expect(field(await outcome, "name")).toBe("TimeoutError");
      expect(clock.armed()).toBe(0);
    });
  }

  test("a download that finishes before the deadline succeeds and leaves no timer armed", async () => {
    fake.files.set("F8", { path: "photos/file_8.jpg", body: BODY });
    const { api: clocked, clock } = clockedApi();
    const path = await clocked.downloadFile("F8", tempDir());
    expect([...readFileSync(path)]).toEqual([...BODY]);
    expect(clock.armed()).toBe(0);
  });
});

describe("TelegramApi uploads and formatting", () => {
  const file = (name: string, kind: OutFile["kind"], body = `body of ${name}`) => {
    const path = join(tempDir(), name);
    writeFileSync(path, body);
    return { path, name, size: body.length, kind };
  };

  test("sendMessage passes entities only when there are some", async () => {
    await api.sendMessage("-100", 7, "hi", true, [{ type: "bold", offset: 0, length: 2 }]);
    await api.sendMessage("-100", 7, "plain", true, []);
    expect(fake.callsOf("sendMessage")).toEqual([
      { chat_id: "-100", message_thread_id: 7, text: "hi", disable_notification: true, entities: [{ type: "bold", offset: 0, length: 2 }] },
      { chat_id: "-100", message_thread_id: 7, text: "plain", disable_notification: true },
    ]);
  });

  test("one file is uploaded with the method and field of its kind, caption and entities included", async () => {
    const photo = file("shot.png", "photo");
    await api.sendFiles("-100", 7, [photo], "look", [{ type: "italic", offset: 0, length: 4 }], false);
    expect(fake.callsOf("sendPhoto")).toEqual([
      {
        chat_id: "-100",
        message_thread_id: "7",
        disable_notification: "false",
        photo: { file: "shot.png", size: photo.size, body: "body of shot.png" },
        caption: "look",
        caption_entities: [{ type: "italic", offset: 0, length: 4 }],
      },
    ]);
    for (const kind of ["video", "audio", "animation", "document"] as const) {
      await api.sendFiles("-100", 7, [file(`f.${kind}`, kind)], "", undefined, true);
      const method = `send${kind[0].toUpperCase()}${kind.slice(1)}`;
      expect(fake.callsOf(method)[0]).toMatchObject({ [kind]: { file: `f.${kind}` }, disable_notification: "true" });
      expect(fake.callsOf(method)[0].caption).toBeUndefined();
    }
  });

  test("several files go as one media group, the caption on the first item", async () => {
    const a = file("a.png", "photo");
    const b = file("b.mp4", "video");
    await api.sendFiles("-100", 7, [a, b], "both", [{ type: "bold", offset: 0, length: 4 }], true);
    const [call] = fake.callsOf("sendMediaGroup");
    expect(call.media).toEqual([
      { type: "photo", media: "attach://file0", caption: "both", caption_entities: [{ type: "bold", offset: 0, length: 4 }] },
      { type: "video", media: "attach://file1" },
    ]);
    expect(call.file0).toMatchObject({ file: "a.png", body: "body of a.png" });
    expect(call.file1).toMatchObject({ file: "b.mp4", body: "body of b.mp4" });
    expect(call).toMatchObject({ chat_id: "-100", message_thread_id: "7", disable_notification: "true" });
  });

  test("an upload Telegram fails with 5xx is retried with the whole file", async () => {
    fake.failNext("sendDocument", { code: 502, description: "Bad Gateway" });
    await api.sendFiles("-100", 7, [file("log.txt", "document")], "", undefined, true);
    expect(fake.callsOf("sendDocument").map(c => field(c.document, "body"))).toEqual(["body of log.txt", "body of log.txt"]);
  });
});

const mapped = (blocks: unknown[]) => {
  const update = updateSchema.parse({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, rich_message: { blocks } } });
  const rich = mapUpdate(update).message?.rich;
  if (!rich) throw new Error("missing rich message");
  return rich;
};
const md = (...blocks: unknown[]) => richToMarkdown(mapped(blocks));

describe("rich message to Markdown", () => {
  // A Markdown file pasted into Telegram, as Bot API 10.1 describes it.
  test("a pasted document: heading, paragraph with inline formatting, list, code, quote, divider", () => {
    expect(
      md(
        { type: "heading", size: 1, text: "\u041f\u043b\u0430\u043d" },
        { type: "paragraph", text: ["\u0421\u043d\u0430\u0447\u0430\u043b\u0430 ", { type: "bold", text: "v2g1" }, ", \u043f\u043e\u0442\u043e\u043c ", { type: "code", text: "cleanup" }, "."] },
        {
          type: "list",
          items: [
            { label: "1.", blocks: [{ type: "paragraph", text: "\u043c\u0430\u0441\u0441\u0430" }] },
            { label: "2.", blocks: [{ type: "paragraph", text: "\u0442\u0440\u0435\u043d\u0438\u0435" }, { type: "list", items: [{ label: "•", blocks: [{ type: "paragraph", text: "\u0432\u043b\u043e\u0436\u0435\u043d\u043d\u044b\u0439" }] }] }] },
          ],
        },
        { type: "pre", language: "ts", text: "const a = 1\nconst b = 2" },
        { type: "blockquote", blocks: [{ type: "paragraph", text: "\u0446\u0438\u0442\u0430\u0442\u0430" }], credit: "\u0430\u0432\u0442\u043e\u0440" },
        { type: "divider" },
        { type: "footer", text: "\u043a\u043e\u043d\u0435\u0446" },
      ),
    ).toBe(
      [
        "# \u041f\u043b\u0430\u043d",
        "",
        "\u0421\u043d\u0430\u0447\u0430\u043b\u0430 **v2g1**, \u043f\u043e\u0442\u043e\u043c `cleanup`.",
        "",
        "1. \u043c\u0430\u0441\u0441\u0430",
        "2. \u0442\u0440\u0435\u043d\u0438\u0435",
        "   • \u0432\u043b\u043e\u0436\u0435\u043d\u043d\u044b\u0439",
        "",
        "```ts\nconst a = 1\nconst b = 2\n```",
        "",
        "> \u0446\u0438\u0442\u0430\u0442\u0430\n> — \u0430\u0432\u0442\u043e\u0440",
        "",
        "---",
        "",
        "\u043a\u043e\u043d\u0435\u0446",
      ].join("\n"),
    );
  });

  test("inline formatting: italic, strikethrough, links, emoji, math; plain text for the rest", () => {
    expect(
      md({
        type: "paragraph",
        text: [
          { type: "italic", text: "i" },
          " ",
          { type: "strikethrough", text: "s" },
          " ",
          { type: "url", text: "docs", url: "https://x.dev" },
          " ",
          { type: "url", text: "https://y.dev", url: "https://y.dev" },
          " ",
          { type: "custom_emoji", custom_emoji_id: "1", alternative_text: "🔥" },
          " ",
          { type: "mathematical_expression", expression: "E=mc^2" },
          " ",
          { type: "underline", text: [{ type: "mention", text: "@bob", username: "bob" }] },
          { type: "anchor", name: "here" },
        ],
      }),
    ).toBe("*i* ~~s~~ [docs](https://x.dev) https://y.dev 🔥 $E=mc^2$ @bob");
  });

  test("checkboxes, a table, details, and a math block", () => {
    expect(
      md(
        { type: "list", items: [{ label: "•", has_checkbox: true, is_checked: true, blocks: [{ type: "paragraph", text: "\u0441\u0434\u0435\u043b\u0430\u043d\u043e" }] }, { label: "•", has_checkbox: true, blocks: [{ type: "paragraph", text: "\u043d\u0435\u0442" }] }] },
        { type: "table", cells: [[{ text: "A", is_header: true }, { text: "B|C", is_header: true }], [{ text: "1" }, {}]] },
        { type: "details", summary: "\u041f\u043e\u0434\u0440\u043e\u0431\u043d\u0435\u0435", blocks: [{ type: "paragraph", text: "\u0441\u043a\u0440\u044b\u0442\u043e" }] },
        { type: "mathematical_expression", expression: "\\int x" },
      ),
    ).toBe(["• [x] \u0441\u0434\u0435\u043b\u0430\u043d\u043e", "• [ ] \u043d\u0435\u0442", "", "| A | B\\|C |", "| --- | --- |", "| 1 |  |", "", "**\u041f\u043e\u0434\u0440\u043e\u0431\u043d\u0435\u0435**", "", "\u0441\u043a\u0440\u044b\u0442\u043e", "", "$$\n\\int x\n$$"].join("\n"));
  });

  test("media name their file_id for download_attachment, with their captions", () => {
    expect(
      md(
        { type: "photo", photo: [{ file_id: "p1" }, { file_id: "p2" }], caption: { text: "\u0441\u0445\u0435\u043c\u0430" } },
        { type: "document", document: { file_id: "d", file_name: "plan.pdf" } },
        { type: "collage", blocks: [{ type: "video", video: { file_id: "v" } }, { type: "animation", animation: { file_id: "a" } }] },
        { type: "audio", audio: { file_id: "au", title: "\u0413\u0438\u043c\u043d" } },
        { type: "voice_note", voice_note: { file_id: "vn" } },
        { type: "map", location: { latitude: 55.75, longitude: 37.62 }, zoom: 10, width: 1, height: 1 },
      ),
    ).toBe(
      [
        "(photo, file_id: p2) \u0441\u0445\u0435\u043c\u0430",
        "(document: plan.pdf, file_id: d)",
        "(video, file_id: v)",
        "(animation, file_id: a)",
        "(audio: \u0413\u0438\u043c\u043d, file_id: au)",
        "(voice note, file_id: vn)",
        "(map: 55.75, 37.62)",
      ].join("\n\n"),
    );
  });

  test("a downloaded photo is named by its local path", () => {
    const photo = { type: "photo", photo: [{ file_id: "p1" }, { file_id: "p2" }] };
    expect(richToMarkdown(mapped([photo]), new Map([["p2", "C:\\inbox\\p.jpg"]]))).toBe("(photo: C:\\inbox\\p.jpg)");
  });

  test("the photos to download: the largest size of each, wherever it sits", () => {
    const photo = (id: string) => ({ type: "photo", photo: [{ file_id: `${id}-small` }, { file_id: id }] });
    const m = {
      blocks: [
        photo("a"),
        { type: "slideshow", blocks: [photo("b"), { type: "video", video: { file_id: "v" } }] },
        { type: "list", items: [{ label: "•", blocks: [photo("c")] }] },
        { type: "details", summary: "x", blocks: [{ type: "blockquote", blocks: [photo("d")] }] },
        { type: "photo", photo: [] },
      ],
    };
    expect(richPhotos(mapped(m.blocks))).toEqual(["a", "b", "c", "d"]);
  });

  test("a kind of block or text Telegram adds later still shows its text", () => {
    expect(md({ type: "poster", text: ["\u043d\u043e\u0432\u043e\u0435 ", { type: "glow", text: "\u0441\u043b\u043e\u0432\u043e" }] }, { type: "gallery", blocks: [{ type: "paragraph", text: "\u0432\u043d\u0443\u0442\u0440\u0438" }] }, { type: "void" })).toBe(
      "\u043d\u043e\u0432\u043e\u0435 \u0441\u043b\u043e\u0432\u043e\n\n\u0432\u043d\u0443\u0442\u0440\u0438",
    );
  });
});
