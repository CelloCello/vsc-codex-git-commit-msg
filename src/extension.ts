import * as vscode from "vscode";
declare const require: (id: string) => unknown;
declare const AbortController: {
  new (): AbortControllerLike;
};
declare function setTimeout(handler: () => void, timeout: number): number;
declare function clearTimeout(timeoutId: number | undefined): void;

type AbortSignalLike = {
  readonly aborted: boolean;
  addEventListener: (type: "abort", listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener: (type: "abort", listener: () => void) => void;
};

type AbortControllerLike = {
  readonly signal: AbortSignalLike;
  abort: () => void;
};

type ExecOptions = {
  cwd: string;
  encoding: "utf8";
  timeout: number;
  maxBuffer: number;
  env?: Record<string, string | undefined>;
};

type CommandOptions = ExecOptions & {
  signal?: AbortSignalLike;
};

type ExecError = Error & {
  code?: number | string;
};

type ExecChildProcess = {
  kill: (signal?: string) => boolean;
};

type StreamLike = {
  setEncoding?: (encoding: "utf8") => void;
  on: (event: "data", listener: (chunk: unknown) => void) => void;
};

type SpawnChildProcess = ExecChildProcess & {
  stdout?: StreamLike;
  stderr?: StreamLike;
  on: {
    (event: "error", listener: (error: Error) => void): void;
    (event: "close", listener: (code: number | null, signal: string | null) => void): void;
  };
};

type SpawnFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    stdio?: ["ignore", "pipe", "pipe"];
  }
) => SpawnChildProcess;

type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => ExecChildProcess;

type DiffMode = "stagedOnly" | "stagedAndUnstaged";
type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
type GenerationKind = "commitMessage" | "prSummary";

type GenerationSettings = {
  model: string;
  reasoningEffort: ReasoningEffort;
};

type ExtensionSettings = {
  diffMode: DiffMode;
  generationTimeoutSeconds: number;
  commitMessage: GenerationSettings;
  prSummary: GenerationSettings;
};

type GenerationSession = {
  kind: GenerationKind;
  abortController: AbortControllerLike;
  startedAt: number;
  cancelCommandId: string;
};

type GitRepository = {
  rootUri: vscode.Uri;
  inputBox: { value: string };
};

type BranchDiffContext = {
  currentBranch: string;
  remote: string;
  baseBranch: string;
  baseRef: string;
  mergeBase: string;
  diff: string;
  changedFiles: string[];
  commits: string[];
};

const execFile = (require("child_process") as { execFile: ExecFileFn }).execFile;
const spawn = (require("child_process") as { spawn: SpawnFn }).spawn;
const fs = require("fs") as {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  unlinkSync: (path: string) => void;
};
const path = require("path") as { join: (...paths: string[]) => string };
const configurationSection = "codexgit";
const defaultDiffMode = "stagedOnly";
const defaultReasoningEffort = "medium";
const defaultGenerationTimeoutSeconds = 120;
const minimumGenerationTimeoutSeconds = 5;
const maxCommitBodyLines = 7;
const maxContextChars = 12000;
const isGeneratingContextKey = "codexgit.isGenerating";
const generatingCommitContextKey = "codexgit.isGeneratingCommitMessage";
const generatingPrSummaryContextKey = "codexgit.isGeneratingPrSummary";
const commitSubjectPattern = /^(feat|fix|refactor|perf|docs|test|build|ci|chore|style)(\([^)]+\))?:\s+\S/;

class CommandAbortedError extends Error {
  constructor() {
    super("Command aborted.");
    this.name = "CommandAbortedError";
  }
}

class CommandTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Command timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`);
    this.name = "CommandTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function normalizeGenerationTimeoutSeconds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return defaultGenerationTimeoutSeconds;
  }

  return Math.max(minimumGenerationTimeoutSeconds, Math.floor(value));
}

function isCommandNotFoundError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as ExecError).code === "ENOENT";
}

function isCommandAbortedError(error: unknown): error is CommandAbortedError {
  return error instanceof CommandAbortedError;
}

function isCommandTimeoutError(error: unknown): error is CommandTimeoutError {
  return error instanceof CommandTimeoutError;
}

function getGenerationLabel(kind: GenerationKind): string {
  return kind === "commitMessage" ? "Commit message" : "PR summary";
}

function getGenerationLogPrefix(kind: GenerationKind): string {
  return kind === "commitMessage" ? "commit-message" : "pr-summary";
}

function getCancelCommandId(kind: GenerationKind): string {
  return kind === "commitMessage"
    ? "codexgit.generateCommitMessageProcessing"
    : "codexgit.generatePrSummaryProcessing";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function terminateProcess(child: ExecChildProcess): void {
  child.kill("SIGTERM");
  setTimeout(() => {
    child.kill("SIGKILL");
  }, 1000);
}

function appendChunk(
  chunk: unknown,
  state: {
    pending: string;
    tail: string;
  },
  onLine?: (line: string) => void
): void {
  const text = typeof chunk === "string" ? chunk : String(chunk);
  if (!text) {
    return;
  }

  const normalized = `${state.pending}${text.replace(/\r\n?/g, "\n")}`;
  const lines = normalized.split("\n");
  state.pending = lines.pop() ?? "";

  for (const line of lines) {
    const trimmedLine = line.trimEnd();
    if (trimmedLine) {
      onLine?.(trimmedLine);
    }
  }

  state.tail = `${state.tail}${text}`.slice(-8000);
}

async function runStreamingCommand(
  file: string,
  args: readonly string[],
  options: CommandOptions
): Promise<{ stdout: string; stderr: string }> {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let settled = false;
    let timeoutHandle: number | undefined;
    const stdoutState = { pending: "", tail: "" };
    const stderrState = { pending: "", tail: "" };
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cleanup = (): void => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }

      options.signal?.removeEventListener("abort", abortListener);
    };
    const abortListener = (): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      terminateProcess(child);
      reject(new CommandAbortedError());
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      reject(error);
    };

    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: unknown) => appendChunk(chunk, stdoutState));
    child.stderr?.on("data", (chunk: unknown) => appendChunk(chunk, stderrState));
    child.on("error", (error: Error) => {
      fail(error);
    });
    child.on("close", (code: number | null, signal: string | null) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();

      if (code === 0) {
        resolve({
          stdout: `${stdoutState.tail}${stdoutState.pending}`.trim(),
          stderr: `${stderrState.tail}${stderrState.pending}`.trim(),
        });
        return;
      }

      const exitDescription = signal
        ? `Command exited with signal ${signal}.`
        : `Command exited with code ${code ?? "unknown"}.`;
      const stderrOutput = `${stderrState.tail}${stderrState.pending}`.trim();
      const stdoutOutput = `${stdoutState.tail}${stdoutState.pending}`.trim();
      const detail = stderrOutput || stdoutOutput;
      fail(new Error(detail ? `${exitDescription} ${detail}` : exitDescription));
    });

    if (options.signal?.aborted) {
      abortListener();
      return;
    }

    options.signal?.addEventListener("abort", abortListener, { once: true });
    timeoutHandle = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      terminateProcess(child);
      reject(new CommandTimeoutError(options.timeout));
    }, options.timeout);
  });
}

async function runCommand(file: string, args: readonly string[], options: CommandOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let timeoutHandle: number | undefined;
    const abortListener = (): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      terminateProcess(child);
      reject(new CommandAbortedError());
    };
    const cleanup = (): void => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }

      options.signal?.removeEventListener("abort", abortListener);
    };
    const child = execFile(file, args, {
      cwd: options.cwd,
      encoding: options.encoding,
      timeout: 0,
      maxBuffer: options.maxBuffer,
      env: options.env,
    }, (error, stdout, stderr) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();

      if (error) {
        const stderrOutput = stderr.trim();
        if (stderrOutput && !error.message.includes(stderrOutput)) {
          error.message = `${error.message}: ${stderrOutput}`;
        }
        reject(error);
        return;
      }

      resolve(stdout.trim());
    });

    if (options.signal?.aborted) {
      abortListener();
      return;
    }

    options.signal?.addEventListener("abort", abortListener, { once: true });
    timeoutHandle = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      terminateProcess(child);
      reject(new CommandTimeoutError(options.timeout));
    }, options.timeout);
  });
}

function gitCommandOptions(
  cwd: string,
  overrides?: Partial<Pick<ExecOptions, "timeout" | "maxBuffer">>
): ExecOptions {
  return {
    cwd,
    encoding: "utf8",
    timeout: overrides?.timeout ?? 15000,
    maxBuffer: overrides?.maxBuffer ?? 4 * 1024 * 1024,
  };
}

async function runGit(
  cwd: string,
  args: readonly string[],
  overrides?: Partial<Pick<ExecOptions, "timeout" | "maxBuffer">>
): Promise<string> {
  return runCommand("git", args, gitCommandOptions(cwd, overrides));
}

async function tryRunGit(
  cwd: string,
  args: readonly string[],
  overrides?: Partial<Pick<ExecOptions, "timeout" | "maxBuffer">>
): Promise<string | undefined> {
  try {
    return await runGit(cwd, args, overrides);
  } catch {
    return undefined;
  }
}

async function gitRefExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

function normalizeDiffMode(value: string | undefined): DiffMode {
  return value === "stagedAndUnstaged" ? value : defaultDiffMode;
}

function normalizeReasoningEffort(value: string | undefined): ReasoningEffort {
  switch (value) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return value;
    default:
      return defaultReasoningEffort;
  }
}

function getGenerationSettings(
  config: vscode.WorkspaceConfiguration,
  settingsKey: "commitMessage" | "prSummary"
): GenerationSettings {
  const model = config.get<string>(`${settingsKey}.model`)?.trim() ?? "";
  const reasoningEffort = normalizeReasoningEffort(config.get<string>(`${settingsKey}.reasoningEffort`));

  return {
    model,
    reasoningEffort,
  };
}

function getExtensionSettings(): ExtensionSettings {
  const config = vscode.workspace.getConfiguration(configurationSection);

  return {
    diffMode: normalizeDiffMode(config.get<string>("diffMode")),
    generationTimeoutSeconds: normalizeGenerationTimeoutSeconds(config.get<number>("generationTimeoutSeconds")),
    commitMessage: getGenerationSettings(config, "commitMessage"),
    prSummary: getGenerationSettings(config, "prSummary"),
  };
}

function stripOuterCodeFence(rawText: string): string {
  const text = rawText.replace(/\r\n?/g, "\n").trim();
  const fencedMatch = text.match(/^```[\w-]*\n([\s\S]*?)\n```$/);
  return fencedMatch ? fencedMatch[1].trim() : text;
}

function clipText(text: string, maxChars: number): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n[context truncated]`
    : text;
}

