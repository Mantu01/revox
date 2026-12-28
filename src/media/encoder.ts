import path from "node:path";
import type {
  AudioCodecChoice,
  QualityTier,
  RenderOverrides,
  VideoCodecChoice
} from "../types/index.js";
import { AUDIO_EXPORT_FORMATS, VIDEO_EXPORT_FORMATS } from "../types/index.js";
import { runBinary } from "../core/process.js";

const HARDWARE_CANDIDATES = ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf"] as const;
const HEVC_CANDIDATES = ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_mf"] as const;

let cachedEncoder: string | undefined;
let cachedHevcEncoder: string | undefined;
let mfHardwareSupported = false;

export async function detectVideoEncoder(ffmpegPath = "ffmpeg", signal?: AbortSignal): Promise<string> {
  if (cachedEncoder) {
    return cachedEncoder;
  }
  try {
    const { stdout } = await runBinary(ffmpegPath, ["-hide_banner", "-encoders"], { signal });
    for (const candidate of HARDWARE_CANDIDATES) {
      if (!stdout.includes(candidate)) {
        continue;
      }
      if (candidate === "h264_mf") {
        if (await testEncoder(ffmpegPath, candidate, signal, ["-vf", "format=nv12", "-hw_encoding", "true", "-b:v", "8M"])) {
          mfHardwareSupported = true;
          cachedEncoder = candidate;
          break;
        }
      }
      if (await testEncoder(ffmpegPath, candidate, signal)) {
        cachedEncoder = candidate;
        break;
      }
    }
    for (const hevcCand of HEVC_CANDIDATES) {
      if (!stdout.includes(hevcCand)) {
        continue;
      }
      const extra = hevcCand === "hevc_mf"
        ? ["-vf", "format=nv12", "-hw_encoding", "true", "-b:v", "8M"]
        : [];
      if (await testEncoder(ffmpegPath, hevcCand, signal, extra)) {
        cachedHevcEncoder = hevcCand;
        break;
      }
    }
  } catch {
  }
  cachedEncoder = cachedEncoder ?? "libx264";
  return cachedEncoder;
}

export function normalizeExtension(formatOrPath: string): string {
  const raw = formatOrPath.includes(".") && !formatOrPath.startsWith(".")
    ? path.extname(formatOrPath)
    : formatOrPath;
  const clean = raw.replace(/^\./, "").toLowerCase();
  return clean === "alac" ? ".m4a" : `.${clean || "mp4"}`;
}

export function isAudioOnlyExtension(filePathOrExt: string): boolean {
  const clean = (filePathOrExt.startsWith(".") || !filePathOrExt.includes(".")
    ? filePathOrExt.replace(/^\./, "")
    : path.extname(filePathOrExt).replace(/^\./, "")
  ).toLowerCase();
  return (AUDIO_EXPORT_FORMATS as readonly string[]).includes(clean);
}

export function isVideoExtension(filePathOrExt: string): boolean {
  const clean = (filePathOrExt.startsWith(".") || !filePathOrExt.includes(".")
    ? filePathOrExt.replace(/^\./, "")
    : path.extname(filePathOrExt).replace(/^\./, "")
  ).toLowerCase();
  return (VIDEO_EXPORT_FORMATS as readonly string[]).includes(clean);
}

