import {
  BROWSER_EXTENSION_VERSION,
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  MCP_COMPANION_PACKAGE_NAME,
} from './version.ts';

const required = <T extends Element>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing settings element: ${selector}`);
  return element;
};
const extensionId = chrome.runtime.id;
required<HTMLElement>('#extension-id').textContent = extensionId;
const prompt = `请为我配置 CoSpace 浏览器 MCP Companion。\n\n1. 首次配置时，使用 Node.js 22.22.2 或更新版本，运行：npx --prefer-online -y ${MCP_COMPANION_PACKAGE_NAME} install-host ${extensionId}\n2. 将以下 MCP server 配置添加到当前 Agent 的配置中：\n${JSON.stringify({ mcpServers: { cospace: { command: 'npx', args: ['--prefer-online', '-y', MCP_COMPANION_PACKAGE_NAME, 'mcp'] } } }, null, 2)}\n3. 保留已有配置；不要覆盖其他 MCP server。\n4. 安装后重启 Agent。扩展会自动连接；若要排查，可在扩展设置页手动检查连接。更新 Companion 后，重新运行第 1 步以更新本地 Native Host。`;
required<HTMLTextAreaElement>('#agent-prompt').value = prompt;
const checkBridge = async () => {
  const status = required<HTMLElement>('#status');
  status.textContent = '正在检查桥接…';
  let result;
  try {
    result = await chrome.runtime.sendMessage({ type: 'bridge-ping' });
  } catch {
    status.textContent = '桥接请求失败。请确认 Native Messaging Host 已安装，然后重试。';
    return;
  }
  if (result?.ok) {
    const companionVersion = result.result?.companionVersion;
    const protocolVersion = result.result?.protocolVersion;
    if (typeof companionVersion !== 'string' || !Number.isSafeInteger(protocolVersion)) {
      status.textContent = `桥接已响应，但无法确认 Native Host 版本或协议（扩展 ${BROWSER_EXTENSION_VERSION}）。请更新本地 Companion 后重新连接。`;
    } else if (
      typeof result.result?.negotiatedProtocolVersion === 'number' &&
      (result.result.negotiatedProtocolVersion < BRIDGE_PROTOCOL_MIN_SUPPORTED ||
        result.result.negotiatedProtocolVersion > BRIDGE_PROTOCOL_MAX_SUPPORTED)
    ) {
      status.textContent = '桥接返回了扩展无法使用的协议版本。请更新扩展后重试。';
    } else {
      const negotiated = result.result?.negotiatedProtocolVersion ?? protocolVersion;
      status.textContent = `桥接已连接（扩展 ${BROWSER_EXTENSION_VERSION} · Companion ${companionVersion} · 协议 ${negotiated}）。`;
    }
  } else if (result?.code === 'UPDATE_EXTENSION') {
    status.textContent =
      '当前 Native Host 需要更新版扩展。请在 chrome://extensions 更新或重新加载 CoSpace 扩展后重试。';
  } else if (result?.code === 'UPDATE_COMPANION') {
    status.textContent =
      '扩展需要更新版 MCP Companion / Native Host。请从此页复制提示，重新运行安装命令后重启 Agent。';
  } else if (result?.code === 'BRIDGE_PROTOCOL_MISMATCH') {
    status.textContent =
      '扩展与 MCP Companion 的桥接协议版本不兼容。请从此页复制提示，升级 MCP Companion 后重试。';
  } else if (result?.code === 'EXTENSION_OFFLINE') {
    status.textContent = '本机 MCP Companion 尚未连接。请先连接 Agent 的 MCP server，再检查桥接。';
  } else {
    status.textContent = '桥接不可用。请检查 Native Host 安装和 Agent 配置后重试。';
  }
};
required<HTMLButtonElement>('#check').addEventListener('click', () => void checkBridge());
void checkBridge();

const backupLimit = 32 * 1024 * 1024;
const backupStatus = required<HTMLElement>('#backup-status');
const backupInput = required<HTMLInputElement>('#backup-file');
const backupImport = required<HTMLButtonElement>('#backup-import');
const backupExport = required<HTMLButtonElement>('#backup-export');
const backupErrorText = (code: unknown): string =>
  ({
    ALREADY_EXISTS: '当前浏览器资料库已有 CoSpace 数据。为防止覆盖，只能恢复到空资料库。',
    INVALID_INPUT: '备份文件无效或版本不受支持。',
    LIMIT_EXCEEDED: '备份文件超过 32 MB。',
    RESULT_TOO_LARGE: '当前浏览器资料超过单个备份文件的 32 MB 上限。',
  })[typeof code === 'string' ? code : ''] || '备份操作失败，请重试。';

backupExport.addEventListener('click', async () => {
  backupExport.disabled = true;
  backupStatus.textContent = '正在生成备份…';
  try {
    const response = await chrome.runtime.sendMessage({ type: 'backup-export' });
    if (!response?.ok) {
      backupStatus.textContent = backupErrorText(response?.code);
      return;
    }
    const blob = new Blob([response.result], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cospace-browser-backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    backupStatus.textContent = '备份已下载。请将文件保存在安全的位置。';
  } catch {
    backupStatus.textContent = '无法联系扩展后台，请重新打开设置页后重试。';
  } finally {
    backupExport.disabled = false;
  }
});

backupInput.addEventListener('change', () => {
  const file = backupInput.files?.item(0) ?? null;
  backupImport.disabled = !file || file.size > backupLimit;
  if (file && file.size > backupLimit) backupStatus.textContent = '备份文件超过 32 MB。';
  else if (file)
    backupStatus.textContent = `已选择 ${file.name}。恢复仅适用于空的 CoSpace 浏览器资料库。`;
});

backupImport.addEventListener('click', async () => {
  const file = backupInput.files?.item(0) ?? null;
  if (!file) return;
  if (file.size > backupLimit) {
    backupStatus.textContent = '备份文件超过 32 MB。';
    return;
  }
  if (
    !window.confirm('恢复会把备份写入当前空的 CoSpace 浏览器资料库。已有资料库不会被覆盖。继续吗？')
  )
    return;
  backupImport.disabled = true;
  backupStatus.textContent = '正在验证并恢复备份…';
  try {
    const backupText = await file.text();
    const response = await chrome.runtime.sendMessage({ type: 'backup-import', backupText });
    if (!response?.ok) {
      backupStatus.textContent = backupErrorText(response?.code);
      return;
    }
    backupStatus.textContent = `恢复完成：${response.result.documents} 份文档、${response.result.folders} 个文件夹。`;
    backupInput.value = '';
  } catch {
    backupStatus.textContent = '备份文件无法读取或扩展后台不可用。请确认资料库为空后重试。';
  } finally {
    const currentFile = backupInput.files?.item(0) ?? null;
    backupImport.disabled = !currentFile || currentFile.size > backupLimit;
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
