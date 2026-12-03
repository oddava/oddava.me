import { constantTimeCompare, sha256Hex } from '../core/crypto';
import { getServerEnv } from '../core/env';
import { json } from '../core/http';
import { firstConfiguredSecret } from '../core/secrets';

/**
 * The bots that have their own token. The name is also the slug of the bot's
 * folder page and what the Worker logs call it.
 *
 * `folders` are the garden paths the bot may write: everything under each one,
 * and the folder page beside it (`bots/cmo/…` and `bots/cmo.md`). `secrets`
 * are read in order and the first configured one is the bot's only token.
 *
 * Transitional: Megumin's `megumin` folder and the `NOTES_AGENT_TOKEN` name
 * predate `bots/`. Remove the folder once the notes have moved to
 * `bots/megumin/`; the name can be retired when the secret is set under
 * `NOTES_AGENT_TOKEN_MEGUMIN`.
 */
const NOTES_BOTS = {
  megumin: {
    secrets: ['NOTES_AGENT_TOKEN_MEGUMIN', 'NOTES_AGENT_TOKEN'],
    folders: ['bots/megumin', 'megumin'],
  },
  'app-builder': {
    secrets: ['NOTES_AGENT_TOKEN_APP_BUILDER'],
    folders: ['bots/app-builder'],
  },
  cmo: {
    secrets: ['NOTES_AGENT_TOKEN_CMO'],
    folders: ['bots/cmo'],
  },
} as const;

export type NotesBot = keyof typeof NOTES_BOTS;

/**
 * Who is calling the notes API. Each client has its own bearer secret, so one
 * can be rotated or switched off without touching the others.
 *
 * - `plugin` (`NOTES_API_TOKEN`): the owner's sync clients, such as the
 *   Obsidian plugin. Full access.
 * - a {@link NotesBot}: an AI assistant writing on the owner's behalf. It may
 *   read any note, but it may only write inside its own folders. See
 *   `notesApiMayWrite`.
 */
export type NotesApiClient = 'plugin' | NotesBot;

export const NOTES_BOT_NAMES = Object.keys(NOTES_BOTS) as NotesBot[];

/**
 * Bearer credentials for the notes sync API.
 *
 * Deliberately not `ADMIN_PANEL_TOKEN`. That secret mints a browser session
 * cookie; these are for clients that cannot hold a cookie (an Obsidian
 * plugin, a bot, a CLI). Sharing one secret would mean a leaked plugin token
 * could also log into Studio. `firstConfiguredSecret` also rejects the
 * `your_*` placeholders in `.env.example`, so copying the example file does
 * not switch the API on.
 */
function notesApiTokens(): Array<{ client: NotesApiClient; token: string }> {
  const tokens: Array<{ client: NotesApiClient; token: string }> = [];
  const plugin = firstConfiguredSecret(getServerEnv('NOTES_API_TOKEN'));
  // The plugin is listed first, so a value also given to a bot resolves to the
  // plugin: whoever holds it has full access, and the bot scope means
  // nothing. The secrets must differ (docs/notes-api.md says so).
  if (plugin) tokens.push({ client: 'plugin', token: plugin });

  const bots = NOTES_BOT_NAMES.flatMap((client) => {
    const token = firstConfiguredSecret(
      ...NOTES_BOTS[client].secrets.map((name) => getServerEnv(name)),
    );
    return token ? [{ client, token }] : [];
  });
  // A value given to two bots does not say which one is calling. Picking one
  // would let the other write into its folder, so neither is accepted.
  tokens.push(
    ...bots.filter(
      (bot) => bots.filter((other) => other.token === bot.token).length === 1,
    ),
  );
  return tokens;
}

export function isNotesApiEnabled(): boolean {
  return notesApiTokens().length > 0;
}

export function notesApiDisabledResponse(): Response {
  return json(
    {
      error:
        'The notes API is disabled because no notes API token is configured.',
      code: 'notes_api_disabled',
    },
    { status: 503 },
  );
}

function unauthorized(): Response {
  return json(
    { error: 'Unauthorized.', code: 'unauthorized' },
    {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer' },
    },
  );
}

// A sync token is a short random string (`openssl rand -hex 32` is 64
// characters). Capping the header before hashing keeps a multi-megabyte
// Authorization value from turning the compare into a CPU sink. The cap is
// far above any token this API will issue.
const MAX_PRESENTED_TOKEN_LENGTH = 512;

function presentedToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const token = match?.[1];
  if (!token || token.length > MAX_PRESENTED_TOKEN_LENGTH) return null;
  return token;
}

/**
 * The client whose bearer token the request carries, or the response to send
 * when it carries none of them.
 *
 * Both sides are hashed before `constantTimeCompare`. That helper returns
 * immediately when the lengths differ, which would leak a secret's length if
 * the raw strings were compared. SHA-256 digests are a fixed width, so the
 * compare no longer depends on either length. Every configured token is
 * compared, even after a match, so the response time does not say which
 * client a guess was checked against. The same pattern is used for the admin
 * panel token.
 */
export async function authenticateNotesApi(
  request: Request,
): Promise<{ client: NotesApiClient } | Response> {
  const tokens = notesApiTokens();
  if (tokens.length === 0) return notesApiDisabledResponse();

  const presented = presentedToken(request);
  if (!presented) return unauthorized();

  const presentedDigest = await sha256Hex(presented);
  let client: NotesApiClient | null = null;
  for (const candidate of tokens) {
    const matches = constantTimeCompare(
      presentedDigest,
      await sha256Hex(candidate.token),
    );
    if (matches && client === null) client = candidate.client;
  }
  return client ? { client } : unauthorized();
}

/**
 * Whether `client` may write the note at `publicPath` (the garden path without
 * `.md`, such as `bots/cmo/hello`): create, update, delete, move, restore, or
 * upload an image for it.
 *
 * A bot is held to its own folders and their folder pages. A move must pass at
 * both ends: moving one of the owner's notes into the folder and then deleting
 * it would otherwise get around the rule, and moving a note out would put it
 * somewhere the bot cannot write.
 */
export function notesApiMayWrite(
  client: NotesApiClient,
  publicPath: string,
): boolean {
  if (client === 'plugin') return true;
  return NOTES_BOTS[client].folders.some(
    (folder) => publicPath === folder || publicPath.startsWith(`${folder}/`),
  );
}

export function outsideBotScopeResponse(client: NotesApiClient): Response {
  const allowed =
    client === 'plugin'
      ? []
      : NOTES_BOTS[client].folders.flatMap((folder) => [
          `${folder}/`,
          `${folder}.md`,
        ]);
  return json(
    {
      error: `The ${client} token may only write to ${allowed.join(', ')}.`,
      code: 'forbidden',
    },
    { status: 403 },
  );
}