export function videoCodecArgs(
  encoder: string,
  quality: QualityTier,
  extension: string,
  overrides: RenderOverrides = {}
): string[] {
  const ext = extension.toLowerCase();
  if (ext === ".gif") {
    return ["-c:v", "gif"];
  }

  const chosen = resolveVideoCodec(encoder, quality, ext, overrides.videoCodec);
  if (chosen === "copy") {
    return ["-c:v", "copy"];
  }
  if (chosen === "wmv2") {
    const q = quality === "draft" ? "6" : quality === "standard" ? "3" : "2";
    return ["-c:v", "wmv2", ...(overrides.videoBitrate ? ["-b:v", overrides.videoBitrate] : ["-q:v", q])];
  }
  if (chosen === "libtheora") {
    const q = quality === "draft" ? "5" : quality === "standard" ? "7" : "9";
    return ["-c:v", "libtheora", ...(overrides.videoBitrate ? ["-b:v", overrides.videoBitrate] : ["-q:v", q])];
  }
  if (chosen === "prores_ks") {
    const profile = quality === "lossless" ? "3" : quality === "high" ? "2" : "1";
    return ["-c:v", "prores_ks", "-profile:v", profile, "-pix_fmt", "yuv422p10le"];
  }
  if (chosen === "libvpx-vp9") {
    const crf = quality === "lossless" ? "0" : quality === "high" ? "20" : quality === "standard" ? "28" : "34";
    return [
      "-c:v",
      "libvpx-vp9",
      ...(quality === "lossless" ? ["-lossless", "1"] : ["-crf", crf, "-b:v", overrides.videoBitrate ?? "0"]),
      "-row-mt",
      "1",
      "-pix_fmt",
      "yuv420p"
    ];
  }
  if (chosen === "libsvtav1") {
    const crf = quality === "lossless" ? "16" : quality === "high" ? "22" : quality === "standard" ? "28" : "35";
    return ["-c:v", "libsvtav1", "-crf", crf, "-preset", quality === "draft" ? "8" : "6", "-pix_fmt", "yuv420p"];
  }
  if (chosen === "libx265") {
    const crf = quality === "lossless" ? "12" : quality === "high" ? "18" : quality === "standard" ? "22" : "27";
    const preset = quality === "lossless" ? "medium" : quality === "high" || quality === "standard" ? "fast" : "veryfast";
    return [
      "-c:v",
      "libx265",
      "-preset",
      preset,
      ...(quality === "lossless" ? ["-x265-params", "lossless=1"] : ["-crf", crf]),
      ...(overrides.videoBitrate ? ["-b:v", overrides.videoBitrate] : []),
      "-tag:v",
      "hvc1",
      "-pix_fmt",
      "yuv420p"
    ];
  }
  if (chosen === "libx264") {
    const crf = quality === "lossless" ? "0" : quality === "high" ? "16" : quality === "standard" ? "19" : "24";
    const preset = quality === "lossless" ? "veryslow" : quality === "high" || quality === "standard" ? "fast" : "veryfast";
    return [
      "-c:v",
      "libx264",
      "-preset",
      preset,
      "-crf",
      crf,
      ...(overrides.videoBitrate ? ["-b:v", overrides.videoBitrate] : []),
      "-pix_fmt",
      "yuv420p"
    ];
  }
  if (chosen === "h264_nvenc" || chosen === "hevc_nvenc") {
    const cq = quality === "high" ? "16" : quality === "standard" ? "19" : "24";
    return [
      "-c:v",
      chosen,
      "-preset",
      quality === "draft" ? "p3" : "p5",
      "-rc",
      "vbr",
      "-cq",
      cq,
      ...(overrides.videoBitrate ? ["-b:v", overrides.videoBitrate] : ["-b:v", "0"]),
      ...(chosen === "hevc_nvenc" ? ["-tag:v", "hvc1"] : []),
      "-pix_fmt",
      "yuv420p"
    ];
  }
  if (chosen === "h264_amf" || chosen === "hevc_amf") {
    const qp = quality === "high" ? "17" : quality === "standard" ? "20" : "25";
    return [
      "-c:v",
      chosen,
      ...(overrides.videoBitrate
        ? ["-b:v", overrides.videoBitrate]
        : ["-rc", "cqp", "-qp_i", qp, "-qp_p", qp]),
      ...(chosen === "hevc_amf" ? ["-tag:v", "hvc1"] : []),
      "-pix_fmt",
      "yuv420p"
    ];
  }
  if (chosen === "h264_mf" || chosen === "hevc_mf") {
    const useHw = mfHardwareSupported || chosen === "hevc_mf";
    const mfQuality = quality === "high" ? "88" : quality === "standard" ? "80" : "65";
    return [
      "-c:v",
      chosen,
      ...(useHw ? ["-hw_encoding", "true"] : []),
      ...(overrides.videoBitrate
        ? ["-b:v", overrides.videoBitrate]
        : useHw
          ? ["-rate_control", "quality", "-quality", mfQuality]
          : ["-b:v", quality === "high" ? "16M" : quality === "standard" ? "10M" : "5M"]),
      ...(chosen === "hevc_mf" ? ["-tag:v", "hvc1"] : []),
      "-pix_fmt",
      useHw ? "nv12" : "yuv420p"
    ];
  }
  const bitrate = overrides.videoBitrate ?? (quality === "high" ? "16M" : quality === "standard" ? "10M" : "5M");
  return ["-c:v", chosen, "-b:v", bitrate, "-pix_fmt", "yuv420p"];
}

