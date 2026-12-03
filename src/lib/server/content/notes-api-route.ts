import type { APIContext } from 'astro';
import { boundedRequest, RequestBodyError } from '../core/body';
import { delay } from '../core/delay';
import { json } from '../core/http';
import { enforceRedisRateLimit } from '../core/rate-limit';
import { contentStoreErrorResponse, contentStoreUnavailable } from './http';
import {
  handleCreateNote,
  handleDeleteNote,
  handleListNotes,
  handleMoveNote,
  handleReadNote,
  handleRestoreNote,
  handleUpdateNote,
  handleUploadNoteImage,
  MAX_NOTES_API_BYTES,
  MAX_NOTES_MEDIA_REQUEST_BYTES,
  notesMethodNotAllowed,
  pathFromParams,
} from './notes-api';
import {
  authenticateNotesApi,
  isNotesApiEnabled,
  notesApiDisabledResponse,
} from './notes-api-auth';
import type { NotesApiClient } from './notes-api-auth';
import {
  ContentMutationBusyError,
  createRedisContentProvider,
  hasContentStore,
  readStableContentVersion,
  withRedisContentMutationLock,
} from './redis-store';
import type { NotesStore } from './note-archive';
import { withNoteRevisions } from './revisions-hook';

// Same snapshot barrier as the Studio content route: a reader retries until
// the content version is unchanged across the read, so a folder move in
// another isolate cannot be observed half-finished. Reads must stay free of
// writes — the loop may run them more than once.
const STABLE_READ_ATTEMPTS = 30;
const STABLE_READ_RETRY_MS = 100;

// One owner syncing a garden, not a public form. A full pull is one list
// plus a fetch per changed note; 120/minute covers that and still slows a
// token-guessing loop.
const NOTES_API_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

const COLLECTION_METHODS = ['GET', 'POST'];
const ENTRY_METHODS = ['GET', 'PUT', 'DELETE'];
const ACTION_METHODS = ['POST'];

async function authenticate(
  request: Request,
): Promise<{ client: NotesApiClient } | Response> {
  // Checked before the bearer compare so a copied `.env.example` (or a
  // forgotten `wrangler secret put`) cannot be mistaken for a bad token.
  if (!isNotesApiEnabled()) return notesApiDisabledResponse();

  const rateLimitError = await enforceRedisRateLimit(
    request,
    'notes-api',
    NOTES_API_RATE_LIMIT.limit,
    NOTES_API_RATE_LIMIT.windowMs,
  );
  if (rateLimitError) return rateLimitError;

  return authenticateNotesApi(request);
}

async function withStore(
  request: Request,
  mutation: boolean,
  run: (provider: NotesStore) => Promise<Response>,
): Promise<Response> {
  if (!hasContentStore()) {
    return contentStoreUnavailable(
      'The notes store is not configured. Set the Redis credentials and try again.',
    );
  }

  const provider = withNoteRevisions(createRedisContentProvider());
  if (!mutation) {
    for (let attempt = 0; ; attempt += 1) {
      const version = await readStableContentVersion();
      if (version !== null) {
        const candidate = await run(provider);
        if ((await readStableContentVersion()) === version) return candidate;
      }
      if (attempt >= STABLE_READ_ATTEMPTS - 1) {
        throw new ContentMutationBusyError();
      }
      await delay(STABLE_READ_RETRY_MS, request.signal);
    }
  }

  return withRedisContentMutationLock(() => run(provider), {
    signal: request.signal,
  });
}

/**
 * One line per write, so the Worker logs say which client changed what. Only
 * the method, the URL path, and the status: never a body or a header.
 */
function logWrite(
  client: NotesApiClient,
  request: Request,
  response: Response,
): void {
  console.info(
    `[notes-api] ${client} ${request.method} ${new URL(request.url).pathname} ${response.status}`,
  );
}

interface DispatchOptions {
  allowed: readonly string[];
  mutation: boolean;
  /** Body cap and its 413 message. JSON routes take 1 MB. */
  maxBytes?: number;
  tooLarge?: string;
}

