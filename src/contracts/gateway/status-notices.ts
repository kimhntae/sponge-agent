/**
 * contracts/gateway/status-notices.ts
 *
 * The Gateway's health notices as the `status` RPC carries them (`GatewayStatusPayload.notices`): one entry per
 * thing the owner should know is wrong right now or went wrong since this start — a file it cannot read, writes
 * that never reached the disk, files kept read-only for their format, a damaged store it already told about.
 *
 * The Gateway fills `text` with the line `sponge gateway status` prints, so a CLI shows a notice it has never heard
 * of: adding a notice is a registration on the Gateway's status board, not a new wire field and a new formatter
 * for every place that shows it. `id` names which registration the line came from — a reader that checks the same
 * thing itself (`sponge doctor` reads the project list and the format of the files) uses it to leave that one out.
 */

/** One health notice: which registration it came from, and the line as `sponge gateway status` prints it. */
export type StatusNotice = {
  id: string;
  text: string;
};

/**
 * The registrations on the Gateway's status board. The assembly registers each id once; a reader names one only
 * to leave out what it already shows by itself.
 */
export const STATUS_NOTICE_ID = {
  /** The project list cannot be read, so every project's system jobs are stopped. */
  projectRegistry: "projectRegistry",
  /** Files kept read-only because of their format. */
  newerFormat: "newerFormat",
  /** This Gateway could not read its own build identity, so a changed checkout is not picked up (T-1910). */
  buildIdentity: "buildIdentity",
  /** Stored secrets that cannot be read right now, or the list of them (T-2430). */
  secretsUnreadable: "secretsUnreadable",
  /** Secrets listed as stored whose place holds no value. */
  secretsMissing: "secretsMissing",
  /** Keys left in the config file in plain text while the stored ones are used. */
  secretsConfigUnused: "secretsConfigUnused",
  /** Gateway log lines that could not be written. */
  gatewayLog: "gatewayLog",
  /** Conversation-record lines that could not be written. */
  transcript: "transcript",
  /** Session store file writes that failed. */
  sessionStore: "sessionStore",
  /** Auth profile state writes that failed. */
  profileStore: "profileStore",
  /** Schedule last-run record writes that failed. */
  cronLastRun: "cronLastRun",
  /** System job state writes that failed. */
  systemJobState: "systemJobState",
  /** Missed-notification inbox writes that failed — those notifications are lost. */
  missedInbox: "missedInbox",
  /** A damaged or unreadable user-data store (conversation list, rollback candidates, structure review) told this start. */
  userStoreDamage: "userStoreDamage",
  /** A schedule list, schedule file or watch cursor that was damaged or could not be read, told this start. */
  cronStore: "cronStore",
} as const;

export type StatusNoticeId = (typeof STATUS_NOTICE_ID)[keyof typeof STATUS_NOTICE_ID];
