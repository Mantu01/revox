import fs from "node:fs/promises";
import path from "node:path";
import type { RevoxConfig } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { RevoxError, assertNotSourcePath } from "../core/safety.js";
import { audioCodecArgs } from "../media/encoder.js";
import { probeMedia } from "../media/probe.js";
import { readWavFile } from "../media/wav.js";

export interface AudioSyncResult {
  offsetMs: number;
  endOffsetMs: number;
  driftPpm: number;
  confidence: number;
  snr: number;
}

export async function analyzeAudioSync(
  primaryMediaPath: string,
  externalAudioPath: string,
  workDir: string,
  config: RevoxConfig,
  options: { maxOffsetSec?: number; signal?: AbortSignal } = {}
): Promise<AudioSyncResult> {
  await fs.mkdir(workDir, { recursive: true });
  const wavA = path.join(workDir, `sync-a-${Date.now()}.wav`);
  const wavB = path.join(workDir, `sync-b-${Date.now()}.wav`);
  const sr = 8000;

  try {
    await Promise.all([
      extractMonoWav(primaryMediaPath, wavA, sr, config.ffmpegPath, options.signal),
      extractMonoWav(externalAudioPath, wavB, sr, config.ffmpegPath, options.signal)
    ]);

    const [a, b] = await Promise.all([readWavFile(wavA), readWavFile(wavB)]);
    const durA = a.samples.length / sr;
    const durB = b.samples.length / sr;
    const minDur = Math.min(durA, durB);
    if (minDur < 1.5) {
      throw new RevoxError(
        "AUDIO_TOO_SHORT_FOR_SYNC",
        "Audio tracks must be at least 1.5 seconds long to align reliably.",
        "Provide longer recordings with overlapping speech."
      );
    }

    const maxOffsetSec = Math.min(options.maxOffsetSec ?? 30, minDur * 0.45);
    const windowSec = Math.min(25, minDur * 0.6);
    const startMatch = correlateWindow(a.samples, b.samples, sr, 0, windowSec, maxOffsetSec);

    if (startMatch.confidence < 0.35 || startMatch.snr < 2.0) {
      throw new RevoxError(
        "WEAK_AUDIO_SYNC",
        `Audio correlation too weak to sync safely (confidence=${startMatch.confidence.toFixed(2)}, snr=${startMatch.snr.toFixed(2)}).`,
        "Verify both files contain the same recorded speech or clap marker and retry with a larger maxOffsetSec."
      );
    }

    let endOffsetMs = startMatch.offsetMs;
    let driftPpm = 0;
    if (minDur >= 40) {
      const endStartSec = minDur - windowSec;
      const endMatch = correlateWindow(a.samples, b.samples, sr, endStartSec, windowSec, Math.min(5, maxOffsetSec));
      if (endMatch.confidence >= 0.35 && endMatch.snr >= 1.8) {
        endOffsetMs = endMatch.offsetMs;
        const spanMs = endStartSec * 1000;
        driftPpm = Number((((endOffsetMs - startMatch.offsetMs) / Math.max(1, spanMs)) * 1e6).toFixed(2));
      }
    }

    return {
      offsetMs: Number(startMatch.offsetMs.toFixed(2)),
      endOffsetMs: Number(endOffsetMs.toFixed(2)),
      driftPpm,
      confidence: Number(startMatch.confidence.toFixed(3)),
      snr: Number(startMatch.snr.toFixed(2))
    };
  } finally {
    await Promise.all([
      fs.rm(wavA, { force: true }).catch(() => undefined),
      fs.rm(wavB, { force: true }).catch(() => undefined)
    ]);
  }
}

