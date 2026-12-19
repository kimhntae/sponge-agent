/**
 * contracts/tools/web-input.ts
 *
 * Input contract of the web tools (`web_search`·`web_fetch`) — the schemas the tools are defined with
 * (`defineTool`) and the parsers their bodies narrow with.
 *
 * `web_search` shows the model only the extra arguments its primary backend supports
 * (`webSearchInputSchemaFor`), while its definition checks a call against the full schema with every extra
 * (`parseWebSearchInput` as the definition's parser). Exposure is documentation: the advertised schema does
 * not refuse an extra it does not list (no `additionalProperties: false`), and the full check still sees its
 * type; which backend actually honors it is decided by the search orchestration.
 */
import { Type, type Static, type TOptional, type TString } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

/** The `web_search` arguments only some backends support. */
export type WebSearchExtraArg = "freshness" | "country" | "search_lang" | "ui_lang";

/** Every extra argument, in the order the full schema lists them. */
export const WEB_SEARCH_EXTRA_FIELDS: Readonly<Record<WebSearchExtraArg, TOptional<TString>>> = {
  freshness: Type.Optional(Type.String({ description: MODEL_COPY.fields.web_search.freshness })),
  country: Type.Optional(Type.String({ description: MODEL_COPY.fields.web_search.country })),
  search_lang: Type.Optional(Type.String({ description: MODEL_COPY.fields.web_search.search_lang })),
  ui_lang: Type.Optional(Type.String({ description: MODEL_COPY.fields.web_search.ui_lang })),
};

/** The fields every backend takes, in the order the model is shown them. */
function baseWebSearchFields() {
  return {
    query: Type.String({ description: MODEL_COPY.fields.web_search.query }),
    count: Type.Optional(Type.Number({ description: MODEL_COPY.fields.web_search.count, minimum: 1, maximum: 10 })),
    allowed_domains: Type.Optional(Type.Array(Type.String(), { description: MODEL_COPY.fields.web_search.allowed_domains })),
    blocked_domains: Type.Optional(Type.Array(Type.String(), { description: MODEL_COPY.fields.web_search.blocked_domains })),
  };
}

/** The `web_search` schema with the base fields plus `extras`, in the order given. */
export function webSearchInputSchemaFor(extras: Iterable<WebSearchExtraArg>) {
  const picked: Partial<Record<WebSearchExtraArg, TOptional<TString>>> = {};
  for (const arg of extras) picked[arg] = WEB_SEARCH_EXTRA_FIELDS[arg];
  return Type.Object({ ...baseWebSearchFields(), ...picked });
}

/** The full `web_search` schema — every extra argument — the body narrows a call with. */
export const WebSearchInputSchema = Type.Object({ ...baseWebSearchFields(), ...WEB_SEARCH_EXTRA_FIELDS });

export type WebSearchInput = Static<typeof WebSearchInputSchema>;

export const parseWebSearchInput = parserFor(WebSearchInputSchema);

export const WebFetchInputSchema = Type.Object({
  url: Type.String({ description: MODEL_COPY.fields.web_fetch.url }),
  extractMode: Type.Optional(
    Type.Union([Type.Literal("markdown"), Type.Literal("text")], {
      description: MODEL_COPY.fields.web_fetch.extractMode,
    }),
  ),
  maxChars: Type.Optional(
    Type.Number({
      description: MODEL_COPY.fields.web_fetch.maxChars,
      minimum: 100,
    }),
  ),
});

export const parseWebFetchInput = parserFor(WebFetchInputSchema);
