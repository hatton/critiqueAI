import * as vscode from "vscode";

const CORE_REVIEW_PROMPT_PLACEHOLDER = "<scope-statement>";
const DEFAULT_CHAT_COMMAND = "critique-file";

let extensionContextRef: vscode.ExtensionContext | undefined;
let coreReviewPromptTemplate: string | undefined;

export type ReviewContextPayload = {
  scopeSummary: string;
  scopeStatement: string;
  references?: vscode.Uri[];
};

type ScopeInfo = {
  scopeSummary: string;
  scopeStatement: string;
  references?: vscode.Uri[];
};

/**
 * Initialize the prompt builder with the extension context.
 * Must be called during extension activation.
 */
export function initializePromptBuilder(
  context: vscode.ExtensionContext
): void {
  extensionContextRef = context;
}

/**
 * Build the context payload for the review based on the command.
 */
export async function buildReviewContextPayload(
  command: string,
  _request: vscode.ChatRequest
): Promise<ReviewContextPayload | undefined> {
  const normalized = command ?? DEFAULT_CHAT_COMMAND;
  let scopeInfo: ScopeInfo | undefined;
  switch (normalized) {
    case "critique-file":
      scopeInfo = buildActiveFileScope();
      break;
    case "critique-before-commit":
      scopeInfo = {
        scopeSummary: "Review all uncommitted work",
        scopeStatement:
          "use git to find all changes that haven't been committed yet, then review them",
      };
      break;
    case "critique-before-pr":
      scopeInfo = {
        scopeSummary: "Review changes intended for the next pull request",
        scopeStatement:
          "use git to collect all changes compared to the default branch, then review them",
      };
      break;
    default:
      console.warn(
        `[CritiqueAI:chat] Unknown command '${command}', falling back to active file.`
      );
      scopeInfo = buildActiveFileScope();
      break;
  }

  if (!scopeInfo) {
    return undefined;
  }

  return {
    scopeSummary: scopeInfo.scopeSummary,
    scopeStatement: scopeInfo.scopeStatement,
    references: scopeInfo.references,
  };
}

/**
 * Load the core review prompt and replace the scope placeholder.
 */
export async function loadCoreReviewPrompt(
  scopeStatement: string
): Promise<string> {
  const template = await getCoreReviewPromptTemplate();
  if (!template.includes(CORE_REVIEW_PROMPT_PLACEHOLDER)) {
    return template;
  }
  return template.replace(
    new RegExp(CORE_REVIEW_PROMPT_PLACEHOLDER, "g"),
    scopeStatement
  );
}

/**
 * Get the core review prompt template, loading it from disk if needed.
 */
async function getCoreReviewPromptTemplate(): Promise<string> {
  if (coreReviewPromptTemplate !== undefined) {
    return coreReviewPromptTemplate;
  }

  if (!extensionContextRef) {
    throw new Error(
      "CritiqueAI: Extension context missing while loading core review prompt."
    );
  }

  const candidates = [
    vscode.Uri.joinPath(
      extensionContextRef.extensionUri,
      "core-review-prompt.md"
    ),
    vscode.Uri.joinPath(
      extensionContextRef.extensionUri,
      "src",
      "core-review-prompt.md"
    ),
  ];

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const fileData = await vscode.workspace.fs.readFile(candidate);
      coreReviewPromptTemplate = Buffer.from(fileData).toString("utf8");
      return coreReviewPromptTemplate;
    } catch (error) {
      lastError = error;
    }
  }

  console.error(
    "[CritiqueAI: corePrompt] Unable to read core-review-prompt.md",
    lastError
  );
  throw new Error(
    "CritiqueAI: core-review-prompt.md could not be loaded from the extension."
  );
}

/**
 * Build the scope information for the active file.
 */
function buildActiveFileScope(): ScopeInfo | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    console.warn("[CritiqueAI: buildActiveFileScope] No active editor found.");
    return {
      scopeSummary: "Review the active file",
      scopeStatement:
        "confirm which file the user wants reviewed before proceeding",
    };
  }

  const fileUri = editor.document.uri;
  let filePath = vscode.workspace.asRelativePath(fileUri, false);

  // If asRelativePath returns a URI string (file isn't in workspace), use the fsPath
  if (filePath === fileUri.toString() || filePath.startsWith("file:")) {
    filePath = fileUri.fsPath;
  }

  // Make it clear this is a relative path
  if (
    !filePath.startsWith("./") &&
    !filePath.startsWith("/") &&
    !filePath.includes(":\\")
  ) {
    filePath = "./" + filePath;
  }

  return {
    scopeSummary: `Review active file ${filePath}`,
    scopeStatement: `Review the file \`${filePath}\`.`,
    references: [fileUri],
  };
}
