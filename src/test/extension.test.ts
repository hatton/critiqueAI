import * as assert from "assert";
import * as vscode from "vscode";

suite("Critique AI comment command", () => {
  test("creates a comment thread with provided arguments", async () => {
    const doc = await vscode.workspace.openTextDocument({
      content: "review target line\n",
      language: "plaintext",
    });
    await vscode.window.showTextDocument(doc);

    const thread = await vscode.commands.executeCommand<vscode.CommentThread>(
      "critiqueAI.addComment",
      {
        uri: doc.uri.toString(),
        range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 5 },
        text: "Test thread from suite.",
        author: "Test Agent",
      }
    );

    assert.ok(thread, "command should return a comment thread");
    assert.strictEqual(
      thread.uri.toString(),
      doc.uri.toString(),
      "thread should target requested file"
    );
    assert.strictEqual(
      thread.comments.length,
      1,
      "thread should contain a single comment"
    );
    assert.strictEqual(thread.comments[0]?.author?.name, "Test Agent");
    const comment = thread.comments[0];
    assert.ok(comment, "thread should contain a comment instance");
    const buttonComment = comment as vscode.Comment & {
      command?: vscode.Command;
    };
    assert.strictEqual(
      buttonComment.contextValue,
      "critiqueAI.comment",
      "comment context value should enable Send To Agent action"
    );
    assert.ok(
      buttonComment.command,
      "comment should surface a send-to-agent command button"
    );
    assert.strictEqual(
      buttonComment.command?.command,
      "critiqueAI.sendCommentToAgent",
      "comment button should trigger the send-to-agent command"
    );
    const payload = buttonComment.command?.arguments?.[0] as
      | {
          uri: string;
          range: {
            startLine: number;
            startCharacter: number;
            endLine: number;
            endCharacter: number;
          };
          text: string;
          author?: string;
        }
      | undefined;

    assert.ok(payload, "comment button should supply a payload argument");
    assert.strictEqual(payload?.text, "Test thread from suite.");
    assert.strictEqual(payload?.author, "Test Agent");

    const result = await vscode.commands.executeCommand<{
      prompt: string;
      chatOpened: boolean;
    }>("critiqueAI.sendCommentToAgent", payload);

    const menuResult = await vscode.commands.executeCommand<{
      prompt: string;
      chatOpened: boolean;
    }>("critiqueAI.sendCommentToAgent", { comment, thread });

    assert.ok(result, "send-to-agent command should return a result");
    assert.ok(
      result?.prompt.includes("Test thread from suite."),
      "prompt should include comment body"
    );
    assert.strictEqual(
      typeof result?.chatOpened,
      "boolean",
      "chatOpened flag should be boolean"
    );
    assert.ok(menuResult, "menu-invoked pathway should also return a result");
    thread.dispose();
  });
});
