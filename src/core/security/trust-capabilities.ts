/**
 * core/security/trust-capabilities.ts
 *
 * What a session may do, by the trust of its input — one table, pure data.
 *
 * Each column states an invariant rather than enumerating exceptions:
 * - `personalWrite` — *only a live owner writes to the personal layer.* Used for the kernel boundary
 *   (`SandboxSpec.denyWritePaths`) and for `PersonalWritePolicy`. Code paths (daily log, distillation,
 *   write-guard restore) have no model input to judge; they write only through the injected
 *   `PersonalLayerWriter` (`platform/projects/personal-layer-writer.ts`), built solely in the gateway assembly.
 * - `instructionWrite` — *only a live owner writes what later sessions obey* (`PROJECT.md`, project skills;
 *   spec PM-25).
 * - `shellNetwork` — *a scheduled run's shell reaches the network because it cannot read personal data* (spec
 *   PM-25): what it cannot read it cannot send. So the column is true for the live owner and for a scheduled run,
 *   but a narrowed shell only gets it where the narrowing was measured on the real kernel — `shellHasNetwork`
 *   below. A third-party session gets no shell (`TrustClampPolicy`), and PM-25 speaks of scheduled runs only.
 * - `userDataRead` — *only a live owner's shell reads the whole home.* `"narrow"` gives the kernel the
 *   `narrowRead` axis (`SandboxSpec`): the home and the per-user cache folder are denied and only tool folders,
 *   approved reads and the paths the session's work needs are reopened, and the
 *   shell's environment is cut to an allowlist (`core/security/shell-env.ts`).
 *
 * - `personalRead` — *only a live owner reads the personal layer and the user profile* (spec PM-25, PM-20):
 *   a scheduled run is given no personal memory. `personalReadAllowed` (`core/projects/personal-layer.ts`) adds the
 *   output-reach axis on top.
 * - `persistentGrant` — *only a live owner is offered a lasting approval*: write grants apply only to the live
 *   owner (`writeGrantsApply`), so no other session is offered a button for a grant it cannot use.
 * - `writeGrantsApply` — *recorded write grants open the kernel for writes only for a live owner*; elsewhere they
 *   apply as reads (spec PM-17).
 * - `bypass` — *only a live owner may turn bypass on* (spec PM-14 decision B). `canEnableBypass` checks the
 *   session key's shape on top.
 * - `trustRoot` — *only live owner input is the trust root*: exempt from the injection scan unless the
 *   owner forwarded the message, and the only input allowed to set session context entries that enter the system prompt.
 * - `rollbackReview` — *only a live owner decides on rollback candidates of managed files*: those files are
 *   writable only by the live owner (PM-15, PM-16, PM-25), so only the live owner may decide to put one back.
 * - `projectSchedules` — *only a live owner sees and changes the whole project's scheduled jobs*; any other
 *   session sees its own jobs only, so a group chat or a scheduled run never sees the owner's schedule.
 * - `unattended` — *no one watches the run as it happens* (a deferred instruction): there is no one to ask and no
 *   grant given during the session, so the browser opens only persistently approved sites and never a logged-in
 *   window (PM-11, PM-30); its window is minimized, its pages are paced, its visits are logged as scheduled, and
 *   its conversation line names no channel.
 * - `browser` — *only the owner's sessions open the browser*; a third-party session is refused before any grant
 *   is read (PM-26).
 * - `outsideAccess` — *only the owner's sessions reach outside the project*: they are asked about outside paths,
 *   recorded grants apply, and the shared read zone and their own shared folder are open (PM-17).
 * - `sendFiles` — *only the owner's sessions send the project's files into the conversation* (T-1863): everyone in a
 *   third-party conversation would receive them. The trust clamp hides `send_file` where this is false
 *   (`deriveTrustClampTables`), and the tool refuses by the same column when called past it.
 * - `webAddressesAsked` — *only the live owner is asked about a web address that first appeared after web text was
 *   read* (PM-33). The one column where `true` restricts: a scheduled run cannot read personal data and a third-party
 *   session gets no shell and no personal memory, so the rule is not about them.
 *
 * Every site that used to compare the trust literal reads a column here instead, so why a trust may do something
 * is stated once, by the capability's name.
 *
 * `third-party` is already denied every write tool by `TrustClampPolicy` and gets no shell; its row keeps
 * the boundary consistent. The `Record` key makes a new trust axis a compile error until every column has
 * an answer for it — no axis opens a capability silently.
 */