function normalizeCommitMessage(rawMessage: string): string {
  const message = stripOuterCodeFence(rawMessage);

  if (!message) {
    return "";
  }

  const lines = message.split("\n").map((line: string) => line.trimEnd());
  const subjectIndex = lines.findIndex((line: string) => commitSubjectPattern.test(line.trim()));
  const resolvedSubjectIndex = subjectIndex >= 0 ? subjectIndex : lines.findIndex((line: string) => line.trim().length > 0);

  if (resolvedSubjectIndex < 0) {
    return "";
  }

  const subject = lines[resolvedSubjectIndex].trim();
  const bodyLines = lines
    .slice(resolvedSubjectIndex + 1)
    .map((line: string) => line.trim())
    .filter((line: string) => line.length > 0)
    .map((line: string) => line.replace(/^[-*+]\s+/, "").trim())
    .filter((line: string) => line.length > 0)
    .slice(0, maxCommitBodyLines)
    .map((line: string) => `- ${line}`);

  return bodyLines.length > 0
    ? `${subject}\n\n${bodyLines.join("\n")}`
    : subject;
}

function normalizeSentence(text: string): string {
  const trimmed = text.trim().replace(/^[-*+]\s+/, "").replace(/\s+/g, " ");

  if (!trimmed) {
    return "";
  }

  const withoutTrailingPunctuation = trimmed.replace(/[.;:,]+$/, "");
  return `${withoutTrailingPunctuation.charAt(0).toUpperCase()}${withoutTrailingPunctuation.slice(1)}.`;
}

function buildSummaryOverviewFromBody(
  summaryBody: string,
  branchContext: BranchDiffContext
): string {
  const bulletLines = summaryBody
    .split("\n")
    .map((line: string) => line.trim())
    .filter((line: string) => /^[-*+]\s+/.test(line))
    .map((line: string) => line.replace(/^[-*+]\s+/, "").trim())
    .filter((line: string) => line.length > 0);
  const primaryChange = bulletLines.length > 0 ? normalizeSentence(bulletLines[0]) : "";

  if (primaryChange) {
    return primaryChange;
  }

  return buildSummaryOverview(branchContext);
}

function ensureSummaryOverview(
  summaryBody: string,
  branchContext: BranchDiffContext
): string {
  const trimmedBody = summaryBody.trim();
  const overview = buildSummaryOverviewFromBody(trimmedBody, branchContext);

  if (!trimmedBody) {
    return overview;
  }

  const firstContentLine = trimmedBody
    .split("\n")
    .map((line: string) => line.trim())
    .find((line: string) => line.length > 0);

  if (!firstContentLine || /^[-*+]\s+/.test(firstContentLine)) {
    return `${overview}\n\n${trimmedBody}`;
  }

  return trimmedBody;
}

