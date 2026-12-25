import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBinary } from "../src/core/process.js";
import { RevoxService } from "../src/core/service.js";
import { alignAndBuildTranscript } from "../src/speech/aligner.js";
import { toRomanHinglish } from "../src/speech/transliterate.js";
import {
  buildOutputSegmentsFromRemovals,
  buildSubtitleCues,
  correctTranscriptText,
  formatSrt,
  formatVtt,
  projectWordsToOutputTimeline
} from "../src/subtitles/generator.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "revox-sub-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("transliteration, alignment, and SRT/VTT subtitle pipeline", () => {
  it("transliterates Devanagari Hinglish to Roman cleanly", () => {
    const roman = toRomanHinglish("नमस्ते दोस्तों, आज हम MCP server बनाएंगे");
    expect(roman.toLowerCase()).toContain("namaste");
    expect(roman).toContain("MCP server");
  });

  it("applies glossary, suppresses hallucination loops, and preserves timestamps on edit", () => {
    const { words, sentences } = alignAndBuildTranscript({
      rawWords: [
        { text: "aaj", start: 0.2, end: 0.45, confidence: 0.9 },
        { text: "mcp", start: 0.5, end: 0.8, confidence: 0.9 },
        { text: "join", start: 0.9, end: 1.2, confidence: 0.9 },
        { text: "test", start: 1.3, end: 1.5, confidence: 0.8 },
        { text: "test", start: 1.5, end: 1.7, confidence: 0.8 },
        { text: "test", start: 1.7, end: 1.9, confidence: 0.8 },
        { text: "test", start: 1.9, end: 2.1, confidence: 0.8 },
        { text: "test", start: 2.1, end: 2.3, confidence: 0.8 }
      ],
      glossary: ["MCP", "JOIN"]
    });

    expect(words.find((w) => w.id === "W2")?.text).toBe("MCP");
    expect(words.find((w) => w.id === "W3")?.text).toBe("JOIN");
    expect(words.filter((w) => w.text === "test").length).toBe(3);

    const corrected = correctTranscriptText(
      { model: "m", backend: "b", language: "auto", createdAt: "", sentences, words, untranscribedRegions: [] },
      { wordId: "W1", text: "Aaj" }
    );
    expect(corrected.words[0]!.text).toBe("Aaj");
    expect(corrected.words[0]!.start).toBe(0.2);
    expect(corrected.words[0]!.end).toBe(0.45);
  });

  it("projects words to post-cut timeline and builds compliant SRT and VTT", () => {
    const segments = buildOutputSegmentsFromRemovals(10, [{ start: 2, end: 5 }]);
    const words = [
      { id: "W1", text: "Welcome", start: 0.5, end: 1.0, confidence: 0.95, sentenceId: "S1" },
      { id: "W2", text: "friends", start: 1.1, end: 1.6, confidence: 0.95, sentenceId: "S1" },
      { id: "W3", text: "dropped", start: 3.0, end: 3.5, confidence: 0.95, sentenceId: "S2" },
      { id: "W4", text: "आगे", roman: "aage", start: 5.5, end: 6.2, confidence: 0.95, sentenceId: "S3" },
      { id: "W5", text: "बढ़ते हैं।", roman: "badhte hain.", start: 6.3, end: 7.4, confidence: 0.95, sentenceId: "S3" }
    ];

    const projected = projectWordsToOutputTimeline(words, segments);
    expect(projected.some((w) => w.id === "W3")).toBe(false);
    const w4 = projected.find((w) => w.id === "W4")!;
    expect(w4.start).toBeCloseTo(2.5, 2);

    const cuesMixed = buildSubtitleCues(projected, { script: "mixed" });
    const cuesRoman = buildSubtitleCues(projected, { script: "roman" });
    for (const cue of cuesMixed) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      for (const line of cue.lines) {
        expect(line.length).toBeLessThanOrEqual(42);
      }
    }

    const srt = formatSrt(cuesRoman);
    const vtt = formatVtt(cuesMixed);
    expect(srt).toContain("00:00:00,500 -->");
    expect(srt).toContain("aage");
    expect(vtt.startsWith("WEBVTT")).toBe(true);
  });

  it("generates SRT directly from any audio/video file without modifying source", async () => {
    const dir = await makeTempDir();
    const mkv = path.join(dir, "talk.mkv");
    await runBinary("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=320x180:r=24:d=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=280:duration=3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      mkv
    ]);

    const service = new RevoxService({ storeRoot: path.join(dir, ".store"), allowedRoots: [dir] });
    const res = await service.generateSrtDirect(mkv, {
      script: "roman",
      customAdapter: {
        name: "stub",
        async transcribeChunk(_wav, offset) {
          return [
            { text: "Namaste", start: offset + 0.2, end: offset + 0.7, confidence: 0.94 },
            { text: "dosto", start: offset + 0.8, end: offset + 1.4, confidence: 0.95 },
            { text: "Revox", start: offset + 1.5, end: offset + 2.2, confidence: 0.96 }
          ];
        }
      }
    });

    const srtContent = await fs.readFile(res.srtPath, "utf8");
    expect(srtContent).toContain("Namaste dosto Revox");
    expect(res.srtPath).not.toBe(mkv);
  });
});
