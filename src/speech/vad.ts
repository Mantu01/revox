import fs from "node:fs";
import type { FrameMetric } from "../media/wav.js";
import { computeFrameMetrics } from "../media/wav.js";

export interface VadFrame {
  start: number;
  end: number;
  speech: boolean;
  confidence: number;
  rmsDb: number;
}

export interface VadOptions {
  noiseFloorPercentile?: number;
  speechDbMargin?: number;
  hangoverSec?: number;
  minOnsetSec?: number;
  vadModelPath?: string;
}

export async function detectVoiceActivity(
  samples: Float32Array,
  sampleRate: number,
  options: VadOptions = {}
): Promise<{ frames: VadFrame[]; noiseFloorDb: number; thresholdDb: number; engine: string }> {
  const rawFrames = computeFrameMetrics(samples, sampleRate, 20);
  if (rawFrames.length === 0) {
    return { frames: [], noiseFloorDb: -90, thresholdDb: -45, engine: "dsp" };
  }

  const sortedDb = rawFrames.map((f) => f.rmsDb).sort((a, b) => a - b);
  const percentile = Math.max(2, Math.min(35, options.noiseFloorPercentile ?? 10));
  const noiseIdx = Math.min(sortedDb.length - 1, Math.floor((sortedDb.length * percentile) / 100));
  const rawFloor = sortedDb[noiseIdx] ?? -65;
  const peakIdx = Math.min(sortedDb.length - 1, Math.floor(sortedDb.length * 0.95));
  const speechPeak = sortedDb[peakIdx] ?? -20;
  const noiseFloorDb = rawFloor > speechPeak - 10 ? speechPeak - 22 : Math.max(-72, rawFloor);
  const margin = options.speechDbMargin ?? 9;
  const thresholdDb = Math.min(speechPeak - 6, Math.max(-52, noiseFloorDb + margin));

  let sileroProbs: number[] | undefined;
  if (options.vadModelPath && fs.existsSync(options.vadModelPath)) {
    sileroProbs = await trySileroOnnx(samples, sampleRate, options.vadModelPath, rawFrames.length);
  }

  const preliminary = rawFrames.map((frame, index) => {
    const dbSignal = clamp01((frame.rmsDb - (thresholdDb - 4)) / 14);
    const zcrSpeechPenalty = frame.zcr > 0.35 && frame.rmsDb < thresholdDb + 5 ? 0.25 : 0;
    const dspScore = clamp01(dbSignal - zcrSpeechPenalty);
    const sileroScore = sileroProbs?.[index];
    const confidence = sileroScore !== undefined ? sileroScore * 0.65 + dspScore * 0.35 : dspScore;
    const speech = sileroScore !== undefined
      ? sileroScore >= 0.45 || (frame.rmsDb >= thresholdDb && sileroScore >= 0.25)
      : frame.rmsDb >= thresholdDb && zcrSpeechPenalty === 0;
    return { frame, confidence: Number(confidence.toFixed(3)), speech };
  });

  const frameSec = 0.02;
  const minOnsetFrames = Math.max(1, Math.round((options.minOnsetSec ?? 0.06) / frameSec));
  const hangoverFrames = Math.max(1, Math.round((options.hangoverSec ?? 0.2) / frameSec));

  const smoothed = preliminary.map((item) => item.speech);
  let consecutive = 0;
  for (let i = 0; i < smoothed.length; i += 1) {
    if (smoothed[i]) {
      consecutive += 1;
    } else {
      if (consecutive > 0 && consecutive < minOnsetFrames) {
        for (let k = i - consecutive; k < i; k += 1) {
          smoothed[k] = false;
        }
      }
      consecutive = 0;
    }
  }

  let hangover = 0;
  const finalFlags = new Array<boolean>(smoothed.length).fill(false);
  for (let i = 0; i < smoothed.length; i += 1) {
    if (smoothed[i]) {
      finalFlags[i] = true;
      hangover = hangoverFrames;
    } else if (hangover > 0 && (preliminary[i]?.frame.rmsDb ?? -96) > noiseFloorDb + 2) {
      finalFlags[i] = true;
      hangover -= 1;
    } else {
      hangover = 0;
    }
  }

  const frames: VadFrame[] = preliminary.map((item, i) => ({
    start: Number(item.frame.start.toFixed(4)),
    end: Number(item.frame.end.toFixed(4)),
    speech: finalFlags[i] ?? false,
    confidence: item.confidence,
    rmsDb: Number(item.frame.rmsDb.toFixed(2))
  }));

  return {
    frames,
    noiseFloorDb: Number(noiseFloorDb.toFixed(2)),
    thresholdDb: Number(thresholdDb.toFixed(2)),
    engine: sileroProbs ? "silero+dsp" : "dsp"
  };
}

interface OrtSessionLike {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>>;
}

const sileroSessionCache = new Map<string, Promise<OrtSessionLike>>();

async function trySileroOnnx(
  samples: Float32Array,
  sampleRate: number,
  modelPath: string,
  expectedFrames: number
): Promise<number[] | undefined> {
  if (sampleRate !== 16000) {
    return undefined;
  }
  try {
    const ortModule = (await import("onnxruntime-node" as string)) as {
      InferenceSession: {
        create(path: string, opts?: Record<string, unknown>): Promise<OrtSessionLike>;
      };
      Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
    };
    let sessionPromise = sileroSessionCache.get(modelPath);
    if (!sessionPromise) {
      sessionPromise = ortModule.InferenceSession.create(modelPath, { executionProviders: ["cpu"] });
      sileroSessionCache.set(modelPath, sessionPromise);
    }
    const session = await sessionPromise;
    const windowSize = 512;
    let state = new Float32Array(2 * 1 * 128);
    const srTensor = new ortModule.Tensor("int64", BigInt64Array.from([BigInt(16000)]), [1]);
    const windowProbs: number[] = [];

    for (let pos = 0; pos + windowSize <= samples.length; pos += windowSize) {
      const chunk = samples.subarray(pos, pos + windowSize);
      const inputTensor = new ortModule.Tensor("float32", chunk, [1, windowSize]);
      const stateTensor = new ortModule.Tensor("float32", state, [2, 1, 128]);
      const out = await session.run({ input: inputTensor, state: stateTensor, sr: srTensor });
      const prob = out.output?.data[0] ?? 0;
      if (out.stateN?.data) {
        state = new Float32Array(out.stateN.data);
      }
      windowProbs.push(prob);
    }

    const mapped = new Array<number>(expectedFrames).fill(0);
    for (let i = 0; i < expectedFrames; i += 1) {
      const srcIdx = Math.min(windowProbs.length - 1, Math.floor((i * 0.02 * 16000) / windowSize));
      mapped[i] = windowProbs[srcIdx] ?? 0;
    }
    return mapped;
  } catch {
    sileroSessionCache.delete(modelPath);
    return undefined;
  }
}

export function averageFrameDb(frames: FrameMetric[]): number {
  if (frames.length === 0) {
    return -90;
  }
  return frames.reduce((acc, item) => acc + item.rmsDb, 0) / frames.length;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
