import os from "node:os";
import path from "node:path";
import type { EnhanceOptions, PresetName, RevoxConfig, SilenceConfig } from "../types/index.js";

export const SILENCE_PRESETS: Record<PresetName, SilenceConfig> = {
  natural: {
    minPauseSec: 0.6,
    padBeforeSec: 0.1,
    padAfterSec: 0.2,
    minKeptSpeechSec: 0.3,
    targetPauseSec: 0.25,
    noiseFloorPercentile: 10,
    speechDbMargin: 9,
    screenDemoAction: "keep"
  },
  tight: {
    minPauseSec: 0.42,
    padBeforeSec: 0.08,
    padAfterSec: 0.14,
    minKeptSpeechSec: 0.28,
    targetPauseSec: 0.14,
    noiseFloorPercentile: 10,
    speechDbMargin: 8,
    screenDemoAction: "speedup"
  },
  fast: {
    minPauseSec: 0.3,
    padBeforeSec: 0.06,
    padAfterSec: 0.1,
    minKeptSpeechSec: 0.24,
    targetPauseSec: 0.08,
    noiseFloorPercentile: 12,
    speechDbMargin: 7,
    screenDemoAction: "speedup"
  }
};

export const DEFAULT_ENHANCE_OPTIONS: EnhanceOptions = {
  denoise: true,
  denoiseStrength: 12,
  highpassHz: 80,
  compress: true,
  targetLufs: -14,
  truePeakDb: -1,
  lra: 7
};

export const AUDIO_ENHANCE_PRESETS: Record<string, EnhanceOptions> = {
  podcast: {
    denoise: true,
    denoiseStrength: 14,
    highpassHz: 85,
    compress: true,
    targetLufs: -16,
    truePeakDb: -1,
    lra: 7
  },
  youtube: DEFAULT_ENHANCE_OPTIONS,
  broadcast: {
    denoise: true,
    denoiseStrength: 10,
    highpassHz: 90,
    compress: true,
    targetLufs: -23,
    truePeakDb: -2,
    lra: 7
  },
  clean_voice: {
    denoise: true,
    denoiseStrength: 18,
    highpassHz: 100,
    compress: false,
    targetLufs: -16,
    truePeakDb: -1,
    lra: 9
  }
};

export const DEFAULT_GLOSSARY = [
  "Revox",
  "EditCode",
  "MCP",
  "TypeScript",
  "JavaScript",
  "Node.js",
  "FFmpeg",
  "FFprobe",
  "Whisper",
  "Silero",
  "ONNX",
  "JOIN",
  "SELECT",
  "WHERE",
  "API",
  "JSON",
  "SRT",
  "VTT",
  "Hinglish",
  "cinecode"
];

export const HINGLISH_FILLERS = new Set([
  "um",
  "umm",
  "uh",
  "uhh",
  "er",
  "erm",
  "ah",
  "ahh",
  "hmm",
  "matlab",
  "toh",
  "to",
  "basically",
  "actually",
  "literally",
  "like",
  "acha",
  "accha",
  "hain",
  "na",
  "yaar",
  "dekho",
  "samjhe"
]);

export const RESTART_PHRASES = [
  "ruko",
  "phir se",
  "fir se",
  "ek second",
  "ek minute",
  "wait",
  "sorry",
  "my bad",
  "cut",
  "retake",
  "take two",
  "dubara",
  "dobara",
  "let me redo",
  "start again",
  "wapas"
];

export function loadConfig(overrides: Partial<RevoxConfig> = {}): RevoxConfig {
  const cwd = process.cwd();
  const home = os.homedir();
  const storeRoot = overrides.storeRoot ?? process.env.REVOX_STORE_ROOT ?? path.join(cwd, ".revox", "projects");
  const modelsRoot = overrides.modelsRoot ?? process.env.REVOX_MODELS_ROOT ?? path.join(home, ".revox", "models");
  const envRoots = process.env.REVOX_ALLOWED_ROOTS
    ? process.env.REVOX_ALLOWED_ROOTS.split(path.delimiter).map((item) => item.trim()).filter(Boolean)
    : [];
  const allowedRoots = Array.from(new Set([cwd, storeRoot, modelsRoot, os.tmpdir(), ...envRoots, ...(overrides.allowedRoots ?? [])]));
  const allowAllEnv = process.env.REVOX_ALLOW_ALL === "1" || process.env.REVOX_ALLOW_ALL === "true";

  return {
    storeRoot: path.resolve(storeRoot),
    modelsRoot: path.resolve(modelsRoot),
    allowedRoots: allowedRoots.map((item) => path.resolve(item)),
    allowAllPaths: overrides.allowAllPaths ?? allowAllEnv,
    ffmpegPath: overrides.ffmpegPath ?? process.env.REVOX_FFMPEG_PATH ?? "ffmpeg",
    ffprobePath: overrides.ffprobePath ?? process.env.REVOX_FFPROBE_PATH ?? "ffprobe",
    whisperCliPath: overrides.whisperCliPath ?? process.env.REVOX_WHISPER_CLI,
    defaultModel: overrides.defaultModel ?? process.env.REVOX_MODEL ?? "onnx-community/whisper-small",
    embeddingModel: overrides.embeddingModel ?? process.env.REVOX_EMBED_MODEL ?? "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    vadModelPath: overrides.vadModelPath ?? process.env.REVOX_VAD_MODEL,
    glossary: overrides.glossary ?? DEFAULT_GLOSSARY,
    largeRemovalThresholdSec: overrides.largeRemovalThresholdSec ?? 20,
    largeRemovalThresholdRatio: overrides.largeRemovalThresholdRatio ?? 0.2
  };
}
