import { useStdout } from "ink";

/**
 * The stream Ink draws on, with the terminal fields the screens read.
 *
 * Ink 8 types `useStdout().stdout` as a plain `NodeJS.WritableStream`, while Ink 7 handed out the tty `WriteStream`
 * with its size and colour depth. At run time it is still the stream passed to `render()` (the process's stdout
 * outside tests), so the fields stay optional here: a stream without them falls back to the callers' defaults.
 */
export type TerminalStdout = NodeJS.WritableStream &
  Partial<Pick<NodeJS.WriteStream, "columns" | "rows" | "isTTY" | "getColorDepth">>;

export function useTerminalStdout(): TerminalStdout {
  const { stdout } = useStdout();
  return stdout;
}
