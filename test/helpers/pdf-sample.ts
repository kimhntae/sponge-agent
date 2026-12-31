/** 시험용 PDF 를 코드로 만든다 (T-2397) — 쪽마다 크기·그리기 명령·화소를 준다. */
import { Buffer } from "node:buffer";

export type SamplePage = {
  readonly width?: number;
  readonly height?: number;
  /** 쪽의 그리기 명령. */
  readonly content?: string;
  /** 쪽 전체를 덮는 RGB 화소. */
  readonly pixels?: { readonly width: number; readonly height: number; readonly rgb: Buffer };
  /** 쪽 객체를 이 글로 바꾼다 — 깨진 쪽. */
  readonly raw?: string;
};

/** 왼쪽 위에 쓰는 글 한 줄. 라틴 글자만. */
export const textLine = (text: string, y = 700): string => `BT /F1 24 Tf 40 ${String(y)} Td (${text}) Tj ET`;
/** 폰트가 파일에 들어 있지 않은 한글 한 줄. */
export const koreanLine = (text: string): string =>
  `BT /F2 24 Tf 40 600 Td <${[...text].map((char) => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")}> Tj ET`;
/** 그리는 데 아주 오래 걸리는 쪽(글 한 줄은 있다). */
export const heavyContent = (text: string, lines = 200_000): string =>
  [textLine(text), ...Array.from({ length: lines }, (_, i) => `q 0 0 m ${String(i % 595)} 842 l 595 ${String(i % 842)} l S Q`)].join("\n");

/** 어떤 암호로도 열리지 않는 암호 사전. */
export const LOCKED = `/Encrypt<</Filter/Standard/V 1/R 2/O<${"11".repeat(32)}>/U<${"22".repeat(32)}>/P -4>>/ID[<00><00>]`;
export const UNKNOWN_ENCRYPTION = "/Encrypt<</Filter/NoSuchHandler/V 9/R 9>>/ID[<00><00>]";

/** `binary: false` 면 NUL 이 하나도 없는, 글자로만 된 파일. */
export function pdfSample(pages: readonly SamplePage[], options: { readonly binary?: boolean; readonly trailer?: string } = {}): Buffer {
  const latin = (text: string): Buffer => Buffer.from(text, "latin1");
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => objects.push(typeof body === "string" ? latin(body) : body);
  add("<</Type/Catalog/Pages 2 0 R>>");
  add("");
  const font = add("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  const cid = add(
    "<</Type/Font/Subtype/CIDFontType0/BaseFont/HYSMyeongJo-Medium/CIDSystemInfo<</Registry(Adobe)/Ordering(Korea1)/Supplement 1>>/DW 1000>>",
  );
  const korean = add(`<</Type/Font/Subtype/Type0/BaseFont/HYSMyeongJo-Medium/Encoding/UniKS-UCS2-H/DescendantFonts[${String(cid)} 0 R]>>`);
  const kids = pages.map(({ width = 595, height = 842, content = "", pixels, raw }) => {
    if (raw !== undefined) return add(raw);
    let resources = `/Font<</F1 ${String(font)} 0 R/F2 ${String(korean)} 0 R>>`;
    let drawing = content;
    if (pixels !== undefined) {
      const head = `<</Type/XObject/Subtype/Image/Width ${String(pixels.width)}/Height ${String(pixels.height)}/ColorSpace/DeviceRGB/BitsPerComponent 8/Length ${String(pixels.rgb.length)}>>stream\n`;
      const image = add(Buffer.concat([latin(head), pixels.rgb, latin("\nendstream")]));
      resources += `/XObject<</I ${String(image)} 0 R>>`;
      drawing += `\nq ${String(width)} 0 0 ${String(height)} 0 0 cm /I Do Q`;
    }
    const stream = add(`<</Length ${String(drawing.length)}>>stream\n${drawing}\nendstream`);
    return add(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(width)} ${String(height)}]/Resources<<${resources}>>/Contents ${String(stream)} 0 R>>`,
    );
  });
  objects[1] = latin(`<</Type/Pages/Kids[${kids.map((kid) => `${String(kid)} 0 R`).join(" ")}]/Count ${String(kids.length)}>>`);

  const parts = [latin(options.binary === false ? "%PDF-1.4\n" : "%PDF-1.4\n%\xff\xff\0\n")];
  let offset = parts[0]!.length;
  const offsets = objects.map((body, i) => {
    const at = offset;
    const whole = Buffer.concat([latin(`${String(i + 1)} 0 obj\n`), body, latin("\nendobj\n")]);
    offset += whole.length;
    parts.push(whole);
    return at;
  });
  const size = String(objects.length + 1);
  const rows = offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(latin(`xref\n0 ${size}\n0000000000 65535 f \n${rows}trailer<</Size ${size}/Root 1 0 R${options.trailer ?? ""}>>\nstartxref\n${String(offset)}\n%%EOF`));
  return Buffer.concat(parts);
}

/** 쪽마다 글 한 줄 `page N`. */
export const pagedSample = (count: number, options?: Parameters<typeof pdfSample>[1]): Buffer =>
  pdfSample(Array.from({ length: count }, (_, i) => ({ content: textLine(`page ${String(i + 1)}`) })), options);
