import { isAbsolute, relative, resolve, sep } from "node:path";
import { mayMeanAnother } from "./real-place";

/**
 * Paths an unattended run (--yes, the "edits" approval policy) must never write on its own:
 * git internals, CI/workflow definitions, package manifests and lockfiles. A change there
 * can run code later on a machine we do not control (a workflow, an install script), so a
 * human always sees it first.
 */
const PROTECTED_DIRS = [".git", ".github", ".circleci", ".buildkite", ".husky", ".gitlab", ".vscode", ".devcontainer", ".braavo", ".claude", ".cursor"];
const PROTECTED_FILES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb", ".npmrc", ".yarnrc", ".yarnrc.yml",
  ".gitlab-ci.yml", ".gitlab-ci.yaml", ".travis.yml", "azure-pipelines.yml", "bitbucket-pipelines.yml", "appveyor.yml", ".appveyor.yml", "Jenkinsfile", "cloudbuild.yaml", "cloudbuild.yml", "netlify.toml", "vercel.json",
  ".gitattributes", ".gitmodules", ".pnpmfile.cjs", ".envrc", ".pre-commit-config.yaml", ".pre-commit-config.yml",
  ".mcp.json", // agent/tool config can launch processes
]);

/** True when `rel` (relative to the project root, any case on case-insensitive disks) is protected. On Windows also a name that may be another one of such a file. */
export function isProtectedPath(rel: string, windows = sep === "\\"): boolean {
  const parts = rel.split(/[\\/]+/).filter(p => p && p !== ".").map(p => p.toLowerCase());
  if (windows && parts.some(mayMeanAnother)) return true;
  if (parts.some(p => PROTECTED_DIRS.includes(p))) return true;
  const last = parts[parts.length - 1];
  return Boolean(last) && [...PROTECTED_FILES].some(f => f.toLowerCase() === last);
}

/** Same check for a path that may be absolute; anything outside the root counts as protected-by-default elsewhere. */
export function isProtectedIn(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(root, p));
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || rel.split(sep).includes("..")) return false;
  return isProtectedPath(rel);
}
