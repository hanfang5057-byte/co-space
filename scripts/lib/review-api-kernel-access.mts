import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

export interface ReviewApiSource {
  file: string;
  source: string;
}

const AUTHORITATIVE_DISPATCHER = 'packages/host-api/src/review-api.ts';
const PRIVATE_MCP_BRIDGE = 'adapters/dsh/server/local-space.ts';

/**
 * Non-public kernel workflows owned by concrete host integrations. These are
 * not Review API methods: they are the send-delivery state machine, the DSH
 * review-card batch action, and startup recovery. New access must be added
 * here deliberately or routed through `dispatchReviewApi`.
 */
const PRIVATE_KERNEL_CALLS: Readonly<Record<string, ReadonlySet<string>>> = {
  'packages/host-api/src/index.ts': new Set(['findSend', 'prepareSend', 'finishSend']),
  'adapters/dsh/index.ts': new Set(['decideBatch']),
  [PRIVATE_MCP_BRIDGE]: new Set(['recoverInterruptedSends']),
};

const sourcePath = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const normalized = (file: string): string => path.resolve(file).replaceAll('\\', '/');

function isReviewKernelType(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.some(isReviewKernelType);
  if (type.isIntersection()) return type.types.some(isReviewKernelType);
  const symbol = type.getSymbol();
  if (!symbol?.declarations?.length) return false;
  return symbol.declarations.some((declaration) => {
    const source = declaration.getSourceFile();
    return (
      ts.isClassDeclaration(declaration) &&
      normalized(source.fileName).endsWith('/packages/review-core/src/kernel.ts') &&
      declaration.name?.text === 'ReviewKernel'
    );
  });
}

function staticPropertyName(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
    return node.text;
  return null;
}

function computedPropertyName(checker: ts.TypeChecker, node: ts.Expression): string | null {
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  const type = checker.getTypeAtLocation(node);
  return type.isStringLiteral() ? type.value : null;
}

function bindingMemberName(checker: ts.TypeChecker, node: ts.Node): string | null {
  if (ts.isComputedPropertyName(node)) return computedPropertyName(checker, node.expression);
  return staticPropertyName(node);
}

function isInsideHandlerRegistry(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.name.text === 'reviewApiHandlers'
    )
      return true;
  }
  return false;
}

function hasOverlayFile(
  fileName: string,
  overlay: ReadonlyMap<string, string>,
  original: (name: string) => boolean,
): boolean {
  return overlay.has(normalized(fileName)) || original(fileName);
}

function createProgram(
  files: readonly ReviewApiSource[],
  root: string,
): { program: ts.Program; roots: ReadonlyMap<string, string> } {
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const host = ts.createCompilerHost(parsed.options, true);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const overlay = new Map<string, string>();
  for (const { file, source } of files) {
    if (!sourcePath.test(file)) continue;
    overlay.set(normalized(path.resolve(root, file)), source);
  }
  host.fileExists = (fileName) => hasOverlayFile(fileName, overlay, originalFileExists);
  host.readFile = (fileName) => overlay.get(normalized(fileName)) ?? originalReadFile(fileName);
  host.getCurrentDirectory = () => root;
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const source = overlay.get(normalized(fileName));
    if (source !== undefined) {
      const scriptKind = fileName.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : fileName.endsWith('.jsx')
          ? ts.ScriptKind.JSX
          : fileName.endsWith('.js') || fileName.endsWith('.mjs') || fileName.endsWith('.cjs')
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS;
      return ts.createSourceFile(fileName, source, languageVersion, true, scriptKind);
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };
  const roots = new Map<string, string>(
    [...overlay.entries()].map(([file, source]) => [file, source]),
  );
  const program = ts.createProgram([...roots.keys()], parsed.options, host);
  return { program, roots };
}

/**
 * Enforce the single public Review API execution boundary with TypeScript's
 * type checker. This follows actual ReviewKernel value types, so aliases,
 * destructuring, string-literal computed access, and differently named kernel
 * methods are all governed without a method-name regex list.
 */
export function assertReviewApiKernelAccess(files: readonly ReviewApiSource[], root: string): void {
  const { program } = createProgram(files, root);
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  const reject = (node: ts.Node, message: string): void => {
    const source = node.getSourceFile();
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(
      `${path.relative(root, source.fileName).replaceAll('\\', '/')}:${position.line + 1}:${position.character + 1} ${message}`,
    );
  };

  const assertAllowed = (node: ts.Node, file: string, member: string | null): void => {
    if (member === null) {
      reject(
        node,
        'dynamic computed ReviewKernel access cannot be proven part of a private bridge',
      );
      return;
    }
    if (file === AUTHORITATIVE_DISPATCHER) {
      if (!isInsideHandlerRegistry(node))
        reject(
          node,
          `ReviewKernel.${member} is called outside reviewApiHandlers; route public Review API execution through dispatchReviewApi`,
        );
      return;
    }
    if (PRIVATE_KERNEL_CALLS[file]?.has(member)) return;
    reject(
      node,
      `ReviewKernel.${member} bypasses the authoritative Review API dispatcher outside a declared private bridge`,
    );
  };

  for (const { file } of files) {
    const absolute = normalized(path.resolve(root, file));
    const source = program.getSourceFile(absolute);
    if (!source) continue;
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node) &&
        isReviewKernelType(checker.getTypeAtLocation(node.expression))
      ) {
        assertAllowed(node, file, staticPropertyName(node.name));
      } else if (
        ts.isElementAccessExpression(node) &&
        isReviewKernelType(checker.getTypeAtLocation(node.expression))
      ) {
        assertAllowed(node, file, computedPropertyName(checker, node.argumentExpression));
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        isReviewKernelType(checker.getTypeAtLocation(node.initializer))
      ) {
        for (const element of node.name.elements) {
          if (element.dotDotDotToken) {
            reject(
              element,
              'capturing the complete ReviewKernel through destructuring bypasses the dispatcher',
            );
            continue;
          }
          const name = element.propertyName ?? element.name;
          assertAllowed(element, file, bindingMemberName(checker, name));
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Reflect' &&
        (node.expression.name.text === 'get' || node.expression.name.text === 'apply')
      ) {
        const target = node.expression.name.text === 'get' ? node.arguments[0] : node.arguments[1];
        if (
          target &&
          isReviewKernelType(checker.getTypeAtLocation(target)) &&
          file !== PRIVATE_MCP_BRIDGE
        )
          reject(
            node,
            'reflection over ReviewKernel is only permitted within the private MCP bridge',
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  assert.deepEqual(violations, [], violations.join('\n'));
}
