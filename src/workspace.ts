import fs from "node:fs/promises";
import path from "node:path";

/**
 * Workspace sandbox guard.
 *
 * Every path a tool touches must resolve inside the workspace root.
 * Checks happen twice: lexically (so `../` traversal is rejected even for
 * paths that do not exist yet) and after symlink resolution (so a symlink
 * inside the workspace cannot point outside it). Secret-looking files and
 * the `.git` directory are denied for both reading and writing.
 */

const SECRET_BASENAMES = new Set([
  ".npmrc",
  ".netrc",
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);

const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".keystore"];

/** True when a basename looks like a secret file that tools must never touch. */
export function isSecretBasename(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  // .env and .env.<anything> are secret, except the documented example file.
  if (lower === ".env") return true;
  if (lower.startsWith(".env.") && lower !== ".env.example") return true;
  if (SECRET_BASENAMES.has(lower)) return true;
  if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return true;
  return SECRET_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export class WorkspaceGuard {
  readonly root: string;
  private realRootPromise: Promise<string> | undefined;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Real (symlink-resolved) workspace root. The root must exist. */
  async realRoot(): Promise<string> {
    this.realRootPromise ??= fs.realpath(this.root).catch(() => {
      throw new Error(`Workspace directory does not exist: ${this.root}`);
    });
    return this.realRootPromise;
  }

  private assertInside(realRoot: string, candidate: string, inputPath: string): void {
    const relative = path.relative(realRoot, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Access denied: "${inputPath}" resolves outside the workspace.`);
    }
    const segments = relative.split(path.sep).filter(Boolean);
    if (segments[0] === ".git") {
      throw new Error(`Access denied: "${inputPath}" is inside the .git directory.`);
    }
  }

  private assertNotSecret(candidate: string, inputPath: string): void {
    if (isSecretBasename(path.basename(candidate))) {
      throw new Error(`Access denied: refusing to access secret file "${inputPath}".`);
    }
  }

  /**
   * Resolve a path that must already exist (reads, listings, command cwd).
   * Follows symlinks and rejects escapes.
   */
  async resolveExisting(inputPath: string): Promise<string> {
    const realRoot = await this.realRoot();
    const candidate = path.resolve(realRoot, inputPath);
    this.assertInside(realRoot, candidate, inputPath);
    this.assertNotSecret(candidate, inputPath);

    const realTarget = await fs.realpath(candidate);
    this.assertInside(realRoot, realTarget, inputPath);
    this.assertNotSecret(realTarget, inputPath);
    return realTarget;
  }

  /**
   * Resolve a path that may not exist yet (writes). The nearest existing
   * ancestor must resolve inside the workspace; if the target itself exists
   * (e.g. a symlink), its real path must also be inside.
   */
  async resolveForWrite(inputPath: string): Promise<string> {
    const realRoot = await this.realRoot();
    const candidate = path.resolve(realRoot, inputPath);
    this.assertInside(realRoot, candidate, inputPath);
    this.assertNotSecret(candidate, inputPath);
    if (candidate === realRoot) {
      throw new Error(`Access denied: "${inputPath}" is the workspace root.`);
    }

    // Walk up to the nearest existing ancestor and check its real path.
    let ancestor = path.dirname(candidate);
    const suffix: string[] = [path.basename(candidate)];
    for (;;) {
      try {
        const realAncestor = await fs.realpath(ancestor);
        this.assertInside(realRoot, realAncestor, inputPath);
        const resolved = path.join(realAncestor, ...suffix);
        this.assertInside(realRoot, resolved, inputPath);
        this.assertNotSecret(resolved, inputPath);
        // If the target itself exists (possibly as a symlink), its real
        // path must be inside too — writing through an escaping symlink
        // would otherwise leave the workspace.
        try {
          const realTarget = await fs.realpath(resolved);
          this.assertInside(realRoot, realTarget, inputPath);
          this.assertNotSecret(realTarget, inputPath);
          return realTarget;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return resolved;
          throw err;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw err;
        suffix.unshift(path.basename(ancestor));
        ancestor = parent;
      }
    }
  }

  /** Workspace-relative display path for a resolved absolute path. */
  async displayPath(absolutePath: string): Promise<string> {
    const realRoot = await this.realRoot();
    const relative = path.relative(realRoot, absolutePath);
    return relative === "" ? "." : relative;
  }
}
