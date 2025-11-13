import * as vscode from "vscode";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  initializePromptBuilder,
  buildReviewContextPayload,
  loadCoreReviewPrompt,
  type ReviewContextPayload,
} from "./prompt-builder";
import {
  registerCritiqueChatParticipant,
  REVIEW_CONSTANTS,
} from "./review-runner";

// WARNING: Changing these label formats will break persistence of existing comment threads.
// Existing threads will be lost on reload if the format changes.
const THREAD_LABEL_NORMAL = "Critique AI";
const THREAD_LABEL_CRITICAL = "Critique AI [CRITICAL]";
const THREAD_LABEL_NITPICK = "Critique AI [NITPICK]";

const {
  TOOL_NAME_START_REVIEW,
  TOOL_NAME_ADD_COMMENT,
  TOOL_NAME_RESOLVE,
  REVIEW_AGENT_AUTHOR,
} = REVIEW_CONSTANTS;

let extensionContextRef: vscode.ExtensionContext | undefined;

// Helper to get label by priority
function getThreadLabel(priority: "critical" | "normal" | "nitpick"): string {
  switch (priority) {
    case "critical":
      return THREAD_LABEL_CRITICAL;
    case "nitpick":
      return THREAD_LABEL_NITPICK;
    default:
      return THREAD_LABEL_NORMAL;
  }
}

// Helper to extract priority from label
function getPriorityFromLabel(
  label: string | undefined
): "critical" | "normal" | "nitpick" {
  if (!label) {
    return "normal";
  }
  if (label === THREAD_LABEL_CRITICAL) {
    return "critical";
  }
  if (label === THREAD_LABEL_NITPICK) {
    return "nitpick";
  }
  return "normal";
}

type SerializedRange = {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
};

type AddCommentArgs = {
  path?: string;
  range?: SerializedRange;
  markdown?: string;
  text?: string; // Deprecated: use markdown instead
  author?: string;
  priority?: "critical" | "normal" | "nitpick";
};

type StoredThread = {
  id: string;
  uri: string;
  range: SerializedRange;
  comments: Array<{
    text: string;
    author: string;
  }>;
  author: string;
  priority: "critical" | "normal" | "nitpick";
  status?: "done" | "ignore"; // undefined means active/visible
};

type ThreadWithId = vscode.CommentThread & {
  critiqueIssueId?: string;
};

function isCommentThreadCandidate(
  value: unknown
): value is vscode.CommentThread {
  return (
    !!value &&
    typeof value === "object" &&
    "uri" in value &&
    "comments" in value
  );
}

function ensureIssueId(
  thread: vscode.CommentThread,
  existingId?: string
): string {
  const threadWithId = thread as ThreadWithId;
  if (threadWithId.critiqueIssueId) {
    return threadWithId.critiqueIssueId;
  }
  const id = existingId ?? randomUUID();
  threadWithId.critiqueIssueId = id;
  return id;
}

function getIssueId(thread: vscode.CommentThread): string | undefined {
  return (thread as ThreadWithId).critiqueIssueId;
}

