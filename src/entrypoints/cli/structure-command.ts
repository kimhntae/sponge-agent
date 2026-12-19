/**
 * entrypoints/cli/structure-command.ts
 *
 * Turns the text after `/structure` into the RPC to send (spec WM-04). Pure: the parsing is the
 * one `contracts` function both channels use, so `apply 1,3` means the same here as in Telegram,
 * and anything it rejects sends nothing.
 */
import { parseStructureCommand } from "../../contracts/projects/structure-review.js";

export type StructureRequest =
  | {
      readonly method: "structure.show" | "structure.apply" | "structure.reject" | "structure.undo" | "structure.rename";
      readonly params: Record<string, unknown>;
    }
  | { readonly method: undefined };

export function structureRequest(args: string, sessionKey: string): StructureRequest {
  const parsed = parseStructureCommand(args);
  if (!parsed.ok) return { method: undefined };
  const command = parsed.value;
  if (command.kind === "apply") {
    return {
      method: "structure.apply",
      params: command.numbers ? { sessionKey, numbers: [...command.numbers] } : { sessionKey },
    };
  }
  if (command.kind === "rename") {
    return { method: "structure.rename", params: { sessionKey, number: command.number, to: command.to } };
  }
  return { method: `structure.${command.kind}`, params: { sessionKey } };
}
