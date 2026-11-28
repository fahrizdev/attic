import { fetchSSE } from "../streamMonitor.ts";
import {
  ProviderError,
  continuationMessages,
  type ChatRequest,
  type Provider,
  type StreamOptions,
} from "../types.ts";

export interface OpenAICompatOptions {
  /** Shown in logs and /health, e.g. "groq" or "ollama". */
  name: string;
  /** Base URL ending in /v1, e.g. https://api.groq.com/openai/v1 */
  baseUrl: string;
  model: string;
  /** Omit for local servers (Ollama) that need no key. */
  apiKey?: string;
}

/**
 * Adapter for any server speaking the OpenAI chat-completions SSE format:
 * Groq, Ollama (/v1), and most others. Plain fetch, no SDK.
 * Not exercised by the offline test suite beyond the mocked-fetch tests.
 */
export class OpenAICompatProvider implements Provider {
  name: string;
  private baseUrl: string;
  public model: string;
  private apiKey?: string;

  constructor(opts: OpenAICompatOptions) {
    this.name = opts.name;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.model = opts.model;
    this.apiKey = opts.apiKey;
  }

  async *stream(req: ChatRequest, { signal, continuation, onUsage }: StreamOptions) {
    const messages = continuation ? continuationMessages(req, continuation) : req.messages;
    const body = {
      model: this.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(req.max_tokens && { max_tokens: req.max_tokens }),
      ...(req.temperature !== undefined && { temperature: req.temperature }),
      ...(req.reasoning_effort && /gpt-oss/i.test(this.model) && { reasoning_effort: req.reasoning_effort }),
      ...(req.response_format && { response_format: req.response_format }),
    };
    let finished = false;
    let finishReason: string | undefined;
    for await (const data of fetchSSE(
      `${this.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }),
        },
        body: JSON.stringify(body),
      },
      signal,
    )) {
      if (data === "[DONE]") {
        finished = true;
        continue;
      }
      let evt: any;
      try {
        evt = JSON.parse(data);
      } catch {
        throw new ProviderError("interrupted", `${this.name} sent malformed SSE data`);
      }
      if (evt.error) {
        throw new ProviderError("http", `${this.name}: ${evt.error.message ?? JSON.stringify(evt.error)}`);
      }
      // OpenAI/Ollama put usage on the final chunk; Groq nests it under x_groq.
      const u = evt.usage ?? evt.x_groq?.usage;
      if (u && typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number") {
        onUsage?.({
          inputTokens: u.prompt_tokens,
          outputTokens: u.completion_tokens,
          ...(typeof u.prompt_tokens_details?.cached_tokens === "number" && { cachedReadTokens: u.prompt_tokens_details.cached_tokens }),
          ...(typeof u.completion_tokens_details?.reasoning_tokens === "number" && { reasoningTokens: u.completion_tokens_details.reasoning_tokens }),
        });
      }
      const choice = evt.choices?.[0];
      const text = choice?.delta?.content;
      if (typeof text === "string" && text) yield text;
      if (choice?.finish_reason) {
        finished = true;
        finishReason = choice.finish_reason;
      }
    }
    // Hit the provider's own length cap (the client set no max_tokens): the answer is cut off mid-thought.
    if (!signal.aborted && finishReason === "length" && req.max_tokens === undefined) {
      throw new ProviderError("truncated", `${this.name} stopped at its length limit`);
    }
    if (!signal.aborted && !finished) {
      throw new ProviderError("interrupted", `${this.name} stream ended without finish_reason or [DONE]`);
    }
  }
}
