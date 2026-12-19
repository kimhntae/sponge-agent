/**
 * core/text/json-syntax-error.ts — Where a text stops being JSON, and the one sentence that says so. Pure.
 *
 * `JSON.parse` does not always say where it failed: some of V8's messages carry no position, and quote a
 * fragment of the source instead. The wording also differs between Node versions. So the position is found
 * here by reading the text against the same grammar (RFC 8259, exactly what `JSON.parse` accepts), and the
 * parser's message is not needed. Only numbers come out, so no part of the source can travel with them:
 * config and state files hold keys, conversations and instructions, so whatever reports a broken one (logs,
 * refusal reasons, screens) words it through `describeJsonSyntaxPosition`.
 *
 * The offset is in UTF-16 units: the first character that cannot continue a JSON text, or the length of
 * the text when it ends too early.
 *
 * Open containers are kept on an explicit stack, so nesting depth is limited by memory, not by the call
 * stack: diagnosing a broken file must not throw.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "./template.js";

/** Where a text stops being JSON, as a person counts it: line and column, both from 1. */
export type JsonSyntaxPosition = { readonly line: number; readonly column: number };

/** A token read from `from`: the offset after it when it is well formed, else the offset where it fails. */
type Scan = { readonly ok: boolean; readonly at: number };

/** The container being read, innermost last. */
type Container = "object" | "array";

/** What the next non-blank character has to be. `*-first` also allows closing the still empty container. */
type Expect = "value" | "value-first" | "key" | "key-first" | "colon" | "separator";

const ESCAPABLE = '"\\/bfnrt';
const LITERALS = ["true", "false", "null"] as const;

function isBlank(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function isDigit(char: string): boolean {
  return char >= "0" && char <= "9";
}

function isHexDigit(char: string): boolean {
  return isDigit(char) || (char >= "a" && char <= "f") || (char >= "A" && char <= "F");
}

/** A string starting at its opening quote. */
function scanString(text: string, from: number): Scan {
  let at = from + 1;
  while (at < text.length) {
    const char = text.charAt(at);
    if (char === '"') return { ok: true, at: at + 1 };
    // Control characters below U+0020 have to be escaped.
    if (char < " ") return { ok: false, at };
    if (char !== "\\") {
      at += 1;
      continue;
    }
    const escaped = text.charAt(at + 1);
    if (escaped === "u") {
      for (let digit = at + 2; digit < at + 6; digit += 1) {
        if (!isHexDigit(text.charAt(digit))) return { ok: false, at: digit };
      }
      at += 6;
    } else if (escaped !== "" && ESCAPABLE.includes(escaped)) {
      at += 2;
    } else {
      return { ok: false, at: at + 1 };
    }
  }
  return { ok: false, at: text.length };
}

/** One or more digits. */
function scanDigits(text: string, from: number): Scan {
  let at = from;
  while (isDigit(text.charAt(at))) at += 1;
  return { ok: at > from, at };
}

/** A number starting at `-` or a digit. A leading zero ends the integer part. */
function scanNumber(text: string, from: number): Scan {
  const start = text.charAt(from) === "-" ? from + 1 : from;
  let scan: Scan = text.charAt(start) === "0" ? { ok: true, at: start + 1 } : scanDigits(text, start);
  if (scan.ok && text.charAt(scan.at) === ".") scan = scanDigits(text, scan.at + 1);
  if (scan.ok && (text.charAt(scan.at) === "e" || text.charAt(scan.at) === "E")) {
    const sign = text.charAt(scan.at + 1);
    scan = scanDigits(text, scan.at + (sign === "+" || sign === "-" ? 2 : 1));
  }
  return scan;
}

function scanLiteral(text: string, from: number, literal: string): Scan {
  for (let index = 0; index < literal.length; index += 1) {
    if (text.charAt(from + index) !== literal.charAt(index)) return { ok: false, at: from + index };
  }
  return { ok: true, at: from + literal.length };
}

/** A string, number or literal — a value that opens no container. */
function scanScalar(text: string, from: number): Scan {
  const char = text.charAt(from);
  if (char === '"') return scanString(text, from);
  if (char === "-" || isDigit(char)) return scanNumber(text, from);
  const literal = LITERALS.find((candidate) => candidate.charAt(0) === char);
  return literal === undefined ? { ok: false, at: from } : scanLiteral(text, from, literal);
}

/** The offset where `text` stops being JSON, or `undefined` when all of it is one JSON value. */
export function findJsonSyntaxError(text: string): number | undefined {
  const open: Container[] = [];
  let expect: Expect = "value";
  let at = 0;
  for (;;) {
    while (isBlank(text.charAt(at))) at += 1;
    const char = text.charAt(at);
    const inside = open[open.length - 1];

    // The document is complete: only blanks may follow.
    if (expect === "separator" && inside === undefined) return at < text.length ? at : undefined;

    const closer = inside === "object" ? "}" : "]";
    const mayClose = expect === "separator" || expect === "value-first" || expect === "key-first";
    if (inside !== undefined && mayClose && char === closer) {
      open.pop();
      expect = "separator";
      at += 1;
      continue;
    }

    switch (expect) {
      case "separator":
        if (char !== ",") return at;
        expect = inside === "object" ? "key" : "value";
        at += 1;
        break;
      case "colon":
        if (char !== ":") return at;
        expect = "value";
        at += 1;
        break;
      case "key":
      case "key-first": {
        if (char !== '"') return at;
        const key = scanString(text, at);
        if (!key.ok) return key.at;
        expect = "colon";
        at = key.at;
        break;
      }
      case "value":
      case "value-first": {
        if (char === "{" || char === "[") {
          open.push(char === "{" ? "object" : "array");
          expect = char === "{" ? "key-first" : "value-first";
          at += 1;
          break;
        }
        const scalar = scanScalar(text, at);
        if (!scalar.ok) return scalar.at;
        expect = "separator";
        at = scalar.at;
        break;
      }
    }
  }
}

/** `findJsonSyntaxError` as line and column; `undefined` when all of `text` is one JSON value. */
export function findJsonSyntaxPosition(text: string): JsonSyntaxPosition | undefined {
  const offset = findJsonSyntaxError(text);
  if (offset === undefined) return undefined;
  const before = text.slice(0, offset);
  return { line: before.split("\n").length, column: before.length - before.lastIndexOf("\n") };
}

/**
 * A JSON syntax error in a display language. The position is named only when both numbers are known. Logs and
 * fixed English reasons pass `"en"`.
 */
export function describeJsonSyntaxPosition(position: Partial<JsonSyntaxPosition> | undefined, locale: Locale): string {
  const text = CATALOGS[locale].configFile.reason;
  if (position?.line === undefined || position.column === undefined) return text.syntax;
  return fillTemplate(text.syntaxAt, { line: String(position.line), column: String(position.column) });
}
