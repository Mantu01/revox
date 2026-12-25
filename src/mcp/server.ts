import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RevoxConfig } from "../types/index.js";
import { RevoxError, wrapUntrustedTranscript } from "../core/safety.js";
import { RevoxService } from "../core/service.js";
import { startReviewServer } from "../server/review-server.js";
import { REVOX_AGENT_GUIDE } from "./guide.js";

export function createRevoxMcpServer(configOverrides: Partial<RevoxConfig> = {}): {
  server: McpServer;
  service: RevoxService;
} {
  const service = new RevoxService(configOverrides);
  const server = new McpServer(
    { name: "revox", version: "1.0.0" },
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
      description: "Render a frame-exact clip from time ranges, wordIds, or sentenceIds to a new file.",
      inputSchema: {
        projectId: z.string().min(1),
        ranges: z.array(z.object({ start: z.number().min(0), end: z.number().positive() })).optional(),
        wordIds: z.array(z.string()).optional(),
        sentenceIds: z.array(z.string()).optional(),
        outputType: z.enum(["video", "audio", "both"]).optional(),
        format: z.string().optional(),
        quality: z.enum(["draft", "standard", "high"]).optional(),
        baseName: z.string().optional(),
        outputDir: z.string().optional()
      }
    },
    (args) => handle(() => service.cutClip(args.projectId, args))
  );

  server.registerTool(
    "clips_join",
    {
      description: "Normalize and join multiple audio/video clips cleanly into a brand new file.",
      inputSchema: {
        projectId: z.string().optional(),
        inputs: z.array(z.string().min(1)).min(1),
        format: z.string().optional(),
        quality: z.enum(["draft", "standard", "high"]).optional(),
        crossfadeMs: z.number().min(0).optional(),
        baseName: z.string().optional(),
        outputDir: z.string().optional()
      }
    },
    (args) => handle(() => service.joinClipsJob(args))
  );

  server.registerTool(
    "audio_sync",
    {
      description: "Measure offset, clock drift, and match confidence between primary audio and an external mic.",
      inputSchema: {
        projectId: z.string().min(1),
        externalAudioPath: z.string().min(1),
        maxOffsetSec: z.number().positive().optional()
      }
    },
    (args) => handle(() => service.syncAudio(args.projectId, args.externalAudioPath, args.maxOffsetSec))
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
        outputDir: z.string().optional()
      }
    },
    (args) => handle(() => service.mergeAudioJob(args.projectId, args))
  );

  server.registerTool(
    "audio_enhance",
    {
      description: "Run voice polish (denoise, high-pass, light compression, -14 LUFS loudness) or preview a range.",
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
      description: "Render new processed media, SRT/VTT/word JSON subtitles, decision list, and cut report.",
      inputSchema: {
        projectId: z.string().min(1),
        formats: z.array(
          z.enum(["mp4", "mkv", "mov", "webm", "wav", "m4a", "mp3", "flac", "srt", "vtt", "words_json", "decisions", "report"])
        ).min(1),
        quality: z.enum(["draft", "standard", "high"]).optional(),
        renderMode: z.enum(["reencode", "smart", "stream_copy"]).optional(),
        script: z.enum(["mixed", "roman"]).optional(),
        enhance: z.boolean().optional(),
        outputDir: z.string().optional(),
        baseName: z.string().optional()
      }
    },
    (args) => handle(() => service.exportProject(args.projectId, args))
  );

  server.registerTool(
    "editcode_export",
    {
      description: "Export portable revox.edl.v1 EditCode decision interchange data.",
      inputSchema: { projectId: z.string().min(1) }
    },
    (args) => handle(() => service.exportEditCode(args.projectId))
  );

  return { server, service };
}
