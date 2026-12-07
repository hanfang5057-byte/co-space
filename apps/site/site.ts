// Copy installation guidance or commands.
document.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => copyToClipboard(button, button.dataset.copy));
});
document.querySelectorAll<HTMLButtonElement>('[data-copy-target]').forEach((button) => {
  button.addEventListener('click', async () => {
    const text = document.getElementById(button.dataset.copyTarget ?? '')?.textContent?.trim();
    if (text) await copyToClipboard(button, text);
  });
});

async function copyToClipboard(
  button: HTMLButtonElement,
  text: string | null | undefined,
): Promise<void> {
  if (!text) return;
  const original = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
  } catch {
    button.textContent = '请手动复制';
  }
  setTimeout(() => {
    button.textContent = original;
  }, 1600);
}
