# 1. How to start

Start each review by executing the VS Code command `critiqueAI.startReview` with a JSON argument, e.g.

```json
{ "author": "<model name of the agent>" }
```

Use `vscode.commands.executeCommand("critiqueAI.startReview", {"author": "<model name of the agent>"})` or the Copilot tool; do not run it in a shell.

# 2. How to register an issue

For every issue worth surfacing, invoke `critiqueAI.addReviewIssue` with arguments that match this shape:

```json
{
  "path": "src/app.ts",
  "range": {
    "startLine": 12,
    "startCharacter": 0,
    "endLine": 12,
    "endCharacter": 30
  },
  "markdown": "1. Prefer extracting this magic number to a named constant.",
  "author": "<model name of the agent>",
  "priority": "nitpick"
}
```

- `path`: workspace-relative file path.
- `range`: 0-based coordinates for the highlighted span.
- `markdown`: review comment text (use numbered lists when suggesting options).
- `author`: the agent name.
- `priority`: optional; one of `critical`, `normal`, `nitpick` (defaults to `normal`).

# 3. Scope

Review <scope-statement>.
Begin by repeating to me, at a high level, what you plan to do, for example "OK I will now review all the changes pending for this commit".
