# Review Hub AI

Create GitHub Copilot-friendly comment threads directly from the Command Palette or programmatically. The `reviewHubAI.addComment` command can be triggered by automation agents, AI reviewers, or humans to create threaded review comments on any file in the current workspace.

## Features

- **Comment Controller Integration**: Threads appear in the VS Code Comments panel and inline gutter decorations
- **Flexible File Resolution**: Resolves target files by URI, workspace-relative path, or the active editor
- **AI Agent Friendly**: Accepts pre-populated markdown, range, author, and priority data—ideal for AI review agents
- **Interactive Mode**: Prompts for missing values when run manually from Command Palette
- **Thread Replies**: Users can reply to comment threads directly in the editor
- **Copilot Chat Integration**: Send entire thread context to GitHub Copilot Chat with file path and line information
- **Priority Levels**: Support for critical, normal, and nitpick priority labels
- **Status Management**: Mark threads as done or ignore them to hide from view while preserving history

## Usage

### Command Palette (Interactive)

Run `Review Hub AI: Add Comment` from the Command Palette. The extension will use your current selection and prompt for comment text.

### Programmatic Usage (AI Agents)

Invoke the command with full parameters for automated code reviews:

```typescript
await vscode.commands.executeCommand("reviewHubAI.addComment", {
  path: "src/myfile.ts", // Workspace-relative path
  range: {
    // 0-based line/character positions
    startLine: 10,
    startCharacter: 0,
    endLine: 15,
    endCharacter: 50,
  },
  markdown:
    "This error handling should check for null values before dereferencing.",
  author: "AI Reviewer", // Author name displayed in thread
  priority: "critical", // "critical" | "normal" | "nitpick"
});
```

#### Parameters

- **`path`** (string, optional): Workspace-relative file path (e.g., `"src/app.ts"`)
- **`range`** (object, optional): Selection range with 0-based coordinates
  - `startLine`: Starting line number (0-based)
  - `startCharacter`: Starting character position (0-based)
  - `endLine`: Ending line number (0-based)
  - `endCharacter`: Ending character position (0-based)
- **`markdown`** (string): Comment content with Markdown formatting support.
- **`author`** (string, optional): Author name. Defaults to `"unknown"`
- **`priority`** (string, optional): Priority level - `"critical"`, `"normal"`, or `"nitpick"`. Defaults to `"normal"`

### Reply to Threads

1. Click in the reply box below any comment thread
2. Type your reply
3. Click the "Add Reply" button to add it to the thread

### Send to Copilot Chat

Click the send icon (📤) on any comment to open GitHub Copilot Chat with the full thread context:

```
In src/myfile.ts, lines 10 to 15, the following issue has been identified:

AI Reviewer: This error handling should check for null values...
User: I agree, will fix this
```

### Manage Thread Status

- **Ignore Thread** (❌): Hides thread from view but preserves it in storage to prevent repeated comments
- **Mark as Done** (✓): Marks thread as resolved and hides it from view

## AI Agent Instructions

This extension is designed for AI agents performing code reviews. Use it to:

1. **Start Review**: Call `reviewHubAI.startReview` with your author name to clear previous comments (except ignored ones)
2. **Create Review Comments**: Call `reviewHubAI.addComment` with file path, line range, priority, and your review comment
3. **Provide Context**: The priority field helps users triage feedback (`critical`, `normal`, `nitpick`)
4. **Enable Discussion**: Users can reply to your comments, creating a discussion thread
5. **Integrate with Chat**: Users can send the entire thread to Copilot Chat for assistance

**Example AI Review Workflow**:

```typescript
// Start a new review (clears previous comments from "Security Reviewer")
await vscode.commands.executeCommand("reviewHubAI.startReview", {
  author: "Security Reviewer",
});

// Flag a critical security issue
await vscode.commands.executeCommand("reviewHubAI.addComment", {
  path: "src/auth.ts",
  range: { startLine: 45, startCharacter: 0, endLine: 47, endCharacter: 0 },
  markdown:
    "Password is stored in plaintext. Use `bcrypt` or similar for hashing.",
  author: "Security Reviewer",
  priority: "critical",
});

// Flag a style nitpick
await vscode.commands.executeCommand("reviewHubAI.addComment", {
  path: "src/utils.ts",
  range: { startLine: 12, startCharacter: 0, endLine: 12, endCharacter: 30 },
  markdown: "Consider extracting this magic number to a named constant.",
  author: "Style Checker",
  priority: "nitpick",
});
```

## Development

- Install dependencies: `npm install`
- Compile once: `npm run compile`
- Watch mode: `npm run watch`
- Run tests: `npm test`

Launch the **Extension Development Host** via the `Run Extension` launch config to debug behavior inside VS Code.

## Commands

### `reviewHubAI.startReview`

Start a new review session by clearing previous comments from the specified author (except ignored ones).

**Usage**: Command Palette or `vscode.commands.executeCommand`

**Arguments**: `{ author: string }`

### `reviewHubAI.addComment`

Create a comment thread at a specific location in a file.

**Usage**: Command Palette or `vscode.commands.executeCommand`

**Arguments**: See Parameters section above

### `reviewHubAI.sendCommentToAgent`

Send the entire comment thread with file path and line context to Copilot Chat.

**Usage**: Click send icon on any comment

### `reviewHubAI.replyToThread`

Add a reply to an existing comment thread.

**Usage**: Automatic when submitting text in reply box

### `reviewHubAI.markThreadDone`

Mark a thread as done (hides it from view).

**Usage**: Click checkmark icon on any comment

### `reviewHubAI.ignoreThread`

Ignore a thread (hides it from view, preserved to prevent repeated comments).

**Usage**: Click X icon on any comment

## Release Notes

### 0.0.1

- Initial implementation of Review Hub AI comment controller
- Support for programmatic and interactive comment creation
- Thread reply functionality
- Copilot Chat integration with context formatting
- Priority levels for review comments
- Status management (done/ignore)
- Review session management with startReview command
- Persistent storage in `.vscode/reviewComments.json`
