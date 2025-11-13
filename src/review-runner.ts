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
      `You have access to the following language model tools that you MUST use to perform the review:\n` +
      `- \`${TOOL_NAME_START_REVIEW}\`: Call this first to start the review session\n` +
      `- \`${TOOL_NAME_ADD_COMMENT}\`: Call this to add each review comment/issue\n` +
      `- \`${TOOL_NAME_RESOLVE}\`: Call this to mark an issue as resolved\n\n` +
      `IMPORTANT: You must actually invoke these tools. Do not just describe what you found - ` +
      `use the ${TOOL_NAME_ADD_COMMENT} tool for each issue you identify.`;
    const instructions = [
      "You already have access to the files in scope via the provided references; read them directly and never ask the user to paste file contents.",
      toolGuidance,
      "After using the tools to file issues, provide a brief summary of what you found.",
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

    const requiredToolNames = [
      TOOL_NAME_START_REVIEW,
      TOOL_NAME_ADD_COMMENT,
      TOOL_NAME_RESOLVE,
    ];
    const availableToolInfos = vscode.lm.tools.filter((info) =>
      requiredToolNames.includes(info.name)
    );

    if (availableToolInfos.length !== requiredToolNames.length) {
      const missing = requiredToolNames.filter(
        (name) => !availableToolInfos.some((info) => info.name === name)
      );
      console.warn(
        `[CritiqueAI:chat] Missing tool metadata for: ${missing.join(", ")}`
      );
    }

    const chatTools: vscode.LanguageModelChatTool[] = availableToolInfos.map(
      (info) => ({
        name: info.name,
        description: info.description,
        inputSchema: info.inputSchema,
      })
    );

    const conversation: vscode.LanguageModelChatMessage[] = [...messages];
    let hasDisplayedContent = false;

    try {
      let iteration = 0;
      while (!token.isCancellationRequested) {
        stream.progress("Requesting review from language model...");
        const response = await model.sendRequest(
          conversation,
          {
            tools: chatTools,
            toolMode: vscode.LanguageModelChatToolMode.Auto,
          },
          token
        );

        const assistantParts: Array<
          vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart
        > = [];
        const toolCalls: vscode.LanguageModelToolCallPart[] = [];

        for await (const part of response.stream) {
          if (part instanceof vscode.LanguageModelTextPart) {
            const textValue = part.value ?? "";
            if (textValue.trim().length > 0) {
              hasDisplayedContent = true;
              stream.markdown(textValue);
            }
            assistantParts.push(part);
          } else if (part instanceof vscode.LanguageModelToolCallPart) {
            assistantParts.push(part);
            toolCalls.push(part);
          }
        }

        if (assistantParts.length > 0) {
          conversation.push(
            vscode.LanguageModelChatMessage.Assistant(assistantParts)
          );
        }

        if (toolCalls.length === 0) {
          break;
        }

        if (!request.toolInvocationToken) {
          stream.markdown(
            "Critique AI could not invoke its tools because no invocation token was provided."
          );
          console.error(
            "[CritiqueAI:chat] Missing toolInvocationToken; cannot invoke tools."
          );
          break;
        }

        for (const call of toolCalls) {
          try {
            const toolResult = await vscode.lm.invokeTool(
              call.name,
              {
                input: call.input,
                toolInvocationToken: request.toolInvocationToken,
              },
              token
            );

            conversation.push(
              vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart(
                  call.callId,
                  toolResult.content
                ),
              ])
            );
          } catch (toolError) {
            console.error(
              `[CritiqueAI:chat] Tool invocation failed for ${call.name}`,
              toolError
            );
            stream.markdown(
              `Critique AI could not invoke tool \`${call.name}\`: ${String(
                toolError
              )}`
            );
            return { metadata: { command } } satisfies vscode.ChatResult;
          }
        }

        iteration += 1;
        if (iteration > 5) {
          console.warn(
            "[CritiqueAI:chat] Exceeded maximum tool iterations; stopping loop."
          );
          break;
        }
      }

      if (!hasDisplayedContent) {
        stream.markdown(
          "Review complete. Check the Comments panel for any issues found."
        );
      }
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

export const REVIEW_CONSTANTS = {
  CHAT_PARTICIPANT_ID,
  REVIEW_AGENT_AUTHOR,
  DEFAULT_CHAT_COMMAND,
  TOOL_NAME_START_REVIEW,
  TOOL_NAME_ADD_COMMENT,
  TOOL_NAME_RESOLVE,
};
