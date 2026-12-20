import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import { moduleDependencies } from './architecture-dependencies.mts';
import {
  createTypeScriptSourceProgram,
  hostGlobalCompilerOptions,
} from './typescript-source-program.mts';

export interface DocumentSessionSource {
  file: string;
  source: string;
}

export const DOCUMENT_SESSION_CONTROLLER_FILE =
  'packages/review-ui/src/document-session-controller.ts';
export const DOCUMENT_SESSION_STATE_FILE = 'packages/review-ui/src/document-session-state.ts';

const STATE_FILE = DOCUMENT_SESSION_STATE_FILE;
const CONTROLLER_FILE = DOCUMENT_SESSION_CONTROLLER_FILE;
const workspaceRoot = path.resolve(import.meta.dirname, '../..');

const allows = (file: string): { values: readonly string[]; types: readonly string[] } => {
  if (file === CONTROLLER_FILE)
    return {
      values: [
        '@cospace/id',
        'packages/review-ui/src/document-change-sync.ts',
        'packages/review-ui/src/document-session-state.ts',
      ],
      types: [
        '@cospace/adapter-contract',
        'packages/review-ui/src/document-change-sync.ts',
        'packages/review-ui/src/document-session-state.ts',
      ],
    };
  return {
    values: [],
    types: ['@cospace/adapter-contract'],
  };
};

const normalizeSpecifier = (file: string, specifier: string): string => {
  if (!specifier.startsWith('.')) return specifier;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
};

const DOM_GLOBALS = new Set([
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'HTMLElement',
  'Element',
  'Node',
  'EventSource',
  'BroadcastChannel',
  'chrome',
]);

const DOM_DECLARATION =
  /(?:^|[\\/])(?:lib\.(?:dom|webworker)(?:\.[^\\/]+)?\.d\.ts|@types[\\/]chrome[\\/].*\.d\.ts)$/u;
const HOST_ROOT_DECLARATION =
  /(?:^|[\\/])(?:lib\.[^\\/]+\.d\.ts|@types[\\/]chrome[\\/].*\.d\.ts)$/u;
const HOST_GLOBAL_ROOTS = new Set(['globalThis', 'window', 'self', 'global']);

function isExpressionIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  return !(
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isPropertySignature(parent) && parent.name === node) ||
    (ts.isPropertyDeclaration(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isMethodSignature(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    (ts.isImportSpecifier(parent) && parent.propertyName === node)
  );
}

/**
 * Find DOM/host identifiers using the TypeScript checker, not a file-wide name
 * list: a local declaration in one scope can shadow a global without hiding a
 * real global access in another scope.
 */
export function hostGlobalAccessViolations(
  file: string,
  source: string,
  root: string = workspaceRoot,
  providedProgram?: ts.Program,
): string[] {
  const normalizedFile = file.split(path.sep).join('/');
  const program =
    providedProgram ??
    createTypeScriptSourceProgram(
      [{ file: normalizedFile, source }],
      root,
      hostGlobalCompilerOptions,
    );
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(path.resolve(root, normalizedFile));
  if (!sourceFile) throw new Error(`Unable to resolve source file for architecture check: ${file}`);
  const violations = new Set<string>();
  const stripExpression = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    )
      current = current.expression;
    return current;
  };
  const resolveSymbol = (identifier: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(identifier);
    return symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  };
  const isHostRootIdentifier = (identifier: ts.Identifier): boolean => {
    if (!HOST_GLOBAL_ROOTS.has(identifier.text)) return false;
    const declarations = resolveSymbol(identifier)?.declarations ?? [];
    return (
      declarations.length === 0 ||
      declarations.every((declaration) =>
        HOST_ROOT_DECLARATION.test(declaration.getSourceFile().fileName.replaceAll('\\', '/')),
      )
    );
  };
  const hostRootIdentifier = (expression: ts.Expression): ts.Identifier | null => {
    let current = stripExpression(expression);
    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = stripExpression(current.expression);
    return ts.isIdentifier(current) && isHostRootIdentifier(current) ? current : null;
  };
  const addBindingViolations = (pattern: ts.BindingPattern): void => {
    if (ts.isObjectBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        const propertyName = element.propertyName;
        if (propertyName && ts.isIdentifier(propertyName) && DOM_GLOBALS.has(propertyName.text))
          violations.add(propertyName.text);
        if (propertyName && ts.isStringLiteral(propertyName) && DOM_GLOBALS.has(propertyName.text))
          violations.add(propertyName.text);
        if (
          !element.propertyName &&
          ts.isIdentifier(element.name) &&
          DOM_GLOBALS.has(element.name.text)
        )
          violations.add(element.name.text);
        if (ts.isObjectBindingPattern(element.name)) addBindingViolations(element.name);
      }
    } else if (ts.isArrayBindingPattern(pattern)) {
      for (const element of pattern.elements)
        if (ts.isBindingElement(element) && ts.isObjectBindingPattern(element.name))
          addBindingViolations(element.name);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text) && isExpressionIdentifier(node)) {
      const resolved = resolveSymbol(node);
      const declarations = resolved?.declarations ?? [];
      const hostGlobal =
        declarations.length === 0 ||
        declarations.some((declaration) =>
          DOM_DECLARATION.test(declaration.getSourceFile().fileName.replaceAll('\\', '/')),
        );
      if (hostGlobal) violations.add(node.text);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      DOM_GLOBALS.has(node.name.text) &&
      hostRootIdentifier(node.expression)
    )
      violations.add(node.name.text);
    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const argument = stripExpression(node.argumentExpression);
      if (
        (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) &&
        DOM_GLOBALS.has(argument.text) &&
        hostRootIdentifier(node.expression)
      )
        violations.add(argument.text);
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isObjectBindingPattern(node.name) &&
      hostRootIdentifier(node.initializer)
    )
      addBindingViolations(node.name);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...violations];
}

