// Allow syntax around a role, rather than trying to enumerate CSS named and system colors.
function hasLiteralPaint(code: string): boolean {
  const paints =
    /(?:^|[;{\s,"'])(?:[\w-]*color|fill|stroke|background|border(?:-(?:block|inline|top|bottom|left|right)(?:-start|-end)?)?|outline|(?:box|text)-?shadow)["']?\s*[:=]\s*\{?\s*["'`]?([^;}"'`<>]+)/gim;
  for (const [, value] of code.matchAll(paints)) {
    const rest = value
      ?.replace(/var\(\s*--(?:popup|cospace)-[\w-]+\s*\)/g, '')
      .replace(/(?:\d*\.)?\d+(?:px|em|rem|%)?/gi, '')
      .replace(
        /\b(?:color-mix|in|srgb|solid|dashed|inset|transparent|currentColor|none|inherit|initial|unset|auto|!important)\b/gi,
        '',
      );
    if (rest && /[a-z]/i.test(rest)) return true;
  }
  return false;
}

/** Only the generated extension host sheet maps shared colors to popup roles.
 * Inline SVG has no literal artwork exceptions, including the conflict page. */
export function extensionColorProblems(file: string, source: string, tokens: string): string[] {
  const problems: string[] = [];
  const code = source.replace(/\/\*[^]*?\*\//g, '');
  if (
    /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/i.test(code) ||
    hasLiteralPaint(code)
  )
    problems.push(file + ': literal color');
  for (const [, name] of code.matchAll(/var\(\s*(--(?:cospace|popup)-[\w-]+)/g)) {
    if (!name) continue;
    if (name.startsWith('--cospace-') && !/^--cospace-(?:radius|font)-/.test(name))
      problems.push(file + ': direct color read ' + name);
    if (!tokens.includes(name + ':')) problems.push(file + ': unknown role ' + name);
  }
  if (/--(?:popup|cospace)-[\w-]+["']?\s*:/i.test(code))
    problems.push(file + ': role override outside host theme');
  return problems;
}
