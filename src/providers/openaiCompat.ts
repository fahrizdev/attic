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
    let connected = false; // a connection error after data arrived is a dropped stream, not "can't reach"
    try {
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
        connected = true;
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
    } catch (e) {
      throw e instanceof ProviderError ? (connected ? e : explainProviderError(e, this.name, this.baseUrl, this.model)) : e;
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

/** The `message` inside an OpenAI-style error body (`{"error":{"message":...}}`), else the raw text. */
function bodyMessage(detail: string): string {
  try {
    const j = JSON.parse(detail);
    const m = j?.error?.message ?? j?.error ?? j?.message;
    if (typeof m === "string" && m) return m;
  } catch {}
  return detail;
}

/**
 * Turns the common fresh-machine failures into a plain sentence that says what to do: Ollama not running, an Ollama
 * model that isn't pulled, a Groq key that is missing or rejected. Kind, status and Retry-After are kept (the router's
 * retry rules depend on them), and an HTTP message keeps its "HTTP <status>" prefix. Anything else passes through.
 */
export function explainProviderError(e: ProviderError, name: string, baseUrl: string, model: string): ProviderError {
  const root = baseUrl.replace(/\/v1$/, "");
  let msg: string | undefined;
  if (e.kind === "connection" && e.status === undefined) {
    if (name === "ollama") msg = `can't reach Ollama at ${root}. Start the Ollama app (or run \`ollama serve\`), or set OLLAMA_HOST if it runs elsewhere`;
    else if (name === "groq") msg = `can't reach Groq (${e.message}). Check your internet connection, proxy or firewall`;
  } else if (e.kind === "http" && e.status !== undefined) {
    const raw = e.message.replace(/^HTTP \d+:?\s*/, "");
    const detail = raw ? bodyMessage(raw).slice(0, 200) : "";
    const http = `HTTP ${e.status}${detail ? `: ${detail}` : ""}`;
    if (name === "ollama" && e.status === 404 && /not found|pull/i.test(detail)) msg = `${http}. ${model} isn't installed in Ollama; run: ollama pull ${model}`;
    else if (name === "groq" && (e.status === 401 || e.status === 403)) msg = `${http}. Groq rejected the API key; check GROQ_API_KEY (or re-enter it in Settings). Keys: https://console.groq.com/keys`;
    else if (detail !== raw) msg = http;
  }
  return msg === undefined ? e : new ProviderError(e.kind, msg, e.status, e.retryAfterMs);
}
