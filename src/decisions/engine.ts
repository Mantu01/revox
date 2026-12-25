import { randomUUID } from "node:crypto";
import type {
  CandidatesData,
  DecisionAction,
  DecisionAuthor,
  DecisionEntry,
  DecisionList,
  OutputSegment,
  TimeRange,
  TranscriptData
} from "../types/index.js";
import { RevoxError } from "../core/safety.js";
import { buildOutputSegmentsFromRemovals } from "../subtitles/generator.js";

export interface DecisionOperationInput {
  id?: string;
  start?: number;
  end?: number;
  sentenceIds?: string[];
  wordIds?: string[];
  groupId?: string;
  action: DecisionAction;
  reasonType?: string;
  note?: string;
  confidence?: number;
  locked?: boolean;
}

export interface DecisionConflict {
  operationIndex: number;
  reason: string;
  existingEntryId?: string;
}

export interface ApplyDecisionsResult {
  nextList: DecisionList;
  appliedCount: number;
  conflicts: DecisionConflict[];
  removedSec: number;
  keptSegments: OutputSegment[];
}

export function applyDecisionOperations(options: {
  current: DecisionList;
  expectedVersion: number;
  operations: DecisionOperationInput[];
  author: DecisionAuthor;
  durationSec: number;
  transcript?: TranscriptData;
  candidates?: CandidatesData;
}): ApplyDecisionsResult {
  if (options.expectedVersion !== options.current.version) {
    throw new RevoxError(
      "STALE_DECISION_VERSION",
      `Expected decision version ${options.expectedVersion}, but current version is ${options.current.version}.`,
      "Reload the current decisions/transcript and retry with the latest version."
    );
  }

  const entries = options.current.entries.map((entry) => ({ ...entry }));
  const conflicts: DecisionConflict[] = [];
  let appliedCount = 0;

  for (let i = 0; i < options.operations.length; i += 1) {
    const op = options.operations[i]!;
    const resolved = resolveOperationSpan(op, entries, options.transcript, options.candidates);
    if (!resolved) {
      conflicts.push({
        operationIndex: i,
        reason: "Could not resolve valid time span or target IDs"
      });
      continue;
    }

    const overlappingLocked = entries.find(
      (entry) =>
        entry.locked &&
        options.author !== "user" &&
        rangesOverlap(entry, resolved)
    );
    if (overlappingLocked) {
      conflicts.push({
        operationIndex: i,
        reason: `Blocked by locked user decision ${overlappingLocked.id}`,
        existingEntryId: overlappingLocked.id
      });
      continue;
    }

    const existingIdx = op.id ? entries.findIndex((e) => e.id === op.id) : -1;
    if (existingIdx >= 0) {
      const existing = entries[existingIdx]!;
      entries[existingIdx] = {
        ...existing,
        start: resolved.start,
        end: resolved.end,
        action: op.action,
        reasonType: op.reasonType ?? existing.reasonType,
        note: op.note ?? existing.note,
        confidence: op.confidence ?? existing.confidence,
        author: options.author,
        locked: op.locked ?? existing.locked,
        sentenceIds: resolved.sentenceIds ?? existing.sentenceIds,
        wordIds: resolved.wordIds ?? existing.wordIds,
        groupId: op.groupId ?? existing.groupId
      };
    } else {
      entries.push({
        id: op.id ?? `dec-${randomUUID().slice(0, 8)}`,
        start: resolved.start,
        end: resolved.end,
        action: op.action,
        reasonType: op.reasonType ?? "manual",
        note: op.note ?? `${op.action} by ${options.author}`,
        confidence: op.confidence ?? (options.author === "user" ? 1 : 0.85),
        author: options.author,
        locked: op.locked ?? (options.author === "user"),
        groupId: op.groupId,
        sentenceIds: resolved.sentenceIds,
        wordIds: resolved.wordIds
      });
    }
    appliedCount += 1;
  }

  const normalized = normalizeEntries(entries, options.durationSec);
  const effectiveRemovals = resolveEffectiveRemovals(normalized);
  const keptSegments = buildOutputSegmentsFromRemovals(options.durationSec, effectiveRemovals);
  const removedSec = Number(effectiveRemovals.reduce((acc, r) => acc + (r.end - r.start), 0).toFixed(3));

  return {
    nextList: {
      version: options.current.version + 1,
      updatedAt: new Date().toISOString(),
      entries: normalized
    },
    appliedCount,
    conflicts,
    removedSec,
    keptSegments
  };
}

