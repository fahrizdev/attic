import { fetchSSE } from "../streamMonitor.ts";
import {
  ProviderError,
  continuationMessages,
  type ChatRequest,
  type Provider,
  type StreamOptions,
} from "../types.ts";

/**
 * Real Gemini adapter (Generative Language API, SSE). DISABLED unless explicitly
 * enabled in index.ts (ATTIC_ALLOW_REAL=1). NOT exercised by the test suite.
 */
export class GeminiProvider implements Provider {
  name = "gemini";
  constructor(
    private apiKey: string,
    public model: string,
  ) {}

  async *stream(req: ChatRequest, { signal, continuation, onUsage }: StreamOptions) {
    const messages = continuation ? continuationMessages(req, continuation) : req.messages;
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const body = {
      ...(system && { systemInstruction: { parts: [{ text: system }] } }),
      contents: messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
      generationConfig: {
        ...(req.max_tokens && { maxOutputTokens: req.max_tokens }),
        ...(req.temperature !== undefined && { temperature: req.temperature }),
      },
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:streamGenerateContent?alt=sse`;
    let finished = false;
    let truncated = false;
    for await (const data of fetchSSE(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify(body),
      },
      signal,
    )) {
      const evt = JSON.parse(data);
      const um = evt.usageMetadata;
      if (um && typeof um.promptTokenCount === "number") {
        // Gemini bills thinking tokens as output but reports them separately from candidatesTokenCount.
        const thoughts = typeof um.thoughtsTokenCount === "number" ? um.thoughtsTokenCount : 0;
        onUsage?.({
          inputTokens: um.promptTokenCount,
          outputTokens: (um.candidatesTokenCount ?? 0) + thoughts,
          ...(typeof um.cachedContentTokenCount === "number" && { cachedReadTokens: um.cachedContentTokenCount }),
          ...(thoughts > 0 && { reasoningTokens: thoughts }),
        });
      }
      const cand = evt.candidates?.[0];
      for (const part of cand?.content?.parts ?? []) {
        if (typeof part.text === "string" && part.text) yield part.text;
      }
      if (cand?.finishReason) {
        finished = true;
        if (cand.finishReason === "MAX_TOKENS" && !req.max_tokens) truncated = true;
      }
    }
    if (!signal.aborted && truncated) throw new ProviderError("truncated", "gemini stopped at its length limit");
    if (!signal.aborted && !finished) {
      throw new ProviderError("interrupted", "gemini stream ended without finishReason");
    }
  }
}
