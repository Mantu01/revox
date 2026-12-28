import fs from "node:fs/promises";
import path from "node:path";
import type {
  CandidatesData,
  DecisionAuthor,
  DecisionList,
  EditCodeEDL,
  EnhanceOptions,
  ExportFormat,
  JobRecord,
  MediaFacts,
  PresetName,
  ProjectRecord,
  QualityTier,
  RenderMode,
  RenderOverrides,
  RevoxConfig,
  SilenceConfig,
  SpeechRegion,
  TimeRange,
  TranscriptData
} from "../types/index.js";
import { AUDIO_EXPORT_FORMATS, VIDEO_EXPORT_FORMATS } from "../types/index.js";
import { enhanceAudio, measureLoudness, type LoudnessMetrics } from "../audio/enhance.js";
import { analyzeSilence, snapCutsAwayFromWords, type SilenceAnalysisResult } from "../audio/silence.js";
import { analyzeAudioSync, mergeAudioTracks, type AudioSyncResult } from "../audio/sync.js";
import { DEFAULT_ENHANCE_OPTIONS, loadConfig, SILENCE_PRESETS } from "./config.js";
import { JobRunner } from "./jobs.js";
import { runBinary } from "./process.js";
import {
  RevoxError,
  allocateUniquePath,
  assertAllowedPath,
  assertReadableMedia
} from "./safety.js";
import { detectCandidates } from "../decisions/candidates.js";
import {
  applyDecisionOperations,
  computeKeptSegments,
  resolveEffectiveRemovals,
  type DecisionOperationInput
} from "../decisions/engine.js";
import { runQualityCheck, type QualityCheckResult } from "../decisions/quality.js";
import { verifyDecisions } from "../decisions/verify.js";
import { exportEditCodeEDL, importEditCodeEDL } from "../integrations/editcode.js";
import { joinClips, renderCutSegments, type JoinClipConversion } from "../media/cut-join.js";
import {
  detectVideoEncoder,
  isAudioOnlyExtension,
  isVideoExtension,
  normalizeExtension
} from "../media/encoder.js";
import { ingestMedia } from "../media/ingest.js";
import { probeMedia } from "../media/probe.js";
import { detectScreenActivity, type ScreenSample } from "../media/screen.js";
import { smartRender } from "../media/smart-render.js";
import {
  convertMedia,
  editAudio,
  editVideo,
  extractThumbnail,
  type AudioEditOptions,
  type VideoEditOptions
} from "../media/transform.js";
import {
  downloadModelAsset,
  transcribePiecewise,
  type CustomAsrAdapter,
  type TranscribeBackend
} from "../speech/transcriber.js";
import { ProjectStore } from "../store/project-store.js";
import {
  buildSubtitleCues,
  correctTranscriptText,
  formatSrt,
  formatVtt,
  projectWordsToOutputTimeline
} from "../subtitles/generator.js";

export class RevoxService {
  readonly config: RevoxConfig;
  readonly store: ProjectStore;
  readonly jobs: JobRunner;

  constructor(overrides: Partial<RevoxConfig> = {}) {
    this.config = loadConfig(overrides);
    this.store = new ProjectStore(this.config.storeRoot);
    this.jobs = new JobRunner();
  }

  async createProject(options: {
    files: string[];
    preset?: PresetName;
    name?: string;
    allowedRoots?: string[];
    generateProxy?: boolean;
  }): Promise<{
    projectId: string;
    project: ProjectRecord;
    mediaFacts: MediaFacts;
    extraFiles: MediaFacts[];
  }> {
    if (!options.files || options.files.length === 0) {
      throw new RevoxError("NO_FILES_PROVIDED", "At least one media file is required.", "Provide a valid audio or video file path.");
    }
    const roots = this.mergedRoots(undefined, options.allowedRoots);
    const verifiedFiles: string[] = [];
    for (const file of options.files) {
      verifiedFiles.push(await assertReadableMedia(file, roots, this.config.allowAllPaths));
    }

    const primaryFile = verifiedFiles[0]!;
    const preset = options.preset ?? "natural";
    const projectName = options.name ?? path.parse(primaryFile).name;
    const { projectId, dirs } = await this.store.createLayout(projectName);

    const ingested = await ingestMedia(primaryFile, dirs.working!, this.config, {
      generateProxy: options.generateProxy
    });

    const projectRoots = Array.from(
      new Set([...(options.allowedRoots ?? []).map((r) => path.resolve(r)), ...verifiedFiles.map((f) => path.dirname(f))])
    );
    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: projectId,
      name: projectName,
      preset,
      createdAt: now,
      updatedAt: now,
      source: ingested.facts,
      working: ingested.working,
      decisionVersion: 0,
      hardwareEncoder: ingested.hardwareEncoder,
      allowedRoots: projectRoots
    };
    await this.store.saveProject(project);
    await this.store.saveDecisions(projectId, { version: 0, updatedAt: now, entries: [] });

    const extraFiles: MediaFacts[] = [];
    for (const extra of verifiedFiles.slice(1)) {
      extraFiles.push(await probeMedia(extra, this.config.ffprobePath));
    }

