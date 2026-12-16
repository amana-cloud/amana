import { serviceUrl } from '../services';
import type { Attachment } from '../types';
import type { Session as AuthSession } from './oauth';
import { AuthError, SendLimitError, UnavailableError, type Uploaded } from './source';

/**
 * The JMAP protocol (RFC 8620) as the app speaks it to the mail server: the session, requests within
 * the server's limits, and blobs. Requests go to the page's own origin: the dev server proxies /jmap.
 */

export const CORE = 'urn:ietf:params:jmap:core';
export const MAIL = 'urn:ietf:params:jmap:mail';
export const SUBMISSION = 'urn:ietf:params:jmap:submission';
export const VACATION = 'urn:ietf:params:jmap:vacationresponse';
export const SIEVE = 'urn:ietf:params:jmap:sieve';
export const BLOB = 'urn:ietf:params:jmap:blob';
export const METADATA = 'urn:ietf:params:jmap:metadata';
export const PRINCIPALS = 'urn:ietf:params:jmap:principals';
export const QUOTA = 'urn:ietf:params:jmap:quota';
export const CALENDARS = 'urn:ietf:params:jmap:calendars';
export const CALENDARS_PARSE = 'urn:ietf:params:jmap:calendars:parse';
export const CONTACTS = 'urn:ietf:params:jmap:contacts';

/** Methods that only read: a request made of them alone can be sent again. */
const READ_METHOD = /\/(get|query|changes|queryChanges)$|^Core\/echo$/;
/** Times a read is tried again when the server is out of reach. */
const READ_RETRIES = 3;

/** How long the server asks to wait (Retry-After, in seconds or as a date), in ms. */
function retryAfterOf(res: Response): number | undefined {
  const value = res.headers.get('retry-after');
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 5 * 60_000) : undefined;
}

export type Invocation = [name: string, args: Record<string, unknown>, callId: string];
export type Args = Record<string, unknown>;

export interface JmapSession {
  apiUrl: string;
  uploadUrl: string;
  downloadUrl: string;
  eventSourceUrl: string;
  accountId: string;
  maxObjectsInGet: number;
  maxObjectsInSet: number;
  maxCallsInRequest: number;
  /** Requests the server takes at once from one person: more are refused, not queued. */
  maxConcurrentRequests: number;
}

/** The server advertises absolute URLs for its public hostname: keep only the path, on our origin. */
const onOrigin = (url: string) => url.replace(/^[a-z]+:\/\/[^/]+/i, '');

export const chunks = <T>(list: T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** A back-reference to the result of an earlier call of the same request (RFC 8620 §3.7). */
export const ref = (resultOf: string, name: string, path: string) => ({ resultOf, name, path });

/**
 * Opens a JMAP session with the signed-in user's token, on one of their mail accounts: their own by
 * default, or a shared one.
 */
/**
 * fetch with the access token; a 401 renews it once, then gives up with AuthError, as does the
 * mail server's 403 (account disabled).
 */
export function authorizedFetch(auth: AuthSession) {
  return async function authFetch(url: string, init: RequestInit = {}, retry = true): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', await auth.authorization());
    const res = await fetch(serviceUrl(url), { ...init, headers });
    // The mail server refuses a valid token once the account is disabled: signed out, as when
    // the session ends. Amana's backend answers 403 to non-admins, which is not that.
    if (res.status === 403 && !url.startsWith('/api/')) {
      throw new AuthError();
    }
    if (res.status !== 401) {
      return res;
    }
    if (!retry) {
      throw new AuthError();
    }
    await auth.renew();
    return authFetch(url, init, false);
  };
}