export function resolveEffectiveRemovals(entries: DecisionEntry[]): TimeRange[] {
  const keeps = entries.filter((e) => e.action === "keep");
  const removes = entries.filter((e) => e.action === "remove");
  const raw: TimeRange[] = [];

  for (const rem of removes) {
    let slices: TimeRange[] = [{ start: rem.start, end: rem.end }];
    for (const keep of keeps) {
      if (!keep.locked && keep.author === "rule" && rem.author === "user") {
        continue;
      }
      slices = subtractIntervalFromList(slices, keep);
    }
    raw.push(...slices);
  }

  if (raw.length === 0) {
    return [];
  }
  const sorted = raw.filter((r) => r.end - r.start > 0.04).sort((a, b) => a.start - b.start);
  const merged: TimeRange[] = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (!last || item.start > last.end + 0.02) {
      merged.push({ ...item });
    } else {
      last.end = Math.max(last.end, item.end);
    }
  }
  return merged;
}

export function computeKeptSegments(durationSec: number, entries: DecisionEntry[]): OutputSegment[] {
  return buildOutputSegmentsFromRemovals(durationSec, resolveEffectiveRemovals(entries));
}

function resolveOperationSpan(
  op: DecisionOperationInput,
  existing: DecisionEntry[],
  transcript?: TranscriptData,
  candidates?: CandidatesData
): { start: number; end: number; sentenceIds?: string[]; wordIds?: string[] } | undefined {
  if (op.id) {
    const found = existing.find((e) => e.id === op.id);
    if (found && op.start === undefined && op.end === undefined) {
      return { start: found.start, end: found.end, sentenceIds: found.sentenceIds, wordIds: found.wordIds };
    }
  }
  if (op.wordIds && op.wordIds.length > 0 && transcript) {
    const matched = transcript.words.filter((w) => op.wordIds!.includes(w.id));
    if (matched.length === 0) {
      return undefined;
    }
    return {
      start: Math.min(...matched.map((w) => w.start)),
      end: Math.max(...matched.map((w) => w.end)),
      wordIds: matched.map((w) => w.id),
      sentenceIds: Array.from(new Set(matched.map((w) => w.sentenceId)))
    };
  }
  if (op.sentenceIds && op.sentenceIds.length > 0 && transcript) {
    const matched = transcript.sentences.filter((s) => op.sentenceIds!.includes(s.id));
    if (matched.length === 0) {
      return undefined;
    }
    return {
      start: Math.min(...matched.map((s) => s.start)),
      end: Math.max(...matched.map((s) => s.end)),
      sentenceIds: matched.map((s) => s.id),
      wordIds: matched.flatMap((s) => s.wordIds)
    };
  }
  if (op.groupId && candidates) {
    const group = candidates.takeGroups.find((g) => g.id === op.groupId);
    if (!group || group.takes.length === 0) {
      return undefined;
    }
    return {
      start: Math.min(...group.takes.map((t) => t.start)),
      end: Math.max(...group.takes.map((t) => t.end)),
      sentenceIds: group.takes.map((t) => t.sentenceId)
    };
  }
  if (typeof op.start === "number" && typeof op.end === "number" && op.end > op.start) {
    return {
      start: Number(op.start.toFixed(4)),
      end: Number(op.end.toFixed(4))
    };
  }
  return undefined;
}

function normalizeEntries(entries: DecisionEntry[], durationSec: number): DecisionEntry[] {
  return entries
    .map((entry) => ({
      ...entry,
      start: Number(Math.max(0, entry.start).toFixed(4)),
      end: Number(Math.min(durationSec, entry.end).toFixed(4))
    }))
    .filter((entry) => entry.end > entry.start + 0.01)
    .sort((a, b) => a.start - b.start);
}

function subtractIntervalFromList(list: TimeRange[], cut: TimeRange): TimeRange[] {
  const out: TimeRange[] = [];
  for (const item of list) {
    if (cut.end <= item.start || cut.start >= item.end) {
      out.push(item);
      continue;
    }
    if (cut.start > item.start) {
      out.push({ start: item.start, end: cut.start });
    }
    if (cut.end < item.end) {
      out.push({ start: cut.end, end: item.end });
    }
  }
  return out;
}

function rangesOverlap(a: TimeRange, b: TimeRange): boolean {
  return Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.02;
}