function normalizePrSummary(rawSummary: string, branchContext: BranchDiffContext, branchPurpose: string): string {
  const summary = stripOuterCodeFence(rawSummary);

  if (!summary) {
    return "";
  }

  const normalized = summary
    .split("\n")
    .map((line: string) => line.trimEnd())
    .join("\n")
    .trim();

  if (/^##\s+Summary\b/m.test(normalized) && /^##\s+Testing\b/m.test(normalized)) {
    const sections = normalized.split(/^##\s+/m);
    const parsedSections = sections
      .map((section: string) => section.trim())
      .filter((section: string) => section.length > 0)
      .map((section: string) => {
        const [headingLine, ...bodyLines] = section.split("\n");
        return {
          heading: `## ${headingLine.trim()}`,
          body: bodyLines.join("\n").trim(),
        };
      });
    const summarySection = parsedSections.find((section) => section.heading === "## Summary");
    const testingSection = parsedSections.find((section) => section.heading === "## Testing");
    const notesSection = parsedSections.find((section) => section.heading === "## Notes");

    if (summarySection && testingSection) {
      const resolvedSummaryBody = ensureSummaryOverview(summarySection.body, branchContext);
      const sanitizedSections = [
        summarySection.heading,
        resolvedSummaryBody,
        "",
        testingSection.heading,
        testingSection.body || "- Not run",
      ];

      if (notesSection?.body) {
        sanitizedSections.push("", notesSection.heading, notesSection.body);
      }

      return sanitizedSections.join("\n");
    }
  }

  const bullets = normalized
    .split("\n")
    .map((line: string) => line.trim())
    .filter((line: string) => line.length > 0)
    .map((line: string) => line.replace(/^[-*+]\s+/, "").trim())
    .filter((line: string) => line.length > 0)
    .slice(0, 8)
    .map((line: string) => `- ${line}`);

  if (bullets.length === 0) {
    return "";
  }

  const summaryOverview = buildSummaryOverviewFromBody(normalized, branchContext);

  return [
    "## Summary",
    summaryOverview,
    "",
    ...bullets,
    "",
    "## Testing",
    "- Not run",
  ].join("\n");
}

async function getRepositoryFromContext(contextArg?: unknown): Promise<GitRepository | undefined> {
  if (
    contextArg &&
    typeof contextArg === "object" &&
    "inputBox" in contextArg &&
    "rootUri" in contextArg
  ) {
    return contextArg as GitRepository;
  }

  const gitExtension = vscode.extensions.getExtension("vscode.git");
  if (!gitExtension) {
    return undefined;
  }

  const gitApi = gitExtension.isActive
    ? gitExtension.exports.getAPI(1)
    : gitExtension.activate().then((ext: { getAPI: (version: number) => { repositories: GitRepository[] } }) => ext.getAPI(1));

  const api = await Promise.resolve(gitApi);
  return api.repositories[0];
}

async function getGitDiffContext(cwd: string, diffMode: DiffMode): Promise<string> {
  let stagedDiff = "";
  let unstagedDiff = "";

  try {
    stagedDiff = await runGit(cwd, ["diff", "--cached", "--no-color"]);
  } catch {
    // Ignore and continue.
  }

  if (diffMode === "stagedAndUnstaged") {
    try {
      unstagedDiff = await runGit(cwd, ["diff", "--no-color"]);
    } catch {
      // Ignore and continue.
    }
  }

  const sections: string[] = [];
  if (stagedDiff) {
    sections.push(`Staged diff:\n${stagedDiff}`);
  }
  if (unstagedDiff) {
    sections.push(`Unstaged diff:\n${unstagedDiff}`);
  }

  return sections.length > 0 ? sections.join("\n\n") : "No git diff available.";
}

async function resolveCodexCandidates(cwd: string): Promise<string[]> {
  const candidates = ["codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"];

  try {
    const resolved = await runCommand("zsh", ["-lc", "command -v codex || true"], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });

    if (resolved) {
      candidates.unshift(resolved.split("\n")[0].trim());
    }
  } catch {
    // Fall back to static candidate paths.
  }

  return Array.from(new Set(candidates.filter((candidate: string) => candidate.length > 0)));
}

async function getGitDir(cwd: string): Promise<string> {
  return runGit(cwd, ["rev-parse", "--absolute-git-dir"], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });
}

async function runCodexPrompt(
  cwd: string,
  prompt: string,
  outputPrefix: string,
  generationSettings: GenerationSettings,
  options: {
    signal: AbortSignalLike;
    timeoutMs: number;
    onLogLine?: (line: string) => void;
  }
): Promise<string> {
  const codexCandidates = await resolveCodexCandidates(cwd);
  const gitDir = await getGitDir(cwd);
  const outputFile = path.join(gitDir, `.${outputPrefix}-${Date.now()}.txt`);

  for (const codexPath of codexCandidates) {
    try {
      const codexArgs = [
        "-a",
        "never",
        "exec",
        "--ephemeral",
        "--disable",
        "plugins",
        "--disable",
        "shell_snapshot",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--color",
        "never",
        "-C",
        cwd,
        "--output-last-message",
        outputFile,
      ];

      if (generationSettings.model) {
        codexArgs.push("--model", generationSettings.model);
      }

      codexArgs.push("-c", `model_reasoning_effort="${generationSettings.reasoningEffort}"`, prompt);

      options.onLogLine?.(`Running ${codexPath} ${codexArgs.slice(0, -1).join(" ")} <prompt>`);
      await runStreamingCommand(codexPath, codexArgs, {
        cwd,
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        signal: options.signal,
      });
      options.onLogLine?.("Codex completed successfully.");

      if (!fs.existsSync(outputFile)) {
        options.onLogLine?.("Codex finished without writing an output file.");
        continue;
      }

      return fs.readFileSync(outputFile, "utf8");
    } catch (error) {
      if (isCommandNotFoundError(error)) {
        continue;
      }

      throw error;
    } finally {
      if (fs.existsSync(outputFile)) {
        try {
          fs.unlinkSync(outputFile);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  return "";
}

async function generateCommitMessage(
  cwd: string,
  session: GenerationSession,
  generationTimeoutSeconds: number,
  onLogLine?: (line: string) => void
): Promise<string> {
  const settings = getExtensionSettings();
  const gitDiff = await getGitDiffContext(cwd, settings.diffMode);
  const rawMessage = await runCodexPrompt(
    cwd,
    buildCommitPrompt(gitDiff),
    "aibar-commit-message",
    settings.commitMessage,
    {
      signal: session.abortController.signal,
      timeoutMs: generationTimeoutSeconds * 1000,
      onLogLine,
    }
  );
  const message = normalizeCommitMessage(rawMessage);

  if (message) {
    return message;
  }

  return buildCommitFallback(await getChangedFilesFromStatus(cwd));
}

async function resolveCurrentBranch(cwd: string): Promise<string> {
  const branch = await runGit(cwd, ["branch", "--show-current"], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });

  if (!branch) {
    throw new Error("Cannot generate a PR summary from a detached HEAD.");
  }

  return branch;
}

async function resolveRemote(cwd: string): Promise<string> {
  const upstream = await tryRunGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });

  if (upstream && upstream.includes("/")) {
    return upstream.split("/")[0].trim();
  }

  const remotes = (await tryRunGit(cwd, ["remote"], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  })) ?? "";
  const remoteList = remotes
    .split("\n")
    .map((remote: string) => remote.trim())
    .filter((remote: string) => remote.length > 0);

  if (remoteList.includes("origin")) {
    return "origin";
  }

  if (remoteList.length > 0) {
    return remoteList[0];
  }

  throw new Error("Unable to detect a git remote for PR summary generation.");
}