export function audioCodecArgs(
  extension: string,
  quality: QualityTier,
  sampleRate: number,
  channels: number,
  overrides: RenderOverrides = {}
): string[] {
  const ext = extension.toLowerCase();
  const requestedSr = overrides.sampleRate ?? (sampleRate > 0 ? sampleRate : 48000);
  const safeSr = ext === ".flv" ? (requestedSr >= 44100 ? 44100 : 22050) : requestedSr;
  const ch = String(overrides.channels ?? (channels > 0 ? Math.min(2, channels) : 2));

  const codec = resolveAudioCodec(ext, quality, overrides.audioCodec);
  if (codec === "copy") {
    return ["-c:a", "copy"];
  }
  switch (codec) {
    case "pcm_s24le":
      return ["-c:a", "pcm_s24le", "-ar", String(safeSr), "-ac", ch];
    case "pcm_s16le":
      return ["-c:a", "pcm_s16le", "-ar", String(safeSr), "-ac", ch];
    case "pcm_s16be":
      return ["-c:a", "pcm_s16be", "-ar", String(safeSr), "-ac", ch];
    case "flac":
      return ["-c:a", "flac", "-compression_level", "8", "-ar", String(safeSr), "-ac", ch];
    case "alac":
      return ["-c:a", "alac", "-ar", String(safeSr), "-ac", ch];
    case "libmp3lame":
      return [
        "-c:a",
        "libmp3lame",
        ...(overrides.audioBitrate
          ? ["-b:a", overrides.audioBitrate]
          : quality === "lossless" || quality === "high"
            ? ["-b:a", "320k"]
            : ["-b:a", "192k"]),
        "-ar",
        String(safeSr),
        "-ac",
        ch
      ];
    case "libopus":
      return [
        "-c:a",
        "libopus",
        "-b:a",
        overrides.audioBitrate ?? (quality === "high" || quality === "lossless" ? "256k" : "160k"),
        "-ar",
        "48000",
        "-ac",
        ch
      ];
    case "libvorbis":
      return ["-c:a", "libvorbis", "-q:a", quality === "high" || quality === "lossless" ? "8" : "6", "-ar", String(safeSr), "-ac", ch];
    case "wmav2":
      return ["-c:a", "wmav2", "-b:a", overrides.audioBitrate ?? "192k", "-ar", String(Math.min(48000, safeSr)), "-ac", ch];
    default:
      return [
        "-c:a",
        "aac",
        "-b:a",
        overrides.audioBitrate ?? (quality === "lossless" || quality === "high" ? "320k" : quality === "standard" ? "192k" : "128k"),
        "-ar",
        String(safeSr),
        "-ac",
        ch
      ];
  }
}

export function containerMuxArgs(extension: string): string[] {
  const ext = extension.toLowerCase();
  if (ext === ".mp4" || ext === ".mov" || ext === ".m4a" || ext === ".m4v") {
    return ["-movflags", "+faststart"];
  }
  if (ext === ".aac") {
    return ["-f", "adts"];
  }
  return [];
}

