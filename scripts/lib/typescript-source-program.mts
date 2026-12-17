import path from 'node:path';
import ts from 'typescript';

export interface TypeScriptSource {
  file: string;
  source: string;
}

const sourcePath = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const normalized = (file: string): string => path.resolve(file).replaceAll('\\', '/');

/** Build a compiler program over in-memory source revisions for architecture checks. */
export function createTypeScriptSourceProgram(
  files: readonly TypeScriptSource[],
  root: string,
): ts.Program {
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
  host.fileExists = (fileName) => overlay.has(normalized(fileName)) || originalFileExists(fileName);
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
  return ts.createProgram([...overlay.keys()], parsed.options, host);
}
