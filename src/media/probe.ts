import fs from "node:fs/promises";
import path from "node:path";
import type { MediaFacts, MediaStreamInfo } from "../types/index.js";
import { sha256File } from "../core/hash.js";
import { runBinary } from "../core/process.js";
import { RevoxError } from "../core/safety.js";

interface FfprobeRawStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  start_time?: string;
  duration?: string;
  bit_rate?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  pix_fmt?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface FfprobeRawOutput {
  format?: {
    format_name?: string;
    duration?: string;
  };
  streams?: FfprobeRawStream[];
}

export async function probeMedia(
  filePath: string,
  ffprobePath = "ffprobe",
  signal?: AbortSignal
): Promise<MediaFacts> {
  const stat = await fs.stat(filePath);
  const { stdout } = await runBinary(
    ffprobePath,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { signal }
  );

  let parsed: FfprobeRawOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeRawOutput;
  } catch {
    throw new RevoxError(
      "CORRUPT_MEDIA",
      `Unable to parse ffprobe metadata for ${filePath}`,
      "Verify the file is a valid media container and not corrupted."
    );
  }

  const rawStreams = parsed.streams ?? [];
  const streams: MediaStreamInfo[] = rawStreams
    .filter((item): item is FfprobeRawStream & { codec_type: "video" | "audio" | "subtitle" | "data" } =>
      item.codec_type === "video" ||
      item.codec_type === "audio" ||
      item.codec_type === "subtitle" ||
      item.codec_type === "data"
    )
    .map((item) => {
      const rFps = parseRate(item.r_frame_rate);
      const avgFps = parseRate(item.avg_frame_rate);
      const rotation = extractRotation(item);
      return {
        index: item.index ?? 0,
        codecType: item.codec_type,
        codecName: item.codec_name ?? "unknown",
        startTime: toNum(item.start_time, 0),
        duration: toNum(item.duration, 0),
        bitRate: item.bit_rate ? toNum(item.bit_rate, 0) : undefined,
        width: item.width,
        height: item.height,
        rFrameRate: item.r_frame_rate,
        avgFrameRate: item.avg_frame_rate,
        fps: avgFps || rFps || undefined,
        rotation,
        sampleRate: item.sample_rate ? toNum(item.sample_rate, 0) : undefined,
        channels: item.channels,
        channelLayout: item.channel_layout,
        pixFmt: item.pix_fmt
      };
    });

  const videoStream = streams.find((s) => s.codecType === "video");
  const audioStream = streams.find((s) => s.codecType === "audio");
  if (!videoStream && !audioStream) {
    throw new RevoxError(
      "NO_MEDIA_STREAMS",
      `No audio or video streams found in ${filePath}`,
      "Provide a file containing at least one valid audio or video stream."
    );
  }

  const formatDuration = toNum(parsed.format?.duration, 0);
  const durationSec = Math.max(formatDuration, videoStream?.duration ?? 0, audioStream?.duration ?? 0);
  if (durationSec <= 0) {
    throw new RevoxError(
      "INVALID_DURATION",
      `Media duration is invalid or zero for ${filePath}`,
      "Ensure the media file is complete and not truncated."
    );
  }

  const rFps = parseRate(videoStream?.rFrameRate);
  const avgFps = parseRate(videoStream?.avgFrameRate);
  const fps = avgFps > 0 ? avgFps : rFps > 0 ? rFps : 30;
  const isVfr = Boolean(
    videoStream &&
      rFps > 0 &&
      avgFps > 0 &&
      Math.abs(rFps - avgFps) / Math.max(rFps, avgFps) > 0.02
  );

  const sha256 = await sha256File(filePath);
  const streamOffsetSec = (audioStream?.startTime ?? 0) - (videoStream?.startTime ?? 0);

  return {
    sourcePath: path.resolve(filePath),
    fileName: path.basename(filePath),
    extension: path.extname(filePath).toLowerCase(),
    sizeBytes: stat.size,
    sha256,
    formatName: parsed.format?.format_name ?? "unknown",
    durationSec,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    fps: Number(fps.toFixed(4)),
    isVfr,
    width: videoStream?.width,
    height: videoStream?.height,
    rotation: videoStream?.rotation ?? 0,
    videoCodec: videoStream?.codecName,
    audioCodec: audioStream?.codecName,
    sampleRate: audioStream?.sampleRate ?? 48000,
    channels: audioStream?.channels ?? 1,
    streamOffsetSec: Number(streamOffsetSec.toFixed(6)),
    streams
  };
}

export async function probeKeyframes(
  filePath: string,
  ffprobePath = "ffprobe",
  signal?: AbortSignal
): Promise<number[]> {
  const { stdout } = await runBinary(
    ffprobePath,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-skip_frame",
      "nokey",
      "-show_entries",
      "frame=pts_time",
      "-of",
      "csv=p=0",
      filePath
    ],
    { signal }
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => Number.parseFloat(line.trim()))
    .filter((num) => Number.isFinite(num) && num >= 0)
    .sort((a, b) => a - b);
}

export async function probePacketCount(
  filePath: string,
  ffprobePath = "ffprobe",
  signal?: AbortSignal
): Promise<{ frameCount: number; durationSec: number }> {
  const { stdout } = await runBinary(
    ffprobePath,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_frames",
      "-show_entries",
      "stream=nb_read_frames,duration",
      "-of",
      "json",
      filePath
    ],
    { signal }
  );
  const parsed = JSON.parse(stdout) as { streams?: Array<{ nb_read_frames?: string; duration?: string }> };
  const stream = parsed.streams?.[0];
  return {
    frameCount: toNum(stream?.nb_read_frames, 0),
    durationSec: toNum(stream?.duration, 0)
  };
}

function parseRate(rate?: string): number {
  if (!rate || !rate.includes("/")) {
    return rate ? toNum(rate, 0) : 0;
  }
  const [numStr, denStr] = rate.split("/");
  const num = Number.parseFloat(numStr ?? "0");
  const den = Number.parseFloat(denStr ?? "0");
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
    return 0;
  }
  return num / den;
}

function extractRotation(stream: FfprobeRawStream): number {
  const tagRotate = stream.tags?.rotate ? Number.parseFloat(stream.tags.rotate) : undefined;
  if (tagRotate !== undefined && Number.isFinite(tagRotate)) {
    return tagRotate;
  }
  const sideRotation = stream.side_data_list?.find((entry) => typeof entry.rotation === "number")?.rotation;
  return sideRotation ?? 0;
}

function toNum(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : fallback;
}
