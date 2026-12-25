import type {
  CandidatesData,
  DecisionList,
  ProjectRecord,
  QualityIssue,
  RevoxConfig,
  TranscriptData
} from "../types/index.js";
import { measureLoudness } from "../audio/enhance.js";
import { verifyDecisions } from "./verify.js";

export interface QualityCheckResult {
  passed: boolean;
  score: number;
  issues: QualityIssue[];
  stats: {
    durationSec: number;
    outputDurationSec: number;
    removedSec: number;
    streamOffsetFrames: number;
    integratedLufs?: number;
    truePeakDb?: number;
  };
}

export async function runQualityCheck(options: {
  project: ProjectRecord;
  decisions: DecisionList;
  transcript?: TranscriptData;
  candidates?: CandidatesData;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<QualityCheckResult> {
  const issues: QualityIssue[] = [];
  const verification = verifyDecisions({
    entries: options.decisions.entries,
    durationSec: options.project.source.durationSec,
    transcript: options.transcript,
    candidates: options.candidates,
    config: options.config
  });

  for (const err of verification.errors) {
    issues.push({
      severity: "error",
      code: "DECISION_VERIFICATION_ERROR",
      message: err,
      suggestion: "Adjust or unlock the affected decision entry before final render."
    });
  }

  for (const warn of verification.warnings) {
    issues.push({
      severity: "warning",
      code: "DECISION_WARNING",
      message: warn,
      suggestion: "Review unsure items or large cuts in Review Studio."
    });
  }

  const fps = Math.max(1, options.project.source.fps);
  const offsetFrames = Number((Math.abs(options.project.source.streamOffsetSec) * fps).toFixed(2));
  if (options.project.source.isVfr && !options.project.working.cfrVideoPath) {
    issues.push({
      severity: "error",
      code: "UNNORMALIZED_VFR",
      message: "Source video uses variable frame rate without a constant-rate working copy.",
      suggestion: "Re-import or normalize the video to CFR to avoid audio sync drift."
    });
  }
  if (offsetFrames > 1.0) {
    issues.push({
      severity: "warning",
      code: "AUDIO_VIDEO_OFFSET",
      message: `Stream start offset is ${offsetFrames} frames (${options.project.source.streamOffsetSec}s).`,
      suggestion: "Verify sync in preview or apply audio_sync offset correction."
    });
  }

  if (options.transcript && options.transcript.untranscribedRegions.length > 0) {
    issues.push({
      severity: "warning",
      code: "UNTRANSCRIBED_SPEECH",
      message: `${options.transcript.untranscribedRegions.length} speech region(s) produced no transcript words.`,
      timeSec: options.transcript.untranscribedRegions[0]?.start,
      suggestion: "Inspect those regions manually or retry transcription with a larger Whisper model."
    });
  }

  let integratedLufs: number | undefined;
  let truePeakDb: number | undefined;
  const audioTarget = options.project.working.enhancedAudioPath ?? options.project.working.audioWavPath;
  if (options.project.source.hasAudio && audioTarget) {
    const loud = await measureLoudness(audioTarget, options.config.ffmpegPath, { signal: options.signal });
    integratedLufs = loud.integratedLufs;
    truePeakDb = loud.truePeakDb;
    if (loud.integratedLufs < -21 || loud.integratedLufs > -10) {
      issues.push({
        severity: "info",
        code: "LOUDNESS_OUT_OF_TARGET",
        message: `Audio loudness is ${loud.integratedLufs} LUFS (target about -14 LUFS).`,
        suggestion: "Run audio_enhance or enable voice polish during export."
      });
    }
    if (loud.truePeakDb > -0.3) {
      issues.push({
        severity: "warning",
        code: "TRUE_PEAK_HOT",
        message: `True peak reaches ${loud.truePeakDb} dBTP (recommended <= -1 dBTP).`,
        suggestion: "Enable voice polish to clamp peaks safely at -1 dBTP."
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  const score = Math.max(0, 100 - errorCount * 30 - warningCount * 10);

  return {
    passed: errorCount === 0,
    score,
    issues,
    stats: {
      durationSec: options.project.source.durationSec,
      outputDurationSec: Number(Math.max(0, options.project.source.durationSec - verification.removedSec).toFixed(3)),
      removedSec: verification.removedSec,
      streamOffsetFrames: offsetFrames,
      integratedLufs,
      truePeakDb
    }
  };
}
