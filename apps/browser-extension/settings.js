const extensionId = chrome.runtime.id;
document.querySelector('#extension-id').textContent = extensionId;
const prompt = `请为我配置 CoSpace 浏览器 MCP Companion。\n\n注意：npm 包 @hanfang5057/agent-co-space 尚未发布。如果 npm 提示找不到包，请停止，不要改写 Agent 配置，并告诉我包尚未发布。\n\n1. 使用 Node.js 22.22.2 或更新版本，运行：npx -y @hanfang5057/agent-co-space install-host ${extensionId}\n2. 将以下 MCP server 配置添加到当前 Agent 的配置中：\n${JSON.stringify({ mcpServers: { cospace: { command: 'npx', args: ['-y', '@hanfang5057/agent-co-space', 'mcp'] } } }, null, 2)}\n3. 保留已有配置；不要覆盖其他 MCP server。\n4. 安装后告诉我重启 Agent，并在 CoSpace 扩展设置页点击“检查连接”。`;
document.querySelector('#agent-prompt').value = prompt;
document.querySelector('#check').addEventListener('click', async () => {
  const status = document.querySelector('#status');
  status.textContent = '正在检查桥接…';
  let result;
  try { result = await chrome.runtime.sendMessage({ type: 'bridge-ping' }); }
  catch (error) { status.textContent = `桥接不可用：${error.message}`; return; }
  status.textContent = result?.ok ? `桥接已连接（Host ${result.result?.hostVersion || '版本未知'}）。` : `桥接不可用：${result?.error || '请检查 Native Host 安装'}`;
});
document.querySelector('#copy-prompt').addEventListener('click', async event => {
  const status = document.querySelector('#copy-status');
  try {
    await navigator.clipboard.writeText(prompt);
    status.textContent = '安装提示已复制。';
    event.currentTarget.dataset.copied = 'true';
  } catch {
    status.textContent = '复制失败，请手动选择并复制上方提示。';
    event.currentTarget.dataset.copied = 'false';
  }
});
