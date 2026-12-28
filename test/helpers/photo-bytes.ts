/** 사진으로 알아보는 가장 작은 바이트 — 머리 글자 뒤에 `tag` 를 붙여 장마다 다르게, 필요하면 `size` 까지 채운다 (T-2229). */
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const filled = (start: Buffer, tag: string, size?: number): Buffer => {
  const head = Buffer.concat([start, Buffer.from(tag)]);
  return size === undefined ? head : Buffer.concat([head, Buffer.alloc(size - head.length)]);
};
export const jpeg = (tag: string, size?: number): Buffer => filled(JPEG_START, tag, size);
export const png = (tag: string, size?: number): Buffer => filled(PNG_START, tag, size);
