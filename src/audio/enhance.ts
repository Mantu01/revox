import fs from "node:fs/promises";
import path from "node:path";
import type { EnhanceOptions, RevoxConfig, TimeRange } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { assertNotSourcePath } from "../core/safety.js";

export interface LoudnessMetrics {
  integratedLufs: number;
  truePeakDb: number;
  lra: number;
  thresholdDb: number;
  offsetDb: number;
}

export async function measureLoudness(
  inputPath: string,
  ffmpegPath = "ffmpeg",
  options: { targetLufs?: number; truePeakDb?: number; lra?: number; signal?: AbortSignal } = {}
): Promise<LoudnessMetrics> {
  const i = options.targetLufs ?? -14;
  const tp = options.truePeakDb ?? -1;
  const lra = options.lra ?? 7;

  const { stderr } = await runBinary(
    ffmpegPath,
    [
      "-hide_banner",
      "-i",
      inputPath,
      "-vn",
      "-af",
      `loudnorm=I=${i}:TP=${tp}:LRA=${lra}:print_format=json`,
      "-f",
      "null",
      "-"
    ],
    { signal: options.signal }
  );

  const jsonMatch = /\{[\s\S]*"input_i"[\s\S]*\}/.exec(stderr);
  if (!jsonMatch) {
    return { integratedLufs: -23, truePeakDb: -2, lra: 6, thresholdDb: -33, offsetDb: 0 };
  }
  try {
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, string>;
    return {
      integratedLufs: toFinite(parsed.input_i, -23),
      truePeakDb: toFinite(parsed.input_tp, -2),
      lra: toFinite(parsed.input_lra, 6),
      thresholdDb: toFinite(parsed.input_thresh, -33),
      offsetDb: toFinite(parsed.target_offset, 0)
    };
  } catch {
    return { integratedLufs: -23, truePeakDb: -2, lra: 6, thresholdDb: -33, offsetDb: 0 };
  }
}

export async function enhanceAudio(options: {
  inputWavPath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  settings: EnhanceOptions;
  previewRange?: TimeRange;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; originalPreviewPath?: string; before: LoudnessMetrics; after: LoudnessMetrics }> {
  assertNotSourcePath(options.outputPath, [...options.protectedSourcePaths, options.inputWavPath]);
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const trimArgs = options.previewRange
    ? ["-ss", options.previewRange.start.toFixed(4), "-to", options.previewRange.end.toFixed(4)]
    : [];

  let originalPreviewPath: string | undefined;
  let measureTarget = options.inputWavPath;

  if (options.previewRange) {
    const ext = path.extname(options.outputPath) || ".wav";
    originalPreviewPath = options.outputPath.replace(new RegExp(`${escapeRegex(ext)}$`), `-original${ext}`);
    assertNotSourcePath(originalPreviewPath, [...options.protectedSourcePaths, options.inputWavPath]);
    await runBinary(
      options.config.ffmpegPath,
      ["-y", "-v", "error", ...trimArgs, "-i", options.inputWavPath, "-acodec", "pcm_s16le", originalPreviewPath],
      { signal: options.signal }
    );
    measureTarget = originalPreviewPath;
  }

  const preChain: string[] = [];
  if (options.settings.highpassHz > 0) {
    preChain.push(`highpass=f=${options.settings.highpassHz}`);
  }
  if (options.settings.denoise) {
    preChain.push(`afftdn=nr=${Math.max(3, Math.min(30, options.settings.denoiseStrength))}:nf=-25`);
  }
  if (options.settings.compress) {
    preChain.push("acompressor=threshold=-20dB:ratio=2.5:attack=15:release=150:makeup=2dB");
  }

  const before = await measureLoudness(measureTarget, options.config.ffmpegPath, {
    targetLufs: options.settings.targetLufs,
    truePeakDb: options.settings.truePeakDb,
    lra: options.settings.lra,
    signal: options.signal
  });

  const loudnormPass1 = [
    ...preChain,
    `loudnorm=I=${options.settings.targetLufs}:TP=${options.settings.truePeakDb}:LRA=${options.settings.lra}:print_format=json`
  ].join(",");

  const pass1 = await runBinary(
    options.config.ffmpegPath,
    ["-hide_banner", "-i", measureTarget, "-vn", "-af", loudnormPass1, "-f", "null", "-"],
    { signal: options.signal }
  );

  let measuredFilter = `loudnorm=I=${options.settings.targetLufs}:TP=${options.settings.truePeakDb}:LRA=${options.settings.lra}`;
  const jsonMatch = /\{[\s\S]*"input_i"[\s\S]*\}/.exec(pass1.stderr);
  if (jsonMatch) {
    try {
      const m = JSON.parse(jsonMatch[0]) as Record<string, string>;
      if (Number.isFinite(Number(m.input_i)) && Number.isFinite(Number(m.input_tp))) {
        measuredFilter =
          `loudnorm=I=${options.settings.targetLufs}:TP=${options.settings.truePeakDb}:LRA=${options.settings.lra}` +
          `:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
      }
    } catch {
    }
  }

  const finalChain = [...preChain, measuredFilter].join(",");
  await runBinary(
    options.config.ffmpegPath,
    ["-y", "-v", "error", "-i", measureTarget, "-vn", "-af", finalChain, "-acodec", "pcm_s16le", options.outputPath],
    { signal: options.signal }
  );

  const after = await measureLoudness(options.outputPath, options.config.ffmpegPath, {
    targetLufs: options.settings.targetLufs,
    truePeakDb: options.settings.truePeakDb,
    lra: options.settings.lra,
    signal: options.signal
  });

  return { outputPath: options.outputPath, originalPreviewPath, before, after };
}

function toFinite(raw: string | undefined, fallback: number): number {
  const num = Number.parseFloat(raw ?? "");
  return Number.isFinite(num) ? Number(num.toFixed(2)) : fallback;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
