/**
 * 문구 카탈로그(`src/contracts/copy/<locale>/<ns>.json`) 검사 — 폴더를 받아 위반 목록을 돌려준다.
 *
 * 컴파일러는 `Catalog = typeof ko` 로 **빠진** 키·네임스페이스만 잡는다. 여기서는 그 밖을 본다:
 * 언어 폴더가 레지스트리와 같은가 · 네임스페이스 파일이 언어마다 같은가 · 기준 언어(ko)에 없는 여분 키 ·
 * 같은 키의 자리표시 이름 집합 · 빈 값 · 한국어가 아닌 언어의 한글.
 *
 * 복수형 잎(`{ "one": …, "other": … }` — CLDR 범주만 키로 가진 객체)은 하나의 잎으로 본다. 언어마다 범주가 달라도
 * 되고(ko 는 `other` 만) — 다만 그 언어의 `Intl.PluralRules` 범주와 정확히 같아야 한다 — 자리표시는 범주 전체의 합집합으로 비교한다. 문자열 배열(입력 인식 단어 목록)은 언어마다
 * 길이가 달라도 되는 잎이다.
 */
import fs from "node:fs";
import path from "node:path";
import { PLURAL_CATEGORIES } from "../../src/core/text/plural.js";
import { templatePlaceholders } from "../../src/core/text/template.js";

export const HANGUL = /[가-힣]/;

export interface CatalogLeaf {
  readonly texts: readonly string[];
  readonly placeholders: readonly string[];
  readonly kind: "text" | "plural" | "list";
  /** CLDR categories a plural leaf defines; empty for other leaves. */
  readonly categories: readonly string[];
}

export interface CatalogGateOptions {
  /** Expected locale folders, the registry's `LOCALE_CODES`. */
  readonly locales: readonly string[];
  /** The reference shape (the source language). */
  readonly reference: string;
  /** `<ns>.<key path>` of leaves allowed to be empty. */
  readonly mayBeEmpty: RegExp;
}

const isPluralNode = (value: Record<string, unknown>): boolean => {
  const keys = Object.keys(value);
  return (
    keys.includes("other") &&
    keys.every((key) => (PLURAL_CATEGORIES as readonly string[]).includes(key)) &&
    Object.values(value).every((form) => typeof form === "string")
  );
};

/** JSON 하나를 `키 경로 → 잎` 으로 편다. 문자열·복수형·문자열 배열이 아닌 값은 그 자체로 위반이다. */
export function flattenCatalog(node: unknown, problems: string[], at = ""): Map<string, CatalogLeaf> {
  const out = new Map<string, CatalogLeaf>();
  const leaf = (texts: string[], kind: CatalogLeaf["kind"], categories: string[] = []): CatalogLeaf => ({
    texts,
    kind,
    categories,
    placeholders: [...new Set(texts.flatMap((text) => templatePlaceholders(text)))].sort(),
  });
  if (typeof node === "string") {
    out.set(at, leaf([node], "text"));
  } else if (Array.isArray(node)) {
    if (node.every((item) => typeof item === "string")) out.set(at, leaf(node, "list"));
    else problems.push(`${at}: 문자열이 아닌 배열 원소`);
  } else if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (isPluralNode(record)) {
      out.set(
        at,
        leaf(Object.values(record).filter((form): form is string => typeof form === "string"), "plural", Object.keys(record).sort()),
      );
    } else {
      for (const [key, value] of Object.entries(record)) {
        for (const [p, l] of flattenCatalog(value, problems, at ? `${at}.${key}` : key)) out.set(p, l);
      }
    }
  } else {
    problems.push(`${at}: 문구가 아닌 값 (${typeof node})`);
  }
  return out;
}

const dirs = (root: string): string[] =>
  fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const namespaces = (dir: string): string[] =>
  fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)).sort();

export function catalogViolations(root: string, options: CatalogGateOptions): string[] {
  const violations: string[] = [];
  const found = dirs(root);
  const expected = [...options.locales].sort();
  if (JSON.stringify(found) !== JSON.stringify(expected)) {
    violations.push(`언어 폴더 ${JSON.stringify(found)} ≠ 레지스트리 ${JSON.stringify(expected)}`);
  }
  const reference = namespaces(path.join(root, options.reference));
  const read = (locale: string, ns: string): Map<string, CatalogLeaf> => {
    const problems: string[] = [];
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, locale, `${ns}.json`), "utf8"));
    const flat = flattenCatalog(parsed, problems);
    for (const problem of problems) violations.push(`${locale}/${ns}: ${problem}`);
    return flat;
  };

  for (const locale of found) {
    const own = namespaces(path.join(root, locale));
    for (const ns of reference.filter((name) => !own.includes(name))) violations.push(`${locale}: 네임스페이스 없음 ${ns}`);
    for (const ns of own.filter((name) => !reference.includes(name))) violations.push(`${locale}: 여분 네임스페이스 ${ns}`);
  }

  for (const ns of reference) {
    const base = read(options.reference, ns);
    for (const locale of found) {
      if (!namespaces(path.join(root, locale)).includes(ns)) continue;
      const leaves = locale === options.reference ? base : read(locale, ns);
      for (const key of leaves.keys()) if (!base.has(key)) violations.push(`${locale}/${ns}: 여분 키 ${key}`);
      for (const key of base.keys()) if (!leaves.has(key)) violations.push(`${locale}/${ns}: 키 없음 ${key}`);
      for (const [key, leaf] of leaves) {
        const ref = base.get(key);
        if (ref && leaf.kind !== "list" && JSON.stringify(ref.placeholders) !== JSON.stringify(leaf.placeholders)) {
          violations.push(`${locale}/${ns}: 자리표시 불일치 ${key} ${JSON.stringify(leaf.placeholders)} ≠ ${JSON.stringify(ref.placeholders)}`);
        }
        if (!options.mayBeEmpty.test(`${ns}.${key}`) && (leaf.texts.length === 0 || leaf.texts.some((text) => text.trim() === ""))) {
          violations.push(`${locale}/${ns}: 빈 값 ${key}`);
        }
        if (leaf.kind === "plural") {
          // Each language spells exactly the categories its own plural rules use (en: one/other, ko: other).
          const wanted = [...new Intl.PluralRules(locale).resolvedOptions().pluralCategories].sort();
          if (JSON.stringify(wanted) !== JSON.stringify(leaf.categories)) {
            violations.push(`${locale}/${ns}: 복수 범주 ${key} ${JSON.stringify(leaf.categories)} ≠ ${JSON.stringify(wanted)}`);
          }
        }
        if (locale !== "ko" && leaf.texts.some((text) => HANGUL.test(text))) violations.push(`${locale}/${ns}: 한글 ${key}`);
      }
    }
  }
  return violations;
}
