import ts from 'typescript';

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
