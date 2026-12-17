import assert from 'node:assert/strict';

export interface ReviewApiSource {
  file: string;
  source: string;
}

const SCHEMA_FILE = 'packages/adapter-contract/src/review-api-schema.ts';
const CONTRACT_RUNTIME = 'packages/adapter-contract/src/review-api.ts';
const CONTRACT_INDEX = 'packages/adapter-contract/src/index.ts';
const HOST_RUNTIME = 'packages/host-api/src/review-api.ts';
const HOST_INDEX = 'packages/host-api/src/index.ts';

const containsDoubleCast = (source: string): boolean =>
  /\bas\s+unknown\s+as\b/u.test(source) || /\bas\s+never\b/u.test(source);

/**
 * Enforce the Review API execution architecture, not a naming convention for
 * every Schema in the repository. Local Zod schemas remain allowed elsewhere.
 */
export function assertReviewApiArchitecture(
  files: readonly ReviewApiSource[],
  methods: readonly string[],
): void {
  const byFile = new Map(files.map(({ file, source }) => [file, source]));
  const sourceOf = (file: string): string => {
    const source = byFile.get(file);
    assert.ok(source, `missing Review API architecture boundary: ${file}`);
    return source;
  };

  const schema = sourceOf(SCHEMA_FILE);
  assert.match(
    schema,
    /Object\.keys\(reviewApiContract\)/,
    'method names must derive from the registry',
  );
  assert.doesNotMatch(
    schema,
    /\bz\.(?:any|unknown)\s*\(/u,
    'Review API schemas must not erase fields with any/unknown',
  );
  assert.equal(
    containsDoubleCast(schema),
    false,
    'Review API schemas must not bypass validation with double casts',
  );

  for (const { file, source } of files) {
    if (!file.startsWith('packages/adapter-contract/src/') || file === SCHEMA_FILE) continue;
    assert.doesNotMatch(
      source,
      /from\s+['"]zod['"]|\bz\.(?:object|strictObject|looseObject|enum|union|discriminatedUnion)\s*\(/u,
      `${file} must use the Review API schema registry instead of declaring another Review schema`,
    );
    const copiedMethods = methods.filter((method) =>
      new RegExp(`['"]${method}['"]`, 'u').test(source),
    );
    assert.ok(
      copiedMethods.length < 3,
      `${file} repeats Review API method names instead of deriving them from the registry`,
    );
  }

  const runtime = sourceOf(CONTRACT_RUNTIME);
  assert.match(runtime, /from\s+['"]\.\/review-api-schema\.ts['"]/u);
  assert.match(runtime, /parseReviewApiRequest\s*\(/u);
  assert.match(runtime, /parseReviewApiResult\s*\(/u);
  assert.doesNotMatch(runtime, /export\s+const\s+REVIEW_API_METHODS\b/u);
  assert.equal(containsDoubleCast(runtime), false, `${CONTRACT_RUNTIME} must not use double casts`);

  const contractIndex = sourceOf(CONTRACT_INDEX);
  assert.doesNotMatch(
    contractIndex,
    /export\s+(?:interface|type)\s+Review(?:Api\b|ApiMethod\b|ApiRequestMap\b|ApiResultMap\b|Document\b|DocumentSummary\b|TreeSnapshot\b|ChangeEvent\b)/u,
    `${CONTRACT_INDEX} must re-export contract types instead of declaring parallel shapes`,
  );

  const hostRuntime = sourceOf(HOST_RUNTIME);
  assert.match(hostRuntime, /validateReviewApiArgs\s*\(/u);
  assert.match(hostRuntime, /validateReviewApiResult\s*\(/u);
  assert.match(
    hostRuntime,
    /const\s+reviewApiHandlers\s*:\s*ReviewApiHandlers\s*=\s*\{/u,
    'Review API handlers must use the complete mapped handler type',
  );
  assert.match(hostRuntime, /dispatchReviewApi/u);
  assert.equal(containsDoubleCast(hostRuntime), false, `${HOST_RUNTIME} must not use double casts`);

  const hostIndex = sourceOf(HOST_INDEX);
  assert.match(hostIndex, /validateReviewApiArgs\s*\(/u);
  assert.match(hostIndex, /dispatchReviewApi\(review,\s*hostMethod,\s*input\)/u);
  assert.match(hostIndex, /dispatchRaw/u);
  const reviewMethodCall = new RegExp(
    `\\b(?:kernel|review|reviewKernel)\\s*\\.\\s*(?:${methods.join('|')})\\s*\\(`,
    'u',
  );
  for (const { file, source } of files) {
    if (!file.startsWith('packages/host-api/src/')) continue;
    assert.doesNotMatch(
      source,
      /from\s+['"]zod['"]|\bz\.(?:object|strictObject|looseObject|enum|union|discriminatedUnion)\s*\(/u,
      `${file} must not declare an alternate Review API schema outside adapter-contract`,
    );
    if (file !== HOST_RUNTIME)
      assert.doesNotMatch(
        source,
        reviewMethodCall,
        `${file} bypasses the authoritative Review API dispatcher with a direct kernel call`,
      );
  }

  const dshEntry = sourceOf('adapters/dsh/index.ts');
  assert.match(dshEntry, /runtime\.dispatchRaw\s*\(/u);
  assert.doesNotMatch(dshEntry, /runtime\.dispatch\s+as\s+unknown\s+as/u);

  const extensionBackground = sourceOf('apps/browser-extension/background.ts');
  assert.match(extensionBackground, /dispatchReviewApi\(reviewKernel,\s*method,\s*args\)/u);
  assert.doesNotMatch(
    extensionBackground,
    /\breviewKernel\s*\.\s*(?:listSpaces|listDocuments|getTreeSnapshot|getDocumentSummaries|createFolder|moveNode|deleteFolder|renameFolder|createDocument|readDocument|readCollaboration|saveInstructions|deleteDocument|decide|updateDocument|listComments|createComment|deleteComment)\s*\(/u,
    'browser extension Review API routes must use the authoritative Review API boundary',
  );

  const httpClient = sourceOf('packages/transport-http/client.ts');
  assert.match(httpClient, /validateReviewApiArgs\s*\(/u);
  assert.match(httpClient, /validateReviewApiResult\s*\(/u);
  assert.match(httpClient, /validateReviewChangeEvent\s*\(/u);
  assert.doesNotMatch(
    httpClient,
    /function\s+parseChangeEvent\s*\(/u,
    'the HTTP client must not maintain a second Change Event validator',
  );

  const changeSync = sourceOf('packages/review-ui/src/document-change-sync.ts');
  assert.doesNotMatch(
    changeSync,
    /method:\s*string/u,
    'shared UI change sync must not accept arbitrary Review API method names',
  );
  assert.match(
    changeSync,
    /method:\s*'getDocumentSummaries'\s*\|\s*'getTreeSnapshot'/u,
    'shared UI change sync may only request the two snapshot methods',
  );
  assert.match(
    sourceOf('packages/review-ui/src/use-document-change-sync.ts'),
    /request:\s*api\.request/u,
    'the UI hook must pass the typed Review API request through unchanged',
  );
  assert.match(
    sourceOf('packages/review-ui/src/ServiceGate.tsx'),
    /current\.run\(/u,
    'the service gate must run typed Review API operations',
  );

  for (const file of [
    SCHEMA_FILE,
    CONTRACT_RUNTIME,
    HOST_RUNTIME,
    HOST_INDEX,
    'packages/transport-http/http-handler.ts',
    'packages/transport-http/client.ts',
    'adapters/dsh/index.ts',
    'apps/browser-extension/background.ts',
    'packages/review-ui/src/use-document-change-sync.ts',
    'packages/review-ui/src/ServiceGate.tsx',
    'packages/review-ui/src/SpaceSidebar.tsx',
    'packages/review-ui/src/DocumentPreferences.tsx',
  ]) {
    const source = sourceOf(file);
    assert.equal(
      containsDoubleCast(source) || /\bas\s+never\b/u.test(source),
      false,
      `${file} must not escape the Review API contract with an unsafe assertion`,
    );
  }
}
