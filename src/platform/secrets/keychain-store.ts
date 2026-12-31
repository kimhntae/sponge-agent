/**
 * platform/secrets/keychain-store.ts
 *
 * Secrets in the macOS login keychain, through the system's own `security` command. One item per secret: the service
 * names this data folder, so two sponge folders never read each other's, and the account is `<name>/<alias>`.
 *
 * - **The value never goes into an argument**, which any program of the same user can read. It goes in on the standard
 *   input (`security -i`), hex-encoded so that nothing in it is syntax.
 * - `security -i` cuts a line at about 4095 characters, runs the rest as a second command and prints it in the error
 *   (measured 2026-12-29). A line that could reach that is never sent.
 * - Exit code 44 is the only "not there". Every other failure is "could not look": a locked keychain, a prompt nobody
 *   answers (the time limit), a missing command.
 * - What the command printed is never passed on: an error could quote the input.
 *
 * `run` is required, so a test cannot reach the real keychain by leaving it out.
 */
import { spawn } from "node:child_process";
import type { SecretRef } from "../../contracts/secrets/secret-name.js";
import type { SecretRead, SecretStore, SecretWrite } from "../../contracts/secrets/secret-store.js";
import { errorCode } from "../../contracts/errors.js";
import { isStorableSecret } from "../../core/secrets/secret-value.js";
import { osCommandEnv } from "../config/os-command-env.js";

/** A lookup takes about 0.05 s; one that waits this long is held by a prompt nobody may be there to answer. */
export const KEYCHAIN_TIMEOUT_MS = 5_000;
/** For a command the user is sitting at: long enough to type a password into the prompt. */
export const KEYCHAIN_ATTENDED_TIMEOUT_MS = 60_000;
const NOT_FOUND_EXIT_CODE = 44;
const MAX_COMMAND_LINE_BYTES = 4000;

export type SecurityResult =
  | { readonly kind: "exited"; readonly code: number; readonly stdout: string }
  | { readonly kind: "failed"; readonly reason: string };

export type RunSecurity = (args: readonly string[], stdin?: string) => Promise<SecurityResult>;

/** Runs the real command, waiting at most `timeoutMs` for it. Never rejects. */
export const securityCommand =
  (timeoutMs: number): RunSecurity =>
  (args, stdin) =>
  new Promise((resolve) => {
    // The keychain search list is found through the home folder.
    const child = spawn("/usr/bin/security", [...args], { cwd: "/", env: osCommandEnv(["HOME"]), stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    let settled = false;
    const settle = (result: SecurityResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle({ kind: "failed", reason: `no answer in ${timeoutMs / 1000}s` });
    }, timeoutMs);
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", (error) => settle({ kind: "failed", reason: `could not start (${errorCode(error) ?? "unknown"})` }));
    child.on("close", (code, signal) =>
      settle(code === null ? { kind: "failed", reason: `ended by ${signal ?? "a signal"}` } : { kind: "exited", code, stdout }),
    );
    // A command that ended before reading its input closes the pipe; its exit code says what happened.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });

export function keychainServiceOf(dataDir: string): string {
  return `sponge-agent:${dataDir}`;
}

/** One quoted word of a `security -i` line. */
function quoted(word: string): string {
  return `"${word.replace(/[\\"]/g, "\\$&")}"`;
}

function hasControlCharacter(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
}

export class KeychainSecretStore implements SecretStore {
  readonly place = "keychain";
  private readonly service: string;

  /** `dataDir` is the real path of the data folder, so a link to it names the same items. */
  constructor(private readonly deps: { readonly dataDir: string; readonly run: RunSecurity }) {
    this.service = keychainServiceOf(deps.dataDir);
  }

  async read(ref: SecretRef): Promise<SecretRead> {
    const result = await this.deps.run(["find-generic-password", "-s", this.service, "-a", accountOf(ref), "-w"]);
    if (result.kind === "failed") return { kind: "unreadable", reason: result.reason };
    if (result.code === NOT_FOUND_EXIT_CODE) return { kind: "missing" };
    if (result.code !== 0) return { kind: "unreadable", reason: `security exit code ${result.code}` };
    const value = result.stdout.replace(/\n$/, "");
    if (!isStorableSecret(value)) return { kind: "unreadable", reason: "the item holds no value sponge wrote" };
    return { kind: "found", value };
  }

  async write(ref: SecretRef, value: string): Promise<SecretWrite> {
    if (!isStorableSecret(value)) return { ok: false, reason: "the value cannot be stored" };
    const account = accountOf(ref);
    if (hasControlCharacter(this.service) || hasControlCharacter(account)) {
      return { ok: false, reason: "the data folder path has a control character" };
    }
    const hex = Buffer.from(value, "utf-8").toString("hex");
    const line = `add-generic-password -U -s ${quoted(this.service)} -a ${quoted(account)} -X ${hex}\n`;
    if (Buffer.byteLength(line) > MAX_COMMAND_LINE_BYTES) return { ok: false, reason: "the data folder path is too long" };
    return written(await this.deps.run(["-i"], line));
  }

  async remove(ref: SecretRef): Promise<SecretWrite> {
    const result = await this.deps.run(["delete-generic-password", "-s", this.service, "-a", accountOf(ref)]);
    if (result.kind === "exited" && result.code === NOT_FOUND_EXIT_CODE) return { ok: true };
    return written(result);
  }
}

function accountOf(ref: SecretRef): string {
  return `${ref.name}/${ref.alias}`;
}

function written(result: SecurityResult): SecretWrite {
  if (result.kind === "failed") return { ok: false, reason: result.reason };
  return result.code === 0 ? { ok: true } : { ok: false, reason: `security exit code ${result.code}` };
}
