import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AUDIO_EXPORT_FORMATS,
  DATA_EXPORT_FORMATS,
  VIDEO_EXPORT_FORMATS,
  type EditCodeEDL,
  type RevoxConfig
} from "../types/index.js";
import { RevoxError, wrapUntrustedTranscript } from "../core/safety.js";
import { RevoxService } from "../core/service.js";
import { startReviewServer } from "../server/review-server.js";
import { REVOX_AGENT_GUIDE } from "./guide.js";

const ALL_EXPORT_FORMATS = [
  ...VIDEO_EXPORT_FORMATS,
  ...AUDIO_EXPORT_FORMATS,
  ...DATA_EXPORT_FORMATS
] as [string, ...string[]];

const QUALITY_ENUM = z.enum(["draft", "standard", "high", "lossless"]);
const VIDEO_CODEC_ENUM = z.enum(["auto", "h264", "hevc", "vp9", "av1", "prores", "copy"]);
const AUDIO_CODEC_ENUM = z.enum(["auto", "aac", "mp3", "opus", "vorbis", "flac", "alac", "pcm", "copy"]);

const OVERRIDES_SCHEMA = {
  videoCodec: VIDEO_CODEC_ENUM.optional(),
  audioCodec: AUDIO_CODEC_ENUM.optional(),
  resolution: z.string().optional(),
  fps: z.number().positive().max(240).optional(),
  videoBitrate: z.string().optional(),
  audioBitrate: z.string().optional(),
  sampleRate: z.number().int().min(8000).max(192000).optional(),
  channels: z.number().int().min(1).max(8).optional()
};

