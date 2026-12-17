import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import {
  createTypeScriptSourceProgram,
  type TypeScriptSource,
} from './typescript-source-program.mts';

export type TypedServiceSource = TypeScriptSource;

const PORT_FILE = 'packages/transport-mcp/service.ts';
const SERVICE_PACKAGE_PREFIX = 'packages/transport-mcp/';
const KERNEL_LIBRARY = 'lib.es2015.reflect.d.ts';
const PROXY_LIBRARY = 'lib.es2015.proxy.d.ts';
const PORT_CONSUMERS = [
  { file: 'packages/transport-mcp/handlers.ts', name: 'createToolSpecs' },
  { file: 'packages/transport-mcp/server.ts', name: 'createMcpServer' },
] as const;

const normalized = (file: string): string => path.resolve(file).replaceAll('\\', '/');

function isInLibrary(node: ts.Node, library: string): boolean {
  const source = node.getSourceFile().fileName.replaceAll('\\', '/');
  return source.endsWith(`/${library}`);
}

/**
 * Keep business service boundaries statically typed and free of runtime method
 * lookup. The checks follow TypeScript types and declarations instead of
 * variable/interface naming conventions:
 *
 * - the MCP tool entry points must consume the authoritative
 *   `ReviewToolService` declaration, and their arguments must have that type;
 * - computed access on any port-shaped type (including aliases and mapped
 *   forms) or with keys drawn only from the port's method names is rejected;
 * - reflection, runtime proxies and casts away from the port are rejected
 *   wherever they occur in the service boundary modules;
 * - weak exported object contracts in the service package are rejected.
 *
 * Private protocol switches remain legal: they use explicit literal cases and
 * contain direct, typed kernel calls rather than dynamic service lookup.
 */
