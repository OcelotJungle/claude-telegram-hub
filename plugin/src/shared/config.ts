import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, relative, resolve } from "path";
import { z } from "zod";
import { defaultTurnEndChime } from "./chime.ts";
import { arr, field } from "./guards.ts";
import { DEFAULT_PORT } from "./protocol.ts";

export const API_BASE = "https://api.telegram.org";
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
// Byte order marks.
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];
const UTF8_BOM = [0xef, 0xbb, 0xbf];
// Removed keys already noticed in this process: each gets its info line once, not on every config read.
const noticedRemovedKeys = new Set<string>();

// Shared by every cswap profile, so it never depends on CLAUDE_CONFIG_DIR.
export function paths() {
  const stateDir = process.env.TELEGRAM_HUB_STATE_DIR || join(homedir(), ".claude", "channels", "telegram-hub");
  return {
    stateDir,
    envFile: join(stateDir, ".env"),
    configFile: join(stateDir, "config.json"),
    sessionsFile: join(stateDir, "sessions.json"),
    outboxFile: join(stateDir, "outbox.json"),
    cardsFile: join(stateDir, "cards.json"),
    pollsFile: join(stateDir, "questions.json"),
    pollOffsetFile: join(stateDir, "poll-offset.json"),
    spoolDir: join(stateDir, "spool"),
    filesDir: join(stateDir, "outbox-files"),
    logFile: join(stateDir, "hub.log"),
    inboxDir: join(stateDir, "inbox"),
    execRunsFile: join(stateDir, "exec-runs.json"),
    // Present while a service (systemd unit, Windows task) owns the hub; the install scripts create and remove it.
    serviceManagedFile: join(stateDir, "service-managed"),
  };
}

// A service owns the hub: windows only wait for it and never start one.
export function isServiceManaged(): boolean {
  return existsSync(paths().serviceManagedFile);
}

// path lies inside dir (not dir itself).
export function isInside(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function hubPort(): number {
  return Number(process.env.TELEGRAM_HUB_PORT) || DEFAULT_PORT;
}

export function apiBase(): string {
  return process.env.TELEGRAM_HUB_API_BASE || API_BASE;
}

// 0 (TELEGRAM_HUB_IDLE_MS=0): the hub never exits for want of windows.
export function idleMs(): number {
  const v = process.env.TELEGRAM_HUB_IDLE_MS;
  if (v === undefined || v.trim() === "") return DEFAULT_IDLE_MS;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MS;
}

// Hand-edited files on Windows come in whatever encoding the editor picked:
// Windows PowerShell 5.1 `>` writes UTF-16LE, Notepad may add a UTF-8 BOM.
export function readText(file: string): string {
  const b = readFileSync(file);
  const startsWith = (bom: number[]) => bom.every((byte, i) => b[i] === byte);
  if (startsWith(UTF16LE_BOM)) return b.subarray(UTF16LE_BOM.length).toString("utf16le");
  if (startsWith(UTF16BE_BOM)) return Buffer.from(b.subarray(UTF16BE_BOM.length)).swap16().toString("utf16le");
  if (startsWith(UTF8_BOM)) return b.subarray(UTF8_BOM.length).toString("utf8");
  return b.toString("utf8");
}

export function loadToken(): string | undefined {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  try {
    for (const line of readText(paths().envFile).split(/\r?\n/)) {
      const m = line.match(/^\s*TELEGRAM_BOT_TOKEN\s*=\s*(.*?)\s*$/);
      if (m && m[1]) return m[1];
    }
  } catch {}
  return undefined;
}

// turnEndChime: the terminal sound command ("" for none), always set;
// turnEndChimeError: config.json has a turnEndChime that is not a string.
export type Config = {
  groupId?: string;
  allowFrom: string[];
  turnEndChime: string;
  turnEndChimeError?: string;
};

// Keys that a release removed. A config that still has one loads without it and gets one info line per key.
type RemovedKey = { key: string; reason: string };
const REMOVED_CONFIG_KEYS: readonly RemovedKey[] = [
  { key: "launch", reason: "rig session manages session launches" },
  { key: "exec", reason: "topic commands run through rig exec, which finds bash itself" },
];

export function loadConfig(info?: (text: string) => void): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readText(paths().configFile));
  } catch {
    return { allowFrom: [], turnEndChime: defaultTurnEndChime() };
  }
  const groupId = field(raw, "groupId");
  const cfg: Config = { allowFrom: arr(field(raw, "allowFrom")).map(String), turnEndChime: defaultTurnEndChime() };
  const chime = field(raw, "turnEndChime");
  if (typeof chime === "string") cfg.turnEndChime = chime;
  else if (chime !== undefined) cfg.turnEndChimeError = "turnEndChime in config.json must be a string";
  if (groupId != null && groupId !== "") cfg.groupId = String(groupId);
  for (const { key, reason } of REMOVED_CONFIG_KEYS) {
    if (field(raw, key) === undefined || !info || noticedRemovedKeys.has(key)) continue;
    noticedRemovedKeys.add(key);
    info(`Ignoring ${key} in config.json; ${reason}`);
  }
  return cfg;
}