export async function activate(context: vscode.ExtensionContext) {
  extensionContextRef = context;
  initializePromptBuilder(context);
  const controller = vscode.comments.createCommentController(
    "critiqueAI",
    "Critique AI"
  );
  context.subscriptions.push(controller);

  // Register the markThreadDone tool for language models
  const registerToolWithNames = <T>(
    names: string[],
    tool: vscode.LanguageModelTool<T>
  ): void => {
    for (const name of names) {
      const disposable = vscode.lm.registerTool(name, tool);
      context.subscriptions.push(disposable);
    }
  };

  registerToolWithNames<{ issueId: string }>(
    [TOOL_NAME_RESOLVE, "resolvedIssue"],
    {
      invoke: async (options, _token) => {
        const input = options.input;
        await vscode.commands.executeCommand(
          "critiqueAI.markThreadDone",
          input.issueId
        );
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `Successfully marked review comment thread ${input.issueId} as done.`
          ),
        ]);
      },
    }
  );

  registerToolWithNames<{ author?: unknown } | undefined>(
    [TOOL_NAME_START_REVIEW, "startCodeReview"],
    {
      invoke: async (options, _token) => {
        const input = options.input;
        const author =
          input && typeof input === "object" && typeof input.author === "string"
            ? (input.author as string)
            : undefined;
        if (!author) {
          throw new Error(
            "startReview tool requires an 'author' string in the tool input."
          );
        }

        await vscode.commands.executeCommand("critiqueAI.startReview", {
          author,
        });

        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `Started a new review session for ${author}.`
          ),
        ]);
      },
    }
  );

  registerToolWithNames<AddCommentArgs | undefined>(
    [TOOL_NAME_ADD_COMMENT, "addIssue"],
    {
      invoke: async (options, _token) => {
        const input = options.input;
        if (!input || typeof input !== "object") {
          throw new Error(
            "addComment tool requires a JSON object based on the documented schema."
          );
        }
        if (!input.markdown || input.markdown.trim().length === 0) {
          throw new Error(
            "addComment tool requires a non-empty 'markdown' string."
          );
        }

        const result = (await vscode.commands.executeCommand(
          "critiqueAI.addComment",
          input
        )) as vscode.CommentThread | undefined;
        const issueId = result ? getIssueId(result) : undefined;
        const summary = issueId
          ? `Created review comment thread ${issueId}.`
          : "Created review comment thread.";

        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(summary),
        ]);
      },
    }
  );

  const reviewIcon = vscode.Uri.joinPath(
    context.extensionUri,
    "media",
    "icon.png"
  );

  // Enable the Comments view
  vscode.commands.executeCommand(
    "setContext",
    "commentController:critiqueAI",
    true
  );

  // Track active threads for persistence
  const activeThreads = new Map<string, vscode.CommentThread>();

  // Restore saved threads on activation
  await restoreThreads(context, controller, activeThreads, reviewIcon);

  // Enable comment options
  controller.options = {
    prompt: "You may add additional instructions here before sending to chat.",
    placeHolder:
      "You may add additional instructions here before sending to chat.",
  };

  // Handle creating new comments/replies
  controller.commentingRangeProvider = {
    provideCommentingRanges: (document: vscode.TextDocument) => {
      // Allow commenting on any line
      const lineCount = document.lineCount;
      return [new vscode.Range(0, 0, lineCount - 1, 0)];
    },
  };

  // Handle reply creation
  const replyCommand = vscode.commands.registerCommand(
    "critiqueAI.replyToThread",
    async (reply: vscode.CommentReply) => {
      const thread = reply.thread;
      const newComment: vscode.Comment = {
        body: new vscode.MarkdownString(reply.text),
        author: { name: "You" },
        mode: vscode.CommentMode.Preview,
      };

      thread.comments = [...thread.comments, newComment];
      await saveThreads(context, activeThreads);
    }
  );

  context.subscriptions.push(replyCommand);

  // Handle thread deletion
  const deleteThreadCommand = vscode.commands.registerCommand(
    "critiqueAI.deleteThread",
    async (thread: vscode.CommentThread) => {
      // Remove from tracking
      const issueId = getIssueId(thread);
      if (issueId) {
        activeThreads.delete(issueId);
        saveThreads(context, activeThreads);
      } else {
        console.warn(
          "[CritiqueAI: deleteThread] Issue id missing; cannot update store."
        );
      }
      thread.dispose();
    }
  );

  context.subscriptions.push(deleteThreadCommand);

  // Handle marking thread as done
  const markThreadDoneCommand = vscode.commands.registerCommand(
    "critiqueAI.markThreadDone",
    async (
      threadInput?:
        | vscode.CommentThread
        | string
        | { issueId?: string; id?: string }
    ) => {
      let issueId: string | undefined;
      let thread: vscode.CommentThread | undefined;

      if (typeof threadInput === "string") {
        issueId = threadInput;
      } else if (isCommentThreadCandidate(threadInput)) {
        thread = threadInput;
        issueId = getIssueId(threadInput);
      } else if (threadInput && typeof threadInput === "object") {
        const fromIssueId =
          typeof (threadInput as { issueId?: unknown }).issueId === "string"
            ? (threadInput as { issueId?: string }).issueId
            : undefined;
        const fromId =
          typeof (threadInput as { id?: unknown }).id === "string"
            ? (threadInput as { id?: string }).id
            : undefined;
        issueId = fromIssueId ?? fromId;
      }

      if (!thread && issueId) {
        thread = activeThreads.get(issueId);
      }

      if (!issueId) {
        console.warn("[markThreadDone] Invocation missing issue id.");
        vscode.window.showWarningMessage(
          "CritiqueAI: Could not locate the requested review comment thread to mark as done."
        );
        return;
      }

      if (!thread) {
        const persisted = await updatePersistedThreadStatus(issueId, "done");
        if (!persisted) {
          console.warn(
            `[CritiqueAI: markThreadDone] Unable to resolve thread for id ${issueId}`
          );
          vscode.window.showWarningMessage(
            "CritiqueAI: Could not locate the requested review comment thread to mark as done."
          );
        }
        return;
      }

      const alreadyTracked = activeThreads.has(issueId);
      const trackedThread = alreadyTracked
        ? activeThreads.get(issueId)!
        : thread;

      if (!alreadyTracked) {
        activeThreads.set(issueId, trackedThread);
      }

      trackedThread.contextValue = "done";
      const preview = trackedThread.comments[0]
        ? (typeof trackedThread.comments[0].body === "string"
            ? trackedThread.comments[0].body
            : trackedThread.comments[0].body.value
          ).substring(0, 20)
        : issueId;
      console.log(
        `[CritiqueAI: markThreadDone] Marking thread as done: "${preview}"`
      );
      await saveThreads(context, activeThreads);
      activeThreads.delete(issueId);
      trackedThread.dispose();
    }
  );

  context.subscriptions.push(markThreadDoneCommand);

  // Handle ignoring thread
  const ignoreThreadCommand = vscode.commands.registerCommand(
    "critiqueAI.ignoreThread",
    async (thread: vscode.CommentThread) => {
      const issueId = getIssueId(thread);
      if (issueId) {
        const threadRef = activeThreads.get(issueId);
        if (threadRef) {
          // Store status in contextValue for persistence
          threadRef.contextValue = "ignore";
          await saveThreads(context, activeThreads);
          // Hide the thread by disposing it
          activeThreads.delete(issueId);
          thread.dispose();
        }
      } else {
        console.warn(
          "[CritiqueAI: ignoreThread] Issue id missing; cannot update store."
        );
      }
    }
  );

  context.subscriptions.push(ignoreThreadCommand);

  // Handle starting a new review (clears previous comments from same author)
  const startReviewCommand = vscode.commands.registerCommand(
    "critiqueAI.startReview",
    async (args?: { author: string } | string) => {
      try {
        // Handle case where args might be passed as a JSON string
        let author: string;
        if (typeof args === "string") {
          try {
            const parsed = JSON.parse(args);
            author = parsed.author;
          } catch {
            // Assume the string itself is the author name
            author = args;
          }
        } else if (args && typeof args === "object" && "author" in args) {
          author = args.author;
        } else {
          const error =
            "Author is required. Provide { author: string } parameter.";
          console.error(error);
          vscode.window.showErrorMessage(error);
          throw new Error(error);
        }

        console.log(
          `[CritiqueAI: startReview] Starting new review for author: ${author}`
        );

        // Load all threads from storage
        const allThreads = await loadThreadsFromFile();

        // Filter out threads from this author that are not ignored
        const threadsToKeep = allThreads.filter((t) => {
          const isFromAuthor = t.author === author;
          const isIgnored = t.status === "ignore";

          // Keep if: not from this author, OR from this author but ignored
          const shouldKeep = !isFromAuthor || isIgnored;

          if (!shouldKeep) {
            console.log(
              `[CritiqueAI: startReview] Removing thread at ${t.uri}:${t.range.startLine}`
            );
          }

          return shouldKeep;
        });

        const removedCount = allThreads.length - threadsToKeep.length;
        console.log(
          `[CritiqueAI: startReview] Removed ${removedCount} previous comments from ${author}`
        );

        // Save the filtered threads
        await saveThreadsToFile(threadsToKeep);

        // Dispose all active threads and reload
        for (const thread of activeThreads.values()) {
          thread.dispose();
        }
        activeThreads.clear();

        // Restore threads (which will exclude the removed ones)
        await restoreThreads(context, controller, activeThreads, reviewIcon);

        vscode.window.showInformationMessage(
          `Started new review for ${author}. Removed ${removedCount} previous comment(s).`
        );
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error("[CritiqueAI: startReview] Error:", errorMsg, error);
        vscode.window.showErrorMessage(
          `CritiqueAI: Failed to start review: ${errorMsg}`
        );
        throw error;
      }
    }
  );

  context.subscriptions.push(startReviewCommand);

  const sendToAgentCommand = vscode.commands.registerCommand(
    "critiqueAI.sendCommentToAgent",
    async (
      arg0: vscode.Comment | vscode.CommentThread | string | undefined,
      arg1?: vscode.CommentThread | string
    ) => {
      // Handle being called from either comment title or thread title
      let actualThread: vscode.CommentThread | undefined;
      let issueId: string | undefined;

      if (isCommentThreadCandidate(arg0)) {
        actualThread = arg0;
      } else if (typeof arg0 === "string") {
        issueId = arg0;
      }

      if (!actualThread) {
        if (isCommentThreadCandidate(arg1)) {
          actualThread = arg1;
        } else if (typeof arg1 === "string") {
          issueId = issueId ?? arg1;
        }
      }

      if (!issueId && actualThread) {
        issueId = getIssueId(actualThread);
      }

      if (issueId && !actualThread) {
        actualThread = activeThreads.get(issueId);
      }

      if (!actualThread) {
        console.warn(
          "[CritiqueAI: sendCommentToAgent] Thread not found for chat hand-off."
        );
        vscode.window.showWarningMessage(
          "Could not locate the review comment thread to send to chat."
        );
        return;
      }

      issueId = ensureIssueId(actualThread, issueId);
      if (!activeThreads.has(issueId)) {
        activeThreads.set(issueId, actualThread);
      }

      // Get file path and range information
      const filePath = describeUri(actualThread.uri);
      const range = actualThread.range;

      // Format the range for display (convert from 0-based to 1-based)
      let rangeText: string;
      if (!range) {
        rangeText = "unknown location";
      } else if (
        range.start.line === range.end.line &&
        range.start.character === range.end.character
      ) {
        rangeText = `line ${range.start.line + 1}`;
      } else if (range.start.line === range.end.line) {
        rangeText = `line ${range.start.line + 1}`;
      } else {
        rangeText = `lines ${range.start.line + 1} to ${range.end.line + 1}`;
      }

      // Collect all comments in the thread
      const allComments = actualThread.comments
        .map((c) => {
          const body = c.body;
          const text = typeof body === "string" ? body : body.value;
          const author = c.author?.name || "Unknown";
          const fileName = describeUri(actualThread.uri);
          const priorityLabel =
            c.label &&
            !c.label.includes("[NORMAL]") &&
            (c.label.includes("[CRITICAL]") || c.label.includes("[NITPICK]"))
              ? c.label.match(/\[(CRITICAL|NITPICK)\]/)?.[0] + " "
              : "";
          return `[${fileName}] ${priorityLabel}: ${text}`;
        })
        .join("\n");

      const markInstruction = `After implementing the fix, call the resolvedIssue tool with issueId: "${issueId}" to mark this review comment as done.`;

      // Build the formatted prompt
      const prompt = `In ${filePath}, ${rangeText}, the following issue has been identified:\n\n${allComments}\n\n${markInstruction}`;

      vscode.commands.executeCommand("workbench.action.chat.open", {
        query: prompt,
      });
    }
  );

  context.subscriptions.push(sendToAgentCommand);

  const disposable = vscode.commands.registerCommand(
    "critiqueAI.addComment",
    async (rawArgs?: AddCommentArgs | string) => {
      try {
        // Handle case where args might be passed as a JSON string
        let args: AddCommentArgs;
        if (typeof rawArgs === "string") {
          try {
            args = JSON.parse(rawArgs);
          } catch (parseError) {
            const error = "Invalid arguments: expected object or JSON string";
            console.error(error, parseError);
            vscode.window.showErrorMessage(error);
            throw new Error(error);
          }
        } else {
          args = rawArgs ?? {};
        }

        // Log what we received for debugging
        console.log(
          "critiqueAI.addComment called with args:",
          JSON.stringify(args, null, 2)
        );

        const uri = await resolveUri(args);
        if (!uri) {
          const error =
            "Unable to resolve a document for the comment thread. Provide a URI, path, or open an editor.";
          console.error(error);
          vscode.window.showErrorMessage(error);
          throw new Error(error);
        }

        const document = await vscode.workspace.openTextDocument(uri);
        const range = resolveRange(args.range, document);

        // Only prompt for text if not provided
        let commentText: string;
        const textContent = args.markdown || args.text;
        if (textContent && textContent.trim().length > 0) {
          commentText = textContent.trim();
        } else {
          const error =
            "Comment text is required. Provide 'markdown' parameter.";
          console.error(error);
          vscode.window.showErrorMessage(error);
          throw new Error(error);
        }

        const author = args.author ?? "unknown";
        const priority = args.priority ?? "normal";

        const thread = controller.createCommentThread(uri, range, []);
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        thread.label = getThreadLabel(priority);
        thread.canReply = true;

        const issueId = ensureIssueId(thread);

        const comment: vscode.Comment & {
          contextValue?: string;
          command?: vscode.Command;
        } = {
          body: new vscode.MarkdownString(commentText),
          author: { name: author, iconPath: reviewIcon },
          mode: vscode.CommentMode.Preview,
          contextValue: "critiqueAI.comment",
          command: {
            title: "Send to Copilot Chat",
            command: "critiqueAI.sendCommentToAgent",
            arguments: [issueId],
          },
        };

        thread.comments = [comment];

        // Track and persist thread
        activeThreads.set(issueId, thread);

        // Handle thread disposal (when user deletes it via UI)
        const originalDispose = thread.dispose;
        thread.dispose = () => {
          activeThreads.delete(issueId);
          saveThreads(context, activeThreads).catch((err) =>
            console.error("[CritiqueAI: dispose] Failed to save threads:", err)
          );
          originalDispose.call(thread);
        };

        await saveThreads(context, activeThreads);

        console.log("Successfully created comment thread");
        return thread;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error("Error in critiqueAI.addComment:", errorMsg, error);
        vscode.window.showErrorMessage(`Failed to add comment: ${errorMsg}`);
        throw error;
      }
    }
  );

  context.subscriptions.push(disposable);

  registerCritiqueChatParticipant(context, reviewIcon);
}