    return {
      projectId,
      project,
      mediaFacts: ingested.facts,
      extraFiles
    };
  }

  async listProjects(): Promise<Array<{ id: string; name: string; fileName: string; durationSec: number; decisionVersion: number; createdAt: string }>> {
    const items = await this.store.listProjects();
    return items.map((p) => ({
      id: p.id,
      name: p.name,
      fileName: p.source.fileName,
      durationSec: p.source.durationSec,
      decisionVersion: p.decisionVersion,
      createdAt: p.createdAt
    }));
  }

  async inspectMediaFile(
    filePath: string,
    options: { allowedRoots?: string[]; includeLoudness?: boolean } = {}
  ): Promise<{ facts: MediaFacts; loudness?: LoudnessMetrics }> {
    const verified = await assertReadableMedia(filePath, this.mergedRoots(undefined, options.allowedRoots), this.config.allowAllPaths);
    const facts = await probeMedia(verified, this.config.ffprobePath);
    const loudness = options.includeLoudness && facts.hasAudio
      ? await measureLoudness(verified, this.config.ffmpegPath)
      : undefined;
    return { facts, loudness };
  }

  async getCapabilities(): Promise<{
    ffmpegAvailable: boolean;
    hardwareEncoder: string;
    supportedVideoFormats: readonly string[];
    supportedAudioFormats: readonly string[];
    supportedDataFormats: readonly string[];
    modelsRoot: string;
    cachedModels: string[];
    allowAllPaths: boolean;
    allowedRoots: string[];
  }> {
    let ffmpegAvailable = false;
    let hardwareEncoder = "libx264";
    try {
      await runBinary(this.config.ffmpegPath, ["-version"], { timeoutMs: 5000 });
      ffmpegAvailable = true;
      hardwareEncoder = await detectVideoEncoder(this.config.ffmpegPath);
    } catch {
    }
    let cachedModels: string[] = [];
    try {
      cachedModels = await fs.readdir(this.config.modelsRoot);
    } catch {
    }
    return {
      ffmpegAvailable,
      hardwareEncoder,
      supportedVideoFormats: VIDEO_EXPORT_FORMATS,
      supportedAudioFormats: AUDIO_EXPORT_FORMATS,
      supportedDataFormats: ["srt", "vtt", "words_json", "decisions", "report"],
      modelsRoot: this.config.modelsRoot,
      cachedModels,
      allowAllPaths: this.config.allowAllPaths,
      allowedRoots: this.config.allowedRoots
    };
  }

  async setupModels(options: {
    model?: string;
    kind?: "transformers" | "ggml" | "silero";
  } = {}): Promise<{ path: string; kind: string; modelId: string }> {
    const kind = options.kind ?? "transformers";
    const model = options.model ?? (kind === "ggml" ? "small" : this.config.defaultModel);
    return downloadModelAsset(model, this.config.modelsRoot, kind);
  }

  analyze(
    projectId: string,
    options: {
      language?: string;
      model?: string;
      backend?: TranscribeBackend;
      preset?: PresetName;
      detectScreenMotion?: boolean;
      glossary?: string[];
      customAdapter?: CustomAsrAdapter;
    } = {}
  ): JobRecord<{
    projectId: string;
    speechRegions: number;
    sentences: number;
    words: number;
    untranscribedRegions: number;
    candidates: number;
    takeGroups: number;
  }> {
    return this.jobs.enqueue("analyze", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const preset = options.preset ?? project.preset;
      const silenceCfg = SILENCE_PRESETS[preset];

      if (!project.source.hasAudio) {
        const emptyTranscript: TranscriptData = {
          model: "none",
          backend: "none",
          language: options.language ?? "auto",
          createdAt: new Date().toISOString(),
          sentences: [],
          words: [],
          untranscribedRegions: []
        };
        const emptyCandidates: CandidatesData = {
          sensitivity: "medium",
          createdAt: new Date().toISOString(),
          items: [],
          takeGroups: []
        };
        await Promise.all([
          this.store.saveSpeechMap(projectId, []),
          this.store.saveTranscript(projectId, emptyTranscript),
          this.store.saveCandidates(projectId, emptyCandidates)
        ]);
        return {
          projectId,
          speechRegions: 0,
          sentences: 0,
          words: 0,
          untranscribedRegions: 0,
          candidates: 0,
          takeGroups: 0
        };
      }

      const cacheKey = {
        sha256: project.source.sha256,
        language: options.language ?? "auto",
        model: options.model ?? this.config.defaultModel,
        backend: options.backend ?? "auto",
        preset,
        glossary: options.glossary ?? this.config.glossary
      };

      ctx.updateProgress(10, "checking analysis cache");
      const cached = await this.store.readStepCache<{
        speechMap: SpeechRegion[];
        transcript: TranscriptData;
        candidates: CandidatesData;
      }>(projectId, "analyze", cacheKey);

      if (cached && !options.customAdapter) {
        await this.store.saveSpeechMap(projectId, cached.speechMap);
        await this.store.saveTranscript(projectId, cached.transcript);
        await this.store.saveCandidates(projectId, cached.candidates);
        return {
          projectId,
          speechRegions: cached.speechMap.length,
          sentences: cached.transcript.sentences.length,
          words: cached.transcript.words.length,
          untranscribedRegions: cached.transcript.untranscribedRegions.length,
          candidates: cached.candidates.items.length,
          takeGroups: cached.candidates.takeGroups.length
        };
      }

      ctx.updateProgress(20, "detecting voice activity and screen motion");
      const screenSamplesPromise =
        project.source.hasVideo && options.detectScreenMotion !== false
          ? (async () => {
              const cachedScreen = await this.store.readStepCache<ScreenSample[]>(projectId, "screen", {
                sha256: project.source.sha256
              });
              if (cachedScreen) {
                return cachedScreen;
              }
              const samples = await detectScreenActivity(
                project.working.cfrVideoPath ?? project.source.sourcePath,
                this.config.ffmpegPath,
                ctx.signal
              );
              await this.store.writeStepCache(projectId, "screen", { sha256: project.source.sha256 }, samples);
              return samples;
            })()
          : Promise.resolve([] as ScreenSample[]);

      const silenceResult = await analyzeSilence(project.working.analysisWavPath, silenceCfg, {
        durationSec: project.source.durationSec,
        vadModelPath: this.config.vadModelPath,
        screenSamplesPromise
      });
      await this.store.saveSpeechMap(projectId, silenceResult.speechMap);

      ctx.updateProgress(45, "transcribing speech chunks");
      const transcript = await transcribePiecewise({
        analysisWavPath: project.working.analysisWavPath,
        speechMap: silenceResult.speechMap,
        language: options.language,
        model: options.model,
        backend: options.backend,
        glossary: options.glossary,
        workDir: this.store.workingDir(projectId),
        config: this.config,
        customAdapter: options.customAdapter,
        signal: ctx.signal,
        onProgress: (pct, step) => ctx.updateProgress(45 + Math.round(pct * 0.4), step)
      });
      await this.store.saveTranscript(projectId, transcript);

      ctx.updateProgress(90, "detecting repeat and filler candidates");
      const candidates = await detectCandidates(transcript, {
        analysisWavPath: project.working.analysisWavPath,
        config: this.config
      });
      await this.store.saveCandidates(projectId, candidates);

      if (!options.customAdapter) {
        await this.store.writeStepCache(projectId, "analyze", cacheKey, {
          speechMap: silenceResult.speechMap,
          transcript,
          candidates
        });
      }

      return {
        projectId,
        speechRegions: silenceResult.speechMap.length,
        sentences: transcript.sentences.length,
        words: transcript.words.length,
        untranscribedRegions: transcript.untranscribedRegions.length,
        candidates: candidates.items.length,
        takeGroups: candidates.takeGroups.length
      };
    });
  }

  async getTranscriptPage(
    projectId: string,
    options: { startSec?: number; endSec?: number; page?: number; pageSize?: number; includeWords?: boolean } = {}
  ): Promise<{
    projectId: string;
    decisionVersion: number;
    page: number;
    totalPages: number;
    totalSentences: number;
    items: Array<{
      id: string;
      index: number;
      start: number;
      end: number;
      text: string;
      roman?: string;
      confidence: number;
      status: "kept" | "removed" | "unsure";
      flags?: string[];
      words?: Array<{ id: string; text: string; start: number; end: number; confidence: number }>;
    }>;
  }> {
    const transcript = await this.requireTranscript(projectId);
    const decisions = await this.store.loadDecisions(projectId);
    const filtered = transcript.sentences.filter((s) => {
      if (options.startSec !== undefined && s.end < options.startSec) {
        return false;
      }
      if (options.endSec !== undefined && s.start > options.endSec) {
        return false;
      }
      return true;
    });

    const pageSize = Math.max(1, Math.min(50, options.pageSize ?? 20));
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.max(1, Math.min(totalPages, options.page ?? 1));
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize);

    const removed = resolveEffectiveRemovals(decisions.entries);
    const unsures = decisions.entries.filter((e) => e.action === "unsure");

    return {
      projectId,
      decisionVersion: decisions.version,
      page,
      totalPages,
      totalSentences: filtered.length,
      items: slice.map((sent) => {
        const center = (sent.start + sent.end) / 2;
        const isRemoved = removed.some((r) => center >= r.start && center <= r.end);
        const isUnsure = unsures.some((u) => Math.min(u.end, sent.end) - Math.max(u.start, sent.start) > 0.05);
        return {
          id: sent.id,
          index: sent.index,
          start: sent.start,
          end: sent.end,
          text: sent.text,
          roman: sent.roman,
          confidence: sent.confidence,
          status: isRemoved ? "removed" : isUnsure ? "unsure" : "kept",
          flags: sent.flags,
          words: options.includeWords
            ? transcript.words
                .filter((w) => w.sentenceId === sent.id)
                .map((w) => ({ id: w.id, text: w.text, start: w.start, end: w.end, confidence: w.confidence }))
            : undefined
        };
      })
    };
  }

  async searchTranscript(
    projectId: string,
    query: string,
    page = 1,
    pageSize = 20
  ): Promise<{
    query: string;
    totalMatches: number;
    page: number;
    matches: Array<{ sentenceId: string; start: number; end: number; text: string; roman?: string }>;
  }> {
    const transcript = await this.requireTranscript(projectId);
    const q = query.trim().toLowerCase();
    const hits = transcript.sentences.filter(
      (s) => s.text.toLowerCase().includes(q) || (s.roman?.toLowerCase().includes(q) ?? false)
    );
    const slice = hits.slice((Math.max(1, page) - 1) * pageSize, Math.max(1, page) * pageSize);
    return {
      query,
      totalMatches: hits.length,
      page,
      matches: slice.map((s) => ({
        sentenceId: s.id,
        start: s.start,
        end: s.end,
        text: s.text,
        roman: s.roman
      }))
    };
  }

  async correctTranscript(
    projectId: string,
    options: { wordId?: string; sentenceId?: string; text: string; roman?: string }
  ): Promise<{ updated: boolean; sentenceId?: string; wordId?: string }> {
    const transcript = await this.requireTranscript(projectId);
    const next = correctTranscriptText(transcript, options);
    await this.store.saveTranscript(projectId, next);
    return { updated: true, sentenceId: options.sentenceId, wordId: options.wordId };
  }

  async removeSilence(
    projectId: string,
    options: Partial<SilenceConfig> & {
      preset?: PresetName;
      dryRun?: boolean;
      expectedVersion?: number;
    } = {}
  ): Promise<SilenceAnalysisResult & { appliedVersion: number; dryRun: boolean }> {
    const project = await this.store.loadProject(projectId);
    const decisions = await this.store.loadDecisions(projectId);
    if (!project.source.hasAudio) {
      return {
        speechMap: [],
        proposals: [],
        noiseFloorDb: -90,
        thresholdDb: -50,
        vadEngine: "none",
        report: { pausesFound: 0, pausesRemoved: 0, pausesShortened: 0, screenProtected: 0, secondsSaved: 0 },
        appliedVersion: decisions.version,
        dryRun: Boolean(options.dryRun)
      };
    }

    const baseCfg = SILENCE_PRESETS[options.preset ?? project.preset];
    const cfg: SilenceConfig = {
      minPauseSec: options.minPauseSec ?? baseCfg.minPauseSec,
      padBeforeSec: options.padBeforeSec ?? baseCfg.padBeforeSec,
      padAfterSec: options.padAfterSec ?? baseCfg.padAfterSec,
      minKeptSpeechSec: options.minKeptSpeechSec ?? baseCfg.minKeptSpeechSec,
      targetPauseSec: options.targetPauseSec ?? baseCfg.targetPauseSec,
      noiseFloorPercentile: options.noiseFloorPercentile ?? baseCfg.noiseFloorPercentile,
      speechDbMargin: options.speechDbMargin ?? baseCfg.speechDbMargin,
      screenDemoAction: options.screenDemoAction ?? baseCfg.screenDemoAction
    };

    const transcript = await this.store.loadTranscript(projectId);
    const screenSamplesPromise = project.source.hasVideo
      ? (async () => {
          const cachedScreen = await this.store.readStepCache<ScreenSample[]>(projectId, "screen", {
            sha256: project.source.sha256
          });
          if (cachedScreen) {
            return cachedScreen;
          }
          const samples = await detectScreenActivity(
            project.working.cfrVideoPath ?? project.source.sourcePath,
            this.config.ffmpegPath
          );
          await this.store.writeStepCache(projectId, "screen", { sha256: project.source.sha256 }, samples);
          return samples;
        })()
      : Promise.resolve([] as ScreenSample[]);

    const result = await analyzeSilence(project.working.analysisWavPath, cfg, {
      durationSec: project.source.durationSec,
      vadModelPath: this.config.vadModelPath,
      screenSamplesPromise,
      words: transcript?.words
    });
    await this.store.saveSpeechMap(projectId, result.speechMap);

    if (options.dryRun) {
      return { ...result, appliedVersion: decisions.version, dryRun: true };
    }

    const expected = options.expectedVersion ?? decisions.version;
    const filteredExisting = decisions.entries.filter((e) => !e.id.startsWith("sil-") || e.locked);
    const baseList: DecisionList = { ...decisions, entries: filteredExisting };
    const applied = applyDecisionOperations({
      current: baseList,
      expectedVersion: expected,
      operations: result.proposals.map((p) => ({
        id: p.id,
        start: p.start,
        end: p.end,
        action: p.action,
        reasonType: p.reasonType,
        note: p.note,
        confidence: p.confidence,
        locked: false
      })),
      author: "rule",
      durationSec: project.source.durationSec,
      transcript
    });
    await this.store.saveDecisions(projectId, applied.nextList);

    return { ...result, appliedVersion: applied.nextList.version, dryRun: false };
  }

  async findRepeats(
    projectId: string,
    options: { sensitivity?: "low" | "medium" | "high"; useEmbeddings?: boolean; restartCues?: string[] } = {}
  ): Promise<CandidatesData> {
    const project = await this.store.loadProject(projectId);
    const transcript = await this.requireTranscript(projectId);
    const candidates = await detectCandidates(transcript, {
      sensitivity: options.sensitivity ?? "medium",
      useEmbeddings: options.useEmbeddings,
      restartCues: options.restartCues,
      analysisWavPath: project.source.hasAudio ? project.working.analysisWavPath : undefined,
      config: this.config
    });
    await this.store.saveCandidates(projectId, candidates);
    return candidates;
  }

  async applyDecisions(
    projectId: string,
    options: {
      expectedVersion: number;
      operations: DecisionOperationInput[];
      author?: DecisionAuthor;
      force?: boolean;
      dryRun?: boolean;
    }
  ): Promise<{
    version: number;
    dryRun: boolean;
    appliedCount: number;
    conflicts: Array<{ operationIndex: number; reason: string; existingEntryId?: string }>;
    verification: ReturnType<typeof verifyDecisions>;
    removedSec: number;
    outputDurationSec: number;
  }> {
    const project = await this.store.loadProject(projectId);
    const current = await this.store.loadDecisions(projectId);
    const transcript = await this.store.loadTranscript(projectId);
    const candidates = await this.store.loadCandidates(projectId);

    const applied = applyDecisionOperations({
      current,
      expectedVersion: options.expectedVersion,
      operations: options.operations,
      author: options.author ?? "agent",
      durationSec: project.source.durationSec,
      transcript,
      candidates
    });

    if (transcript?.words.length) {
      applied.nextList.entries = snapCutsAwayFromWords(applied.nextList.entries, transcript.words);
    }

    const verification = verifyDecisions({
      entries: applied.nextList.entries,
      operations: options.operations,
      durationSec: project.source.durationSec,
      transcript,
      candidates,
      config: this.config
    });

    if (!verification.valid) {
      throw new RevoxError(
        "DECISION_VERIFICATION_FAILED",
        verification.errors.join("; "),
        "Fix the conflicting decision IDs or take-group removals and retry."
      );
    }

    if (verification.requiresApproval && !options.force && (options.author ?? "agent") !== "user" && !options.dryRun) {
      throw new RevoxError(
        "LARGE_REMOVAL_APPROVAL_REQUIRED",
        `Proposed edits remove ${verification.removedSec}s of footage. User approval or force=true is required.`,
        "Preview changes with dryRun=true or confirm with the user before passing force=true."
      );
    }

    if (!options.dryRun) {
      await this.store.saveDecisions(projectId, applied.nextList);
    }

    const outputDurationSec =
      applied.keptSegments[applied.keptSegments.length - 1]?.outputEnd ?? project.source.durationSec;

    return {
      version: options.dryRun ? current.version : applied.nextList.version,
      dryRun: Boolean(options.dryRun),
      appliedCount: applied.appliedCount,
      conflicts: applied.conflicts,
      verification,
      removedSec: applied.removedSec,
      outputDurationSec: Number(outputDurationSec.toFixed(3))
    };
  }

  async undoDecisions(projectId: string, targetVersion?: number): Promise<DecisionList> {
    const current = await this.store.loadDecisions(projectId);
    const desired = targetVersion ?? Math.max(0, current.version - 1);
    const snapshot = await this.store.loadDecisionVersion(projectId, desired);
    const restored: DecisionList = {
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      entries: snapshot.entries
    };
    await this.store.saveDecisions(projectId, restored);
    return restored;
  }

  cutClip(
    projectId: string,
    options: {
      ranges?: TimeRange[];
      wordIds?: string[];
      sentenceIds?: string[];
      outputType?: "video" | "audio" | "both";
      format?: string;
      quality?: QualityTier;
      overrides?: RenderOverrides;
      baseName?: string;
      outputDir?: string;
      allowedRoots?: string[];
    }
  ): JobRecord<{ outputPath: string; durationSec: number; segments: number }> {
    return this.jobs.enqueue("clip_cut", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const transcript = await this.store.loadTranscript(projectId);
      let ranges = options.ranges ?? [];

      if (ranges.length === 0 && options.wordIds && options.wordIds.length > 0 && transcript) {
        const matched = transcript.words.filter((w) => options.wordIds!.includes(w.id));
        if (matched.length > 0) {
          ranges = [{ start: Math.min(...matched.map((w) => w.start)), end: Math.max(...matched.map((w) => w.end)) }];
        }
      } else if (ranges.length === 0 && options.sentenceIds && options.sentenceIds.length > 0 && transcript) {
        const matched = transcript.sentences.filter((s) => options.sentenceIds!.includes(s.id));
        if (matched.length > 0) {
          ranges = matched.map((s) => ({ start: s.start, end: s.end }));
        }
      }

      if (ranges.length === 0) {
        throw new RevoxError("NO_CUT_RANGES", "Provide ranges, wordIds, or sentenceIds to cut.", "Specify valid time ranges or transcript IDs.");
      }

      const defaultExt = options.outputType === "audio" ? ".wav" : project.source.hasVideo ? ".mp4" : ".wav";
      const ext = options.format ? normalizeExtension(options.format) : defaultExt;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, this.mergedRoots(project, options.allowedRoots), this.config.allowAllPaths)
        : this.store.exportsDir(projectId);
      const outPath = await allocateUniquePath(outDir, options.baseName ?? `${project.name}-clip`, ext, [
        project.source.sourcePath
      ]);

      ctx.updateProgress(25, "rendering cut clip");
      const res = await renderCutSegments({
        sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
        audioOverridePath: project.working.enhancedAudioPath,
        outputPath: outPath,
        protectedSourcePaths: [project.source.sourcePath],
        keptRanges: ranges,
        fps: project.source.fps,
        sampleRate: project.source.sampleRate,
        channels: project.source.channels,
        hasVideo: project.source.hasVideo,
        hasAudio: project.source.hasAudio,
        outputType: options.outputType ?? "both",
        quality: options.quality ?? "standard",
        overrides: options.overrides,
        encoder: project.hardwareEncoder,
        workDir: this.store.workingDir(projectId),
        config: this.config,
        signal: ctx.signal
      });

      return {
        outputPath: res.outputPath,
        durationSec: res.outputDurationSec,
        segments: res.segments.length
      };
    });
  }

  joinClipsJob(options: {
    projectId?: string;
    inputs: string[];
    format?: string;
    quality?: QualityTier;
    crossfadeMs?: number;
    overrides?: RenderOverrides;
    baseName?: string;
    outputDir?: string;
    allowedRoots?: string[];
  }): JobRecord<{ outputPath: string; conversions: JoinClipConversion[]; durationSec: number }> {
    return this.jobs.enqueue("clips_join", options.projectId, async (ctx) => {
      const project = options.projectId ? await this.store.loadProject(options.projectId) : undefined;
      const roots = this.mergedRoots(project, options.allowedRoots);
      const verified: string[] = [];
      for (const file of options.inputs) {
        verified.push(await assertReadableMedia(file, roots, this.config.allowAllPaths));
      }
      const ext = options.format ? normalizeExtension(options.format) : ".mp4";
      const targetDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : options.projectId
          ? this.store.exportsDir(options.projectId)
          : path.join(this.config.storeRoot, "_joined");
      const outPath = await allocateUniquePath(targetDir, options.baseName ?? "joined-output", ext, verified);

      ctx.updateProgress(20, "normalizing and joining clips");
      return joinClips({
        inputs: verified,
        outputPath: outPath,
        protectedSourcePaths: verified,
        quality: options.quality ?? "standard",
        crossfadeMs: options.crossfadeMs,
        overrides: options.overrides,
        workDir: options.projectId ? this.store.workingDir(options.projectId) : path.join(targetDir, ".work"),
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  convertMediaJob(options: {
    projectId?: string;
    inputPath?: string;
    format: string;
    extractAudio?: boolean;
    stripVideo?: boolean;
    stripAudio?: boolean;
    streamCopy?: boolean;
    quality?: QualityTier;
    overrides?: RenderOverrides;
    outputDir?: string;
    baseName?: string;
    allowedRoots?: string[];
  }): JobRecord<{ outputPath: string; facts: MediaFacts }> {
    return this.jobs.enqueue("media_convert", options.projectId, async (ctx) => {
      const project = options.projectId ? await this.store.loadProject(options.projectId) : undefined;
      const roots = this.mergedRoots(project, options.allowedRoots);
      const sourcePath = project
        ? project.working.cfrVideoPath ?? project.source.sourcePath
        : options.inputPath
          ? await assertReadableMedia(options.inputPath, roots, this.config.allowAllPaths)
          : (() => {
              throw new RevoxError("MISSING_SOURCE", "Provide either projectId or inputPath.", "Specify a valid projectId or file path.");
            })();
      const protectedPaths = project ? [project.source.sourcePath] : [sourcePath];
      const ext = normalizeExtension(options.format);
      const base = options.baseName ?? `${path.parse(sourcePath).name}-converted`;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : project
          ? this.store.exportsDir(project.id)
          : path.dirname(sourcePath);
      const outPath = await allocateUniquePath(outDir, base, ext, protectedPaths);

      ctx.updateProgress(25, `converting to ${ext}`);
      return convertMedia({
        sourcePath,
        outputPath: outPath,
        protectedSourcePaths: protectedPaths,
        extractAudio: options.extractAudio,
        stripVideo: options.stripVideo,
        stripAudio: options.stripAudio,
        streamCopy: options.streamCopy,
        quality: options.quality ?? "standard",
        overrides: options.overrides,
        encoder: project?.hardwareEncoder,
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  editVideoJob(options: Omit<VideoEditOptions, "sourcePath" | "outputPath" | "protectedSourcePaths" | "config"> & {
    projectId?: string;
    inputPath?: string;
    format?: string;
    outputDir?: string;
    baseName?: string;
    allowedRoots?: string[];
  }): JobRecord<{ outputPath: string; facts: MediaFacts }> {
    return this.jobs.enqueue("video_edit", options.projectId, async (ctx) => {
      const project = options.projectId ? await this.store.loadProject(options.projectId) : undefined;
      const roots = this.mergedRoots(project, options.allowedRoots);
      const sourcePath = project
        ? project.working.cfrVideoPath ?? project.source.sourcePath
        : options.inputPath
          ? await assertReadableMedia(options.inputPath, roots, this.config.allowAllPaths)
          : (() => {
              throw new RevoxError("MISSING_SOURCE", "Provide either projectId or inputPath.", "Specify a valid projectId or video path.");
            })();
      const protectedPaths = project ? [project.source.sourcePath] : [sourcePath];
      const ext = normalizeExtension(options.format ?? (path.extname(sourcePath) || ".mp4"));
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : project
          ? this.store.exportsDir(project.id)
          : path.dirname(sourcePath);
      const outPath = await allocateUniquePath(outDir, options.baseName ?? `${path.parse(sourcePath).name}-edited`, ext, protectedPaths);

      let burnPath: string | undefined;
      if (options.burnSubtitlesPath) {
        burnPath = await assertReadableMedia(options.burnSubtitlesPath, roots, this.config.allowAllPaths);
      }

      ctx.updateProgress(25, "applying video edits");
      return editVideo({
        ...options,
        sourcePath,
        outputPath: outPath,
        protectedSourcePaths: protectedPaths,
        burnSubtitlesPath: burnPath,
        encoder: project?.hardwareEncoder,
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  editAudioJob(options: Omit<AudioEditOptions, "sourcePath" | "outputPath" | "protectedSourcePaths" | "config"> & {
    projectId?: string;
    inputPath?: string;
    format?: string;
    outputDir?: string;
    baseName?: string;
    allowedRoots?: string[];
  }): JobRecord<{ outputPath: string; facts: MediaFacts }> {
    return this.jobs.enqueue("audio_edit", options.projectId, async (ctx) => {
      const project = options.projectId ? await this.store.loadProject(options.projectId) : undefined;
      const roots = this.mergedRoots(project, options.allowedRoots);
      const sourcePath = project
        ? project.working.audioWavPath || project.source.sourcePath
        : options.inputPath
          ? await assertReadableMedia(options.inputPath, roots, this.config.allowAllPaths)
          : (() => {
              throw new RevoxError("MISSING_SOURCE", "Provide either projectId or inputPath.", "Specify a valid projectId or audio path.");
            })();
      const protectedPaths = project ? [project.source.sourcePath] : [sourcePath];
      const ext = normalizeExtension(options.format ?? (isAudioOnlyExtension(sourcePath) ? path.extname(sourcePath) : ".wav"));
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : project
          ? this.store.exportsDir(project.id)
          : path.dirname(sourcePath);
      const outPath = await allocateUniquePath(outDir, options.baseName ?? `${path.parse(sourcePath).name}-audio`, ext, protectedPaths);

      ctx.updateProgress(25, "applying audio edits");
      return editAudio({
        ...options,
        sourcePath,
        outputPath: outPath,
        protectedSourcePaths: protectedPaths,
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  extractThumbnailJob(options: {
    projectId?: string;
    inputPath?: string;
    timeSec?: number;
    width?: number;
    format?: "png" | "jpg" | "webp";
    outputDir?: string;
    baseName?: string;
    allowedRoots?: string[];
  }): JobRecord<{ outputPath: string; timeSec: number }> {
    return this.jobs.enqueue("thumbnail_extract", options.projectId, async (ctx) => {
      const project = options.projectId ? await this.store.loadProject(options.projectId) : undefined;
      const roots = this.mergedRoots(project, options.allowedRoots);
      const sourcePath = project
        ? project.working.cfrVideoPath ?? project.source.sourcePath
        : options.inputPath
          ? await assertReadableMedia(options.inputPath, roots, this.config.allowAllPaths)
          : (() => {
              throw new RevoxError("MISSING_SOURCE", "Provide either projectId or inputPath.", "Specify a valid projectId or video path.");
            })();
      const protectedPaths = project ? [project.source.sourcePath] : [sourcePath];
      const ext = `.${options.format ?? "png"}`;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : project
          ? this.store.exportsDir(project.id)
          : path.dirname(sourcePath);
      const outPath = await allocateUniquePath(outDir, options.baseName ?? `${path.parse(sourcePath).name}-thumb`, ext, protectedPaths);

      ctx.updateProgress(40, "extracting frame");
      return extractThumbnail({
        sourcePath,
        outputPath: outPath,
        protectedSourcePaths: protectedPaths,
        timeSec: options.timeSec,
        width: options.width,
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  async syncAudio(
    projectId: string,
    externalAudioPath: string,
    maxOffsetSec = 30,
    allowedRoots?: string[]
  ): Promise<AudioSyncResult> {
    const project = await this.store.loadProject(projectId);
    const verified = await assertReadableMedia(externalAudioPath, this.mergedRoots(project, allowedRoots), this.config.allowAllPaths);
    return analyzeAudioSync(
      project.working.analysisWavPath,
      verified,
      this.store.workingDir(projectId),
      this.config,
      { maxOffsetSec }
    );
  }

  mergeAudioJob(
    projectId: string,
    options: {
      secondaryAudioPath: string;
      mode: "replace" | "mix" | "append";
      autoSync?: boolean;
      offsetMs?: number;
      driftPpm?: number;
      duckingDb?: number;
      crossfadeMs?: number;
      format?: string;
      outputDir?: string;
      allowedRoots?: string[];
    }
  ): JobRecord<{ outputPath: string; durationSec: number; sync?: AudioSyncResult }> {
    return this.jobs.enqueue("audio_merge", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const roots = this.mergedRoots(project, options.allowedRoots);
      const secondary = await assertReadableMedia(options.secondaryAudioPath, roots, this.config.allowAllPaths);
      let sync: AudioSyncResult | undefined;
      let offsetMs = options.offsetMs ?? 0;
      let driftPpm = options.driftPpm ?? 0;

      if (options.autoSync && options.mode !== "append") {
        ctx.updateProgress(20, "measuring external audio offset and drift");
        sync = await analyzeAudioSync(
          project.working.analysisWavPath,
          secondary,
          this.store.workingDir(projectId),
          this.config,
          { signal: ctx.signal }
        );
        offsetMs = sync.offsetMs;
        driftPpm = sync.driftPpm;
      }

      const defaultExt = project.source.hasVideo && options.mode !== "append" ? ".mp4" : ".wav";
      const ext = options.format ? normalizeExtension(options.format) : defaultExt;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : this.store.exportsDir(projectId);
      const outPath = await allocateUniquePath(outDir, `${project.name}-${options.mode}`, ext, [
        project.source.sourcePath,
        secondary
      ]);

      ctx.updateProgress(55, "merging audio tracks");
      const merged = await mergeAudioTracks({
        primaryMediaPath: project.working.cfrVideoPath ?? project.source.sourcePath,
        secondaryAudioPath: secondary,
        outputPath: outPath,
        protectedSourcePaths: [project.source.sourcePath, secondary],
        mode: options.mode,
        offsetMs,
        driftPpm,
        duckingDb: options.duckingDb,
        crossfadeMs: options.crossfadeMs,
        config: this.config,
        signal: ctx.signal
      });

      return { ...merged, sync };
    });
  }

  enhanceAudioJob(
    projectId: string,
    options: Partial<EnhanceOptions> & { previewRange?: TimeRange; applyToProject?: boolean } = {}
  ): JobRecord<{
    outputPath: string;
    originalPreviewPath?: string;
    before: LoudnessMetrics;
    after: LoudnessMetrics;
  }> {
    return this.jobs.enqueue("audio_enhance", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      if (!project.source.hasAudio) {
        throw new RevoxError("NO_AUDIO_STREAM", "Project media has no audio stream to enhance.", "Provide media with an audio stream.");
      }
      const settings: EnhanceOptions = {
        ...DEFAULT_ENHANCE_OPTIONS,
        ...options
      };
      const outPath = options.previewRange
        ? await allocateUniquePath(this.store.exportsDir(projectId), `${project.name}-polish-preview`, ".wav", [
            project.source.sourcePath
          ])
        : path.join(this.store.workingDir(projectId), "enhanced.wav");

      ctx.updateProgress(30, "analyzing and polishing voice audio");
      const result = await enhanceAudio({
        inputWavPath: project.working.audioWavPath,
        outputPath: outPath,
        protectedSourcePaths: [project.source.sourcePath],
        settings,
        previewRange: options.previewRange,
        config: this.config,
        signal: ctx.signal
      });

      if (!options.previewRange && options.applyToProject !== false) {
        project.working.enhancedAudioPath = outPath;
        project.activeEnhance = settings;
        project.updatedAt = new Date().toISOString();
        await this.store.saveProject(project);
      }

      return result;
    });
  }

  renderPreviewJob(
    projectId: string,
    options: { range?: TimeRange; joinIndex?: number; enhance?: boolean; smartRender?: boolean } = {}
  ): JobRecord<{ outputPath: string; durationSec: number }> {
    return this.jobs.enqueue("preview_render", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const decisions = await this.store.loadDecisions(projectId);
      const kept = computeKeptSegments(project.source.durationSec, decisions.entries);
      let ranges: TimeRange[] = kept.map((k) => ({ start: k.sourceStart, end: k.sourceEnd }));

      if (options.range) {
        const r = options.range;
        ranges = ranges
          .map((seg) => ({ start: Math.max(seg.start, r.start), end: Math.min(seg.end, r.end) }))
          .filter((seg) => seg.end - seg.start > 0.05);
      } else if (options.joinIndex !== undefined && kept.length >= 2) {
        const idx = Math.max(0, Math.min(kept.length - 2, options.joinIndex));
        const left = kept[idx]!;
        const right = kept[idx + 1]!;
        ranges = [
          { start: Math.max(left.sourceStart, left.sourceEnd - 2), end: left.sourceEnd },
          { start: right.sourceStart, end: Math.min(right.sourceEnd, right.sourceStart + 2) }
        ];
      }

      const ext = project.source.hasVideo ? ".mp4" : ".wav";
      const outPath = await allocateUniquePath(this.store.exportsDir(projectId), `${project.name}-preview`, ext, [
        project.source.sourcePath
      ]);

      ctx.updateProgress(30, "rendering preview clip");
      const useEnhancedFile = options.enhance && project.working.enhancedAudioPath;
      const res = await renderCutSegments({
        sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
        audioOverridePath: useEnhancedFile ? project.working.enhancedAudioPath : undefined,
        outputPath: outPath,
        protectedSourcePaths: [project.source.sourcePath],
        keptRanges: ranges,
        fps: project.source.fps,
        sampleRate: project.source.sampleRate,
        channels: project.source.channels,
        hasVideo: project.source.hasVideo,
        hasAudio: project.source.hasAudio,
        quality: "draft",
        encoder: project.hardwareEncoder,
        enhance: options.enhance && !useEnhancedFile ? (project.activeEnhance ?? DEFAULT_ENHANCE_OPTIONS) : undefined,
        workDir: this.store.workingDir(projectId),
        config: this.config,
        signal: ctx.signal
      });
      return { outputPath: res.outputPath, durationSec: res.outputDurationSec };
    });
  }

  async runQualityCheck(projectId: string): Promise<QualityCheckResult> {
    const project = await this.store.loadProject(projectId);
    const decisions = await this.store.loadDecisions(projectId);
    const transcript = await this.store.loadTranscript(projectId);
    const candidates = await this.store.loadCandidates(projectId);
    return runQualityCheck({ project, decisions, transcript, candidates, config: this.config });
  }

  exportProject(
    projectId: string,
    options: {
      formats: ExportFormat[];
      quality?: QualityTier;
      renderMode?: RenderMode;
      script?: "mixed" | "roman";
      enhance?: boolean;
      burnSubtitles?: boolean;
      overrides?: RenderOverrides;
      outputDir?: string;
      baseName?: string;
      allowedRoots?: string[];
    }
  ): JobRecord<{
    projectId: string;
    files: Record<string, string>;
    report: {
      sourceDurationSec: number;
      outputDurationSec: number;
      timeSavedSec: number;
      removalsByReason: Record<string, { count: number; seconds: number }>;
    };
  }> {
    return this.jobs.enqueue("export", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const decisions = await this.store.loadDecisions(projectId);
      const transcript = await this.store.loadTranscript(projectId);
      const keptSegments = computeKeptSegments(project.source.durationSec, decisions.entries);
      const keptRanges = keptSegments.map((s) => ({ start: s.sourceStart, end: s.sourceEnd }));
      const roots = this.mergedRoots(project, options.allowedRoots);
      const outputDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, roots, this.config.allowAllPaths)
        : this.store.exportsDir(projectId);
      const baseName = options.baseName ?? `${project.name}-edited`;
      const files: Record<string, string> = {};

      let audioOverridePath = options.enhance === false ? undefined : project.working.enhancedAudioPath;
      if (options.enhance && project.source.hasAudio && !audioOverridePath) {
        ctx.updateProgress(10, "running two-pass voice polish");
        const enhOut = path.join(this.store.workingDir(projectId), "enhanced.wav");
        await enhanceAudio({
          inputWavPath: project.working.audioWavPath,
          outputPath: enhOut,
          protectedSourcePaths: [project.source.sourcePath],
          settings: project.activeEnhance ?? DEFAULT_ENHANCE_OPTIONS,
          config: this.config,
          signal: ctx.signal
        });
        project.working.enhancedAudioPath = enhOut;
        await this.store.saveProject(project);
        audioOverridePath = enhOut;
      }

      const projectedWords = transcript ? projectWordsToOutputTimeline(transcript.words, keptSegments) : [];
      const cues = buildSubtitleCues(projectedWords, { script: options.script ?? "mixed" });

      if (options.formats.includes("srt") || options.burnSubtitles) {
        const srtPath = await allocateUniquePath(outputDir, baseName, ".srt", [project.source.sourcePath]);
        await fs.writeFile(srtPath, formatSrt(cues), "utf8");
        files.srt = srtPath;
      }

      if (options.formats.includes("vtt")) {
        const vttPath = await allocateUniquePath(outputDir, baseName, ".vtt", [project.source.sourcePath]);
        await fs.writeFile(vttPath, formatVtt(cues), "utf8");
        files.vtt = vttPath;
      }

      if (options.formats.includes("words_json")) {
        const wordsPath = await allocateUniquePath(outputDir, `${baseName}-words`, ".json", [project.source.sourcePath]);
        await fs.writeFile(wordsPath, JSON.stringify({ cues, words: projectedWords }, null, 2), "utf8");
        files.words_json = wordsPath;
      }

      if (options.formats.includes("decisions")) {
        const edlPath = await allocateUniquePath(outputDir, `${baseName}-decisions`, ".json", [project.source.sourcePath]);
        await fs.writeFile(edlPath, JSON.stringify(exportEditCodeEDL(project, decisions), null, 2), "utf8");
        files.decisions = edlPath;
      }

      const mediaFormats = options.formats.filter((fmt) => isVideoExtension(fmt) || isAudioOnlyExtension(fmt));
      const burnPath = options.burnSubtitles && cues.length > 0 ? files.srt : undefined;

      for (let i = 0; i < mediaFormats.length; i += 1) {
        const fmt = mediaFormats[i]!;
        ctx.updateProgress(20 + Math.round((i / Math.max(1, mediaFormats.length)) * 65), `rendering ${fmt}`);
        const ext = normalizeExtension(fmt);
        const outPath = await allocateUniquePath(outputDir, baseName, ext, [project.source.sourcePath]);
        const audioOnly = isAudioOnlyExtension(fmt);

        if (
          options.renderMode === "stream_copy" &&
          keptRanges.length === 1 &&
          keptRanges[0]!.start < 0.05 &&
          Math.abs(keptRanges[0]!.end - project.source.durationSec) < 0.1 &&
          !burnPath &&
          !audioOverridePath &&
          !options.overrides
        ) {
          const converted = await convertMedia({
            sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
            outputPath: outPath,
            protectedSourcePaths: [project.source.sourcePath],
            extractAudio: audioOnly,
            streamCopy: true,
            config: this.config,
            signal: ctx.signal
          });
          files[fmt] = converted.outputPath;
        } else if (options.renderMode === "smart" && !audioOnly && !burnPath && !options.overrides) {
          const smart = await smartRender({
            sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
            audioOverridePath,
            outputPath: outPath,
            protectedSourcePaths: [project.source.sourcePath],
            keptRanges,
            fps: project.source.fps,
            sampleRate: project.source.sampleRate,
            channels: project.source.channels,
            hasVideo: project.source.hasVideo,
            hasAudio: project.source.hasAudio,
            quality: options.quality ?? "standard",
            encoder: project.hardwareEncoder,
            workDir: this.store.workingDir(projectId),
            config: this.config,
            signal: ctx.signal
          });
          files[fmt] = smart.outputPath;
        } else {
          const rendered = await renderCutSegments({
            sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
            audioOverridePath,
            outputPath: outPath,
            protectedSourcePaths: [project.source.sourcePath],
            keptRanges,
            fps: project.source.fps,
            sampleRate: project.source.sampleRate,
            channels: project.source.channels,
            hasVideo: project.source.hasVideo,
            hasAudio: project.source.hasAudio,
            outputType: audioOnly ? "audio" : "both",
            quality: options.quality ?? "standard",
            encoder: project.hardwareEncoder,
            overrides: options.overrides,
            burnSubtitlesPath: audioOnly ? undefined : burnPath,
            workDir: this.store.workingDir(projectId),
            config: this.config,
            signal: ctx.signal
          });
          files[fmt] = rendered.outputPath;
        }
      }

      const removals = resolveEffectiveRemovals(decisions.entries);
      const timeSavedSec = Number(removals.reduce((acc, r) => acc + (r.end - r.start), 0).toFixed(3));
      const outputDurationSec = Number((keptSegments[keptSegments.length - 1]?.outputEnd ?? 0).toFixed(3));
      const removalsByReason: Record<string, { count: number; seconds: number }> = {};
      for (const entry of decisions.entries) {
        if (entry.action !== "remove") {
          continue;
        }
        const bucket = removalsByReason[entry.reasonType] ?? { count: 0, seconds: 0 };
        bucket.count += 1;
        bucket.seconds = Number((bucket.seconds + (entry.end - entry.start)).toFixed(3));
        removalsByReason[entry.reasonType] = bucket;
      }

      const report = {
        sourceDurationSec: Number(project.source.durationSec.toFixed(3)),
        outputDurationSec,
        timeSavedSec,
        removalsByReason
      };

      if (options.formats.includes("report")) {
        const reportPath = await allocateUniquePath(outputDir, `${baseName}-report`, ".json", [project.source.sourcePath]);
        await fs.writeFile(reportPath, JSON.stringify({ projectId, files, report }, null, 2), "utf8");
        files.report = reportPath;
      }

      return { projectId, files, report };
    });
  }

  async generateSrtDirect(
    mediaFile: string,
    options: {
      outputPath?: string;
      outputDir?: string;
      formats?: Array<"srt" | "vtt" | "words_json">;
      script?: "mixed" | "roman";
      language?: string;
      model?: string;
      backend?: TranscribeBackend;
      cutSilence?: boolean;
      preset?: PresetName;
      allowedRoots?: string[];
      customAdapter?: CustomAsrAdapter;
    } = {}
  ): Promise<{ projectId: string; srtPath: string; files: Record<string, string>; cueCount: number; wordCount: number }> {
    const resolved = path.resolve(mediaFile);
    const roots = this.mergedRoots(undefined, [...(options.allowedRoots ?? []), path.dirname(resolved)]);
    if (options.outputPath) {
      roots.push(path.dirname(path.resolve(options.outputPath)));
    }
    if (options.outputDir) {
      roots.push(path.resolve(options.outputDir));
    }

    const verified = await assertReadableMedia(resolved, roots, this.config.allowAllPaths);
    const created = await this.createProject({
      files: [verified],
      preset: options.preset ?? "natural",
      allowedRoots: roots,
      generateProxy: false
    });
    const analyzeJob = this.analyze(created.projectId, {
      language: options.language,
      model: options.model,
      backend: options.backend,
      preset: options.preset,
      detectScreenMotion: false,
      customAdapter: options.customAdapter
    });
    const finished = await this.jobs.waitFor(analyzeJob.id);
    if (finished.status === "failed") {
      throw new RevoxError("ANALYZE_FAILED", finished.error ?? "Analysis failed", "Check audio stream and Whisper model setup.");
    }

    if (options.cutSilence) {
      await this.removeSilence(created.projectId, { preset: options.preset });
    }

    const outDir = options.outputPath
      ? path.dirname(path.resolve(options.outputPath))
      : options.outputDir
        ? path.resolve(options.outputDir)
        : path.dirname(verified);
    const baseName = options.outputPath ? path.parse(options.outputPath).name : path.parse(verified).name;
    const formats = options.formats && options.formats.length > 0 ? options.formats : (["srt"] as const);
    const exportJob = this.exportProject(created.projectId, {
      formats: [...formats],
      script: options.script ?? "mixed",
      outputDir: outDir,
      baseName,
      allowedRoots: roots
    });
    const exported = await this.jobs.waitFor<{ files: Record<string, string> }>(exportJob.id);
    if (exported.status === "failed") {
      throw new RevoxError("SRT_EXPORT_FAILED", exported.error ?? "SRT export failed", "Verify output path permissions.");
    }
    const files = exported.result?.files ?? {};
    const srtPath = files.srt ?? Object.values(files)[0] ?? "";
    const transcript = await this.requireTranscript(created.projectId);
    const decisions = await this.store.loadDecisions(created.projectId);
    const kept = computeKeptSegments(created.mediaFacts.durationSec, decisions.entries);
    const cues = buildSubtitleCues(projectWordsToOutputTimeline(transcript.words, kept), {
      script: options.script ?? "mixed"
    });
    return {
      projectId: created.projectId,
      srtPath,
      files,
      cueCount: cues.length,
      wordCount: transcript.words.length
    };
  }

  async exportEditCode(projectId: string): Promise<EditCodeEDL> {
    const project = await this.store.loadProject(projectId);
    const decisions = await this.store.loadDecisions(projectId);
    return exportEditCodeEDL(project, decisions);
  }

  async importEditCode(projectId: string, edl: EditCodeEDL): Promise<{ version: number; checksumMatched: boolean }> {
    const project = await this.store.loadProject(projectId);
    const current = await this.store.loadDecisions(projectId);
    const imported = importEditCodeEDL(edl, project, current.version);
    await this.store.saveDecisions(projectId, imported.decisions);
    return { version: imported.decisions.version, checksumMatched: imported.checksumMatched };
  }

  async getProjectSummary(projectId: string): Promise<{
    project: ProjectRecord;
    decisions: DecisionList;
    transcript?: TranscriptData;
    candidates?: CandidatesData;
    speechMap?: SpeechRegion[];
  }> {
    const [project, decisions, transcript, candidates, speechMap] = await Promise.all([
      this.store.loadProject(projectId),
      this.store.loadDecisions(projectId),
      this.store.loadTranscript(projectId),
      this.store.loadCandidates(projectId),
      this.store.loadSpeechMap(projectId)
    ]);
    return { project, decisions, transcript, candidates, speechMap };
  }

  private mergedRoots(project?: ProjectRecord, extraRoots?: string[]): string[] {
    return Array.from(
      new Set([
        ...this.config.allowedRoots,
        ...(project?.allowedRoots ?? []),
        ...(extraRoots ?? [])
      ])
    );
  }

  private async requireTranscript(projectId: string): Promise<TranscriptData> {
    const transcript = await this.store.loadTranscript(projectId);
    if (!transcript) {
      throw new RevoxError(
        "TRANSCRIPT_NOT_READY",
        `Project ${projectId} has no transcript yet.`,
        "Run analyze first and wait for completion."
      );
    }
    return transcript;
  }
}
