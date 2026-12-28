import type {
  DecisionEntry,
  SilenceConfig,
  SpeechRegion,
  WordToken
} from "../types/index.js";
import type { ScreenSample } from "../media/screen.js";
import { measureRangeScreenActivity } from "../media/screen.js";
import { findQuietestPoint, readWavFile } from "../media/wav.js";
import { detectVoiceActivity } from "../speech/vad.js";

export interface SilenceAnalysisResult {
  speechMap: SpeechRegion[];
  proposals: DecisionEntry[];
  noiseFloorDb: number;
  thresholdDb: number;
  vadEngine: string;
  report: {
    pausesFound: number;
    pausesRemoved: number;
    pausesShortened: number;
    screenProtected: number;
    secondsSaved: number;
  };
}

export async function analyzeSilence(
  analysisWavPath: string,
  config: SilenceConfig,
  options: {
    durationSec: number;
    vadModelPath?: string;
    screenSamples?: ScreenSample[];
    screenSamplesPromise?: Promise<ScreenSample[]>;
    words?: WordToken[];
  }
): Promise<SilenceAnalysisResult> {
  const wav = await readWavFile(analysisWavPath);
  const [vad, screenSamples] = await Promise.all([
    detectVoiceActivity(wav.samples, wav.sampleRate, {
      noiseFloorPercentile: config.noiseFloorPercentile,
      speechDbMargin: config.speechDbMargin,
      hangoverSec: Math.max(0.12, config.padAfterSec),
      vadModelPath: options.vadModelPath
    }),
    options.screenSamplesPromise ?? Promise.resolve(options.screenSamples)
  ]);

  const rawRegions: SpeechRegion[] = [];
  if (vad.frames.length > 0) {
    let kind: "speech" | "silence" = vad.frames[0]!.speech ? "speech" : "silence";
    let start = vad.frames[0]!.start;
    let dbs: number[] = [vad.frames[0]!.rmsDb];
    let confs: number[] = [vad.frames[0]!.confidence];

    for (let i = 1; i < vad.frames.length; i += 1) {
      const frame = vad.frames[i]!;
      const frameKind: "speech" | "silence" = frame.speech ? "speech" : "silence";
      if (frameKind === kind) {
        dbs.push(frame.rmsDb);
        confs.push(frame.confidence);
      } else {
        rawRegions.push(buildRegion(rawRegions.length + 1, start, frame.start, kind, dbs, confs));
        kind = frameKind;
        start = frame.start;
        dbs = [frame.rmsDb];
        confs = [frame.confidence];
      }
    }
    const lastEnd = Math.min(options.durationSec, vad.frames[vad.frames.length - 1]!.end);
    rawRegions.push(buildRegion(rawRegions.length + 1, start, lastEnd, kind, dbs, confs));
  }

  const speechMap = mergeShortSpeechIslands(rawRegions, config.minKeptSpeechSec);
  const proposals: DecisionEntry[] = [];
  let pausesFound = 0;
  let pausesRemoved = 0;
  let pausesShortened = 0;
  let screenProtected = 0;
  let secondsSaved = 0;

  for (let i = 0; i < speechMap.length; i += 1) {
    const region = speechMap[i];
    if (!region || region.kind !== "silence") {
      continue;
    }
    const duration = region.end - region.start;
    if (duration < config.minPauseSec) {
      continue;
    }
    pausesFound += 1;

    if (screenSamples && screenSamples.length > 0) {
      const screen = measureRangeScreenActivity(screenSamples, region);
      region.screenActive = screen.active;
      region.screenScore = screen.maxScore;
      if (screen.active) {
        screenProtected += 1;
        if (config.screenDemoAction === "keep") {
          continue;
        }
        if (config.screenDemoAction === "flag") {
          proposals.push({
            id: `sil-${proposals.length + 1}`,
            start: region.start,
            end: region.end,
            action: "unsure",
            reasonType: "silence",
            note: `Silent screen activity detected (score ${screen.maxScore})`,
            confidence: 0.45,
            author: "rule",
            locked: false
          });
          continue;
        }
      }
    }

    const isLeading = i === 0;
    const isTrailing = i === speechMap.length - 1;
    if (isLeading && isTrailing) {
      continue;
    }
    const rawCutStart = isLeading ? region.start : region.start + config.padAfterSec;
    const rawCutEnd = isTrailing ? region.end : region.end - config.padBeforeSec;
    const available = rawCutEnd - rawCutStart;
    if (available <= 0.12) {
      continue;
    }

    let cutStart = rawCutStart;
    let cutEnd = rawCutEnd;
    if (!isLeading && !isTrailing && config.targetPauseSec > 0 && available > config.targetPauseSec) {
      const keepEachSide = config.targetPauseSec / 2;
      cutStart = rawCutStart + keepEachSide;
      cutEnd = rawCutEnd - keepEachSide;
      pausesShortened += 1;
    } else {
      pausesRemoved += 1;
    }

    if (!isLeading) {
      cutStart = findQuietestPoint(wav.samples, wav.sampleRate, Math.max(region.start, cutStart - 0.04), Math.min(cutEnd - 0.05, cutStart + 0.04));
    }
    if (!isTrailing) {
      cutEnd = findQuietestPoint(wav.samples, wav.sampleRate, Math.max(cutStart + 0.05, cutEnd - 0.04), Math.min(region.end, cutEnd + 0.04));
    }

    if (cutEnd - cutStart < 0.1) {
      continue;
    }

    const roundedStart = Number(cutStart.toFixed(4));
    const roundedEnd = Number(cutEnd.toFixed(4));
    proposals.push({
      id: `sil-${proposals.length + 1}`,
      start: roundedStart,
      end: roundedEnd,
      action: "remove",
      reasonType: region.screenActive ? "silence_screen_speedup" : "silence",
      note: region.screenActive
        ? `Silent screen activity (${(roundedEnd - roundedStart).toFixed(2)}s)`
        : `Silence ${(roundedEnd - roundedStart).toFixed(2)}s (avg ${region.avgDb} dBFS)`,
      confidence: Number((1 - region.vadConfidence * 0.5).toFixed(3)),
      author: "rule",
      locked: false
    });
    secondsSaved += roundedEnd - roundedStart;
  }

  const snapped = options.words && options.words.length > 0 ? snapCutsAwayFromWords(proposals, options.words) : proposals;
  const finalSaved = snapped
    .filter((entry) => entry.action === "remove")
    .reduce((acc, entry) => acc + (entry.end - entry.start), 0);

  return {
    speechMap,
    proposals: snapped,
    noiseFloorDb: vad.noiseFloorDb,
    thresholdDb: vad.thresholdDb,
    vadEngine: vad.engine,
    report: {
      pausesFound,
      pausesRemoved,
      pausesShortened,
      screenProtected,
      secondsSaved: Number(finalSaved.toFixed(3))
    }
  };
}

