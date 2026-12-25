import fs from "node:fs/promises";
import { RevoxError } from "../core/safety.js";

export interface WavData {
  sampleRate: number;
  channels: number;
  samples: Float32Array;
}

export interface FrameMetric {
  start: number;
  end: number;
  rmsDb: number;
  peakDb: number;
  zcr: number;
}

export async function readWavFile(filePath: string): Promise<WavData> {
  const buffer = await fs.readFile(filePath);
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new RevoxError("INVALID_WAV", `Invalid WAV header in ${filePath}`, "Re-extract working audio WAV from source.");
  }

  let offset = 12;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt ") {
      audioFormat = buffer.readUInt16LE(bodyStart);
      channels = buffer.readUInt16LE(bodyStart + 2);
      sampleRate = buffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = buffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, buffer.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || audioFormat !== 1 || bitsPerSample !== 16) {
    throw new RevoxError(
      "UNSUPPORTED_WAV_FORMAT",
      `Expected 16-bit PCM WAV in ${filePath}`,
      "Convert audio to 16-bit signed PCM WAV first."
    );
  }

  const totalFrames = Math.floor(dataSize / (2 * channels));
  const samples = new Float32Array(totalFrames);
  for (let i = 0; i < totalFrames; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = dataStart + (i * channels + ch) * 2;
      sum += buffer.readInt16LE(pos) / 32768;
    }
    samples[i] = sum / channels;
  }

  return { sampleRate, channels: 1, samples };
}

export async function writeWavFile(filePath: string, sampleRate: number, samples: Float32Array): Promise<void> {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  await fs.writeFile(filePath, buffer);
}

export function sliceSamples(samples: Float32Array, sampleRate: number, startSec: number, endSec: number): Float32Array {
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const endIdx = Math.min(samples.length, Math.ceil(endSec * sampleRate));
  return samples.subarray(startIdx, Math.max(startIdx, endIdx));
}

export function computeFrameMetrics(samples: Float32Array, sampleRate: number, frameMs = 20): FrameMetric[] {
  const hop = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frames: FrameMetric[] = [];
  for (let startIdx = 0; startIdx < samples.length; startIdx += hop) {
    const endIdx = Math.min(samples.length, startIdx + hop);
    const len = endIdx - startIdx;
    if (len <= 0) {
      continue;
    }
    let sumSq = 0;
    let peak = 0;
    let crossings = 0;
    let prev = samples[startIdx] ?? 0;
    for (let i = startIdx; i < endIdx; i += 1) {
      const value = samples[i] ?? 0;
      sumSq += value * value;
      const abs = Math.abs(value);
      if (abs > peak) {
        peak = abs;
      }
      if ((value >= 0 && prev < 0) || (value < 0 && prev >= 0)) {
        crossings += 1;
      }
      prev = value;
    }
    const rms = Math.sqrt(sumSq / len);
    frames.push({
      start: startIdx / sampleRate,
      end: endIdx / sampleRate,
      rmsDb: amplitudeToDb(rms),
      peakDb: amplitudeToDb(peak),
      zcr: crossings / len
    });
  }
  return frames;
}

export function findQuietestPoint(
  samples: Float32Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
  windowMs = 15
): number {
  const minIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const maxIdx = Math.min(samples.length, Math.ceil(endSec * sampleRate));
  const win = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  if (maxIdx - minIdx <= win) {
    return (startSec + endSec) / 2;
  }

  let bestCenter = Math.floor((minIdx + maxIdx) / 2);
  let bestEnergy = Number.POSITIVE_INFINITY;
  const step = Math.max(1, Math.floor(win / 3));

  for (let pos = minIdx; pos + win <= maxIdx; pos += step) {
    let sumSq = 0;
    for (let i = pos; i < pos + win; i += 1) {
      const v = samples[i] ?? 0;
      sumSq += v * v;
    }
    if (sumSq < bestEnergy) {
      bestEnergy = sumSq;
      bestCenter = pos + Math.floor(win / 2);
    }
  }
  return Number((bestCenter / sampleRate).toFixed(4));
}

export function measureRegionQuality(samples: Float32Array, sampleRate: number, startSec: number, endSec: number): {
  avgDb: number;
  minDb: number;
  peakDb: number;
  clipRatio: number;
} {
  const slice = sliceSamples(samples, sampleRate, startSec, endSec);
  if (slice.length === 0) {
    return { avgDb: -90, minDb: -90, peakDb: -90, clipRatio: 0 };
  }
  const metrics = computeFrameMetrics(slice, sampleRate, 25);
  let sumSq = 0;
  let peak = 0;
  let clips = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const v = slice[i] ?? 0;
    sumSq += v * v;
    const abs = Math.abs(v);
    if (abs > peak) {
      peak = abs;
    }
    if (abs >= 0.98) {
      clips += 1;
    }
  }
  const minDb = metrics.length > 0 ? Math.min(...metrics.map((m) => m.rmsDb)) : -90;
  return {
    avgDb: Number(amplitudeToDb(Math.sqrt(sumSq / slice.length)).toFixed(2)),
    minDb: Number(minDb.toFixed(2)),
    peakDb: Number(amplitudeToDb(peak).toFixed(2)),
    clipRatio: Number((clips / slice.length).toFixed(5))
  };
}

export function detectImpulsiveClaps(samples: Float32Array, sampleRate: number): Array<{ time: number; prominenceDb: number }> {
  const frames = computeFrameMetrics(samples, sampleRate, 20);
  const claps: Array<{ time: number; prominenceDb: number }> = [];
  for (let i = 10; i < frames.length - 10; i += 1) {
    const current = frames[i];
    if (!current || current.peakDb < -12) {
      continue;
    }
    const neighbors = frames.slice(i - 10, i + 11).filter((_, idx) => idx < 7 || idx > 13);
    const baseline = neighbors.reduce((acc, item) => acc + item.rmsDb, 0) / Math.max(1, neighbors.length);
    const prominence = current.rmsDb - baseline;
    const next5 = frames.slice(i + 2, i + 8);
    const decaysFast = next5.every((item) => item.rmsDb < current.rmsDb - 10);
    if (prominence >= 16 && decaysFast) {
      const center = (current.start + current.end) / 2;
      const last = claps[claps.length - 1];
      if (!last || center - last.time > 0.4) {
        claps.push({ time: Number(center.toFixed(3)), prominenceDb: Number(prominence.toFixed(2)) });
      }
    }
  }
  return claps;
}

export function amplitudeToDb(value: number): number {
  if (value <= 1e-6) {
    return -96;
  }
  return 20 * Math.log10(value);
}