export function deactivate() {}

async function resolveText(): Promise<string> {
  const value = await vscode.window.showInputBox({
    title: "Comment text",
    prompt: "Enter the comment text for the new thread",
    validateInput: (input) =>
      input.trim().length === 0 ? "Comment text is required" : undefined,
  });

  if (!value) {
    throw new Error("Comment creation cancelled because no text was provided.");
  }

  return value;
}

async function resolveUri(
  args: AddCommentArgs
): Promise<vscode.Uri | undefined> {
  if (args.path) {
    const uriFromPath = await uriFromWorkspacePath(args.path);
    if (uriFromPath) {
      return uriFromPath;
    }
  }

  const activeEditor = vscode.window.activeTextEditor;
  return activeEditor?.document.uri;
}

async function uriFromWorkspacePath(
  inputPath: string
): Promise<vscode.Uri | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }

  const normalized = inputPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (const folder of folders) {
    let candidate = folder.uri;
    for (const segment of segments) {
      candidate = vscode.Uri.joinPath(candidate, segment);
    }

    try {
      await vscode.workspace.fs.stat(candidate);
      return candidate;
    } catch {
      continue;
    }
  }

  return undefined;
}

function resolveRange(
  serialized: SerializedRange | undefined,
  document: vscode.TextDocument
): vscode.Range {
  if (serialized) {
    const start = new vscode.Position(
      serialized.startLine,
      serialized.startCharacter
    );
    const end = new vscode.Position(
      serialized.endLine,
      serialized.endCharacter
    );
    return new vscode.Range(start, end);
  }

  const activeEditor = vscode.window.activeTextEditor;
  if (
    activeEditor &&
    activeEditor.document.uri.toString() === document.uri.toString()
  ) {
    const selection = activeEditor.selection;
    if (!selection.isEmpty) {
      return selection;
    }
    return new vscode.Range(selection.start, selection.start);
  }

  return new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
}

