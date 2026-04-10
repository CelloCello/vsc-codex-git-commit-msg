# Codex Git Commit Message Generator

Generate clean commit messages and PR summaries from Git context directly inside VS Code.

## Why this extension

Writing good commit messages and PR descriptions takes context switching. This extension reads your Git changes, asks Codex for a concise result, then either fills the SCM input box or opens a new untitled Markdown document for a PR summary.

## Features

- Generates a commit message from current Git changes.
- Generates a PR summary from the current branch relative to an auto-detected base branch.
- Works from Source Control title actions and Command Palette.
- Inserts commit messages directly into the SCM input box.
- Opens PR summaries in a new untitled Markdown editor.
- Uses conventional commit style (`feat`, `fix`, `chore`, etc.) with an optional concise bullet-list body.
- Prompts for an optional branch-purpose note before generating a PR summary.
- Gracefully falls back to deterministic output if Codex CLI is unavailable.

## Requirements

- VS Code `1.85.0` or newer
- Git available in your shell
- Codex CLI (`codex`) available in `PATH` for AI-generated messages

If Codex CLI is unavailable or returns no usable output, the extension falls back to deterministic content. Runtime failures, timeouts, and user cancellations surface an explicit message instead.

## Settings

This extension adds the following VS Code settings:

- `codexgit.diffMode`
  - Default: `stagedOnly`
  - Options:
    - `stagedOnly`: only sends staged diff content to Codex
    - `stagedAndUnstaged`: sends both staged and unstaged diff content
- `codexgit.generationTimeoutSeconds`
  - Default: `120`
  - Minimum: `5`
  - Shared timeout in seconds for Codex generation after the Codex CLI process starts
- `codexgit.commitMessage.model`
  - Default: empty
  - When set, passed to Codex as `--model <value>` for commit message generation
- `codexgit.commitMessage.reasoningEffort`
  - Default: `medium`
  - Options: `low`, `medium`, `high`, `xhigh`
  - Passed to Codex as `-c model_reasoning_effort="..."` for commit message generation
- `codexgit.prSummary.model`
  - Default: empty
  - When set, passed to Codex as `--model <value>` for PR summary generation
- `codexgit.prSummary.reasoningEffort`
  - Default: `medium`
  - Options: `low`, `medium`, `high`, `xhigh`
  - Passed to Codex as `-c model_reasoning_effort="..."` for PR summary generation

## Development

### Prerequisites

- Node.js and npm
- VS Code `1.85.0` or newer
- macOS (the extension is published for `darwin`)
- Git available in your shell
- Codex CLI (`codex`) available in `PATH` if you want to test AI-generated messages

### Install dependencies

```bash
npm install
```

### Build

Compile once:

```bash
npm run compile
```

Watch and rebuild on changes:

```bash
npm run watch
```

The compiled extension entrypoint is `out/extension.js`.

### Run locally in VS Code

1. Open this repository in VS Code.
2. Run `npm install`.
3. Run `npm run compile` once, or keep `npm run watch` running while developing.
4. Press `F5` to launch an Extension Development Host window.
5. In the new window, open a Git repository and test the `Codex: Generate Commit Message` and `Codex: Generate PR Summary` commands from Source Control or Command Palette.

## Testing

This project currently does not include automated tests. The expected validation flow is manual:

1. Start an Extension Development Host with `F5`.
2. Open a Git repository with staged changes.
3. Run `Codex: Generate Commit Message`.
4. Confirm the generated message is inserted into the SCM input box.
5. Verify the output format:
   - subject is the first line
   - body is optional
   - when body exists, there is one blank line between subject and body
   - each body line starts with `- `
   - body is no more than 7 bullet lines
6. Run `Codex: Generate PR Summary`.
7. Confirm an untitled Markdown editor opens with `## Summary` and `## Testing` sections.
8. Verify the branch-purpose input box:
   - accepts text
   - allows empty submission
   - cancels without opening a document
9. Confirm PR summary generation uses committed branch changes relative to the detected base branch, not unstaged working tree edits.
10. Change settings under `codexgit.*` and verify:
   - `diffMode = stagedOnly` only considers staged diff
   - `diffMode = stagedAndUnstaged` includes both diff sections
   - `generationTimeoutSeconds` changes the shared Codex timeout for commit generation and PR summary generation
   - `commitMessage.model` is passed through to Codex for commit generation when set
   - `commitMessage.reasoningEffort` changes the commit-generation override value
   - `prSummary.model` is passed through to Codex for PR summary generation when set
   - `prSummary.reasoningEffort` changes the PR-summary override value
