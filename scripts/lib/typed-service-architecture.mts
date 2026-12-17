import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

export interface TypedServiceSource {
  file: string;
  source: string;
}

const SERVICE_NAME = /(?:Service|Port)$/u;
const SERVICE_PARAMETER = /^(?:service|collaboration|toolService)$/iu;
const DYNAMIC_RECEIVER = /^(?:service|collaboration|kernel|port)$/iu;
const SERVICE_PORT_CONSUMERS = new Set(['createToolSpecs', 'createMcpServer']);
const CAST_TYPE = new Set<ts.SyntaxKind>([ts.SyntaxKind.AnyKeyword, ts.SyntaxKind.NeverKeyword]);

function isBroadType(type: ts.TypeNode, source: ts.SourceFile): boolean {
  if (ts.isUnionTypeNode(type)) return type.types.some((member) => isBroadType(member, source));
  if (ts.isParenthesizedTypeNode(type)) return isBroadType(type.type, source);
  if (
    type.kind === ts.SyntaxKind.AnyKeyword ||
    type.kind === ts.SyntaxKind.UnknownKeyword ||
    type.kind === ts.SyntaxKind.ObjectKeyword
  )
    return true;
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName.getText(source);
    if (name === 'Record' || name === 'Readonly' || name === 'Partial') return true;
  }
  if (ts.isTypeLiteralNode(type)) {
    return type.members.some(
      (member) => ts.isIndexSignatureDeclaration(member) && isBroadType(member.type, source),
    );
  }
  return false;
}

function isUnconstrainedReturn(type: ts.TypeNode | undefined, source: ts.SourceFile): boolean {
  if (!type) return true;
  if (type.kind === ts.SyntaxKind.AnyKeyword || type.kind === ts.SyntaxKind.UnknownKeyword)
    return true;
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName.getText(source);
    const argument = type.typeArguments?.[0];
    return (
      (name === 'Promise' || name === 'PromiseLike') &&
      argument !== undefined &&
      isUnconstrainedReturn(argument, source)
    );
  }
  return false;
}

function isDoubleCast(node: ts.AsExpression): boolean {
  return (
    ts.isAsExpression(node.expression) && node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
  );
}

/**
 * Keep business service boundaries statically typed and free of runtime
 * method lookup. This intentionally checks syntax that cannot be justified by
 * a legitimate host protocol: broad service contracts, reflection, runtime
 * Proxies, computed service members, string-keyed invocation, and unsafe casts.
 *
 * Private protocol switches remain legal: they use explicit literal cases and
 * const-fold into direct, typed kernel calls. Host-specific adapters likewise
 * stay legal because their concrete interfaces and method signatures are kept.
 */
export function assertTypedServiceArchitecture(
  files: readonly TypedServiceSource[],
  root: string = path.resolve(import.meta.dirname, '../..'),
): void {
  const violations: string[] = [];
  for (const { file, source } of files) {
    const sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const report = (node: ts.Node, message: string): void => {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      violations.push(
        `${path.relative(root, path.resolve(root, file)).replaceAll('\\', '/')}:${position.line + 1}:${position.character + 1} ${message}`,
      );
    };
    const visit = (node: ts.Node): void => {
      if (
        (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
        SERVICE_NAME.test(node.name.text)
      ) {
        if (ts.isTypeAliasDeclaration(node) && isBroadType(node.type, sourceFile))
          report(
            node,
            `${node.name.text} is a broad business service type; declare concrete operations`,
          );
        if (
          ts.isInterfaceDeclaration(node) &&
          node.members.some(
            (member) =>
              ts.isIndexSignatureDeclaration(member) && isBroadType(member.type, sourceFile),
          )
        )
          report(
            node,
            `${node.name.text} is an unconstrained index-signature service; declare concrete operations`,
          );
        if (ts.isInterfaceDeclaration(node)) {
          for (const member of node.members) {
            if (ts.isMethodSignature(member) && isUnconstrainedReturn(member.type, sourceFile))
              report(
                member,
                `${node.name.text} method ${member.name?.getText(sourceFile) ?? '<computed>'} must declare a concrete return type`,
              );
          }
        }
      }
      if (
        (ts.isFunctionLike(node) || ts.isFunctionDeclaration(node)) &&
        'name' in node &&
        node.name &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'invokeService'
      )
        report(
          node,
          'string-keyed invokeService dispatch is forbidden in the business service path',
        );
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        SERVICE_PORT_CONSUMERS.has(node.name.text) &&
        node.parameters[0]?.type?.getText(sourceFile).replace(/\s+/gu, '') !== 'ReviewToolService'
      )
        report(
          node.parameters[0] ?? node,
          `${node.name.text} must accept the authoritative ReviewToolService port`,
        );
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        SERVICE_PORT_CONSUMERS.has(node.expression.text)
      ) {
        const argument = node.arguments[0];
        if (
          argument &&
          ((ts.isIdentifier(argument) && argument.text.toLowerCase().includes('kernel')) ||
            (ts.isPropertyAccessExpression(argument) &&
              argument.name.text.toLowerCase().includes('kernel')))
        )
          report(
            argument,
            `${node.expression.text} must receive ReviewToolService, not the raw ReviewKernel`,
          );
      }
      if (ts.isFunctionLike(node)) {
        for (const parameter of node.parameters) {
          if (
            ts.isIdentifier(parameter.name) &&
            SERVICE_PARAMETER.test(parameter.name.text) &&
            parameter.type &&
            isBroadType(parameter.type, sourceFile)
          )
            report(
              parameter,
              `${parameter.name.text} must use a concrete service port instead of ${parameter.type.getText(sourceFile)}`,
            );
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Reflect' &&
        (node.expression.name.text === 'get' || node.expression.name.text === 'apply')
      )
        report(node, 'business service work must not use Reflect.get/Reflect.apply');
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Proxy'
      )
        report(node, 'runtime Proxy dispatch is forbidden in the typed service path');
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        DYNAMIC_RECEIVER.test(node.expression.text)
      )
        report(
          node,
          `${node.expression.text}[...] performs dynamic service dispatch instead of a named method call`,
        );
      if (ts.isAsExpression(node) && (CAST_TYPE.has(node.type.kind) || isDoubleCast(node)))
        report(node, 'unsafe type assertion escapes the service contract');
      if (
        ts.isNonNullExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        DYNAMIC_RECEIVER.test(node.expression.expression.text)
      )
        report(node, 'unconfirmed optional service capability must be narrowed before use');
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  assert.deepEqual(violations, [], violations.join('\n'));
}
