/**
 * core/skills/builtin-skills.ts
 *
 * What the owner should hear before relying on a bundled skill being off. One place, because every screen that turns
 * skills off (the `/skills off` command in the CLI and Telegram, the picker, setup) must give the same warning.
 */

/**
 * `web_access`: the order in which sponge tries search, fetching and the browser, and where it stops at a blocked
 * site, is written only in the `web-access` skill. The web tools stay, so without it they are used with no such rule.
 */
export type TurnOffCaution = "web_access";

const CAUTIONS: ReadonlyMap<string, TurnOffCaution> = new Map([["web-access", "web_access"]]);

/** The caution for turning off `name`, or `undefined` when there is nothing to warn about. */
export function turnOffCaution(name: string): TurnOffCaution | undefined {
  return CAUTIONS.get(name);
}