import type { InputTrust } from "../../contracts/projects/context.js";
import type { SandboxBackend } from "../../contracts/security/sandbox.js";
import { KERNEL_CAPABILITIES, SANDBOX_BACKENDS } from "./kernel-capabilities.js";

export type TrustCapabilities = {
  readonly personalWrite: boolean;
  readonly instructionWrite: boolean;
  readonly shellNetwork: boolean;
  readonly userDataRead: "full" | "narrow";
  readonly personalRead: boolean;
  readonly persistentGrant: boolean;
  readonly writeGrantsApply: boolean;
  readonly bypass: boolean;
  readonly trustRoot: boolean;
  readonly rollbackReview: boolean;
  readonly projectSchedules: boolean;
  readonly unattended: boolean;
  readonly browser: boolean;
  readonly outsideAccess: boolean;
  readonly sendFiles: boolean;
  readonly webAddressesAsked: boolean;
};

export const TRUST_CAPABILITIES: Readonly<Record<InputTrust, TrustCapabilities>> = {
  "live-owner": {
    personalWrite: true,
    instructionWrite: true,
    shellNetwork: true,
    userDataRead: "full",
    personalRead: true,
    persistentGrant: true,
    writeGrantsApply: true,
    bypass: true,
    trustRoot: true,
    rollbackReview: true,
    projectSchedules: true,
    unattended: false,
    browser: true,
    outsideAccess: true,
    sendFiles: true,
    webAddressesAsked: true,
  },
  "deferred-owner": {
    personalWrite: false,
    instructionWrite: false,
    shellNetwork: true,
    userDataRead: "narrow",
    personalRead: false,
    persistentGrant: false,
    writeGrantsApply: false,
    bypass: false,
    trustRoot: false,
    rollbackReview: false,
    projectSchedules: false,
    unattended: true,
    browser: true,
    outsideAccess: true,
    sendFiles: true,
    webAddressesAsked: false,
  },
  "third-party": {
    personalWrite: false,
    instructionWrite: false,
    shellNetwork: false,
    userDataRead: "narrow",
    personalRead: false,
    persistentGrant: false,
    writeGrantsApply: false,
    bypass: false,
    trustRoot: false,
    rollbackReview: false,
    projectSchedules: false,
    unattended: false,
    browser: false,
    outsideAccess: false,
    sendFiles: false,
    webAddressesAsked: false,
  },
};

/**
 * The capabilities of `trust`, read fail-closed. A value outside `InputTrust` can only arrive through an unchecked
 * cast, and the literal comparisons this table replaced refused it; it gets the `third-party` row, which holds none
 * of the live owner's capabilities, so such a value is still refused rather than throwing.
 */
export function trustCapabilities(trust: InputTrust): TrustCapabilities {
  return Object.hasOwn(TRUST_CAPABILITIES, trust) ? TRUST_CAPABILITIES[trust] : TRUST_CAPABILITIES["third-party"];
}

/**
 * The kernel backends on which a narrowed read (`userDataRead: "narrow"`) was measured to hold — the
 * `narrowReadMeasured` column of `KERNEL_CAPABILITIES`, where the measurements are cited. Only there may a narrowed
 * shell reach the network — an unmeasured narrowing could leave a personal file readable, and with the network it
 * could be sent out. A backend added later is closed until its narrowing is measured: a scheduled run's shell there
 * gets no network and nothing tells the model so, which is the side to fail on.
 */
export const NARROW_READ_MEASURED: ReadonlySet<SandboxBackend> = new Set<SandboxBackend>(
  SANDBOX_BACKENDS.filter((backend) => KERNEL_CAPABILITIES[backend].narrowReadMeasured),
);

/**
 * Whether this session's shell reaches the network on `backend` (the kernel wrapping the shell; undefined when
 * none is known). A shell that reads the whole home has nothing narrowed to measure, so the backend does not
 * matter for it; a narrowed one needs a measured backend, and no backend means closed.
 */
export function shellHasNetwork(trust: InputTrust, backend: SandboxBackend | undefined): boolean {
  const capabilities = trustCapabilities(trust);
  if (!capabilities.shellNetwork) return false;
  if (capabilities.userDataRead === "full") return true;
  return backend !== undefined && NARROW_READ_MEASURED.has(backend);
}
