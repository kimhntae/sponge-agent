/**
 * adapters/channels/cli/missed-notifications.ts
 *
 * Turns `missed` from the `session.init` response (cron results, security alerts and notices that piled
 * up while no window was open) into system messages for the start screen. Each entry names its kind next to
 * its time, so a notice is not read as a cron result (T-235). Security alerts keep the warning color, as in
 * live delivery, so cron results do not bury them. Findings about the inbox itself (broken or unreadable —
 * T-1317) come first, in the warning color: they say the list below may be incomplete. With only findings,
 * there is no count line.
 */
import { NOTICE_KIND_POLICY, type MissedNotifications } from "../../../contracts/gateway/missed-notifications.js";
import type { CliText } from "./cli-text.js";

export type MissedSystemMessage = { text: string; level?: "warning" };

function formatClock(ts: number): string {
  const d = new Date(ts);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function buildMissedMessages(
  missed: MissedNotifications | undefined,
  text: CliText["missed"],
): MissedSystemMessage[] {
  if (!missed) return [];
  const messages: MissedSystemMessage[] = (missed.damage ?? []).map((finding) => ({
    text: finding.kind === "corrupt" ? text.damage.corrupt(finding.backupPath, finding.lost) : text.damage.unreadable,
    level: "warning",
  }));
  if (missed.items.length === 0 && missed.dropped === 0) return messages;
  messages.push({ text: text.header(missed.items.length, missed.dropped) });
  for (const item of missed.items) {
    const line = `[${formatClock(item.ts)} · ${text.kinds[item.kind]}] ${item.text}`;
    messages.push(NOTICE_KIND_POLICY[item.kind].cliLevel === "warning" ? { text: line, level: "warning" } : { text: line });
  }
  return messages;
}
