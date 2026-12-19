/**
 * Setup confirmation: saves the settings, then applies the run mode. This is where the order and the
 * "exactly once" guarantee are enforced. If the save fails, nothing is applied. If applying fails,
 * the saved settings are left untouched.
 */
export type ConfirmResult<Outcome> =
  | { readonly status: "applied"; readonly outcome: Outcome }
  | { readonly status: "save-failed"; readonly error: string }
  /** Confirmation is already in progress or finished (repeated Enter presses). */
  | { readonly status: "ignored" };

export interface ConfirmDeps<Outcome> {
  readonly save: () => Promise<void>;
  /** Words a thrown error from `save` as the text shown to the user. */
  readonly onSaveError: (error: unknown) => string;
  /** Called after the save finishes, just before applying starts. */
  readonly onSaved?: () => void;
  readonly apply: () => Promise<Outcome>;
  /** Maps a thrown error from `apply` to a failure outcome. */
  readonly onApplyError: (error: unknown) => Outcome;
}

export function createConfirm<Outcome>(deps: ConfirmDeps<Outcome>): () => Promise<ConfirmResult<Outcome>> {
  let started = false;
  return async () => {
    if (started) return { status: "ignored" };
    started = true;
    try {
      await deps.save();
    } catch (error) {
      // A failed save can be retried by going back.
      started = false;
      return { status: "save-failed", error: deps.onSaveError(error) };
    }
    deps.onSaved?.();
    try {
      return { status: "applied", outcome: await deps.apply() };
    } catch (error) {
      return { status: "applied", outcome: deps.onApplyError(error) };
    }
  };
}
