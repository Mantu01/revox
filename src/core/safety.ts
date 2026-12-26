import fs from "node:fs/promises";
import path from "node:path";

export class RevoxError extends Error {
  readonly code: string;
  readonly nextStep: string;

  constructor(code: string, message: string, nextStep: string) {
    super(message);
    this.name = "RevoxError";
    this.code = code;
    this.nextStep = nextStep;
  }
}

export async function assertAllowedPath(
  targetPath: string,
  allowedRoots: string[],
  allowAllPaths = false
): Promise<string> {
  const resolved = path.resolve(targetPath);
  const realTarget = await safeRealpath(resolved);
  if (allowAllPaths) {
    return realTarget;
  }
  for (const root of allowedRoots) {
    const realRoot = await safeRealpath(path.resolve(root));
    if (isInsideRoot(realTarget, realRoot)) {
      return realTarget;
    }
  }
  throw new RevoxError(
    "PATH_OUTSIDE_ALLOWED_ROOTS",
    `Access denied for path outside allowed folders: ${resolved}`,
    "Pass the parent folder in allowedRoots, add it to REVOX_ALLOWED_ROOTS, or set REVOX_ALLOW_ALL=1."
  );
}

export async function assertReadableMedia(
  filePath: string,
  allowedRoots: string[],
  allowAllPaths = false
): Promise<string> {
  const verified = await assertAllowedPath(filePath, allowedRoots, allowAllPaths);
  let stat;
  try {
    stat = await fs.stat(verified);
  } catch {
    throw new RevoxError(
      "FILE_NOT_FOUND",
      `Media file does not exist: ${verified}`,
      "Verify the file path and try importing again."
    );
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new RevoxError(
      "INVALID_MEDIA_FILE",
      `Path is not a non-empty file: ${verified}`,
      "Provide a valid non-empty audio or video file."
    );
  }
  return verified;
}

export function assertNotSourcePath(outputPath: string, sourcePaths: string[]): void {
  const target = normalizeForCompare(path.resolve(outputPath));
  for (const source of sourcePaths) {
    if (target === normalizeForCompare(path.resolve(source))) {
      throw new RevoxError(
        "SOURCE_OVERWRITE_BLOCKED",
        `Refusing to overwrite original source media: ${outputPath}`,
        "Choose a separate output path or export directory."
      );
    }
  }
}

export async function allocateUniquePath(dir: string, baseName: string, extension: string, protectedPaths: string[] = []): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const cleanExt = extension.startsWith(".") ? extension : `.${extension}`;
  const safeBase = sanitizeName(baseName) || "output";
  const protectedSet = new Set(protectedPaths.map((item) => normalizeForCompare(path.resolve(item))));

  for (let index = 1; index < 10000; index += 1) {
    const suffix = index === 1 ? "" : `-${index}`;
    const candidate = path.resolve(dir, `${safeBase}${suffix}${cleanExt}`);
    if (protectedSet.has(normalizeForCompare(candidate))) {
      continue;
    }
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new RevoxError(
    "OUTPUT_PATH_EXHAUSTED",
    `Could not allocate a unique filename in ${dir}`,
    "Clean old exports or choose another baseName."
  );
}

export function sanitizeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^[-_.]+|[-_.]+$/g, "");
}

export function wrapUntrustedTranscript(text: string): string {
  const escaped = text.replace(/<\/transcript_data>/gi, "&lt;/transcript_data&gt;");
  return `<transcript_data>\n${escaped}\n</transcript_data>`;
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) {
      return target;
    }
    const base = path.basename(target);
    return path.join(await safeRealpath(parent), base);
  }
}

function isInsideRoot(target: string, root: string): boolean {
  const normTarget = normalizeForCompare(target);
  const normRoot = normalizeForCompare(root);
  if (normTarget === normRoot) {
    return true;
  }
  const withSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normTarget.startsWith(withSep);
}

function normalizeForCompare(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}
