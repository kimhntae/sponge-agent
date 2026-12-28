/**
 * adapters/providers/_common/picture-stand-in.ts
 *
 * What a debug record of a prompt says in place of a picture: its type and its size in bytes. The bytes themselves are
 * the user's photo and must not be written there.
 */
export function pictureStandIn(mimeType: string, base64: string): string {
  return `[${mimeType} picture, ${String(Buffer.byteLength(base64, "base64"))} bytes]`;
}
