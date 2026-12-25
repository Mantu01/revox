import fs from "node:fs/promises";
import path from "node:path";
import type { RevoxConfig } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { RevoxService } from "../core/service.js";
import type { CustomAsrAdapter } from "../speech/transcriber.js";

export interface BakeoffSample {
  id: string;
  label: string;
  mediaPath: string;
  referenceText: string;
  technicalTerms: string[];
  expectedRepeats: number;
  expectedBoundarySec?: number;
}

export interface BakeoffModelReport {
  model: string;
  wer: number;
  cer: number;
  repeatRetention: number;
  techTermAccuracy: number;
  avgBoundaryErrorMs: number;
  elapsedMs: number;
  peakRssMb: number;
}

export async function generateSyntheticBakeoffSet(
  outputDir: string,
  config: RevoxConfig
): Promise<BakeoffSample[]> {
  await fs.mkdir(outputDir, { recursive: true });
  const specs = [
    {
      id: "quiet-room",
      label: "Quiet room baseline",
      ext: "wav",
      filter: "sine=frequency=240:duration=0.4[a];anullsrc=d=0.9[s];sine=frequency=320:duration=0.5[b];[a][s][b]concat=n=3:v=0:a=1",
      referenceText: "TypeScript and FFmpeg build MCP tools cleanly",
      technicalTerms: ["TypeScript", "FFmpeg", "MCP"],
      expectedRepeats: 0,
      expectedBoundarySec: 0.4
    },
    {
      id: "fan-noise",
      label: "Room fan noise",
      ext: "wav",
      filter: "anoisesrc=amplitude=0.015:duration=2.4[n];sine=frequency=280:duration=0.7[s1];[n][s1]amix=inputs=2:duration=first",
      referenceText: "Hinglish demo mein umm silence detection works well",
      technicalTerms: ["Hinglish"],
      expectedRepeats: 1,
      expectedBoundarySec: 0.7
    },
    {
      id: "retakes",
      label: "Multiple retakes",
      ext: "wav",
      filter: "sine=frequency=300:duration=0.6[a];anullsrc=d=0.7[g];sine=frequency=300:duration=0.6[b];[a][g][b]concat=n=3:v=0:a=1",
      referenceText: "JOIN query run karo JOIN query run karo cleanly",
      technicalTerms: ["JOIN"],
      expectedRepeats: 1,
      expectedBoundarySec: 0.6
    },
    {
      id: "silent-coding-demo",
      label: "Silent screen coding demo",
      ext: "mp4",
      isVideo: true,
      referenceText: "Testing silent demo frame motion protection",
      technicalTerms: ["Testing"],
      expectedRepeats: 0
    }
  ];

  const samples: BakeoffSample[] = [];
  for (const spec of specs) {
    const filePath = path.join(outputDir, `${spec.id}.${spec.ext}`);
    if (spec.isVideo) {
      await runBinary(config.ffmpegPath, [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=30:duration=3.0",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=260:duration=0.5,apad=pad_dur=2.5",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        filePath
      ]);
    } else {
      await runBinary(config.ffmpegPath, [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        spec.filter ?? "anullsrc=d=1",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        filePath
      ]);
    }
    samples.push({
      id: spec.id,
      label: spec.label,
      mediaPath: filePath,
      referenceText: spec.referenceText,
      technicalTerms: spec.technicalTerms,
      expectedRepeats: spec.expectedRepeats,
      expectedBoundarySec: spec.expectedBoundarySec
    });
  }
  return samples;
}

export async function runBakeoff(
  samples: BakeoffSample[],
  models: Array<{ name: string; model: string; backend?: "auto" | "transformers" | "ffmpeg-whisper" | "custom"; adapter?: CustomAsrAdapter }>,
  configOverrides: Partial<RevoxConfig> = {}
): Promise<BakeoffModelReport[]> {
  const service = new RevoxService({
    ...configOverrides,
    allowedRoots: Array.from(new Set([...(configOverrides.allowedRoots ?? []), ...samples.map((s) => path.dirname(s.mediaPath))]))
  });
  const reports: BakeoffModelReport[] = [];

  for (const candidate of models) {
    const startMs = Date.now();
    let peakRss = process.memoryUsage().rss;
    let totalWords = 0;
    let totalWordErrors = 0;
    let totalChars = 0;
    let totalCharErrors = 0;
    let expectedRepeats = 0;
    let retainedRepeats = 0;
    let totalTech = 0;
    let matchedTech = 0;
    const boundaryErrors: number[] = [];

    for (const sample of samples) {
      const created = await service.createProject({
        files: [sample.mediaPath],
        generateProxy: false
      });
      const job = service.analyze(created.projectId, {
        model: candidate.model,
        backend: candidate.backend ?? "auto",
        detectScreenMotion: false,
        customAdapter: candidate.adapter
      });
      const done = await service.jobs.waitFor(job.id);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);

      const transcript = await service.store.loadTranscript(created.projectId);
      const hypothesis = transcript?.sentences.map((s) => s.text).join(" ") ?? "";

      if (done.status === "completed" && transcript) {
        const refWords = tokenize(sample.referenceText);
        const hypWords = tokenize(hypothesis);
        totalWords += refWords.length;
        totalWordErrors += levenshtein(refWords, hypWords);
        totalChars += sample.referenceText.length;
        totalCharErrors += levenshtein(Array.from(sample.referenceText.toLowerCase()), Array.from(hypothesis.toLowerCase()));

        if (sample.expectedRepeats > 0) {
          expectedRepeats += sample.expectedRepeats;
          const dupCount = countRepeatedTokens(hypWords);
          retainedRepeats += Math.min(sample.expectedRepeats, dupCount);
        }

        for (const term of sample.technicalTerms) {
          totalTech += 1;
          if (hypothesis.includes(term)) {
            matchedTech += 1;
          }
        }

        if (sample.expectedBoundarySec !== undefined && transcript.words.length > 0) {
          const firstEnd = transcript.words[0]!.end;
          boundaryErrors.push(Math.abs(firstEnd - sample.expectedBoundarySec) * 1000);
        }
      } else {
        totalWords += tokenize(sample.referenceText).length;
        totalWordErrors += tokenize(sample.referenceText).length;
      }
    }

    const avgBoundaryErrorMs =
      boundaryErrors.length > 0 ? boundaryErrors.reduce((a, b) => a + b, 0) / boundaryErrors.length : 0;

    reports.push({
      model: candidate.name,
      wer: Number((totalWordErrors / Math.max(1, totalWords)).toFixed(4)),
      cer: Number((totalCharErrors / Math.max(1, totalChars)).toFixed(4)),
      repeatRetention: Number((retainedRepeats / Math.max(1, expectedRepeats)).toFixed(3)),
      techTermAccuracy: Number((matchedTech / Math.max(1, totalTech)).toFixed(3)),
      avgBoundaryErrorMs: Number(avgBoundaryErrorMs.toFixed(1)),
      elapsedMs: Date.now() - startMs,
      peakRssMb: Number((peakRss / (1024 * 1024)).toFixed(1))
    });
  }

  return reports.sort((a, b) => a.wer - b.wer);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
}

function countRepeatedTokens(tokens: string[]): number {
  let count = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    if (tokens[i] === tokens[i - 1]) {
      count += 1;
    }
  }
  return count;
}

function levenshtein<T>(a: T[], b: T[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i += 1) {
    dp[i]![0] = i;
  }
  for (let j = 0; j <= b.length; j += 1) {
    dp[0]![j] = j;
  }
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[a.length]![b.length]!;
}
