import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  EnhanceOptions,
  MediaFacts,
  OutputSegment,
  QualityTier,
  RenderOverrides,
  RevoxConfig,
  TimeRange
} from "../types/index.js";
import { runBinary } from "../core/process.js";
import { RevoxError, assertNotSourcePath } from "../core/safety.js";
import {
  audioCodecArgs,
  containerMuxArgs,
  isAudioOnlyExtension,
  parseResolutionPreset,
  videoCodecArgs
} from "./encoder.js";
import { probeMedia } from "./probe.js";

export interface CutRenderOptions {
  sourcePath: string;
  audioOverridePath?: string;
  outputPath: string;
  protectedSourcePaths: string[];
  keptRanges: TimeRange[];
  fps: number;
  sampleRate: number;
  channels: number;
  hasVideo: boolean;
  hasAudio: boolean;
  outputType?: "video" | "audio" | "both";
  quality?: QualityTier;
  fadeSec?: number;
  encoder?: string;
  enhance?: EnhanceOptions;
  overrides?: RenderOverrides;
  burnSubtitlesPath?: string;
  workDir: string;
  config: RevoxConfig;
  signal?: AbortSignal;
}

export interface CutRenderResult {
  outputPath: string;
  segments: OutputSegment[];
  outputDurationSec: number;
}

export interface JoinClipConversion {
  file: string;
  changes: string[];
}

export function snapRangesToGrid(
  ranges: TimeRange[],
  fps: number,
  sampleRate: number,
  hasVideo: boolean,
  durationSec: number
): OutputSegment[] {
  const step = hasVideo && fps > 0 ? 1 / fps : 1 / Math.max(1, sampleRate);
  const result: OutputSegment[] = [];
  let outputCursor = 0;

  for (let i = 0; i < ranges.length; i += 1) {
    const raw = ranges[i];
    if (!raw) {
      continue;
    }
    const start = Math.max(0, Math.round(raw.start / step) * step);
    const end = Math.min(durationSec, Math.round(raw.end / step) * step);
    const dur = Math.round((end - start) / step) * step;
    if (dur <= step * 0.5) {
      continue;
    }
    const snappedEnd = Number((start + dur).toFixed(6));
    const snappedStart = Number(start.toFixed(6));
    const outStart = Number(outputCursor.toFixed(6));
    const outEnd = Number((outputCursor + dur).toFixed(6));
    result.push({
      id: `seg-${i + 1}`,
      sourceStart: snappedStart,
      sourceEnd: snappedEnd,
      outputStart: outStart,
      outputEnd: outEnd
    });
    outputCursor = outEnd;
  }
  return result;
}