function hasExportedFunction(source: string, file: string, name: string): boolean {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return parsed.statements.some(
    (statement) =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === name &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ===
        true,
  );
}

/**
 * Enforce the framework-independent Document Session Controller boundary.
 * The allowlists are absolute: any new dependency has to be an intentional
 * architecture change, not an accidental React, storage or host-runtime import.
 */
export function assertDocumentSessionArchitecture(
  files: readonly DocumentSessionSource[],
  root: string = workspaceRoot,
  providedProgram?: ts.Program,
): void {
  const byFile = new Map(files.map(({ file, source }) => [file, source]));
  const controller = byFile.get(CONTROLLER_FILE);
  assert.ok(controller, `missing document session controller: ${CONTROLLER_FILE}`);
  const state = byFile.get(STATE_FILE);
  assert.ok(state, `missing document session state module: ${STATE_FILE}`);
  const program =
    providedProgram ??
    createTypeScriptSourceProgram(
      [
        { file: CONTROLLER_FILE, source: controller },
        { file: STATE_FILE, source: state },
      ],
      root,
      hostGlobalCompilerOptions,
    );

  for (const file of [CONTROLLER_FILE, STATE_FILE]) {
    const source = byFile.get(file)!;
    const allowed = allows(file);
    for (const dependency of moduleDependencies(file, source)) {
      const normalized = normalizeSpecifier(file, dependency.specifier);
      const list = dependency.typeOnly ? allowed.types : allowed.values;
      assert.ok(
        list.includes(normalized),
        `${file} imports forbidden dependency ${dependency.specifier} (${normalized})`,
      );
    }
    const globals = hostGlobalAccessViolations(file, source, root, program);
    assert.deepEqual(globals, [], `${file} must not access host globals: ${globals.join(', ')}`);
  }

  const controllerDependencies = new Set(
    moduleDependencies(CONTROLLER_FILE, controller).map(({ specifier }) =>
      normalizeSpecifier(CONTROLLER_FILE, specifier),
    ),
  );
  assert.ok(
    controllerDependencies.has('packages/review-ui/src/document-change-sync.ts'),
    'the controller must receive change events through the shared change sync',
  );
  assert.ok(
    controllerDependencies.has('@cospace/adapter-contract'),
    'the controller must use the typed Review API contract',
  );
  assert.ok(
    controllerDependencies.has('packages/review-ui/src/document-session-state.ts'),
    'the controller must apply the pure session state transitions',
  );
  for (const validator of ['sessionStateViolations', 'assertSessionInvariants']) {
    assert.ok(
      hasExportedFunction(state, STATE_FILE, validator),
      `the session state module must export ${validator}`,
    );
  }
}
