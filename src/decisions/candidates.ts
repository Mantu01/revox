import type {
  CandidateItem,
  CandidatesData,
  RevoxConfig,
  SentenceSegment,
  TakeGroup,
  TakeScore,
  TranscriptData,
  WordToken
} from "../types/index.js";
import { HINGLISH_FILLERS, RESTART_PHRASES } from "../core/config.js";
import { detectImpulsiveClaps, measureRegionQuality, readWavFile } from "../media/wav.js";
import { toRomanHinglish } from "../speech/transliterate.js";

export interface CandidateDetectionOptions {
  sensitivity?: "low" | "medium" | "high";
  useEmbeddings?: boolean;
  restartCues?: string[];
  analysisWavPath?: string;
  config?: RevoxConfig;
}

export async function detectCandidates(
  transcript: TranscriptData,
  options: CandidateDetectionOptions = {}
): Promise<CandidatesData> {
  const sensitivity = options.sensitivity ?? "medium";
  const items: CandidateItem[] = [];
  const takeGroups: TakeGroup[] = [];
  const sentences = transcript.sentences;
  const words = transcript.words;

  let wavSamples: Float32Array | undefined;
  let wavRate = 16000;
  if (options.analysisWavPath) {
    try {
      const wav = await readWavFile(options.analysisWavPath);
      wavSamples = wav.samples;
      wavRate = wav.sampleRate;
    } catch {
    }
  }

  detectStutters(words, items);
  detectFillers(words, sensitivity, items);

  const cues = [...RESTART_PHRASES, ...(options.restartCues ?? [])];
  detectOffScriptCues(sentences, cues, items);

  if (wavSamples) {
    const claps = detectImpulsiveClaps(wavSamples, wavRate);
    for (const clap of claps) {
      items.push({
        id: `cand-${items.length + 1}`,
        type: "clap_marker",
        start: Math.max(0, Number((clap.time - 0.15).toFixed(3))),
        end: Number((clap.time + 0.15).toFixed(3)),
        sentenceIds: [],
        wordIds: [],
        suggestedAction: "remove",
        confidence: 0.9,
        reason: `Clap or sharp marker detected (+${clap.prominenceDb} dB)`,
        previewText: "[CLAP MARKER]"
      });
    }
  }

  const embeddings =
    options.useEmbeddings && options.config && sentences.length >= 2
      ? await trySentenceEmbeddings(sentences, options.config)
      : undefined;

  const groupedSentenceIds = new Set<string>();
  const similarityGate = sensitivity === "high" ? 0.42 : sensitivity === "medium" ? 0.52 : 0.64;

  for (let i = 0; i < sentences.length; i += 1) {
    const base = sentences[i]!;
    if (groupedSentenceIds.has(base.id)) {
      continue;
    }
    const baseTokens = normalizeContentTokens(base.roman ?? base.text);
    if (baseTokens.length < 2) {
      continue;
    }

    const cluster: SentenceSegment[] = [base];
    for (let j = i + 1; j < Math.min(sentences.length, i + 7); j += 1) {
      const other = sentences[j]!;
      if (groupedSentenceIds.has(other.id)) {
        continue;
      }
      if (other.start - cluster[cluster.length - 1]!.end > 28) {
        break;
      }
      const otherTokens = normalizeContentTokens(other.roman ?? other.text);
      const sim = computePairSimilarity(
        baseTokens,
        otherTokens,
        base.roman ?? base.text,
        other.roman ?? other.text,
        embeddings?.[i],
        embeddings?.[j]
      );
      if (sim.score >= similarityGate) {
        cluster.push(other);
      }
    }

    if (cluster.length >= 2) {
      for (const s of cluster) {
        groupedSentenceIds.add(s.id);
      }
      const groupId = `TG${takeGroups.length + 1}`;
      const takes = scoreTakes(cluster, words, wavSamples, wavRate);
      const best = [...takes].sort((a, b) => {
        if (Math.abs(b.overall - a.overall) < 0.06) {
          return b.start - a.start;
        }
        return b.overall - a.overall;
      })[0]!;
      best.recommended = true;

      const isReworded = cluster.some((s) => {
        const lex = jaccard(baseTokens, normalizeContentTokens(s.roman ?? s.text));
        return lex < 0.45;
      });

      takeGroups.push({
        id: groupId,
        topic: cluster[0]!.text.slice(0, 64),
        takes,
        recommendedSentenceId: best.sentenceId,
        reason: isReworded
          ? "Nearby sentences express similar meaning (reworded repeat)"
          : "Repeated take attempts of the same line"
      });

      for (const take of takes) {
        const sent = cluster.find((s) => s.id === take.sentenceId)!;
        if (sent.id === best.sentenceId) {
          continue;
        }
        items.push({
          id: `cand-${items.length + 1}`,
          type: isReworded ? "reworded_repeat" : "retake",
          start: sent.start,
          end: sent.end,
          sentenceIds: [sent.id],
          wordIds: sent.wordIds,
          groupId,
          suggestedAction: isReworded ? "unsure" : "remove",
          confidence: isReworded ? 0.62 : 0.86,
          reason: isReworded
            ? `Reworded repeat of ${best.sentenceId} (score ${take.overall.toFixed(2)} vs ${best.overall.toFixed(2)})`
            : `Earlier/weaker take in ${groupId}; keeping ${best.sentenceId}`,
          previewText: sent.text
        });
      }
    }
  }

  detectFalseStarts(sentences, words, groupedSentenceIds, items);

  return {
    sensitivity,
    createdAt: new Date().toISOString(),
    items: items.sort((a, b) => a.start - b.start),
    takeGroups
  };
}

