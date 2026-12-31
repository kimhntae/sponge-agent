/**
 * entrypoints/sponge/masked-input.ts
 *
 * Reads one secret from the terminal without showing anything, not even its length. The terminal is put in raw mode, so
 * nothing is echoed, and is always put back. `null`: the user stopped (Ctrl+C, Ctrl+D) or the input ended.
 *
 * Raw mode comes on before the prompt is written: a value pasted the moment the prompt shows is never echoed.
 * Limit: what is typed before this runs (while the program is still starting) is echoed by the terminal itself.
 */

export interface MaskedInputStreams {
  readonly input: NodeJS.ReadableStream & { setRawMode(raw: boolean): unknown };
  readonly output: NodeJS.WritableStream;
}

const STOP = /[\u0003\u0004]/;
/** Arrow keys and other keys that send a sequence; none belongs to a value. */
const KEY_SEQUENCE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|O.)/g;

export function readMaskedLine(streams: MaskedInputStreams, prompt: string): Promise<string | null> {
  const { input, output } = streams;
  return new Promise((resolve) => {
    let typed = "";
    const finish = (value: string | null): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      resolve(value);
    };
    const onEnd = (): void => finish(null);
    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString().replace(KEY_SEQUENCE, "");
      const stop = text.search(STOP);
      const enter = text.search(/[\r\n]/);
      if (stop !== -1 && (enter === -1 || stop < enter)) return finish(null);
      for (const char of text) {
        if (char === "\u007f" || char === "\b") typed = typed.slice(0, -1);
        else typed += char;
      }
      // A paste of several lines arrives in one piece. The breaks between them stay, so it is refused as a value.
      if (enter !== -1) finish(typed.replace(/[\r\n]+$/, ""));
    };
    input.setRawMode(true);
    output.write(prompt);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}
