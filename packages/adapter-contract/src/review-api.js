/** Stable, host-neutral request and change-feed contract used by review-ui. */
export const REVIEW_API_VERSION = 1;

export const REVIEW_API_METHODS = Object.freeze([
  'listSpaces', 'listDocuments', 'getTreeSnapshot', 'getDocumentSummaries',
  'createFolder', 'moveNode', 'deleteFolder', 'renameFolder', 'createDocument',
  'readDocument', 'readCollaboration', 'saveInstructions', 'deleteDocument',
  'decide', 'updateDocument', 'listComments', 'createComment', 'deleteComment',
]);

const methods = new Set(REVIEW_API_METHODS);
export const REVIEW_HOST_EXTENSION_METHODS = Object.freeze(['getUser', 'sendComments']);
const hostMethods = new Set(REVIEW_HOST_EXTENSION_METHODS);
export const REVIEW_CHANGE_EVENT_TYPES = Object.freeze(['ready', 'reset', 'changed', 'tree.changed']);
const eventTypes = new Set(REVIEW_CHANGE_EVENT_TYPES);

const text = value => typeof value === 'string' && value.length > 0;
const nullableText = value => value === null || typeof value === 'string';
const integer = value => Number.isSafeInteger(value) && value >= 0;
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const argRules = {
  listSpaces: { required: [], fields: {} },
  listDocuments: { required: [], fields: {} },
  getTreeSnapshot: { required: [], fields: {} },
  getDocumentSummaries: { required: [], fields: {} },
  createFolder: { required: ['name','baseTreeRevision','operationId'], fields: { parentId: nullableText, name: text, baseTreeRevision: integer, operationId: text } },
  moveNode: { required: ['nodeId','baseTreeRevision','operationId'], fields: { nodeId: text, parentId: nullableText, beforeNodeId: nullableText, baseTreeRevision: integer, operationId: text } },
  deleteFolder: { required: ['nodeId','baseTreeRevision','operationId'], fields: { nodeId: text, baseTreeRevision: integer, operationId: text } },
  renameFolder: { required: ['nodeId','name','baseTreeRevision','operationId'], fields: { nodeId: text, name: text, baseTreeRevision: integer, operationId: text } },
  createDocument: { required: ['operationId'], fields: { title: text, content: value => typeof value === 'string', parentId: nullableText, baseTreeRevision: integer, operationId: text }, custom: value => text(value.title) || typeof value.content === 'string' },
  readDocument: { required: ['docId'], fields: { docId: text } },
  readCollaboration: { required: [], fields: { docId: text } },
  saveInstructions: { required: ['scope','content','baseVersion','operationId'], fields: { scope: value => value === 'global' || value === 'document', docId: text, content: value => typeof value === 'string', baseVersion: integer, operationId: text }, custom: value => value.scope !== 'document' || text(value.docId) },
  deleteDocument: { required: ['docId','operationId'], fields: { docId: text, baseTreeRevision: integer, operationId: text } },
  decide: { required: ['docId','suggestionId','decision','operationId'], fields: { docId: text, suggestionId: text, decision: value => value === 'accept' || value === 'reject', revision: integer, operationId: text } },
  updateDocument: { required: ['docId','baseVersion','content','operationId'], fields: { docId: text, baseVersion: integer, content: value => typeof value === 'string', operationId: text } },
  listComments: { required: ['docId'], fields: { docId: text } },
  createComment: { required: ['docId','quote','body','anchor','operationId'], fields: { docId: text, quote: value => typeof value === 'string', body: text, anchor: value => object(value) && integer(value.from) && integer(value.to) && integer(value.version), operationId: text, revision: integer } },
  deleteComment: { required: ['docId','commentId','operationId'], fields: { docId: text, commentId: text, revision: integer, operationId: text } },
};

function validateArgs(method, args) {
  const rule = argRules[method];
  if (!object(args)) return false;
  if (Object.keys(args).some(key => !(key in rule.fields))) return false;
  if (rule.required.some(key => args[key] === undefined)) return false;
  if (Object.entries(args).some(([key, value]) => value !== undefined && !rule.fields[key]?.(value))) return false;
  return rule.custom ? rule.custom(args) : true;
}