function describeUri(uri: vscode.Uri): string {
  const relative = vscode.workspace.asRelativePath(uri, false);
  if (relative && relative !== uri.toString()) {
    return relative;
  }

  if (uri.scheme === "untitled") {
    return uri.path || "untitled";
  }

  if (uri.fsPath) {
    return uri.fsPath;
  }

  return uri.toString();
}

async function restoreThreads(
  context: vscode.ExtensionContext,
  controller: vscode.CommentController,
  activeThreads: Map<string, vscode.CommentThread>,
  reviewIcon: vscode.Uri
): Promise<void> {
  const stored = await loadThreadsFromFile();

  console.log(
    `[CritiqueAI: restoreThreads] Attempting to restore ${stored.length} threads`
  );
  console.log(
    "[CritiqueAI: restoreThreads] Stored data:",
    JSON.stringify(stored, null, 2)
  );

  for (const threadData of stored) {
    try {
      // Skip threads that are marked as done or ignored
      if (threadData.status === "done" || threadData.status === "ignore") {
        console.log(
          `[CritiqueAI: restoreThreads] Skipping thread with status: ${threadData.status}`
        );
        continue;
      }

      const uri = vscode.Uri.parse(threadData.uri);
      const range = new vscode.Range(
        new vscode.Position(
          threadData.range.startLine,
          threadData.range.startCharacter
        ),
        new vscode.Position(
          threadData.range.endLine,
          threadData.range.endCharacter
        )
      );

      const thread = controller.createCommentThread(uri, range, []);
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      thread.label = getThreadLabel(threadData.priority);
      thread.canReply = true;
      thread.contextValue = threadData.status; // Preserve status in contextValue

      const storedId = threadData.id ?? randomUUID();
      threadData.id = storedId;
      const issueId = ensureIssueId(thread, storedId);

      thread.comments = threadData.comments.map((c) => ({
        body: new vscode.MarkdownString(c.text),
        author: {
          name: c.author,
          iconPath: c.author === threadData.author ? reviewIcon : undefined,
        },
        mode: vscode.CommentMode.Preview,
        contextValue: "critiqueAI.comment",
        command: {
          title: "Send to Copilot Chat",
          command: "critiqueAI.sendCommentToAgent",
          arguments: [issueId],
        },
      }));

      // Handle thread disposal (when user deletes it via UI)
      const originalDispose = thread.dispose;
      thread.dispose = () => {
        activeThreads.delete(issueId);
        saveThreads(context, activeThreads).catch((err) =>
          console.error("[CritiqueAI: dispose] Failed to save threads:", err)
        );
        originalDispose.call(thread);
      };

      console.log(
        `[CritiqueAI: restoreThreads] Successfully restored thread: ${issueId}`
      );
    } catch (error) {
      console.error(
        "[CritiqueAI: restoreThreads] Failed to restore thread:",
        error
      );
    }
  }

  console.log(
    `[CritiqueAI: restoreThreads] Restoration complete. ${activeThreads.size} threads now active.`
  );

  // Open the Comments panel if there are threads to show
  if (activeThreads.size > 0) {
    vscode.commands.executeCommand("workbench.panel.comments.view.focus");
  }
}

