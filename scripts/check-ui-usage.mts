import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import postcss from 'postcss';
import selectors from 'postcss-selector-parser';
import ts from 'typescript';

type Rule = 'css' | 'review' | 'extension';
interface Definition {
  rule: Rule;
  path: string;
  symbol: string;
  external?: string;
}
const roots = ['packages/review-ui/src', 'apps/browser-extension', 'adapters/dsh', 'apps/site'];
// Third-party Milkdown Crepe list-item DOM classes and the exact reviewed
// selector branches in packages/review-ui/src/space.css that style them.
const MILKDOWN_COMPATIBILITY_CLASSES = new Set(['bullet', 'children', 'list-item']);
const REVIEWED_MILKDOWN_SELECTORS = new Set([
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block > .list-item',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .label-wrapper .label.bullet svg',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .label-wrapper .label.bullet::before',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children > p',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children .content-dom > p',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children .content-dom > ul',
  '.space-app .space-milkdown-root .milkdown .milkdown-list-item-block li .children .content-dom > ol',
]);
// prosemirror-tables emits selectedCell via Decoration.node during row/column
// selection. Recheck these exact branches on dependency or node-view changes
// against locale-ui-usage and the document-surface-shell table drag test.
const TABLE_SELECTION_SELECTORS = new Set([
  '.space-milkdown-root .ProseMirror .selectedCell',
  '.space-milkdown-root .ProseMirror .selectedCell::after',
]);
const production = (path: string) =>
  roots.some((root) => path.startsWith(root + '/')) &&
  !/(^|\/)(tests?|fixtures|dist|node_modules|scripts|_locales)\/|\.(test|spec|generated)\./.test(
    path,
  );
const catalog = (rule: string) => 'packages/locales/' + rule + '/en.json';

