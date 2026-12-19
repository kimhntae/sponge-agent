/**
 * core/daemon/definition-freshness.ts
 *
 * Whether an installed service definition file is what `sponge gateway install` would write today.
 * No IO: platform/daemon reads the file and hands the text here.
 *
 * Comparison scope: the definition is not compared with a spec rebuilt from the current shell. Its
 * environment-dependent fields (node and loader paths, data dir, PATH, log path) legitimately differ per
 * terminal, so that comparison would flag every up-to-date definition. Instead the spec fields are read back
 * out of the file itself, the current renderer runs on them, and the result must equal the file byte for byte.
 * What remains compared is everything the renderer decides — restart policy, structure, escaping, the service
 * marker — without a separate list of policy strings (the renderer stays the only place that knows them).
 *
 * The readers below only know where each spec field sits, never a policy value. A file they cannot read
 * comes back with empty fields, renders differently, and so reads as stale: it is not a file install wrote.
 * The round-trip test (render → read → render) keeps the readers and the renderers in step.
 */
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  type DaemonSpec,
} from "./service-definition.js";

export type DefinitionBackend = "launchd" | "systemd";

/** True when re-rendering the file's own spec fields with today's renderer reproduces the file exactly. */
export function definitionIsCurrent(backend: DefinitionBackend, text: string): boolean {
  if (backend === "launchd") return renderLaunchdPlist(readLaunchdSpec(text)) === text;
  return renderSystemdUnit(readSystemdSpec(text)) === text;
}

/**
 * The spec fields read back out of an installed definition. Also used to tell which data folder and port the
 * installed service serves (T-1890): the label is one per account, so the file may belong to another data folder.
 * Fields the file does not hold come back empty, as for the freshness check.
 */
export function readDefinitionSpec(backend: DefinitionBackend, text: string): DaemonSpec {
  return backend === "launchd" ? readLaunchdSpec(text) : readSystemdSpec(text);
}

// ── launchd plist ────────────────────────────────────────────────────────

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The `<string>` value right after `<key>name</key>` at top level, or "" when absent. */
function plistString(text: string, key: string): string {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text);
  return match?.[1] !== undefined ? unescapeXml(match[1]) : "";
}

/** Every `<string>` value inside the `<array>` or `<dict>` that follows `<key>name</key>`. */
function plistBlockStrings(text: string, key: string, tag: "array" | "dict"): string[] {
  const block = new RegExp(`<key>${key}</key>\\s*<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1];
  if (block === undefined) return [];
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescapeXml(m[1] ?? ""));
}

function plistEnv(text: string): Record<string, string> {
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1];
  const env: Record<string, string> = {};
  if (block === undefined) return env;
  for (const m of block.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    env[unescapeXml(m[1] ?? "")] = unescapeXml(m[2] ?? "");
  }
  return env;
}

function readLaunchdSpec(text: string): DaemonSpec {
  const args = plistBlockStrings(text, "ProgramArguments", "array");
  return {
    label: plistString(text, "Label"),
    nodePath: args[0] ?? "",
    loaderPath: args[2] ?? "",
    entryPath: args[3] ?? "",
    workingDir: plistString(text, "WorkingDirectory"),
    env: plistEnv(text),
    logPath: plistString(text, "StandardOutPath"),
  };
}

// ── systemd unit ─────────────────────────────────────────────────────────

/** Reverses the renderer's quoting: `\\` → `\`, `\"` → `"`, `%%` → `%`. */
function unquoteSystemd(body: string): string {
  return body.replace(/\\(["\\])|%%/g, (whole, escaped: string | undefined) => escaped ?? "%");
}

/** The double-quoted words of a line, unquoted. Text outside quotes is ignored. */
function quotedWords(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unquoteSystemd(m[1] ?? ""));
}

function unitValue(lines: readonly string[], key: string): string | undefined {
  const line = lines.find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1);
}

function readSystemdSpec(text: string): DaemonSpec {
  const lines = text.split("\n");
  const args = quotedWords(unitValue(lines, "ExecStart") ?? "").map((arg) => arg.replace(/\$\$/g, "$"));
  const env: Record<string, string> = {};
  for (const line of lines.filter((l) => l.startsWith("Environment="))) {
    const pair = quotedWords(line)[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const output = unitValue(lines, "StandardOutput") ?? "";
  return {
    // systemd has no label; the renderer ignores it.
    label: "",
    nodePath: args[0] ?? "",
    loaderPath: args[2] ?? "",
    entryPath: args[3] ?? "",
    workingDir: (unitValue(lines, "WorkingDirectory") ?? "").replace(/%%/g, "%"),
    env,
    logPath: (output.startsWith("append:") ? output.slice("append:".length) : "").replace(/%%/g, "%"),
  };
}