export function assertTypedServiceArchitecture(
  files: readonly TypedServiceSource[],
  root: string = path.resolve(import.meta.dirname, '../..'),
): void {
  const program = createTypeScriptSourceProgram(files, root);
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  const report = (node: ts.Node, message: string): void => {
    const source = node.getSourceFile();
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(
      `${path.relative(root, source.fileName).replaceAll('\\', '/')}:${position.line + 1}:${position.character + 1} ${message}`,
    );
  };

  const portSource = program.getSourceFile(normalized(path.resolve(root, PORT_FILE)));
  const portDeclaration = portSource?.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === 'ReviewToolService',
  );
  assert.ok(portDeclaration, `missing authoritative ReviewToolService declaration: ${PORT_FILE}`);
  const portSymbol = checker.getSymbolAtLocation(portDeclaration.name);
  assert.ok(portSymbol, `ReviewToolService must be a named declaration: ${PORT_FILE}`);
  const portType = checker.getDeclaredTypeOfSymbol(portSymbol);
  const portMembers = new Map(
    portType.getProperties().map((property) => [property.name, property]),
  );
  const portMemberNames = new Set(portMembers.keys());
  const portDeclarationSuffix = `/${PORT_FILE}`;

  function isPortSymbol(symbol: ts.Symbol | undefined): boolean {
    return Boolean(
      symbol?.declarations?.some(
        (declaration) =>
          ts.isInterfaceDeclaration(declaration) &&
          declaration.name.text === 'ReviewToolService' &&
          normalized(declaration.getSourceFile().fileName).endsWith(portDeclarationSuffix),
      ),
    );
  }

  function isExactPortType(type: ts.Type, seen = new Set<ts.Type>()): boolean {
    if (seen.has(type)) return false;
    seen.add(type);
    if (isPortSymbol(type.getSymbol())) return true;
    const alias = type.aliasSymbol;
    if (alias) {
      for (const declaration of alias.declarations ?? []) {
        if (!ts.isTypeAliasDeclaration(declaration)) continue;
        const target = checker.getTypeFromTypeNode(declaration.type);
        if (isExactPortType(target, seen)) return true;
      }
    }
    return false;
  }

  function isPortLikeType(type: ts.Type, seen = new Set<ts.Type>()): boolean {
    if (seen.has(type)) return false;
    seen.add(type);
    if (isExactPortType(type)) return true;
    if (type.aliasTypeArguments?.some((argument) => isPortLikeType(argument, seen))) return true;
    if (type.isUnion()) return type.types.some((member) => isPortLikeType(member, seen));
    if (type.isIntersection()) return type.types.some((member) => isPortLikeType(member, seen));
    const alias = type.aliasSymbol;
    if (alias) {
      for (const declaration of alias.declarations ?? []) {
        if (!ts.isTypeAliasDeclaration(declaration)) continue;
        if (isPortLikeType(checker.getTypeFromTypeNode(declaration.type), seen)) return true;
      }
    }
    return false;
  }

  function keyNames(type: ts.Type, seen = new Set<ts.Type>()): string[] | null {
    if (seen.has(type)) return null;
    seen.add(type);
    if (type.isStringLiteral()) return [type.value];
    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type);
      return constraint ? keyNames(constraint, seen) : null;
    }
    if (type.isUnion()) {
      const names: string[] = [];
      for (const member of type.types) {
        const memberNames = keyNames(member, seen);
        if (memberNames === null) return null;
        names.push(...memberNames);
      }
      return names;
    }
    return null;
  }

  function isPortMethodKeyType(type: ts.Type): boolean {
    const names = keyNames(type);
    return Boolean(names?.length) && names!.every((name) => portMemberNames.has(name));
  }

  function hasNullish(type: ts.Type): boolean {
    return (
      (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0 ||
      (type.isUnion() && type.types.some(hasNullish))
    );
  }

  function isReflectionCall(node: ts.CallExpression): boolean {
    const signature = checker.getResolvedSignature(node);
    const declaration = signature?.declaration;
    if (!declaration || !isInLibrary(declaration, KERNEL_LIBRARY)) return false;
    if (!('name' in declaration) || !declaration.name || !ts.isIdentifier(declaration.name))
      return false;
    return declaration.name.text === 'get' || declaration.name.text === 'apply';
  }

  function isRuntimeProxy(node: ts.Node): boolean {
    if (ts.isNewExpression(node)) {
      const type = checker.getTypeAtLocation(node.expression);
      return [checker.getSymbolAtLocation(node.expression), type.getSymbol()].some((symbol) =>
        symbol?.declarations?.some((declaration) => isInLibrary(declaration, PROXY_LIBRARY)),
      );
    }
    if (ts.isCallExpression(node)) {
      const declaration = checker.getResolvedSignature(node)?.declaration;
      return declaration ? isInLibrary(declaration, PROXY_LIBRARY) : false;
    }
    return false;
  }

  function isBroadObjectType(type: ts.Type): boolean {
    if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) !== 0)
      return true;
    if (type.isUnion() || type.isIntersection())
      return type.types.some((member) => isBroadObjectType(member));
    const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
    if (!index) return false;
    return (
      (index.type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 ||
      index.type.getCallSignatures().length > 0
    );
  }

  const consumerDeclarations = new Map<ts.Declaration, string>();
  for (const consumer of PORT_CONSUMERS) {
    const source = program.getSourceFile(normalized(path.resolve(root, consumer.file)));
    const declaration = source?.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === consumer.name,
    );
    assert.ok(declaration, `missing service consumer declaration: ${consumer.name}`);
    consumerDeclarations.set(declaration, consumer.name);
    const parameter = declaration.parameters[0];
    if (!parameter) {
      report(declaration, `${consumer.name} must accept the authoritative ReviewToolService port`);
      continue;
    }
    const parameterType = checker.getTypeAtLocation(parameter);
    if (!isExactPortType(parameterType)) {
      report(
        parameter,
        `${consumer.name} must accept the authoritative ReviewToolService port, not ${checker.typeToString(parameterType)}`,
      );
    }
  }

  for (const { file } of files) {
    const source = program.getSourceFile(normalized(path.resolve(root, file)));
    if (!source) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isElementAccessExpression(node)) {
        const receiverType = checker.getTypeAtLocation(node.expression);
        const keyType = checker.getTypeAtLocation(node.argumentExpression);
        if (isPortLikeType(receiverType) || isPortMethodKeyType(keyType)) {
          report(
            node,
            'computed access cannot dispatch ReviewToolService capabilities; call a named typed method',
          );
        }
      }
      if (ts.isCallExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        const consumer = declaration ? consumerDeclarations.get(declaration) : undefined;
        if (consumer) {
          const argument = node.arguments[0];
          if (!argument) {
            report(node, `${consumer} must receive the authoritative ReviewToolService port`);
          } else if (!isExactPortType(checker.getTypeAtLocation(argument))) {
            report(
              argument,
              `${consumer} must receive ReviewToolService, not the raw ReviewKernel or another service shape`,
            );
          }
        }
        if (isReflectionCall(node)) {
          report(node, 'business service work must not use Reflect.get/Reflect.apply');
        }
        if (
          ts.isElementAccessExpression(node.expression) &&
          !node.questionDotToken &&
          !node.expression.questionDotToken &&
          !isPortLikeType(checker.getTypeAtLocation(node.expression.expression)) &&
          !isPortMethodKeyType(checker.getTypeAtLocation(node.expression.argumentExpression))
        ) {
          report(
            node,
            'dynamic service dispatch cannot call a method selected by a computed property name',
          );
        }
      }
      if (isRuntimeProxy(node)) {
        report(node, 'runtime Proxy dispatch is forbidden in the typed service path');
      }
      if (
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        (node.type.kind === ts.SyntaxKind.AnyKeyword ||
          node.type.kind === ts.SyntaxKind.NeverKeyword ||
          ((ts.isAsExpression(node.expression) || ts.isTypeAssertionExpression(node.expression)) &&
            node.expression.type.kind === ts.SyntaxKind.UnknownKeyword))
      ) {
        report(node, 'unsafe type assertion escapes the service contract');
      } else if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const sourceType = checker.getTypeAtLocation(node.expression);
        const targetType = checker.getTypeFromTypeNode(node.type);
        if (isPortLikeType(sourceType) && !checker.isTypeAssignableTo(targetType, sourceType)) {
          report(node, 'unsafe type assertion escapes the service contract');
        }
      }
      if (
        ts.isNonNullExpression(node) &&
        (ts.isPropertyAccessExpression(node.expression) ||
          ts.isElementAccessExpression(node.expression)) &&
        hasNullish(checker.getTypeAtLocation(node.expression)) &&
        isPortLikeType(checker.getTypeAtLocation(node.expression.expression))
      ) {
        report(node, 'unconfirmed optional service capability must be narrowed before use');
      }
      if (
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
        normalized(source.fileName).includes(`/${SERVICE_PACKAGE_PREFIX}`) &&
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0 &&
        isBroadObjectType(checker.getTypeAtLocation(node.name))
      ) {
        report(
          node,
          'an exported service-layer contract must not be a broad object or unconstrained index signature',
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  assert.deepEqual(violations, [], violations.join('\n'));
}
