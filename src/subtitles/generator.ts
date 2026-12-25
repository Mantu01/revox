import type {
  OutputSegment,
  SubtitleCue,
  TimeRange,
  TranscriptData,
  WordToken
} from "../types/index.js";
import { toRomanHinglish } from "../speech/transliterate.js";

export interface SubtitleBuildOptions {
  script?: "mixed" | "roman";
  maxCharsPerLine?: number;
  maxLines?: number;
  minDurationSec?: number;
  maxDurationSec?: number;
  pauseBreakSec?: number;
}

export function buildOutputSegmentsFromRemovals(durationSec: number, removedRanges: TimeRange[]): OutputSegment[] {
  const merged = mergeIntervals(removedRanges);
  const kept: TimeRange[] = [];
  let cursor = 0;

  for (const rem of merged) {
    const start = Math.max(0, Math.min(durationSec, rem.start));
    const end = Math.max(start, Math.min(durationSec, rem.end));
    if (start - cursor > 0.04) {
      kept.push({ start: cursor, end: start });
    }
    cursor = Math.max(cursor, end);
  }
  if (durationSec - cursor > 0.04) {
    kept.push({ start: cursor, end: durationSec });
  }

  let outputCursor = 0;
  return kept.map((seg, idx) => {
    const dur = seg.end - seg.start;
    const item: OutputSegment = {
      id: `seg-${idx + 1}`,
      sourceStart: Number(seg.start.toFixed(6)),
      sourceEnd: Number(seg.end.toFixed(6)),
      outputStart: Number(outputCursor.toFixed(6)),
      outputEnd: Number((outputCursor + dur).toFixed(6))
    };
    outputCursor += dur;
    return item;
  });
}

export function projectWordsToOutputTimeline(words: WordToken[], segments: OutputSegment[]): WordToken[] {
  const projected: WordToken[] = [];
  for (const word of words) {
    const center = (word.start + word.end) / 2;
    const seg = segments.find((s) => center >= s.sourceStart - 0.01 && center <= s.sourceEnd + 0.01);
    if (!seg) {
      continue;
    }
    const clampedStart = Math.max(seg.sourceStart, word.start);
    const clampedEnd = Math.min(seg.sourceEnd, word.end);
    const outStart = seg.outputStart + (clampedStart - seg.sourceStart);
    const outEnd = Math.max(outStart + 0.04, seg.outputStart + (clampedEnd - seg.sourceStart));
    projected.push({
      ...word,
      start: Number(outStart.toFixed(3)),
      end: Number(outEnd.toFixed(3))
    });
  }
  return projected;
}

export function buildSubtitleCues(
  words: WordToken[],
  options: SubtitleBuildOptions = {}
): SubtitleCue[] {
  if (words.length === 0) {
    return [];
  }
  const script = options.script ?? "mixed";
  const maxChars = options.maxCharsPerLine ?? 42;
  const maxLines = options.maxLines ?? 2;
  const maxTotalChars = maxChars * maxLines;
  const minDur = options.minDurationSec ?? 1.0;
  const maxDur = options.maxDurationSec ?? 7.0;
  const pauseBreak = options.pauseBreakSec ?? 0.35;

  const cues: SubtitleCue[] = [];
  let bucket: WordToken[] = [];

  const flush = (nextWordStart?: number): void => {
    if (bucket.length === 0) {
      return;
    }
    const start = bucket[0]!.start;
    let end = bucket[bucket.length - 1]!.end;
    if (end - start < minDur) {
      const cap = nextWordStart !== undefined ? Math.min(start + minDur, nextWordStart - 0.04) : start + minDur;
      end = Math.max(end, cap);
    }
    const rawTokens = bucket.map((w) => (script === "roman" ? w.roman ?? toRomanHinglish(w.text) : w.text));
    const lines = wrapLines(rawTokens, maxChars, maxLines);
    cues.push({
      index: cues.length + 1,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      text: lines.join("\n"),
      lines,
      sentenceId: bucket[0]?.sentenceId
    });
    bucket = [];
  };

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const display = script === "roman" ? word.roman ?? toRomanHinglish(word.text) : word.text;
    const candidate = [...bucket, word];
    const joined = candidate
      .map((w) => (script === "roman" ? w.roman ?? toRomanHinglish(w.text) : w.text))
      .join(" ");
    const span = word.end - (bucket[0]?.start ?? word.start);
    const prev = bucket[bucket.length - 1];
    const gap = prev ? word.start - prev.end : 0;

    if (
      bucket.length > 0 &&
      (span > maxDur ||
        joined.length > maxTotalChars ||
        gap >= pauseBreak ||
        (prev && /[.!?।,;]$/.test(prev.text) && joined.length > maxChars * 0.7))
    ) {
      flush(word.start);
    }

    if (display) {
      bucket.push(word);
    }

    if (/[.!?।]$/.test(word.text) && bucket.length >= 2) {
      const nextStart = words[i + 1]?.start;
      flush(nextStart);
    }
  }
  flush();

  for (let i = 0; i < cues.length - 1; i += 1) {
    const cur = cues[i]!;
    const next = cues[i + 1]!;
    if (cur.end > next.start) {
      cur.end = Number(Math.max(cur.start + 0.2, next.start - 0.02).toFixed(3));
    }
  }

  return cues;
}

