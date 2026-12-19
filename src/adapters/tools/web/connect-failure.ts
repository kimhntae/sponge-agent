/**
 * adapters/tools/web/connect-failure.ts — why a `web_fetch` request never got an answer (pure functions).
 *
 * undici reports every failed connection as `TypeError: fetch failed` and keeps the reason in `cause`. Without the
 * reason the model asked the user to approve the same address in the browser, where it could not open either (T-2009).
 *
 * - **Only the code is read, never the text.** `cause.message` carries addresses, ports and certificate names, and it
 *   would reach the model and the logs. The model gets a fixed sentence per kind plus the host name it asked for, and
 *   the error made here has no `cause`.
 * - **No clue about the inner network.** The SSRF guard refuses an inner address before a socket opens, so these kinds
 *   only ever describe a public address. `SsrfBlockedError` is not one of them and keeps its own sentence.
 * - **A code that is not listed has no kind** — the original error goes on as it was. The undici limits on a slow
 *   answer (`UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`) are left out on purpose: that site did accept the connection.
 */
import { errorCode } from "../../../contracts/errors.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";

export type ConnectFailureKind = "certificate" | "chain" | "refused" | "timeout" | "unreachable" | "closed" | "tls";

const KIND_BY_CODE: ReadonlyMap<string, ConnectFailureKind> = new Map([
  ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate"],
  ["CERT_HAS_EXPIRED", "certificate"],
  ["CERT_NOT_YET_VALID", "certificate"],
  ["CERT_REVOKED", "certificate"],
  ["CERT_REJECTED", "certificate"],
  ["CERT_UNTRUSTED", "certificate"],
  ["CERT_SIGNATURE_FAILURE", "certificate"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "certificate"],
  ["UNABLE_TO_GET_ISSUER_CERT", "certificate"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "chain"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "chain"],
  ["ECONNREFUSED", "refused"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["ETIMEDOUT", "timeout"],
  ["EHOSTUNREACH", "unreachable"],
  ["ENETUNREACH", "unreachable"],
  ["ECONNRESET", "closed"],
  ["UND_ERR_SOCKET", "closed"],
  ["EPROTO", "tls"],
]);

/** OpenSSL's handshake errors, one code per reason (`ERR_SSL_WRONG_VERSION_NUMBER`, …). */
const TLS_CODE_PREFIX = "ERR_SSL_";

/** The notice for an address the browser cannot open either. It never comes together with the block notice. */
export const CONNECT_NOTICE: string = MODEL_COPY.results.connectNotice;

/**
 * What the model is told to do next, per kind. `closed` and `tls` carry no notice: a site may hang up on a client that
 * is not a browser, and then the browser does open it. `chain` — the server's certificates alone did not verify — may
 * open in the browser too, which fetches a missing intermediate certificate by itself (measured on Chrome 158, T-2016),
 * so it is sent there once; its notice keeps the limits the other one states.
 */
const NOTICE_BY_KIND: Readonly<Record<ConnectFailureKind, string | undefined>> = {
  certificate: CONNECT_NOTICE,
  refused: CONNECT_NOTICE,
  timeout: CONNECT_NOTICE,
  unreachable: CONNECT_NOTICE,
  chain: MODEL_COPY.results.connectChainNotice,
  closed: undefined,
  tls: undefined,
};

export class ConnectFailedError extends Error {
  readonly hostname: string;
  readonly kind: ConnectFailureKind;
  constructor(hostname: string, kind: ConnectFailureKind) {
    super(fillTemplate(MODEL_COPY.results.connectFailed[kind], { host: hostname }));
    this.name = "ConnectFailedError";
    this.hostname = hostname;
    this.kind = kind;
  }

  get notice(): string | undefined {
    return NOTICE_BY_KIND[this.kind];
  }
}

/** The kind of a failed connection, read from the code of what undici threw; `undefined` when the code is not listed. */
export function connectFailureKind(error: unknown): ConnectFailureKind | undefined {
  const code = connectFailureCode(error);
  if (code === undefined) return undefined;
  return KIND_BY_CODE.get(code) ?? (code.startsWith(TLS_CODE_PREFIX) ? "tls" : undefined);
}

/** The fixed identifier behind a failed `fetch` (`ECONNREFUSED`, …) — safe to log, unlike the text beside it. */
export function connectFailureCode(error: unknown): string | undefined {
  return error instanceof Error ? errorCode(error.cause) : undefined;
}
