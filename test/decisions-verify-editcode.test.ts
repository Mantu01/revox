import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { RevoxError } from "../src/core/safety.js";
import { detectCandidates } from "../src/decisions/candidates.js";
import { applyDecisionOperations, computeKeptSegments, resolveEffectiveRemovals } from "../src/decisions/engine.js";
import { verifyDecisions } from "../src/decisions/verify.js";
import { exportEditCodeEDL, importEditCodeEDL } from "../src/integrations/editcode.js";
import type { ProjectRecord, TranscriptData } from "../src/types/index.js";

function sampleTranscript(): TranscriptData {
  return {
    model: "test",
    backend: "custom",
    language: "hinglish",
    createdAt: new Date().toISOString(),
    untranscribedRegions: [],
    sentences: [
      { id: "S1", index: 1, text: "to to aaj hum MCP banayenge.", roman: "to to aaj hum MCP banayenge.", start: 0.5, end: 2.5, confidence: 0.9, wordIds: ["W1", "W2", "W3", "W4", "W5", "W6"] },
      { id: "S2", index: 2, text: "ruko phir se", roman: "ruko phir se", start: 2.8, end: 3.6, confidence: 0.9, wordIds: ["W7", "W8", "W9"] },
      { id: "S3", index: 3, text: "aaj hum MCP server banayenge.", roman: "aaj hum MCP server banayenge.", start: 4.0, end: 6.4, confidence: 0.95, wordIds: ["W10", "W11", "W12", "W13", "W14"] },
      { id: "S4", index: 4, text: "umm", roman: "umm", start: 6.8, end: 7.2, confidence: 0.85, wordIds: ["W15"] },
      { id: "S5", index: 5, text: "ab run karte hain.", roman: "ab run karte hain.", start: 7.6, end: 9.0, confidence: 0.95, wordIds: ["W16", "W17", "W18", "W19"] }
    ],
    words: [
      { id: "W1", text: "to", start: 0.5, end: 0.7, confidence: 0.9, sentenceId: "S1" },
      { id: "W2", text: "to", start: 0.75, end: 0.95, confidence: 0.9, sentenceId: "S1" },
      { id: "W3", text: "aaj", start: 1.0, end: 1.3, confidence: 0.9, sentenceId: "S1" },
      { id: "W4", text: "hum", start: 1.35, end: 1.6, confidence: 0.9, sentenceId: "S1" },
      { id: "W5", text: "MCP", start: 1.65, end: 2.0, confidence: 0.95, sentenceId: "S1" },
      { id: "W6", text: "banayenge.", start: 2.05, end: 2.5, confidence: 0.9, sentenceId: "S1" },
      { id: "W7", text: "ruko", start: 2.8, end: 3.05, confidence: 0.9, sentenceId: "S2" },
      { id: "W8", text: "phir", start: 3.1, end: 3.3, confidence: 0.9, sentenceId: "S2" },
      { id: "W9", text: "se", start: 3.35, end: 3.6, confidence: 0.9, sentenceId: "S2" },
      { id: "W10", text: "aaj", start: 4.0, end: 4.3, confidence: 0.95, sentenceId: "S3" },
      { id: "W11", text: "hum", start: 4.35, end: 4.6, confidence: 0.95, sentenceId: "S3" },
      { id: "W12", text: "MCP", start: 4.65, end: 5.1, confidence: 0.96, sentenceId: "S3" },
      { id: "W13", text: "server", start: 5.15, end: 5.7, confidence: 0.95, sentenceId: "S3" },
      { id: "W14", text: "banayenge.", start: 5.75, end: 6.4, confidence: 0.95, sentenceId: "S3" },
      { id: "W15", text: "umm", start: 6.8, end: 7.2, confidence: 0.85, sentenceId: "S4" },
      { id: "W16", text: "ab", start: 7.6, end: 7.85, confidence: 0.95, sentenceId: "S5" },
      { id: "W17", text: "run", start: 7.9, end: 8.2, confidence: 0.95, sentenceId: "S5" },
      { id: "W18", text: "karte", start: 8.25, end: 8.6, confidence: 0.95, sentenceId: "S5" },
      { id: "W19", text: "hain.", start: 8.65, end: 9.0, confidence: 0.95, sentenceId: "S5" }
    ]
  };
}

