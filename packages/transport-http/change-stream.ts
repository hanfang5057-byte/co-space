import { COSPACE_EVENTS_PATH } from './http-handler.ts';

type ChangeEvent =
  | {
      type: 'changed';
      documentId: string;
      revision?: number | null;
      cursor: number;
      kinds: string[];
      deleted?: boolean;
    }
  | { type: 'tree.changed'; treeRevision: number; cursor: number };
interface ChangeStreamSource {
  subscribeChanges(listener: (event: ChangeEvent) => void): () => void;
  getChangesAfter(cursor: number): { reset: boolean; cursor: number; events: ChangeEvent[] };
}

export interface ChangeStreamRequest {
  headers?: Record<string, string | string[] | undefined>;
  url?: string;
  method?: string;
  complete?: boolean;
  on?(event: string, listener: () => void): unknown;
}
export interface ChangeStreamResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(value?: string): unknown;
  write(value: string): boolean;
  flushHeaders?(): void;
  on(event: string, listener: () => void): unknown;
}
type Request = ChangeStreamRequest;
type Response = ChangeStreamResponse;
interface Stream {
  res: Response;
  sessionId: string | null;
  closed: boolean;
  pending: string[];
  close: () => void;
}

/** Small SSE adapter used by host-authenticated routes. */
export function createChangeStreamHandler(
  space: ChangeStreamSource,
  {
    token,
    runtimeId = 'host',
    diagnostics = () => {},
  }: {
    token?: string;
    runtimeId?: string;
    diagnostics?: (event: string, fields?: Record<string, unknown>) => void;
  } = {},
) {
  const streams = new Set<Stream>();
  const emit = (event: string, fields?: Record<string, unknown>) => {
    try {
      diagnostics(event, fields);
    } catch {}
  };
  const handler = (req: Request, res: Response) => {
    if (token && req.headers?.['x-cospace-token'] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const url = new URL(req.url || COSPACE_EVENTS_PATH, 'http://localhost');
    if (url.pathname !== COSPACE_EVENTS_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' });
      res.end();
      return;
    }
    const parsed = Number(url.searchParams.get('after') || 0);
    const requestedRuntime = url.searchParams.get('runtimeId');
    const after =
      requestedRuntime && requestedRuntime !== runtimeId
        ? 0
        : Number.isSafeInteger(parsed) && parsed >= 0
          ? parsed
          : 0;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    const stream: Stream = {
      res,
      sessionId: url.searchParams.get('sessionId'),
      closed: false,
      pending: [],
      close: () => {},
    };
    streams.add(stream);
    emit('stream.open', { level: 'debug' });
    const send = (name: string, data: unknown, id?: number) => {
      if (stream.closed) return;
      const frame = `${id === undefined ? '' : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      if (stream.pending.length) stream.pending.push(frame);
      else if (!res.write(frame)) stream.pending.push('');
      if (stream.pending.length > 128) {
        stream.pending.length = 0;
        const cursor = space.getChangesAfter(0).cursor;
        stream.pending.push(`event: reset\ndata: ${JSON.stringify({ runtimeId, cursor })}\n\n`);
      }
    };
    const close = () => {
      if (stream.closed) return;
      stream.closed = true;
      streams.delete(stream);
      emit('stream.close', { level: 'debug' });
      clearInterval(heartbeat);
      unsubscribe();
    };
    stream.close = close;
    const flush = () => {
      while (stream.pending.length && !stream.closed) {
        const item = stream.pending.shift();
        if (item && !res.write(item)) break;
      }
    };
    res.on('drain', flush);
    res.on('close', close);
    req.on?.('close', () => {
      if (!req.complete) close();
    });
    const emitChange = (event: ChangeEvent) =>
      event.type === 'tree.changed'
        ? send('tree.changed', { treeRevision: event.treeRevision, runtimeId }, event.cursor)
        : send(
            'document.changed',
            {
              documentId: event.documentId,
              revision: event.revision,
              kinds: event.kinds,
              ...(event.deleted ? { deleted: true } : {}),
              runtimeId,
            },
            event.cursor,
          );
    const unsubscribe = space.subscribeChanges(emitChange);
    const snapshot = space.getChangesAfter(after);
    // `ready` reports the cursor this stream continues from: the requested
    // cursor while it is still resumable, otherwise the current one that the
    // following `reset` hands the client as its new baseline.
    send('ready', { runtimeId, cursor: snapshot.reset ? snapshot.cursor : after });
    if (snapshot.reset) emit('stream.reset', { outcome: 'reset' });
    if (snapshot.reset) send('reset', { runtimeId, cursor: snapshot.cursor });
    else for (const event of snapshot.events) emitChange(event);
    const heartbeat = setInterval(() => {
      if (!stream.closed && !res.write(': keep-alive\n\n')) stream.pending.push('');
    }, 25000);
    heartbeat.unref?.();
  };
  handler.closeAll = () => {
    for (const stream of [...streams]) {
      stream.close();
      stream.res.end();
    }
  };
  handler.closeSession = (sessionId: string) => {
    for (const stream of [...streams])
      if (stream.sessionId === sessionId) {
        stream.close();
        stream.res.end();
      }
  };
  handler.path = COSPACE_EVENTS_PATH;
  return handler;
}