export async function renderCutSegments(options: CutRenderOptions): Promise<CutRenderResult> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const ext = path.extname(options.outputPath).toLowerCase() || ".mp4";
  const wantsVideo =
    options.hasVideo &&
    options.outputType !== "audio" &&
    !isAudioOnlyExtension(ext);
  const wantsAudio = options.hasAudio && options.outputType !== "video" && ext !== ".gif";

  if (!wantsVideo && !wantsAudio) {
    throw new RevoxError(
      "NO_OUTPUT_STREAMS",
      "Requested outputType does not match available streams in the media.",
      "Choose outputType 'audio', 'video', or 'both' matching the source streams."
    );
  }

  const targetFps = options.overrides?.fps ?? options.fps;
  const targetSr = options.overrides?.sampleRate ?? options.sampleRate;
  const targetCh = options.overrides?.channels ?? options.channels;

  const segments = snapRangesToGrid(
    options.keptRanges,
    targetFps,
    targetSr,
    wantsVideo,
    Math.max(...options.keptRanges.map((r) => r.end), 0) + 1
  );

  if (segments.length === 0) {
    throw new RevoxError(
      "EMPTY_OUTPUT",
      "All segments were removed; nothing remains to render.",
      "Restore at least one kept segment before exporting."
    );
  }

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  await fs.mkdir(options.workDir, { recursive: true });

  const fadeSec = options.fadeSec ?? 0.015;
  const totalSourceEnd = Math.max(...segments.map((s) => s.sourceEnd));
  const useSeparateAudio = Boolean(options.audioOverridePath && wantsAudio);
  const audioInputIdx = useSeparateAudio ? 1 : 0;
  const filterLines: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const segDur = seg.sourceEnd - seg.sourceStart;
    if (wantsVideo) {
      filterLines.push(
        `[0:v]trim=start=${seg.sourceStart.toFixed(6)}:end=${seg.sourceEnd.toFixed(6)},setpts=PTS-STARTPTS[v${i}]`
      );
    }
    if (wantsAudio) {
      const fades: string[] = [];
      const activeFade = Math.min(fadeSec, segDur * 0.25);
      if (activeFade >= 0.002) {
        if (i > 0 || seg.sourceStart > 0.02) {
          fades.push(`afade=t=in:st=0:d=${activeFade.toFixed(4)}`);
        }
        if (i < segments.length - 1 || seg.sourceEnd < totalSourceEnd - 0.02) {
          const outStart = Math.max(0, segDur - activeFade);
          fades.push(`afade=t=out:st=${outStart.toFixed(4)}:d=${activeFade.toFixed(4)}`);
        }
      }
      const fadeChain = fades.length > 0 ? `,${fades.join(",")}` : "";
      filterLines.push(
        `[${audioInputIdx}:a]atrim=start=${seg.sourceStart.toFixed(6)}:end=${seg.sourceEnd.toFixed(6)},asetpts=PTS-STARTPTS${fadeChain}[a${i}]`
      );
    }
  }

  const concatInputs = segments
    .map((_, i) => `${wantsVideo ? `[v${i}]` : ""}${wantsAudio ? `[a${i}]` : ""}`)
    .join("");
  const mapArgs: string[] = [];

  const videoPostFilters: string[] = [];
  const res = parseResolutionPreset(options.overrides?.resolution);
  if (res) {
    videoPostFilters.push(
      `scale=${res.width}:${res.height}:force_original_aspect_ratio=decrease`,
      `pad=${res.width}:${res.height}:(ow-iw)/2:(oh-ih)/2`
    );
  } else {
    videoPostFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
  }
  if (options.overrides?.fps) {
    videoPostFilters.push(`fps=${options.overrides.fps}`);
  }
  videoPostFilters.push("setsar=1");
  if (options.burnSubtitlesPath) {
    videoPostFilters.push(`subtitles='${escapeFilterPath(options.burnSubtitlesPath)}'`);
  }

  if (wantsVideo) {
    if (wantsAudio) {
      filterLines.push(`${concatInputs}concat=n=${segments.length}:v=1:a=1[raw_v][raw_a]`);
    } else {
      filterLines.push(`${concatInputs}concat=n=${segments.length}:v=1:a=0[raw_v]`);
    }

    if (ext === ".gif") {
      const gifFps = Math.min(20, Math.max(8, Math.round(options.overrides?.fps ?? 15)));
      filterLines.push(
        `[raw_v]fps=${gifFps},scale='min(720,iw)':-1:flags=lanczos,split[g0][g1];[g0]palettegen[gp];[g1][gp]paletteuse[outv]`
      );
    } else {
      filterLines.push(`[raw_v]${videoPostFilters.join(",")}[outv]`);
    }
    mapArgs.push("-map", "[outv]");
  } else if (wantsAudio) {
    filterLines.push(`${concatInputs}concat=n=${segments.length}:v=0:a=1[raw_a]`);
  }

  if (wantsAudio) {
    if (options.enhance) {
      filterLines.push(`[raw_a]${buildEnhanceChain(options.enhance)}[outa]`);
      mapArgs.push("-map", "[outa]");
    } else {
      mapArgs.push("-map", "[raw_a]");
    }
  }

  const filterScriptPath = path.join(options.workDir, `filter-${randomUUID().slice(0, 8)}.txt`);
  await fs.writeFile(filterScriptPath, filterLines.join(";\n"), "utf8");

  const inputs = ["-i", options.sourcePath];
  if (useSeparateAudio && options.audioOverridePath) {
    inputs.push("-i", options.audioOverridePath);
  }

  const quality = options.quality ?? "standard";
  const args = [
    "-y",
    "-v",
    "error",
    ...inputs,
    "-/filter_complex",
    filterScriptPath,
    ...mapArgs,
    ...(wantsVideo ? videoCodecArgs(options.encoder ?? "libx264", quality, ext, options.overrides) : ["-vn"]),
    ...(wantsAudio ? audioCodecArgs(ext, quality, targetSr, targetCh, options.overrides) : ["-an"]),
    ...containerMuxArgs(ext),
    options.outputPath
  ];

  try {
    await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  } finally {
    await fs.rm(filterScriptPath, { force: true }).catch(() => undefined);
  }

  const outputDurationSec = segments[segments.length - 1]?.outputEnd ?? 0;
  return { outputPath: options.outputPath, segments, outputDurationSec };
}

