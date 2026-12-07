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
  } catch (error) {
    status.textContent = `\u6865\u63A5\u4E0D\u53EF\u7528\uFF1A${error instanceof Error ? error.message : "\u672A\u77E5\u9519\u8BEF"}`;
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
  } else if (result?.code === "UPDATE_COMPANION" || result?.code === "BRIDGE_PROTOCOL_MISMATCH") {
    status.textContent = "\u6269\u5C55\u9700\u8981\u66F4\u65B0\u7248 MCP Companion / Native Host\u3002\u8BF7\u4ECE\u6B64\u9875\u590D\u5236\u63D0\u793A\uFF0C\u91CD\u65B0\u8FD0\u884C\u5B89\u88C5\u547D\u4EE4\u540E\u91CD\u542F Agent\u3002";
  } else {
    status.textContent = `\u6865\u63A5\u4E0D\u53EF\u7528\uFF1A${result?.error || "\u8BF7\u68C0\u67E5 Native Host \u5B89\u88C5"}`;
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
