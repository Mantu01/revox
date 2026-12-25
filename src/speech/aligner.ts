import type { SentenceSegment, WordFlag, WordToken } from "../types/index.js";
import { computeFrameMetrics } from "../media/wav.js";
import { detectLanguageTag, toRomanHinglish } from "./transliterate.js";

export interface RawWordInput {
  text: string;
  start: number;
  end: number;
  confidence: number;
  flag?: WordFlag;
}

export function alignAndBuildTranscript(options: {
  rawWords: RawWordInput[];
  samples?: Float32Array;
  sampleRate?: number;
  glossary: string[];
}): { words: WordToken[]; sentences: SentenceSegment[] } {
  const cleaned = suppressHallucinationLoops(options.rawWords);
  const refined = options.samples && options.sampleRate
    ? refineWordEdges(cleaned, options.samples, options.sampleRate)
    : cleaned;

  const glossaryMap = buildGlossaryMap(options.glossary);
  const words: WordToken[] = [];
  const sentences: SentenceSegment[] = [];

  let currentSentenceWords: WordToken[] = [];
  const flushSentence = (): void => {
    if (currentSentenceWords.length === 0) {
      return;
    }
    const index = sentences.length + 1;
    const id = `S${index}`;
    for (const word of currentSentenceWords) {
      word.sentenceId = id;
    }
    const text = joinTokens(currentSentenceWords.map((w) => w.text));
    const roman = joinTokens(currentSentenceWords.map((w) => w.roman ?? w.text));
    const avgConf =
      currentSentenceWords.reduce((acc, w) => acc + w.confidence, 0) / currentSentenceWords.length;
    const flags = Array.from(
      new Set(currentSentenceWords.map((w) => w.flag).filter((f): f is WordFlag => Boolean(f)))
    );

    sentences.push({
      id,
      index,
      text,
      roman,
      start: currentSentenceWords[0]!.start,
      end: currentSentenceWords[currentSentenceWords.length - 1]!.end,
      confidence: Number(avgConf.toFixed(3)),
      wordIds: currentSentenceWords.map((w) => w.id),
      flags: flags.length > 0 ? flags : undefined
    });
    currentSentenceWords = [];
  };

  for (let i = 0; i < refined.length; i += 1) {
    const raw = refined[i]!;
    const trimmed = raw.text.trim();
    if (!trimmed) {
      continue;
    }
    const { text: normalized, matchedGlossary } = applyGlossary(trimmed, glossaryMap);
    const prev = currentSentenceWords[currentSentenceWords.length - 1];
    const gap = prev ? raw.start - prev.end : 0;

    if (prev && (gap > 0.48 || currentSentenceWords.length >= 18)) {
      flushSentence();
    }

    const flag: WordFlag | undefined =
      raw.flag ?? (matchedGlossary ? "glossary" : raw.confidence < 0.6 ? "low_confidence" : undefined);

    const token: WordToken = {
      id: `W${words.length + 1}`,
      text: normalized,
      roman: toRomanHinglish(normalized),
      start: Number(Math.max(0, raw.start).toFixed(3)),
      end: Number(Math.max(raw.start + 0.04, raw.end).toFixed(3)),
      confidence: Number(Math.max(0, Math.min(1, raw.confidence)).toFixed(3)),
      language: detectLanguageTag(normalized),
      sentenceId: "",
      flag
    };

    words.push(token);
    currentSentenceWords.push(token);

    if (/[.!?।]$/.test(normalized)) {
      flushSentence();
    }
  }

  flushSentence();
  return { words, sentences };
}

