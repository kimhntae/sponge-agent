/**
 * core/config/merge-patch.ts
 *
 * RFC 7396 JSON Merge Patch for `config.patch`. A patch value that is a plain object merges into the target
 * recursively (a non-object target counts as `{}`), arrays and primitives replace the target value whole, and
 * `null` deletes the key. A patch that names one nested field therefore leaves its siblings alone — the shallow
 * top-level merge this replaces dropped `agents.list` whenever a client sent only `{ agents: { defaults } }`.
 *
 * Pure: the inputs are never mutated and every object on a patched path is a fresh copy. Keys are written with
 * `defineProperty` because the patch is external input: a plain assignment of a `"__proto__"` key would swap the
 * result's prototype instead of storing the key, while a defined own property stays an ordinary key (the same
 * outcome the old object-spread merge had).
 */
import { isRecord } from "../../contracts/parse.js";

export function applyMergePatch(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) defineKey(result, key, value);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else if (isRecord(value)) {
      const current = Object.hasOwn(result, key) ? result[key] : undefined;
      defineKey(result, key, applyMergePatch(isRecord(current) ? current : {}, value));
    } else {
      defineKey(result, key, value);
    }
  }
  return result;
}

function defineKey(object: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}
