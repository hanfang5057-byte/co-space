const state = document.querySelector('#connection');
void (async () => {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'review-api', method: 'getTreeSnapshot' });
    state.textContent = response?.ok ? '浏览器中的审阅数据已就绪。' : response?.error || '浏览器存储不可用。';
  } catch {
    state.textContent = '扩展后台暂不可用。';
  }
})();
document.querySelector('#open').addEventListener('click', async () => { await chrome.tabs.create({ url: chrome.runtime.getURL('review.html') }); });
