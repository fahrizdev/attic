import { sleep } from "./providers/mock.ts";
import { ProviderError, type InjectedFailure } from "./types.ts";

export const DEFAULT_INJECT_AFTER = 12;

const LOOP_SENTENCE = "An index keeps a sorted copy of a column so lookups skip the full scan. ";

/**
 * Demo helper: wraps a tier's stream and breaks it on purpose, so the failure handling can be watched live.
 * Works on any provider (it only touches the delta stream). The first `afterTokens` deltas pass through
 * untouched; if the real answer ends sooner, the failure fires at the end so the button always does something.
 * `state.fired` flips to true once the failure is triggered, so the router can label it as injected.
 */
export async function* injectFailure(
  source: AsyncIterable<string>,
  spec: { type: InjectedFailure; afterTokens?: number },
  signal: AbortSignal,
  state: { fired: boolean },
): AsyncGenerator<string> {
  const n = spec.afterTokens ?? DEFAULT_INJECT_AFTER;

  if (spec.type === "invalid_json") {
    // The cheap model "answers" with broken JSON. The real stream is never read, so no tokens are spent on it.
    state.fired = true;
    await sleep(120, signal);
    yield 'Sure, here is the JSON you asked for: {"answer": ';
    return;
  }

  let count = 0;
  if (n > 0) {
    for await (const d of source) {
      yield d;
      if (++count >= n) break; // leaving the loop closes the real stream
    }
  }
  if (signal.aborted) return;
  state.fired = true;

  switch (spec.type) {
    case "stall":
      // Go silent. The stream monitor gives up after its stall timeout and aborts `signal`.
      await sleep(60_000, signal);
      return;
    case "drop":
      throw new ProviderError("connection", "connection dropped (injected)");
    case "garble":
      yield "���� ";
      return;
    case "loop":
      // Keep emitting the same sentence, slowly enough to watch, until the repetition detector stops us.
      for (let i = 0; i < 50 && !signal.aborted; i++) {
        yield LOOP_SENTENCE;
        await sleep(40, signal);
      }
      return;
  }
}
