import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

export const moduleSource = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

interface ModuleDependency {
  specifier: string;
  typeOnly: boolean;
}

export function moduleDependencies(file: string, source: string): ModuleDependency[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const dependencies: ModuleDependency[] = [];
  function collect(node: ts.Node | undefined, typeOnly = false): void {
    if (node && ts.isStringLiteralLike(node)) dependencies.push({ specifier: node.text, typeOnly });
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      collect(node.moduleSpecifier, node.importClause?.isTypeOnly);
    } else if (ts.isExportDeclaration(node)) {
      collect(node.moduleSpecifier, node.isTypeOnly);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      collect(node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      collect(node.argument.literal, true);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const specifier = node.arguments[0];
      assert.ok(
        specifier && ts.isStringLiteralLike(specifier),
        `${file} module specifier must be a string literal`,
      );
      collect(specifier);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return dependencies;
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('./') ? [value] : [];
  if (value && typeof value === 'object') return Object.values(value).flatMap(exportTargets);
  return [];
}

const portable = (file: string) => file.split(path.sep).join('/');
const packageName = (file: string) => /^packages\/([^/]+)(?:\/|$)/u.exec(file)?.[1];

const allowed: Record<string, string[]> = {
  // `agents` holds the label shape and the known-Agent list; it has no host,
  // transport or storage dependency, so the neutral packages may share it.
  agents: [],
  'document-title': [],
  brand: [],
  id: [],
  'skill-install': [],
  diagnostics: ['id'],
  'agent-contract': [],
  'review-core': ['agents', 'document-title', 'id'],
  'sample-workspace': ['adapter-contract', 'host-api', 'id', 'review-core'],
  'storage-sqlite': ['diagnostics', 'id', 'review-core'],
  'storage-indexeddb': ['review-core'],
  profile: [],
  'adapter-contract': ['agent-contract'],
  'host-api': ['adapter-contract', 'id', 'review-core'],
  locales: [],
  'review-ui': [
    'adapter-contract',
    'agents',
    'brand',
    'diagnostics',
    'document-title',
    'id',
    'locales',
    'sample-workspace',
  ],
  'transport-http': ['adapter-contract', 'diagnostics', 'id'],
  'transport-mcp': [
    'adapter-contract',
    'agent-contract',
    'agents',
    'diagnostics',
    'id',
    'review-core',
  ],
};
const allowedTypes: Record<string, string[]> = { 'review-ui': ['review-core'] };

/** Resolve imports against the workspace package policy with a per-run resolution cache. */
export function createDependencyCheck(root: string) {
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const resolutionCache = ts.createModuleResolutionCache(root, (file) => file, options);
  const apiTargets = new Map<string, string[] | null>();

  function publicEntry(name: string, file: string): boolean {
    if (!apiTargets.has(name)) {
      const manifest = ts.sys.readFile(path.join(root, 'packages', name, 'package.json'));
      const exports: unknown = manifest
        ? (JSON.parse(manifest) as { exports?: unknown }).exports
        : undefined;
      apiTargets.set(name, manifest ? exportTargets(exports) : null);
    }
    const targets = apiTargets.get(name);
    if (targets === null) return true;
    return (targets ?? []).some((target) => {
      const relative = target.slice(2);
      const wildcard = relative.indexOf('*');
      return wildcard === -1
        ? file === relative
        : file.startsWith(relative.slice(0, wildcard)) &&
            file.endsWith(relative.slice(wildcard + 1));
    });
  }

  return (file: string, source: string): void => {
    const owner = packageName(file);
    for (const { specifier, typeOnly } of moduleDependencies(file, source)) {
      const relative = specifier.startsWith('./') || specifier.startsWith('../');
      const alias = /^@cospace\/([^/]+)(?:\/|$)/u.exec(specifier)?.[1];
      const containingFile = path.join(root, file);
      const resolution = ts.resolveModuleName(
        specifier,
        containingFile,
        options,
        ts.sys,
        resolutionCache,
      );
      const resolved = resolution.resolvedModule?.resolvedFileName;
      const targetPath = portable(
        path.relative(
          root,
          resolved ?? (relative ? path.resolve(path.dirname(containingFile), specifier) : root),
        ),
      );
      const target = alias ?? packageName(targetPath);
      if (owner) {
        assert.ok(
          !/^(?:apps|adapters)\//u.test(targetPath),
          `${file} imports ${specifier} from a product or adapter`,
        );
        if (target && owner !== target) {
          const packages = [
            ...(allowed[owner] ?? []),
            ...(typeOnly ? (allowedTypes[owner] ?? []) : []),
          ];
          assert.ok(
            packages.includes(target),
            `${file} imports ${specifier} from forbidden package @cospace/${target}. Allowed packages: ${packages.join(', ') || 'none'}`,
          );
        }
      }
      if (target && owner !== target) {
        const publicPath = targetPath.slice(`packages/${target}/`.length);
        const exported =
          alias && !targetPath.startsWith(`packages/${target}/`)
            ? Boolean(resolved)
            : publicEntry(target, publicPath);
        assert.ok(
          exported,
          `${file} imports ${specifier}. Use a public entry point of @cospace/${target}`,
        );
      }
    }
  };
}
