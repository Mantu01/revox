import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { RevoxService } from "../core/service.js";
import type { DecisionOperationInput } from "../decisions/engine.js";
import { resolveEffectiveRemovals } from "../decisions/engine.js";
import { runBinary } from "../core/process.js";
import { videoCodecArgs } from "../media/encoder.js";
import { renderReviewHtml } from "./review-ui.js";

export interface ReviewServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

let activeHandle: ReviewServerHandle | undefined;
const BROWSER_PLAYABLE_VIDEO_EXTS = new Set([".mp4", ".webm", ".m4v"]);

async function ensureReviewMediaReady(service: RevoxService, projectId: string): Promise<void> {
  const project = await service.store.loadProject(projectId);
  if (!project.source.hasVideo || project.working.proxyVideoPath) {
    return;
  }
  const srcPath = project.working.cfrVideoPath ?? project.source.sourcePath;
  if (BROWSER_PLAYABLE_VIDEO_EXTS.has(path.extname(srcPath).toLowerCase())) {
    return;
  }
  const proxyVideoPath = path.join(service.store.workingDir(projectId), "proxy.mp4");
  await runBinary(service.config.ffmpegPath, [
    "-y",
    "-v",
    "error",
    "-i",
    srcPath,
    "-vf",
    "scale='min(640,iw)':-2",
    ...videoCodecArgs(project.hardwareEncoder ?? "libx264", "draft", ".mp4"),
    ...(project.source.hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : ["-an"]),
    "-movflags",
    "+faststart",
    proxyVideoPath
  ]);
  project.working.proxyVideoPath = proxyVideoPath;
  project.updatedAt = new Date().toISOString();
  await service.store.saveProject(project);
}

export async function startReviewServer(
  service: RevoxService,
  projectId: string,
  requestedPort = 0
): Promise<ReviewServerHandle> {
  await ensureReviewMediaReady(service, projectId);
  if (activeHandle && (requestedPort === 0 || activeHandle.port === requestedPort)) {
    return {
      ...activeHandle,
      url: `http://127.0.0.1:${activeHandle.port}/review/${encodeURIComponent(projectId)}`
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/" || pathname.startsWith("/review/")) {
        const targetId = pathname.startsWith("/review/")
          ? decodeURIComponent(pathname.slice("/review/".length))
          : projectId;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderReviewHtml(targetId));
        return;
      }

      if (pathname.startsWith("/media/")) {
        const targetId = decodeURIComponent(pathname.slice("/media/".length));
        const project = await service.store.loadProject(targetId);
        const filePath =
          project.working.proxyVideoPath ??
          (project.source.hasVideo ? (project.working.cfrVideoPath ?? project.source.sourcePath) : project.working.audioWavPath) ??
          project.source.sourcePath;
        await serveRangeFile(req, res, filePath);
        return;
      }

      const apiMatch = /^\/api\/project\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (apiMatch) {
        const targetId = decodeURIComponent(apiMatch[1]!);
        const action = apiMatch[2] ?? "";

        if (req.method === "GET" && action === "") {
          const summary = await service.getProjectSummary(targetId);
          const removedRanges = resolveEffectiveRemovals(summary.decisions.entries);
          sendJson(res, 200, { ...summary, removedRanges });
          return;
        }

        if (req.method === "POST") {
          const body = await readJsonBody(req);
          if (action === "decision") {
            const payload = body as { expectedVersion: number; operation: DecisionOperationInput };
            const result = await service.applyDecisions(targetId, {
              expectedVersion: payload.expectedVersion,
              operations: [payload.operation],
              author: "user",
              force: true
            });
            sendJson(res, 200, result);
            return;
          }
          if (action === "decisions-batch") {
            const payload = body as { expectedVersion: number; operations: DecisionOperationInput[] };
            const result = await service.applyDecisions(targetId, {
              expectedVersion: payload.expectedVersion,
              operations: payload.operations,
              author: "user",
              force: true
            });
            sendJson(res, 200, result);
            return;
          }
          if (action === "transcript") {
            const payload = body as { sentenceId?: string; wordId?: string; text: string };
            sendJson(res, 200, await service.correctTranscript(targetId, payload));
            return;
          }
          if (action === "undo") {
            sendJson(res, 200, await service.undoDecisions(targetId));
            return;
          }
          if (action === "quality") {
            sendJson(res, 200, await service.runQualityCheck(targetId));
            return;
          }
          if (action === "export") {
            const payload = body as { formats?: string[] };
            const job = service.exportProject(targetId, {
              formats: (payload.formats ?? ["srt"]) as never
            });
            const done = await service.jobs.waitFor(job.id);
            sendJson(res, 200, done.result ?? { jobId: job.id, status: done.status, error: done.error });
            return;
          }
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const handle: ReviewServerHandle = {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/review/${encodeURIComponent(projectId)}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (activeHandle?.port === addr.port) {
        activeHandle = undefined;
      }
    }
  };
  activeHandle = handle;
  return handle;
}

async function serveRangeFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string
): Promise<void> {
  const stat = await fs.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType =
    ext === ".mp4" ? "video/mp4" : ext === ".webm" ? "video/webm" : ext === ".wav" ? "audio/wav" : "application/octet-stream";

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, {
      "Content-Length": stat.size,
      "Content-Type": contentType,
      "Accept-Ranges": "bytes"
    });
    createReadStream(filePath).pipe(res);
    return;
  }

  const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
  const start = Number.parseInt(startStr ?? "0", 10);
  const end = endStr ? Math.min(stat.size - 1, Number.parseInt(endStr, 10)) : stat.size - 1;
  const chunkSize = end - start + 1;
  res.writeHead(206, {
    "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    "Accept-Ranges": "bytes",
    "Content-Length": chunkSize,
    "Content-Type": contentType
  });
  createReadStream(filePath, { start, end }).pipe(res);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