function validateResult(method, result) {
  if (method === 'listSpaces') return Array.isArray(result) && result.every(item => object(item) && text(item.id) && text(item.name));
  if (['listDocuments','getDocumentSummaries'].includes(method)) return Array.isArray(result) && result.every(item => object(item) && text(item.id) && text(item.title) && integer(item.version));
  if (method === 'listComments') return Array.isArray(result) && result.every(item => object(item) && text(item.id));
  if (method === 'getTreeSnapshot') return object(result) && Array.isArray(result.documents) && result.documents.every(item => object(item) && text(item.id) && text(item.title) && integer(item.version)) && Array.isArray(result.nodes) && result.nodes.every(object) && integer(result.treeRevision);
  if (method === 'readDocument') return result === null || (object(result) && text(result.id) && typeof result.content === 'string' && integer(result.version) && Array.isArray(result.suggestions) && Array.isArray(result.comments));
  if (method === 'readCollaboration') return object(result) && 'global' in result && 'document' in result;
  if (method === 'createDocument') return object(result) && text(result.id) && integer(result.version);
  return object(result);
}

export function isReviewApiMethod(method) { return methods.has(method); }
export function isReviewHostExtensionMethod(method) { return hostMethods.has(method); }

export function assertReviewHostMethod(method) {
  if (isReviewApiMethod(method) || isReviewHostExtensionMethod(method)) return method;
  return assertReviewApiMethod(method);
}

export function assertReviewApiMethod(method) {
  if (!isReviewApiMethod(method)) {
    const safeMethod = typeof method === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) ? method : null;
    throw Object.assign(new Error('Unsupported Review API method'), {
      code: 'METHOD_NOT_FOUND', faultDomain: 'edge',
      ...(safeMethod ? { details: { method: safeMethod } } : {}),
    });
  }
  return method;
}

/** Return a validated event or null; malformed host events never reach shared UI. */
export function validateReviewChangeEvent(event) {
  if (!event || typeof event !== 'object' || !eventTypes.has(event.type)) return null;
  if (event.cursor !== undefined && (!Number.isSafeInteger(event.cursor) || event.cursor < 0)) return null;
  if (event.revision !== undefined && (!Number.isSafeInteger(event.revision) || event.revision < 0)) return null;
  if (event.treeRevision !== undefined && (!Number.isSafeInteger(event.treeRevision) || event.treeRevision < 0)) return null;
  if (event.runtimeId !== undefined && (typeof event.runtimeId !== 'string' || event.runtimeId.length > 128)) return null;
  if (event.type === 'changed' && (typeof event.documentId !== 'string' || !event.documentId || event.documentId.length > 256)) return null;
  if (event.type === 'tree.changed' && !Number.isSafeInteger(event.treeRevision)) return null;
  if (event.deleted !== undefined && typeof event.deleted !== 'boolean') return null;
  if (event.kinds !== undefined && (!Array.isArray(event.kinds) || event.kinds.length > 16 || event.kinds.some(kind => typeof kind !== 'string' || kind.length > 64))) return null;
  const safe = { type: event.type };
  for (const key of ['cursor', 'revision', 'treeRevision', 'documentId', 'runtimeId', 'deleted']) {
    if (event[key] !== undefined) safe[key] = event[key];
  }
  if (event.kinds !== undefined) safe.kinds = [...event.kinds];
  return safe;
}

export function validateReviewApiArgs(method, args) {
  assertReviewApiMethod(method);
  if (!validateArgs(method, args)) {
    throw Object.assign(new Error('Review API arguments do not match the method contract'), { code: 'INVALID_INPUT', faultDomain: 'edge' });
  }
  return args;
}

export function validateReviewApiResult(method, result) {
  assertReviewApiMethod(method);
  if (!validateResult(method, result)) {
    throw Object.assign(new Error('Review API response does not match the method contract'), { code: 'INVALID_RESPONSE', faultDomain: 'edge' });
  }
  return result;
}

/**
 * Build the one Review API surface supplied to a shared review page.
 * Host adapters own transport/auth/lifecycle; calls and event shapes follow this contract.
 */
export function createReviewApi({ request, subscribeChanges } = {}) {
  if (typeof request !== 'function') throw new TypeError('Review API requires a request function');
  return Object.freeze({
    version: REVIEW_API_VERSION,
    async request(method, args = {}, options) {
      validateReviewApiArgs(method, args);
      return validateReviewApiResult(method, await request(method, args, options));
    },
    ...(typeof subscribeChanges === 'function' ? {
      subscribeChanges(listener, onStatus) {
        if (typeof listener !== 'function') throw new TypeError('Review API change listener must be a function');
        return subscribeChanges(event => {
          const valid = validateReviewChangeEvent(event);
          if (valid) listener(valid);
        }, onStatus);
      },
    } : {}),
  });
}
