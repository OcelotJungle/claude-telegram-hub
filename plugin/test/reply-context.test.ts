import type { Message } from "../src/hub/telegram.ts";

import { describe, expect, test } from "bun:test";
import { MAX_REPLY_CHARS, withContext } from "../src/hub/reply-context.ts";

const TOPIC = 100;
const USER = { id: 7, isBot: false, firstName: "User", username: "user" };
const BOT = { id: 1, isBot: true, firstName: "Hub", username: "test_bot" };
const OTHER = { id: 9, isBot: false, firstName: "Ivan", lastName: "Petrov", username: "ivan" };
const CHAT = { id: -1001, type: "supergroup" as const, title: "Group" };

let nextId = 200;

function msg(extra: Partial<Message> = {}): Message {
  return { id: nextId++, date: 0, chat: CHAT, topicId: TOPIC, serviceFields: [], ...extra };
}

function replyTo(original: Partial<Message>, extra: Partial<Message> = {}): Message {
  return msg({ sender: USER, text: "answer", reply: msg(original), ...extra });
}

describe("reply context", () => {
  test("a reply to the bot's message goes before the text, a blank line between", () => {
    expect(withContext(replyTo({ sender: BOT, text: "line 1\nline 2" }), "answer", BOT.id)).toBe("[reply to your message]\n> line 1\n> line 2\n\nanswer");
  });

  test("a reply to the user's own message", () => {
    expect(withContext(replyTo({ sender: USER, text: "earlier" }), "answer", BOT.id)).toBe("[reply to the user's own message]\n> earlier\n\nanswer");
  });

  test("a reply to another person names them", () => {
    expect(withContext(replyTo({ sender: OTHER, text: "hi" }), "answer", BOT.id)).toBe("[reply to a message from Ivan Petrov (@ivan)]\n> hi\n\nanswer");
  });

  test("a quote is shown whole, however long", () => {
    const long = "q".repeat(MAX_REPLY_CHARS + 50);
    const m = replyTo({ sender: BOT, text: `${long} and more` }, { quote: { text: `${long}\n\nend`, isManual: false } });
    expect(withContext(m, "answer", BOT.id)).toBe(`[quote from your message]\n> ${long}\n>\n> end\n\nanswer`);
  });

  test("a long original is shortened with a marker", () => {
    const m = replyTo({ sender: BOT, text: "a".repeat(MAX_REPLY_CHARS + 1) });
    expect(withContext(m, "answer", BOT.id)).toBe(`[reply to your message]\n> ${"a".repeat(MAX_REPLY_CHARS)}\n(message shortened)\n\nanswer`);
  });

  test("an original of exactly the limit has no marker", () => {
    const m = replyTo({ sender: BOT, text: "a".repeat(MAX_REPLY_CHARS) });
    expect(withContext(m, "answer", BOT.id)).not.toContain("(message shortened)");
  });

  test("a media original gives its mark and caption, nothing downloaded", () => {
    const photo = replyTo({ sender: OTHER, photo: { reference: "p1" }, caption: "sunset" });
    expect(withContext(photo, "answer", BOT.id)).toBe("[reply to a message from Ivan Petrov (@ivan)]\n> (photo) sunset\n\nanswer");
    const doc = replyTo({ sender: USER, document: { reference: "d1", name: "plan.pdf" } });
    expect(withContext(doc, "answer", BOT.id)).toBe("[reply to the user's own message]\n> (document: plan.pdf)\n\nanswer");
    const voice = replyTo({ sender: USER, voice: { reference: "v1" } });
    expect(withContext(voice, "answer", BOT.id)).toBe("[reply to the user's own message]\n> (voice message)\n\nanswer");
  });

  test("a rich original gives its text with files named by file_id", () => {
    const rich = msg({ sender: BOT, rich: { blocks: [{ kind: "paragraph", text: "rich" }], photos: [] } });
    const m = msg({ sender: USER, text: "answer", reply: rich });
    expect(withContext(m, "answer", BOT.id)).toBe("[reply to your message]\n> rich\n\nanswer");
  });

  test("the topic's service message is not a reply", () => {
    const root = msg({ sender: USER, text: "answer", reply: msg({ id: TOPIC, isTopicCreated: true }) });
    expect(withContext(root, "answer", BOT.id)).toBe("answer");
    const byId = msg({ sender: USER, text: "answer", reply: msg({ id: TOPIC, sender: USER }) });
    expect(withContext(byId, "answer", BOT.id)).toBe("answer");
  });

  test("a reply to another chat names the origin and shows the quote", () => {
    const m = msg({
      sender: USER,
      text: "answer",
      externalReply: { origin: { kind: "channel", chat: { id: -100, type: "channel", title: "News" } } },
      quote: { text: "quoted", isManual: false },
    });
    expect(withContext(m, "answer", BOT.id)).toBe("[reply to a message from another chat: News]\n> quoted\n\nanswer");
    const bare = msg({ sender: USER, text: "answer", externalReply: { origin: { kind: "hiddenUser", name: "Anon" } } });
    expect(withContext(bare, "answer", BOT.id)).toBe("[reply to a message from another chat: Anon]\n\nanswer");
  });

  test("another bot's message is named, not taken for this bot's", () => {
    const other = { id: 5, isBot: true, firstName: "Group", username: "GroupAnonymousBot" };
    expect(withContext(replyTo({ sender: other, text: "hi" }), "answer", BOT.id)).toBe("[reply to a message from Group (@GroupAnonymousBot)]\n> hi\n\nanswer");
  });

  test("the cut counts code points of the text, not the media mark", () => {
    const emoji = "😀";
    const text = `${"a".repeat(MAX_REPLY_CHARS - 1)}${emoji}tail`;
    const m = replyTo({ sender: BOT, photo: { reference: "p1" }, caption: text });
    expect(withContext(m, "answer", BOT.id)).toBe(`[reply to your message]\n> (photo) ${"a".repeat(MAX_REPLY_CHARS - 1)}${emoji}\n(message shortened)\n\nanswer`);
    const exact = replyTo({ sender: BOT, photo: { reference: "p1" }, caption: `${"a".repeat(MAX_REPLY_CHARS - 1)}${emoji}` });
    expect(withContext(exact, "answer", BOT.id)).not.toContain("(message shortened)");
  });

  test("a reply with no text left (a lone \"!\") is the reply alone", () => {
    expect(withContext(replyTo({ sender: BOT, text: "earlier" }, { text: "!" }), "", BOT.id)).toBe("[reply to your message]\n> earlier");
  });
});

describe("forward mark", () => {
  const fwd = (origin: Message["forward"]) => withContext(msg({ sender: USER, text: "body", forward: origin }), "body", BOT.id);

  test("from a user, with the username", () => {
    expect(fwd({ kind: "user", person: OTHER })).toBe("[forwarded from Ivan Petrov (@ivan)]\nbody");
  });

  test("from a hidden user", () => {
    expect(fwd({ kind: "hiddenUser", name: "Someone" })).toBe("[forwarded from Someone]\nbody");
  });

  test("from a chat, with the author's signature", () => {
    expect(fwd({ kind: "chat", chat: { id: -5, type: "supergroup", title: "Team" }, signature: "Anna" })).toBe("[forwarded from Team (Anna)]\nbody");
  });

  test("from a channel", () => {
    expect(fwd({ kind: "channel", chat: { id: -6, type: "channel", title: "News" } })).toBe("[forwarded from News]\nbody");
  });

  test("of an unknown origin type", () => {
    const m = msg({ sender: USER, text: "body", forward: { kind: "unknown" } });
    expect(withContext(m, "body", BOT.id)).toBe("[forwarded]\nbody");
  });
});
