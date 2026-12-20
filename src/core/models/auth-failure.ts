/**
 * core/models/auth-failure.ts
 *
 * What a run that ended on an `auth` failure asks the user to fix, by how the failed model's provider is switched on
 * (T-2119). The sentences are the caller's (`app/agent/runtime-text.ts`); this only picks which one is true, so that
 * nobody is told to enter a key setup has no field for.
 */
import { findProviderDescriptor, isLocalModelServer } from "../../contracts/providers/descriptor.js";
import { normalizeModelRef } from "./model-ref.js";

export type AuthFailure =
  /** An API key: entered again in `sponge setup`. */
  | { readonly kind: "key"; readonly provider: string }
  /** The `claude` CLI's own login: no key in sponge. */
  | { readonly kind: "login"; readonly provider: string }
  /** A local model server that asks for authentication, which sponge has no setting for. */
  | { readonly kind: "server"; readonly provider: string }
  /** A model name that tells no provider: nothing to name. */
  | { readonly kind: "unknown" };

/** The fix for an `auth` failure of this model. `provider` is the display name. */
export function authFailureOf(model: string): AuthFailure {
  const descriptor = findProviderDescriptor(normalizeModelRef(model).provider);
  if (descriptor === undefined) return { kind: "unknown" };
  const provider = descriptor.displayName;
  if (descriptor.keyEnvName !== null) return { kind: "key", provider };
  return { kind: isLocalModelServer(descriptor) ? "server" : "login", provider };
}
