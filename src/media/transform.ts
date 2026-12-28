import fs from "node:fs/promises";
import path from "node:path";
import type {
  EnhanceOptions,
  MediaFacts,
  QualityTier,
  RenderOverrides,
  RevoxConfig
} from "../types/index.js";
import { AUDIO_ENHANCE_PRESETS, DEFAULT_ENHANCE_OPTIONS } from "../core/config.js";
import { runBinary } from "../core/process.js";
import { RevoxError, assertNotSourcePath } from "../core/safety.js";
import { buildEnhanceChain, escapeFilterPath } from "./cut-join.js";
import {
  audioCodecArgs,
  containerMuxArgs,
  detectVideoEncoder,
  isAudioOnlyExtension,
  parseResolutionPreset,
  videoCodecArgs
} from "./encoder.js";
import { probeMedia } from "./probe.js";

export interface VideoEditOptions {
  sourcePath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  trim?: { start: number; end: number };
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:5" | "4:3";
  crop?: { width: number; height: number; x?: number; y?: number };
  resolution?: string;
  rotateDeg?: 0 | 90 | 180 | 270;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  speed?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  muteAudio?: boolean;
  burnSubtitlesPath?: string;
  quality?: QualityTier;
  overrides?: RenderOverrides;
  encoder?: string;
  config: RevoxConfig;
  signal?: AbortSignal;
}

export interface AudioEditOptions {
  sourcePath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  trim?: { start: number; end: number };
  gainDb?: number;
  speed?: number;
  pitchSemitones?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  preset?: "podcast" | "youtube" | "broadcast" | "clean_voice" | "raw";
  enhance?: Partial<EnhanceOptions>;
  quality?: QualityTier;
  overrides?: RenderOverrides;
  config: RevoxConfig;
  signal?: AbortSignal;
}

export interface ConvertMediaOptions {
  sourcePath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  extractAudio?: boolean;
  stripVideo?: boolean;
  stripAudio?: boolean;
  streamCopy?: boolean;
  quality?: QualityTier;
  overrides?: RenderOverrides;
  encoder?: string;
  config: RevoxConfig;
  signal?: AbortSignal;
}

export async function convertMedia(options: ConvertMediaOptions): Promise<{
  outputPath: string;
  facts: MediaFacts;
}> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const srcFacts = await probeMedia(options.sourcePath, options.config.ffprobePath, options.signal);
  const ext = path.extname(options.outputPath).toLowerCase() || ".mp4";
  const audioOnlyTarget = isAudioOnlyExtension(ext) || Boolean(options.extractAudio) || Boolean(options.stripVideo);
  const wantsVideo = srcFacts.hasVideo && !audioOnlyTarget;
  const wantsAudio = srcFacts.hasAudio && !options.stripAudio && ext !== ".gif";

  if (!wantsVideo && !wantsAudio) {
    throw new RevoxError(
      "NO_MATCHING_STREAMS",
      `Source media cannot produce requested target format ${ext}.`,
      "Select an audio format for audio-only sources or disable stripAudio/stripVideo."
    );
  }

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  const quality = options.quality ?? "standard";
  const args: string[] = ["-y", "-v", "error", "-i", options.sourcePath];

  if (options.streamCopy && !options.overrides?.resolution && !options.overrides?.fps && ext !== ".gif") {
    args.push(
      ...(wantsVideo ? ["-c:v", "copy"] : ["-vn"]),
      ...(wantsAudio ? ["-c:a", "copy"] : ["-an"]),
      ...containerMuxArgs(ext),
      options.outputPath
    );
    await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
    return {
      outputPath: options.outputPath,
      facts: await probeMedia(options.outputPath, options.config.ffprobePath, options.signal)
    };
  }

  const vFilters: string[] = [];
  if (wantsVideo) {
    if (ext === ".gif") {
      const gifFps = Math.min(20, Math.max(8, Math.round(options.overrides?.fps ?? 15)));
      vFilters.push(`fps=${gifFps},scale='min(720,iw)':-1:flags=lanczos,split[g0][g1];[g0]palettegen[gp];[g1][gp]paletteuse`);
    } else {
      const res = parseResolutionPreset(options.overrides?.resolution);
      if (res) {
        vFilters.push(
          `scale=${res.width}:${res.height}:force_original_aspect_ratio=decrease`,
          `pad=${res.width}:${res.height}:(ow-iw)/2:(oh-ih)/2`
        );
      } else {
        vFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
      }
      if (options.overrides?.fps) {
        vFilters.push(`fps=${options.overrides.fps}`);
      }
      vFilters.push("setsar=1");
    }
  }

  if (vFilters.length > 0) {
    args.push(ext === ".gif" ? "-filter_complex" : "-vf", vFilters.join(","));
  }

  let encoder = "libx264";
  if (wantsVideo) {
    const detected = await detectVideoEncoder(options.config.ffmpegPath, options.signal);
    encoder = options.encoder ?? detected;
  }
  args.push(
    ...(wantsVideo ? videoCodecArgs(encoder, quality, ext, options.overrides) : ["-vn"]),
    ...(wantsAudio ? audioCodecArgs(ext, quality, srcFacts.sampleRate, srcFacts.channels, options.overrides) : ["-an"]),
    ...containerMuxArgs(ext),
    options.outputPath
  );

  await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  return {
    outputPath: options.outputPath,
    facts: await probeMedia(options.outputPath, options.config.ffprobePath, options.signal)
  };
}

