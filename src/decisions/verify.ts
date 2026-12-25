import type {
  CandidatesData,
  DecisionEntry,
  OutputSegment,
  RevoxConfig,
  TranscriptData,
  WordToken
} from "../types/index.js";
import { computeKeptSegments, resolveEffectiveRemovals, type DecisionOperationInput } from "./engine.js";

export interface VerificationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  requiresApproval: boolean;
  clippedWordIds: string[];
  repeatedJoinPairs: Array<{ segmentIndex: number; word: string; timeSec: number }>;
  removedSec: number;
}

export function verifyDecisions(options: {
  entries: DecisionEntry[];
  operations?: DecisionOperationInput[];
  durationSec: number;
  transcript?: TranscriptData;
  candidates?: CandidatesData;
  config: RevoxConfig;
}): VerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const clippedWordIds: string[] = [];
  const repeatedJoinPairs: Array<{ segmentIndex: number; word: string; timeSec: number }> = [];

  if (options.operations && options.transcript) {
    const wordIdSet = new Set(options.transcript.words.map((w) => w.id));
    const sentIdSet = new Set(options.transcript.sentences.map((s) => s.id));
    for (const op of options.operations) {
      for (const wid of op.wordIds ?? []) {
        if (!wordIdSet.has(wid)) {
          errors.push(`Unknown wordId: ${wid}`);
        }
      }
      for (const sid of op.sentenceIds ?? []) {
        if (!sentIdSet.has(sid)) {
          errors.push(`Unknown sentenceId: ${sid}`);
        }
      }
    }
  }

  const effectiveRemovals = resolveEffectiveRemovals(options.entries);
  const removedSec = Number(effectiveRemovals.reduce((acc, r) => acc + (r.end - r.start), 0).toFixed(3));
  const keptSegments = computeKeptSegments(options.durationSec, options.entries);

  if (options.transcript && options.transcript.words.length > 0) {
    for (const rem of effectiveRemovals) {
      for (const word of options.transcript.words) {
        const cutsStart = rem.start > word.start + 0.02 && rem.start < word.end - 0.02;
        const cutsEnd = rem.end > word.start + 0.02 && rem.end < word.end - 0.02;
        if (cutsStart || cutsEnd) {
          clippedWordIds.push(word.id);
          errors.push(
            `Cut [${rem.start.toFixed(2)}-${rem.end.toFixed(2)}] lands inside word "${word.text}" (${word.id}: ${word.start.toFixed(2)}-${word.end.toFixed(2)})`
          );
        }
      }
    }

    checkJoinSeams(keptSegments, options.transcript.words, repeatedJoinPairs, warnings);
  }

  if (options.candidates) {
    for (const group of options.candidates.takeGroups) {
      const anyKept = group.takes.some((take) => {
        const center = (take.start + take.end) / 2;
        return keptSegments.some((seg) => center >= seg.sourceStart && center <= seg.sourceEnd);
      });
      if (!anyKept) {
        errors.push(`Take group ${group.id} ("${group.topic}") would lose all of its takes.`);
      }
    }
  }

  const ratio = options.durationSec > 0 ? removedSec / options.durationSec : 0;
  const requiresApproval =
    removedSec >= options.config.largeRemovalThresholdSec ||
    ratio >= options.config.largeRemovalThresholdRatio;

  if (requiresApproval) {
    warnings.push(
      `Large removal: ${removedSec.toFixed(1)}s (${(ratio * 100).toFixed(1)}% of recording) marked for removal.`
    );
  }

  const unsureCount = options.entries.filter((e) => e.action === "unsure").length;
  if (unsureCount > 0) {
    warnings.push(`${unsureCount} decision(s) are marked 'unsure' and remain kept until reviewed.`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    requiresApproval,
    clippedWordIds: Array.from(new Set(clippedWordIds)),
    repeatedJoinPairs,
    removedSec
  };
}

function checkJoinSeams(
  keptSegments: OutputSegment[],
  words: WordToken[],
  repeatedJoinPairs: Array<{ segmentIndex: number; word: string; timeSec: number }>,
  warnings: string[]
): void {
  for (let i = 0; i < keptSegments.length - 1; i += 1) {
    const left = keptSegments[i]!;
    const right = keptSegments[i + 1]!;
    const leftWords = words.filter((w) => w.end <= left.sourceEnd + 0.05 && w.start >= left.sourceStart - 0.05);
    const rightWords = words.filter((w) => w.start >= right.sourceStart - 0.05 && w.end <= right.sourceEnd + 0.05);
    const lastWord = leftWords[leftWords.length - 1];
    const firstWord = rightWords[0];
    if (!lastWord || !firstWord) {
      continue;
    }
    const normA = (lastWord.roman ?? lastWord.text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const normB = (firstWord.roman ?? firstWord.text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    if (normA && normA === normB) {
      repeatedJoinPairs.push({
        segmentIndex: i + 1,
        word: firstWord.text,
        timeSec: right.outputStart
      });
      warnings.push(
        `Possible leftover repeated word "${firstWord.text}" across join at output ${right.outputStart.toFixed(2)}s`
      );
    }
  }
}