function detectStutters(words: WordToken[], items: CandidateItem[]): void {
  for (let i = 0; i < words.length - 1; i += 1) {
    const cur = words[i]!;
    const next = words[i + 1]!;
    const a = normalizeToken(cur.roman ?? cur.text);
    const b = normalizeToken(next.roman ?? next.text);
    if (!a || a !== b || next.start - cur.end > 0.6) {
      continue;
    }
    let endIdx = i + 1;
    while (endIdx + 1 < words.length) {
      const look = words[endIdx + 1]!;
      if (normalizeToken(look.roman ?? look.text) === a && look.start - words[endIdx]!.end <= 0.6) {
        endIdx += 1;
      } else {
        break;
      }
    }
    const dropWords = words.slice(i, endIdx);
    items.push({
      id: `cand-${items.length + 1}`,
      type: "stutter",
      start: dropWords[0]!.start,
      end: dropWords[dropWords.length - 1]!.end,
      sentenceIds: Array.from(new Set(dropWords.map((w) => w.sentenceId))),
      wordIds: dropWords.map((w) => w.id),
      suggestedAction: "remove",
      confidence: 0.92,
      reason: `Repeated stutter token "${cur.text}"`,
      previewText: dropWords.map((w) => w.text).join(" ")
    });
    i = endIdx;
  }
}

function detectFillers(
  words: WordToken[],
  sensitivity: "low" | "medium" | "high",
  items: CandidateItem[]
): void {
  const pureFillers = new Set(["um", "umm", "uh", "uhh", "er", "erm", "ah", "ahh", "hmm"]);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const norm = normalizeToken(word.roman ?? word.text);
    if (!HINGLISH_FILLERS.has(norm)) {
      continue;
    }
    const prev = words[i - 1];
    const next = words[i + 1];
    const gapBefore = prev ? word.start - prev.end : 0.5;
    const gapAfter = next ? next.start - word.end : 0.5;
    const isPure = pureFillers.has(norm);
    const isolated = gapBefore >= 0.12 || gapAfter >= 0.12;

    if (!isPure && !isolated && sensitivity === "low") {
      continue;
    }
    if (!isPure && !isolated) {
      continue;
    }

    items.push({
      id: `cand-${items.length + 1}`,
      type: "filler",
      start: word.start,
      end: word.end,
      sentenceIds: [word.sentenceId],
      wordIds: [word.id],
      suggestedAction: isPure ? "remove" : "unsure",
      confidence: isPure ? 0.9 : 0.58,
      reason: isPure ? `Hesitation filler "${word.text}"` : `Possible conversational filler "${word.text}"`,
      previewText: word.text
    });
  }
}

function detectOffScriptCues(sentences: SentenceSegment[], cues: string[], items: CandidateItem[]): void {
  for (const sent of sentences) {
    const norm = (sent.roman ?? sent.text).toLowerCase();
    const matched = cues.find((cue) => norm.includes(cue.toLowerCase()));
    if (!matched) {
      continue;
    }
    const wordCount = sent.wordIds.length;
    items.push({
      id: `cand-${items.length + 1}`,
      type: "off_script",
      start: sent.start,
      end: sent.end,
      sentenceIds: [sent.id],
      wordIds: sent.wordIds,
      suggestedAction: wordCount <= 7 ? "remove" : "unsure",
      confidence: wordCount <= 7 ? 0.88 : 0.6,
      reason: `Off-script restart phrase detected ("${matched}")`,
      previewText: sent.text
    });
  }
}

function detectFalseStarts(
  sentences: SentenceSegment[],
  words: WordToken[],
  groupedSentenceIds: Set<string>,
  items: CandidateItem[]
): void {
  for (let i = 0; i < sentences.length - 1; i += 1) {
    const cur = sentences[i]!;
    const next = sentences[i + 1]!;
    if (groupedSentenceIds.has(cur.id)) {
      continue;
    }
    const dur = cur.end - cur.start;
    if (cur.wordIds.length > 5 || dur > 2.6) {
      continue;
    }
    const curTokens = normalizeContentTokens(cur.roman ?? cur.text);
    const nextTokens = normalizeContentTokens(next.roman ?? next.text);
    if (curTokens.length === 0 || nextTokens.length <= curTokens.length) {
      continue;
    }
    const startsSame = curTokens[0] === nextTokens[0] || curTokens.some((t) => nextTokens.slice(0, 4).includes(t));
    const endsOpen = !/[.!?।]$/.test(cur.text.trim());
    if (startsSame && endsOpen && next.start - cur.end < 2.5) {
      items.push({
        id: `cand-${items.length + 1}`,
        type: "false_start",
        start: cur.start,
        end: cur.end,
        sentenceIds: [cur.id],
        wordIds: words.filter((w) => w.sentenceId === cur.id).map((w) => w.id),
        suggestedAction: "remove",
        confidence: 0.78,
        reason: `Short abandoned start before "${next.id}"`,
        previewText: cur.text
      });
    }
  }
}

