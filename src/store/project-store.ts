import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CandidatesData,
  DecisionList,
  ProjectRecord,
  SpeechRegion,
  TranscriptData
} from "../types/index.js";
import { stableHash } from "../core/hash.js";
import { RevoxError, sanitizeName } from "../core/safety.js";

export class ProjectStore {
  readonly storeRoot: string;

  constructor(storeRoot: string) {
    this.storeRoot = path.resolve(storeRoot);
  }

  projectDir(projectId: string): string {
    return path.join(this.storeRoot, sanitizeName(projectId));
  }

  async createLayout(name: string): Promise<{ projectId: string; dirs: Record<string, string> }> {
    const base = sanitizeName(name) || "project";
    const projectId = `${base}-${randomUUID().slice(0, 8)}`;
    const root = this.projectDir(projectId);
    const dirs = {
      root,
      working: path.join(root, "working"),
      analysis: path.join(root, "analysis"),
      decisions: path.join(root, "decisions"),
      history: path.join(root, "decisions", "history"),
      cache: path.join(root, "cache"),
      exports: path.join(root, "exports")
    };
    await Promise.all(Object.values(dirs).map((dir) => fs.mkdir(dir, { recursive: true })));
    return { projectId, dirs };
  }

  async saveProject(project: ProjectRecord): Promise<void> {
    await this.writeJson(path.join(this.projectDir(project.id), "project.json"), project);
  }

  async loadProject(projectId: string): Promise<ProjectRecord> {
    try {
      return await this.readJson<ProjectRecord>(path.join(this.projectDir(projectId), "project.json"));
    } catch {
      throw new RevoxError(
        "PROJECT_NOT_FOUND",
        `Project not found: ${projectId}`,
        "Create a project first with project_create or verify the projectId."
      );
    }
  }

  async listProjects(): Promise<ProjectRecord[]> {
    try {
      const entries = await fs.readdir(this.storeRoot, { withFileTypes: true });
      const items: ProjectRecord[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        try {
          items.push(await this.loadProject(entry.name));
        } catch {
        }
      }
      return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }

  async saveSpeechMap(projectId: string, regions: SpeechRegion[]): Promise<void> {
    await this.writeJson(path.join(this.projectDir(projectId), "analysis", "speech-map.json"), regions);
  }

  async loadSpeechMap(projectId: string): Promise<SpeechRegion[] | undefined> {
    return this.readOptionalJson<SpeechRegion[]>(path.join(this.projectDir(projectId), "analysis", "speech-map.json"));
  }

  async saveTranscript(projectId: string, transcript: TranscriptData): Promise<void> {
    await this.writeJson(path.join(this.projectDir(projectId), "analysis", "transcript.json"), transcript);
  }

  async loadTranscript(projectId: string): Promise<TranscriptData | undefined> {
    return this.readOptionalJson<TranscriptData>(path.join(this.projectDir(projectId), "analysis", "transcript.json"));
  }

  async saveCandidates(projectId: string, candidates: CandidatesData): Promise<void> {
    await this.writeJson(path.join(this.projectDir(projectId), "analysis", "candidates.json"), candidates);
  }

  async loadCandidates(projectId: string): Promise<CandidatesData | undefined> {
    return this.readOptionalJson<CandidatesData>(path.join(this.projectDir(projectId), "analysis", "candidates.json"));
  }

  async saveDecisions(projectId: string, list: DecisionList): Promise<void> {
    const dir = path.join(this.projectDir(projectId), "decisions");
    const historyFile = path.join(dir, "history", `v${String(list.version).padStart(4, "0")}.json`);
    await this.writeJson(path.join(dir, "current.json"), list);
    await this.writeJson(historyFile, list);
    const project = await this.loadProject(projectId);
    project.decisionVersion = list.version;
    project.updatedAt = list.updatedAt;
    await this.saveProject(project);
  }

  async loadDecisions(projectId: string): Promise<DecisionList> {
    const current = await this.readOptionalJson<DecisionList>(
      path.join(this.projectDir(projectId), "decisions", "current.json")
    );
    return current ?? { version: 0, updatedAt: new Date().toISOString(), entries: [] };
  }

  async loadDecisionVersion(projectId: string, version: number): Promise<DecisionList> {
    const historyFile = path.join(
      this.projectDir(projectId),
      "decisions",
      "history",
      `v${String(version).padStart(4, "0")}.json`
    );
    try {
      return await this.readJson<DecisionList>(historyFile);
    } catch {
      throw new RevoxError(
        "DECISION_VERSION_NOT_FOUND",
        `Decision version ${version} not found for project ${projectId}`,
        "Use a valid historical version number."
      );
    }
  }

  async readStepCache<T>(projectId: string, stepName: string, keyInput: unknown): Promise<T | undefined> {
    const key = stableHash(keyInput);
    return this.readOptionalJson<T>(path.join(this.projectDir(projectId), "cache", `${stepName}-${key}.json`));
  }

  async writeStepCache<T>(projectId: string, stepName: string, keyInput: unknown, data: T): Promise<void> {
    const key = stableHash(keyInput);
    await this.writeJson(path.join(this.projectDir(projectId), "cache", `${stepName}-${key}.json`), data);
  }

  exportsDir(projectId: string): string {
    return path.join(this.projectDir(projectId), "exports");
  }

  workingDir(projectId: string): string {
    return path.join(this.projectDir(projectId), "working");
  }

  private async writeJson(filePath: string, data: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
  }

  private async readJson<T>(filePath: string): Promise<T> {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  }

  private async readOptionalJson<T>(filePath: string): Promise<T | undefined> {
    try {
      return await this.readJson<T>(filePath);
    } catch {
      return undefined;
    }
  }
}
