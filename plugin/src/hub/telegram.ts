import type { Entity } from "../shared/markdown.ts";
import type { OutFile } from "../shared/media.ts";

export type OutboundRichText = string | OutboundRichText[]
  | { type: "bold" | "italic" | "strikethrough" | "code"; text: OutboundRichText }
  | { type: "url"; text: OutboundRichText; url: string };
export type ListItem = { blocks: Block[]; hasCheckbox?: true; isChecked?: true; type?: "1"; value?: number };
export type Cell = { text: OutboundRichText; isHeader?: true; align: "left" | "center" | "right"; valign: "middle" };
export type Block =
  | { type: "paragraph"; text: OutboundRichText }
  | { type: "heading"; size: number; text: OutboundRichText }
  | { type: "pre"; text: string; language?: string }
  | { type: "blockquote"; blocks: Block[] }
  | { type: "list"; items: ListItem[] }
  | { type: "table"; cells: Cell[][]; isBordered?: true; isStriped?: true }
  | { type: "divider" };

export type FileReference = string;
export type Button = { text: string; data: string };
export type Person = { id: number; isBot: boolean; firstName: string; lastName?: string; username?: string };
export type Chat = { id: number; type: string; title?: string; firstName?: string; lastName?: string; username?: string };
export type Attachment = { reference: FileReference; name?: string; mimeType?: string; size?: number; title?: string; emoji?: string };
export type Origin =
  | { kind: "user"; person: Person }
  | { kind: "hiddenUser"; name: string }
  | { kind: "chat" | "channel"; chat: Chat; signature?: string }
  | { kind: "unknown" };
export type Media = { photo?: Attachment; document?: Attachment; voice?: Attachment; audio?: Attachment; video?: Attachment; videoNote?: Attachment; sticker?: Attachment };
export type RichButton = { text: RichText; url?: string };
export type RichText = string | RichText[]
  | { kind: "bold" | "italic" | "strikethrough" | "code"; text?: RichText }
  | { kind: "url"; text?: RichText; url?: string }
  | { kind: "customEmoji"; alternativeText?: string }
  | { kind: "mathematicalExpression"; expression?: string }
  | { kind: "button"; button?: RichButton }
  | { kind: "anchor" }
  | { kind: "unknown"; text?: RichText };
export type RichFile = { reference?: FileReference; name?: string; title?: string };
export type RichCaption = { text: RichText; credit?: RichText };
export type RichListItem = { label?: string; hasCheckbox: boolean; isChecked: boolean; blocks: RichBlock[] };
export type RichBlock =
  | { kind: "paragraph" | "footer"; text?: RichText }
  | { kind: "heading"; text?: RichText; size?: number }
  | { kind: "pre"; text?: RichText; language?: string }
  | { kind: "divider" | "anchor" | "thinking" }
  | { kind: "mathematicalExpression"; expression?: string }
  | { kind: "list"; items: RichListItem[] }
  | { kind: "blockquote"; blocks: RichBlock[]; credit?: RichText }
  | { kind: "expandableBlockquote" | "pullquote"; text?: RichText; credit?: RichText }
  | { kind: "collage" | "slideshow"; blocks: RichBlock[]; caption?: RichCaption }
  | { kind: "table"; cells: RichText[][] }
  | { kind: "details"; summary?: RichText; blocks: RichBlock[] }
  | { kind: "map"; location?: { latitude?: number; longitude?: number }; caption?: RichCaption }
  | { kind: "buttons"; buttons: RichButton[] }
  | { kind: "photo"; photo?: RichFile; caption?: RichCaption }
  | { kind: "video" | "animation" | "audio" | "voiceNote" | "document"; file?: RichFile; caption?: RichCaption }
  | { kind: "unknown"; text?: RichText; blocks: RichBlock[] };
export type RichMessage = { blocks: RichBlock[]; photos: FileReference[] };
export type Message = Media & {
  id: number;
  date: number;
  chat: Chat;
  sender?: Person;
  senderChat?: Chat;
  topicId?: number;
  text?: string;
  caption?: string;
  entities?: { type: string }[];
  captionEntities?: { type: string }[];
  albumId?: string;
  reply?: Message;
  isTopicCreated?: boolean;
  quote?: { text: string; isManual: boolean };
  externalReply?: Media & { origin: Origin };
  forward?: Origin;
  rich?: RichMessage;
  location?: { latitude: number; longitude: number };
  serviceFields: string[];
};
export type ButtonPress = { id: string; senderId: number; data: string; message?: { id: number; chatId: number } };
export type Update = { message?: Message; buttonPress?: ButtonPress; invalidButtonPress?: boolean };
export type MessageResult = { messageId: number };
export type TopicResult = { topicId: number; name: string };
export type ErrorCategory = "unauthorized" | "forbidden" | "not-found" | "bad-request" | "too-large" | "flood" | "receiver-conflict" | "server" | "other";
export type ErrorTrait = "topic-not-found" | "not-modified" | "message-not-found" | "cannot-edit" | "chat-not-found" | "no-rights" | "chat-migrated" | "invalid-photo";

export class TelegramError extends Error {
  // Category and traits are independent: one failure can, for example, be
  // both a server failure and an invalid photo. Reason is the unprefixed text;
  // the message is what logs and error replies show, the reason unless the
  // implementation gives a fuller one.
  constructor(readonly category: ErrorCategory, readonly traits: readonly ErrorTrait[], readonly reason: string, readonly retryAfter?: number, message: string = reason) {
    super(message);
  }
}

export interface TelegramApi {
  getMe(signal?: AbortSignal): Promise<{ id: number; username?: string }>;
  // The position advances only after the handler resolves.
  receive(timeoutSec: number, handler: (update: Update) => Promise<void>, signal?: AbortSignal): Promise<void>;
  sendMessage(chatId: string, topicId: number | undefined, text: string, silent: boolean, entities?: Entity[], buttons?: Button[][], replyTo?: number): Promise<MessageResult>;
  editMessageText(chatId: string, messageId: number, text: string, entities?: Entity[], buttons?: Button[][]): Promise<unknown>;
  removeKeyboard(chatId: string, messageId: number): Promise<unknown>;
  pinMessage(chatId: string, messageId: number): Promise<unknown>;
  unpinMessage(chatId: string, messageId: number): Promise<unknown>;
  deleteMessage(chatId: string, messageId: number): Promise<unknown>;
  answerButtonPress(id: string, text?: string): Promise<unknown>;
  sendTyping(chatId: string, topicId: number): Promise<unknown>;
  setMessageReaction(chatId: string, messageId: number, emoji?: string): Promise<unknown>;
  sendRichMessage(chatId: string, topicId: number, blocks: Block[], silent: boolean): Promise<MessageResult>;
  sendFiles(chatId: string, topicId: number | undefined, files: OutFile[], caption: string, captionEntities: Entity[] | undefined, silent: boolean): Promise<unknown>;
  setCommands(commands: { command: string; description: string }[], signal?: AbortSignal): Promise<true>;
  createForumTopic(chatId: string, name: string): Promise<TopicResult>;
  editForumTopic(chatId: string, topicId: number, name: string): Promise<true>;
  downloadFile(reference: FileReference, destDir: string): Promise<string>;
  floodEndsAt(): number;
}