export function parseResolutionPreset(resolution?: string): { width: number; height: number } | undefined {
  if (!resolution || resolution === "original") {
    return undefined;
  }
  const presets: Record<string, { width: number; height: number }> = {
    "2160p": { width: 3840, height: 2160 },
    "4k": { width: 3840, height: 2160 },
    "1440p": { width: 2560, height: 1440 },
    "1080p": { width: 1920, height: 1080 },
    "720p": { width: 1280, height: 720 },
    "480p": { width: 854, height: 480 },
    "360p": { width: 640, height: 360 }
  };
  const preset = presets[resolution.toLowerCase()];
  if (preset) {
    return preset;
  }
  const match = /^(\d+)x(\d+)$/i.exec(resolution.trim());
  if (match) {
    const width = Number.parseInt(match[1]!, 10);
    const height = Number.parseInt(match[2]!, 10);
    if (width >= 64 && height >= 64) {
      return { width: width - (width % 2), height: height - (height % 2) };
    }
  }
  return undefined;
}

function resolveVideoCodec(
  hardwareEncoder: string,
  quality: QualityTier,
  ext: string,
  requested?: VideoCodecChoice
): string {
  if (requested === "copy") {
    return "copy";
  }
  if (ext === ".webm") {
    return requested === "av1" ? "libsvtav1" : "libvpx-vp9";
  }
  if (ext === ".wmv") {
    return "wmv2";
  }
  if (ext === ".ogv") {
    return "libtheora";
  }
  if (requested === "prores") {
    return "prores_ks";
  }
  if (requested === "hevc") {
    return quality === "lossless" ? "libx265" : (cachedHevcEncoder ?? "libx265");
  }
  if (requested === "vp9") {
    return "libvpx-vp9";
  }
  if (requested === "av1") {
    return "libsvtav1";
  }
  if (requested === "h264") {
    return quality === "lossless" ? "libx264" : hardwareEncoder;
  }
  if (ext === ".avi" || ext === ".flv" || ext === ".3gp" || quality === "lossless") {
    return "libx264";
  }
  return hardwareEncoder;
}

function resolveAudioCodec(ext: string, quality: QualityTier, requested?: AudioCodecChoice): string {
  if (requested === "copy") {
    return "copy";
  }
  if (requested && requested !== "auto") {
    const map: Record<Exclude<AudioCodecChoice, "auto" | "copy">, string> = {
      aac: "aac",
      mp3: "libmp3lame",
      opus: "libopus",
      vorbis: "libvorbis",
      flac: "flac",
      alac: "alac",
      pcm: quality === "lossless" ? "pcm_s24le" : "pcm_s16le"
    };
    return map[requested];
  }
  switch (ext) {
    case ".wav":
      return quality === "lossless" ? "pcm_s24le" : "pcm_s16le";
    case ".aiff":
      return "pcm_s16be";
    case ".flac":
      return "flac";
    case ".alac":
      return "alac";
    case ".mp3":
    case ".avi":
      return "libmp3lame";
    case ".opus":
    case ".webm":
      return "libopus";
    case ".ogg":
    case ".ogv":
      return "libvorbis";
    case ".wma":
    case ".wmv":
      return "wmav2";
    case ".m4a":
      return quality === "lossless" ? "alac" : "aac";
    default:
      return "aac";
  }
}

async function testEncoder(
  ffmpegPath: string,
  encoder: string,
  signal?: AbortSignal,
  extraArgs: string[] = []
): Promise<boolean> {
  try {
    await runBinary(
      ffmpegPath,
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=256x256:r=30:d=0.1",
        "-frames:v",
        "2",
        "-c:v",
        encoder,
        ...extraArgs,
        "-f",
        "null",
        "-"
      ],
      { signal, timeoutMs: 8000 }
    );
    return true;
  } catch {
    return false;
  }
}