async function resolveBaseBranch(cwd: string, remote: string): Promise<{ baseBranch: string; baseRef: string }> {
  const remoteHead = await tryRunGit(cwd, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });

  if (remoteHead && remoteHead.startsWith(`${remote}/`)) {
    const baseBranch = remoteHead.slice(remote.length + 1).trim();
    if (baseBranch) {
      return {
        baseBranch,
        baseRef: `refs/remotes/${remote}/${baseBranch}`,
      };
    }
  }

  const branchCandidates = ["main", "master", "develop"];
  for (const candidate of branchCandidates) {
    const remoteRef = `refs/remotes/${remote}/${candidate}`;
    if (await gitRefExists(cwd, remoteRef)) {
      return { baseBranch: candidate, baseRef: remoteRef };
    }

    const localRef = `refs/heads/${candidate}`;
    if (await gitRefExists(cwd, localRef)) {
      return { baseBranch: candidate, baseRef: localRef };
    }
  }

  throw new Error(`Unable to detect a base branch for remote "${remote}".`);
}

async function resolveBranchDiffContext(cwd: string): Promise<BranchDiffContext> {
  const currentBranch = await resolveCurrentBranch(cwd);
  const remote = await resolveRemote(cwd);
  const { baseBranch, baseRef } = await resolveBaseBranch(cwd, remote);
  const mergeBase = await runGit(cwd, ["merge-base", baseRef, "HEAD"], {
    timeout: 10000,
    maxBuffer: 64 * 1024,
  });
  const diff = (await tryRunGit(cwd, ["diff", "--no-color", `${mergeBase}..HEAD`])) ?? "";
  const changedFilesOutput = (await tryRunGit(cwd, ["diff", "--name-only", `${mergeBase}..HEAD`], {
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  })) ?? "";
  const commitsOutput = (await tryRunGit(cwd, ["log", "--format=%h %s", `${mergeBase}..HEAD`], {
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  })) ?? "";

  return {
    currentBranch,
    remote,
    baseBranch,
    baseRef,
    mergeBase,
    diff,
    changedFiles: changedFilesOutput
      .split("\n")
      .map((file: string) => file.trim())
      .filter((file: string) => file.length > 0),
    commits: commitsOutput
      .split("\n")
      .map((commit: string) => commit.trim())
      .filter((commit: string) => commit.length > 0),
  };
}

function buildPrSummaryFallback(branchContext: BranchDiffContext, branchPurpose: string): string {
  const summaryOverview = buildSummaryOverview(branchContext);
  const summaryLines: string[] = [
    `- Summarize \`${branchContext.currentBranch}\` relative to \`${branchContext.baseBranch}\`.`,
  ];

  if (branchContext.changedFiles.length > 0) {
    summaryLines.push(
      ...branchContext.changedFiles.slice(0, 12).map((file: string) => `- Changed file: \`${file}\``)
    );
    if (branchContext.changedFiles.length > 12) {
      summaryLines.push(`- Additional changed files: ${branchContext.changedFiles.length - 12}`);
    }
  } else {
    summaryLines.push("- No committed file changes detected.");
  }

  return [
    "## Summary",
    summaryOverview,
    "",
    ...summaryLines,
    "",
    "## Testing",
    "- Not run",
    "",
    "## Notes",
    `- Base ref: \`${branchContext.baseRef}\``,
  ].join("\n");
}