async function dispatch(
  request: Request,
  options: DispatchOptions,
  run: (
    provider: NotesStore,
    request: Request,
    client: NotesApiClient,
  ) => Promise<Response>,
): Promise<Response> {
  const auth = await authenticate(request);
  if (auth instanceof Response) return auth;
  const { client } = auth;
  if (!options.allowed.includes(request.method)) {
    return notesMethodNotAllowed(options.allowed);
  }

  const maxBytes = options.maxBytes ?? MAX_NOTES_API_BYTES;
  let bounded = request;
  try {
    bounded = await boundedRequest(request, maxBytes);
    const response = await withStore(bounded, options.mutation, (provider) =>
      run(provider, bounded, client),
    );
    if (options.mutation) logWrite(client, request, response);
    return response;
  } catch (error) {
    if (
      error instanceof RequestBodyError &&
      error.code === 'payload_too_large'
    ) {
      return json(
        {
          error: options.tooLarge ?? 'Notes API requests are limited to 1 MB.',
          code: 'payload_too_large',
        },
        { status: 413 },
      );
    }
    const storeError = contentStoreErrorResponse(error);
    if (storeError) return storeError;
    const requestId = crypto.randomUUID();
    console.error(`[notes-api] request failed (${requestId})`, error);
    return json(
      {
        error: 'The notes API could not complete the request.',
        code: 'notes_api_unavailable',
        requestId,
      },
      { status: 500 },
    );
  }
}

/** `GET /api/notes` lists notes. `POST /api/notes` creates one. */
export function notesCollectionRoute(context: APIContext): Promise<Response> {
  const mutation = context.request.method === 'POST';
  return dispatch(
    context.request,
    { allowed: COLLECTION_METHODS, mutation },
    (provider, request, client) =>
      request.method === 'GET'
        ? handleListNotes(provider)
        : handleCreateNote(provider, request, client),
  );
}

/**
 * `GET /api/notes/<path>` reads one note. `PUT` updates it. `DELETE` soft-deletes
 * it. A missing file that was renamed or trashed answers `moved` or `gone`
 * instead of `not_found`, so a sync client does not recreate the old path.
 */
export function notesEntryRoute(context: APIContext): Promise<Response> {
  const path = pathFromParams(context.params.path);
  const method = context.request.method;
  const mutation = method === 'PUT' || method === 'DELETE';
  return dispatch(
    context.request,
    { allowed: ENTRY_METHODS, mutation },
    (provider, request, client) => {
      if (request.method === 'GET') return handleReadNote(provider, path);
      if (request.method === 'DELETE')
        return handleDeleteNote(provider, path, request, client);
      return handleUpdateNote(provider, path, request, client);
    },
  );
}

/** `POST /api/notes/move` renames a note and records a public redirect. */
export function notesMoveRoute(context: APIContext): Promise<Response> {
  return dispatch(
    context.request,
    { allowed: ACTION_METHODS, mutation: true },
    (provider, request, client) => handleMoveNote(provider, request, client),
  );
}

/** `POST /api/notes/restore` puts a soft-deleted note back at its path. */
export function notesRestoreRoute(context: APIContext): Promise<Response> {
  return dispatch(
    context.request,
    { allowed: ACTION_METHODS, mutation: true },
    (provider, request, client) => handleRestoreNote(provider, request, client),
  );
}

/**
 * `POST /api/notes/media` stores one image (multipart field `file`) the way
 * Studio's upload does and answers with the URL to put in a note's Markdown.
 */
export function notesMediaRoute(context: APIContext): Promise<Response> {
  return dispatch(
    context.request,
    {
      allowed: ACTION_METHODS,
      mutation: true,
      maxBytes: MAX_NOTES_MEDIA_REQUEST_BYTES,
      tooLarge: 'Images are limited to 5 MB.',
    },
    (provider, request, client) =>
      handleUploadNoteImage(provider, request, client),
  );
}
