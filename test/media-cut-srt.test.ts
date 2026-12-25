import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { sha256File } from "../src/core/hash.js";
import { runBinary } from "../src/core/process.js";
import { joinClips, renderCutSegments } from "../src/media/cut-join.js";
import { probeMedia } from "../src/media/probe.js";
import { smartRender, verifySmartRenderParity } from "../src/media/smart-render.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "revox-media-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("media probe, multi-format support, 100 cuts sync, join, and smart render", () => {
  it("probes any audio/video extension and leaves originals untouched", async () => {
    const dir = await makeTempDir();
    const mp4 = path.join(dir, "sample.mp4");
    const mkv = path.join(dir, "sample.mkv");
    const flac = path.join(dir, "sample.flac");

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=30:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      mp4
    ]);
    await runBinary("ffmpeg", ["-y", "-v", "error", "-i", mp4, "-c", "copy", mkv]);
    await runBinary("ffmpeg", ["-y", "-v", "error", "-i", mp4, "-vn", "-c:a", "flac", flac]);

    const hashBefore = await sha256File(mp4);
    const [fMp4, fMkv, fFlac] = await Promise.all([probeMedia(mp4), probeMedia(mkv), probeMedia(flac)]);

    expect(fMp4.hasVideo).toBe(true);
    expect(fMp4.hasAudio).toBe(true);
    expect(fMkv.hasVideo).toBe(true);
    expect(fFlac.hasVideo).toBe(false);
    expect(fFlac.hasAudio).toBe(true);
    expect(await sha256File(mp4)).toBe(hashBefore);
  });

  it("performs 100 frame-exact cuts without cumulative A/V drift", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "long.mp4");
    const out = path.join(dir, "cut-100.mp4");
    const config = loadConfig({ storeRoot: dir, allowedRoots: [dir] });

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=256x144:rate=25:duration=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:duration=25",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      src
    ]);

    const hashBefore = await sha256File(src);
    const ranges = Array.from({ length: 100 }, (_, i) => ({
      start: Number((i * 0.24).toFixed(2)),
      end: Number((i * 0.24 + 0.16).toFixed(2))
    }));

    const res = await renderCutSegments({
      sourcePath: src,
      outputPath: out,
      protectedSourcePaths: [src],
      keptRanges: ranges,
      fps: 25,
      sampleRate: 44100,
      channels: 1,
      hasVideo: true,
      hasAudio: true,
      quality: "draft",
      workDir: path.join(dir, "work"),
      config
    });

    expect(res.segments).toHaveLength(100);
    const outFacts = await probeMedia(out);
    const vStream = outFacts.streams.find((s) => s.codecType === "video");
    const aStream = outFacts.streams.find((s) => s.codecType === "audio");
    const avDrift = Math.abs((vStream?.duration ?? 0) - (aStream?.duration ?? 0));
    expect(avDrift).toBeLessThan(0.06);
    expect(await sha256File(src)).toBe(hashBefore);
  });

  it("normalizes and joins heterogeneous clips while reporting conversions", async () => {
    const dir = await makeTempDir();
    const clipA = path.join(dir, "a.mp4");
    const clipB = path.join(dir, "b.webm");
    const joined = path.join(dir, "joined.mp4");
    const config = loadConfig({ storeRoot: dir, allowedRoots: [dir] });

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x240:r=30:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=400:sample_rate=48000:duration=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      clipA
    ]);
    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=640x360:r=24:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=600:sample_rate=44100:duration=1",
      "-c:v",
      "libvpx-vp9",
      "-c:a",
      "libopus",
      clipB
    ]);

    const res = await joinClips({
      inputs: [clipA, clipB],
      outputPath: joined,
      protectedSourcePaths: [clipA, clipB],
      quality: "draft",
      workDir: path.join(dir, "work"),
      config
    });

    expect(res.durationSec).toBeGreaterThan(1.8);
    expect(res.conversions.some((c) => c.file === "b.webm")).toBe(true);
  });

  it("matches full re-encode frame parity with smart render", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "gop.mp4");
    const fullOut = path.join(dir, "full.mp4");
    const smartOut = path.join(dir, "smart.mp4");
    const config = loadConfig({ storeRoot: dir, allowedRoots: [dir] });

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=30:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=350:duration=6",
      "-c:v",
      "libx264",
      "-g",
      "30",
      "-keyint_min",
      "30",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      src
    ]);

    const keptRanges = [
      { start: 0.2, end: 2.8 },
      { start: 3.4, end: 5.8 }
    ];

    await renderCutSegments({
      sourcePath: src,
      outputPath: fullOut,
      protectedSourcePaths: [src],
      keptRanges,
      fps: 30,
      sampleRate: 44100,
      channels: 1,
      hasVideo: true,
      hasAudio: true,
      quality: "draft",
      workDir: path.join(dir, "work-full"),
      config
    });

    const smart = await smartRender({
      sourcePath: src,
      outputPath: smartOut,
      protectedSourcePaths: [src],
      keptRanges,
      fps: 30,
      sampleRate: 44100,
      channels: 1,
      hasVideo: true,
      hasAudio: true,
      quality: "draft",
      workDir: path.join(dir, "work-smart"),
      config
    });

    expect(smart.modeUsed).toBe("smart");
    const parity = await verifySmartRenderParity(smartOut, fullOut);
    expect(parity.parityOk).toBe(true);
  });
});
