import fs from "node:fs/promises";
import path from "node:path";
import type { RevoxConfig, SpeechRegion, TimeRange, TranscriptData } from "../types/index.js";
import { runBinary } from "../core/process.js";
import { RevoxError } from "../core/safety.js";
import { readWavFile, sliceSamples, writeWavFile } from "../media/wav.js";
import { alignAndBuildTranscript, distributeSegmentToWords, type RawWordInput } from "./aligner.js";

export type TranscribeBackend = "auto" | "transformers" | "ffmpeg-whisper" | "whisper-cli" | "custom";

export interface CustomAsrAdapter {
  name: string;
  transcribeChunk(wavPath: string, offsetSec: number, language: string): Promise<RawWordInput[]>;
}

export interface TranscribeOptions {
  analysisWavPath: string;
  speechMap: SpeechRegion[];
  language?: string;
  model?: string;
  backend?: TranscribeBackend;
  glossary?: string[];
  workDir: string;
  config: RevoxConfig;
  customAdapter?: CustomAsrAdapter;
  signal?: AbortSignal;
  onProgress?: (progress: number, step: string) => void;
}

interface ChunkSpan {
  bufStart: number;
  bufEnd: number;
  srcStart: number;
  srcEnd: number;
}

interface SpeechChunk {
  id: string;
  spans: ChunkSpan[];
  bufferDuration: number;
  totalSpeechDuration: number;
}