function scoreTakes(
  cluster: SentenceSegment[],
  words: WordToken[],
  wavSamples: Float32Array | undefined,
  wavRate: number
): TakeScore[] {
  const maxWords = Math.max(...cluster.map((s) => s.wordIds.length), 1);
  return cluster.map((sent) => {
    const sentWords = words.filter((w) => w.sentenceId === sent.id);
    const dur = Math.max(0.2, sent.end - sent.start);
    const completeness = Math.min(1, sent.wordIds.length / maxWords) * (/[.!?।]$/.test(sent.text) ? 1 : 0.9);
    const paceWps = Number((sent.wordIds.length / dur).toFixed(2));
    const paceScore = paceWps >= 1.4 && paceWps <= 4.5 ? 1 : 0.65;
    const stumbles = sentWords.filter((w) => HINGLISH_FILLERS.has(normalizeToken(w.roman ?? w.text))).length;
    const stumblePenalty = Math.min(0.45, stumbles * 0.14);
    let audioQuality = sent.confidence;
    if (wavSamples) {
      const q = measureRegionQuality(wavSamples, wavRate, sent.start, sent.end);
      const dbScore = q.avgDb > -35 ? 1 : q.avgDb > -48 ? 0.75 : 0.5;
      audioQuality = Math.max(0, dbScore - q.clipRatio * 2);
    }
    const overall = Number(
      Math.max(0, completeness * 0.45 + paceScore * 0.2 + audioQuality * 0.35 - stumblePenalty).toFixed(3)
    );
    return {
      sentenceId: sent.id,
      start: sent.start,
      end: sent.end,
      completeness: Number(completeness.toFixed(3)),
      paceWps,
      stumbles,
      audioQuality: Number(audioQuality.toFixed(3)),
      overall,
      recommended: false
    };
  });
}

async function trySentenceEmbeddings(
  sentences: SentenceSegment[],
  config: RevoxConfig
): Promise<number[][] | undefined> {
  try {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = config.modelsRoot;
    transformers.env.allowLocalModels = true;
    const extractor = await transformers.pipeline("feature-extraction", config.embeddingModel);
    const vectors: number[][] = [];
    const batchSize = 64;
    for (let i = 0; i < sentences.length; i += batchSize) {
      const batch = sentences.slice(i, i + batchSize).map((s) => s.text);
      const out = (await extractor(batch, { pooling: "mean", normalize: true })) as {
        data: Float32Array;
        dims?: number[];
      };
      const dim = out.dims?.[1] ?? Math.floor(out.data.length / Math.max(1, batch.length));
      for (let row = 0; row < batch.length; row += 1) {
        const start = row * dim;
        vectors.push(Array.from(out.data.subarray(start, start + dim)));
      }
    }
    return vectors;
  } catch {
    return undefined;
  }
}

function computePairSimilarity(
  tokensA: string[],
  tokensB: string[],
  rawA: string,
  rawB: string,
  embA?: number[],
  embB?: number[]
): { score: number } {
  const lex = jaccard(tokensA, tokensB);
  const charSim = trigramCosine(rawA.toLowerCase(), rawB.toLowerCase());
  const emb = embA && embB ? dotProduct(embA, embB) : undefined;
  const score = emb !== undefined ? Math.max(lex, emb * 0.7 + charSim * 0.3) : lex * 0.65 + charSim * 0.35;
  return { score };
}

function normalizeContentTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map(normalizeToken)
    .filter((tok) => tok.length >= 2 && !HINGLISH_FILLERS.has(tok));
}

function normalizeToken(token: string): string {
  return token.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function jaccard(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) {
      inter += 1;
    }
  }
  return inter / (setA.size + setB.size - inter);
}

function trigramCosine(a: string, b: string): number {
  const grams = (s: string): Map<string, number> => {
    const map = new Map<string, number>();
    const padded = ` ${s.trim()} `;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      const g = padded.slice(i, i + 3);
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return map;
  };
  const mapA = grams(a);
  const mapB = grams(b);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of mapA) {
    normA += v * v;
    dot += v * (mapB.get(k) ?? 0);
  }
  for (const v of mapB.values()) {
    normB += v * v;
  }
  const denom = Math.sqrt(normA * normB);
  return denom <= 1e-9 ? 0 : dot / denom;
}

function dotProduct(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}
