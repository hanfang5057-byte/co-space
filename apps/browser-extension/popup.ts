const state = document.querySelector<HTMLElement>('#connection');
if (!state) throw new Error('Missing connection status element');
void (async () => {
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'review-api',
      method: 'getTreeSnapshot',
    });
    state.textContent = response?.ok
      ? '浏览器中的审阅数据已就绪。'
      : response?.error || '浏览器存储不可用。';
  } catch {
    state.textContent = '扩展后台暂不可用。';
  }
})();
const open = document.querySelector<HTMLButtonElement>('#open');
if (!open) throw new Error('Missing open button');
open.addEventListener('click', async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL('review.html') });
});
