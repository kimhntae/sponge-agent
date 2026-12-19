/**
 * contracts/tools/resolve-host.ts
 *
 * The name-resolution port shared by the web tools (`web_fetch`'s guarded fetch) and the project browser's address
 * judgments (`core/security/browser-navigation.ts`). The judgment code only sees this type; the real resolver
 * (system DNS) is an adapter (`adapters/tools/web/fetch-guard.ts` `systemResolveHost`) handed in by assembly, so
 * tests can play a rebinding or failing DNS.
 */

/** Resolves a host name to every address it has. A name that does not resolve rejects. */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;
