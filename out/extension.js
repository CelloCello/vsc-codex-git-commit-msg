"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = require("vscode");
const execFile = require("child_process").execFile;
const fs = require("fs");
const path = require("path");
const configurationSection = "codexgit";
const defaultDiffMode = "stagedOnly";
const defaultReasoningEffort = "medium";
async function runCommand(file, args, options) {
    return new Promise((resolve, reject) => {
        execFile(file, args, options, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(stdout.trim());
        });
    });
}
function normalizeDiffMode(value) {
    return value === "stagedAndUnstaged" ? value : defaultDiffMode;
}
function normalizeReasoningEffort(value) {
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
function getExtensionSettings() {
    const config = vscode.workspace.getConfiguration(configurationSection);
    return {
        diffMode: normalizeDiffMode(config.get("diffMode")),
        model: config.get("model")?.trim() ?? "",
        reasoningEffort: normalizeReasoningEffort(config.get("reasoningEffort")),
    };
}
async function getRepositoryFromContext(contextArg) {
    if (contextArg &&
        typeof contextArg === "object" &&
        "inputBox" in contextArg &&
        "rootUri" in contextArg) {
        return contextArg;
    }
    const gitExtension = vscode.extensions.getExtension("vscode.git");
    if (!gitExtension) {
        return undefined;
    }
    const gitApi = gitExtension.isActive
        ? gitExtension.exports.getAPI(1)
        : gitExtension.activate().then((ext) => ext.getAPI(1));
    const api = await Promise.resolve(gitApi);
    return api.repositories[0];
}
async function getGitDiffContext(cwd, diffMode) {
    let stagedDiff = "";
    let unstagedDiff = "";
    try {
        stagedDiff = await runCommand("git", ["diff", "--cached", "--no-color"], {
            cwd,
            encoding: "utf8",
            timeout: 15000,
            maxBuffer: 4 * 1024 * 1024,
        });
    }
    catch {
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
        }
        catch {
            // Ignore and continue.
        }
    }
    const sections = [];
    if (stagedDiff) {
        sections.push(`Staged diff:\n${stagedDiff}`);
    }
    if (unstagedDiff) {
        sections.push(`Unstaged diff:\n${unstagedDiff}`);
    }
    return sections.length > 0 ? sections.join("\n\n") : "No git diff available.";
}
async function generateCommitMessage(cwd) {
    const settings = getExtensionSettings();
    const gitDiff = await getGitDiffContext(cwd, settings.diffMode);
    const maxDiffChars = 12000;
    const clippedDiff = gitDiff.length > maxDiffChars
        ? `${gitDiff.slice(0, maxDiffChars)}\n\n[diff truncated]`
        : gitDiff;
    const prompt = `You are an AI programming assistant, helping a software developer to come with the best git commit message for their code changes.
You excel in interpreting the purpose behind code changes to craft succinct, clear commit messages that adhere to the repository's guidelines.

# First, think step-by-step:
1. Analyze the CODE CHANGES thoroughly to understand what's been modified.
2. Identify the purpose of the changes to answer the *why* for the commit messages.
3. Generate a thoughtful and succinct commit message for the given CODE CHANGES. It MUST follow the the established writing conventions.
4. Remove any meta information like issue references, tags, or author names from the commit message. The developer will add them.

Format:
<type>(optional-scope): <summary>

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

# Output rules:
- return ONLY the commit message
- no explanations
- single line only

# CODE CHANGES:
${clippedDiff}

Now generate a commit messages that describe the CODE CHANGES.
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
    }
    catch {
        // Fall back to static candidate paths.
    }
    for (const codexPath of codexCandidates) {
        try {
            const codexArgs = ["exec", "--skip-git-repo-check", "-C", cwd, "--output-last-message", outputFile];
            if (settings.model) {
                codexArgs.push("--model", settings.model);
            }
            codexArgs.push("-c", `model_reasoning_effort="${settings.reasoningEffort}"`, prompt);
            await runCommand(codexPath, codexArgs, { cwd, encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024 });
            if (!fs.existsSync(outputFile)) {
                continue;
            }
            const message = fs.readFileSync(outputFile, "utf8").trim();
            if (message) {
                return message.split("\n")[0].trim();
            }
        }
        catch {
            // Try the next available codex binary.
        }
        finally {
            if (fs.existsSync(outputFile)) {
                try {
                    fs.unlinkSync(outputFile);
                }
                catch {
                    // Ignore cleanup errors.
                }
            }
        }
    }
    let changedFiles = [];
    try {
        const status = await runCommand("git", ["status", "--porcelain"], {
            cwd,
            encoding: "utf8",
            timeout: 10000,
            maxBuffer: 1024 * 1024,
        });
        changedFiles = status
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length >= 4)
            .map((line) => {
            const filePart = line.slice(3).trim();
            const renamed = filePart.includes("->") ? filePart.split("->").pop() ?? filePart : filePart;
            return renamed.trim();
        })
            .filter((file) => file.length > 0);
    }
    catch {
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
        failed: (e) => (`Failed to run Codex: ${e}`),
    }
};
function activate(context) {
    const output = vscode.window.createOutputChannel('codex commit gen');
    const statusSpinner = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    context.subscriptions.push(output, statusSpinner);
    const disposable = vscode.commands.registerCommand("codexgit.generateCommitMessage", async (repositoryContext) => {
        const repository = await getRepositoryFromContext(repositoryContext);
        if (!repository) {
            vscode.window.showErrorMessage("No git repository is available.");
            return;
        }
        statusSpinner.text = messages.status.processing();
        statusSpinner.show();
        try {
            const message = await generateCommitMessage(repository.rootUri.fsPath);
            if (!message) {
                vscode.window.showErrorMessage(messages.errors.noResult());
            }
            repository.inputBox.value = message;
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : "Unknown error";
            vscode.window.showErrorMessage(messages.errors.failed(reason));
        }
        finally {
            statusSpinner.hide();
            statusSpinner.text = '';
        }
    });
    context.subscriptions.push(disposable);
}
function deactivate() { }
//# sourceMappingURL=extension.js.map