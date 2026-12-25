import type { TimeRange } from "../types/index.js";
import { runBinary } from "../core/process.js";

export interface ScreenSample {
  time: number;
  diffScore: number;
}

export async function detectScreenActivity(
  videoPath: string,
  ffmpegPath = "ffmpeg",
  signal?: AbortSignal,
  sampleFps = 4
): Promise<ScreenSample[]> {
  const { stderr } = await runBinary(
    ffmpegPath,
    [
      "-hide_banner",
      "-i",
      videoPath,
      "-an",
      "-vf",
      `fps=${sampleFps},scale=160:90,format=gray,tblend=all_mode=difference,signalstats,metadata=mode=print:file=-`,
      "-f",
      "null",
      "-"
    ],
    { signal }
  );

  const samples: ScreenSample[] = [];
  let currentPts = 0;
  for (const line of stderr.split(/\r?\n/)) {
    const ptsMatch = /pts_time:([0-9.]+)/.exec(line);
    if (ptsMatch?.[1]) {
      currentPts = Number.parseFloat(ptsMatch[1]);
      continue;
    }
    const yavgMatch = /lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(line);
    if (yavgMatch?.[1]) {
      const score = Number.parseFloat(yavgMatch[1]);
      if (Number.isFinite(score)) {
        samples.push({ time: Number(currentPts.toFixed(3)), diffScore: Number(score.toFixed(3)) });
      }
    }
  }
  return samples;
}

export function measureRangeScreenActivity(
  samples: ScreenSample[],
  range: TimeRange,
  threshold = 1.15
): { active: boolean; maxScore: number; avgScore: number } {
  const inside = samples.filter((s) => s.time >= range.start && s.time <= range.end);
  if (inside.length === 0) {
    return { active: false, maxScore: 0, avgScore: 0 };
  }
  const maxScore = Math.max(...inside.map((s) => s.diffScore));
  const avgScore = inside.reduce((acc, s) => acc + s.diffScore, 0) / inside.length;
  return {
    active: maxScore >= threshold || avgScore >= threshold * 0.65,
    maxScore: Number(maxScore.toFixed(3)),
    avgScore: Number(avgScore.toFixed(3))
  };
}
