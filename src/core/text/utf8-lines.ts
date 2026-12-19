/**
 * core/text/utf8-lines.ts — Turns the byte chunks of a child process's output into lines. Pure.
 *
 * A chunk ends at any byte, also inside a character. Decoding each chunk on its own turns both halves of such a
 * character into U+FFFD, and nothing notices: the JSON around it still parses (T-2106). So the bytes of an unfinished
 * character wait here for the next chunk.
 *
 * Every reader of `claude`'s line output goes through this one class, so the rule for a cut character and for a last
 * line without a newline cannot differ between them. Whether that last line counts is the caller's to decide: it
 * knows how the process ended.
 */
import { StringDecoder } from "node:string_decoder";

export class Utf8Lines {
  private readonly decoder = new StringDecoder("utf8");
  private unfinished = "";

  /** The lines this chunk completed, without their newline. Blank lines are kept. */
  push(chunk: Buffer): string[] {
    const lines = (this.unfinished + this.decoder.write(chunk)).split("\n");
    this.unfinished = lines.pop() ?? "";
    return lines;
  }

  /**
   * What is left after the last newline, or an empty string. A character the stream really cut off shows as U+FFFD
   * rather than disappearing. The text is handed out once.
   */
  end(): string {
    const rest = this.unfinished + this.decoder.end();
    this.unfinished = "";
    return rest;
  }
}
