- [ ] how is this different from LGTM or its fork "Github Copilot Review"?
      https://github.com/jakubkozera/vsc-copilot-code-review

  - they work in the source control tab, which is nice I guess?

- [] change icon, maybe sparkles on magnifying glass?

- [] can an extension introduce prompts? E.g. /critique-file, /critique-before-commit /critique-before-pr

- [] Comment Position Anchoring Issue

- [] maybe add review-instructions.md. Extension could look for it and only tell ai about it if it exists.

- [ ] when we have the user adding a reply, and then we send that to the ai, it would be good to have the original comment prefaced with something like "the ai said:" and then "the user says:".

- [ ] why is critiqueAI_markThreadDone a tool in the llm system but startReview and addComment are just commands?

- [] maybe publish via gha. Need to set up account, get keys.

# Comment Anchoring Problem

Currently storing absolute line numbers for comment threads:

```json
"range": {
  "startLine": 323,
  "startCharacter": 0,
  "endLine": 331,
  "endCharacter": 0
}
```

When code earlier in the file is edited (lines added/removed), these positions become stale. VS Code handles this during the active session, but on reload, comments appear at wrong locations.

## Solutions

### 1. Use VS Code's Range Tracking (Current - Session Only)

- ✅ Works: VS Code automatically updates `CommentThread.range` during active session
- ❌ Problem: Lost on window reload
- Status: Already implemented, but insufficient

### 2. Store Content Context (Recommended - Quick Win)

Store surrounding code to relocate comments:

- Store 2-3 lines of code before/after the comment location
- Store hash/snippet of target code
- On restore: search for matching content to find new position
- Fallback to line number if content unchanged

**Implementation:**

```typescript
type StoredThread = {
  id: string;
  uri: string;
  range: SerializedRange;
  contextLines?: string; // Store ~3 lines around this location
  contextHash?: string; // Hash of target code
  // ... existing fields
};
```

### 3. Git Integration (Most Robust)

- Store git commit SHA when creating comment
- Store diff hunk or patch-style context
- On restore: use git to translate old→new line numbers
- Same approach GitHub uses for PR reviews
- More complex but handles renames, moves, etc.

### 4. Document Versioning (Safety Net)

- Track document version/hash when comment created
- Warn user if document changed since comments made
- Offer to "refresh" or "re-anchor" comment positions
- Could combine with solution #2

## Recommended Approach

Start with **Solution #2** (Content Context):

1. When saving thread: capture 2-3 lines before/after the range
2. When restoring: try exact line number first
3. If context doesn't match: search for matching content nearby
4. If still not found: warn user and leave at stored position

Later, optionally add **Solution #4** for user awareness.

## Implementation Priority

- [ ] Add `contextLines` field to `StoredThread` type
- [ ] Modify `saveThreads()` to capture surrounding code
- [ ] Modify `restoreThreads()` to validate/search using context
- [ ] Add fallback logic for context mismatch
- [ ] Test with file edits between sessions
- [ ] (Optional) Add version tracking and warnings

# Participant?

Chat Participant & Slash Commands

Adding a chat participant lets users reach your functionality via mentions and slash commands. VS Code’s Chat Participant API supports / commands out of the box—register them under contributes.chatParticipants[].commands[].
Implementation sketch:
In package.json, add a participant entry (for example id critiqueAI.participant, name critique) with commands critique-file, critique-before-commit, critique-before-pr and short descriptions. Enable detection if you want natural-language routing.
In activate, call vscode.chat.createChatParticipant("critiqueAI.participant", handler) and set iconPath etc.
Inside the handler, switch on request.command to see which slash command was invoked. Use request.prompt, current chat context, and your existing comment-starting logic to do the work (possibly by calling the new LM tools).
Stream the response via ChatResponseStream so the user sees progress or results.
Optional: leverage request.model with @vscode/chat-extension-utils to let the LM orchestrate tool calls if you want more autonomy.