export async function joinClips(options: {
  inputs: string[];
  outputPath: string;
  protectedSourcePaths: string[];
  quality?: QualityTier;
  crossfadeMs?: number;
  targetWidth?: number;
  targetHeight?: number;
  targetFps?: number;
  targetSampleRate?: number;
  targetChannels?: number;
  overrides?: RenderOverrides;
  workDir: string;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; conversions: JoinClipConversion[]; durationSec: number }> {
  assertNotSourcePath(options.outputPath, [...options.protectedSourcePaths, ...options.inputs]);
  if (options.inputs.length === 0) {
    throw new RevoxError("NO_CLIPS_TO_JOIN", "At least one input clip is required.", "Provide one or more media paths.");
  }

  const factsList: MediaFacts[] = [];
  for (const input of options.inputs) {
    factsList.push(await probeMedia(input, options.config.ffprobePath, options.signal));
  }

  const firstVideo = factsList.find((f) => f.hasVideo);
  const firstAudio = factsList.find((f) => f.hasAudio);
  const ext = path.extname(options.outputPath).toLowerCase() || ".mp4";
  const hasAnyVideo = Boolean(firstVideo) && !isAudioOnlyExtension(ext);
  const hasAnyAudio = Boolean(firstAudio) && ext !== ".gif";

  const res = parseResolutionPreset(options.overrides?.resolution);
  const targetWidth = res?.width ?? options.targetWidth ?? firstVideo?.width ?? 1280;
  const targetHeight = res?.height ?? options.targetHeight ?? firstVideo?.height ?? 720;
  const targetFps = options.overrides?.fps ?? options.targetFps ?? Math.round(firstVideo?.fps ?? 30);
  const targetSr = options.overrides?.sampleRate ?? options.targetSampleRate ?? firstAudio?.sampleRate ?? 48000;
  const targetCh = options.overrides?.channels ?? options.targetChannels ?? Math.min(2, firstAudio?.channels ?? 2);

  const conversions: JoinClipConversion[] = [];
  const filterLines: string[] = [];
  const args: string[] = ["-y", "-v", "error"];

  for (let i = 0; i < factsList.length; i += 1) {
    const fact = factsList[i];
    if (!fact) {
      continue;
    }
    args.push("-i", fact.sourcePath);
    const changes: string[] = [];

    if (hasAnyVideo) {
      if (fact.hasVideo) {
        if (fact.width !== targetWidth || fact.height !== targetHeight) {
          changes.push(`resized ${fact.width}x${fact.height} -> ${targetWidth}x${targetHeight}`);
        }
        if (Math.abs(fact.fps - targetFps) > 0.25) {
          changes.push(`fps ${fact.fps} -> ${targetFps}`);
        }
        filterLines.push(
          `[${i}:v]fps=${targetFps},scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,setpts=PTS-STARTPTS[v${i}]`
        );
      } else {
        changes.push(`generated black video ${targetWidth}x${targetHeight}@${targetFps}fps for audio-only clip`);
        filterLines.push(
          `color=c=black:s=${targetWidth}x${targetHeight}:r=${targetFps}:d=${fact.durationSec.toFixed(3)},format=yuv420p[v${i}]`
        );
      }
    }

    if (hasAnyAudio) {
      if (fact.hasAudio) {
        if (fact.sampleRate !== targetSr) {
          changes.push(`sample rate ${fact.sampleRate} -> ${targetSr}`);
        }
        if (fact.channels !== targetCh) {
          changes.push(`channels ${fact.channels} -> ${targetCh}`);
        }
        const layout = targetCh === 1 ? "mono" : "stereo";
        filterLines.push(
          `[${i}:a]aresample=${targetSr},aformat=sample_fmts=fltp:channel_layouts=${layout},asetpts=PTS-STARTPTS[a${i}]`
        );
      } else {
        changes.push(`generated silent audio track ${targetSr}Hz`);
        const layout = targetCh === 1 ? "mono" : "stereo";
        filterLines.push(
          `anullsrc=r=${targetSr}:cl=${layout}:d=${fact.durationSec.toFixed(3)}[a${i}]`
        );
      }
    }

    if (changes.length > 0) {
      conversions.push({ file: fact.fileName, changes });
    }
  }

  const mapArgs: string[] = [];
  if (hasAnyVideo) {
    const vInputs = factsList.map((_, i) => `[v${i}]`).join("");
    filterLines.push(`${vInputs}concat=n=${factsList.length}:v=1:a=0[outv]`);
    mapArgs.push("-map", "[outv]");
  }
  if (hasAnyAudio) {
    const crossfadeSec = Math.max(0, (options.crossfadeMs ?? 0) / 1000);
    if (crossfadeSec > 0.005 && !hasAnyVideo && factsList.length > 1) {
      let current = "[a0]";
      for (let i = 1; i < factsList.length; i += 1) {
        const nextLabel = i === factsList.length - 1 ? "[outa]" : `[ax${i}]`;
        filterLines.push(`${current}[a${i}]acrossfade=d=${crossfadeSec.toFixed(3)}:c1=tri:c2=tri${nextLabel}`);
        current = nextLabel;
      }
    } else {
      const aInputs = factsList.map((_, i) => `[a${i}]`).join("");
      filterLines.push(`${aInputs}concat=n=${factsList.length}:v=0:a=1[outa]`);
    }
    mapArgs.push("-map", "[outa]");
  }

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  await fs.mkdir(options.workDir, { recursive: true });
  const filterScriptPath = path.join(options.workDir, `join-filter-${randomUUID().slice(0, 8)}.txt`);
  await fs.writeFile(filterScriptPath, filterLines.join(";\n"), "utf8");

  const quality = options.quality ?? "standard";
  args.push(
    "-/filter_complex",
    filterScriptPath,
    ...mapArgs,
    ...(hasAnyVideo ? videoCodecArgs("libx264", quality, ext, options.overrides) : ["-vn"]),
    ...(hasAnyAudio ? audioCodecArgs(ext, quality, targetSr, targetCh, options.overrides) : ["-an"]),
    ...containerMuxArgs(ext),
    options.outputPath
  );

  try {
    await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  } finally {
    await fs.rm(filterScriptPath, { force: true }).catch(() => undefined);
  }

  const outFacts = await probeMedia(options.outputPath, options.config.ffprobePath, options.signal);
  return { outputPath: options.outputPath, conversions, durationSec: outFacts.durationSec };
}

export function buildEnhanceChain(options: EnhanceOptions): string {
  const filters: string[] = [];
  if (options.highpassHz > 0) {
    filters.push(`highpass=f=${options.highpassHz}`);
  }
  if (options.denoise) {
    filters.push(`afftdn=nr=${Math.max(3, Math.min(30, options.denoiseStrength))}:nf=-25`);
  }
  if (options.compress) {
    filters.push("acompressor=threshold=-20dB:ratio=2.5:attack=15:release=150:makeup=2dB");
  }
  filters.push(`loudnorm=I=${options.targetLufs}:TP=${options.truePeakDb}:LRA=${options.lra}`);
  return filters.join(",");
}

export function escapeFilterPath(filePath: string): string {
  return path.resolve(filePath).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
