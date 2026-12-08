// version.ts
var BROWSER_EXTENSION_VERSION = "0.1.1";
var MCP_COMPANION_PACKAGE_NAME = "@hanfang5057/agent-co-space";
var BRIDGE_PROTOCOL_MIN_SUPPORTED = 1;
var BRIDGE_PROTOCOL_MAX_SUPPORTED = 1;

// settings.ts
var required = (selector) => {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`Missing settings element: ${selector}`);
  return element;
};
var extensionId = chrome.runtime.id;
required("#extension-id").textContent = extensionId;
var prompt = `\u8BF7\u4E3A\u6211\u914D\u7F6E CoSpace \u6D4F\u89C8\u5668 MCP Companion\u3002

1. \u4F7F\u7528 Node.js 22.22.2 \u6216\u66F4\u65B0\u7248\u672C\uFF0C\u8FD0\u884C\uFF1Anpx -y ${MCP_COMPANION_PACKAGE_NAME} install-host ${extensionId}
2. \u5C06\u4EE5\u4E0B MCP server \u914D\u7F6E\u6DFB\u52A0\u5230\u5F53\u524D Agent \u7684\u914D\u7F6E\u4E2D\uFF1A
${JSON.stringify({ mcpServers: { cospace: { command: "npx", args: ["-y", MCP_COMPANION_PACKAGE_NAME, "mcp"] } } }, null, 2)}
3. \u4FDD\u7559\u5DF2\u6709\u914D\u7F6E\uFF1B\u4E0D\u8981\u8986\u76D6\u5176\u4ED6 MCP server\u3002
4. \u5B89\u88C5\u540E\u544A\u8BC9\u6211\u91CD\u542F Agent\uFF0C\u5E76\u5728 CoSpace \u6269\u5C55\u8BBE\u7F6E\u9875\u70B9\u51FB\u201C\u68C0\u67E5\u8FDE\u63A5\u201D\u3002`;
required("#agent-prompt").value = prompt;
required("#check").addEventListener("click", async () => {
  const status = required("#status");
  status.textContent = "\u6B63\u5728\u68C0\u67E5\u6865\u63A5\u2026";
  let result;
  try {
    result = await chrome.runtime.sendMessage({ type: "bridge-ping" });
  } catch {
    status.textContent = "\u6865\u63A5\u8BF7\u6C42\u5931\u8D25\u3002\u8BF7\u786E\u8BA4 Native Messaging Host \u5DF2\u5B89\u88C5\uFF0C\u7136\u540E\u91CD\u8BD5\u3002";
    return;
  }
  if (result?.ok) {
    const companionVersion = result.result?.companionVersion;
    const protocolVersion = result.result?.protocolVersion;
    if (typeof companionVersion !== "string" || !Number.isSafeInteger(protocolVersion)) {
      status.textContent = `\u6865\u63A5\u5DF2\u54CD\u5E94\uFF0C\u4F46\u65E0\u6CD5\u786E\u8BA4 Native Host \u7248\u672C\u6216\u534F\u8BAE\uFF08\u6269\u5C55 ${BROWSER_EXTENSION_VERSION}\uFF09\u3002\u8BF7\u66F4\u65B0\u672C\u5730 Companion \u540E\u91CD\u65B0\u8FDE\u63A5\u3002`;
    } else if (typeof result.result?.negotiatedProtocolVersion === "number" && (result.result.negotiatedProtocolVersion < BRIDGE_PROTOCOL_MIN_SUPPORTED || result.result.negotiatedProtocolVersion > BRIDGE_PROTOCOL_MAX_SUPPORTED)) {
      status.textContent = "\u6865\u63A5\u8FD4\u56DE\u4E86\u6269\u5C55\u65E0\u6CD5\u4F7F\u7528\u7684\u534F\u8BAE\u7248\u672C\u3002\u8BF7\u66F4\u65B0\u6269\u5C55\u540E\u91CD\u8BD5\u3002";
    } else {
      const negotiated = result.result?.negotiatedProtocolVersion ?? protocolVersion;
      status.textContent = `\u6865\u63A5\u5DF2\u8FDE\u63A5\uFF08\u6269\u5C55 ${BROWSER_EXTENSION_VERSION} \xB7 Companion ${companionVersion} \xB7 \u534F\u8BAE ${negotiated}\uFF09\u3002`;
    }
  } else if (result?.code === "UPDATE_EXTENSION") {
    status.textContent = "\u5F53\u524D Native Host \u9700\u8981\u66F4\u65B0\u7248\u6269\u5C55\u3002\u8BF7\u5728 chrome://extensions \u66F4\u65B0\u6216\u91CD\u65B0\u52A0\u8F7D CoSpace \u6269\u5C55\u540E\u91CD\u8BD5\u3002";
  } else if (result?.code === "UPDATE_COMPANION") {
    status.textContent = "\u6269\u5C55\u9700\u8981\u66F4\u65B0\u7248 MCP Companion / Native Host\u3002\u8BF7\u4ECE\u6B64\u9875\u590D\u5236\u63D0\u793A\uFF0C\u91CD\u65B0\u8FD0\u884C\u5B89\u88C5\u547D\u4EE4\u540E\u91CD\u542F Agent\u3002";
  } else if (result?.code === "BRIDGE_PROTOCOL_MISMATCH") {
    status.textContent = "\u6269\u5C55\u4E0E MCP Companion \u7684\u6865\u63A5\u534F\u8BAE\u7248\u672C\u4E0D\u517C\u5BB9\u3002\u8BF7\u4ECE\u6B64\u9875\u590D\u5236\u63D0\u793A\uFF0C\u5347\u7EA7 MCP Companion \u540E\u91CD\u8BD5\u3002";
  } else if (result?.code === "EXTENSION_OFFLINE") {
    status.textContent = "\u672C\u673A MCP Companion \u5C1A\u672A\u8FDE\u63A5\u3002\u8BF7\u5148\u8FDE\u63A5 Agent \u7684 MCP server\uFF0C\u518D\u68C0\u67E5\u6865\u63A5\u3002";
  } else {
    status.textContent = "\u6865\u63A5\u4E0D\u53EF\u7528\u3002\u8BF7\u68C0\u67E5 Native Host \u5B89\u88C5\u548C Agent \u914D\u7F6E\u540E\u91CD\u8BD5\u3002";
  }
});
var backupLimit = 32 * 1024 * 1024;
var backupStatus = required("#backup-status");
var backupInput = required("#backup-file");
var backupImport = required("#backup-import");
var backupExport = required("#backup-export");
var backupErrorText = (code) => ({
  ALREADY_EXISTS: "\u5F53\u524D\u6D4F\u89C8\u5668\u8D44\u6599\u5E93\u5DF2\u6709 CoSpace \u6570\u636E\u3002\u4E3A\u9632\u6B62\u8986\u76D6\uFF0C\u53EA\u80FD\u6062\u590D\u5230\u7A7A\u8D44\u6599\u5E93\u3002",
  INVALID_INPUT: "\u5907\u4EFD\u6587\u4EF6\u65E0\u6548\u6216\u7248\u672C\u4E0D\u53D7\u652F\u6301\u3002",
  LIMIT_EXCEEDED: "\u5907\u4EFD\u6587\u4EF6\u8D85\u8FC7 32 MB\u3002",
  RESULT_TOO_LARGE: "\u5F53\u524D\u6D4F\u89C8\u5668\u8D44\u6599\u8D85\u8FC7\u5355\u4E2A\u5907\u4EFD\u6587\u4EF6\u7684 32 MB \u4E0A\u9650\u3002"
})[typeof code === "string" ? code : ""] || "\u5907\u4EFD\u64CD\u4F5C\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002";
backupExport.addEventListener("click", async () => {
  backupExport.disabled = true;
  backupStatus.textContent = "\u6B63\u5728\u751F\u6210\u5907\u4EFD\u2026";
  try {
    const response = await chrome.runtime.sendMessage({ type: "backup-export" });
    if (!response?.ok) {
      backupStatus.textContent = backupErrorText(response?.code);
      return;
    }
    const blob = new Blob([response.result], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `cospace-browser-backup-${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1e3);
    backupStatus.textContent = "\u5907\u4EFD\u5DF2\u4E0B\u8F7D\u3002\u8BF7\u5C06\u6587\u4EF6\u4FDD\u5B58\u5728\u5B89\u5168\u7684\u4F4D\u7F6E\u3002";
  } catch {
    backupStatus.textContent = "\u65E0\u6CD5\u8054\u7CFB\u6269\u5C55\u540E\u53F0\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u8BBE\u7F6E\u9875\u540E\u91CD\u8BD5\u3002";
  } finally {
    backupExport.disabled = false;
  }
});
backupInput.addEventListener("change", () => {
  const file = backupInput.files?.item(0) ?? null;
  backupImport.disabled = !file || file.size > backupLimit;
  if (file && file.size > backupLimit) backupStatus.textContent = "\u5907\u4EFD\u6587\u4EF6\u8D85\u8FC7 32 MB\u3002";
  else if (file)
    backupStatus.textContent = `\u5DF2\u9009\u62E9 ${file.name}\u3002\u6062\u590D\u4EC5\u9002\u7528\u4E8E\u7A7A\u7684 CoSpace \u6D4F\u89C8\u5668\u8D44\u6599\u5E93\u3002`;
});
backupImport.addEventListener("click", async () => {
  const file = backupInput.files?.item(0) ?? null;
  if (!file) return;
  if (file.size > backupLimit) {
    backupStatus.textContent = "\u5907\u4EFD\u6587\u4EF6\u8D85\u8FC7 32 MB\u3002";
    return;
  }
  if (!window.confirm("\u6062\u590D\u4F1A\u628A\u5907\u4EFD\u5199\u5165\u5F53\u524D\u7A7A\u7684 CoSpace \u6D4F\u89C8\u5668\u8D44\u6599\u5E93\u3002\u5DF2\u6709\u8D44\u6599\u5E93\u4E0D\u4F1A\u88AB\u8986\u76D6\u3002\u7EE7\u7EED\u5417\uFF1F"))
    return;
  backupImport.disabled = true;
  backupStatus.textContent = "\u6B63\u5728\u9A8C\u8BC1\u5E76\u6062\u590D\u5907\u4EFD\u2026";
  try {
    const backupText = await file.text();
    const response = await chrome.runtime.sendMessage({ type: "backup-import", backupText });
    if (!response?.ok) {
      backupStatus.textContent = backupErrorText(response?.code);
      return;
    }
    backupStatus.textContent = `\u6062\u590D\u5B8C\u6210\uFF1A${response.result.documents} \u4EFD\u6587\u6863\u3001${response.result.folders} \u4E2A\u6587\u4EF6\u5939\u3002`;
    backupInput.value = "";
  } catch {
    backupStatus.textContent = "\u5907\u4EFD\u6587\u4EF6\u65E0\u6CD5\u8BFB\u53D6\u6216\u6269\u5C55\u540E\u53F0\u4E0D\u53EF\u7528\u3002\u8BF7\u786E\u8BA4\u8D44\u6599\u5E93\u4E3A\u7A7A\u540E\u91CD\u8BD5\u3002";
  } finally {
    const currentFile = backupInput.files?.item(0) ?? null;
    backupImport.disabled = !currentFile || currentFile.size > backupLimit;
  }
});
var copyButton = required("#copy-prompt");
copyButton.addEventListener("click", async () => {
  const status = required("#copy-status");
  try {
    await navigator.clipboard.writeText(prompt);
    status.textContent = "\u5B89\u88C5\u63D0\u793A\u5DF2\u590D\u5236\u3002";
    copyButton.dataset.copied = "true";
  } catch {
    status.textContent = "\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u62E9\u5E76\u590D\u5236\u4E0A\u65B9\u63D0\u793A\u3002";
    copyButton.dataset.copied = "false";
  }
});