export async function mergeAudioTracks(options: {
  primaryMediaPath: string;
  secondaryAudioPath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  mode: "replace" | "mix" | "append";
  offsetMs?: number;
  driftPpm?: number;
  duckingDb?: number;
  crossfadeMs?: number;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; durationSec: number }> {
  assertNotSourcePath(options.outputPath, [...options.protectedSourcePaths, options.primaryMediaPath, options.secondaryAudioPath]);
  const primaryFacts = await probeMedia(options.primaryMediaPath, options.config.ffprobePath, options.signal);
  const ext = path.extname(options.outputPath).toLowerCase() || (primaryFacts.hasVideo ? ".mp4" : ".wav");
  const sampleRate = primaryFacts.sampleRate || 48000;
  const channels = Math.min(2, primaryFacts.channels || 2);
  const offsetSec = (options.offsetMs ?? 0) / 1000;
  const driftPpm = options.driftPpm ?? 0;

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const alignChain = buildAlignFilter(offsetSec, driftPpm, sampleRate);
  const args: string[] = ["-y", "-v", "error", "-i", options.primaryMediaPath, "-i", options.secondaryAudioPath];

  if (options.mode === "replace") {
    const filter = `[1:a]${alignChain}[outa]`;
    args.push("-filter_complex", filter);
    if (primaryFacts.hasVideo && ![".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus"].includes(ext)) {
      args.push("-map", "0:v:0", "-map", "[outa]", "-c:v", "copy", ...audioCodecArgs(ext, "standard", sampleRate, channels), "-shortest");
    } else {
      args.push("-map", "[outa]", "-vn", ...audioCodecArgs(ext, "high", sampleRate, channels));
    }
  } else if (options.mode === "mix") {
    const duckRatio = Math.max(2, Math.min(12, Math.abs(options.duckingDb ?? -12) / 2));
    const filter = [
      `[0:a]aresample=${sampleRate},asplit=2[voice][sc]`,
      `[1:a]${alignChain},volume=0.7[bg_raw]`,
      `[bg_raw][sc]sidechaincompress=threshold=0.02:ratio=${duckRatio.toFixed(2)}:attack=20:release=250[bg_ducked]`,
      `[voice][bg_ducked]amix=inputs=2:duration=first:normalize=0[outa]`
    ].join(";");
    args.push("-filter_complex", filter);
    if (primaryFacts.hasVideo && ![".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus"].includes(ext)) {
      args.push("-map", "0:v:0", "-map", "[outa]", "-c:v", "copy", ...audioCodecArgs(ext, "standard", sampleRate, channels));
    } else {
      args.push("-map", "[outa]", "-vn", ...audioCodecArgs(ext, "high", sampleRate, channels));
    }
  } else {
    const fadeSec = Math.max(0.01, (options.crossfadeMs ?? 250) / 1000);
    const filter = `[0:a]aresample=${sampleRate}[a0];[1:a]aresample=${sampleRate}[a1];[a0][a1]acrossfade=d=${fadeSec.toFixed(3)}:c1=tri:c2=tri[outa]`;
    args.push("-filter_complex", filter, "-map", "[outa]", "-vn", ...audioCodecArgs(ext, "high", sampleRate, channels));
  }

  args.push(options.outputPath);
  await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  const outFacts = await probeMedia(options.outputPath, options.config.ffprobePath, options.signal);
  return { outputPath: options.outputPath, durationSec: outFacts.durationSec };
}

function buildAlignFilter(offsetSec: number, driftPpm: number, sampleRate: number): string {
  const parts: string[] = [];
  if (Math.abs(driftPpm) > 15) {
    const factor = 1 + driftPpm / 1e6;
    const adjustedSr = Math.max(8000, Math.round(sampleRate * factor));
    parts.push(`aresample=${sampleRate}`, `asetrate=${adjustedSr}`, `aresample=${sampleRate}`);
  } else {
    parts.push(`aresample=${sampleRate}`);
  }
  if (offsetSec > 0.001) {
    const delayMs = Math.round(offsetSec * 1000);
    parts.push(`adelay=${delayMs}|${delayMs}`);
  } else if (offsetSec < -0.001) {
    parts.push(`atrim=start=${Math.abs(offsetSec).toFixed(4)}`, "asetpts=PTS-STARTPTS");
  }
  return parts.join(",");
}

async function extractMonoWav(
  inputPath: string,
  wavPath: string,
  sampleRate: number,
  ffmpegPath: string,
  signal?: AbortSignal
): Promise<void> {
  await runBinary(
    ffmpegPath,
    ["-y", "-v", "error", "-i", inputPath, "-vn", "-acodec", "pcm_s16le", "-ar", String(sampleRate), "-ac", "1", wavPath],
    { signal }
  );
}

function correlateWindow(
  a: Float32Array,
  b: Float32Array,
  sampleRate: number,
  anchorSec: number,
  windowSec: number,
  maxOffsetSec: number
): { offsetMs: number; confidence: number; snr: number } {
  const hop = Math.round(sampleRate * 0.01);
  const envA = computeEnvelope(a, hop);
  const envB = computeEnvelope(b, hop);
  const anchorEnv = Math.max(0, Math.floor((anchorSec * sampleRate) / hop));
  const winEnv = Math.max(20, Math.floor((windowSec * sampleRate) / hop));
  const maxLagEnv = Math.max(1, Math.floor((maxOffsetSec * sampleRate) / hop));

  const sliceA = envA.subarray(anchorEnv, Math.min(envA.length, anchorEnv + winEnv));
  let bestLagEnv = 0;
  let bestCorr = -1;
  const scores: number[] = [];

  for (let lag = -maxLagEnv; lag <= maxLagEnv; lag += 1) {
    const bStart = anchorEnv - lag;
    if (bStart < 0 || bStart + sliceA.length > envB.length) {
      continue;
    }
    const sliceB = envB.subarray(bStart, bStart + sliceA.length);
    const corr = normalizedCrossCorrelation(sliceA, sliceB);
    scores.push(corr);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLagEnv = lag;
    }
  }

  const median = medianValue(scores);
  const snr = bestCorr / Math.max(0.05, Math.abs(median));

  const coarseOffsetSamples = bestLagEnv * hop;
  const refineSearchSamples = Math.round(sampleRate * 0.04);
  const anchorSample = Math.max(0, Math.floor(anchorSec * sampleRate));
  const refLen = Math.min(Math.floor(Math.min(windowSec, 8) * sampleRate), a.length - anchorSample);
  let bestSampleLag = coarseOffsetSamples;
  let bestFineCorr = -1;

  if (refLen > sampleRate * 0.5) {
    const segA = a.subarray(anchorSample, anchorSample + refLen);
    for (let lag = coarseOffsetSamples - refineSearchSamples; lag <= coarseOffsetSamples + refineSearchSamples; lag += 2) {
      const bStart = anchorSample - lag;
      if (bStart < 0 || bStart + refLen > b.length) {
        continue;
      }
      const segB = b.subarray(bStart, bStart + refLen);
      const corr = normalizedCrossCorrelation(segA, segB);
      if (corr > bestFineCorr) {
        bestFineCorr = corr;
        bestSampleLag = lag;
      }
    }
  }

  return {
    offsetMs: (bestSampleLag / sampleRate) * 1000,
    confidence: Math.max(bestCorr, bestFineCorr),
    snr
  };
}

function computeEnvelope(samples: Float32Array, hop: number): Float32Array {
  const count = Math.floor(samples.length / hop);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    let sum = 0;
    const base = i * hop;
    for (let j = 0; j < hop; j += 1) {
      const v = samples[base + j] ?? 0;
      sum += v * v;
    }
    out[i] = Math.sqrt(sum / hop);
  }
  return out;
}

function normalizedCrossCorrelation(x: Float32Array, y: Float32Array): number {
  const len = Math.min(x.length, y.length);
  if (len === 0) {
    return 0;
  }
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < len; i += 1) {
    meanX += x[i] ?? 0;
    meanY += y[i] ?? 0;
  }
  meanX /= len;
  meanY /= len;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < len; i += 1) {
    const dx = (x[i] ?? 0) - meanX;
    const dy = (y[i] ?? 0) - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom <= 1e-12 ? 0 : num / denom;
}

function medianValue(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
