import {
  BROWSER_EXTENSION_VERSION,
  BRIDGE_PROTOCOL_VERSION,
  MCP_COMPANION_PACKAGE_NAME,
} from './version.ts';

const required = <T extends Element>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing settings element: ${selector}`);
  return element;
};
const extensionId = chrome.runtime.id;
required<HTMLElement>('#extension-id').textContent = extensionId;
const prompt = `请为我配置 CoSpace 浏览器 MCP Companion。\n\n1. 使用 Node.js 22.22.2 或更新版本，运行：npx -y ${MCP_COMPANION_PACKAGE_NAME} install-host ${extensionId}\n2. 将以下 MCP server 配置添加到当前 Agent 的配置中：\n${JSON.stringify({ mcpServers: { cospace: { command: 'npx', args: ['-y', MCP_COMPANION_PACKAGE_NAME, 'mcp'] } } }, null, 2)}\n3. 保留已有配置；不要覆盖其他 MCP server。\n4. 安装后告诉我重启 Agent，并在 CoSpace 扩展设置页点击“检查连接”。`;
required<HTMLTextAreaElement>('#agent-prompt').value = prompt;
required<HTMLButtonElement>('#check').addEventListener('click', async () => {
  const status = required<HTMLElement>('#status');
  status.textContent = '正在检查桥接…';
  let result;
  try {
    result = await chrome.runtime.sendMessage({ type: 'bridge-ping' });
  } catch (error) {
    status.textContent = `桥接不可用：${error instanceof Error ? error.message : '未知错误'}`;
    return;
  }
  if (result?.ok) {
    const companionVersion = result.result?.companionVersion;
    const protocolVersion = result.result?.protocolVersion;
    if (typeof companionVersion !== 'string' || !Number.isSafeInteger(protocolVersion)) {
      status.textContent = `桥接已响应，但无法确认 Native Host 版本或协议（扩展 ${BROWSER_EXTENSION_VERSION}）。请更新本地 Companion 后重新连接。`;
    } else if (protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
      status.textContent = `扩展与 Native Host 协议不兼容（扩展协议 ${BRIDGE_PROTOCOL_VERSION} · Host 协议 ${protocolVersion}）。请更新本地 Companion 后重试。`;
    } else {
      status.textContent = `桥接已连接（扩展 ${BROWSER_EXTENSION_VERSION} · Companion ${companionVersion} · 协议 ${protocolVersion}）。`;
    }
  } else if (result?.code === 'BRIDGE_PROTOCOL_MISMATCH') {
    status.textContent =
      '扩展与 MCP Companion 的桥接协议版本不兼容。请从此页复制提示，升级 MCP Companion 后重试。';
  } else {
    status.textContent = `桥接不可用：${result?.error || '请检查 Native Host 安装'}`;
  }
});
const copyButton = required<HTMLButtonElement>('#copy-prompt');
copyButton.addEventListener('click', async () => {
  const status = required<HTMLElement>('#copy-status');
  try {
    await navigator.clipboard.writeText(prompt);
    status.textContent = '安装提示已复制。';
    copyButton.dataset.copied = 'true';
  } catch {
    status.textContent = '复制失败，请手动选择并复制上方提示。';
    copyButton.dataset.copied = 'false';
  }
});
