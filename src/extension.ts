import * as vscode from "vscode";
declare const require: (id: string) => unknown;

type ExecOptions = {
  cwd: string;
  encoding: "utf8";
  timeout: number;
  maxBuffer: number;
  env?: Record<string, string | undefined>;
};

type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => void;

const execFile = (require("child_process") as { execFile: ExecFileFn }).execFile;
const fs = require("fs") as {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  unlinkSync: (path: string) => void;
};
const path = require("path") as { join: (...paths: string[]) => string };
const configurationSection = "codexgit";
const defaultDiffMode = "stagedOnly";
const defaultReasoningEffort = "medium";
const maxCommitBodyLines = 7;
const generatingContextKey = "codexgit.isGeneratingCommitMessage";

type DiffMode = "stagedOnly" | "stagedAndUnstaged";
type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
type ExtensionSettings = {
  diffMode: DiffMode;
  model: string;
  reasoningEffort: ReasoningEffort;
};
const commitSubjectPattern = /^(feat|fix|refactor|perf|docs|test|build|ci|chore|style)(\([^)]+\))?:\s+\S/;

async function runCommand(file: string, args: readonly string[], options: ExecOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout.trim());
    });
  });
}

type GitRepository = {
  rootUri: vscode.Uri;
  inputBox: { value: string };
};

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

function getExtensionSettings(): ExtensionSettings {
  const config = vscode.workspace.getConfiguration(configurationSection);

  return {
    diffMode: normalizeDiffMode(config.get<string>("diffMode")),
    model: config.get<string>("model")?.trim() ?? "",
    reasoningEffort: normalizeReasoningEffort(config.get<string>("reasoningEffort")),
  };
}

function normalizeCommitMessage(rawMessage: string): string {
  const message = rawMessage
    .replace(/\r\n?/g, "\n")
    .replace(/^```[\w-]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();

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
    stagedDiff = await runCommand("git", ["diff", "--cached", "--no-color"], {
      cwd,
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    // Ignore and continue.
  }

  if (diffMode === "stagedAndUnstaged") {
    try {
      unstagedDiff = await runCommand("git", ["diff", "--no-color"], {
        cwd,
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
      });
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

async function generateCommitMessage(cwd: string): Promise<string> {
  const settings = getExtensionSettings();
  const gitDiff = await getGitDiffContext(cwd, settings.diffMode);
  const maxDiffChars = 12000;
  const clippedDiff = gitDiff.length > maxDiffChars
    ? `${gitDiff.slice(0, maxDiffChars)}\n\n[diff truncated]`
    : gitDiff;

  const prompt = `You are an AI programming assistant helping a software developer write the best git commit message for their code changes.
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

  // const prompt = `${ruleset}\n\nUse this git diff as the source of truth:\n\n${clippedDiff}`;
  const codexCandidates = ["codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"];
  const outputFile = path.join(cwd, ".git", `.aibar-commit-message-${Date.now()}.txt`);

  try {
    const resolvedCodex = await runCommand("zsh", ["-lc", "command -v codex || true"], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    if (resolvedCodex) {
      codexCandidates.unshift(resolvedCodex.split("\n")[0].trim());
    }
  } catch {
    // Fall back to static candidate paths.
  }

  for (const codexPath of codexCandidates) {
    try {
      const codexArgs = ["exec", "--skip-git-repo-check", "-C", cwd, "--output-last-message", outputFile];

      if (settings.model) {
        codexArgs.push("--model", settings.model);
      }

      codexArgs.push("-c", `model_reasoning_effort="${settings.reasoningEffort}"`, prompt);

      await runCommand(
        codexPath,
        codexArgs,
        { cwd, encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024 }
      );

      if (!fs.existsSync(outputFile)) {
        continue;
      }

      const message = normalizeCommitMessage(fs.readFileSync(outputFile, "utf8"));
      if (message) {
        return message;
      }
    } catch {
      // Try the next available codex binary.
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

  let changedFiles: string[] = [];
  try {
    const status = await runCommand("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    changedFiles = status
      .split("\n")
      .map((line: string) => line.trim())
      .filter((line: string) => line.length >= 4)
      .map((line: string) => {
        const filePart = line.slice(3).trim();
        const renamed = filePart.includes("->") ? filePart.split("->").pop() ?? filePart : filePart;
        return renamed.trim();
      })
      .filter((file: string) => file.length > 0);
  } catch {
    // Ignore and use generic fallback.
  }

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
    processing: () => '$(sync~spin) Codex: Generating commit message...',
  },
  errors: {
    noResult: () => 'No valid commit message was received from Codex.',
    failed: (e: string) => (`Failed to run Codex: ${e}`),
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('codex commit gen');
  const statusSpinner = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  let isGenerating = false;
  const setGeneratingState = async (value: boolean): Promise<void> => {
    isGenerating = value;
    await vscode.commands.executeCommand("setContext", generatingContextKey, value);
  };

  context.subscriptions.push(output, statusSpinner);
  void setGeneratingState(false);

  const processingDisposable = vscode.commands.registerCommand("codexgit.generateCommitMessageProcessing", async () => {
    return;
  });

  const disposable = vscode.commands.registerCommand("codexgit.generateCommitMessage", async (repositoryContext?: unknown) => {
    if (isGenerating) {
      return;
    }

    const repository = await getRepositoryFromContext(repositoryContext);
    if (!repository) {
      vscode.window.showErrorMessage("No git repository is available.");
      return;
    }

    await setGeneratingState(true);
    statusSpinner.text = messages.status.processing();
    statusSpinner.show();

    try {
      const message = await generateCommitMessage(repository.rootUri.fsPath);
      if (!message) {
        vscode.window.showErrorMessage(messages.errors.noResult());
      }
      repository.inputBox.value = message;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      vscode.window.showErrorMessage(messages.errors.failed(reason));
    } finally {
      await setGeneratingState(false);
      statusSpinner.hide();
      statusSpinner.text = '';
    }
  })

  context.subscriptions.push(disposable, processingDisposable);
}

export function deactivate(): void { }
