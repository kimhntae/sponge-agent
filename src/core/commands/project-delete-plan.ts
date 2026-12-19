/**
 * core/commands/project-delete-plan.ts
 *
 * What `/project delete [<name>]` does next, the same on every channel: without a name the owner picks among
 * the deletable projects; a name that can be deleted is confirmed first; anything else goes to the service
 * unconfirmed, which refuses it and words the refusal. A channel that cannot ask (no buttons, no picker) hands
 * every request to the service at once, as confirmed — the typed command is the decision. The rows may be old by
 * the time the service is asked, so the service, not the row read here, keeps an unconfirmed request from
 * deleting (T-2058). Channels only show the result — the wording and its order stay theirs.
 * It lives in core, not app: the Telegram owner commands are an adapter and must be able to call it.
 */

/** One row of the project listing, as far as the delete decision reads it. */
export type ProjectDeleteRow = { readonly name: string; readonly deletable: boolean };

export type ProjectDeletePlan<R extends ProjectDeleteRow> =
  /** Show the deletable rows to pick from (possibly none — the channel says so). */
  | { readonly kind: "pick"; readonly candidates: readonly R[] }
  /** Ask yes/no before deleting `name`. */
  | { readonly kind: "confirm"; readonly name: string }
  /** Hand the request to the service as it is (`name` undefined: the service's usage answer). */
  | { readonly kind: "done"; readonly name: string | undefined };

export type ProjectDeleteRequest<R extends ProjectDeleteRow> = {
  readonly name: string | undefined;
  /** Whether this channel can ask (buttons or a picker). */
  readonly interactive: boolean;
  /** The listing, read only when `interactive`; undefined when its rows could not be read. */
  readonly rows: readonly R[] | undefined;
};

export function planProjectDelete<R extends ProjectDeleteRow>(request: ProjectDeleteRequest<R>): ProjectDeletePlan<R> {
  const { name, interactive, rows } = request;
  if (!interactive) return { kind: "done", name };
  if (name === undefined) return { kind: "pick", candidates: (rows ?? []).filter((row) => row.deletable) };
  // Rows that cannot be read: ask anyway rather than delete unasked — the service still refuses what cannot go.
  if (rows === undefined || rows.find((row) => row.name === name)?.deletable === true) return { kind: "confirm", name };
  return { kind: "done", name };
}
