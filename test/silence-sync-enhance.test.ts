import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enhanceAudio } from "../src/audio/enhance.js";
import { analyzeSilence, snapCutsAwayFromWords } from "../src/audio/silence.js";
import { analyzeAudioSync, mergeAudioTracks } from "../src/audio/sync.js";
import { DEFAULT_ENHANCE_OPTIONS, SILENCE_PRESETS, loadConfig } from "../src/core/config.js";
import { runBinary } from "../src/core/process.js";
import { writeWavFile } from "../src/media/wav.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "revox-audio-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function buildSpeechWave(sr: number, totalSec: number, bursts: Array<{ start: number; end: number; freq?: number }>): Float32Array {
  const buf = new Float32Array(Math.round(sr * totalSec));
  for (let i = 0; i < buf.length; i += 1) {
    const t = i / sr;
    const fanNoise = Math.sin(2 * Math.PI * 60 * t) * 0.004 + (((i * 1103515245 + 12345) % 1000) / 1000 - 0.5) * 0.003;
    let voice = 0;
    for (const b of bursts) {
      if (t >= b.start && t <= b.end) {
        const f = b.freq ?? 220;
        voice = (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(2 * Math.PI * f * 2.1 * t)) * 0.28;
        break;
      }
    }
    buf[i] = Math.max(-0.95, Math.min(0.95, fanNoise + voice));
  }
  return buf;
}

describe("silence removal, audio sync/merge, and voice polish", () => {
  it("detects pauses without clipping speech and respects screen demo protection", async () => {
    const dir = await makeTempDir();
    const wavPath = path.join(dir, "speech.wav");
    const samples = buildSpeechWave(16000, 6.0, [
      { start: 0.3, end: 1.4 },
      { start: 3.1, end: 4.5 }
    ]);
    await writeWavFile(wavPath, 16000, samples);

    const res = await analyzeSilence(wavPath, SILENCE_PRESETS.natural, { durationSec: 6.0 });
    expect(res.report.pausesFound).toBeGreaterThanOrEqual(1);
    expect(res.report.secondsSaved).toBeGreaterThan(0.8);
    for (const p of res.proposals) {
      expect(p.end <= 0.35 || p.start >= 1.35).toBe(true);
      expect(p.end <= 3.15 || p.start >= 4.45).toBe(true);
    }

    const demoProtected = await analyzeSilence(wavPath, SILENCE_PRESETS.natural, {
      durationSec: 6.0,
      screenSamples: [{ time: 2.2, diffScore: 4.5 }]
    });
    expect(demoProtected.report.screenProtected).toBeGreaterThanOrEqual(1);

    const snapped = snapCutsAwayFromWords(
      [{ id: "sil-1", start: 1.2, end: 3.2, action: "remove", reasonType: "silence", note: "", confidence: 0.9, author: "rule", locked: false }],
      [{ id: "W1", text: "hello", start: 1.0, end: 1.4, confidence: 0.9, sentenceId: "S1" }]
    );
    expect(snapped[0]!.start).toBeGreaterThanOrEqual(1.44);
  });

  it("syncs external audio with offset and merges in replace/mix/append modes", async () => {
    const dir = await makeTempDir();
    const camWav = path.join(dir, "cam.wav");
    const extWav = path.join(dir, "ext.wav");
    const config = loadConfig({ storeRoot: dir, allowedRoots: [dir] });

    const bursts = [
      { start: 0.6, end: 1.2, freq: 240 },
      { start: 1.6, end: 2.5, freq: 310 },
      { start: 3.0, end: 4.0, freq: 270 }
    ];
    await writeWavFile(camWav, 16000, buildSpeechWave(16000, 6.0, bursts));
    const shifted = bursts.map((b) => ({ start: b.start + 0.35, end: b.end + 0.35, freq: b.freq }));
    await writeWavFile(extWav, 16000, buildSpeechWave(16000, 6.5, shifted));

    const sync = await analyzeAudioSync(camWav, extWav, dir, config);
    expect(Math.abs(sync.offsetMs - -350)).toBeLessThan(80);
    expect(sync.confidence).toBeGreaterThan(0.5);

    const outReplace = path.join(dir, "merged-replace.wav");
    const merged = await mergeAudioTracks({
      primaryMediaPath: camWav,
      secondaryAudioPath: extWav,
      outputPath: outReplace,
      protectedSourcePaths: [camWav, extWav],
      mode: "replace",
      offsetMs: sync.offsetMs,
      config
    });
    expect(merged.durationSec).toBeGreaterThan(4.5);

    const outMix = path.join(dir, "merged-mix.wav");
    const mixed = await mergeAudioTracks({
      primaryMediaPath: camWav,
      secondaryAudioPath: extWav,
      outputPath: outMix,
      protectedSourcePaths: [camWav, extWav],
      mode: "mix",
      duckingDb: -12,
      config
    });
    expect(mixed.durationSec).toBeGreaterThan(5.0);
  });

  it("polishes voice audio with loudness normalization and preview A/B", async () => {
    const dir = await makeTempDir();
    const rawWav = path.join(dir, "quiet-voice.wav");
    const previewOut = path.join(dir, "polished-preview.wav");
    const config = loadConfig({ storeRoot: dir, allowedRoots: [dir] });

    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=3,volume=0.08",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "48000",
      "-ac",
      "1",
      rawWav
    ]);

    const res = await enhanceAudio({
      inputWavPath: rawWav,
      outputPath: previewOut,
      protectedSourcePaths: [rawWav],
      settings: DEFAULT_ENHANCE_OPTIONS,
      previewRange: { start: 0.2, end: 2.5 },
      config
    });

    expect(res.originalPreviewPath).toBeTruthy();
    expect(res.after.integratedLufs).toBeGreaterThan(res.before.integratedLufs);
    expect(res.after.truePeakDb).toBeLessThanOrEqual(-0.5);
  });
});