export function createRevoxMcpServer(configOverrides: Partial<RevoxConfig> = {}): {
  server: McpServer;
  service: RevoxService;
} {
  const service = new RevoxService(configOverrides);
  const server = new McpServer(
    { name: "revox", version: "2.0.0" },
    { instructions: REVOX_AGENT_GUIDE }
  );

  const jsonResult = (data: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }]
  });

  const handle = async <T>(fn: () => Promise<T> | T) => {
    try {
      return jsonResult(await fn());
    } catch (err) {
      const payload =
        err instanceof RevoxError
          ? { error: err.message, code: err.code, nextStep: err.nextStep }
          : { error: err instanceof Error ? err.message : String(err), code: "INTERNAL_ERROR", nextStep: "Check inputs and retry." };
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }]
      };
    }
  };

  server.registerResource(
    "revox-guide",
    "revox://guide",
    { title: "Revox Agent Workflow Guide", mimeType: "text/markdown" },
    async () => ({
      contents: [{ uri: "revox://guide", text: REVOX_AGENT_GUIDE }]
    })
  );

  server.registerTool(
    "capabilities",
    {
      description: "Inspect available FFmpeg encoders, supported video/audio/subtitle formats, and cached local models.",
      inputSchema: {}
    },
    () => handle(() => service.getCapabilities())
  );

  server.registerTool(
    "setup_models",
    {
      description: "Download a local Whisper, Silero VAD, or multilingual embedding model for offline transcription.",
      inputSchema: {
        kind: z.enum(["transformers", "ggml", "silero"]).optional(),
        model: z.string().optional()
      }
    },
    (args) => handle(() => service.setupModels(args))
  );

  server.registerTool(
    "media_inspect",
    {
      description: "Probe any audio or video file (streams, codecs, FPS, VFR, resolution, rotation, optional loudness) without altering it.",
      inputSchema: {
        filePath: z.string().min(1),
        includeLoudness: z.boolean().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.inspectMediaFile(args.filePath, args))
  );

  server.registerTool(
    "project_create",
    {
      description: "Import audio or video files (any extension) non-destructively and return media facts.",
      inputSchema: {
        files: z.array(z.string().min(1)).min(1),
        preset: z.enum(["natural", "tight", "fast"]).optional(),
        name: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.createProject(args))
  );

  server.registerTool(
    "project_list",
    {
      description: "List existing Revox editing projects in the project store.",
      inputSchema: {}
    },
    () => handle(() => service.listProjects())
  );

  server.registerTool(
    "project_info",
    {
      description: "Inspect project media facts, decision version, candidate counts, and working files.",
      inputSchema: { projectId: z.string().min(1) }
    },
    (args) =>
      handle(async () => {
        const s = await service.getProjectSummary(args.projectId);
        return {
          project: s.project,
          decisionVersion: s.decisions.version,
          decisionCount: s.decisions.entries.length,
          sentenceCount: s.transcript?.sentences.length ?? 0,
          wordCount: s.transcript?.words.length ?? 0,
          candidateCount: s.candidates?.items.length ?? 0,
          takeGroupCount: s.candidates?.takeGroups.length ?? 0,
          speechRegionCount: s.speechMap?.length ?? 0
        };
      })
  );

  server.registerTool(
    "analyze",
    {
      description: "Start background speech detection, transcription, alignment, and repeat candidate job.",
      inputSchema: {
        projectId: z.string().min(1),
        language: z.string().optional(),
        model: z.string().optional(),
        backend: z.enum(["auto", "transformers", "ffmpeg-whisper", "whisper-cli"]).optional(),
        preset: z.enum(["natural", "tight", "fast"]).optional(),
        detectScreenMotion: z.boolean().optional(),
        glossary: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(async () =>
        service.analyze(args.projectId, {
          language: args.language,
          model: args.model,
          backend: args.backend,
          preset: args.preset,
          detectScreenMotion: args.detectScreenMotion,
          glossary: args.glossary
        })
      )
  );

  server.registerTool(
    "job_status",
    {
      description: "Check background job status, progress, and result.",
      inputSchema: { jobId: z.string().min(1) }
    },
    (args) => handle(() => service.jobs.get(args.jobId))
  );

  server.registerTool(
    "job_cancel",
    {
      description: "Cancel a running or queued background job.",
      inputSchema: { jobId: z.string().min(1) }
    },
    (args) => handle(() => service.jobs.cancel(args.jobId))
  );

  server.registerTool(
    "transcript_get",
    {
      description: "Read paged numbered sentences with timestamps and decision status.",
      inputSchema: {
        projectId: z.string().min(1),
        startSec: z.number().optional(),
        endSec: z.number().optional(),
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(50).optional(),
        includeWords: z.boolean().optional()
      }
    },
    (args) =>
      handle(async () => {
        const page = await service.getTranscriptPage(args.projectId, args);
        return {
          ...page,
          items: page.items.map((item) => ({
            ...item,
            text: wrapUntrustedTranscript(item.text)
          }))
        };
      })
  );

  server.registerTool(
    "transcript_search",
    {
      description: "Search transcript sentences by text or Romanized Hinglish query.",
      inputSchema: {
        projectId: z.string().min(1),
        query: z.string().min(1),
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(50).optional()
      }
    },
    (args) => handle(() => service.searchTranscript(args.projectId, args.query, args.page, args.pageSize))
  );

  server.registerTool(
    "transcript_correct",
    {
      description: "Correct word or sentence text without altering original timestamps.",
      inputSchema: {
        projectId: z.string().min(1),
        sentenceId: z.string().optional(),
        wordId: z.string().optional(),
        text: z.string().min(1),
        roman: z.string().optional()
      }
    },
    (args) => handle(() => service.correctTranscript(args.projectId, args))
  );

  server.registerTool(
    "silence_remove",
    {
      description: "Detect pauses using VAD + adaptive noise floor and propose or apply safe silence cuts.",
      inputSchema: {
        projectId: z.string().min(1),
        preset: z.enum(["natural", "tight", "fast"]).optional(),
        minPauseSec: z.number().positive().optional(),
        padBeforeSec: z.number().min(0).optional(),
        padAfterSec: z.number().min(0).optional(),
        minKeptSpeechSec: z.number().positive().optional(),
        targetPauseSec: z.number().min(0).optional(),
        screenDemoAction: z.enum(["keep", "speedup", "flag"]).optional(),
        dryRun: z.boolean().optional(),
        expectedVersion: z.number().int().min(0).optional()
      }
    },
    (args) => handle(() => service.removeSilence(args.projectId, args))
  );

  server.registerTool(
    "repeats_find",
    {
      description: "Detect stutters, fillers, false starts, clap cues, and grouped retakes.",
      inputSchema: {
        projectId: z.string().min(1),
        sensitivity: z.enum(["low", "medium", "high"]).optional(),
        useEmbeddings: z.boolean().optional(),
        restartCues: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.findRepeats(args.projectId, args))
  );

  server.registerTool(
    "decisions_apply",
    {
      description: "Apply keep/remove/unsure decisions using IDs with stale-version and verification guards.",
      inputSchema: {
        projectId: z.string().min(1),
        expectedVersion: z.number().int().min(0),
        operations: z.array(
          z.object({
            id: z.string().optional(),
            start: z.number().min(0).optional(),
            end: z.number().positive().optional(),
            sentenceIds: z.array(z.string()).optional(),
            wordIds: z.array(z.string()).optional(),
            groupId: z.string().optional(),
            action: z.enum(["keep", "remove", "unsure"]),
            reasonType: z.string().optional(),
            note: z.string().optional(),
            confidence: z.number().min(0).max(1).optional(),
            locked: z.boolean().optional()
          })
        ).min(1),
        author: z.enum(["rule", "agent", "user"]).optional(),
        force: z.boolean().optional(),
        dryRun: z.boolean().optional()
      }
    },
    (args) => handle(() => service.applyDecisions(args.projectId, args))
  );

  server.registerTool(
    "decisions_undo",
    {
      description: "Restore an earlier decision list version.",
      inputSchema: {
        projectId: z.string().min(1),
        targetVersion: z.number().int().min(0).optional()
      }
    },
    (args) => handle(() => service.undoDecisions(args.projectId, args.targetVersion))
  );

  server.registerTool(
    "clip_cut",
    {
      description: "Render a frame-exact clip from time ranges, wordIds, or sentenceIds to any media format.",
      inputSchema: {
        projectId: z.string().min(1),
        ranges: z.array(z.object({ start: z.number().min(0), end: z.number().positive() })).optional(),
        wordIds: z.array(z.string()).optional(),
        sentenceIds: z.array(z.string()).optional(),
        outputType: z.enum(["video", "audio", "both"]).optional(),
        format: z.string().optional(),
        quality: QUALITY_ENUM.optional(),
        ...OVERRIDES_SCHEMA,
        baseName: z.string().optional(),
        outputDir: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.cutClip(args.projectId, {
          ...args,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "clips_join",
    {
      description: "Normalize and join multiple audio/video clips cleanly into a brand new file in any format.",
      inputSchema: {
        projectId: z.string().optional(),
        inputs: z.array(z.string().min(1)).min(1),
        format: z.string().optional(),
        quality: QUALITY_ENUM.optional(),
        crossfadeMs: z.number().min(0).optional(),
        ...OVERRIDES_SCHEMA,
        baseName: z.string().optional(),
        outputDir: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.joinClipsJob({
          ...args,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "media_convert",
    {
      description: "Convert or remux any video/audio file (or project) into any desired video, audio, or GIF format non-destructively.",
      inputSchema: {
        projectId: z.string().optional(),
        inputPath: z.string().optional(),
        format: z.string().min(1),
        extractAudio: z.boolean().optional(),
        stripVideo: z.boolean().optional(),
        stripAudio: z.boolean().optional(),
        streamCopy: z.boolean().optional(),
        quality: QUALITY_ENUM.optional(),
        ...OVERRIDES_SCHEMA,
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.convertMediaJob({
          ...args,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "video_edit",
    {
      description: "Non-destructive video editing: trim, crop, aspect ratio (16:9, 9:16, 1:1, 4:5, 4:3), resize, rotate/flip, speed, fades, mute, and subtitle burn-in.",
      inputSchema: {
        projectId: z.string().optional(),
        inputPath: z.string().optional(),
        format: z.string().optional(),
        trim: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
        aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:5", "4:3"]).optional(),
        crop: z.object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          x: z.number().int().min(0).optional(),
          y: z.number().int().min(0).optional()
        }).optional(),
        rotateDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
        flipHorizontal: z.boolean().optional(),
        flipVertical: z.boolean().optional(),
        speed: z.number().min(0.25).max(8).optional(),
        fadeInSec: z.number().min(0).optional(),
        fadeOutSec: z.number().min(0).optional(),
        muteAudio: z.boolean().optional(),
        burnSubtitlesPath: z.string().optional(),
        quality: QUALITY_ENUM.optional(),
        ...OVERRIDES_SCHEMA,
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.editVideoJob({
          ...args,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "audio_edit",
    {
      description: "Non-destructive audio editing: trim, gain (dB), speed, pitch shift (semitones), fades, studio voice presets, and channel/sample-rate conversion.",
      inputSchema: {
        projectId: z.string().optional(),
        inputPath: z.string().optional(),
        format: z.string().optional(),
        trim: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
        gainDb: z.number().min(-40).max(40).optional(),
        speed: z.number().min(0.25).max(8).optional(),
        pitchSemitones: z.number().min(-12).max(12).optional(),
        fadeInSec: z.number().min(0).optional(),
        fadeOutSec: z.number().min(0).optional(),
        preset: z.enum(["podcast", "youtube", "broadcast", "clean_voice", "raw"]).optional(),
        quality: QUALITY_ENUM.optional(),
        ...OVERRIDES_SCHEMA,
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.editAudioJob({
          ...args,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "subtitles_generate",
    {
      description: "Generate SRT, VTT, or word-timed JSON subtitles directly from any media file or existing project.",
      inputSchema: {
        projectId: z.string().optional(),
        filePath: z.string().optional(),
        formats: z.array(z.enum(["srt", "vtt", "words_json"])).optional(),
        script: z.enum(["mixed", "roman"]).optional(),
        language: z.string().optional(),
        model: z.string().optional(),
        backend: z.enum(["auto", "transformers", "ffmpeg-whisper", "whisper-cli"]).optional(),
        cutSilence: z.boolean().optional(),
        preset: z.enum(["natural", "tight", "fast"]).optional(),
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(async () => {
        if (args.projectId) {
          return service.exportProject(args.projectId, {
            formats: args.formats ?? ["srt"],
            script: args.script,
            outputDir: args.outputDir,
            baseName: args.baseName,
            allowedRoots: args.allowedRoots
          });
        }
        if (!args.filePath) {
          throw new RevoxError("MISSING_SOURCE", "Provide either projectId or filePath.", "Specify a filePath or projectId.");
        }
        return service.generateSrtDirect(args.filePath, {
          formats: args.formats ?? ["srt"],
          script: args.script,
          language: args.language,
          model: args.model,
          backend: args.backend,
          cutSilence: args.cutSilence,
          preset: args.preset,
          outputDir: args.outputDir,
          allowedRoots: args.allowedRoots
        });
      })
  );

  server.registerTool(
    "subtitles_burn",
    {
      description: "Hardcode (burn) an SRT/VTT subtitle file cleanly into a new video file.",
      inputSchema: {
        projectId: z.string().optional(),
        inputPath: z.string().optional(),
        subtitlePath: z.string().min(1),
        format: z.string().optional(),
        quality: QUALITY_ENUM.optional(),
        ...OVERRIDES_SCHEMA,
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.editVideoJob({
          projectId: args.projectId,
          inputPath: args.inputPath,
          format: args.format,
          burnSubtitlesPath: args.subtitlePath,
          quality: args.quality,
          overrides: pickOverrides(args),
          outputDir: args.outputDir,
          baseName: args.baseName ?? "subtitled",
          allowedRoots: args.allowedRoots
        })
      )
  );

  server.registerTool(
    "thumbnail_extract",
    {
      description: "Extract a crisp PNG, JPG, or WebP still frame from a video at a given timestamp.",
      inputSchema: {
        projectId: z.string().optional(),
        inputPath: z.string().optional(),
        timeSec: z.number().min(0).optional(),
        width: z.number().int().min(64).max(7680).optional(),
        format: z.enum(["png", "jpg", "webp"]).optional(),
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.extractThumbnailJob(args))
  );

  server.registerTool(
    "audio_sync",
    {
      description: "Measure offset, clock drift, and match confidence between primary audio and an external mic.",
      inputSchema: {
        projectId: z.string().min(1),
        externalAudioPath: z.string().min(1),
        maxOffsetSec: z.number().positive().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.syncAudio(args.projectId, args.externalAudioPath, args.maxOffsetSec, args.allowedRoots))
  );

  server.registerTool(
    "audio_merge",
    {
      description: "Replace, duck-mix, or append external audio onto project media as a new file.",
      inputSchema: {
        projectId: z.string().min(1),
        secondaryAudioPath: z.string().min(1),
        mode: z.enum(["replace", "mix", "append"]),
        autoSync: z.boolean().optional(),
        offsetMs: z.number().optional(),
        driftPpm: z.number().optional(),
        duckingDb: z.number().optional(),
        crossfadeMs: z.number().min(0).optional(),
        format: z.string().optional(),
        outputDir: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) => handle(() => service.mergeAudioJob(args.projectId, args))
  );

  server.registerTool(
    "audio_enhance",
    {
      description: "Run two-pass voice polish (denoise, high-pass, light compression, -14 LUFS loudness) or preview a range.",
      inputSchema: {
        projectId: z.string().min(1),
        denoise: z.boolean().optional(),
        denoiseStrength: z.number().min(3).max(30).optional(),
        highpassHz: z.number().min(0).max(300).optional(),
        compress: z.boolean().optional(),
        targetLufs: z.number().min(-24).max(-8).optional(),
        truePeakDb: z.number().min(-6).max(0).optional(),
        previewRange: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
        applyToProject: z.boolean().optional()
      }
    },
    (args) => handle(() => service.enhanceAudioJob(args.projectId, args))
  );

  server.registerTool(
    "preview_render",
    {
      description: "Render a fast preview clip for a specific time range or join index.",
      inputSchema: {
        projectId: z.string().min(1),
        range: z.object({ start: z.number().min(0), end: z.number().positive() }).optional(),
        joinIndex: z.number().int().min(0).optional(),
        enhance: z.boolean().optional()
      }
    },
    (args) => handle(() => service.renderPreviewJob(args.projectId, args))
  );

  server.registerTool(
    "review_open",
    {
      description: "Start the local Review Studio web server and return its URL.",
      inputSchema: {
        projectId: z.string().min(1),
        port: z.number().int().min(0).optional()
      }
    },
    (args) =>
      handle(async () => {
        const started = await startReviewServer(service, args.projectId, args.port ?? 0);
        return { projectId: args.projectId, url: started.url, port: started.port };
      })
  );

  server.registerTool(
    "quality_check",
    {
      description: "Verify word boundaries, A/V sync offset, loudness, and join seams before export.",
      inputSchema: { projectId: z.string().min(1) }
    },
    (args) => handle(() => service.runQualityCheck(args.projectId))
  );

  server.registerTool(
    "export",
    {
      description: "Render processed video/audio in any supported format, SRT/VTT/word JSON subtitles, decision list, and cut report.",
      inputSchema: {
        projectId: z.string().min(1),
        formats: z.array(z.enum(ALL_EXPORT_FORMATS)).min(1),
        quality: QUALITY_ENUM.optional(),
        renderMode: z.enum(["reencode", "smart", "stream_copy"]).optional(),
        script: z.enum(["mixed", "roman"]).optional(),
        enhance: z.boolean().optional(),
        burnSubtitles: z.boolean().optional(),
        ...OVERRIDES_SCHEMA,
        outputDir: z.string().optional(),
        baseName: z.string().optional(),
        allowedRoots: z.array(z.string()).optional()
      }
    },
    (args) =>
      handle(() =>
        service.exportProject(args.projectId, {
          ...args,
          formats: args.formats as never,
          overrides: pickOverrides(args)
        })
      )
  );

  server.registerTool(
    "editcode_export",
    {
      description: "Export portable revox.edl.v1 EditCode decision interchange data.",
      inputSchema: { projectId: z.string().min(1) }
    },
    (args) => handle(() => service.exportEditCode(args.projectId))
  );

  server.registerTool(
    "editcode_import",
    {
      description: "Import a revox.edl.v1 EditCode decision payload into a project.",
      inputSchema: {
        projectId: z.string().min(1),
        edl: z.record(z.string(), z.unknown())
      }
    },
    (args) => handle(() => service.importEditCode(args.projectId, args.edl as unknown as EditCodeEDL))
  );

  return { server, service };
}

function pickOverrides(args: {
  videoCodec?: "auto" | "h264" | "hevc" | "vp9" | "av1" | "prores" | "copy";
  audioCodec?: "auto" | "aac" | "mp3" | "opus" | "vorbis" | "flac" | "alac" | "pcm" | "copy";
  resolution?: string;
  fps?: number;
  videoBitrate?: string;
  audioBitrate?: string;
  sampleRate?: number;
  channels?: number;
}) {
  const hasAny =
    args.videoCodec ||
    args.audioCodec ||
    args.resolution ||
    args.fps ||
    args.videoBitrate ||
    args.audioBitrate ||
    args.sampleRate ||
    args.channels;
  if (!hasAny) {
    return undefined;
  }
  return {
    videoCodec: args.videoCodec,
    audioCodec: args.audioCodec,
    resolution: args.resolution,
    fps: args.fps,
    videoBitrate: args.videoBitrate,
    audioBitrate: args.audioBitrate,
    sampleRate: args.sampleRate,
    channels: args.channels
  };
}