export async function editVideo(options: VideoEditOptions): Promise<{
  outputPath: string;
  facts: MediaFacts;
}> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const srcFacts = await probeMedia(options.sourcePath, options.config.ffprobePath, options.signal);
  if (!srcFacts.hasVideo) {
    throw new RevoxError("NO_VIDEO_STREAM", "Target media has no video stream.", "Use audio_edit for audio-only files.");
  }

  const ext = path.extname(options.outputPath).toLowerCase() || ".mp4";
  const wantsAudio = srcFacts.hasAudio && !options.muteAudio && ext !== ".gif";
  const speed = clampSpeed(options.speed ?? 1);
  const start = Math.max(0, options.trim?.start ?? 0);
  const end = Math.min(srcFacts.durationSec, options.trim?.end ?? srcFacts.durationSec);
  const outDur = Math.max(0.05, (end - start) / speed);

  const vFilters: string[] = [];
  if (options.crop) {
    const xExpr = options.crop.x !== undefined ? String(options.crop.x) : "(iw-ow)/2";
    const yExpr = options.crop.y !== undefined ? String(options.crop.y) : "(ih-oh)/2";
    vFilters.push(`crop=${options.crop.width}:${options.crop.height}:${xExpr}:${yExpr}`);
  } else if (options.aspectRatio) {
    vFilters.push(buildAspectCropFilter(options.aspectRatio));
  }

  if (options.rotateDeg === 90) {
    vFilters.push("transpose=1");
  } else if (options.rotateDeg === 180) {
    vFilters.push("transpose=1,transpose=1");
  } else if (options.rotateDeg === 270) {
    vFilters.push("transpose=2");
  }
  if (options.flipHorizontal) {
    vFilters.push("hflip");
  }
  if (options.flipVertical) {
    vFilters.push("vflip");
  }

  const res = parseResolutionPreset(options.overrides?.resolution ?? options.resolution);
  if (res) {
    vFilters.push(
      `scale=${res.width}:${res.height}:force_original_aspect_ratio=decrease`,
      `pad=${res.width}:${res.height}:(ow-iw)/2:(oh-ih)/2`
    );
  } else {
    vFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
  }
  vFilters.push("setsar=1");

  if (Math.abs(speed - 1) > 0.005) {
    vFilters.push(`setpts=${(1 / speed).toFixed(6)}*PTS`);
  }
  if (options.overrides?.fps) {
    vFilters.push(`fps=${options.overrides.fps}`);
  }
  if (options.fadeInSec && options.fadeInSec > 0) {
    vFilters.push(`fade=t=in:st=0:d=${options.fadeInSec.toFixed(3)}`);
  }
  if (options.fadeOutSec && options.fadeOutSec > 0) {
    const st = Math.max(0, outDur - options.fadeOutSec);
    vFilters.push(`fade=t=out:st=${st.toFixed(3)}:d=${options.fadeOutSec.toFixed(3)}`);
  }
  if (options.burnSubtitlesPath) {
    vFilters.push(`subtitles='${escapeFilterPath(options.burnSubtitlesPath)}'`);
  }

  const aFilters: string[] = [];
  if (wantsAudio) {
    if (Math.abs(speed - 1) > 0.005) {
      aFilters.push(...buildAtempoChain(speed));
    }
    if (options.fadeInSec && options.fadeInSec > 0) {
      aFilters.push(`afade=t=in:st=0:d=${options.fadeInSec.toFixed(3)}`);
    }
    if (options.fadeOutSec && options.fadeOutSec > 0) {
      const st = Math.max(0, outDur - options.fadeOutSec);
      aFilters.push(`afade=t=out:st=${st.toFixed(3)}:d=${options.fadeOutSec.toFixed(3)}`);
    }
  }

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  const quality = options.quality ?? "standard";
  const trimArgs = options.trim ? ["-ss", start.toFixed(6), "-to", end.toFixed(6)] : [];
  const args: string[] = ["-y", "-v", "error", ...trimArgs, "-i", options.sourcePath];

  if (ext === ".gif") {
    const gifFps = Math.min(20, Math.max(8, Math.round(options.overrides?.fps ?? 15)));
    const chain = `${vFilters.join(",")},fps=${gifFps},split[g0][g1];[g0]palettegen[gp];[g1][gp]paletteuse`;
    args.push("-filter_complex", chain, "-c:v", "gif", "-an", options.outputPath);
  } else {
    if (vFilters.length > 0) {
      args.push("-vf", vFilters.join(","));
    }
    if (wantsAudio && aFilters.length > 0) {
      args.push("-af", aFilters.join(","));
    }
    const detected = await detectVideoEncoder(options.config.ffmpegPath, options.signal);
    const encoder = options.encoder ?? detected;
    args.push(
      ...videoCodecArgs(encoder, quality, ext, options.overrides),
      ...(wantsAudio ? audioCodecArgs(ext, quality, srcFacts.sampleRate, srcFacts.channels, options.overrides) : ["-an"]),
      ...containerMuxArgs(ext),
      options.outputPath
    );
  }

  await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  return {
    outputPath: options.outputPath,
    facts: await probeMedia(options.outputPath, options.config.ffprobePath, options.signal)
  };
}

