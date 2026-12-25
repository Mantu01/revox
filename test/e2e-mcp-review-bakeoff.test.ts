import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBinary } from "../src/core/process.js";
import { generateSyntheticBakeoffSet, runBakeoff } from "../src/eval/bakeoff.js";
import { createRevoxMcpServer } from "../src/mcp/server.js";
import { startReviewServer } from "../src/server/review-server.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "revox-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("MCP server, Review Studio HTTP server, and Stage 0 bake-off", () => {
  it("runs full MCP workflow from project_create to export and review_open", async () => {
    const dir = await makeTempDir();
    const rawMov = path.join(dir, "recording.mov");
    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=30:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=280:duration=1.2,apad=pad_dur=2.8",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      rawMov
    ]);

    const { server, service } = createRevoxMcpServer({
      storeRoot: path.join(dir, "projects"),
      allowedRoots: [dir]
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const listed = await client.listTools();
    expect(listed.tools.some((t) => t.name === "project_create")).toBe(true);
    expect(listed.tools.some((t) => t.name === "export")).toBe(true);

    const createdRes = await client.callTool({ name: "project_create", arguments: { files: [rawMov], preset: "natural" } });
    const createdJson = JSON.parse((createdRes.content as Array<{ text: string }>)[0]!.text) as { projectId: string };
    const projectId = createdJson.projectId;

    await service.store.saveTranscript(projectId, {
      model: "stub",
      backend: "custom",
      language: "hinglish",
      createdAt: new Date().toISOString(),
      untranscribedRegions: [],
      sentences: [
        { id: "S1", index: 1, text: "Hello MCP demo.", roman: "Hello MCP demo.", start: 0.1, end: 1.1, confidence: 0.95, wordIds: ["W1", "W2", "W3"] }
      ],
      words: [
        { id: "W1", text: "Hello", start: 0.1, end: 0.4, confidence: 0.95, sentenceId: "S1" },
        { id: "W2", text: "MCP", start: 0.45, end: 0.75, confidence: 0.95, sentenceId: "S1" },
        { id: "W3", text: "demo.", start: 0.8, end: 1.1, confidence: 0.95, sentenceId: "S1" }
      ]
    });

    const pageRes = await client.callTool({ name: "transcript_get", arguments: { projectId, page: 1 } });
    const pageJson = JSON.parse((pageRes.content as Array<{ text: string }>)[0]!.text) as {
      items: Array<{ text: string }>;
    };
    expect(pageJson.items[0]!.text).toContain("<transcript_data>");

    const silRes = await client.callTool({ name: "silence_remove", arguments: { projectId } });
    const silJson = JSON.parse((silRes.content as Array<{ text: string }>)[0]!.text) as { appliedVersion: number };
    expect(silJson.appliedVersion).toBeGreaterThanOrEqual(1);

    const qcRes = await client.callTool({ name: "quality_check", arguments: { projectId } });
    const qcJson = JSON.parse((qcRes.content as Array<{ text: string }>)[0]!.text) as { passed: boolean };
    expect(qcJson.passed).toBe(true);

    const expRes = await client.callTool({
      name: "export",
      arguments: { projectId, formats: ["mp4", "srt", "report"], quality: "draft" }
    });
    const expJob = JSON.parse((expRes.content as Array<{ text: string }>)[0]!.text) as { id: string };
    const finished = await service.jobs.waitFor<{ files: Record<string, string> }>(expJob.id);
    expect(finished.status).toBe("completed");
    expect(await fs.readFile(finished.result!.files.srt!, "utf8")).toContain("Hello MCP demo.");

    const reviewHandle = await startReviewServer(service, projectId, 0);
    try {
      const htmlRes = await fetch(reviewHandle.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("Revox Review Studio");

      const rangeRes = await fetch(`http://127.0.0.1:${reviewHandle.port}/media/${projectId}`, {
        headers: { Range: "bytes=0-127" }
      });
      expect(rangeRes.status).toBe(206);

      const apiRes = await fetch(`http://127.0.0.1:${reviewHandle.port}/api/project/${projectId}`);
      expect(apiRes.status).toBe(200);
    } finally {
      await reviewHandle.close();
      await client.close();
    }
  });

  it("runs Stage 0 bake-off benchmark and ranks adapters", async () => {
    const dir = await makeTempDir();
    const samples = await generateSyntheticBakeoffSet(path.join(dir, "set"), {
      storeRoot: dir,
      modelsRoot: dir,
      allowedRoots: [dir],
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
      defaultModel: "stub",
      embeddingModel: "stub",
      glossary: ["TypeScript", "FFmpeg", "MCP", "Hinglish", "JOIN", "Testing"],
      largeRemovalThresholdSec: 20,
      largeRemovalThresholdRatio: 0.2
    });
    expect(samples).toHaveLength(4);

    const reports = await runBakeoff(
      samples.slice(0, 2),
      [
        {
          name: "accurate-adapter",
          model: "accurate",
          backend: "custom",
          adapter: {
            name: "accurate",
            async transcribeChunk(_wav, offset) {
              return [
                { text: "TypeScript", start: offset + 0.05, end: offset + 0.2, confidence: 0.95 },
                { text: "and", start: offset + 0.22, end: offset + 0.3, confidence: 0.95 },
                { text: "FFmpeg", start: offset + 0.32, end: offset + 0.42, confidence: 0.95 },
                { text: "build", start: offset + 0.45, end: offset + 0.55, confidence: 0.95 },
                { text: "MCP", start: offset + 0.58, end: offset + 0.68, confidence: 0.95 },
                { text: "tools", start: offset + 0.7, end: offset + 0.8, confidence: 0.95 },
                { text: "cleanly", start: offset + 0.82, end: offset + 0.95, confidence: 0.95 }
              ];
            }
          }
        }
      ],
      { storeRoot: path.join(dir, "store"), allowedRoots: [dir] }
    );

    expect(reports).toHaveLength(1);
    expect(reports[0]!.techTermAccuracy).toBeGreaterThan(0);
    expect(reports[0]!.elapsedMs).toBeGreaterThan(0);
  });
});
