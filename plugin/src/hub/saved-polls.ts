import type { Poll } from "./questions.ts";
import type { Logger } from "../shared/log.ts";

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { z } from "zod";
import { askQuestions } from "../shared/protocol-schema.ts";
import { entitySchema } from "../shared/markdown.ts";

const savedPoll = z.object({
  key: z.string(), sessionId: z.string(), questions: askQuestions,
  answers: z.record(z.string(), z.string()), index: z.number(),
  checked: z.array(z.number()), messageIds: z.array(z.number().nullable()),
  outcomes: z.array(z.string().nullable()), taken: z.array(z.number()), armed: z.boolean(), pinnedMessageId: z.number().optional(),
});
const savedDelivery = z.object({ kind: z.literal("delivery"), key: z.string(), sessionId: z.string(), content: z.string(), taken: z.array(z.number()) });
export type PollDelivery = z.infer<typeof savedDelivery>;
const savedEffect = z.union([z.object({ kind: z.literal("unpin"), messageId: z.number() }), z.object({ kind: z.literal("edit"), messageId: z.number(), text: z.string(), entities: z.array(entitySchema) })]);
// What a poll, open or closed, still owes Telegram (unpins, outcome edits), and the index of a question still
// queued when it closed.
const savedEffects = z.object({ kind: z.literal("effects"), key: z.string(), sessionId: z.string(), effects: z.array(savedEffect), pendingIndex: z.number().optional(), outcome: z.string().optional() });
export type PollEffects = z.infer<typeof savedEffects>;

export function loadPolls(file: string, log: Logger): { polls: Poll[]; deliveries: PollDelivery[]; records: PollEffects[] } {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); }
  catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return { polls: [], deliveries: [], records: [] };
    throw e;
  }
  try {
    const entries = z.array(z.union([savedDelivery, savedEffects, savedPoll])).parse(JSON.parse(raw));
    const polls: Poll[] = [];
    const deliveries: PollDelivery[] = [];
    const records: PollEffects[] = [];
    for (const p of entries) {
      if ("kind" in p && p.kind === "delivery") deliveries.push(p);
      else if ("kind" in p) records.push(p);
      else polls.push({ ...p, checked: new Set(p.checked), messageIds: p.messageIds.map(id => id ?? undefined), outcomes: p.outcomes.map(outcome => outcome ?? undefined), blocking: false, done: false, resolve: () => {} });
    }
    return { polls, deliveries, records };
  } catch (e) {
    log.error(`questions file ${file} is unreadable: ${e}`);
    try { renameSync(file, `${file}.bad`); }
    catch (renameError) { log.error(`could not preserve unreadable questions file ${file}: ${renameError}`); throw renameError; }
    return { polls: [], deliveries: [], records: [] };
  }
}

export function savePolls(file: string, polls: Poll[], deliveries: PollDelivery[], records: PollEffects[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify([...polls.filter(p => !p.blocking).map(p => ({
    key: p.key, sessionId: p.sessionId, questions: p.questions, answers: p.answers,
    index: p.index, checked: [...p.checked], messageIds: p.messageIds,
    outcomes: p.outcomes, taken: p.taken, armed: p.armed, pinnedMessageId: p.pinnedMessageId,
  })), ...deliveries, ...records]));
  renameSync(tmp, file);
}
