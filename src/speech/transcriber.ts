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

interface SpeechChunk {
  id: string;
  start: number;
  end: number;
}

export async function transcribePiecewise(options: TranscribeOptions): Promise<TranscriptData> {
  const wav = await readWavFile(options.analysisWavPath);
  const chunks = buildSpeechChunks(options.speechMap, 22, 0.12, wav.samples.length / wav.sampleRate);
  const language = options.language ?? "auto";
  const model = options.model ?? options.config.defaultModel;
  const backend = await resolveBackend(options.backend ?? "auto", model, options.config, options.customAdapter);

  await fs.mkdir(options.workDir, { recursive: true });
  const rawWords: RawWordInput[] = [];
  const untranscribedRegions: TimeRange[] = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    options.onProgress?.(Math.round(((i + 1) / Math.max(1, chunks.length)) * 85), `transcribing chunk ${i + 1}/${chunks.length}`);
    const chunkWav = path.join(options.workDir, `chunk-${i}-${Date.now()}.wav`);
    try {
      const slice = sliceSamples(wav.samples, wav.sampleRate, chunk.start, chunk.end);
      await writeWavFile(chunkWav, wav.sampleRate, slice);
      let words = await runBackendOnChunk(backend, chunkWav, chunk.start, language, model, options.config, options.customAdapter, options.signal);

      if (words.length === 0 && chunk.end - chunk.start >= 0.45) {
        const subChunks = splitChunkHalf(chunk);
        for (const sub of subChunks) {
          const subWav = path.join(options.workDir, `chunk-${i}-retry-${Date.now()}.wav`);
          try {
            await writeWavFile(subWav, wav.sampleRate, sliceSamples(wav.samples, wav.sampleRate, sub.start, sub.end));
            const retried = await runBackendOnChunk(
              backend,
              subWav,
              sub.start,
              language,
              model,
              options.config,
              options.customAdapter,
              options.signal
            );
            words.push(...retried.map((item) => ({ ...item, flag: "untranscribed_retry" as const })));
          } finally {
            await fs.rm(subWav, { force: true }).catch(() => undefined);
          }
        }
      }

      if (words.length === 0 && chunk.end - chunk.start >= 0.45) {
        untranscribedRegions.push({ start: chunk.start, end: chunk.end });
      } else {
        rawWords.push(...words);
      }
    } finally {
      await fs.rm(chunkWav, { force: true }).catch(() => undefined);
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
  totalDuration: number
): SpeechChunk[] {
  const speechOnly = speechMap.filter((region) => region.kind === "speech" && region.end - region.start >= 0.12);
  if (speechOnly.length === 0) {
    return [{ id: "c1", start: 0, end: Math.min(totalDuration, maxChunkSec) }];
  }
  const merged: SpeechChunk[] = [];
  for (const reg of speechOnly) {
    const start = Math.max(0, reg.start - padSec);
    const end = Math.min(totalDuration, reg.end + padSec);
    const last = merged[merged.length - 1];
    if (last && start - last.end < 0.25 && end - last.start <= maxChunkSec) {
      last.end = Math.max(last.end, end);
      continue;
    }
    if (end - start <= maxChunkSec) {
      merged.push({ id: `c${merged.length + 1}`, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) });
      continue;
    }
    let cursor = start;
    while (cursor < end) {
      const pieceEnd = Math.min(end, cursor + maxChunkSec);
      merged.push({
        id: `c${merged.length + 1}`,
        start: Number(cursor.toFixed(3)),
        end: Number(pieceEnd.toFixed(3))
      });
      cursor = pieceEnd;
    }
  }
  return merged;
}

function splitChunkHalf(chunk: SpeechChunk): SpeechChunk[] {
  const mid = Number(((chunk.start + chunk.end) / 2).toFixed(3));
  if (mid - chunk.start < 0.2 || chunk.end - mid < 0.2) {
    return [chunk];
  }
  return [
    { id: `${chunk.id}a`, start: chunk.start, end: mid },
    { id: `${chunk.id}b`, start: mid, end: chunk.end }
  ];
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
  const candidateGgml = path.join(config.modelsRoot, model.endsWith(".bin") ? model : `ggml-${model}.bin`);
  if (await fileExists(candidateGgml)) {
    return "ffmpeg-whisper";
  }
  if (config.whisperCliPath) {
    return "whisper-cli";
  }
  return "transformers";
}

async function runBackendOnChunk(
  backend: Exclude<TranscribeBackend, "auto">,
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

  if (backend === "whisper-cli") {
    return transcribeWithWhisperCli(wavPath, offsetSec, language, model, config, signal);
  }

  return transcribeWithTransformers(wavPath, offsetSec, language, model, config, signal);
}

let cachedPipelineKey = "";
let cachedAsrPipeline: ((audio: Float32Array, opts: Record<string, unknown>) => Promise<unknown>) | undefined;

async function transcribeWithTransformers(
  wavPath: string,
  offsetSec: number,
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
    const key = `${model}::${config.modelsRoot}`;
    if (!cachedAsrPipeline || cachedPipelineKey !== key) {
      const pipe = await transformers.pipeline("automatic-speech-recognition", model);
      cachedAsrPipeline = pipe as unknown as (audio: Float32Array, opts: Record<string, unknown>) => Promise<unknown>;
      cachedPipelineKey = key;
    }

    const wav = await readWavFile(wavPath);
    const generateOpts: Record<string, unknown> = {
      return_timestamps: "word",
      chunk_length_s: 30,
      stride_length_s: 4
    };
    if (language !== "auto") {
      generateOpts.language = language;
      generateOpts.task = "transcribe";
    }

    const output = (await cachedAsrPipeline(wav.samples, generateOpts)) as {
      text?: string;
      chunks?: Array<{ text?: string; timestamp?: [number | null, number | null] }>;
    };

    const chunks = output.chunks ?? [];
    if (chunks.length > 0 && chunks.every((c) => Array.isArray(c.timestamp))) {
      const words: RawWordInput[] = [];
      for (const item of chunks) {
        const text = item.text?.trim() ?? "";
        if (!text) {
          continue;
        }
        const s = Math.max(0, item.timestamp?.[0] ?? 0) + offsetSec;
        const e = Math.max(s + 0.05, (item.timestamp?.[1] ?? (item.timestamp?.[0] ?? 0) + 0.25) + offsetSec);
        if (text.includes(" ")) {
          words.push(...distributeSegmentToWords(text, s, e, 0.85));
        } else {
          words.push({ text, start: s, end: e, confidence: 0.88 });
        }
      }
      return words;
    }

    if (output.text?.trim()) {
      return distributeSegmentToWords(output.text, offsetSec, offsetSec + wav.samples.length / wav.sampleRate, 0.78);
    }
    return [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RevoxError(
      "TRANSCRIPTION_MODEL_UNAVAILABLE",
      `Local ASR model failed for '${model}': ${msg}`,
      `Download the model once offline setup with: revox setup --model ${model} (or place a GGML .bin model in ${config.modelsRoot}).`
    );
  }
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