export function formatSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.lines.join("\n")}`)
    .join("\n\n")
    .concat(cues.length > 0 ? "\n" : "");
}

export function formatVtt(cues: SubtitleCue[]): string {
  const body = cues
    .map((cue, idx) => `${idx + 1}\n${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}\n${cue.lines.join("\n")}`)
    .join("\n\n");
  return `WEBVTT\n\n${body}${cues.length > 0 ? "\n" : ""}`;
}

export function correctTranscriptText(
  transcript: TranscriptData,
  options: { wordId?: string; sentenceId?: string; text: string; roman?: string }
): TranscriptData {
  const nextWords = transcript.words.map((w) => ({ ...w }));
  const nextSentences = transcript.sentences.map((s) => ({ ...s }));

  if (options.wordId) {
    const word = nextWords.find((w) => w.id === options.wordId);
    if (word) {
      word.text = options.text.trim();
      word.roman = options.roman?.trim() ?? toRomanHinglish(word.text);
      const sent = nextSentences.find((s) => s.id === word.sentenceId);
      if (sent) {
        const sentWords = nextWords.filter((w) => w.sentenceId === sent.id);
        sent.text = sentWords.map((w) => w.text).join(" ");
        sent.roman = sentWords.map((w) => w.roman ?? w.text).join(" ");
      }
    }
  } else if (options.sentenceId) {
    const sent = nextSentences.find((s) => s.id === options.sentenceId);
    if (sent) {
      sent.text = options.text.trim();
      sent.roman = options.roman?.trim() ?? toRomanHinglish(sent.text);
      const tokens = sent.text.split(/\s+/).filter(Boolean);
      const sentWords = nextWords.filter((w) => w.sentenceId === sent.id);
      if (tokens.length === sentWords.length) {
        for (let i = 0; i < sentWords.length; i += 1) {
          sentWords[i]!.text = tokens[i]!;
          sentWords[i]!.roman = toRomanHinglish(tokens[i]!);
        }
      }
    }
  }

  return { ...transcript, words: nextWords, sentences: nextSentences };
}

function wrapLines(tokens: string[], maxChars: number, maxLines: number): string[] {
  const text = tokens.join(" ").replace(/\s+([.,!?;:।])/g, "$1").trim();
  if (text.length <= maxChars || maxLines <= 1) {
    return [text];
  }
  const words = text.split(" ");
  let bestSplit = Math.ceil(words.length / 2);
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let i = 1; i < words.length; i += 1) {
    const line1 = words.slice(0, i).join(" ");
    const line2 = words.slice(i).join(" ");
    if (line1.length > maxChars || line2.length > maxChars) {
      continue;
    }
    const diff = Math.abs(line1.length - line2.length);
    const punctBonus = /[,;:.!?।]$/.test(words[i - 1] ?? "") ? -8 : 0;
    const penalty = diff + punctBonus;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestSplit = i;
    }
  }

  const first = words.slice(0, bestSplit).join(" ");
  const second = words.slice(bestSplit).join(" ");
  if (first.length <= maxChars && second.length <= maxChars && second.length > 0) {
    return [first, second];
  }

  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current += ` ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) {
    lines.push(current);
  }
  if (lines.length <= maxLines) {
    return lines;
  }
  return [lines[0] ?? "", lines.slice(1).join(" ")].filter(Boolean);
}

function formatSrtTime(sec: number): string {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const hours = Math.floor(msTotal / 3600000);
  const mins = Math.floor((msTotal % 3600000) / 60000);
  const secs = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)},${pad3(ms)}`;
}

function formatVttTime(sec: number): string {
  return formatSrtTime(sec).replace(",", ".");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function mergeIntervals(ranges: TimeRange[]): TimeRange[] {
  if (ranges.length === 0) {
    return [];
  }
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: TimeRange[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end + 0.02) {
      last.end = Math.max(last.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}
