import { fetchSSE } from "../streamMonitor.ts";
import {
  ProviderError,
  continuationMessages,
  type ChatRequest,
  type Provider,
  type StreamOptions,
} from "../types.ts";

/**
 * Real Anthropic Messages API adapter (SSE). DISABLED unless explicitly enabled
 * in index.ts (ATTIC_ALLOW_REAL=1). NOT exercised by the test suite.
 */
export class AnthropicProvider implements Provider {
  name = "claude";
  constructor(
    private apiKey: string,
    public model: string,
  ) {}

  async *stream(req: ChatRequest, { signal, continuation, onUsage }: StreamOptions) {
    const messages = continuation ? continuationMessages(req, continuation) : req.messages;
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const body = {
      model: this.model,
      max_tokens: req.max_tokens ?? 1024,
      stream: true,
      ...(system && { system }),
      ...(req.temperature !== undefined && { temperature: req.temperature }),
      messages: messages.filter((m) => m.role !== "system"),
    };
    let finished = false;
    // Anthropic reports input counts in message_start and cumulative output in message_delta.
    let input = 0;
    let cacheRead: number | undefined;
    let cacheWrite: number | undefined;
    const report = (output: number) =>
      onUsage?.({
        // Anthropic's input_tokens EXCLUDES cache reads/writes; normalize to total input like the other providers.
        inputTokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0),
        outputTokens: output,
        ...(cacheRead !== undefined && { cachedReadTokens: cacheRead }),
        ...(cacheWrite !== undefined && { cacheWriteTokens: cacheWrite }),
      });
    for await (const data of fetchSSE(
      "https://api.anthropic.com/v1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      },
      signal,
    )) {
      const evt = JSON.parse(data);
      if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
        yield evt.delta.text as string;
      } else if (evt.type === "message_start" && evt.message?.usage) {
        const u = evt.message.usage;
        input = u.input_tokens ?? 0;
        if (typeof u.cache_read_input_tokens === "number") cacheRead = u.cache_read_input_tokens;
        if (typeof u.cache_creation_input_tokens === "number") cacheWrite = u.cache_creation_input_tokens;
        report(u.output_tokens ?? 0);
      } else if (evt.type === "message_delta" && typeof evt.usage?.output_tokens === "number") {
        report(evt.usage.output_tokens);
      } else if (evt.type === "message_stop") {
        finished = true;
      } else if (evt.type === "error") {
        throw new ProviderError("http", `anthropic stream error: ${evt.error?.message ?? "unknown"}`);
      }
    }
    if (!signal.aborted && !finished) {
      throw new ProviderError("interrupted", "anthropic stream ended without message_stop");
    }
  }
}
