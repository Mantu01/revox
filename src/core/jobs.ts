import { randomUUID } from "node:crypto";
import type { JobRecord } from "../types/index.js";
import { RevoxError } from "./safety.js";

export interface JobContext {
  signal: AbortSignal;
  updateProgress: (progress: number, step: string) => void;
}

export class JobRunner {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runningPromises = new Map<string, Promise<unknown>>();

  enqueue<T>(
    type: string,
    projectId: string | undefined,
    work: (ctx: JobContext) => Promise<T>
  ): JobRecord<T> {
    const id = randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const record: JobRecord<T> = {
      id,
      projectId,
      type,
      status: "queued",
      progress: 0,
      step: "queued",
      createdAt: now,
      updatedAt: now
    };
    const controller = new AbortController();
    this.jobs.set(id, record);
    this.controllers.set(id, controller);

    const ctx: JobContext = {
      signal: controller.signal,
      updateProgress: (progress: number, step: string) => {
        const current = this.jobs.get(id);
        if (!current || current.status === "cancelled") {
          return;
        }
        current.progress = Math.max(0, Math.min(100, Math.round(progress)));
        current.step = step;
        current.updatedAt = new Date().toISOString();
      }
    };

    const runPromise = (async () => {
      record.status = "running";
      record.step = "starting";
      record.updatedAt = new Date().toISOString();
      try {
        const result = await work(ctx);
        if (controller.signal.aborted) {
          record.status = "cancelled";
          record.step = "cancelled";
          record.updatedAt = new Date().toISOString();
          return undefined;
        }
        record.status = "completed";
        record.progress = 100;
        record.step = "completed";
        record.result = result;
        record.updatedAt = new Date().toISOString();
        return result;
      } catch (err) {
        if (controller.signal.aborted || (err instanceof RevoxError && err.code === "JOB_CANCELLED")) {
          record.status = "cancelled";
          record.step = "cancelled";
          record.error = "Job cancelled";
        } else {
          record.status = "failed";
          record.step = "failed";
          record.error = err instanceof Error ? err.message : String(err);
        }
        record.updatedAt = new Date().toISOString();
        return undefined;
      } finally {
        this.controllers.delete(id);
        this.runningPromises.delete(id);
      }
    })();

    this.runningPromises.set(id, runPromise);
    return { ...record };
  }

  get(jobId: string): JobRecord {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new RevoxError("JOB_NOT_FOUND", `Job not found: ${jobId}`, "Check the jobId and call job_status again.");
    }
    return { ...job };
  }

  cancel(jobId: string): JobRecord {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new RevoxError("JOB_NOT_FOUND", `Job not found: ${jobId}`, "Check the jobId before cancelling.");
    }
    const controller = this.controllers.get(jobId);
    if (controller && (job.status === "queued" || job.status === "running")) {
      job.status = "cancelled";
      job.step = "cancelling";
      job.updatedAt = new Date().toISOString();
      controller.abort();
    }
    return { ...job };
  }

  async waitFor<T>(jobId: string): Promise<JobRecord<T>> {
    const pending = this.runningPromises.get(jobId);
    if (pending) {
      await pending;
    }
    return this.get(jobId) as JobRecord<T>;
  }

  list(projectId?: string): JobRecord[] {
    const all = Array.from(this.jobs.values());
    return projectId ? all.filter((item) => item.projectId === projectId) : all;
  }
}