export function distributeSegmentToWords(
  text: string,
  start: number,
  end: number,
  confidence: number,
  flag?: WordFlag
): RawWordInput[] {
  const tokens = text
    .trim()
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }
  const duration = Math.max(0.08 * tokens.length, end - start);
  const weights = tokens.map((tok) => Math.max(2, tok.replace(/[^\p{L}\p{N}]/gu, "").length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const result: RawWordInput[] = [];
  let cursor = start;

  for (let i = 0; i < tokens.length; i += 1) {
    const share = (duration * (weights[i] ?? 1)) / Math.max(1, totalWeight);
    const wordEnd = i === tokens.length - 1 ? Math.max(cursor + 0.05, end) : cursor + share;
    result.push({
      text: tokens[i]!,
      start: Number(cursor.toFixed(3)),
      end: Number(wordEnd.toFixed(3)),
      confidence,
      flag
    });
    cursor = wordEnd;
  }
  return result;
}

function refineWordEdges(words: RawWordInput[], samples: Float32Array, sampleRate: number): RawWordInput[] {
  const frames = computeFrameMetrics(samples, sampleRate, 15);
  if (frames.length === 0) {
    return words;
  }
  const activeDb = frames.map((f) => f.rmsDb).filter((d) => d > -90).sort((a, b) => a - b);
  const floor = activeDb[Math.floor(activeDb.length * 0.1)] ?? -65;
  const activeGate = floor + 7;

  const out: RawWordInput[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const current = { ...words[i]! };
    const prevEnd = out[out.length - 1]?.end ?? 0;
    const nextStart = words[i + 1]?.start ?? Number.POSITIVE_INFINITY;

    const startSearchFrom = Math.max(prevEnd, current.start - 0.08);
    const startSearchTo = Math.min(current.end - 0.03, current.start + 0.06);
    const snappedStart = findSpeechEdge(frames, startSearchFrom, startSearchTo, activeGate, "onset");
    if (snappedStart !== undefined) {
      current.start = snappedStart;
    }

    const endSearchFrom = Math.max(current.start + 0.03, current.end - 0.06);
    const endSearchTo = Math.min(nextStart, current.end + 0.1);
    const snappedEnd = findSpeechEdge(frames, endSearchFrom, endSearchTo, activeGate, "offset");
    if (snappedEnd !== undefined) {
      current.end = snappedEnd;
    }

    current.start = Math.max(prevEnd, current.start);
    current.end = Math.max(current.start + 0.04, Math.min(nextStart, current.end));
    out.push(current);
  }
  return out;
}

function findSpeechEdge(
  frames: Array<{ start: number; end: number; rmsDb: number }>,
  fromSec: number,
  toSec: number,
  gateDb: number,
  mode: "onset" | "offset"
): number | undefined {
  const candidates = frames.filter((f) => f.end >= fromSec && f.start <= toSec);
  if (candidates.length === 0) {
    return undefined;
  }
  if (mode === "onset") {
    const active = candidates.find((f) => f.rmsDb >= gateDb);
    return active ? Math.max(fromSec, active.start - 0.01) : undefined;
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const frame = candidates[i];
    if (frame && frame.rmsDb >= gateDb) {
      return Math.min(toSec, frame.end + 0.02);
    }
  }
  return undefined;
}

function suppressHallucinationLoops(words: RawWordInput[]): RawWordInput[] {
  const out: RawWordInput[] = [];
  let streak = 0;
  let lastNorm = "";

  for (const word of words) {
    const norm = word.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    if (norm && norm === lastNorm) {
      streak += 1;
    } else {
      streak = 1;
      lastNorm = norm;
    }
    if (streak <= 3) {
      out.push(word);
    }
  }
  return out;
}

function buildGlossaryMap(glossary: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const term of glossary) {
    const clean = term.trim();
    if (!clean) {
      continue;
    }
    map.set(clean.toLowerCase(), clean);
    map.set(clean.toLowerCase().replace(/[^a-z0-9]/g, ""), clean);
  }
  return map;
}

function applyGlossary(token: string, map: Map<string, string>): { text: string; matchedGlossary: boolean } {
  const match = /^([^\p{L}\p{N}]*)([\p{L}\p{N}._-]+?)([^\p{L}\p{N}]*)$/u.exec(token);
  if (!match) {
    return { text: token, matchedGlossary: false };
  }
  const [, prefix, core, suffix] = match;
  if (!core) {
    return { text: token, matchedGlossary: false };
  }
  const direct = map.get(core.toLowerCase()) ?? map.get(core.toLowerCase().replace(/[^a-z0-9]/g, ""));
  if (!direct) {
    return { text: token, matchedGlossary: false };
  }
  return { text: `${prefix ?? ""}${direct}${suffix ?? ""}`, matchedGlossary: true };
}

function joinTokens(tokens: string[]): string {
  return tokens
    .join(" ")
    .replace(/\s+([.,!?;:।])/g, "$1")
    .trim();
}
