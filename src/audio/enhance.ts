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

  const beforePromise = measureLoudness(measureTarget, options.config.ffmpegPath, {
    targetLufs: options.settings.targetLufs,
    truePeakDb: options.settings.truePeakDb,
    lra: options.settings.lra,
    signal: options.signal
  });

  const targetSr = await readWavSampleRate(measureTarget);
  const loudnormBase = `loudnorm=I=${options.settings.targetLufs}:TP=${options.settings.truePeakDb}:LRA=${options.settings.lra}`;
  const preWavPath = `${options.outputPath}.pre-${Date.now()}.wav`;

  try {
    let before: LoudnessMetrics;
    let pass1Stats: Record<string, string> | undefined;
    let pass2Input = measureTarget;

    if (preChain.length > 0) {
      const preFilter = `[0:a]${preChain.join(",")},asplit=2[pre][meas];[meas]${loudnormBase}:print_format=json[mnull]`;
      const [measuredBefore, pass1] = await Promise.all([
        beforePromise,
        runBinary(
          options.config.ffmpegPath,
          [
            "-y",
            "-hide_banner",
            "-i",
            measureTarget,
            "-vn",
            "-filter_complex",
            preFilter,
            "-map",
            "[pre]",
            "-acodec",
            "pcm_s16le",
            "-ar",
            String(targetSr),
            preWavPath,
            "-map",
            "[mnull]",
            "-f",
            "null",
            "-"
          ],
          { signal: options.signal }
        )
      ]);
      before = measuredBefore;
      pass1Stats = extractLoudnormJson(pass1.stderr);
      pass2Input = preWavPath;
    } else {
      before = await beforePromise;
      pass1Stats = {
        input_i: String(before.integratedLufs),
        input_tp: String(before.truePeakDb),
        input_lra: String(before.lra),
        input_thresh: String(before.thresholdDb),
        target_offset: String(before.offsetDb)
      };
    }

    let measuredFilter = `${loudnormBase}:print_format=json`;
    if (pass1Stats && Number.isFinite(Number(pass1Stats.input_i)) && Number.isFinite(Number(pass1Stats.input_tp))) {
      measuredFilter =
        `${loudnormBase}` +
        `:measured_I=${pass1Stats.input_i}:measured_TP=${pass1Stats.input_tp}:measured_LRA=${pass1Stats.input_lra}:measured_thresh=${pass1Stats.input_thresh}:offset=${pass1Stats.target_offset}:linear=true:print_format=json`;
    }

    const pass2 = await runBinary(
      options.config.ffmpegPath,
      [
        "-y",
        "-hide_banner",
        "-i",
        pass2Input,
        "-vn",
        "-af",
        `${measuredFilter},aresample=${targetSr}`,
        "-acodec",
        "pcm_s16le",
        "-ar",
        String(targetSr),
        options.outputPath
      ],
      { signal: options.signal }
    );

    const outStats = extractLoudnormJson(pass2.stderr);
    const after: LoudnessMetrics = outStats && Number.isFinite(Number(outStats.output_i))
      ? {
          integratedLufs: toFinite(outStats.output_i, -14),
          truePeakDb: toFinite(outStats.output_tp, -1),
          lra: toFinite(outStats.output_lra, 6),
          thresholdDb: toFinite(outStats.output_thresh, -24),
          offsetDb: toFinite(outStats.target_offset, 0)
        }
      : await measureLoudness(options.outputPath, options.config.ffmpegPath, {
          targetLufs: options.settings.targetLufs,
          truePeakDb: options.settings.truePeakDb,
          lra: options.settings.lra,
          signal: options.signal
        });

    return { outputPath: options.outputPath, originalPreviewPath, before, after };
  } finally {
    await fs.rm(preWavPath, { force: true }).catch(() => undefined);
  }
}

function extractLoudnormJson(stderr: string): Record<string, string> | undefined {
  const jsonMatch = /\{[\s\S]*"input_i"[\s\S]*\}/.exec(stderr);
  if (!jsonMatch) {
    return undefined;
  }
  try {
    return JSON.parse(jsonMatch[0]) as Record<string, string>;
  } catch {
    return undefined;
  }
}

async function readWavSampleRate(filePath: string): Promise<number> {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const header = Buffer.alloc(44);
      const { bytesRead } = await handle.read(header, 0, 44, 0);
      if (bytesRead >= 28 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE") {
        const sr = header.readUInt32LE(24);
        if (sr >= 8000 && sr <= 192000) {
          return sr;
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
  }
  return 48000;
}

function toFinite(raw: string | undefined, fallback: number): number {
  const num = Number.parseFloat(raw ?? "");
  return Number.isFinite(num) ? Number(num.toFixed(2)) : fallback;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
