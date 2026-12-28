type Call = { name: string; args: Record<string, unknown> };

/** The SDK's stream: the server's chunks as they came, one after another. */
export async function* geminiStream(...chunks: object[]) {
  yield* chunks;
}

/** One chunk of the model's turn. A `finish` puts the stop reason on it, as the server does on the last chunk. */
export function geminiChunk(parts: object[], finish?: string, usageMetadata?: Record<string, number>) {
  return {
    candidates: [{ content: { role: "model", parts }, ...(finish !== undefined ? { finishReason: finish } : {}) }],
    ...(usageMetadata ? { usageMetadata } : {}),
  };
}

export const callParts = (calls: readonly Call[]) => calls.map(({ name, args }) => ({ functionCall: { name, args } }));

// A stream without a stop reason ends as `incomplete-stream` (`gemini/stop-reason.ts`), so these fixtures end the way
// a finished turn does.
export function makeTextStream(chunks: string[], inputTokens = 10, outputTokens = 20) {
  return geminiStream(
    ...chunks.map((text, i) =>
      i === chunks.length - 1
        ? geminiChunk([{ text }], "STOP", { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens })
        : geminiChunk([{ text }]),
    ),
  );
}

/** `parts` replaces the plain call parts, for a call that carries more (a `thoughtSignature`). */
export function makeFunctionCallStream(calls: readonly Call[], opts?: { parts?: object[] }) {
  return geminiStream(geminiChunk(opts?.parts ?? callParts(calls), "STOP", { promptTokenCount: 5, candidatesTokenCount: 5 }));
}