function buildNoChangesPrSummary(branchContext: BranchDiffContext, branchPurpose: string): string {
  const summaryOverview = buildSummaryOverview(branchContext);
  const summaryLines = [
    `- No committed branch changes found between \`${branchContext.currentBranch}\` and \`${branchContext.baseBranch}\`.`,
  ];

  return [
    "## Summary",
    summaryOverview,
    "",
    ...summaryLines,
    "",
    "## Testing",
    "- Not run",
  ].join("\n");
}

async function openMarkdownDocument(content: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: "markdown",
    content,
  });

  await vscode.window.showTextDocument(document, { preview: false });
}

async function promptForBranchPurpose(): Promise<string | undefined> {
  return vscode.window.showInputBox({
    title: "Generate PR Summary",
    prompt: "Optionally describe the main purpose of this branch",
    placeHolder: "Example: add PR summary generation to the VS Code extension",
    ignoreFocusOut: true,
  });
}

async function generatePrSummary(
  cwd: string,
  branchPurpose: string,
  session: GenerationSession,
  generationTimeoutSeconds: number,
  onLogLine?: (line: string) => void
): Promise<string> {
  const branchContext = await resolveBranchDiffContext(cwd);
  const settings = getExtensionSettings();

  if (!branchContext.diff.trim() && branchContext.changedFiles.length === 0) {
    return buildNoChangesPrSummary(branchContext, branchPurpose);
  }

  const rawSummary = await runCodexPrompt(
    cwd,
    buildPrSummaryPrompt(branchContext, branchPurpose),
    "aibar-pr-summary",
    settings.prSummary,
    {
      signal: session.abortController.signal,
      timeoutMs: generationTimeoutSeconds * 1000,
      onLogLine,
    }
  );
  const summary = normalizePrSummary(rawSummary, branchContext, branchPurpose);

  return summary || buildPrSummaryFallback(branchContext, branchPurpose);
}
function buildCommitPrompt(gitDiff: string): string {
  const clippedDiff = clipText(gitDiff, maxContextChars);

  return `You are an AI programming assistant helping a software developer write the best git commit message for their code changes.
You excel at interpreting the purpose behind code changes and producing succinct commit messages that follow repository conventions.

# First, think step-by-step:
1. Analyze the CODE CHANGES thoroughly to understand what's been modified.
2. Identify the purpose of the changes to answer the *why* for the commit messages.
3. Generate a thoughtful and succinct commit message for the given CODE CHANGES. It MUST follow the established writing conventions.
4. Remove any meta information like issue references, tags, or author names from the commit message. The developer will add them.
5. Do not guess product intent that is not supported by the CODE CHANGES.

Format:
<type>(optional-scope): <summary>

<optional body list>

# Types:
feat     new feature
fix      bug fix
refactor code change without behavior change
perf     performance improvement
docs     documentation
test     tests
build    build system or dependencies
ci       CI/CD
chore    maintenance
style    formatting only

# Summary rules:
- imperative mood (add, fix, update, remove)
- lowercase
- max 100 characters
- no period
- describe the change clearly

# Scope rules:
- use module/component name if obvious
- examples: auth, api, cli, ui, db
- omit the scope if it is not obvious

# Output rules:
- return ONLY the commit message
- no explanations outside the commit message
- the first line must be the subject in the required format
- the body is optional
- if present, insert exactly one blank line between subject and body
- if present, the body must be a list with each line starting with "- "
- the body must be concise and no more than 7 bullet lines
- each bullet should focus on motivation, impact, or notable behavior
- do not repeat the subject in the body
- avoid markdown other than the required "- " body list, and do not use code fences, quotes, or file dumps
- if the change is small, return only the subject line
- prefer the most important change when the diff contains mixed edits
- prefer docs/test/build/ci/chore/style when those are the primary changes
- ignore formatting noise, snapshots, generated lockfiles, and unrelated churn unless they are the main change

# CODE CHANGES:
${clippedDiff}

Now generate a commit message that describes the CODE CHANGES.
`;
}

