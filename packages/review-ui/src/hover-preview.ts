/**
 * Place the narrow-layout hover preview next to the pointer.
 *
 * The card counters the document stage zoom with its own `zoom`, so it keeps
 * its natural size and its `left`/`top` map 1:1 to viewport pixels.
 * @param {object} input - pointer position, measured card size and viewport.
 * @returns {{left:number,top:number,width:number,height:number}} viewport coordinates and fitted card size.
 */
export function hoverPreviewPosition({
  pointerX,
  pointerY,
  width,
  height,
  viewportWidth,
  viewportHeight,
  gutter = 12,
  gap = 14,
}: {
  pointerX: number;
  pointerY: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  gutter?: number;
  gap?: number;
}) {
  const cardWidth = Math.max(
    1,
    Math.min(Number.isFinite(width) && width > 0 ? width : 300, viewportWidth - gutter * 2),
  );
  const cardHeight = Math.max(
    1,
    Math.min(Number.isFinite(height) && height > 0 ? height : 180, viewportHeight - gutter * 2),
  );
  const left =
    pointerX + gap + cardWidth <= viewportWidth - gutter
      ? pointerX + gap
      : pointerX - gap - cardWidth;
  const top =
    pointerY + gap + cardHeight <= viewportHeight - gutter
      ? pointerY + gap
      : pointerY - gap - cardHeight;
  const clamp = (value: number, max: number) =>
    Math.min(Math.max(value, gutter), Math.max(gutter, max));
  return {
    left: clamp(left, viewportWidth - cardWidth - gutter),
    top: clamp(top, viewportHeight - cardHeight - gutter),
    width: cardWidth,
    height: cardHeight,
  };
}
