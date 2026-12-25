#!/usr/bin/env node
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ExportFormat, PresetName, QualityTier } from "./types/index.js";
import { RevoxService } from "./core/service.js";
import { generateSyntheticBakeoffSet, runBakeoff } from "./eval/bakeoff.js";
import { createRevoxMcpServer } from "./mcp/server.js";
import { probeMedia } from "./media/probe.js";
import { startReviewServer } from "./server/review-server.js";
import { downloadModelAsset, type TranscribeBackend } from "./speech/transcriber.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "mcp") {
    const { server } = createRevoxMcpServer();
    await server.connect(new StdioServerTransport());
    return;
  }

  const parsed = parseFlags(args.slice(1));

  if (command === "inspect") {
    const file = parsed.positionals[0];
    if (!file) {
      throw new Error("Usage: revox inspect <mediaFile>");
    }
    const facts = await probeMedia(path.resolve(file));
    process.stdout.write(`${JSON.stringify(facts, null, 2)}\n`);
    return;
  }

  if (command === "setup") {
    const service = new RevoxService();
    const kind = (parsed.flags.kind as "transformers" | "ggml" | "silero" | undefined) ?? "transformers";
    const model = parsed.flags.model ?? (kind === "ggml" ? "small" : service.config.defaultModel);
    const res = await downloadModelAsset(model, service.config.modelsRoot, kind);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (command === "srt") {
    const file = parsed.positionals[0];
    if (!file) {
      throw new Error("Usage: revox srt <mediaFile> [--out file.srt] [--script mixed|roman] [--language auto|en|hi] [--model ...] [--cut-silence]");
    }
    const resolved = path.resolve(file);
    const outDir = parsed.flags.out ? path.dirname(path.resolve(parsed.flags.out)) : path.dirname(resolved);
    const service = new RevoxService({
      allowedRoots: [path.dirname(resolved), outDir]
    });
    const result = await service.generateSrtDirect(resolved, {
      outputPath: parsed.flags.out ? path.resolve(parsed.flags.out) : undefined,
      script: (parsed.flags.script as "mixed" | "roman" | undefined) ?? "mixed",
      language: parsed.flags.language ?? "auto",
      model: parsed.flags.model,
      backend: (parsed.flags.backend as TranscribeBackend | undefined) ?? "auto",
      cutSilence: Boolean(parsed.flags["cut-silence"]),
      preset: (parsed.flags.preset as PresetName | undefined) ?? "natural"
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "process") {
    const file = parsed.positionals[0];
    if (!file) {
      throw new Error("Usage: revox process <mediaFile> [--out file.mp4] [--srt] [--vtt] [--cut-silence] [--cut-repeats] [--enhance] [--smart]");
    }
    const resolved = path.resolve(file);
    const outPath = parsed.flags.out ? path.resolve(parsed.flags.out) : undefined;
    const outDir = outPath ? path.dirname(outPath) : path.dirname(resolved);
    const service = new RevoxService({ allowedRoots: [path.dirname(resolved), outDir] });
    const preset = (parsed.flags.preset as PresetName | undefined) ?? "natural";
    const created = await service.createProject({ files: [resolved], preset });

    const formats: ExportFormat[] = [];
    const ext = outPath ? path.extname(outPath).slice(1).toLowerCase() : (created.mediaFacts.hasVideo ? "mp4" : "wav");
    formats.push((ext || "mp4") as ExportFormat);
    if (parsed.flags.srt) {
      formats.push("srt");
    }
    if (parsed.flags.vtt) {
      formats.push("vtt");
    }
    formats.push("report");

    if (parsed.flags.srt || parsed.flags.vtt || parsed.flags["cut-repeats"]) {
      const analyzeJob = service.analyze(created.projectId, {
        language: parsed.flags.language ?? "auto",
        model: parsed.flags.model,
        backend: (parsed.flags.backend as TranscribeBackend | undefined) ?? "auto",
        preset
      });
      const analyzed = await service.jobs.waitFor(analyzeJob.id);
      if (analyzed.status === "failed") {
        throw new Error(analyzed.error ?? "Analyze failed");
      }
    }

    if (parsed.flags["cut-silence"] !== "false") {
      await service.removeSilence(created.projectId, { preset });
    }

    if (parsed.flags["cut-repeats"]) {
      const summary = await service.getProjectSummary(created.projectId);
      const removals = (summary.candidates?.items ?? [])
        .filter((item) => item.suggestedAction === "remove")
        .map((item) => ({
          start: item.start,
          end: item.end,
          sentenceIds: item.sentenceIds.length ? item.sentenceIds : undefined,
          wordIds: item.wordIds.length ? item.wordIds : undefined,
          action: "remove" as const,
          reasonType: item.type,
          note: item.reason,
          confidence: item.confidence
        }));
      if (removals.length > 0) {
        await service.applyDecisions(created.projectId, {
          expectedVersion: summary.decisions.version,
          operations: removals,
          author: "agent",
          force: true
        });
      }
    }

    if (parsed.flags.enhance) {
      const enhJob = service.enhanceAudioJob(created.projectId);
      await service.jobs.waitFor(enhJob.id);
    }

    const expJob = service.exportProject(created.projectId, {
      formats,
      quality: (parsed.flags.quality as QualityTier | undefined) ?? "standard",
      renderMode: parsed.flags.smart ? "smart" : "reencode",
      script: (parsed.flags.script as "mixed" | "roman" | undefined) ?? "mixed",
      enhance: Boolean(parsed.flags.enhance),
      outputDir: outDir,
      baseName: outPath ? path.parse(outPath).name : `${created.mediaFacts.fileName.replace(/\.[^.]+$/, "")}-processed`
    });
    const exported = await service.jobs.waitFor(expJob.id);
    process.stdout.write(`${JSON.stringify(exported.result ?? exported, null, 2)}\n`);
    return;
  }

  if (command === "sync") {
    const [primary, external] = parsed.positionals;
    if (!primary || !external) {
      throw new Error("Usage: revox sync <primaryMedia> <externalAudio> [--mode replace|mix|append] [--out file]");
    }
    const p1 = path.resolve(primary);
    const p2 = path.resolve(external);
    const outDir = parsed.flags.out ? path.dirname(path.resolve(parsed.flags.out)) : path.dirname(p1);
    const service = new RevoxService({ allowedRoots: [path.dirname(p1), path.dirname(p2), outDir] });
    const created = await service.createProject({ files: [p1], generateProxy: false });
    const mode = (parsed.flags.mode as "replace" | "mix" | "append" | undefined) ?? "replace";
    const job = service.mergeAudioJob(created.projectId, {
      secondaryAudioPath: p2,
      mode,
      autoSync: mode !== "append",
      format: parsed.flags.out ? path.extname(parsed.flags.out).slice(1) : undefined,
      outputDir: outDir
    });
    const done = await service.jobs.waitFor(job.id);
    process.stdout.write(`${JSON.stringify(done.result ?? done, null, 2)}\n`);
    return;
  }

  if (command === "join") {
    if (parsed.positionals.length < 2) {
      throw new Error("Usage: revox join <clip1> <clip2> ... [--out file.mp4]");
    }
    const inputs = parsed.positionals.map((f) => path.resolve(f));
    const outPath = parsed.flags.out ? path.resolve(parsed.flags.out) : undefined;
    const outDir = outPath ? path.dirname(outPath) : path.dirname(inputs[0]!);
    const service = new RevoxService({ allowedRoots: [...inputs.map((f) => path.dirname(f)), outDir] });
    const job = service.joinClipsJob({
      inputs,
      format: outPath ? path.extname(outPath).slice(1) : "mp4",
      baseName: outPath ? path.parse(outPath).name : "joined",
      outputDir: outDir
    });
    const done = await service.jobs.waitFor(job.id);
    process.stdout.write(`${JSON.stringify(done.result ?? done, null, 2)}\n`);
    return;
  }

  if (command === "review") {
    const projectId = parsed.positionals[0];
    if (!projectId) {
      throw new Error("Usage: revox review <projectId> [--port 4870]");
    }
    const service = new RevoxService();
    const port = parsed.flags.port ? Number.parseInt(parsed.flags.port, 10) : 4870;
    const handle = await startReviewServer(service, projectId, port);
    process.stdout.write(`Review Studio running at ${handle.url}\nPress Ctrl+C to stop.\n`);
    await new Promise(() => undefined);
    return;
  }

  if (command === "bakeoff") {
    const service = new RevoxService();
    const dir = path.resolve(parsed.flags.dir ?? path.join(process.cwd(), ".revox", "bakeoff"));
    const samples = await generateSyntheticBakeoffSet(dir, service.config);
    const reports = await runBakeoff(samples, [{ name: "configured-default", model: service.config.defaultModel }], {
      allowedRoots: [dir]
    });
    process.stdout.write(`${JSON.stringify({ dir, samples: samples.length, reports }, null, 2)}\n`);
    return;
  }

  printHelp();
}

function parseFlags(args: string[]): { flags: Record<string, string>; positionals: string[] } {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 2) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { flags, positionals };
}

function printHelp(): void {
  process.stdout.write(
    [
      "revox - Non-destructive local Hinglish media & SRT toolkit",
      "",
      "Commands:",
      "  revox srt <mediaFile> [--out file.srt] [--script mixed|roman] [--cut-silence]",
      "  revox process <mediaFile> [--out file.mp4] [--srt] [--vtt] [--cut-silence] [--cut-repeats] [--enhance] [--smart]",
      "  revox inspect <mediaFile>",
      "  revox sync <primaryMedia> <externalAudio> [--mode replace|mix|append]",
      "  revox join <clip1> <clip2> ... [--out joined.mp4]",
      "  revox review <projectId> [--port 4870]",
      "  revox setup [--kind transformers|ggml|silero] [--model <id>]",
      "  revox bakeoff [--dir <folder>]",
      "  revox mcp"
    ].join("\n") + "\n"
  );
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
