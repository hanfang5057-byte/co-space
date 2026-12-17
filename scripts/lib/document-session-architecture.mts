import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import { moduleDependencies } from './architecture-dependencies.mts';

export interface DocumentSessionSource {
  file: string;
  source: string;
}

export const DOCUMENT_SESSION_CONTROLLER_FILE =
  'packages/review-ui/src/document-session-controller.ts';
export const DOCUMENT_SESSION_STATE_FILE = 'packages/review-ui/src/document-session-state.ts';

const STATE_FILE = DOCUMENT_SESSION_STATE_FILE;
const CONTROLLER_FILE = DOCUMENT_SESSION_CONTROLLER_FILE;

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

function collectBindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, into);
  }
}

/** Find identifiers that resolve to host/runtime globals instead of a local declaration. */
export function hostGlobalAccessViolations(file: string, source: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declared = new Set<string>();
  const collectDeclarations = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) collectBindingNames(node.name, declared);
    else if (ts.isParameter(node)) collectBindingNames(node.name, declared);
    else if (ts.isFunctionDeclaration(node) && node.name) declared.add(node.name.text);
    else if (ts.isClassDeclaration(node) && node.name) declared.add(node.name.text);
    else if (ts.isImportClause(node) && node.name) declared.add(node.name.text);
    else if (ts.isImportSpecifier(node)) declared.add(node.name.text);
    else if (ts.isNamespaceImport(node)) declared.add(node.name.text);
    else if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBindingNames(node.variableDeclaration.name, declared);
    }
    ts.forEachChild(node, collectDeclarations);
  };
  collectDeclarations(parsed);
  const violations = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text) && !declared.has(node.text)) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isPropertyDeclaration(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isMethodSignature(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node) ||
        (ts.isImportSpecifier(parent) && parent.propertyName === node);
      if (!isPropertyName) violations.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return [...violations];
}

/**
 * Enforce the framework-independent Document Session Controller boundary.
 * The allowlists are absolute: any new dependency has to be an intentional
 * architecture change, not an accidental React, storage or host-runtime import.
 */
export function assertDocumentSessionArchitecture(files: readonly DocumentSessionSource[]): void {
  const byFile = new Map(files.map(({ file, source }) => [file, source]));
  const controller = byFile.get(CONTROLLER_FILE);
  assert.ok(controller, `missing document session controller: ${CONTROLLER_FILE}`);
  const state = byFile.get(STATE_FILE);
  assert.ok(state, `missing document session state module: ${STATE_FILE}`);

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
    const globals = hostGlobalAccessViolations(file, source);
    assert.deepEqual(globals, [], `${file} must not access host globals: ${globals.join(', ')}`);
  }

  assert.match(
    controller,
    /createDocumentChangeSync\(/,
    'the controller must receive change events through the shared change sync',
  );
  assert.match(
    controller,
    /review\.request\(method,\s*args\)/,
    'the controller must use the typed Review API request',
  );
  assert.match(
    controller,
    /review\.subscribeChanges\b/,
    'the controller must take change events from the Review API feed',
  );
  assert.match(
    state,
    /export function sessionStateViolations[\s\S]*export function assertSessionInvariants/,
    'the state module must expose its invariant validator',
  );
}
