/** Canonical agent prompts shared by host integrations and the local review UI. */
export function autonomousReviewPrompt(documentReference: string): string {
  return `请在 CoSpace 中审阅 ${documentReference} 的已接受正文，并提交修改建议；不要处理评论。`;
}

export function commentProcessingPrompt(documentReference: string): string {
  return `请在 CoSpace 中处理 ${documentReference} 的所有待处理评论。`;
}