export async function editAudio(options: AudioEditOptions): Promise<{
  outputPath: string;
  facts: MediaFacts;
}> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const srcFacts = await probeMedia(options.sourcePath, options.config.ffprobePath, options.signal);
  if (!srcFacts.hasAudio) {
    throw new RevoxError("NO_AUDIO_STREAM", "Target media has no audio stream.", "Provide a file containing an audio stream.");
  }

  const ext = path.extname(options.outputPath).toLowerCase() || ".wav";
  const speed = clampSpeed(options.speed ?? 1);
  const start = Math.max(0, options.trim?.start ?? 0);
  const end = Math.min(srcFacts.durationSec, options.trim?.end ?? srcFacts.durationSec);
  const outDur = Math.max(0.05, (end - start) / speed);

  const aFilters: string[] = [];
  if (options.gainDb !== undefined && Math.abs(options.gainDb) > 0.05) {
    aFilters.push(`volume=${options.gainDb.toFixed(2)}dB`);
  }
  if (options.pitchSemitones !== undefined && Math.abs(options.pitchSemitones) > 0.05) {
    const pitchRatio = Math.pow(2, options.pitchSemitones / 12);
    aFilters.push(`rubberband=pitch=${pitchRatio.toFixed(6)}`);
  }
  if (Math.abs(speed - 1) > 0.005) {
    aFilters.push(...buildAtempoChain(speed));
  }
  if (options.preset && options.preset !== "raw") {
    const base = AUDIO_ENHANCE_PRESETS[options.preset] ?? DEFAULT_ENHANCE_OPTIONS;
    aFilters.push(buildEnhanceChain({ ...base, ...options.enhance }));
  } else if (options.enhance) {
    aFilters.push(buildEnhanceChain({ ...DEFAULT_ENHANCE_OPTIONS, ...options.enhance }));
  }
  if (options.fadeInSec && options.fadeInSec > 0) {
    aFilters.push(`afade=t=in:st=0:d=${options.fadeInSec.toFixed(3)}`);
  }
  if (options.fadeOutSec && options.fadeOutSec > 0) {
    const st = Math.max(0, outDur - options.fadeOutSec);
    aFilters.push(`afade=t=out:st=${st.toFixed(3)}:d=${options.fadeOutSec.toFixed(3)}`);
  }

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  const trimArgs = options.trim ? ["-ss", start.toFixed(6), "-to", end.toFixed(6)] : [];
  const quality = options.quality ?? "high";
  const args: string[] = [
    "-y",
    "-v",
    "error",
    ...trimArgs,
    "-i",
    options.sourcePath,
    "-vn",
    ...(aFilters.length > 0 ? ["-af", aFilters.join(",")] : []),
    ...audioCodecArgs(ext, quality, srcFacts.sampleRate, srcFacts.channels, options.overrides),
    ...containerMuxArgs(ext),
    options.outputPath
  ];

  await runBinary(options.config.ffmpegPath, args, { signal: options.signal });
  return {
    outputPath: options.outputPath,
    facts: await probeMedia(options.outputPath, options.config.ffprobePath, options.signal)
  };
}