export async function transcribePiecewise(options: TranscribeOptions): Promise<TranscriptData> {
  const wav = await readWavFile(options.analysisWavPath);
  const totalDuration = wav.samples.length / wav.sampleRate;
  const language = options.language ?? "auto";
  const model = options.model ?? options.config.defaultModel;
  let backend = await resolveBackend(options.backend ?? "auto", model, options.config, options.customAdapter);
  const chunks = buildSpeechChunks(options.speechMap, 26, 0.12, totalDuration, backend !== "custom");

  await fs.mkdir(options.workDir, { recursive: true });
  const rawWords: RawWordInput[] = [];
  const untranscribedRegions: TimeRange[] = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    options.onProgress?.(Math.round(((i + 1) / Math.max(1, chunks.length)) * 85), `transcribing chunk ${i + 1}/${chunks.length}`);
    const chunkSamples = buildChunkSamples(wav.samples, wav.sampleRate, chunk);
    let words: RawWordInput[] = [];

    if (backend === "transformers") {
      try {
        words = await transcribeSamplesWithTransformers(chunkSamples, wav.sampleRate, chunk.spans, language, model, options.config, options.signal);
      } catch (err) {
        if (options.backend === "auto" || !options.backend) {
          const fallback = await resolveFallbackBackend(model, options.config);
          if (fallback) {
            backend = fallback;
            words = await runFileBackendOnChunk(backend, chunkSamples, wav.sampleRate, chunk, i, language, model, options, options.signal);
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
    } else {
      words = await runFileBackendOnChunk(backend, chunkSamples, wav.sampleRate, chunk, i, language, model, options, options.signal);
    }

    if (words.length === 0 && chunk.totalSpeechDuration >= 0.45) {
      const retrySpans = chunk.spans.length > 1 ? chunk.spans : splitSpanHalf(chunk.spans[0]!);
      for (let r = 0; r < retrySpans.length; r += 1) {
        const span = retrySpans[r]!;
        const subChunk: SpeechChunk = {
          id: `${chunk.id}r${r + 1}`,
          spans: [{ bufStart: 0, bufEnd: span.srcEnd - span.srcStart, srcStart: span.srcStart, srcEnd: span.srcEnd }],
          bufferDuration: span.srcEnd - span.srcStart,
          totalSpeechDuration: span.srcEnd - span.srcStart
        };
        const subSamples = sliceSamples(wav.samples, wav.sampleRate, span.srcStart, span.srcEnd);
        const retried = backend === "transformers"
          ? await transcribeSamplesWithTransformers(subSamples, wav.sampleRate, subChunk.spans, language, model, options.config, options.signal)
          : await runFileBackendOnChunk(backend, subSamples, wav.sampleRate, subChunk, `${i}-retry-${r}`, language, model, options, options.signal);
        words.push(...retried.map((item) => ({ ...item, flag: "untranscribed_retry" as const })));
      }
    }

    if (words.length === 0 && chunk.totalSpeechDuration >= 0.45) {
      for (const span of chunk.spans) {
        if (span.srcEnd - span.srcStart >= 0.45) {
          untranscribedRegions.push({ start: span.srcStart, end: span.srcEnd });
        }
      }
    } else {
      rawWords.push(...words);
    }
  }

  options.onProgress?.(92, "aligning words and applying glossary");
  const { words, sentences } = alignAndBuildTranscript({
    rawWords,
    samples: wav.samples,
    sampleRate: wav.sampleRate,
    glossary: options.glossary ?? options.config.glossary
  });

  return {
    model,
    backend,
    language,
    createdAt: new Date().toISOString(),
    sentences,
    words,
    untranscribedRegions
  };
}

export async function downloadModelAsset(
  modelId: string,
  modelsRoot: string,
  kind: "transformers" | "ggml" | "silero" = "transformers"
): Promise<{ path: string; kind: string; modelId: string }> {
  await fs.mkdir(modelsRoot, { recursive: true });
  if (kind === "transformers") {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = modelsRoot;
    transformers.env.allowRemoteModels = true;
    const task = modelId.toLowerCase().includes("minilm") || modelId.toLowerCase().includes("embed")
      ? "feature-extraction"
      : "automatic-speech-recognition";
    await transformers.pipeline(task, modelId);
    return { path: modelsRoot, kind, modelId };
  }
  if (kind === "ggml") {
    const fileName = modelId.endsWith(".bin") ? modelId : `ggml-${modelId}.bin`;
    const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${fileName}`;
    const dest = path.join(modelsRoot, fileName);
    await fetchToFile(url, dest);
    return { path: dest, kind, modelId: fileName };
  }
  const sileroUrl = "https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx";
  const dest = path.join(modelsRoot, "silero_vad.onnx");
  await fetchToFile(sileroUrl, dest);
  return { path: dest, kind, modelId: "silero_vad.onnx" };
}

function buildSpeechChunks(
  speechMap: SpeechRegion[],
  maxChunkSec: number,
  padSec: number,
  totalDuration: number,
  allowPackedMultiSpan = true
): SpeechChunk[] {
  const speechOnly = speechMap.filter((region) => region.kind === "speech" && region.end - region.start >= 0.12);
  if (speechOnly.length === 0) {
    const end = Number(Math.min(totalDuration, maxChunkSec).toFixed(3));
    return [{
      id: "c1",
      spans: [{ bufStart: 0, bufEnd: end, srcStart: 0, srcEnd: end }],
      bufferDuration: end,
      totalSpeechDuration: end
    }];
  }

  const separatorSec = 0.35;
  const maxNaturalGapSec = 1.2;
  const chunks: SpeechChunk[] = [];

  for (const reg of speechOnly) {
    const start = Math.max(0, reg.start - padSec);
    const end = Math.min(totalDuration, reg.end + padSec);
    let cursor = start;
    while (cursor < end) {
      const pieceEnd = Math.min(end, cursor + maxChunkSec);
      const s = Number(cursor.toFixed(3));
      const e = Number(pieceEnd.toFixed(3));
      const pieceDur = Number((e - s).toFixed(3));
      cursor = pieceEnd;
      if (pieceDur <= 0.04) {
        continue;
      }

      const current = chunks[chunks.length - 1];
      const lastSpan = current?.spans[current.spans.length - 1];
      if (current && lastSpan) {
        const gap = s - lastSpan.srcEnd;
        if (gap <= maxNaturalGapSec) {
          const addedDur = Math.max(0, e - lastSpan.srcEnd);
          if (current.bufferDuration + addedDur <= maxChunkSec) {
            lastSpan.srcEnd = Math.max(lastSpan.srcEnd, e);
            lastSpan.bufEnd = Number((lastSpan.bufStart + (lastSpan.srcEnd - lastSpan.srcStart)).toFixed(3));
            current.bufferDuration = lastSpan.bufEnd;
            current.totalSpeechDuration = Number((current.totalSpeechDuration + addedDur).toFixed(3));
            continue;
          }
        } else if (allowPackedMultiSpan) {
          const nextBufStart = Number((current.bufferDuration + separatorSec).toFixed(3));
          const nextBufEnd = Number((nextBufStart + pieceDur).toFixed(3));
          if (nextBufEnd <= maxChunkSec) {
            current.spans.push({ bufStart: nextBufStart, bufEnd: nextBufEnd, srcStart: s, srcEnd: e });
            current.bufferDuration = nextBufEnd;
            current.totalSpeechDuration = Number((current.totalSpeechDuration + pieceDur).toFixed(3));
            continue;
          }
        }
      }

      chunks.push({
        id: `c${chunks.length + 1}`,
        spans: [{ bufStart: 0, bufEnd: pieceDur, srcStart: s, srcEnd: e }],
        bufferDuration: pieceDur,
        totalSpeechDuration: pieceDur
      });
    }
  }
  return chunks;
}

function splitSpanHalf(span: ChunkSpan): ChunkSpan[] {
  const mid = Number(((span.srcStart + span.srcEnd) / 2).toFixed(3));
  if (mid - span.srcStart < 0.2 || span.srcEnd - mid < 0.2) {
    return [span];
  }
  return [
    { bufStart: 0, bufEnd: Number((mid - span.srcStart).toFixed(3)), srcStart: span.srcStart, srcEnd: mid },
    { bufStart: 0, bufEnd: Number((span.srcEnd - mid).toFixed(3)), srcStart: mid, srcEnd: span.srcEnd }
  ];
}

function buildChunkSamples(samples: Float32Array, sampleRate: number, chunk: SpeechChunk): Float32Array {
  if (chunk.spans.length === 1) {
    const sp = chunk.spans[0]!;
    return sliceSamples(samples, sampleRate, sp.srcStart, sp.srcEnd);
  }
  const out = new Float32Array(Math.max(1, Math.ceil(chunk.bufferDuration * sampleRate)));
  for (const sp of chunk.spans) {
    const seg = sliceSamples(samples, sampleRate, sp.srcStart, sp.srcEnd);
    const dstStart = Math.max(0, Math.round(sp.bufStart * sampleRate));
    const maxCopy = Math.min(seg.length, out.length - dstStart);
    if (maxCopy > 0) {
      out.set(seg.subarray(0, maxCopy), dstStart);
    }
  }
  return out;
}

async function resolveBackend(
  requested: TranscribeBackend,
  model: string,
  config: RevoxConfig,
  customAdapter?: CustomAsrAdapter
): Promise<Exclude<TranscribeBackend, "auto">> {
  if (requested === "custom" || customAdapter) {
    return "custom";
  }
  if (requested !== "auto") {
    return requested;
  }
  if (model.endsWith(".bin") && (await fileExists(model))) {
    return "ffmpeg-whisper";
  }
  return "transformers";
}

async function resolveFallbackBackend(
  model: string,
  config: RevoxConfig
): Promise<Exclude<TranscribeBackend, "auto" | "transformers" | "custom"> | undefined> {
  const candidateGgml = path.join(config.modelsRoot, model.endsWith(".bin") ? model : `ggml-${model}.bin`);
  if (await fileExists(candidateGgml)) {
    return "ffmpeg-whisper";
  }
  if (config.whisperCliPath) {
    return "whisper-cli";
  }
  return undefined;
}

async function runFileBackendOnChunk(
  backend: Exclude<TranscribeBackend, "auto" | "transformers">,
  samples: Float32Array,
  sampleRate: number,
  chunk: SpeechChunk,
  label: number | string,
  language: string,
  model: string,
  options: TranscribeOptions,
  signal?: AbortSignal
): Promise<RawWordInput[]> {
  const chunkWav = path.join(options.workDir, `chunk-${label}-${Date.now()}.wav`);
  const useSingleOffset = chunk.spans.length === 1;
  const offsetSec = useSingleOffset ? chunk.spans[0]!.srcStart : 0;
  try {
    await writeWavFile(chunkWav, sampleRate, samples);
    const raw = await runBackendOnChunk(backend, chunkWav, offsetSec, language, model, options.config, options.customAdapter, signal);
    if (useSingleOffset) {
      return raw;
    }
    return raw.flatMap((w) => mapBufferItemToSpans(w.text, w.start, w.end, chunk.spans, w.confidence, w.flag));
  } finally {
    await fs.rm(chunkWav, { force: true }).catch(() => undefined);
  }
}

async function runBackendOnChunk(
  backend: Exclude<TranscribeBackend, "auto" | "transformers">,
  wavPath: string,
  offsetSec: number,
  language: string,
  model: string,
  config: RevoxConfig,
  customAdapter?: CustomAsrAdapter,
  signal?: AbortSignal
): Promise<RawWordInput[]> {
  if (backend === "custom") {
    if (!customAdapter) {
      throw new RevoxError("MISSING_ASR_ADAPTER", "Custom ASR backend selected without an adapter.", "Pass customAdapter or choose a built-in backend.");
    }
    return customAdapter.transcribeChunk(wavPath, offsetSec, language);
  }

  if (backend === "ffmpeg-whisper") {
    return transcribeWithFfmpegWhisper(wavPath, offsetSec, language, model, config, signal);
  }

  return transcribeWithWhisperCli(wavPath, offsetSec, language, model, config, signal);
}

let cachedPipelineKey = "";
let cachedAsrPipeline: ((audio: Float32Array, opts: Record<string, unknown>) => Promise<unknown>) & { dispose?: () => Promise<void> } | undefined;
let cachedDevice: string | undefined;
const wordTsUnsupportedModels = new Set<string>();

function resolvePreferredDevices(transformers: typeof import("@huggingface/transformers")): string[] {
  const envDevice = process.env.REVOX_DEVICE?.trim();
  if (envDevice) {
    return envDevice === "cpu" ? ["cpu"] : [envDevice, "cpu"];
  }
  const getSupported = (transformers.env.backends?.onnx as { getSupportedDevices?: () => string[] } | undefined)?.getSupportedDevices;
  const supported = typeof getSupported === "function" ? getSupported() : ["cpu"];
  const preferred = ["cuda", "webgpu", "coreml", "cpu"].filter((d) => supported.includes(d));
  return preferred.length > 0 ? preferred : ["cpu"];
}

async function getAsrPipeline(
  transformers: typeof import("@huggingface/transformers"),
  model: string,
  modelsRoot: string,
  device: string
) {
  const key = `${model}::${modelsRoot}::${device}`;
  if (cachedAsrPipeline && cachedPipelineKey === key) {
    return cachedAsrPipeline;
  }
  if (cachedAsrPipeline?.dispose) {
    await cachedAsrPipeline.dispose().catch(() => undefined);
  }
  const pipe = await transformers.pipeline("automatic-speech-recognition", model, { device: device as never });
  cachedAsrPipeline = pipe as unknown as typeof cachedAsrPipeline;
  cachedPipelineKey = key;
  cachedDevice = device;
  return cachedAsrPipeline!;
}

async function transcribeSamplesWithTransformers(
  samples: Float32Array,
  sampleRate: number,
  spans: ChunkSpan[],
  language: string,
  model: string,
  config: RevoxConfig,
  signal?: AbortSignal
): Promise<RawWordInput[]> {
  if (signal?.aborted) {
    throw new RevoxError("JOB_CANCELLED", "Transcription cancelled", "Retry analysis when ready.");
  }
  try {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = config.modelsRoot;
    transformers.env.allowLocalModels = true;

    const devices = cachedDevice && cachedPipelineKey.startsWith(`${model}::${config.modelsRoot}::`)
      ? [cachedDevice, ...(cachedDevice !== "cpu" ? ["cpu"] : [])]
      : resolvePreferredDevices(transformers);

    const durSec = samples.length / sampleRate;
    let lastError: unknown;

    for (const device of devices) {
      try {
        const pipe = await getAsrPipeline(transformers, model, config.modelsRoot, device);
        const runInference = async (tsMode: "word" | boolean) => {
          const opts: Record<string, unknown> = { return_timestamps: tsMode };
          if (durSec > 29.0) {
            opts.chunk_length_s = 30;
            opts.stride_length_s = 4;
          }
          if (language !== "auto") {
            opts.language = language;
            opts.task = "transcribe";
          }
          return (await pipe(samples, opts)) as {
            text?: string;
            chunks?: Array<{ text?: string; timestamp?: [number | null, number | null] }>;
          };
        };

        let output: { text?: string; chunks?: Array<{ text?: string; timestamp?: [number | null, number | null] }> };
        if (!wordTsUnsupportedModels.has(model)) {
          try {
            output = await runInference("word");
          } catch (tsErr) {
            const msg = tsErr instanceof Error ? tsErr.message : String(tsErr);
            if (/cross.?attentions|output_attentions/i.test(msg)) {
              wordTsUnsupportedModels.add(model);
              output = await runInference(true);
            } else {
              throw tsErr;
            }
          }
        } else {
          output = await runInference(true);
        }

        const chunks = output.chunks ?? [];
        if (chunks.length > 0 && chunks.every((c) => Array.isArray(c.timestamp))) {
          const words: RawWordInput[] = [];
          for (const item of chunks) {
            const text = item.text?.trim() ?? "";
            if (!text) {
              continue;
            }
            const s = Math.max(0, item.timestamp?.[0] ?? 0);
            const e = Math.max(s + 0.05, item.timestamp?.[1] ?? s + 0.25);
            words.push(...mapBufferItemToSpans(text, s, e, spans, text.includes(" ") ? 0.85 : 0.88));
          }
          return words;
        }

        if (output.text?.trim()) {
          return mapBufferItemToSpans(output.text.trim(), 0, durSec, spans, 0.78);
        }
        return [];
      } catch (devErr) {
        lastError = devErr;
        if (device === "cpu") {
          throw devErr;
        }
        cachedDevice = undefined;
      }
    }
    throw lastError ?? new Error("Transcription failed on all devices");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RevoxError(
      "TRANSCRIPTION_MODEL_UNAVAILABLE",
      `Local ASR model failed for '${model}': ${msg}`,
      `Download the model once offline setup with: revox setup --model ${model} (or place a GGML .bin model in ${config.modelsRoot}).`
    );
  }
}

function mapBufferItemToSpans(
  text: string,
  bufStart: number,
  bufEnd: number,
  spans: ChunkSpan[],
  confidence: number,
  flag?: RawWordInput["flag"]
): RawWordInput[] {
  const overlapping = spans.filter((sp) => sp.bufEnd > bufStart + 0.01 && sp.bufStart < bufEnd - 0.01);
  if (overlapping.length === 0) {
    const mid = (bufStart + bufEnd) / 2;
    let nearest = spans[0]!;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const sp of spans) {
      const spMid = (sp.bufStart + sp.bufEnd) / 2;
      const dist = Math.abs(spMid - mid);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = sp;
      }
    }
    const clampedS = Math.max(nearest.bufStart, Math.min(nearest.bufEnd - 0.04, bufStart));
    const clampedE = Math.max(clampedS + 0.04, Math.min(nearest.bufEnd, bufEnd));
    const srcS = nearest.srcStart + (clampedS - nearest.bufStart);
    const srcE = nearest.srcStart + (clampedE - nearest.bufStart);
    return text.includes(" ")
      ? distributeSegmentToWords(text, srcS, srcE, confidence, flag)
      : [{ text, start: Number(srcS.toFixed(3)), end: Number(srcE.toFixed(3)), confidence, flag }];
  }

  if (overlapping.length === 1 || !text.includes(" ")) {
    let best = overlapping[0]!;
    if (overlapping.length > 1) {
      let bestOverlap = -1;
      for (const sp of overlapping) {
        const ov = Math.min(bufEnd, sp.bufEnd) - Math.max(bufStart, sp.bufStart);
        if (ov > bestOverlap) {
          bestOverlap = ov;
          best = sp;
        }
      }
    }
    const clampedS = Math.max(best.bufStart, bufStart);
    const clampedE = Math.max(clampedS + 0.04, Math.min(best.bufEnd, bufEnd));
    const srcS = best.srcStart + (clampedS - best.bufStart);
    const srcE = best.srcStart + (clampedE - best.bufStart);
    return text.includes(" ")
      ? distributeSegmentToWords(text, srcS, srcE, confidence, flag)
      : [{ text, start: Number(srcS.toFixed(3)), end: Number(srcE.toFixed(3)), confidence, flag }];
  }

  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }
  const overlaps = overlapping.map((sp) => {
    const s = Math.max(bufStart, sp.bufStart);
    const e = Math.max(s + 0.04, Math.min(bufEnd, sp.bufEnd));
    return {
      sp,
      dur: Math.max(0.04, e - s),
      srcS: sp.srcStart + (s - sp.bufStart),
      srcE: sp.srcStart + (e - sp.bufStart)
    };
  });
  const totalOv = overlaps.reduce((acc, item) => acc + item.dur, 0);
  const words: RawWordInput[] = [];
  let tokIdx = 0;

  for (let i = 0; i < overlaps.length && tokIdx < tokens.length; i += 1) {
    const item = overlaps[i]!;
    const remainingTokens = tokens.length - tokIdx;
    const take = i === overlaps.length - 1
      ? remainingTokens
      : Math.max(1, Math.min(remainingTokens - (overlaps.length - 1 - i), Math.round((item.dur / Math.max(0.01, totalOv)) * tokens.length)));
    const sliceText = tokens.slice(tokIdx, tokIdx + take).join(" ");
    tokIdx += take;
    words.push(...distributeSegmentToWords(sliceText, item.srcS, item.srcE, confidence, flag));
  }
  return words;
}

async function transcribeWithFfmpegWhisper(
  wavPath: string,
  offsetSec: number,
  language: string,
  model: string,
  config: RevoxConfig,
  signal?: AbortSignal
): Promise<RawWordInput[]> {
  const modelPath = (await fileExists(model)) ? model : path.join(config.modelsRoot, model.endsWith(".bin") ? model : `ggml-${model}.bin`);
  if (!(await fileExists(modelPath))) {
    throw new RevoxError(
      "GGML_MODEL_NOT_FOUND",
      `Whisper GGML model file not found: ${modelPath}`,
      `Run: revox setup --kind ggml --model small`
    );
  }
  const jsonDest = `${wavPath}.whisper.json`;
  const escapedModel = escapeFfmpegFilterValue(modelPath);
  const escapedDest = escapeFfmpegFilterValue(jsonDest);
  const langOpt = language === "auto" ? "auto" : language;
  const filter = `whisper=model='${escapedModel}':language=${langOpt}:destination='${escapedDest}':format=json`;

  try {
    await runBinary(config.ffmpegPath, ["-y", "-v", "error", "-i", wavPath, "-af", filter, "-f", "null", "-"], { signal });
    const raw = await fs.readFile(jsonDest, "utf8");
    return parseWhisperJsonLines(raw, offsetSec);
  } finally {
    await fs.rm(jsonDest, { force: true }).catch(() => undefined);
  }
}

async function transcribeWithWhisperCli(
  wavPath: string,
  offsetSec: number,
  language: string,
  model: string,
  config: RevoxConfig,
  signal?: AbortSignal
): Promise<RawWordInput[]> {
  const cli = config.whisperCliPath;
  if (!cli) {
    throw new RevoxError("MISSING_WHISPER_CLI", "whisper-cli path is not configured.", "Set REVOX_WHISPER_CLI or use the transformers/ffmpeg-whisper backend.");
  }
  const modelPath = (await fileExists(model)) ? model : path.join(config.modelsRoot, model);
  const outPrefix = `${wavPath}.out`;
  await runBinary(
    cli,
    ["-m", modelPath, "-f", wavPath, "-l", language === "auto" ? "auto" : language, "-ojf", "-of", outPrefix],
    { signal }
  );
  const jsonFile = `${outPrefix}.json`;
  try {
    const raw = await fs.readFile(jsonFile, "utf8");
    return parseWhisperCliJson(raw, offsetSec);
  } finally {
    await fs.rm(jsonFile, { force: true }).catch(() => undefined);
  }
}

function parseWhisperJsonLines(raw: string, offsetSec: number): RawWordInput[] {
  const words: RawWordInput[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const item = JSON.parse(trimmed) as { start?: number; end?: number; text?: string };
      if (item.text?.trim()) {
        const s = (item.start ?? 0) / 1000 + offsetSec;
        const e = Math.max(s + 0.08, (item.end ?? (item.start ?? 0) + 400) / 1000 + offsetSec);
        words.push(...distributeSegmentToWords(item.text, s, e, 0.85));
      }
    } catch {
    }
  }
  return words;
}

function parseWhisperCliJson(raw: string, offsetSec: number): RawWordInput[] {
  const parsed = JSON.parse(raw) as {
    transcription?: Array<{
      offsets?: { from?: number; to?: number };
      text?: string;
      tokens?: Array<{ text?: string; p?: number; offsets?: { from?: number; to?: number } }>;
    }>;
  };
  const words: RawWordInput[] = [];
  for (const seg of parsed.transcription ?? []) {
    if (seg.tokens && seg.tokens.length > 0) {
      let buf = "";
      let start = 0;
      let end = 0;
      let probs: number[] = [];
      const flush = (): void => {
        if (buf.trim()) {
          const avg = probs.reduce((a, b) => a + b, 0) / Math.max(1, probs.length);
          words.push({ text: buf.trim(), start, end: Math.max(start + 0.04, end), confidence: avg || 0.8 });
        }
        buf = "";
        probs = [];
      };
      for (const tok of seg.tokens) {
        const txt = tok.text ?? "";
        if (txt.startsWith("[_") && txt.endsWith("]")) {
          continue;
        }
        if (txt.startsWith(" ") && buf.length > 0) {
          flush();
        }
        const tStart = (tok.offsets?.from ?? 0) / 1000 + offsetSec;
        const tEnd = (tok.offsets?.to ?? 0) / 1000 + offsetSec;
        if (!buf) {
          start = tStart;
        }
        end = tEnd;
        buf += txt;
        probs.push(tok.p ?? 0.8);
      }
      flush();
    } else if (seg.text?.trim()) {
      const s = (seg.offsets?.from ?? 0) / 1000 + offsetSec;
      const e = (seg.offsets?.to ?? 0) / 1000 + offsetSec;
      words.push(...distributeSegmentToWords(seg.text, s, e, 0.8));
    }
  }
  return words;
}

async function fetchToFile(url: string, dest: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new RevoxError("MODEL_DOWNLOAD_FAILED", `Failed to download ${url}: HTTP ${response.status}`, "Verify network connectivity and model name.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  await fs.writeFile(dest, bytes);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function escapeFfmpegFilterValue(value: string): string {
  return value.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