describe("candidates, decision engine, verification, and EditCode", () => {
  it("detects stutters, fillers, off-script cues, and grouped retakes", async () => {
    const transcript = sampleTranscript();
    const candidates = await detectCandidates(transcript, { sensitivity: "medium" });

    expect(candidates.items.some((i) => i.type === "stutter")).toBe(true);
    expect(candidates.items.some((i) => i.type === "filler")).toBe(true);
    expect(candidates.items.some((i) => i.type === "off_script")).toBe(true);
    expect(candidates.takeGroups.length).toBeGreaterThanOrEqual(1);
    expect(candidates.takeGroups[0]!.recommendedSentenceId).toBe("S3");
  });

  it("enforces stale versions, locked entries, keep-over-remove, and verification guards", async () => {
    const transcript = sampleTranscript();
    const candidates = await detectCandidates(transcript);
    const config = loadConfig();

    const step1 = applyDecisionOperations({
      current: { version: 0, updatedAt: "", entries: [] },
      expectedVersion: 0,
      operations: [
        { sentenceIds: ["S1"], action: "remove", reasonType: "retake", groupId: candidates.takeGroups[0]?.id },
        { sentenceIds: ["S2"], action: "remove", reasonType: "off_script" },
        { sentenceIds: ["S1"], action: "keep", reasonType: "manual", locked: true }
      ],
      author: "user",
      durationSec: 10,
      transcript,
      candidates
    });

    expect(step1.nextList.version).toBe(1);
    const removals = resolveEffectiveRemovals(step1.nextList.entries);
    expect(removals.some((r) => r.start <= 1.0 && r.end >= 2.0)).toBe(false);

    expect(() =>
      applyDecisionOperations({
        current: step1.nextList,
        expectedVersion: 0,
        operations: [{ sentenceIds: ["S4"], action: "remove" }],
        author: "agent",
        durationSec: 10,
        transcript
      })
    ).toThrow(RevoxError);

    const lockedConflict = applyDecisionOperations({
      current: step1.nextList,
      expectedVersion: 1,
      operations: [{ sentenceIds: ["S1"], action: "remove" }],
      author: "agent",
      durationSec: 10,
      transcript
    });
    expect(lockedConflict.conflicts.length).toBe(1);

    const badVerify = verifyDecisions({
      entries: [
        { id: "x1", start: 0.5, end: 2.5, action: "remove", reasonType: "retake", note: "", confidence: 0.9, author: "agent", locked: false },
        { id: "x2", start: 4.0, end: 6.4, action: "remove", reasonType: "retake", note: "", confidence: 0.9, author: "agent", locked: false }
      ],
      durationSec: 10,
      transcript,
      candidates,
      config
    });
    expect(badVerify.valid).toBe(false);
    expect(badVerify.errors.some((e) => e.includes("lose all of its takes"))).toBe(true);
  });

  it("round-trips EditCode EDL cleanly", () => {
    const project: ProjectRecord = {
      id: "proj-edl",
      name: "edl",
      preset: "natural",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      source: {
        sourcePath: "/tmp/raw.mp4",
        fileName: "raw.mp4",
        extension: ".mp4",
        sizeBytes: 500,
        sha256: "deadbeef",
        formatName: "mp4",
        durationSec: 10,
        hasVideo: true,
        hasAudio: true,
        fps: 30,
        isVfr: false,
        rotation: 0,
        sampleRate: 48000,
        channels: 1,
        streamOffsetSec: 0,
        streams: []
      },
      working: { audioWavPath: "/tmp/a.wav", analysisWavPath: "/tmp/an.wav" },
      decisionVersion: 2
    };

    const decisions = {
      version: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      entries: [
        { id: "d1", start: 2, end: 4, action: "remove" as const, reasonType: "silence", note: "gap", confidence: 0.95, author: "rule" as const, locked: false }
      ]
    };

    const edl = exportEditCodeEDL(project, decisions);
    expect(edl.format).toBe("revox.edl.v1");
    expect(edl.keptRanges).toEqual(computeKeptSegments(10, decisions.entries));

    const reimported = importEditCodeEDL(edl, project, 2);
    expect(reimported.checksumMatched).toBe(true);
    expect(reimported.decisions.version).toBe(3);
    expect(reimported.decisions.entries).toHaveLength(1);
  });
});
