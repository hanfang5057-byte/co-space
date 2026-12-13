const statusColors = {
  online: '#21845a',
  attention: '#cc8a12',
  offline: '#c74640',
};
const iconSizes = [16, 24, 32] as const;
let latestUpdate = 0;

async function drawStatusIcon(size: number, color: string): Promise<ImageData> {
  const response = await fetch(chrome.runtime.getURL(`icons/icon${size}.png`));
  const icon = await createImageBitmap(await response.blob());
  try {
    const context = new OffscreenCanvas(size, size).getContext('2d');
    if (!context) throw new Error('Toolbar icon canvas is unavailable');
    context.drawImage(icon, 0, 0);
    const radius = size * 0.19;
    const center = size - radius;
    context.beginPath();
    context.arc(center, center, radius, 0, Math.PI * 2);
    context.fillStyle = '#fff';
    context.fill();
    context.beginPath();
    context.arc(center, center, radius * 0.62, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    return context.getImageData(0, 0, size, size);
  } finally {
    icon.close();
  }
}

async function updateToolbarIcon(status: keyof typeof statusColors, update: number): Promise<void> {
  const icons = await Promise.all(
    iconSizes.map(
      async (size) => [size, await drawStatusIcon(size, statusColors[status])] as const,
    ),
  );
  if (update === latestUpdate)
    await chrome.action.setIcon({ imageData: Object.fromEntries(icons) });
}

/** Repaint the action icon from the worker's latest bridge state. */
export function setToolbarStatus(status: keyof typeof statusColors): void {
  void updateToolbarIcon(status, ++latestUpdate).catch(() => {
    // A failed icon render must not affect the bridge.
  });
}