async function saveThreads(
  context: vscode.ExtensionContext,
  activeThreads: Map<string, vscode.CommentThread>
): Promise<void> {
  console.log(
    `[CritiqueAI:saveThreads] Saving ${activeThreads.size} active threads`
  );

  // Load existing threads to preserve done/ignored ones
  const existingThreads = await loadThreadsFromFile();
  const preservedThreads = existingThreads.filter((t) => t.status === "ignore");

  const activeThreadsData: StoredThread[] = [];

  for (const [issueId, thread] of activeThreads.entries()) {
    if (!thread.range) {
      continue;
    }

    const comments = thread.comments.map((c) => ({
      text: typeof c.body === "string" ? c.body : c.body.value,
      author: c.author?.name || "Unknown",
    }));

    // Extract priority from label and get author from first comment
    const priority = getPriorityFromLabel(thread.label);
    const author = thread.comments[0]?.author?.name || "unknown";
    const status = thread.contextValue as "done" | "ignore" | undefined;

    if (status === "done") {
      continue;
    }

    activeThreadsData.push({
      id: issueId,
      uri: thread.uri.toString(),
      range: {
        startLine: thread.range.start.line,
        startCharacter: thread.range.start.character,
        endLine: thread.range.end.line,
        endCharacter: thread.range.end.character,
      },
      comments,
      author,
      priority,
      status,
    });
  }

  // Combine active threads with preserved done/ignored threads
  const allThreads = [...activeThreadsData, ...preservedThreads];

  console.log(
    `[CritiqueAI: saveThreads] Persisting ${allThreads.length} threads to file (${activeThreadsData.length} active, ${preservedThreads.length} done/ignored)`
  );

  await saveThreadsToFile(allThreads);
}

