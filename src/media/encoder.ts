import path from "node:path";
import type { QualityTier } from "../types/index.js";
import { runBinary } from "../core/process.js";

const HARDWARE_CANDIDATES = ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf"] as const;

let cachedEncoder: string | undefined;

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
      if (await testEncoder(ffmpegPath, candidate, signal)) {
        cachedEncoder = candidate;
        return candidate;
      }
    }
  } catch {
  }
  cachedEncoder = "libx264";
  return "libx264";
}

export function videoCodecArgs(encoder: string, quality: QualityTier, extension: string): string[] {
  const ext = extension.toLowerCase();
  if (ext === ".webm") {
    const crf = quality === "high" ? "24" : quality === "standard" ? "30" : "35";
    return ["-c:v", "libvpx-vp9", "-crf", crf, "-b:v", "0", "-row-mt", "1", "-pix_fmt", "yuv420p"];
  }
  const activeEncoder = quality === "high" ? "libx264" : encoder;
  if (activeEncoder === "libx264") {
    const crf = quality === "high" ? "17" : quality === "standard" ? "20" : "25";
    const preset = quality === "high" ? "slow" : quality === "standard" ? "medium" : "veryfast";
    return ["-c:v", "libx264", "-preset", preset, "-crf", crf, "-pix_fmt", "yuv420p"];
  }
  const bitrate = quality === "standard" ? "8M" : "4M";
  return ["-c:v", activeEncoder, "-b:v", bitrate, "-pix_fmt", "yuv420p"];
}

export function audioCodecArgs(extension: string, quality: QualityTier, sampleRate: number, channels: number): string[] {
  const ext = extension.toLowerCase();
  const sr = String(sampleRate > 0 ? sampleRate : 48000);
  const ch = String(channels > 0 ? Math.min(2, channels) : 2);
  switch (ext) {
    case ".wav":
      return ["-c:a", "pcm_s16le", "-ar", sr, "-ac", ch];
    case ".flac":
      return ["-c:a", "flac", "-ar", sr, "-ac", ch];
    case ".mp3":
      return ["-c:a", "libmp3lame", "-b:a", quality === "high" ? "320k" : "192k", "-ar", sr, "-ac", ch];
    case ".opus":
    case ".ogg":
    case ".webm":
      return ["-c:a", "libopus", "-b:a", quality === "high" ? "192k" : "128k", "-ar", "48000", "-ac", ch];
    default:
      return ["-c:a", "aac", "-b:a", quality === "high" ? "256k" : "192k", "-ar", sr, "-ac", ch];
  }
}

export function isAudioOnlyExtension(filePathOrExt: string): boolean {
  const ext = (filePathOrExt.startsWith(".") ? filePathOrExt : path.extname(filePathOrExt)).toLowerCase();
  return [".wav", ".m4a", ".mp3", ".aac", ".flac", ".ogg", ".opus", ".wma"].includes(ext);
}

async function testEncoder(ffmpegPath: string, encoder: string, signal?: AbortSignal): Promise<boolean> {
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
