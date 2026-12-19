import path from "node:path";

/**
 * Throws unless the session id is a plain file-name part: non-empty, with no slash, backslash or
 * absolute path, so it cannot point outside the sessions folder.
 */
export function assertPlainSessionId(sessionId: string): void {
  if (!sessionId || /[/\\]/.test(sessionId) || path.isAbsolute(sessionId)) {
    throw new Error(`Session id must be a plain name, got: "${sessionId}"`);
  }
}

/**
 * Resolve the `.jsonl` transcript path for a session inside an explicit sessions directory.
 *
 * When `topic` is provided it is URI-encoded and appended to the filename so that
 * topics with slashes / special chars remain safe on the filesystem.
 *
 * Example: `sess-1`, `/tmp/.../sessions`, `topic/a+b`
 *   → `/tmp/.../sessions/sess-1-topic-topic%2Fa%2Bb.jsonl`
 */
export function transcriptFilePath(
  sessionId: string,
  sessionsDir: string,
  topic?: string,
): string {
  assertPlainSessionId(sessionId);
  const topicSuffix = topic ? `-topic-${encodeURIComponent(topic)}` : "";
  return path.resolve(sessionsDir, `${sessionId}${topicSuffix}.jsonl`);
}
