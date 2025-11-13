import * as vscode from "vscode";
import {
  buildReviewContextPayload,
  loadCoreReviewPrompt,
} from "./prompt-builder";

const CHAT_PARTICIPANT_ID = "critiqueAI.reviewer";
const REVIEW_AGENT_AUTHOR = "Critique AI Reviewer";
const DEFAULT_CHAT_COMMAND = "critique-file";
const TOOL_NAME_START_REVIEW = "startReview";
const TOOL_NAME_ADD_COMMENT = "addReviewIssue";
const TOOL_NAME_RESOLVE = "resolveIssue";

export function registerCritiqueChatParticipant(
  context: vscode.ExtensionContext,
  reviewIcon: vscode.Uri
): void {
  const handler: vscode.ChatRequestHandler = async (
    request,
    chatContext,
    stream,
    token
  ) => {
    const command = request.command ?? DEFAULT_CHAT_COMMAND;

    let model = request.model;
    if (!model) {
      const [fallback] = await vscode.lm.selectChatModels();
      if (!fallback) {
        stream.markdown(
          "Critique AI could not find an available language model. Ensure GitHub Copilot Chat is enabled."
        );
        return;
      }
      model = fallback;
    }

    stream.progress(`Preparing Critique AI ${command} review...`);

    try {
      await vscode.commands.executeCommand("critiqueAI.startReview", {
        author: REVIEW_AGENT_AUTHOR,
      });
    } catch (error) {
      console.error("[CritiqueAI:chat] Failed to start review", error);
      stream.markdown(
        "Unable to start a Critique AI review session. Check the logs for details."
      );
      throw error;
    }

    const contextPayload = await buildReviewContextPayload(command, request);
    if (!contextPayload) {
      stream.markdown(
        "Critique AI could not determine what to review. Open a file or ensure your repository has staged changes."
      );
      return;
    }

    let reviewProtocolPrompt: string;
    try {
      reviewProtocolPrompt = await loadCoreReviewPrompt(
        contextPayload.scopeStatement
      );
    } catch (error) {
      console.error(
        "[CritiqueAI:chat] Failed to load review protocol instructions",
        error
      );
      stream.markdown(
        "Critique AI could not load its review instructions. Ensure core-review-prompt.md is available."
      );
      return;
    }

    if (contextPayload.references) {
      for (const reference of contextPayload.references) {
        stream.reference(reference);
      }
    }

    const userNotes = request.prompt?.trim();
    const toolGuidance =
      `Tools available: \`${TOOL_NAME_START_REVIEW}\`, \`${TOOL_NAME_ADD_COMMENT}\`, ` +
      `and \`${TOOL_NAME_RESOLVE}\`. These map to the commands ` +
      "`reviewHubAI.startReview`, `reviewHubAI.addComment`, and `reviewHubAI.resolvedIssue`.";
    const instructions = [
      "You are Critique AI, a meticulous code review agent.",
      "Follow the workflow instructions exactly.",
      "When filing issues, prefer concise numbered lists with actionable guidance.",
      "Never skip critical regressions or safety issues.",
      "Only use the provided tools to take actions inside VS Code.",
      "If you need additional context, explain what is missing before responding.",
      toolGuidance,
      reviewProtocolPrompt,
    ].join("\n\n");

    const userNotesSection = userNotes
      ? `\n\nAdditional user notes: ${userNotes}`
      : "";

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(instructions + userNotesSection),
    ];

    console.log("[CritiqueAI:chat] === Message sent to LM ===");
    console.log(instructions + userNotesSection);

    // Provide all available tools - this includes our custom CritiqueAI tools
    // as well as standard VS Code tools for reading files, searching, etc.
    const tools = vscode.lm.tools;

    try {
      await runModelWithTools({
        model,
        messages,
        tools,
        stream,
        token,
        toolToken: request.toolInvocationToken,
      });
    } catch (error) {
      console.error("[CritiqueAI:chat] Model invocation failed", error);
      if (error instanceof vscode.LanguageModelError) {
        stream.markdown(
          `Critique AI could not complete the request: ${error.message}`
        );
      } else {
        throw error;
      }
    }

    return { metadata: { command } } satisfies vscode.ChatResult;
  };

  const participant = vscode.chat.createChatParticipant(
    CHAT_PARTICIPANT_ID,
    handler
  );
  participant.iconPath = reviewIcon;
  context.subscriptions.push(participant);
}

async function runModelWithTools(params: {
  model: vscode.LanguageModelChat;
  messages: vscode.LanguageModelChatMessage[];
  tools: readonly vscode.LanguageModelToolInformation[];
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  toolToken: vscode.ChatParticipantToolToken | undefined;
}): Promise<void> {
  const { model, stream, token, toolToken } = params;
  const maxIterations = 5;
  let iteration = 0;
  const messages = [...params.messages];
  const toolOptions: vscode.LanguageModelChatRequestOptions = {
    tools: params.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    justification: "Critique AI review workflow",
  };

  while (iteration < maxIterations) {
    iteration += 1;
    const response = await model.sendRequest(messages, toolOptions, token);
    let accumulatedText = "";
    const pendingToolCalls: vscode.LanguageModelToolCallPart[] = [];

    for await (const part of response.stream) {
      if (token.isCancellationRequested) {
        return;
      }
      if (part instanceof vscode.LanguageModelTextPart) {
        accumulatedText += part.value;
        if (part.value) {
          stream.markdown(part.value);
        }
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        pendingToolCalls.push(part);
      }
    }

    if (accumulatedText.trim().length > 0) {
      messages.push(vscode.LanguageModelChatMessage.Assistant(accumulatedText));
    }

    if (pendingToolCalls.length === 0) {
      return;
    }

    for (const toolCall of pendingToolCalls) {
      const result = await vscode.lm.invokeTool(
        toolCall.name,
        {
          toolInvocationToken: toolToken,
          input: toolCall.input,
        },
        token
      );

      messages.push(vscode.LanguageModelChatMessage.Assistant([toolCall]));
      messages.push(
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart(
            toolCall.callId,
            result.content as Array<
              | vscode.LanguageModelTextPart
              | vscode.LanguageModelPromptTsxPart
              | unknown
            >
          ),
        ])
      );
    }
  }

  stream.markdown(
    "Critique AI stopped after reaching the maximum number of tool invocations."
  );
}

export const REVIEW_CONSTANTS = {
  CHAT_PARTICIPANT_ID,
  REVIEW_AGENT_AUTHOR,
  DEFAULT_CHAT_COMMAND,
  TOOL_NAME_START_REVIEW,
  TOOL_NAME_ADD_COMMENT,
  TOOL_NAME_RESOLVE,
};
