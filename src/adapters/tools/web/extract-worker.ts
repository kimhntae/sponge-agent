/**
 * The child process `page-extractor.ts` starts for one page: says it is ready once the DOM libraries are loaded,
 * converts the page it is then given, answers with the result and is done.
 */
import { domLibraries, extractHtml } from "./fetch-utils.js";
import type { ExtractJob, WorkerAnswer } from "./page-extractor.js";

const send = process.send?.bind(process);
if (send === undefined) throw new Error("extract-worker runs only as a child process with a channel to its parent");
const answer = (message: WorkerAnswer): void => {
  send(message);
};

process.once("message", (job: ExtractJob) => {
  // A rejection here ends the process with an error, which the other side reads as a failed extraction.
  void extractHtml(job).then((extraction) => answer({ extraction: { ...extraction, text: extraction.text.slice(0, job.keepChars) } }));
});
// The parent is gone: nobody will read the answer.
process.once("disconnect", () => process.exit(0));
await domLibraries();
answer("ready");
