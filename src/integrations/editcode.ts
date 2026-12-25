import type { DecisionList, EditCodeEDL, ProjectRecord } from "../types/index.js";
import { RevoxError } from "../core/safety.js";
import { computeKeptSegments, resolveEffectiveRemovals } from "../decisions/engine.js";

export function exportEditCodeEDL(project: ProjectRecord, decisions: DecisionList): EditCodeEDL {
  const keptRanges = computeKeptSegments(project.source.durationSec, decisions.entries);
  const removedSec = resolveEffectiveRemovals(decisions.entries).reduce((acc, r) => acc + (r.end - r.start), 0);
  const outputDurationSec = keptRanges[keptRanges.length - 1]?.outputEnd ?? 0;

  return {
    format: "revox.edl.v1",
    projectId: project.id,
    createdAt: new Date().toISOString(),
    source: {
      path: project.source.sourcePath,
      sha256: project.source.sha256,
      durationSec: project.source.durationSec,
      fps: project.source.fps,
      sampleRate: project.source.sampleRate
    },
    decisionVersion: decisions.version,
    keptRanges,
    decisions: decisions.entries,
    stats: {
      sourceDurationSec: Number(project.source.durationSec.toFixed(3)),
      outputDurationSec: Number(outputDurationSec.toFixed(3)),
      removedSec: Number(removedSec.toFixed(3)),
      keptCount: keptRanges.length,
      removedCount: decisions.entries.filter((d) => d.action === "remove").length
    }
  };
}

export function importEditCodeEDL(
  rawEdl: EditCodeEDL,
  targetProject: ProjectRecord,
  currentVersion: number
): { decisions: DecisionList; checksumMatched: boolean } {
  if (rawEdl.format !== "revox.edl.v1" || !Array.isArray(rawEdl.decisions)) {
    throw new RevoxError(
      "INVALID_EDITCODE_EDL",
      "Unsupported or malformed EditCode EDL payload.",
      "Provide a valid JSON file with format 'revox.edl.v1'."
    );
  }
  const checksumMatched = rawEdl.source.sha256 === targetProject.source.sha256;
  const clamped = rawEdl.decisions
    .filter((entry) => entry.end > entry.start)
    .map((entry) => ({
      ...entry,
      start: Number(Math.max(0, entry.start).toFixed(4)),
      end: Number(Math.min(targetProject.source.durationSec, entry.end).toFixed(4))
    }));

  return {
    decisions: {
      version: currentVersion + 1,
      updatedAt: new Date().toISOString(),
      entries: clamped
    },
    checksumMatched
  };
}
