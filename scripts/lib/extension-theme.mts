/** Only the generated extension host sheet maps shared colors to popup roles.
 * Inline SVG has no literal artwork exceptions, including the conflict page. */
export function extensionColorProblems(file: string, source: string, tokens: string): string[] {
  const problems: string[] = [];
  const code = source.replace(/\/\*[^]*?\*\//g, '');
  if (
    /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/i.test(code) ||
    /(?:[:=,]|\s)\s*["']?(?:white|black|red|blue|green|gray|grey|orange|purple|yellow|pink|brown|silver|maroon|navy|teal|olive|lime|aqua|fuchsia)["']?\s*(?:[;,}\s/>]|$)/i.test(
      code,
    )
  )
    problems.push(file + ': literal color');
  for (const [, name] of code.matchAll(/var\(\s*(--(?:cospace|popup)-[\w-]+)/g)) {
    if (!name) continue;
    if (name.startsWith('--cospace-') && !/^--cospace-(?:radius|font)-/.test(name))
      problems.push(file + ': direct color read ' + name);
    if (!tokens.includes(name + ':')) problems.push(file + ': unknown role ' + name);
  }
  if (/--popup-[\w-]+\s*:/.test(code)) problems.push(file + ': role override outside host theme');
  return problems;
}
