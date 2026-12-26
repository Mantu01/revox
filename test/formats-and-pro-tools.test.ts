import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256File } from "../src/core/hash.js";
import { runBinary } from "../src/core/process.js";
import { createRevoxMcpServer } from "../src/mcp/server.js";
import { probeMedia } from "../src/media/probe.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "revox-pro-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function callJson(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).not.toBe(true);
  const txt = (res.content as Array<{ text: string }>)[0]!.text;
  return JSON.parse(txt) as Record<string, unknown>;
}

describe("all media formats and professional MCP tools", () => {
  it("converts and exports across video, audio, GIF, subtitle, and thumbnail formats via MCP", async () => {
    const dir = await makeTempDir();
    const externalOutDir = await makeTempDir();
    const srcMp4 = path.join(dir, "master.mp4");

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=640x360:rate=30:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=320:sample_rate=48000:duration=2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      srcMp4
    ]);
    const originalSha = await sha256File(srcMp4);

    const { server, service } = createRevoxMcpServer({
      storeRoot: path.join(dir, "projects"),
      allowedRoots: [dir]
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "pro-client", version: "2.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const caps = await callJson(client, "capabilities", {});
      expect(caps.ffmpegAvailable).toBe(true);

      const inspected = await callJson(client, "media_inspect", {
        filePath: srcMp4,
        includeLoudness: true
      });
      expect((inspected.facts as { hasVideo: boolean }).hasVideo).toBe(true);
      expect(inspected.loudness).toBeTruthy();

      const created = await callJson(client, "project_create", {
        files: [srcMp4],
        allowedRoots: [externalOutDir]
      });
      const projectId = created.projectId as string;

      const listRes = await callJson(client, "project_list", {});
      expect(Array.isArray(listRes)).toBe(true);

      await service.store.saveTranscript(projectId, {
        model: "stub",
        backend: "custom",
        language: "hinglish",
        createdAt: new Date().toISOString(),
        untranscribedRegions: [],
        sentences: [
          { id: "S1", index: 1, text: "Revox studio export test.", roman: "Revox studio export test.", start: 0.1, end: 1.8, confidence: 0.96, wordIds: ["W1", "W2", "W3", "W4"] }
        ],
        words: [
          { id: "W1", text: "Revox", start: 0.1, end: 0.5, confidence: 0.96, sentenceId: "S1" },
          { id: "W2", text: "studio", start: 0.55, end: 0.95, confidence: 0.96, sentenceId: "S1" },
          { id: "W3", text: "export", start: 1.0, end: 1.4, confidence: 0.96, sentenceId: "S1" },
          { id: "W4", text: "test.", start: 1.45, end: 1.8, confidence: 0.96, sentenceId: "S1" }
        ]
      });

      const videoFormats = ["mkv", "mov", "avi", "ts", "flv", "wmv", "ogv", "webm", "gif"];
      for (const fmt of videoFormats) {
        const convJob = await callJson(client, "media_convert", {
          projectId,
          format: fmt,
          quality: "draft",
          outputDir: externalOutDir,
          baseName: `out-${fmt}`
        });
        const done = await service.jobs.waitFor<{ outputPath: string }>(convJob.id as string);
        expect(done.status).toBe("completed");
        const facts = await probeMedia(done.result!.outputPath);
        expect(facts.hasVideo).toBe(true);
      }

      const audioFormats = ["wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "wma", "aiff", "alac"];
      for (const fmt of audioFormats) {
        const convJob = await callJson(client, "media_convert", {
          projectId,
          format: fmt,
          quality: "standard",
          outputDir: externalOutDir,
          baseName: `audio-${fmt}`
        });
        const done = await service.jobs.waitFor<{ outputPath: string }>(convJob.id as string);
        expect(done.status).toBe("completed");
        const facts = await probeMedia(done.result!.outputPath);
        expect(facts.hasAudio).toBe(true);
        expect(facts.hasVideo).toBe(false);
      }

      const srtPath = path.join(dir, "burn.srt");
      await fs.writeFile(srtPath, "1\n00:00:00,100 --> 00:00:01,800\nRevox studio export test.\n", "utf8");

      const vidEditJob = await callJson(client, "video_edit", {
        projectId,
        aspectRatio: "9:16",
        speed: 1.25,
        fadeInSec: 0.2,
        burnSubtitlesPath: srtPath,
        format: "mp4",
        quality: "draft",
        outputDir: externalOutDir
      });
      const vidEdited = await service.jobs.waitFor<{ outputPath: string; facts: { width?: number; height?: number; durationSec: number } }>(
        vidEditJob.id as string
      );
      expect(vidEdited.status).toBe("completed");
      expect((vidEdited.result!.facts.height ?? 0) > (vidEdited.result!.facts.width ?? 0)).toBe(true);

      const audEditJob = await callJson(client, "audio_edit", {
        projectId,
        gainDb: 2,
        speed: 1.1,
        pitchSemitones: 1,
        preset: "podcast",
        format: "mp3",
        outputDir: externalOutDir
      });
      const audEdited = await service.jobs.waitFor<{ outputPath: string }>(audEditJob.id as string);
      expect(audEdited.status).toBe("completed");

      const thumbJob = await callJson(client, "thumbnail_extract", {
        projectId,
        timeSec: 0.5,
        format: "png",
        width: 320,
        outputDir: externalOutDir
      });
      const thumbDone = await service.jobs.waitFor<{ outputPath: string }>(thumbJob.id as string);
      expect(thumbDone.status).toBe("completed");
      const thumbStat = await fs.stat(thumbDone.result!.outputPath);
      expect(thumbStat.size).toBeGreaterThan(500);

      const expJob = await callJson(client, "export", {
        projectId,
        formats: ["mp4", "srt", "vtt", "words_json", "decisions", "report"],
        enhance: true,
        burnSubtitles: true,
        quality: "draft",
        outputDir: externalOutDir
      });
      const expDone = await service.jobs.waitFor<{ files: Record<string, string> }>(expJob.id as string);
      expect(expDone.status).toBe("completed");
      expect(expDone.result!.files.mp4).toBeTruthy();
      expect(expDone.result!.files.srt).toBeTruthy();

      expect(await sha256File(srcMp4)).toBe(originalSha);
    } finally {
      await client.close();
    }
  });
});
