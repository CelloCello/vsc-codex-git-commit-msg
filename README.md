# AI Commit Message Generator (VS Code Extension)

Generate a commit message from current Git changes directly in the Source Control input box.

## Usage

1. Open Source Control view.
2. Make staged and/or unstaged changes.
3. Run `Generate Commit Message`:
   - from the Source Control view title actions, or
   - from Command Palette (`Cmd/Ctrl+Shift+P`)
4. The commit message is inserted into the SCM input box.

## Development Setup

1. Install dependencies:
   - `npm install`
2. Compile:
   - `npm run compile`
3. Build VSIX:
   - `npm run package`

## Test With a Real Git Repository

### Option A: Debug launch from VS Code

Use debug configuration `Run Extension (Current Git Project)` and provide an absolute path to a Git project when prompted.

Then in the Extension Development Host:
1. Open Source Control view.
2. Make both staged and unstaged changes in that target repo.
3. Click `Generate Commit Message` in Source Control title actions.

### Option B: Launch from terminal

```bash
code --extensionDevelopmentPath=/Users/sabbir/Web/github/aibar \
  /absolute/path/to/git-project
```

## Validation Checklist

1. Command appears in Source Control title actions when SCM provider is Git.
2. Command appears in Command Palette.
3. SCM input receives a single-line commit message.
4. If `codex` CLI is not available, extension falls back gracefully (no crash).
