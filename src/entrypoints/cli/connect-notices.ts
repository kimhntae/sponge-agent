/**
 * The connection lines `sponge chat` hands to its CLI child (T-1846) in one env var, so the screen draws them as
 * part of what it redraws — they then survive every redraw, which clears the scrollback. The screen is their only
 * place (T-1849): `sponge chat` no longer prints them, so this child writes them to stderr itself when its screen
 * never drew them (`createConnectNoticesFallback`).
 *
 * Like the first message (`first-message.ts`), the value is taken once — read, then removed — so a process the
 * CLI starts (a `!command`) never sees it.
 */
import { readChatConnectNotices, type ChatConnectNotice } from "../../contracts/channels/chat-connect-notices.js";

export const CONNECT_NOTICES_ENV = "SPONGE_CHAT_CONNECT_NOTICES";

/** `env` plus the lines, or `env` itself when there are none. */
export function withConnectNotices(
  env: Record<string, string | undefined>,
  notices: readonly ChatConnectNotice[],
): Record<string, string | undefined> {
  if (notices.length === 0) return env;
  return { ...env, [CONNECT_NOTICES_ENV]: JSON.stringify(notices) };
}

/**
 * The handed-over lines, removed from `env`. A value that is not JSON or not the expected shape is one warning and
 * no lines: the chat still opens, and the log line says the connection lines were lost.
 */
export function takeConnectNotices(
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): ChatConnectNotice[] {
  const raw = env[CONNECT_NOTICES_ENV];
  delete env[CONNECT_NOTICES_ENV];
  if (raw === undefined || raw === "") return [];
  const read = readChatConnectNotices(raw);
  if (read.ok) return read.value;
  const why = read.reason === "not-json"
    ? "is not JSON"
    : `has an unexpected shape (${read.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")})`;
  warn(`${CONNECT_NOTICES_ENV} ${why}; the connection lines are not drawn on the screen`);
  return [];
}

/** The stderr copy of the handed lines, for a screen that never drew them (T-1849). */
export interface ConnectNoticesFallback {
  /** The screen drew the lines: the fallback stays silent from now on. */
  drawn(): void;
  /**
   * Writes the lines the screen has not drawn, once — called when the CLI ends before its screen came up, or when
   * there is no screen. Lines marked `printed` were already written by `sponge chat` and are skipped.
   */
  printIfNotDrawn(): void;
}

export function createConnectNoticesFallback(
  notices: readonly ChatConnectNotice[],
  write: (text: string) => void,
): ConnectNoticesFallback {
  let settled = false;
  return {
    drawn: () => {
      settled = true;
    },
    printIfNotDrawn: () => {
      if (settled) return;
      settled = true;
      const pending = notices.filter((notice) => notice.printed !== true);
      if (pending.length === 0) return;
      write(pending.map((notice) => `${notice.text}\n`).join(""));
    },
  };
}
