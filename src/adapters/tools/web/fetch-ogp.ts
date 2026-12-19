import { decodeEntities, upToLastTagEnd } from "./fetch-utils.js";

export type OgpMetadata = {
  title?: string;
  description?: string;
  image?: string;
  siteName?: string;
};

const OGP_KEY_MAP: Record<string, keyof OgpMetadata> = {
  "og:title": "title",
  "og:description": "description",
  "og:image": "image",
  "og:site_name": "siteName",
};

function extractMetaTags(html: string): Array<{ property?: string; content?: string }> {
  const tags = upToLastTagEnd(html).match(/<meta\s+[^>]*>/gi) ?? [];
  return tags.map((tag) => {
    const propertyMatch = tag.match(/(?:property|name)=["']([^"']+)["']/i);
    const contentMatch = tag.match(/content=["']([^"']*)["']/i);
    return { property: propertyMatch?.[1], content: contentMatch?.[1] };
  });
}

export function extractOgpMetadata(html: string): OgpMetadata | undefined {
  const ogp: OgpMetadata = {};
  for (const tag of extractMetaTags(html)) {
    if (!tag.property || tag.content === undefined) continue;
    const key = OGP_KEY_MAP[tag.property.toLowerCase()];
    if (!key) continue;
    ogp[key] = decodeEntities(tag.content);
  }
  return Object.keys(ogp).length > 0 ? ogp : undefined;
}
