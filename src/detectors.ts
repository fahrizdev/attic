import { ProviderError } from "./types.ts";

/** Returns a reason string if the text so far looks like the model is failing, else null. */
export type Detector = (text: string) => string | null;

/**
 * Catches degenerate repetition loops: the same chunk (15-200 chars) three times
 * in a row at the end of the output. Cheap models often fall into these.
 */
export const repetitionDetector: Detector = (text) => {
  const tail = text.slice(-700);
  for (let len = 15; len <= 200; len++) {
    if (tail.length < len * 3) break;
    const unit = tail.slice(-len);
    if (!tail.endsWith(unit.repeat(3))) continue;
    if (!/[A-Za-z]/.test(unit) || new Set(unit).size < 6) continue;
    return `repeating loop: "${unit.trim().slice(0, 40)}"`;
  }
  return null;
};

/**
 * Same sentence three times anywhere in the last ~1500 chars, or the same long sentence twice in a row.
 * Catches loops that the contiguous-chunk detector misses because other text sits between the repeats.
 */
export const repeatedSentenceDetector: Detector = (text) => {
  const sentences = text.slice(-1500).split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 30);
  if (sentences.length < 2) return null;
  const counts = new Map<string, number>();
  for (const x of sentences) counts.set(x, (counts.get(x) ?? 0) + 1);
  for (const [x, n] of counts) if (n >= 3) return `repeating sentence: "${x.slice(0, 40)}"`;
  const last = sentences[sentences.length - 1]!, prev = sentences[sentences.length - 2]!;
  if (last === prev && last.length >= 40) return `repeating sentence: "${last.slice(0, 40)}"`;
  return null;
};

/** Mojibake (3+ replacement characters) or one character repeated 40+ times (separators and digits excluded). */
export const garbledDetector: Detector = (text) => {
  const tail = text.slice(-400);
  if ((tail.match(/\uFFFD/g)?.length ?? 0) >= 3) return "garbled output (replacement characters)";
  const m = /([^\s\-=_*#~.0-9\u2500-\u257F])\1{39,}/.exec(tail);
  if (m) return `character run: "${m[1]}" x${m[0].length}`;
  return null;
};

export const DEFAULT_DETECTORS: Detector[] = [repetitionDetector, repeatedSentenceDetector, garbledDetector];

/**
 * Wraps a text stream. After every delta, runs the detectors on everything the
 * tier has produced so far; throws ProviderError("degraded") on the first hit.
 */
export async function* detect(source: AsyncIterable<string>, detectors: Detector[]): AsyncGenerator<string> {
  let seen = "";
  for await (const delta of source) {
    yield delta;
    seen += delta;
    for (const d of detectors) {
      const reason = d(seen);
      if (reason) throw new ProviderError("degraded", reason);
    }
  }
}
