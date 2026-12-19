/**
 * adapters/tools/browser/page-image-results.ts
 *
 * What `browser_screenshot` says next to the pictures of a page's images (T-1987): which images the pictures show, and
 * for every image that has none, how many and why — an image the model did not see must not go unnoticed.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { IMAGE_MIN_HEIGHT, IMAGE_MIN_WIDTH, shortLabels } from "../../../core/browser/image-sheet.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { ChosenImages, ImageMiss, ImageSheets, MissedImages } from "./page-images.js";

const COPY = MODEL_COPY.results.browser;
const MISSES: readonly ImageMiss[] = ["hidden", "loading", "covered", "moving", "changed", "unknown", "budget"];

export function sheetsText(result: ImageSheets): string {
  const { counts } = result;
  return [
    heading(result),
    ...(result.next !== undefined ? [fillTemplate(COPY.imagesMore, { next: result.next })] : []),
    ...missedLines(result.missed),
    ...(counts.noRoom > 0 ? [fillTemplate(COPY.imagesNoRoom, { count: counts.noRoom })] : []),
    ...(counts.small > 0 ? [fillTemplate(COPY.imagesSmall, { count: counts.small, width: IMAGE_MIN_WIDTH, height: IMAGE_MIN_HEIGHT })] : []),
    ...(result.stoppedAt !== undefined ? [fillTemplate(COPY.imagesStopped, { y: result.stoppedAt })] : []),
    COPY.imagesOnly,
  ].join("\n");
}

export function chosenText(result: ChosenImages): string {
  const labels = result.pictures.map((picture) => picture.label);
  return [
    labels.length > 0 ? fillTemplate(COPY.imagesPicked, { labels: labels.join(", ") }) : COPY.imagesPickedNone,
    ...missedLines(result.missed),
  ].join("\n");
}

function heading(result: ImageSheets): string {
  if (result.undrawn !== undefined) {
    const list = result.images.map((image) => fillTemplate(COPY.imageListed, image)).join(", ");
    return fillTemplate(COPY.imageSheetsUndrawn, { detail: result.undrawn, list });
  }
  return result.sheets.length > 0 ? fillTemplate(COPY.imageSheets, { count: result.sheets.length }) : COPY.imageSheetsEmpty;
}

function missedLines(missed: MissedImages): string[] {
  return MISSES.flatMap((reason) => {
    const labels = missed.get(reason);
    return labels ? [fillTemplate(COPY.imagesMissed[reason], { count: labels.length, labels: shortLabels(labels) })] : [];
  });
}