export async function extractThumbnail(options: {
  sourcePath: string;
  outputPath: string;
  protectedSourcePaths: string[];
  timeSec?: number;
  width?: number;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; timeSec: number }> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const srcFacts = await probeMedia(options.sourcePath, options.config.ffprobePath, options.signal);
  if (!srcFacts.hasVideo) {
    throw new RevoxError("NO_VIDEO_STREAM", "Cannot extract thumbnail from audio-only file.", "Provide a video file.");
  }

  const timeSec = Math.max(0, Math.min(srcFacts.durationSec - 0.05, options.timeSec ?? srcFacts.durationSec * 0.25));
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const vf = options.width ? `scale=${options.width - (options.width % 2)}:-2` : "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  await runBinary(
    options.config.ffmpegPath,
    [
      "-y",
      "-v",
      "error",
      "-ss",
      timeSec.toFixed(4),
      "-i",
      options.sourcePath,
      "-frames:v",
      "1",
      "-vf",
      vf,
      options.outputPath
    ],
    { signal: options.signal }
  );

  return { outputPath: options.outputPath, timeSec: Number(timeSec.toFixed(3)) };
}

function buildAspectCropFilter(aspect: "16:9" | "9:16" | "1:1" | "4:5" | "4:3"): string {
  const ratioMap: Record<typeof aspect, number> = {
    "16:9": 16 / 9,
    "9:16": 9 / 16,
    "1:1": 1,
    "4:5": 4 / 5,
    "4:3": 4 / 3
  };
  const r = ratioMap[aspect].toFixed(6);
  return `crop=w='if(gt(iw/ih,${r}),trunc(ih*${r}/2)*2,trunc(iw/2)*2)':h='if(gt(iw/ih,${r}),trunc(ih/2)*2,trunc(iw/${r}/2)*2)':x='(iw-ow)/2':y='(ih-oh)/2'`;
}

function buildAtempoChain(speed: number): string[] {
  const filters: string[] = [];
  let rem = speed;
  while (rem < 0.5) {
    filters.push("atempo=0.5");
    rem /= 0.5;
  }
  while (rem > 2.0) {
    filters.push("atempo=2.0");
    rem /= 2.0;
  }
  filters.push(`atempo=${rem.toFixed(6)}`);
  return filters;
}

function clampSpeed(speed: number): number {
  return Math.max(0.25, Math.min(8, speed));
}
