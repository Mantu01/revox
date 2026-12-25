export type PresetName = "natural" | "tight" | "fast";

export type ScreenDemoAction = "keep" | "speedup" | "flag";

export interface SilenceConfig {
  minPauseSec: number;
  padBeforeSec: number;
  padAfterSec: number;
  minKeptSpeechSec: number;
  targetPauseSec: number;
  noiseFloorPercentile: number;
  speechDbMargin: number;
  screenDemoAction: ScreenDemoAction;
}

export interface MediaStreamInfo {
  index: number;
  codecType: "video" | "audio" | "subtitle" | "data";
  codecName: string;
  startTime: number;
  duration: number;
  bitRate?: number;
  width?: number;
  height?: number;
  rFrameRate?: string;
  avgFrameRate?: string;
  fps?: number;
  rotation?: number;
  sampleRate?: number;
  channels?: number;
  channelLayout?: string;
  pixFmt?: string;
}

export interface MediaFacts {
  sourcePath: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  formatName: string;
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  fps: number;
  isVfr: boolean;
  width?: number;
  height?: number;
  rotation: number;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate: number;
  channels: number;
  streamOffsetSec: number;
  streams: MediaStreamInfo[];
}

export interface TimeRange {
  start: number;
  end: number;
}

export interface SpeechRegion {
  id: string;
  start: number;
  end: number;
  kind: "speech" | "silence";
  avgDb: number;
  minDb: number;
  vadConfidence: number;
  screenActive?: boolean;
  screenScore?: number;
}

export type WordFlag = "low_confidence" | "untranscribed_retry" | "glossary";

export interface WordToken {
  id: string;
  text: string;
  roman?: string;
  start: number;
  end: number;
  confidence: number;
  language?: "en" | "hi" | "hinglish";
  sentenceId: string;
  flag?: WordFlag;
}

export interface SentenceSegment {
  id: string;
  index: number;
  text: string;
  roman?: string;
  start: number;
  end: number;
  confidence: number;
  wordIds: string[];
  chunkId?: string;
  flags?: string[];
}

export interface TranscriptData {
  model: string;
  backend: string;
  language: string;
  createdAt: string;
  sentences: SentenceSegment[];
  words: WordToken[];
  untranscribedRegions: TimeRange[];
}

export type CandidateType =
  | "stutter"
  | "filler"
  | "false_start"
  | "retake"
  | "off_script"
  | "reworded_repeat"
  | "silence"
  | "clap_marker";

export interface TakeScore {
  sentenceId: string;
  start: number;
  end: number;
  completeness: number;
  paceWps: number;
  stumbles: number;
  audioQuality: number;
  overall: number;
  recommended: boolean;
}

export interface TakeGroup {
  id: string;
  topic: string;
  takes: TakeScore[];
  recommendedSentenceId: string;
  reason: string;
}

export interface CandidateItem {
  id: string;
  type: CandidateType;
  start: number;
  end: number;
  sentenceIds: string[];
  wordIds: string[];
  groupId?: string;
  suggestedAction: "remove" | "keep" | "unsure";
  confidence: number;
  reason: string;
  previewText: string;
}

export interface CandidatesData {
  sensitivity: "low" | "medium" | "high";
  createdAt: string;
  items: CandidateItem[];
  takeGroups: TakeGroup[];
}

export type DecisionAction = "keep" | "remove" | "unsure";

export type DecisionAuthor = "rule" | "agent" | "user";

export interface DecisionEntry {
  id: string;
  start: number;
  end: number;
  action: DecisionAction;
  reasonType: string;
  note: string;
  confidence: number;
  author: DecisionAuthor;
  locked: boolean;
  groupId?: string;
  sentenceIds?: string[];
  wordIds?: string[];
}

export interface DecisionList {
  version: number;
  updatedAt: string;
  entries: DecisionEntry[];
}

export interface EnhanceOptions {
  denoise: boolean;
  denoiseStrength: number;
  highpassHz: number;
  compress: boolean;
  targetLufs: number;
  truePeakDb: number;
  lra: number;
}

export interface OutputSegment {
  id: string;
  sourceStart: number;
  sourceEnd: number;
  outputStart: number;
  outputEnd: number;
}

export interface EditCodeEDL {
  format: "revox.edl.v1";
  projectId: string;
  createdAt: string;
  source: {
    path: string;
    sha256: string;
    durationSec: number;
    fps: number;
    sampleRate: number;
  };
  decisionVersion: number;
  keptRanges: OutputSegment[];
  decisions: DecisionEntry[];
  stats: {
    sourceDurationSec: number;
    outputDurationSec: number;
    removedSec: number;
    keptCount: number;
    removedCount: number;
  };
}

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface JobRecord<T = unknown> {
  id: string;
  projectId?: string;
  type: string;
  status: JobStatus;
  progress: number;
  step: string;
  createdAt: string;
  updatedAt: string;
  result?: T;
  error?: string;
}

export interface ProjectWorkingFiles {
  audioWavPath: string;
  analysisWavPath: string;
  cfrVideoPath?: string;
  proxyVideoPath?: string;
  enhancedAudioPath?: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  preset: PresetName;
  createdAt: string;
  updatedAt: string;
  source: MediaFacts;
  working: ProjectWorkingFiles;
  decisionVersion: number;
  activeEnhance?: EnhanceOptions;
  hardwareEncoder?: string;
}

export interface SubtitleCue {
  index: number;
  start: number;
  end: number;
  text: string;
  lines: string[];
  sentenceId?: string;
}

export type ExportFormat =
  | "mp4"
  | "mkv"
  | "mov"
  | "webm"
  | "wav"
  | "m4a"
  | "mp3"
  | "flac"
  | "srt"
  | "vtt"
  | "words_json"
  | "decisions"
  | "report";

export type QualityTier = "draft" | "standard" | "high";

export type RenderMode = "reencode" | "smart" | "stream_copy";

export interface QualityIssue {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  timeSec?: number;
  suggestion: string;
}

export interface RevoxConfig {
  storeRoot: string;
  modelsRoot: string;
  allowedRoots: string[];
  ffmpegPath: string;
  ffprobePath: string;
  whisperCliPath?: string;
  defaultModel: string;
  embeddingModel: string;
  vadModelPath?: string;
  glossary: string[];
  largeRemovalThresholdSec: number;
  largeRemovalThresholdRatio: number;
}
