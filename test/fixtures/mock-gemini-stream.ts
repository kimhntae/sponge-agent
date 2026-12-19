// The server puts the stop reason on the last chunk's candidate; a stream without one ends as
// `incomplete-stream` (`gemini/stop-reason.ts`), so these fixtures end the way a finished turn does.
export function makeTextStream(chunks: string[], inputTokens = 10, outputTokens = 20) {
  const streamChunks = chunks.map((text, i) => ({
    text: () => text,
    functionCalls: () => undefined,
    ...(i === chunks.length - 1 ? { candidates: [{ finishReason: "STOP" }] } : {}),
  }));
  return {
    stream: (async function* () {
      for (const c of streamChunks) yield c;
    })(),
    response: Promise.resolve({
      usageMetadata: { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens },
    }),
  };
}

export function makeFunctionCallStream(
  calls: Array<{ name: string; args: Record<string, unknown> }>,
  opts?: { parts?: unknown[] },
) {
  return {
    stream: (async function* () {
      yield {
        text: () => "",
        functionCalls: () => calls,
        // Gemini 3.x는 functionCall part에 thoughtSignature를 동반한다. SDK의
        // .functionCalls()·aggregateResponses는 이 필드를 스트립하므로, executor는
        // raw chunk의 candidates[0].content.parts에서만 안전하게 건진다 — 그 경로를 재현.
        candidates: [
          {
            finishReason: "STOP",
            ...(opts?.parts ? { content: { role: "model", parts: opts.parts } } : {}),
          },
        ],
      };
    })(),
    response: Promise.resolve({
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 },
    }),
  };
}
