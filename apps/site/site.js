// Copy installation guidance or commands.
document.querySelectorAll('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => copyToClipboard(button, button.dataset.copy));
});
document.querySelectorAll('[data-copy-target]').forEach((button) => {
  button.addEventListener('click', async () => {
    const text = document.getElementById(button.dataset.copyTarget)?.textContent.trim();
    if (text) await copyToClipboard(button, text);
  });
});

async function copyToClipboard(button, text) {
  if (!text) return;
  const original = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
  } catch {
    button.textContent = '请手动复制';
  }
  setTimeout(() => { button.textContent = original; }, 1600);
}
