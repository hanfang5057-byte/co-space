import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import {
  createTypeScriptSourceProgram,
  storageCompilerOptions,
  type TypeScriptSource,
} from './typescript-source-program.mts';

const MODEL_FILE = 'packages/review-core/src/model.ts';
const DECODER_FILE = 'packages/review-core/src/domain-decoder.ts';
const WRITE_VALIDATOR_FILE = 'packages/review-core/src/domain-write-validation.ts';

/**
 * Current persistence-boundary modules. Legacy relational services are not in
 * this list: the product architecture gate prevents the kernel path from
 * importing them, and their old schema columns remain migration fixtures.
 */
export const DOMAIN_STORAGE_BOUNDARY_FILES = [
  'packages/storage-sqlite/src/kernel-records.ts',
  'packages/storage-sqlite/src/kernel-state.ts',
  'packages/storage-sqlite/src/kernel-migration.ts',
  'packages/storage-sqlite/src/data-layout.ts',
  'packages/storage-sqlite/src/data-state.ts',
  'packages/storage-sqlite/src/review-storage.ts',
  'packages/storage-indexeddb/records.ts',
  'packages/storage-indexeddb/index.ts',
  'packages/storage-indexeddb/backup.ts',
  'packages/storage-indexeddb/backup-export.ts',
  'packages/storage-indexeddb/backup-restore.ts',
  'packages/storage-indexeddb/errors.ts',
  'packages/storage-indexeddb/fingerprint.ts',
  'packages/storage-indexeddb/idb.ts',
  'packages/storage-indexeddb/operations.ts',
  'packages/storage-indexeddb/placements.ts',
] as const;

/** Retired SQLite relational services, kept only for migration fixtures. */
export const LEGACY_DOMAIN_STORAGE_FILES = [
  'packages/storage-sqlite/src/collaboration-store.ts',
  'packages/storage-sqlite/src/comments.ts',
  'packages/storage-sqlite/src/review-core.ts',
  'packages/storage-sqlite/src/space-repository.ts',
  'packages/storage-sqlite/src/space-service.ts',
  'packages/storage-sqlite/src/migrations/backup.ts',
  'packages/storage-sqlite/src/migrations/collaboration.ts',
  'packages/storage-sqlite/src/migrations/index.ts',
  'packages/storage-sqlite/src/migrations/schema.ts',
] as const;

const requiredSharedCalls: Readonly<
  Record<string, readonly { moduleFile: string; functions: readonly string[] }[]>
> = {
  'packages/storage-sqlite/src/kernel-records.ts': [
    { moduleFile: DECODER_FILE, functions: ['decodeReviewDocument', 'decodeReviewTreeNode'] },
  ],
  'packages/storage-sqlite/src/review-storage.ts': [
    {
      moduleFile: WRITE_VALIDATOR_FILE,
      functions: ['assertWritableReviewDocument', 'assertWritableReviewTree'],
    },
  ],
  'packages/storage-sqlite/src/kernel-state.ts': [
    {
      moduleFile: WRITE_VALIDATOR_FILE,
      functions: ['assertWritableReviewTree'],
    },
  ],
  'packages/storage-indexeddb/records.ts': [
    { moduleFile: DECODER_FILE, functions: ['decodeReviewDocument'] },
  ],
  'packages/storage-indexeddb/index.ts': [
    {
      moduleFile: WRITE_VALIDATOR_FILE,
      functions: ['assertWritableReviewDocument', 'assertWritableReviewTree'],
    },
  ],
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
 *   payloads into domain values; or
 * - omit the shared strict write validator from the two transaction boundaries.
 *
 * The checks run over TypeScript symbols resolved from the workspace, so an
 * alias, imported rename, or differently named helper cannot hide a bypass.
 */
export function assertDomainStorageArchitecture(
  files: readonly TypeScriptSource[],
  root: string = path.resolve(import.meta.dirname, '../..'),
  providedProgram?: ts.Program,
): void {
  const modelFile = MODEL_FILE;
  const registeredStorageFiles = new Set<string>([
    ...DOMAIN_STORAGE_BOUNDARY_FILES,
    ...LEGACY_DOMAIN_STORAGE_FILES,
  ]);
  for (const source of files) {
    const normalized = path.relative(root, path.resolve(root, source.file)).replaceAll('\\', '/');
    if (
      (normalized.startsWith('packages/storage-indexeddb/') ||
        normalized.startsWith('packages/storage-sqlite/src/')) &&
      !registeredStorageFiles.has(normalized)
    )
      assert.fail(
        `${normalized} is a new storage module; register it for domain architecture review`,
      );
  }
  const program =
    providedProgram ?? createTypeScriptSourceProgram(files, root, storageCompilerOptions);
  const checker = program.getTypeChecker();

  const resolvedSymbol = (symbol: ts.Symbol | undefined): ts.Symbol | undefined =>
    symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  const sharedCallKey = (symbol: ts.Symbol | undefined): string | null => {
    const resolved = resolvedSymbol(symbol);
    if (!resolved) return null;
    for (const moduleFile of [DECODER_FILE, WRITE_VALIDATOR_FILE])
      if (
        resolved.declarations?.some((declaration) =>
          isWorkspaceFile(declaration.getSourceFile().fileName, moduleFile),
        )
      )
        return `${moduleFile}:${resolved.getName()}`;
    return null;
  };

  for (const file of DOMAIN_STORAGE_BOUNDARY_FILES) {
    const sourceFile = program.getSourceFile(path.resolve(root, file));
    assert.ok(sourceFile, `missing domain storage boundary: ${file}`);
    const calledShared = new Set<string>();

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
        const key = sharedCallKey(symbol);
        if (key) calledShared.add(key);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    for (const requirement of requiredSharedCalls[file] ?? [])
      for (const name of requirement.functions)
        assert.ok(
          calledShared.has(`${requirement.moduleFile}:${name}`),
          `${file} must call the shared ${name} in its persistence path`,
        );
  }
}