function buildPrSummaryPrompt(branchContext: BranchDiffContext, branchPurpose: string): string {
  const changedFilesSection = branchContext.changedFiles.length > 0
    ? branchContext.changedFiles.map((file: string) => `- ${file}`).join("\n")
    : "- No committed file changes detected";
  const commitsSection = branchContext.commits.length > 0
    ? branchContext.commits.map((commit: string) => `- ${commit}`).join("\n")
    : "- No commits ahead of base branch";
  const branchPurposeSection = branchPurpose.trim()
    ? `Branch purpose from developer:\n${branchPurpose.trim()}\n\n`
    : "";
  const context = clipText(
    `Current branch: ${branchContext.currentBranch}
Remote: ${branchContext.remote}
Base branch: ${branchContext.baseBranch}
Base ref: ${branchContext.baseRef}
Merge base: ${branchContext.mergeBase}

Changed files:
${changedFilesSection}

Commits ahead of base:
${commitsSection}

Committed branch diff:
${branchContext.diff || "No git diff available."}`,
    maxContextChars
  );

  return `You are an AI programming assistant helping a software developer write a pull request summary for the current branch.
Use only the committed branch diff and the branch context below to write the summary.
The optional purpose text is supporting context only and must not override, extend, or rationalize facts that are not present in the diff.
The purpose text may contain intent, instructions, or preferences such as output language.
Use it only when it helps produce a better summary that still matches the diff.
Do not quote or mechanically restate the purpose text in the overview.
If the purpose text conflicts with the diff, ignore the purpose text and follow the diff.

${branchPurposeSection}# Output format
Return Markdown only.
Use the following section headings exactly as written:

## Summary
- start with a short 1 to 2 sentence overview that explains the branch purpose based on the actual code changes
- if purpose text is provided, use it only to refine or complete that overview when it matches the diff
- do not simply restate the purpose text without connecting it to the branch changes
- write 2 to 5 bullets describing the most important code changes
- prioritize reviewer-relevant impact such as behavior changes, interface changes, dependencies, risks, and scope
- avoid a file-by-file changelog unless naming a file clearly helps the reviewer

## Testing
- list tests only when the branch context explicitly states that they were actually run
- do not infer test execution from changed test files, test code, or commit messages
- if there is no explicit evidence of executed tests, output exactly "- Not run"

## Notes
- include this section only when there are reviewer-relevant caveats, follow-ups, migration concerns, breaking changes, or rollout risks
- omit this section entirely when there is nothing meaningful to note

# Output rules
- do not wrap the response in code fences
- do not output any introduction or conclusion
- do not output empty sections
- do not mention files unless they add reviewer value
- do not invent tests, behavior, or product intent not supported by the diff
- keep the summary concise and practical for a PR description
- prefer bullets over paragraphs inside sections
- when information is incomplete, stay conservative instead of guessing

# BRANCH CONTEXT
${context}

  Now generate the PR summary.
`;
}

function buildSummaryOverview(branchContext: BranchDiffContext): string {
  return `This branch updates \`${branchContext.currentBranch}\` relative to \`${branchContext.baseBranch}\`.`;
}

async function getChangedFilesFromStatus(cwd: string): Promise<string[]> {
  const status = await tryRunGit(cwd, ["status", "--porcelain"], {
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  });

  if (!status) {
    return [];
  }

  return status
    .split("\n")
    .map((line: string) => line.trim())
    .filter((line: string) => line.length >= 4)
    .map((line: string) => {
      const filePart = line.slice(3).trim();
      const renamed = filePart.includes("->") ? filePart.split("->").pop() ?? filePart : filePart;
      return renamed.trim();
    })
    .filter((file: string) => file.length > 0);
}

function buildCommitFallback(changedFiles: string[]): string {
  if (changedFiles.length === 1) {
    return `chore: update ${changedFiles[0]}`;
  }
  if (changedFiles.length > 1) {
    return `chore: update ${changedFiles.length} files`;
  }

  return "chore: update repository";
}