// Entire production tree, independent of which files changed. Findings are advisory.
export function scanUsage(files: Map<string, string>) {
  const definitions: Definition[] = [];
  const used = new Set<string>();
  const indirect = new Map<string, string>();
  const dynamic = new Map<string, string>();
  const mark = (rule: Rule, value: string) => {
    for (const token of rule === 'css' ? value.split(/\s+/) : [value]) used.add(rule + ':' + token);
  };
  function html(node: DefaultTreeAdapterMap['node']) {
    if ('attrs' in node)
      for (const attr of node.attrs) if (attr.name === 'class') mark('css', attr.value);
    if ('childNodes' in node) node.childNodes.forEach(html);
    if ('content' in node) html(node.content);
  }
  function source(path: string, code: string) {
    const tree = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
    const namespace = path.startsWith('apps/browser-extension/') ? 'extension' : 'review';
    const bindings = new Map<string, ts.Expression>();
    interface Translator {
      rule: Rule;
      keyIndex: number;
    }
    const translators = new Map<string, Translator>();
    function bind(n: ts.Node) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
        bindings.set(n.name.text, n.initializer);
      if (ts.isImportSpecifier(n)) {
        const imported = (n.propertyName ?? n.name).text;
        const source = n.parent.parent.parent.moduleSpecifier;
        if (imported === 'translateReview' || imported === 'translateExtension')
          translators.set(n.name.text, {
            rule: imported === 'translateReview' ? 'review' : 'extension',
            keyIndex: 0,
          });
        if (
          imported === 'translate' &&
          ts.isStringLiteral(source) &&
          source.text.endsWith('/review-ui/src/locale.ts')
        )
          translators.set(n.name.text, { rule: 'review', keyIndex: 1 });
      }
      ts.forEachChild(n, bind);
    }
    bind(tree);
    // A wrapper such as key => translate(dictionary, key) changes the key argument.
    function resolveTranslator(name: string, visited = new Set<string>()): Translator | undefined {
      if (visited.has(name)) return;
      visited.add(name);
      const imported = translators.get(name);
      if (imported) return imported;
      const value = bindings.get(name);
      if (!value) return;
      if (ts.isIdentifier(value)) return resolveTranslator(value.text, visited);
      if (
        ts.isArrowFunction(value) &&
        ts.isCallExpression(value.body) &&
        ts.isIdentifier(value.body.expression)
      ) {
        const inner = resolveTranslator(value.body.expression.text, visited);
        if (!inner) return;
        const arg = value.body.arguments[inner.keyIndex];
        if (!arg || !ts.isIdentifier(arg)) return;
        const keyIndex = value.parameters.findIndex(
          (p) => ts.isIdentifier(p.name) && p.name.text === arg.text,
        );
        if (keyIndex >= 0) return { rule: inner.rule, keyIndex };
      }
    }
    // Unbound component props and the DSH host translator use the host default.
    const defaultTranslator: Translator = resolveTranslator('t') ?? {
      rule: namespace,
      keyIndex: 0,
    };
    function translatorFor(call: ts.CallExpression): Translator | undefined {
      const target = call.expression;
      if (ts.isIdentifier(target))
        return target.text === 't' ? defaultTranslator : resolveTranslator(target.text);
      if (ts.isPropertyAccessExpression(target)) {
        if (target.name.text === 't') return { rule: namespace, keyIndex: 0 };
        if (target.name.text === 'translateReview') return { rule: 'review', keyIndex: 0 };
        if (target.name.text === 'translateExtension') return { rule: 'extension', keyIndex: 0 };
      }
    }
    function concatenation(n: ts.Expression): string {
      if (ts.isStringLiteralLike(n)) return n.text;
      if (ts.isParenthesizedExpression(n)) return concatenation(n.expression);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return concatenation(n.left) + concatenation(n.right);
      return '*';
    }
    const seen = new Map<Rule, Set<ts.Node>>();
    function consume(rule: Rule, n: ts.Node | undefined) {
      if (!n || seen.get(rule)?.has(n)) return;
      if (!seen.has(rule)) seen.set(rule, new Set());
      seen.get(rule)?.add(n);
      const read = (v: ts.Node | undefined) => consume(rule, v);
      if (ts.isStringLiteralLike(n)) mark(rule, n.text);
      else if (ts.isIdentifier(n)) read(bindings.get(n.text));
      else if (ts.isConditionalExpression(n)) {
        read(n.whenTrue);
        read(n.whenFalse);
      } else if (
        ts.isTemplateExpression(n) ||
        (rule !== 'css' &&
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.PlusToken)
      ) {
        if (ts.isTemplateExpression(n)) {
          for (const span of n.templateSpans) read(span.expression);
        }
        const pattern = ts.isTemplateExpression(n)
          ? [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join('*')
          : concatenation(n);
        for (const token of rule === 'css' ? pattern.split(/\s+/) : [pattern]) {
          if (!token.includes('*')) mark(rule, token);
          else if (/[^*]/.test(token))
            dynamic.set(
              rule + ':' + token,
              path + ':' + (tree.getLineAndCharacterOfPosition(n.getStart()).line + 1),
            );
        }
      } else if (
        ts.isElementAccessExpression(n) ||
        ts.isPropertyAccessExpression(n) ||
        ts.isAsExpression(n) ||
        ts.isSatisfiesExpression(n) ||
        ts.isParenthesizedExpression(n) ||
        ts.isJsxExpression(n)
      )
        read(n.expression);
      else if (ts.isObjectLiteralExpression(n))
        n.properties.forEach((p) => {
          if (ts.isPropertyAssignment(p)) read(p.initializer);
        });
      else if (ts.isArrayLiteralExpression(n)) n.elements.forEach(read);
      else if (ts.isBinaryExpression(n)) {
        read(n.left);
        read(n.right);
      } else if (ts.isCallExpression(n)) {
        read(n.expression);
        n.arguments.forEach(read);
      }
    }
    function markClassValue(value: string, location: string) {
      for (const token of value.split(/\s+/u)) {
        if (!token) continue;
        if (!token.includes('*')) mark('css', token);
        else if (/[^*]/u.test(token)) dynamic.set('css:' + token, location);
      }
    }
    function htmlClasses(n: ts.Node, raw: string) {
      if (!raw.includes('<') || !/class/iu.test(raw)) return;
      const location = path + ':' + (tree.getLineAndCharacterOfPosition(n.getStart()).line + 1);
      const walk = (node: DefaultTreeAdapterMap['node']) => {
        if ('attrs' in node)
          for (const attr of node.attrs)
            if (attr.name === 'class' && attr.value) markClassValue(attr.value, location);
        if ('childNodes' in node) node.childNodes.forEach(walk);
        if ('content' in node) walk(node.content);
      };
      walk(parseFragment(raw));
    }
    function visit(n: ts.Node) {
      if (ts.isStringLiteralLike(n)) htmlClasses(n, n.text);
      else if (ts.isTemplateExpression(n)) {
        htmlClasses(
          n,
          n.head.text + n.templateSpans.map((span) => '*' + span.literal.text).join(''),
        );
      }
      // A literal in a separate module can flow through an imported map. It
      // warrants review, but is not proof that a UI consumer still exists.
      if (
        ts.isStringLiteralLike(n) &&
        (ts.isPropertyAssignment(n.parent) ||
          ts.isArrayLiteralExpression(n.parent) ||
          ts.isCallExpression(n.parent))
      ) {
        const location = path + ':' + (tree.getLineAndCharacterOfPosition(n.getStart()).line + 1);
        const translator = ts.isCallExpression(n.parent) ? translatorFor(n.parent) : undefined;
        if (!translator) indirect.set(defaultTranslator.rule + ':' + n.text, location);
        for (const token of n.text.split(/\s+/)) indirect.set('css:' + token, location);
      }

      if (ts.isJsxAttribute(n) && ['className', 'class'].includes(n.name.getText()))
        consume('css', n.initializer);
      if (ts.isPropertyAssignment(n) && n.name.getText() === 'className')
        consume('css', n.initializer);
      if (ts.isBinaryExpression(n) && n.left.getText().endsWith('.className'))
        consume('css', n.right);
      if (ts.isCallExpression(n)) {
        const name = n.expression.getText();
        const translator = translatorFor(n);
        if (translator) consume(translator.rule, n.arguments[translator.keyIndex]);
        if (/\.classList\.(add|remove|replace|toggle|contains)$/.test(name))
          n.arguments.forEach((a) => consume('css', a));
        if (name.endsWith('.setAttribute') && n.arguments[0]?.getText().match(/^['"]class['"]$/))
          consume('css', n.arguments[1]);
        if (/\.(querySelector(All)?|closest|matches)$/.test(name)) {
          const arg = n.arguments[0];
          if (arg && ts.isStringLiteralLike(arg))
            for (const m of arg.text.matchAll(/\.([\w-]+)/g)) mark('css', m[1] ?? '');
        }
      }
      if (ts.isPropertyAssignment(n) && /Key$/.test(n.name.getText()))
        consume(namespace, n.initializer);
      ts.forEachChild(n, visit);
    }
    visit(tree);
  }
  for (const [path, code] of files) {
    if (!production(path)) continue;
    if (path.endsWith('.css')) {
      const classes = new Set<string>();
      const externalClasses = new Set<string>();
      const unscopedClasses = new Set<string>();
      postcss.parse(code, { from: path }).walkRules((r) => {
        selectors((root) => {
          for (const selector of root.nodes) {
            const normalized = selector.toString().replace(/\s+/gu, ' ').trim();
            const reviewed = REVIEWED_MILKDOWN_SELECTORS.has(normalized);
            const selectorClasses = new Set<string>();
            selector.walkClasses((c) => {
              classes.add(c.value);
              selectorClasses.add(c.value);
            });
            for (const value of selectorClasses) {
              const selection = value === 'selectedCell';
              if (!selection && !MILKDOWN_COMPATIBILITY_CLASSES.has(value)) continue;
              const external = selection
                ? path === 'packages/review-ui/src/space.css' &&
                  TABLE_SELECTION_SELECTORS.has(normalized)
                : reviewed;
              if (external) externalClasses.add(value);
              else unscopedClasses.add(value);
            }
          }
        }).processSync(r.selector);
      });
      for (const symbol of classes) {
        const external = externalClasses.has(symbol) && !unscopedClasses.has(symbol);
        definitions.push({
          rule: 'css',
          path,
          symbol,
          ...(external ? { external: 'Editor DOM' } : {}),
        });
      }
    } else if (path.endsWith('.html')) html(parse(code));
    else if (/\.[cm]?[jt]sx?$/.test(path)) source(path, code);
  }
  const themeTokens = files.get('packages/review-ui/src/theme/tokens.json');
  if (themeTokens) {
    try {
      const parsed: unknown = JSON.parse(themeTokens);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as { rootClass?: unknown }).rootClass === 'string'
      )
        mark('css', (parsed as { rootClass: string }).rootClass);
    } catch {
      /* theme contract validation reports malformed tokens separately */
    }
  }
  const manifest = files.get('apps/browser-extension/manifest.json') ?? '';
  for (const rule of ['review', 'extension'] as const) {
    const path = catalog(rule);
    for (const symbol of Object.keys(JSON.parse(files.get(path) ?? '{}'))) {
      if (manifest.includes('__MSG_' + rule + '_' + symbol.replaceAll('.', '_') + '__'))
        mark(rule, symbol);
      definitions.push({ rule, path, symbol });
    }
  }
  return definitions
    .filter((d) => !used.has(d.rule + ':' + d.symbol))
    .map((d) => {
      if (d.rule === 'css' && /^(cm-|CodeMirror|milkdown|ProseMirror|ͼ)/.test(d.symbol))
        return { ...d, kind: 'external', evidence: 'Editor DOM' };
      if (d.rule === 'review' && d.symbol.startsWith('agent.'))
        return { ...d, kind: 'dynamic', evidence: 'Agent display name lookup' };
      const reference = indirect.get(d.rule + ':' + d.symbol);
      if (reference) return { ...d, kind: 'dynamic', evidence: 'Indirect literal at ' + reference };
      for (const [pattern, location] of dynamic) {
        const [prefix, ...rest] = pattern.split('*');
        if (
          (d.rule + ':' + d.symbol).startsWith(prefix ?? '') &&
          d.symbol.endsWith(rest.at(-1) ?? '')
        )
          return { ...d, kind: 'dynamic', evidence: location + ' ' + pattern };
      }
      if (d.external) return { ...d, kind: 'external', evidence: d.external };
      return { ...d, kind: 'unused', evidence: 'No static production consumer found' };
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = new Map<string, string>();
  for (const folder of roots)
    for (const entry of readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })) {
      const path = folder + '/' + entry.split(sep).join('/');
      if (production(path) && /\.(css|html|[cm]?[jt]sx?|json)$/.test(path))
        files.set(path, readFileSync(join(root, path), 'utf8'));
    }
  for (const rule of ['review', 'extension'])
    files.set(catalog(rule), readFileSync(join(root, catalog(rule)), 'utf8'));
  console.log(JSON.stringify(scanUsage(files), null, 2));
}
