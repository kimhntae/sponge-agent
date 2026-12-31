/**
 * contracts/security/path-access.ts
 *
 * Declares the paths a tool will touch. Pure types — no IO, no implementation.
 *
 * **Why `mode` is needed**: `SandboxSpec` has two axes with opposite meanings —
 * writes use an allowlist (reject anything outside it), reads use a deny-list (reject only listed paths).
 * A path without a mode cannot decide which list to check against, so no verdict is possible.
 */

export type PathAccessMode = "read" | "write" | "delete";

/**
 * One path a tool will touch.
 *
 * **Why a discriminated union**: a write declaration must report the **content going into the file**
 * together with the path. `InjectionWritePolicy` blocks untrusted content from being written to managed
 * files (files injected into the system prompt) **before execution**; without content, that check
 * would silently stop working.
 *
 * Making `content?: string` optional would still compile when it is left out. This repo has hit that
 * failure mode repeatedly. With a union, **omitting it is a compile error**
 * (same philosophy as `PATH_DECLARERS`, which is checked against the tool catalog at load).
 */
export type PathAccess = PathAccessTarget & PathAccessAsWritten;

/**
 * The path as the model named it, for the refusal text of an owner session (`hardDenyReason`).
 *
 * It is the **lexical** shape: home prefix expanded and `path.resolve` applied, nothing read from the
 * filesystem — no link is followed, so a link target the model never saw cannot leak into the text.
 *
 * **Optional, unlike `content`**: leaving it out only drops the path from the refusal text; the decision
 * and the rest of the text stay the same, so a missing value fails toward saying less. Declarations
 * with no path argument (a skill name, a cron job, the profile) have nothing to put here.
 */
type PathAccessAsWritten = { readonly asWritten?: string };

type PathAccessTarget =
  | {
      /** Absolute path. Must already be normalized with resolve and realpath at declaration time. */
      readonly path: string;
      readonly mode: "read";
    }
  | ({
      readonly path: string;
      readonly mode: "write";
    } & WrittenContent)
  | {
      /**
       * The deletion target entry itself. Only the **parent** is normalized with realpath; the last segment
       * is not resolved — deletion does not follow links but removes the link entry, so resolving the target
       * would make the judged path differ from the path actually deleted.
       */
      readonly path: string;
      /**
       * Why there is no `content`: deletion brings in no new content, so it is not an injection-scan target.
       *
       * It also does not report recursion: the protected targets (`core/security/delete-guard.ts`) all
       * sit directly under the work root, so a delete that recursively contains one is a delete of the root
       * or an ancestor, which is judged by path alone.
       */
      readonly mode: "delete";
      /**
       * The entry leaves this path because the same call moves it to the path it declares as a write. The delete
       * guard then lets a file out of `archive/` and changes nothing else. Left out, it is a delete — the closed
       * side.
       */
      readonly moved?: true;
    };

/**
 * What a write puts at its path: the content itself, or a file moved there. Exactly one, so a write cannot leave
 * the content out by accident.
 */
type WrittenContent =
  | {
      /**
       * Content newly flowing into this path.
       *
       * For a full overwrite, this is the entire content; for a partial edit, **only the inserted fragment**.
       * Existing file content is not included — rescanning what is already in the file on every edit would
       * keep flagging normal content from earlier turns.
       */
      readonly content: string;
      readonly movedFile?: undefined;
    }
  | {
      /**
       * The write is a file moved here, or one the user sent copied here (`received_file`), and its content is not known
       * before the call runs. Nothing can scan it, so
       * a path whose content is scanned refuses a moved file (`move-into-watched`, `workspace-rules-policy.ts`).
       */
      readonly movedFile: true;
      readonly content?: undefined;
    };

/**
 * Declarer that extracts access paths from tool input.
 *
 * If the input does not satisfy the schema, returns an **empty array** — the policy judges this as
 * a fail-closed denial. It does not throw because the decision path must stay in the policy layer
 * so that logs and reasons are recorded consistently.
 */
export type PathDeclarer = (input: unknown) => readonly PathAccess[];
