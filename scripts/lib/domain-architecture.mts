import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import {
  createTypeScriptSourceProgram,
  type TypeScriptSource,
} from './typescript-source-program.mts';

const MODEL_FILE = 'packages/review-core/src/model.ts';
const DECODER_FILE = 'packages/review-core/src/domain-decoder.ts';

/**
 * Current persistence-boundary modules. Legacy relational services are not in
 * this list: the product architecture gate prevents the kernel path from
 * importing them, and their old schema columns remain migration fixtures.
 */
export const DOMAIN_STORAGE_BOUNDARY_FILES = [
  'packages/storage-sqlite/src/kernel-records.ts',
  'packages/storage-sqlite/src/kernel-state.ts',
  'packages/storage-sqlite/src/kernel-migration.ts',
  'packages/storage-sqlite/src/review-storage.ts',
  'packages/storage-indexeddb/records.ts',
  'packages/storage-indexeddb/index.ts',
  'packages/storage-indexeddb/backup.ts',
  'packages/storage-indexeddb/backup-restore.ts',
  'packages/storage-indexeddb/placements.ts',
] as const;

const requiredDecoders: Readonly<Record<string, readonly string[]>> = {
  'packages/storage-sqlite/src/kernel-records.ts': ['decodeReviewDocument', 'decodeReviewTreeNode'],
  'packages/storage-indexeddb/records.ts': ['decodeReviewDocument'],
};

const normalize = (value: string): string => path.resolve(value).replaceAll('\\', '/');
const isWorkspaceFile = (file: string, relative: string): boolean =>
  normalize(file).endsWith(`/${relative}`);

/** Whether an AST type node names one of the authoritative review domain types. */
function typeNodeUsesDomainModel(
  node: ts.TypeNode,
  checker: ts.TypeChecker,
  modelFile: string,
): boolean {
  if (ts.isTypeReferenceNode(node)) {
    const imported = checker.getSymbolAtLocation(node.typeName);
    const symbol =
      imported && (imported.flags & ts.SymbolFlags.Alias) !== 0
        ? checker.getAliasedSymbol(imported)
        : imported;
    const declaration = symbol?.declarations?.[0];
    if (declaration && isWorkspaceFile(declaration.getSourceFile().fileName, MODEL_FILE))
      return true;
    return Boolean(
      node.typeArguments?.some((item) => typeNodeUsesDomainModel(item, checker, modelFile)),
    );
  }
  if (ts.isArrayTypeNode(node))
    return typeNodeUsesDomainModel(node.elementType, checker, modelFile);
  if (ts.isParenthesizedTypeNode(node))
    return typeNodeUsesDomainModel(node.type, checker, modelFile);
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node))
    return node.types.some((item) => typeNodeUsesDomainModel(item, checker, modelFile));
  if (ts.isTypeOperatorNode(node)) return typeNodeUsesDomainModel(node.type, checker, modelFile);
  if (ts.isIndexedAccessTypeNode(node))
    return (
      typeNodeUsesDomainModel(node.objectType, checker, modelFile) ||
      typeNodeUsesDomainModel(node.indexType, checker, modelFile)
    );
  if (ts.isConditionalTypeNode(node))
    return (
      typeNodeUsesDomainModel(node.checkType, checker, modelFile) ||
      typeNodeUsesDomainModel(node.extendsType, checker, modelFile) ||
      typeNodeUsesDomainModel(node.trueType, checker, modelFile) ||
      typeNodeUsesDomainModel(node.falseType, checker, modelFile)
    );
  return false;
}

/**
 * Enforce the Phase 3 persistence boundary with compiler symbols, not names
 * found by regular expressions.
 *
 * The two storage packages may translate their record containers and historical
 * spellings, but they may not:
 * - declare a local type guard for a Review Kernel model type;
 * - assert an unknown value directly into a Review Kernel model type; or
 * - omit a call to the shared decoder from the modules that turn persisted
 *   payloads into domain values.
 *
 * The checks run over TypeScript symbols resolved from the workspace, so an
 * alias, imported rename, or differently named helper cannot hide a bypass.
 */
export function assertDomainStorageArchitecture(
  files: readonly TypeScriptSource[],
  root: string = path.resolve(import.meta.dirname, '../..'),
): void {
  const program = createTypeScriptSourceProgram(files, root);
  const checker = program.getTypeChecker();
  const modelFile = MODEL_FILE;
  const decoderFile = DECODER_FILE;

  const resolvedSymbol = (symbol: ts.Symbol | undefined): ts.Symbol | undefined =>
    symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  const isDecoderSymbol = (symbol: ts.Symbol | undefined): boolean => {
    const resolved = resolvedSymbol(symbol);
    return Boolean(
      resolved?.declarations?.some((declaration) =>
        isWorkspaceFile(declaration.getSourceFile().fileName, decoderFile),
      ),
    );
  };

  for (const file of DOMAIN_STORAGE_BOUNDARY_FILES) {
    const sourceFile = program.getSourceFile(path.resolve(root, file));
    assert.ok(sourceFile, `missing domain storage boundary: ${file}`);
    const calledDecoders = new Set<string>();

    const visit = (node: ts.Node): void => {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))
        assert.equal(
          typeNodeUsesDomainModel(node.type, checker, modelFile),
          false,
          `${file} asserts into a Review Kernel domain type instead of decoding it`,
        );
      if (
        ts.isTypePredicateNode(node) &&
        node.type &&
        typeNodeUsesDomainModel(node.type, checker, modelFile)
      ) {
        assert.fail(
          `${file} declares a local type predicate for a Review Kernel domain type; use the shared decoder`,
        );
      }
      if (ts.isCallExpression(node)) {
        const symbol =
          ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)
            ? checker.getSymbolAtLocation(node.expression)
            : undefined;
        if (isDecoderSymbol(symbol)) {
          const resolved = resolvedSymbol(symbol);
          if (resolved) calledDecoders.add(resolved.getName());
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    for (const decoder of requiredDecoders[file] ?? [])
      assert.ok(
        calledDecoders.has(decoder),
        `${file} must call the shared ${decoder} in its persistence path`,
      );
  }
}
