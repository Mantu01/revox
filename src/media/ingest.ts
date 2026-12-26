import path from "node:path";
import type { MediaFacts, ProjectWorkingFiles, RevoxConfig } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { detectVideoEncoder } from "./encoder.js";
import { probeMedia } from "./probe.js";

export interface IngestResult {
  facts: MediaFacts;
  working: ProjectWorkingFiles;
  hardwareEncoder: string;
}

export async function ingestMedia(
  sourcePath: string,
  workingDir: string,
  config: RevoxConfig,
  options: { generateProxy?: boolean; signal?: AbortSignal } = {}
): Promise<IngestResult> {
  const facts = await probeMedia(sourcePath, config.ffprobePath, options.signal);
  const audioWavPath = path.join(workingDir, "audio.wav");
  const analysisWavPath = path.join(workingDir, "analysis.wav");
  const hardwareEncoder = facts.hasVideo ? await detectVideoEncoder(config.ffmpegPath, options.signal) : "libx264";

  if (facts.hasAudio) {
    const targetSr = facts.sampleRate > 0 ? facts.sampleRate : 48000;
    const targetCh = facts.channels > 0 ? Math.min(2, facts.channels) : 1;
    await runBinary(
      config.ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        sourcePath,
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        String(targetSr),
        "-ac",
        String(targetCh),
        audioWavPath
      ],
      { signal: options.signal }
    );

    await runBinary(
      config.ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        audioWavPath,
        "-acodec",
        "pcm_s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        analysisWavPath
      ],
      { signal: options.signal }
    );
  }

  let cfrVideoPath: string | undefined;
  if (facts.hasVideo && facts.isVfr) {
    cfrVideoPath = path.join(workingDir, "cfr.mkv");
    const targetFps = Math.max(15, Math.min(120, Math.round(facts.fps)));
    await runBinary(
      config.ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        sourcePath,
        "-fps_mode",
        "cfr",
        "-r",
        String(targetFps),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "16",
        ...(facts.hasAudio ? ["-c:a", "pcm_s16le"] : ["-an"]),
        cfrVideoPath
      ],
      { signal: options.signal }
    );
  }

  let proxyVideoPath: string | undefined;
  if (facts.hasVideo && options.generateProxy !== false) {
    proxyVideoPath = path.join(workingDir, "proxy.mp4");
    await runBinary(
      config.ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        cfrVideoPath ?? sourcePath,
        "-vf",
        "scale='min(640,iw)':-2,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "28",
        ...(facts.hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : ["-an"]),
        "-movflags",
        "+faststart",
        proxyVideoPath
      ],
      { signal: options.signal }
    );
  }

  return {
    facts,
    working: {
      audioWavPath,
      analysisWavPath,
      cfrVideoPath,
      proxyVideoPath
    },
    hardwareEncoder
  };
}
