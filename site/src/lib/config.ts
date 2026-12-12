// Build-time configuration (ADR 0001, ADR 0003). Everything here is resolved once per build.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Walk up from the working directory to the monorepo root (the directory holding policy/ and config/). */
function findRepoRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "config", "project.json")) && existsSync(join(dir, "policy", "quorum.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(start, "..");
    dir = up;
  }
}

export const REPO_ROOT = findRepoRoot(process.cwd());

function fromEnvPath(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

/** Root of the content repo checkout (records). Policy always comes from REPO_ROOT. */
export const CONTENT_ROOT = fromEnvPath(process.env.CONTENT_ROOT, REPO_ROOT);
/** Path to an ApiSnapshot JSON file; empty means "use the empty snapshot". */
export const API_SNAPSHOT = process.env.API_SNAPSHOT ? fromEnvPath(process.env.API_SNAPSHOT, "") : "";

interface ProjectJson {
  contentRepo: string;
  platformRepo: string;
  siteOrigin: string;
  artifactsOrigin: string;
  apiBase: string;
  protocolVersion: string;
  /** Owner's minisign public key for protocol.txt; the API snapshot's value wins when present. */
  minisignPubkey?: string | null;
  /** Name of the sign-in GitHub App a contributor sees on the device-flow approval page (ADR 0019). */
  githubAppName?: string;
  /** Issue form file for eligibility exception requests (ADR 0019). */
  exceptionTemplate?: string;
  /** Invite link of the project's chat group (Telegram), for people to talk. Not a record: findings and reviews live on GitHub. */
  chatUrl?: string;
}

const raw = JSON.parse(readFileSync(join(REPO_ROOT, "config", "project.json"), "utf8")) as ProjectJson;

export const config: ProjectJson = {
  ...raw,
  contentRepo: process.env.CONTENT_REPO || raw.contentRepo,
  platformRepo: process.env.PLATFORM_REPO || raw.platformRepo,
  siteOrigin: (process.env.SITE_ORIGIN || raw.siteOrigin).replace(/\/+$/, ""),
};

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export const repoUrl = (repo = config.contentRepo) => `https://github.com/${repo}`;
/** Link to a file on the content repo's default branch. */
export const blobUrl = (path: string, ref = "main") => `${repoUrl()}/blob/${ref}/${enc(path)}`;
export const historyUrl = (path: string) => `${repoUrl()}/commits/main/${enc(path)}`;
export const githubUser = (login: string) => `https://github.com/${encodeURIComponent(login)}`;
export const discussionSearchUrl = (id: string) => `${repoUrl()}/discussions?discussions_q=${encodeURIComponent(id)}`;

/** GitHub App shown on the device approval page (config/project.json `githubAppName`). */
const appName = config.githubAppName ?? "shrincs-review-login";
export const GITHUB_APP = { name: appName, url: `https://github.com/apps/${encodeURIComponent(appName)}` };
/** New-issue URL for the eligibility exception request form (ADR 0019). */
export const EXCEPTION_ISSUE_URL = `${repoUrl()}/issues/new?template=${encodeURIComponent(config.exceptionTemplate ?? "eligibility-exception.yml")}`;

/** The chat group's invite link, or null when none is configured or it is not an https link. */
export const chatUrl: string | null = typeof config.chatUrl === "string" && config.chatUrl.startsWith("https://") ? config.chatUrl : null;
