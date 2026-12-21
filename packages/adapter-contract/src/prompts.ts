/** Canonical agent prompts shared by host integrations and the local review UI. */
export function commentProcessingPrompt(
  documentReference: string,
  commentIds?: readonly string[],
): string {
  const scope =
    commentIds && commentIds.length > 0
      ? `仅处理评论 ID 列表 ${JSON.stringify(commentIds)} 中的待处理评论`
      : '处理所有待处理评论';
  return `请在 CoSpace 中${scope}：${documentReference}。`;
}
