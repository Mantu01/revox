import fs from "node:fs/promises";
import path from "node:path";
import type { QualityTier, RevoxConfig, TimeRange } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { assertNotSourcePath } from "../core/safety.js";
import { renderCutSegments, snapRangesToGrid } from "./cut-join.js";
import { audioCodecArgs, videoCodecArgs } from "./encoder.js";
import { probeKeyframes, probeMedia, probePacketCount } from "./probe.js";

interface SmartPiece {
  kind: "copy" | "encode";
  start: number;
  end: number;
}

export interface SmartRenderResult {
  outputPath: string;
  modeUsed: "smart" | "reencode_fallback";
  copiedSec: number;
  reencodedSec: number;
  outputDurationSec: number;
}

export async function smartRender(options: {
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
  quality?: QualityTier;
  encoder?: string;
  workDir: string;
  config: RevoxConfig;
  signal?: AbortSignal;
}): Promise<SmartRenderResult> {
  assertNotSourcePath(options.outputPath, options.protectedSourcePaths);
  const ext = path.extname(options.outputPath).toLowerCase();
  if (!options.hasVideo || (ext !== ".mp4" && ext !== ".mov" && ext !== ".mkv")) {
    const res = await renderCutSegments({
      ...options,
      outputType: "both"
    });
    return {
      outputPath: res.outputPath,
      modeUsed: "reencode_fallback",
      copiedSec: 0,
      reencodedSec: res.outputDurationSec,
      outputDurationSec: res.outputDurationSec
    };
  }

  try {
    const srcFacts = await probeMedia(options.sourcePath, options.config.ffprobePath, options.signal);
    if (srcFacts.videoCodec && srcFacts.videoCodec !== "h264") {
      throw new Error(`Smart render stream-copy requires H.264 source, got ${srcFacts.videoCodec}`);
    }
    const [keyframes, timescale] = await Promise.all([
      probeKeyframes(options.sourcePath, options.config.ffprobePath, options.signal),
      probeVideoTimescale(options.sourcePath, options.config.ffprobePath, options.signal)
    ]);
    const segments = snapRangesToGrid(
      options.keptRanges,
      options.fps,
      options.sampleRate,
      true,
      Math.max(...options.keptRanges.map((r) => r.end), 0) + 1
    );
    const pieces = planSmartPieces(segments, keyframes, options.fps);
    const copiedSec = pieces.filter((p) => p.kind === "copy").reduce((acc, p) => acc + (p.end - p.start), 0);
    if (copiedSec < 1 || pieces.length === 0) {
      throw new Error("Insufficient GOP interior span for smart render");
    }

    const tempDir = path.join(options.workDir, `smart-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    const frameDur = 1 / Math.max(1, options.fps);
    const activePieces = pieces
      .map((piece, idx) => ({ piece, idx }))
      .filter(({ piece }) => piece.end - piece.start >= frameDur * 0.5);
    const piecePaths = new Array<string>(activePieces.length);
    const gopFrames = String(Math.round(options.fps * 2));
    const edgeCodecArgs = videoCodecArgs("libx264", options.quality ?? "standard", ".mp4");

    try {
      let nextIdx = 0;
      const workerCount = Math.min(4, activePieces.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (true) {
            const pos = nextIdx;
            nextIdx += 1;
            if (pos >= activePieces.length) {
              return;
            }
            const { piece, idx } = activePieces[pos]!;
            const exactFrames = Math.max(1, Math.round((piece.end - piece.start) * options.fps));
            const piecePath = path.join(tempDir, `piece-${String(idx).padStart(4, "0")}.mp4`);
            piecePaths[pos] = piecePath;
            if (piece.kind === "copy") {
              const copySeek = Math.max(0, piece.start - 0.001);
              await runBinary(
                options.config.ffmpegPath,
                [
                  "-y",
                  "-v",
                  "error",
                  "-ss",
                  copySeek.toFixed(6),
                  "-i",
                  options.sourcePath,
                  "-an",
                  "-frames:v",
                  String(exactFrames),
                  "-c:v",
                  "copy",
                  "-avoid_negative_ts",
                  "make_zero",
                  piecePath
                ],
                { signal: options.signal }
              );
            } else {
              await runBinary(
                options.config.ffmpegPath,
                [
                  "-y",
                  "-v",
                  "error",
                  "-ss",
                  piece.start.toFixed(6),
                  "-i",
                  options.sourcePath,
                  "-an",
                  "-frames:v",
                  String(exactFrames),
                  ...edgeCodecArgs,
                  "-video_track_timescale",
                  String(timescale),
                  "-g",
                  gopFrames,
                  piecePath
                ],
                { signal: options.signal }
              );
            }
          }
        })
      );

      const concatListPath = path.join(tempDir, "list.txt");
      await fs.writeFile(
        concatListPath,
        piecePaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n"),
        "utf8"
      );

      const videoOnlyPath = path.join(tempDir, "video-joined.mp4");
      await runBinary(
        options.config.ffmpegPath,
        ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatListPath, "-c:v", "copy", videoOnlyPath],
        { signal: options.signal }
      );

      if (!options.hasAudio) {
        await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
        await fs.copyFile(videoOnlyPath, options.outputPath);
      } else {
        const audioOnlyPath = path.join(tempDir, "audio-cut.wav");
        await renderCutSegments({
          sourcePath: options.audioOverridePath ?? options.sourcePath,
          outputPath: audioOnlyPath,
          protectedSourcePaths: options.protectedSourcePaths,
          keptRanges: options.keptRanges,
          fps: options.fps,
          sampleRate: options.sampleRate,
          channels: options.channels,
          hasVideo: false,
          hasAudio: true,
          outputType: "audio",
          quality: "high",
          workDir: tempDir,
          config: options.config,
          signal: options.signal
        });

        await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
        await runBinary(
          options.config.ffmpegPath,
          [
            "-y",
            "-v",
            "error",
            "-i",
            videoOnlyPath,
            "-i",
            audioOnlyPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            ...audioCodecArgs(ext, options.quality ?? "standard", options.sampleRate, options.channels),
            "-shortest",
            "-movflags",
            "+faststart",
            options.outputPath
          ],
          { signal: options.signal }
        );
      }

      const outFacts = await probeMedia(options.outputPath, options.config.ffprobePath, options.signal);
      const totalDur = segments[segments.length - 1]?.outputEnd ?? outFacts.durationSec;
      return {
        outputPath: options.outputPath,
        modeUsed: "smart",
        copiedSec: Number(copiedSec.toFixed(3)),
        reencodedSec: Number(Math.max(0, totalDur - copiedSec).toFixed(3)),
        outputDurationSec: outFacts.durationSec
      };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch {
    const res = await renderCutSegments({
      ...options,
      outputType: "both"
    });
    return {
      outputPath: res.outputPath,
      modeUsed: "reencode_fallback",
      copiedSec: 0,
      reencodedSec: res.outputDurationSec,
      outputDurationSec: res.outputDurationSec
    };
  }
}

export async function verifySmartRenderParity(
  smartFile: string,
  fullEncodeFile: string,
  ffprobePath = "ffprobe"
): Promise<{ parityOk: boolean; frameDelta: number; durationDeltaSec: number }> {
  const [a, b] = await Promise.all([
    probePacketCount(smartFile, ffprobePath),
    probePacketCount(fullEncodeFile, ffprobePath)
  ]);
  const frameDelta = Math.abs(a.frameCount - b.frameCount);
  const durationDeltaSec = Number(Math.abs(a.durationSec - b.durationSec).toFixed(4));
  return {
    parityOk: frameDelta <= 2 && durationDeltaSec <= 0.08,
    frameDelta,
    durationDeltaSec
  };
}

function planSmartPieces(
  segments: Array<{ sourceStart: number; sourceEnd: number }>,
  keyframes: number[],
  fps: number
): SmartPiece[] {
  const pieces: SmartPiece[] = [];
  const minCopySpan = 1.0;
  const eps = 0.5 / Math.max(1, fps);

  for (const seg of segments) {
    const firstKf = keyframes.find((kf) => kf >= seg.sourceStart - eps && kf <= seg.sourceEnd);
    const lastKf = [...keyframes].reverse().find((kf) => kf <= seg.sourceEnd + eps && kf >= seg.sourceStart);
    if (firstKf === undefined || lastKf === undefined || lastKf - firstKf < minCopySpan) {
      pieces.push({ kind: "encode", start: seg.sourceStart, end: seg.sourceEnd });
      continue;
    }
    if (firstKf - seg.sourceStart > eps) {
      pieces.push({ kind: "encode", start: seg.sourceStart, end: firstKf });
    }
    pieces.push({ kind: "copy", start: firstKf, end: lastKf });
    if (seg.sourceEnd - lastKf > eps) {
      pieces.push({ kind: "encode", start: lastKf, end: seg.sourceEnd });
    }
  }
  return pieces;
}

async function probeVideoTimescale(filePath: string, ffprobePath: string, signal?: AbortSignal): Promise<number> {
  try {
    const { stdout } = await runBinary(
      ffprobePath,
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=time_base", "-of", "csv=p=0", filePath],
      { signal }
    );
    const denStr = stdout.trim().split("/")[1];
    const den = denStr ? Number.parseInt(denStr, 10) : 0;
    return Number.isFinite(den) && den >= 1000 ? den : 15360;
  } catch {
    return 15360;
  }
}