11. Temporarily make `codex` unavailable and confirm the fallback commit message and fallback PR summary still work.
12. Set `generationTimeoutSeconds` to a low value and confirm timeout shows an error, resets the spinning state, and does not insert fallback content.
13. Start generation and click the spinning SCM action or status bar item to confirm cancellation stops the request and resets the UI state.

## Packaging

Create a VSIX for local installation or release checks:

```bash
npm run package
```

Publish to the marketplace:

```bash
npm run publish
```

## Platform support

- macOS (darwin)

## Source Control title button

Open the Source Control view and click:

- the sparkle button to run `Generate Commit Message` and fill the commit input automatically
- the pull-request button to run `Generate PR Summary` and open a new untitled Markdown editor
- the spinning action while generation is running to cancel the in-flight Codex request

![Source Control title button usage](resources/how-to.png)

## Usage

1. Open a Git repository in VS Code.
2. Make staged changes, or switch `codexgit.diffMode` if you also want unstaged changes included for commit-message generation.
3. Run `Generate Commit Message`:
   - Source Control view title action, or
   - Command Palette (`Cmd/Ctrl+Shift+P`)
4. Run `Generate PR Summary` when you want a PR-style summary for the committed branch delta against the detected base branch.
5. Optionally add a short branch-purpose note in the input box.
6. If generation takes too long or appears stuck, click the spinning Source Control action or status bar item to cancel it.
7. Review the generated untitled Markdown document or commit message.

## Command

- `Generate Commit Message` (`codexgit.generateCommitMessage`)
- `Generate PR Summary` (`codexgit.generatePrSummary`)

## How it works

1. Reads staged changes by default, or both staged and unstaged changes when configured.
2. Builds a strict prompt for a conventional commit subject with an optional short bullet-list body.
3. Runs `codex exec` in a non-interactive ephemeral mode, applying the feature-specific `model` and `reasoning effort` overrides when present.
4. Applies the shared `codexgit.generationTimeoutSeconds` timeout to the Codex process and allows cancellation from the spinning SCM action or status bar item.
5. Streams Codex CLI logs into the `codex git gen` output channel while generation is running.
6. Normalizes the result into `subject` or `subject + blank line + bullet list`, with the body capped at 7 bullet lines.
7. Writes the result to the SCM input.
8. If Codex is unavailable or returns no usable output, falls back to:
   - `chore: update <file>` for one file
   - `chore: update <N> files` for multiple files
   - `chore: update repository` when no file details are available

For PR summaries, the extension:

1. Detects the current branch and tries to resolve a base branch from upstream, `origin/HEAD`, or `main`/`master`/`develop`.
2. Computes the committed branch diff from `merge-base(base, HEAD)..HEAD`.
3. Prompts for an optional branch-purpose note and sends that as supporting context to Codex.
4. Applies the shared timeout and allows cancellation from the spinning SCM action or status bar item while Codex is running.
5. Opens the result in a new untitled Markdown editor.
6. Falls back to a deterministic Markdown summary when Codex is unavailable or returns unusable output.

## Troubleshooting

- `No git repository is available`
  - Open a folder that contains a `.git` repository.
- `Commit message generation failed...` or `PR summary generation failed...`
  - Ensure `codex` is installed and reachable from terminal (`command -v codex`), then inspect the `codex git gen` output channel for the underlying Codex startup, retry, or network error.
- `Commit message generation timed out...` or `PR summary generation timed out...`
  - Increase `codexgit.generationTimeoutSeconds` if Codex needs more time for your repository.
- Generation canceled
  - This appears after clicking the spinning Source Control action or status bar item while Codex is running.
- Empty or unexpected message
  - Check repository diff state and retry after staging relevant changes. If Codex produced no usable output, the extension falls back to deterministic content.
- `Unable to detect a git remote` or `Unable to detect a base branch`
  - Ensure the repository has a remote configured and that `origin/HEAD`, `main`, `master`, or `develop` exists locally or on the remote.

## License

MIT