async function updatePersistedThreadStatus(
  issueId: string,
  status: "done" | "ignore"
): Promise<boolean> {
  const threads = await loadThreadsFromFile();
  if (status === "done") {
    const filteredThreads = threads.filter((thread) => thread.id !== issueId);
    if (filteredThreads.length === threads.length) {
      return false;
    }
    await saveThreadsToFile(filteredThreads);
    console.log(
      `[CritiqueAI: updatePersistedThreadStatus] Removed persisted thread ${issueId}`
    );
    return true;
  }

  let found = false;
  let requiresWrite = false;

  const updatedThreads = threads.map((thread) => {
    if (thread.id === issueId) {
      found = true;
      if (thread.status === status) {
        return thread;
      }
      requiresWrite = true;
      return { ...thread, status } as StoredThread;
    }
    return thread;
  });

  if (!found) {
    return false;
  }

  if (!requiresWrite) {
    return true;
  }

  await saveThreadsToFile(updatedThreads);
  console.log(
    `[CritiqueAI: updatePersistedThreadStatus] Marked thread ${issueId} as ${status}`
  );
  return true;
}

function getStorageFilePath(): vscode.Uri | undefined {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    console.warn("[CritiqueAI: getStorageFilePath] No workspace folder found");
    vscode.window.showWarningMessage(
      "Critique AI requires a workspace folder to be open. Please open a folder (File > Open Folder) to use this extension."
    );
    return undefined;
  }
  return vscode.Uri.joinPath(
    workspaceFolders[0].uri,
    ".vscode",
    "critiqueAI.json"
  );
}

