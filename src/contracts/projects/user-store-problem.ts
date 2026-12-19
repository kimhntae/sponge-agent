/**
 * contracts/projects/user-store-problem.ts
 *
 * What a store of the user's own data reports when its file is found broken or cannot be read (T-1318).
 * The stores are the ones `core/config/data-layout.ts` marks `holdsUserData: true` that had no owner notice
 * of their own: rollback candidates, the conversation list and the structure review files. They all follow
 * the rule the schedule file (T-1298) and the missed-notification inbox (T-1317) follow — a broken file is
 * reported once, when it is moved aside; an unreadable one — or a broken one that could not be moved aside —
 * each time it is met (the receiver tells the owner once per gateway start). One shape for all of them, so the rule hangs on the mark, not on each store.
 * Entries a file that otherwise reads cannot use (`rejected`, T-1345) stay in that file (T-1627) and are reported
 * once per gateway start — the rule the schedule file's rejected entries follow.
 */

/** Which store the file belongs to — the owner notice names it. */
export type UserStore = "rollbackCandidates" | "conversationList" | "structureReview";

export type UserStoreProblem =
  | {
      readonly store: UserStore;
      /**
       * `corrupt`: moved aside to `path`. `unreadable`: `path` is the file itself, left where it is.
       * `quarantine_failed` (T-1344): `path` is the file itself — broken, but it could not be moved aside, so it was
       * left where it is and nothing is written over it until it is fixed. Like `unreadable` it is met again each time.
       */
      readonly kind: "corrupt" | "unreadable" | "quarantine_failed";
      readonly projectId: string;
      readonly path: string;
    }
  | {
      /** Only the conversation list leaves single entries out; the other stores are read whole or not at all. */
      readonly store: "conversationList";
      /** `count` entries did not fit the schema: not used, but kept in the file, which is `path`. */
      readonly kind: "rejected";
      readonly projectId: string;
      readonly path: string;
      readonly count: number;
    };

export type UserStoreProblemListener = (problem: UserStoreProblem) => void;
