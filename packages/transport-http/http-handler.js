import { safeErrorCode, safeOperation, validRequestId } from '../diagnostics/src/index.js';
/** Host-neutral JSON HTTP transport for the review UI. */
export const COSPACE_API_PATH = '/cospace-api';
export const COSPACE_EVENTS_PATH = '/cospace-events';

/**
 * Build one JSON POST handler for the review API.
 * @param {object} api - facade from `createHostApi`.
 * @param {object} [options]
 * @param {string} [options.token] - local session token carriers check per request.
 * @param {boolean} [options.sameOriginGuard=true] - reject requests whose `Origin`
 *   header does not match `http://<Host>`. This is the transport's own CSRF defense
 *   for carriers without host admission (a local daemon that pins Host and checks a
 *   token). A route the host itself admits (a web-server route registered with
 *   `auth:'required'`) passes `false` so the handler never re-decides admission the
 *   host already made.
 * @returns {(req: object, res: object, peer?: object) => Promise<void>} dispatch
 *   handler. A carrier that admits requests itself passes the admitted peer as
 *   the trailing argument; the handler forwards it to the API untouched and
 *   never re-decides admission.
 */
export function createHttpHandler(api, { token, sameOriginGuard = true, diagnostics = () => {} } = {}) {
  const emit = (...args) => { try { diagnostics(...args); } catch {} };
  let lastRejection = 0, rejected = 0;
  const rejectAuth = () => { rejected++; if (Date.now() - lastRejection >= 60000) { emit('request.failure', { level: 'warn', errorCode: 'FORBIDDEN', outcome: 'rejected', count: Math.min(rejected, 86400000) }); rejected = 0; lastRejection = Date.now(); } };
  return async (req,res,peer) => {
    if (token && req.headers?.['x-cospace-token'] !== token) { rejectAuth(); res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'FORBIDDEN',message:'Invalid local session'}}));return; }
    if (sameOriginGuard && req.headers?.origin && req.headers.origin !== `http://${req.headers.host}`) { rejectAuth(); res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'FORBIDDEN',message:'Cross-origin request denied'}}));return; }
    if (req.url !== undefined && req.url !== COSPACE_API_PATH) { res.writeHead(404);res.end();return; }
    if (req.method !== 'POST') { res.writeHead(405,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'METHOD_NOT_ALLOWED',message:'仅支持 POST'}}));return; }
    const suppliedId = req.headers?.['x-cospace-request-id'];
    const requestId = validRequestId(suppliedId) ? suppliedId : globalThis.crypto.randomUUID(); const started = performance.now();
    let operation = 'other'; let operationId;
    res.setHeader?.('x-cospace-request-id', requestId);
    try {
      let size=0;const chunks=[];
      for await (const chunk of req) { size+=chunk.length;if(size>1024*1024) throw Object.assign(new Error('请求过大'),{code:'LIMIT_EXCEEDED'}); chunks.push(chunk); }
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      operation = safeOperation(input.method);
      operationId = validRequestId(input.args?.operationId) ? input.args.operationId : undefined;
      const result=await api.dispatch(input.method,input.args,peer);
      emit('request.complete', { requestId, operationId, operation, outcome: 'success', durationMs: Math.round(performance.now() - started) });
      res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify({result}));
    } catch(error) {
      emit('request.failure', { level: 'warn', requestId, operationId, operation, outcome: 'failure', errorCode: safeErrorCode(error), durationMs: Math.round(performance.now() - started) });
      res.writeHead(400,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
      res.end(JSON.stringify({error:{code:error.code || 'INVALID_INPUT',message:error.message || '请求失败',details:error.details}}));
    }
  };
}