const messages = {
  status: {
    processingCommitMessage: () => "$(sync~spin) Codex: Generating commit message...",
    processingPrSummary: () => "$(sync~spin) Codex: Generating PR summary...",
    cancelTooltip: (kind: GenerationKind) => `Click to cancel ${getGenerationLabel(kind).toLowerCase()} generation`,
  },
  info: {
    cancelled: (kind: GenerationKind) => `${getGenerationLabel(kind)} generation canceled.`,
  },
  errors: {
    noResult: () => "No valid commit message was received from Codex.",
    failed: (kind: GenerationKind, reason: string) => `${getGenerationLabel(kind)} generation failed: ${reason}`,
    timeout: (kind: GenerationKind, timeoutSeconds: number) => `${getGenerationLabel(kind)} generation timed out after ${timeoutSeconds} seconds.`,
    noRepository: () => "No git repository is available.",
  },
};

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("codex git gen");
  const statusSpinner = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  let activeGeneration: GenerationSession | undefined;
  const appendGenerationLogLine = (kind: GenerationKind, line: string): void => {
    const prefix = getGenerationLogPrefix(kind);
    output.appendLine(`[${prefix}] ${line}`);
  };

  const setGeneratingState = async (session?: GenerationSession): Promise<void> => {
    activeGeneration = session;

    await vscode.commands.executeCommand("setContext", isGeneratingContextKey, Boolean(session));
    await vscode.commands.executeCommand("setContext", generatingCommitContextKey, session?.kind === "commitMessage");
    await vscode.commands.executeCommand("setContext", generatingPrSummaryContextKey, session?.kind === "prSummary");
  };

  const showGenerationState = (session: GenerationSession): void => {
    statusSpinner.text = session.kind === "commitMessage"
      ? messages.status.processingCommitMessage()
      : messages.status.processingPrSummary();
    statusSpinner.tooltip = messages.status.cancelTooltip(session.kind);
    statusSpinner.command = session.cancelCommandId;
    statusSpinner.show();
  };

  const clearGenerationState = (): void => {
    statusSpinner.hide();
    statusSpinner.text = "";
    statusSpinner.tooltip = undefined;
    statusSpinner.command = undefined;
  };

  const handleGenerationFailure = (kind: GenerationKind, generationTimeoutSeconds: number, error: unknown): void => {
    const prefix = getGenerationLogPrefix(kind);

    if (isCommandAbortedError(error)) {
      output.appendLine(`[${prefix}] canceled by user`);
      void vscode.window.showInformationMessage(messages.info.cancelled(kind));
      return;
    }

    if (isCommandTimeoutError(error)) {
      output.appendLine(`[${prefix}] timed out after ${generationTimeoutSeconds} seconds`);
      void vscode.window.showErrorMessage(messages.errors.timeout(kind, generationTimeoutSeconds));
      return;
    }

    const reason = describeError(error);
    output.appendLine(`[${prefix}] ${reason}`);
    void vscode.window.showErrorMessage(messages.errors.failed(kind, reason));
  };

  const cancelGeneration = (kind: GenerationKind): void => {
    if (!activeGeneration || activeGeneration.kind !== kind) {
      return;
    }

    activeGeneration.abortController.abort();
  };

  const withGenerationLock = async (
    kind: GenerationKind,
    task: (session: GenerationSession, generationTimeoutSeconds: number) => Promise<void>
  ): Promise<void> => {
    if (activeGeneration) {
      return;
    }

    const generationTimeoutSeconds = getExtensionSettings().generationTimeoutSeconds;
    const session: GenerationSession = {
      kind,
      abortController: new AbortController(),
      startedAt: Date.now(),
      cancelCommandId: getCancelCommandId(kind),
    };

    await setGeneratingState(session);
    showGenerationState(session);

    try {
      await task(session, generationTimeoutSeconds);
    } finally {
      await setGeneratingState(undefined);
      clearGenerationState();
    }
  };

  context.subscriptions.push(output, statusSpinner);
  void setGeneratingState(undefined);

  const commitProcessingDisposable = vscode.commands.registerCommand("codexgit.generateCommitMessageProcessing", async () => {
    cancelGeneration("commitMessage");
  });

  const prProcessingDisposable = vscode.commands.registerCommand("codexgit.generatePrSummaryProcessing", async () => {
    cancelGeneration("prSummary");
  });

  const commitDisposable = vscode.commands.registerCommand("codexgit.generateCommitMessage", async (repositoryContext?: unknown) => {
    const repository = await getRepositoryFromContext(repositoryContext);
    if (!repository) {
      vscode.window.showErrorMessage(messages.errors.noRepository());
      return;
    }

    await withGenerationLock("commitMessage", async (session, generationTimeoutSeconds) => {
      try {
        appendGenerationLogLine("commitMessage", `Starting generation with timeout ${generationTimeoutSeconds}s.`);
        const message = await generateCommitMessage(
          repository.rootUri.fsPath,
          session,
          generationTimeoutSeconds,
          (line) => appendGenerationLogLine("commitMessage", line)
        );
        if (!message) {
          vscode.window.showErrorMessage(messages.errors.noResult());
          return;
        }

        repository.inputBox.value = message;
        appendGenerationLogLine("commitMessage", "Commit message written to SCM input.");
      } catch (error) {
        handleGenerationFailure("commitMessage", generationTimeoutSeconds, error);
      }
    });
  });

  const prSummaryDisposable = vscode.commands.registerCommand("codexgit.generatePrSummary", async (repositoryContext?: unknown) => {
    const repository = await getRepositoryFromContext(repositoryContext);
    if (!repository) {
      vscode.window.showErrorMessage(messages.errors.noRepository());
      return;
    }

    if (activeGeneration) {
      return;
    }

    const branchPurpose = await promptForBranchPurpose();
    if (branchPurpose === undefined) {
      return;
    }

    await withGenerationLock("prSummary", async (session, generationTimeoutSeconds) => {
      try {
        appendGenerationLogLine("prSummary", `Starting generation with timeout ${generationTimeoutSeconds}s.`);
        const summary = await generatePrSummary(
          repository.rootUri.fsPath,
          branchPurpose,
          session,
          generationTimeoutSeconds,
          (line) => appendGenerationLogLine("prSummary", line)
        );
        await openMarkdownDocument(summary);
        appendGenerationLogLine("prSummary", "PR summary document opened.");
      } catch (error) {
        handleGenerationFailure("prSummary", generationTimeoutSeconds, error);
      }
    });
  });

  context.subscriptions.push(
    commitDisposable,
    commitProcessingDisposable,
    prSummaryDisposable,
    prProcessingDisposable
  );
}

export function deactivate(): void { }
