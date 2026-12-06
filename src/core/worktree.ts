import fs from "node:fs/promises";
import path from "node:path";
import { runCommand } from "./subprocess.js";

export interface GitRepoInfo {
  isGitRepo: boolean;
  root?: string;
  remoteUrl?: string;
  ownerRepo?: string;
  branch?: string;
  headCommit?: string;
  host?: "github" | "cnb" | "gitlab" | "other";
}

export async function inspectGitRepo(cwd: string): Promise<GitRepoInfo> {
  const rootRes = await runCommand("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    timeoutMs: 5000,
  }).catch(() => null);
  if (!rootRes || rootRes.code !== 0) {
    return { isGitRepo: false };
  }

  const [remoteRes, branchRes, headRes] = await Promise.all([
    runCommand("git", ["remote", "get-url", "origin"], { cwd, timeoutMs: 5000 }).catch(() => null),
    runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 5000 }).catch(
      () => null
    ),
    runCommand("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 5000 }).catch(() => null),
  ]);

  const remoteUrl = remoteRes?.code === 0 ? remoteRes.stdout.trim() : undefined;
  const parsed = remoteUrl ? parseRemoteUrl(remoteUrl) : undefined;

  return {
    isGitRepo: true,
    root: rootRes.stdout.trim(),
    remoteUrl,
    ownerRepo: parsed?.ownerRepo,
    host: parsed?.host,
    branch: branchRes?.code === 0 ? branchRes.stdout.trim() : undefined,
    headCommit: headRes?.code === 0 ? headRes.stdout.trim() : undefined,
  };
}

export function parseRemoteUrl(
  remoteUrl: string
): { host: "github" | "cnb" | "gitlab" | "other"; ownerRepo: string } | undefined {
  const cleaned = remoteUrl.trim().replace(/\.git$/, "");
  let hostPart = "";
  let pathPart = "";

  const sshMatch = cleaned.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    hostPart = sshMatch[1].toLowerCase();
    pathPart = sshMatch[2].replace(/^\/+/, "");
  } else {
    try {
      const u = new URL(cleaned);
      hostPart = u.hostname.toLowerCase();
      pathPart = u.pathname.replace(/^\/+/, "");
    } catch {
      return undefined;
    }
  }

  let host: "github" | "cnb" | "gitlab" | "other" = "other";
  if (hostPart.includes("github.com")) host = "github";
  else if (hostPart.includes("cnb.cool")) host = "cnb";
  else if (hostPart.includes("gitlab")) host = "gitlab";

  return { host, ownerRepo: pathPart };
}

export interface HydrationResult {
  hydrated: boolean;
  strategy: "merge" | "cherry-pick" | "patch" | "fetch-only" | "skipped";
  branch?: string;
  diffStat?: string;
  note: string;
}

export function shouldHydrateWorktree(): boolean {
  return (process.env.CLOUD_ACP_HYDRATE_WORKTREE || "true").toLowerCase() !== "false";
}

/**
 * Pulls a remote cloud branch into the local thread's Git Worktree so T3 Code / Orca / Zed
 * can render native Inline Diffs without leaving the editor.
 */
export async function hydrateBranchIntoWorktree(
  cwd: string,
  remoteBranch: string,
  remote = "origin"
): Promise<HydrationResult> {
  if (!shouldHydrateWorktree()) {
    return {
      hydrated: false,
      strategy: "skipped",
      branch: remoteBranch,
      note: "CLOUD_ACP_HYDRATE_WORKTREE=false; skipped local worktree sync.",
    };
  }

  const fetchRes = await runCommand("git", ["fetch", remote, remoteBranch], {
    cwd,
    timeoutMs: 30000,
  });
  if (fetchRes.code !== 0) {
    return {
      hydrated: false,
      strategy: "skipped",
      branch: remoteBranch,
      note: `git fetch ${remote} ${remoteBranch} failed: ${fetchRes.stderr.trim() || "branch not found yet"}`,
    };
  }

  // Check if local worktree is clean before merging into it
  const statusRes = await runCommand("git", ["status", "--porcelain"], {
    cwd,
    timeoutMs: 5000,
  });
  const isDirty = statusRes.code === 0 && statusRes.stdout.trim().length > 0;
  const fetchHead = "FETCH_HEAD";

  if (isDirty) {
    const statRes = await runCommand("git", ["diff", "--stat", `HEAD...${fetchHead}`], {
      cwd,
      timeoutMs: 10000,
    });
    return {
      hydrated: false,
      strategy: "fetch-only",
      branch: remoteBranch,
      diffStat: statRes.stdout.trim(),
      note: `Fetched ${remote}/${remoteBranch} into FETCH_HEAD (local worktree has uncommitted changes; skipped auto-merge).`,
    };
  }

  // Merge without committing (--no-commit --no-ff) so T3 Code inline diff viewer highlights all remote changes cleanly!
  const mergeRes = await runCommand(
    "git",
    ["merge", "--no-commit", "--no-ff", fetchHead],
    { cwd, timeoutMs: 20000 }
  );

  if (mergeRes.code === 0) {
    const statRes = await runCommand("git", ["diff", "--cached", "--stat"], {
      cwd,
      timeoutMs: 10000,
    });
    return {
      hydrated: true,
      strategy: "merge",
      branch: remoteBranch,
      diffStat: statRes.stdout.trim(),
      note: `Hydrated remote branch ${remote}/${remoteBranch} into local worktree (staged as unstaged/staged diff for review).`,
    };
  }

  // Abort failed merge cleanly so we never leave conflict markers behind unexpectedly
  await runCommand("git", ["merge", "--abort"], { cwd, timeoutMs: 5000 }).catch(() => null);
  return {
    hydrated: false,
    strategy: "fetch-only",
    branch: remoteBranch,
    note: `Fetched ${remote}/${remoteBranch}, but auto-merge had conflicts (aborted cleanly). Run \`git merge FETCH_HEAD\` manually to resolve.`,
  };
}

export async function checkRemoteBranchExists(
  cwd: string,
  branch: string,
  remote = "origin"
): Promise<{ exists: boolean; sha?: string }> {
  const res = await runCommand("git", ["ls-remote", "--heads", remote, branch], {
    cwd,
    timeoutMs: 15000,
  }).catch(() => null);
  if (!res || res.code !== 0) return { exists: false };
  const line = res.stdout.trim().split(/\r?\n/)[0];
  if (!line) return { exists: false };
  const sha = line.split(/\s+/)[0];
  return { exists: Boolean(sha), sha };
}

export async function saveArtifactFile(
  cwd: string,
  vendor: string,
  taskId: string,
  filename: string,
  content: Buffer | string
): Promise<string> {
  const safeTask = taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = path.join(cwd, ".t3-artifacts", vendor, safeTask);
  await fs.mkdir(dir, { recursive: true });
  const fullPath = path.join(dir, filename);
  await fs.writeFile(fullPath, content);
  return fullPath;
}