async function loadThreadsFromFile(): Promise<StoredThread[]> {
  const filePath = getStorageFilePath();
  if (!filePath) {
    return [];
  }

  try {
    const fileData = await vscode.workspace.fs.readFile(filePath);
    const jsonString = Buffer.from(fileData).toString("utf8");
    const threads = JSON.parse(jsonString) as Array<
      StoredThread & { id?: string }
    >;
    for (const thread of threads) {
      if (!thread.id) {
        thread.id = randomUUID();
      }
    }
    console.log(
      `[CritiqueAI: loadThreadsFromFile] Loaded ${threads.length} threads from ${filePath.fsPath}`
    );
    return threads as StoredThread[];
  } catch (error) {
    if (error instanceof vscode.FileSystemError) {
      console.log(
        `[CritiqueAI: loadThreadsFromFile] No existing file found at ${filePath.fsPath}`
      );
    } else {
      console.error("[loadThreadsFromFile] Error reading threads file:", error);
    }
    return [];
  }
}

async function saveThreadsToFile(threads: StoredThread[]): Promise<void> {
  const filePath = getStorageFilePath();
  if (!filePath) {
    console.error("[saveThreadsToFile] Cannot save - no workspace folder");
    return;
  }

  try {
    const directoryUri = vscode.Uri.file(path.dirname(filePath.fsPath));
    await vscode.workspace.fs.createDirectory(directoryUri);

    const jsonString = JSON.stringify(threads, null, 2);
    const fileData = Buffer.from(jsonString, "utf8");
    await vscode.workspace.fs.writeFile(filePath, fileData);
    console.log(
      `[CritiqueAI: saveThreadsToFile] Successfully saved ${threads.length} threads to ${filePath.fsPath}`
    );
  } catch (error) {
    console.error(
      "[CritiqueAI: saveThreadsToFile] Error writing threads file:",
      error
    );
    vscode.window.showErrorMessage(`Failed to save comment threads: ${error}`);
  }
}
