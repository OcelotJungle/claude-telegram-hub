import { z } from "zod";

// Rig allows ten minutes for a queued compaction, fifteen seconds for stop, and
// ninety seconds plus a two-second launch grace. Keep the hub outside that budget.
const RIG_COMPACT_LIMIT_MS = 10 * 60 * 1000;
const RIG_STOP_LIMIT_MS = 15 * 1000;
const RIG_LAUNCH_LIMIT_MS = (90 + 2) * 1000;
// Rig retries the owner switch for up to a two-second launcher grace plus ninety seconds before the registration
// wait (its `launchRegistrationDeadline` bounds the retry loop; rig spec, "Account switch").
const RIG_OWNER_SWITCH_LIMIT_MS = (90 + 2) * 1000;
const RIG_TRANSPORT_GRACE_MS = 30 * 1000;
export const RIG_SESSION_LIMIT_MS = RIG_COMPACT_LIMIT_MS + RIG_STOP_LIMIT_MS + RIG_OWNER_SWITCH_LIMIT_MS + RIG_LAUNCH_LIMIT_MS + RIG_TRANSPORT_GRACE_MS;
export const PERMISSION_MODES = ["manual", "auto", "acceptEdits", "plan", "dontAsk"] as const;
const modeSchema = z.enum(PERMISSION_MODES);
const session = z.string();
const tokens = { tokensBefore: z.number().nonnegative(), tokensAfter: z.number().nonnegative() };
const compacted = z.strictObject(tokens);
const skipped = z.strictObject({ skip: z.string() });
const compactError = z.strictObject({ error: z.string() });

export const rigCompactSchema = z.union([z.strictObject({ session, ...tokens }), z.strictObject({ session, skip: z.string() })]);
export const rigRenameSchema = z.strictObject({ session, name: z.string() });
export const rigAutocompactSchema = z.strictObject({ session, window: z.union([z.number().int().positive(), z.literal("auto")]), text: z.string().optional() });
export const rigStopSchema = z.union([
  z.strictObject({ session, stopped: z.literal(false), reason: z.literal("not-running"), compacted: z.union([compacted, skipped, compactError]).optional() }),
  z.strictObject({ session, stopped: z.literal(true), compacted: z.union([compacted, skipped, compactError]).nullable() }),
]);
export const rigCleanupSchema = z.strictObject({ session, compacted, backup: z.string(), skillsRemoved: z.number().int().nonnegative() });
// A launch makes its account the session's owner first (rig 0.7.17): `written` or `unchanged` with a registered
// process (`pid` a positive int), or `none` when rig has no account to switch to (the hub always passes one), with
// `pid` null. A switch rig cannot make is the failure `owner-switch-unavailable`, never a result.
const switched = { pid: z.number().int().positive(), ownerSwitch: z.enum(["written", "unchanged"]) };
const notSwitched = { pid: z.null(), ownerSwitch: z.literal("none") };
export const rigRunSchema = z.union([
  z.strictObject({ session, mode: modeSchema.nullable(), account: z.number().int().positive().nullable(), ...switched }),
  z.strictObject({ session, mode: modeSchema.nullable(), account: z.number().int().positive().nullable(), ...notSwitched }),
]);
export const rigModeSchema = z.union([
  z.strictObject({ session, mode: modeSchema, ...switched }),
  z.strictObject({ session, mode: modeSchema, ...notSwitched }),
  z.strictObject({ session, mode: modeSchema, changed: z.literal(false) }),
]);

export type PermissionMode = z.infer<typeof modeSchema>;
export type RigCompact = z.infer<typeof rigCompactSchema>;
export type RigRename = z.infer<typeof rigRenameSchema>;
export type RigAutocompact = z.infer<typeof rigAutocompactSchema>;
export type RigStop = z.infer<typeof rigStopSchema>;
export type RigCleanup = z.infer<typeof rigCleanupSchema>;
export type RigRun = z.infer<typeof rigRunSchema>;
export type RigMode = z.infer<typeof rigModeSchema>;
export type RigRunOptions = { account?: string; mode?: PermissionMode };

export function isPermissionMode(value: unknown): value is PermissionMode {
  return modeSchema.safeParse(value).success;
}

// Rig reports window requests waiting and running, and stop or cleanup beginning compaction and termination.
const SESSION_PROGRESS = { "session-waiting": "waiting", "session-running": "running", "session-compacting": "compacting", "session-terminating": "terminating" } as const;
const sessionProgressSchema = z.object({ progress: z.object({ code: z.enum(["session-waiting", "session-running", "session-compacting", "session-terminating"]) }) });

export type SessionProgress = (typeof SESSION_PROGRESS)[keyof typeof SESSION_PROGRESS];

// JSON progress is a separate stderr protocol; unrelated stderr remains diagnostic text. A result's error code of the
// same words (`rig session run` refusing a running session) comes in the final JSON, never as a progress line.
export function sessionProgress(line: string): SessionProgress | undefined {
  try {
    const parsed = sessionProgressSchema.safeParse(JSON.parse(line));
    return parsed.success ? SESSION_PROGRESS[parsed.data.progress.code] : undefined;
  } catch {
    return undefined;
  }
}
