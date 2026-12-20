import path from 'node:path';
import ts from 'typescript';

export interface TypeScriptSource {
  file: string;
  source: string;
}

const sourcePath = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const normalized = (file: string): string => path.resolve(file).replaceAll('\\', '/');

interface CachedConfig {
  text: string;
  options: ts.CompilerOptions;
}

const configCache = new Map<string, CachedConfig>();
const programCache = new Map<string, ts.Program>();

function compilerOptions(
  root: string,
  overrides?: Partial<ts.CompilerOptions>,
): ts.CompilerOptions {
  const configPath = path.join(root, 'tsconfig.json');
  const text = ts.sys.readFile(configPath);
  if (text === undefined) {
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    throw new Error(
      config.error
        ? ts.flattenDiagnosticMessageText(config.error.messageText, '\n')
        : `Unable to read ${configPath}`,
    );
  }
  const cacheKey = `${root}\0${overrides ? JSON.stringify(overrides) : ''}`;
  const cached = configCache.get(cacheKey);
  if (cached?.text === text) return cached.options;
  const config = ts.parseConfigFileTextToJson(configPath, text);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const options = overrides ? { ...parsed.options, ...overrides } : parsed.options;
  configCache.set(cacheKey, { text, options });
  return options;
}

/** Build a compiler program over in-memory source revisions for architecture checks. */
export function createTypeScriptSourceProgram(
  files: readonly TypeScriptSource[],
  root: string,
  overrides?: Partial<ts.CompilerOptions>,
): ts.Program {
  const options = compilerOptions(root, overrides);
  const host = ts.createCompilerHost(options, true);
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
  const cacheKey = `${root}\0${overrides ? JSON.stringify(overrides) : ''}`;
  const previous = programCache.get(cacheKey);
  const program = ts.createProgram([...overlay.keys()], options, host, previous);
  programCache.set(cacheKey, program);
  return program;
}

export const hostGlobalCompilerOptions: Partial<ts.CompilerOptions> = {
  lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  types: ['chrome'],
};

export const storageCompilerOptions: Partial<ts.CompilerOptions> = {
  lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  types: [],
};
