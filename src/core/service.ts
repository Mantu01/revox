import fs from "node:fs/promises";
import path from "node:path";
import type {
  CandidatesData,
  DecisionAuthor,
  DecisionEntry,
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
  RevoxConfig,
  SilenceConfig,
  SpeechRegion,
  TimeRange,
  TranscriptData
} from "../types/index.js";
import { enhanceAudio, type LoudnessMetrics } from "../audio/enhance.js";
import { analyzeSilence, snapCutsAwayFromWords, type SilenceAnalysisResult } from "../audio/silence.js";
import { analyzeAudioSync, mergeAudioTracks, type AudioSyncResult } from "../audio/sync.js";
import { DEFAULT_ENHANCE_OPTIONS, loadConfig, SILENCE_PRESETS } from "./config.js";
import { JobRunner } from "./jobs.js";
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
import { isAudioOnlyExtension } from "../media/encoder.js";
import { ingestMedia } from "../media/ingest.js";
import { detectScreenActivity, type ScreenSample } from "../media/screen.js";
import { smartRender } from "../media/smart-render.js";
import {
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
    const roots = [...this.config.allowedRoots, ...(options.allowedRoots ?? [])];
    const verifiedFiles: string[] = [];
    for (const file of options.files) {
      verifiedFiles.push(await assertReadableMedia(file, roots));
    }

    const primaryFile = verifiedFiles[0]!;
    const preset = options.preset ?? "natural";
    const projectName = options.name ?? path.parse(primaryFile).name;
    const { projectId, dirs } = await this.store.createLayout(projectName);

    const ingested = await ingestMedia(primaryFile, dirs.working!, this.config, {
      generateProxy: options.generateProxy
    });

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
      hardwareEncoder: ingested.hardwareEncoder
    };
    await this.store.saveProject(project);
    await this.store.saveDecisions(projectId, { version: 0, updatedAt: now, entries: [] });

    const extraFiles: MediaFacts[] = [];
    for (const extra of verifiedFiles.slice(1)) {
      const { probeMedia } = await import("../media/probe.js");
      extraFiles.push(await probeMedia(extra, this.config.ffprobePath));
    }

    return {
      projectId,
      project,
      mediaFacts: ingested.facts,
      extraFiles
    };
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

      let screenSamples: ScreenSample[] = [];
      if (project.source.hasVideo && options.detectScreenMotion !== false) {
        ctx.updateProgress(18, "detecting screen activity");
        screenSamples = await detectScreenActivity(
          project.working.cfrVideoPath ?? project.source.sourcePath,
          this.config.ffmpegPath,
          ctx.signal
        );
      }

      ctx.updateProgress(32, "detecting voice activity and silence");
      const silenceResult = await analyzeSilence(project.working.analysisWavPath, silenceCfg, {
        durationSec: project.source.durationSec,
        vadModelPath: this.config.vadModelPath,
        screenSamples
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
    const screenSamples = project.source.hasVideo
      ? await detectScreenActivity(
          project.working.cfrVideoPath ?? project.source.sourcePath,
          this.config.ffmpegPath
        )
      : [];

    const result = await analyzeSilence(project.working.analysisWavPath, cfg, {
      durationSec: project.source.durationSec,
      vadModelPath: this.config.vadModelPath,
      screenSamples,
      words: transcript?.words
    });
    await this.store.saveSpeechMap(projectId, result.speechMap);

    const decisions = await this.store.loadDecisions(projectId);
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
      analysisWavPath: project.working.analysisWavPath,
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
      baseName?: string;
      outputDir?: string;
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
      const ext = options.format ? (options.format.startsWith(".") ? options.format : `.${options.format}`) : defaultExt;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, this.config.allowedRoots)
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
    baseName?: string;
    outputDir?: string;
  }): JobRecord<{ outputPath: string; conversions: JoinClipConversion[]; durationSec: number }> {
    return this.jobs.enqueue("clips_join", options.projectId, async (ctx) => {
      const verified: string[] = [];
      for (const file of options.inputs) {
        verified.push(await assertReadableMedia(file, this.config.allowedRoots));
      }
      const ext = options.format ? (options.format.startsWith(".") ? options.format : `.${options.format}`) : ".mp4";
      const targetDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, this.config.allowedRoots)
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
        workDir: options.projectId ? this.store.workingDir(options.projectId) : path.join(targetDir, ".work"),
        config: this.config,
        signal: ctx.signal
      });
    });
  }

  async syncAudio(
    projectId: string,
    externalAudioPath: string,
    maxOffsetSec = 30
  ): Promise<AudioSyncResult> {
    const project = await this.store.loadProject(projectId);
    const verified = await assertReadableMedia(externalAudioPath, this.config.allowedRoots);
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
    }
  ): JobRecord<{ outputPath: string; durationSec: number; sync?: AudioSyncResult }> {
    return this.jobs.enqueue("audio_merge", projectId, async (ctx) => {
      const project = await this.store.loadProject(projectId);
      const secondary = await assertReadableMedia(options.secondaryAudioPath, this.config.allowedRoots);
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
      const ext = options.format ? (options.format.startsWith(".") ? options.format : `.${options.format}`) : defaultExt;
      const outDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, this.config.allowedRoots)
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
      const res = await renderCutSegments({
        sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
        audioOverridePath: options.enhance ? project.working.enhancedAudioPath : undefined,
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
        enhance: options.enhance ? (project.activeEnhance ?? DEFAULT_ENHANCE_OPTIONS) : undefined,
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
      outputDir?: string;
      baseName?: string;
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
      const outputDir = options.outputDir
        ? await assertAllowedPath(options.outputDir, this.config.allowedRoots)
        : this.store.exportsDir(projectId);
      const baseName = options.baseName ?? `${project.name}-edited`;
      const files: Record<string, string> = {};

      const mediaFormats = options.formats.filter((fmt) =>
        ["mp4", "mkv", "mov", "webm", "wav", "m4a", "mp3", "flac"].includes(fmt)
      );

      for (let i = 0; i < mediaFormats.length; i += 1) {
        const fmt = mediaFormats[i]!;
        ctx.updateProgress(10 + Math.round((i / Math.max(1, mediaFormats.length)) * 65), `rendering ${fmt}`);
        const outPath = await allocateUniquePath(outputDir, baseName, `.${fmt}`, [project.source.sourcePath]);
        const audioOnly = isAudioOnlyExtension(`.${fmt}`);

        if (options.renderMode === "smart" && !audioOnly && !options.enhance) {
          const smart = await smartRender({
            sourcePath: project.working.cfrVideoPath ?? project.source.sourcePath,
            audioOverridePath: project.working.enhancedAudioPath,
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
            audioOverridePath: options.enhance ? project.working.enhancedAudioPath : undefined,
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
            enhance: options.enhance ? (project.activeEnhance ?? DEFAULT_ENHANCE_OPTIONS) : undefined,
            workDir: this.store.workingDir(projectId),
            config: this.config,
            signal: ctx.signal
          });
          files[fmt] = rendered.outputPath;
        }
      }

      const projectedWords = transcript ? projectWordsToOutputTimeline(transcript.words, keptSegments) : [];
      const cues = buildSubtitleCues(projectedWords, { script: options.script ?? "mixed" });

      if (options.formats.includes("srt")) {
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
      script?: "mixed" | "roman";
      language?: string;
      model?: string;
      backend?: TranscribeBackend;
      cutSilence?: boolean;
      preset?: PresetName;
      customAdapter?: CustomAsrAdapter;
    } = {}
  ): Promise<{ projectId: string; srtPath: string; cueCount: number; wordCount: number }> {
    const resolved = path.resolve(mediaFile);
    const created = await this.createProject({
      files: [resolved],
      preset: options.preset ?? "natural",
      allowedRoots: [path.dirname(resolved)],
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

    const outDir = options.outputPath ? path.dirname(path.resolve(options.outputPath)) : path.dirname(resolved);
    const baseName = options.outputPath ? path.parse(options.outputPath).name : path.parse(resolved).name;
    const exportJob = this.exportProject(created.projectId, {
      formats: ["srt"],
      script: options.script ?? "mixed",
      outputDir: outDir,
      baseName
    });
    const exported = await this.jobs.waitFor<{ files: Record<string, string> }>(exportJob.id);
    if (exported.status === "failed" || !exported.result?.files.srt) {
      throw new RevoxError("SRT_EXPORT_FAILED", exported.error ?? "SRT export failed", "Verify output path permissions.");
    }
    const transcript = await this.requireTranscript(created.projectId);
    const decisions = await this.store.loadDecisions(created.projectId);
    const kept = computeKeptSegments(created.mediaFacts.durationSec, decisions.entries);
    const cues = buildSubtitleCues(projectWordsToOutputTimeline(transcript.words, kept), {
      script: options.script ?? "mixed"
    });
    return {
      projectId: created.projectId,
      srtPath: exported.result.files.srt,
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