export function snapCutsAwayFromWords(entries: DecisionEntry[], words: WordToken[], marginSec = 0.04): DecisionEntry[] {
  const safe: DecisionEntry[] = [];
  for (const entry of entries) {
    if (entry.action !== "remove") {
      safe.push(entry);
      continue;
    }
    let start = entry.start;
    let end = entry.end;
    let overlapsAll = false;

    for (const word of words) {
      const wStart = Math.max(0, word.start - marginSec);
      const wEnd = word.end + marginSec;
      if (wEnd <= start || wStart >= end) {
        continue;
      }
      if (wStart <= start && wEnd >= end) {
        overlapsAll = true;
        break;
      }
      if (wStart <= start && wEnd < end) {
        start = wEnd;
      } else if (wStart > start && wEnd >= end) {
        end = wStart;
      } else {
        overlapsAll = true;
        break;
      }
    }

    if (!overlapsAll && end - start >= 0.08) {
      safe.push({
        ...entry,
        start: Number(start.toFixed(4)),
        end: Number(end.toFixed(4))
      });
    }
  }
  return safe;
}

function mergeShortSpeechIslands(regions: SpeechRegion[], minKeptSpeechSec: number): SpeechRegion[] {
  const out: SpeechRegion[] = [];
  for (const region of regions) {
    const prev = out[out.length - 1];
    if (!prev) {
      out.push({ ...region });
      continue;
    }
    const prevIsTinySilence = prev.kind === "silence" && prev.end - prev.start < 0.14;
    if (prevIsTinySilence && region.kind === "speech" && out.length >= 2) {
      const before = out[out.length - 2];
      if (before && before.kind === "speech") {
        before.end = region.end;
        before.avgDb = Number(((before.avgDb + region.avgDb) / 2).toFixed(2));
        before.minDb = Math.min(before.minDb, region.minDb);
        before.vadConfidence = Number(((before.vadConfidence + region.vadConfidence) / 2).toFixed(3));
        out.pop();
        continue;
      }
    }
    if (region.kind === "speech" && region.end - region.start < minKeptSpeechSec * 0.4 && region.avgDb < -35) {
      region.kind = "silence";
    }
    if (prev.kind === region.kind) {
      prev.end = region.end;
      prev.avgDb = Number(((prev.avgDb + region.avgDb) / 2).toFixed(2));
      prev.minDb = Math.min(prev.minDb, region.minDb);
      prev.vadConfidence = Number(((prev.vadConfidence + region.vadConfidence) / 2).toFixed(3));
    } else {
      out.push({ ...region });
    }
  }
  return out.map((item, idx) => ({ ...item, id: `reg-${idx + 1}` }));
}

function buildRegion(
  idx: number,
  start: number,
  end: number,
  kind: "speech" | "silence",
  dbs: number[],
  confs: number[]
): SpeechRegion {
  const avgDb = dbs.reduce((a, b) => a + b, 0) / Math.max(1, dbs.length);
  const minDb = Math.min(...dbs);
  const avgConf = confs.reduce((a, b) => a + b, 0) / Math.max(1, confs.length);
  return {
    id: `reg-${idx}`,
    start: Number(start.toFixed(4)),
    end: Number(end.toFixed(4)),
    kind,
    avgDb: Number(avgDb.toFixed(2)),
    minDb: Number(minDb.toFixed(2)),
    vadConfidence: Number(avgConf.toFixed(3))
  };
}
