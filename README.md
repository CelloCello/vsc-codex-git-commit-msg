# Codex Git Commit Message Generator

Generate clean, conventional commit messages from your current Git diff directly in the VS Code Source Control input box.

## Why this extension

Writing good commit messages takes context switching. This extension reads your Git changes, asks Codex to propose a concise conventional commit subject with an optional short bullet-list body, and inserts it where you already commit.

## Features

- Generates a commit message from current Git changes.
- Works from Source Control title action and Command Palette.
- Inserts output directly into the SCM commit input box.
- Uses conventional commit style (`feat`, `fix`, `chore`, etc.) with an optional concise bullet-list body.
- Gracefully falls back to a safe generic message if Codex CLI is unavailable.

## Requirements

- VS Code `1.85.0` or newer
- Git available in your shell
- Codex CLI (`codex`) available in `PATH` for AI-generated messages

If Codex CLI is not found or fails, the extension still returns a fallback message based on changed files.

## Settings

This extension adds the following VS Code settings:

- `codexgit.diffMode`
  - Default: `stagedOnly`
  - Options:
    - `stagedOnly`: only sends staged diff content to Codex
    - `stagedAndUnstaged`: sends both staged and unstaged diff content
- `codexgit.model`
  - Default: empty
  - When set, passed to Codex as `--model <value>`
- `codexgit.reasoningEffort`
  - Default: `medium`
  - Options: `low`, `medium`, `high`, `xhigh`
  - Passed to Codex as `-c model_reasoning_effort="..."`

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
5. In the new window, open a Git repository and test the `Codex: Generate Commit Message` command from Source Control or Command Palette.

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
6. Change settings under `codexgit.*` and verify:
   - `diffMode = stagedOnly` only considers staged diff
   - `diffMode = stagedAndUnstaged` includes both diff sections
   - `model` is passed through to Codex when set
   - `reasoningEffort` changes the Codex override value
7. Temporarily make `codex` unavailable and confirm the fallback message still works.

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

Open the Source Control view and click the sparkle button in the title bar to run `Generate Commit Message` and fill the commit input automatically.

![Source Control title button usage](resources/how-to.png)

## Usage

1. Open a Git repository in VS Code.
2. Make staged changes, or switch `codexgit.diffMode` if you also want unstaged changes included.
3. Run `Generate Commit Message`:
   - Source Control view title action, or
   - Command Palette (`Cmd/Ctrl+Shift+P`)
4. Review and commit.

## Command

- `Generate Commit Message` (`codexgit.generateCommitMessage`)

## How it works

1. Reads staged changes by default, or both staged and unstaged changes when configured.
2. Builds a strict prompt for a conventional commit subject with an optional short bullet-list body.
3. Runs `codex exec`, applying configured `model` and `reasoning effort` overrides when present.
4. Normalizes the result into `subject` or `subject + blank line + bullet list`, with the body capped at 7 bullet lines.
5. Writes the result to the SCM input.
6. If Codex is unavailable, falls back to:
   - `chore: update <file>` for one file
   - `chore: update <N> files` for multiple files
   - `chore: update repository` when no file details are available

## Troubleshooting

- `No git repository is available`
  - Open a folder that contains a `.git` repository.
- `Failed to run Codex`
  - Ensure `codex` is installed and reachable from terminal (`command -v codex`).
- Empty or unexpected message
  - Check repository diff state and retry after staging relevant changes.

## License

MIT
