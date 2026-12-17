import ts from 'typescript';

interface BranchCounts {
  covered: number;
  total: number;
}

export const branchFloors = {
  'review-core': 81.7,
  'storage-indexeddb': 80.8,
  'storage-sqlite': 73.8,
  'transport-http': 62.7,
  'transport-mcp': 74.2,
};

export function checkCoverage(
  sources: readonly string[],
  results: ReadonlyMap<string, BranchCounts>,
  floors: Readonly<Record<string, number>>,
) {
  const failures: string[] = [];
  const report: string[] = [];
  for (const [module, floor] of Object.entries(floors)) {
    let covered = 0;
    let total = 0;
    for (const file of sources.filter((source) => source.startsWith(`packages/${module}/`))) {
      const result = results.get(file);
      if (!result) failures.push(`No coverage recorded for ${file}`);
      else {
        covered += result.covered;
        total += result.total;
      }
    }
    if (total === 0) {
      failures.push(`${module}: no measured branches`);
      continue;
    }
    const percent = (100 * covered) / total;
    report.push(
      `${module}: ${percent.toFixed(2)}% branch coverage (${covered}/${total}, floor ${floor.toFixed(2)}%)`,
    );
    if (percent < floor) {
      failures.push(
        `${module}: branch coverage ${percent.toFixed(2)}% is below ${floor.toFixed(2)}%`,
      );
    }
  }
  return { report, failures };
}

/**
 * A type-only module cannot contribute runtime branch coverage. Its erased
 * JavaScript must not count as an unmeasured executable source; any surviving
 * runtime statement still requires real coverage.
 */
export function hasRuntimeCode(source: string): boolean {
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
    },
  }).outputText;
  const sourceFile = ts.createSourceFile(
    'coverage-source.ts',
    output,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  return sourceFile.statements.some((statement) => {
    if (ts.isEmptyStatement(statement)) return false;
    if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression))
      return false;
    if (!ts.isExportDeclaration(statement)) return true;
    if (statement.moduleSpecifier) return true;
    return !(
      !statement.exportClause ||
      (ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.length === 0)
    );
  });
}