export async function openJmap(auth: AuthSession, openAccountId?: string) {
  const authFetch = authorizedFetch(auth);
  const response = await authFetch('/jmap/session');
  if (!response.ok) {
    throw new Error(`JMAP session: ${response.status}`);
  }
  const raw = await response.json();
  const session: JmapSession = {
    apiUrl: onOrigin(raw.apiUrl),
    uploadUrl: onOrigin(raw.uploadUrl),
    downloadUrl: onOrigin(raw.downloadUrl),
    eventSourceUrl: onOrigin(raw.eventSourceUrl),
    accountId: openAccountId ?? raw.primaryAccounts[MAIL],
    maxObjectsInGet: raw.capabilities[CORE]?.maxObjectsInGet ?? 500,
    maxObjectsInSet: raw.capabilities[CORE]?.maxObjectsInSet ?? 500,
    maxCallsInRequest: raw.capabilities[CORE]?.maxCallsInRequest ?? 16,
    maxConcurrentRequests: Math.max(1, raw.capabilities[CORE]?.maxConcurrentRequests ?? 4),
  };
  /**
   * Requests waiting for one of the server's places (maxConcurrentRequests): lists, counts, changes
   * and pushes are asked together, and the server refuses those past its limit rather than queue them.
   */
  let running = 0;
  const waiting: (() => void)[] = [];
  async function withPlace<T>(run: () => Promise<T>): Promise<T> {
    if (running >= session.maxConcurrentRequests) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      return await run();
    } finally {
      // The place goes straight to the next one waiting, if any.
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        running--;
      }
    }
  }

  /** One request; UnavailableError when the server can't be reached or can't take it now. */
  function postOnce(using: string[], calls: Invocation[], init: RequestInit): Promise<Invocation[]> {
    return withPlace(() => postNow(using, calls, init));
  }

  async function postNow(using: string[], calls: Invocation[], init: RequestInit): Promise<Invocation[]> {
    let res: Response;
    try {
      res = await authFetch(session.apiUrl, {
        ...init,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ using: [CORE, ...using], methodCalls: calls }),
      });
    } catch (error) {
      // fetch fails with a TypeError when the network does.
      if (error instanceof TypeError) {
        throw new UnavailableError(`JMAP: ${error.message}`);
      }
      throw error;
    }
    if (res.status === 429 || res.status >= 500) {
      throw new UnavailableError(`JMAP ${res.status}`, retryAfterOf(res));
    }
    if (!res.ok) {
      const text = await res.text();
      // Another tab of the person's took the server's places meanwhile: a moment later, there is room.
      if (/"limit"\s*:\s*"maxConcurrentRequests"/.test(text)) {
        throw new UnavailableError(`JMAP ${res.status}`, 250);
      }
      throw new Error(`JMAP ${res.status}: ${text}`);
    }
    return ((await res.json()) as { methodResponses: Invocation[] }).methodResponses;
  }

  /**
   * A request. Reads are tried again a few times when the server is out of reach for a moment: they
   * change nothing, so asking twice is harmless. Writes are left to the caller (useMailbox queues them).
   */
  async function post(using: string[], calls: Invocation[], init: RequestInit = {}): Promise<Invocation[]> {
    const reads = !init.keepalive && calls.every(([name]) => READ_METHOD.test(name));
    for (let attempt = 0; ; attempt++) {
      try {
        return await postOnce(using, calls, init);
      } catch (error) {
        if (!reads || !(error instanceof UnavailableError) || attempt >= READ_RETRIES) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, error.retryAfter ?? 500 * 2 ** attempt));
      }
    }
  }

  async function request(using: string[], calls: Invocation[], init: RequestInit = {}): Promise<Args[]> {
    const methodResponses = await post(using, calls, init);
    return methodResponses.map(([name, args]) => {
      if (name === 'error') {
        throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
      }
      for (const key of ['notCreated', 'notUpdated', 'notDestroyed']) {
        if (!args[key]) {
          continue;
        }
        const refusals = Object.values(args[key] as Record<string, { description?: string }>);
        const Refused =
          name === 'EmailSubmission/set' && refusals.some((r) => /\b4\.4\.5\b/.test(r.description ?? ''))
            ? SendLimitError
            : Error;
        throw new Refused(`JMAP ${name} ${key}: ${JSON.stringify(args[key])}`);
      }
      return args;
    });
  }

  /**
   * Gets, one per account, in as many requests as the server's limit on calls needs: an account the
   * server will not answer this method for comes back as null, and the others still do. (A colleague's
   * delegated mailbox is listed with calendars, but only its mail folders are shared.)
   */
  async function getEach(using: string[], calls: Invocation[]): Promise<(Args | null)[]> {
    const results: (Args | null)[] = [];
    for (const batch of chunks(calls, session.maxCallsInRequest)) {
      for (const [name, args] of await post(using, batch)) {
        if (name !== 'error') {
          results.push(args);
        } else if (args.type === 'accountNotSupportedByMethod' || args.type === 'forbidden') {
          results.push(null);
        } else {
          throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
        }
      }
    }
    return results;
  }

  /** Independent calls, in as many requests as the server's limit on calls needs. */
  async function requestAll(using: string[], calls: Invocation[]): Promise<Args[]> {
    const results: Args[] = [];
    for (const batch of chunks(calls, session.maxCallsInRequest)) {
      results.push(...(await request(using, batch)));
    }
    return results;
  }

  /** Objects by id, as many per call and calls per request as the server allows. */
  async function getMany<T>(
    ids: string[],
    args: Args,
    { method = 'Email/get', using = [MAIL], account = session.accountId } = {},
  ): Promise<T[]> {
    const calls: Invocation[] = chunks(ids, session.maxObjectsInGet).map((chunk, i) => [
      method,
      { accountId: account, ids: chunk, ...args },
      `g${i}`,
    ]);
    return (await requestAll(using, calls)).flatMap((result) => result.list as T[]);
  }

  /** Every id a query finds, by pages when the server returns fewer than it found. */
  async function queryAll(method: string, using: string[], args: Args, from = 0): Promise<string[]> {
    const ids: string[] = [];
    for (;;) {
      const position = from + ids.length;
      const [result] = await request(using, [[method, { ...args, position, calculateTotal: true }, 'q']]);
      const page = result.ids as string[];
      ids.push(...page);
      if (page.length === 0 || from + ids.length >= ((result.total as number | undefined) ?? 0)) {
        return ids;
      }
    }
  }
  /** The answer to one call of a request, by its id; JMAP errors as thrown errors, with their type. */
  function answerOf(responses: Invocation[], callId: string): Args {
    const found = responses.find(([, , id]) => id === callId);
    if (!found) {
      throw new Error(`JMAP: no answer to ${callId}`);
    }
    const [name, args] = found;
    if (name === 'error') {
      throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
    }
    return args;
  }

  /** The same, null when the server would not answer it (an account it won't open). */
  function answerOrNull(responses: Invocation[], callId: string): Args | null {
    try {
      return answerOf(responses, callId);
    } catch {
      return null;
    }
  }

  /** Where the server serves a blob of an account (RFC 8620 §6.2). */
  function blobUrl(account: string, blobId: string, name: string, type: string): string {
    return session.downloadUrl
      .replace('{accountId}', encodeURIComponent(account))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{name}', encodeURIComponent(name))
      .replace('{type}', encodeURIComponent(type));
  }

  async function upload(file: File): Promise<{ blobId: string; type: string }> {
    const res = await authFetch(session.uploadUrl.replace('{accountId}', session.accountId), {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (!res.ok) {
      throw new Error(`Upload ${file.name}: ${res.status}`);
    }
    return res.json();
  }

  /** An upload that says how far it got: fetch cannot, XMLHttpRequest can. */
  async function uploadWithProgress(
    file: File,
    progress: (done: number) => void,
    signal: AbortSignal,
    retry = true,
  ): Promise<Uploaded> {
    const authorization = await auth.authorization();
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', session.uploadUrl.replace('{accountId}', session.accountId));
      xhr.setRequestHeader('authorization', authorization);
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (event) => event.lengthComputable && progress(event.loaded / event.total);
      xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
      xhr.onerror = () => reject(new Error(`Upload ${file.name}: network error`));
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(file);
    });
    if (response.status === 401 && retry) {
      await auth.renew();
      return uploadWithProgress(file, progress, signal, false);
    }
    if (response.status === 401 || response.status === 403) {
      throw new AuthError();
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Upload ${file.name}: ${response.status}`);
    }
    progress(1);
    return JSON.parse(response.body);
  }

  async function download(attachment: Attachment): Promise<Blob> {
    if (attachment.file) {
      return attachment.file;
    }
    if (!attachment.blobId) {
      throw new Error(`${attachment.name} has no content`);
    }
    const type = attachment.type || 'application/octet-stream';
    const res = await authFetch(blobUrl(session.accountId, attachment.blobId, attachment.name, type));
    if (!res.ok) {
      throw new Error(`Download ${attachment.name}: ${res.status}`);
    }
    return res.blob();
  }

  return {
    raw,
    session,
    accountId: session.accountId,
    authFetch,
    post,
    request,
    getEach,
    requestAll,
    getMany,
    queryAll,
    answerOf,
    answerOrNull,
    blobUrl,
    upload,
    uploadWithProgress,
    download,
  };
}

export type JmapClient = Awaited<ReturnType<typeof openJmap>>;
