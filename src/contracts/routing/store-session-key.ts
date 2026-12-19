/**
 * The type of a canonical session key: one that went through store normalization, so
 * `normalizeStoreSessionKey` maps it to itself.
 *
 * Only the type lives here, so contracts interfaces can require a canonical key. The values are made in
 * `core/routing/session-key.ts` alone (its three producers), the only place that asserts this brand.
 * A brand, not a struct, so it still assigns to `string` (maps, logs, wire, and persisted files keep the
 * plain string).
 */
declare const storeKeyBrand: unique symbol;

export type StoreSessionKey = string & { readonly [storeKeyBrand]: true };
