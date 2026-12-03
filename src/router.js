import { readCookie, sessionCookie, SESSION_COOKIE } from './auth.js';
import { newRoomCode } from './codes.js';
import { findGame, publicGames, robloxGames, tableSize } from './games.js';
import { isAdmin } from './admin.js';
import { callClaudePlayers } from './claude.js';
import { sanitizeName } from './names.js';
import { robloxWorld } from './driftmail/roblox.js';
import { robloxLegio } from './legio/roblox.js';

export { newRoomCode };

const ROOM_CODE = /^[A-Za-z0-9]{4,12}$/;
const TOKEN = /^[\w-]{8,64}$/;
const MAX_BODY_BYTES = 1024;

// Every request reaches this Worker first (assets.run_worker_first in wrangler.jsonc), so the
// site can be switched off; otherwise static files in public/ come from env.ASSETS at the end.
export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // Miles: website and Roblox backend shut down for now. SITE_OFFLINE "on" in wrangler.jsonc serves
  // the offline page (or a 503 for the API, Roblox's included) for every request.
  if (env.SITE_OFFLINE === 'on') return offline(path);

  if (path.startsWith('/api/') && !sameOrigin(request, url)) {
    return new Response('Cross-origin request refused', { status: 403 });
  }

  if (path === '/api/games') return Response.json({ games: publicGames() });

  if (path === '/api/new-room') {
    return Response.json({ code: newRoomCode() });
  }

  if (path === '/api/me') {
    const name = await accountName(request, env);
    return Response.json({ name, admin: isAdmin(env, name) });
  }

  // A signed-in player's games still in progress, so they can rejoin from any device.
  if (path === '/api/my-games') {
    const name = await accountName(request, env);
    return Response.json({ games: name ? await accountsStub(env).games(name) : [] });
  }

  if (path === '/api/register' || path === '/api/login') {
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    const body = await readJson(request);
    if (!body) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const accounts = accountsStub(env);
    const result = path === '/api/register'
      ? await accounts.register(body.username, body.password)
      : await accounts.login(body.username, body.password);
    if (result.error) return Response.json({ error: result.error }, { status: path === '/api/login' ? 401 : 400 });
    return Response.json({ name: result.name }, { headers: { 'Set-Cookie': sessionCookie(result.token, request) } });
  }

  if (path === '/api/logout') {
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    const token = readCookie(request, SESSION_COOKIE);
    if (token) await accountsStub(env).logout(token);
    return Response.json({ ok: true }, { headers: { 'Set-Cookie': sessionCookie(null, request) } });
  }

  // Linking a Roblox player to this account (Accounts.robloxLinkCode): GET says whether it's
  // linked; POST { op: 'code' } hands out a code to type into the Roblox game, { op: 'unlink' } undoes it.
  if (path === '/api/roblox-link') {
    const name = await accountName(request, env);
    if (!name) return Response.json({ error: 'Sign in first.' }, { status: 401 });
    const accounts = accountsStub(env);
    if (request.method === 'POST') {
      const body = await readJson(request);
      if (body?.op === 'code') {
        if (!env.ROBLOX_KEY) return Response.json({ error: 'Roblox cross-play is not set up.' }, { status: 404 });
        return Response.json(await accounts.robloxLinkCode(name));
      }
      if (body?.op === 'unlink') {
        await accounts.unlinkRoblox({ name });
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'Bad request.' }, { status: 400 });
    }
    return Response.json({ available: Boolean(env.ROBLOX_KEY), link: await accounts.robloxLink(name) });
  }

  // CFO Career (src/career/office.js): one CFO's career from startup to public company, played
  // as your account.
  const career = path.match(/^\/api\/career\/(state|begin|act)$/);
  if (career) {
    const name = await accountName(request, env);
    // Whether Classic, the board game, is open to this player: the Career page offers it as a mode.
    const classicOpen = !(await classicLocked(env, name));
    if (!name) return Response.json({ error: 'Sign in to play CFO Career.', classicOpen }, { status: 401 });
    const office = officeStub(env);
    if (career[1] === 'state') return Response.json({ ...(await office.state(name)), classicOpen });
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    const body = await readJson(request, MAX_LETTER_BODY);
    if (!body) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const result = career[1] === 'begin' ? await office.begin(name) : await office.act(name, body);
    return Response.json(result, { status: result.error ? 400 : 200 });
  }

  // Legio (src/legio/camp.js): a solo career on a shared leaderboard, played as your account.
  const legio = path.match(/^\/api\/legio\/(state|enlist|choose)$/);
  if (legio) {
    const name = await accountName(request, env);
    if (!name) return Response.json({ error: 'Sign in to play Legio.' }, { status: 401 });
    const camp = env.CAMP.get(env.CAMP.idFromName('legio'));
    if (legio[1] === 'state') return Response.json(await camp.state(name));
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    const body = await readJson(request);
    if (!body) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const result = legio[1] === 'enlist' ? await camp.enlist(name) : await camp.choose(name, body);
    return Response.json(result, { status: result.error ? 400 : 200 });
  }

  // Driftmail (src/driftmail/ocean.js): one shared ocean, played as your account.
  const driftmail = path.match(/^\/api\/driftmail\/(state|throw|open|fish|craft|act)$/);
  if (driftmail) {
    const name = await accountName(request, env);
    if (!name) return Response.json({ error: 'Sign in to play Driftmail.' }, { status: 401 });
    const ocean = env.OCEAN.get(env.OCEAN.idFromName('ocean'));
    if (driftmail[1] === 'state') return Response.json(await ocean.visit(name));
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    const body = await readJson(request, MAX_LETTER_BODY);
    if (!body) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const op = driftmail[1];
    const result = op === 'throw' ? await ocean.throwBottle(name, body)
      : op === 'open' ? await ocean.openBottle(name, body.id)
        : op === 'fish' ? await ocean.fish(name, { bait: body.bait === true })
          : op === 'craft' ? await ocean.craft(name, body.what, body)
            : await ocean.act(name, body);
    return Response.json(result, { status: result.error ? 400 : 200 });
  }

  // Admins only: ask the Claude routine to send players into this CFO room (src/claude.js).
  const claude = path.match(/^\/api\/rooms\/cfo\/([^/]+)\/claude$/);
  if (claude) {
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    if (!isAdmin(env, await accountName(request, env))) return Response.json({ error: 'Only admins can call Claude players.' }, { status: 403 });
    if (!ROOM_CODE.test(claude[1])) return Response.json({ error: 'Bad room code.' }, { status: 400 });
    const body = await readJson(request);
    const { status, ...result } = await callClaudePlayers(env, { origin: url.origin, code: claude[1].toUpperCase(), count: body?.count });
    return Response.json(result, { status });
  }

  // The Roblox hub's game server, on behalf of its players (roblox/README.md). It proves itself
  // with the shared ROBLOX_KEY secret; without one set, cross-play is off. Every game flagged
  // `roblox` in games.js is reachable the same way: its rooms at /api/roblox/<game>/<room>, its
  // quick match at /api/roblox/match/<game>.
  const robloxList = path === '/api/roblox/games';
  const robloxLink = path === '/api/roblox/link';
  const robloxMatch = path.match(/^\/api\/roblox\/match\/([^/]+)$/);
  const robloxWorldPath = path.match(/^\/api\/roblox\/world\/([^/]+)$/);
  const roblox = !robloxList && !robloxLink && !robloxMatch && !robloxWorldPath && path.match(/^\/api\/roblox\/([^/]+)\/([^/]+)$/);
  if (robloxList || robloxLink || robloxMatch || robloxWorldPath || roblox) {
    if (!env.ROBLOX_KEY) return Response.json({ error: 'Roblox cross-play is not set up.' }, { status: 404 });
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
    if (!(await sameSecret(request.headers.get('X-Roblox-Key') ?? '', env.ROBLOX_KEY))) return Response.json({ error: 'Bad key.' }, { status: 401 });
  }
  // The hub's game picker.
  if (robloxList) return Response.json({ games: robloxGames() });
  const robloxGame = (id) => {
    const game = findGame(id);
    return game?.roblox ? game : null;
  };
  // Quick match for a Roblox player, in the same queue as web players (see Matchmaker.httpQueue).
  if (robloxMatch) {
    const game = robloxGame(robloxMatch[1]);
    if (!game?.rooms) return Response.json({ error: 'That game is not on Roblox.' }, { status: 404 });
    const body = await readJson(request);
    if (!body || !/^\d{1,20}$/.test(String(body.userId ?? '')) || !['join', 'poll', 'leave'].includes(body.op)) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const { min, max } = tableSize(game);
    const stub = env.MATCHMAKER.get(env.MATCHMAKER.idFromName(game.id));
    return Response.json(await stub.httpQueue({ who: `roblox:${body.userId}`, op: body.op, min, max }));
  }
  // A Roblox player's link to an account, from the Roblox side: { op: 'status' | 'redeem' | 'unlink' }.
  // Replies say only whether they're linked, never the account name: text shown in a Roblox game
  // has to come from Roblox.
  if (robloxLink) {
    const body = await readJson(request);
    const userId = String(body?.userId ?? '');
    if (!/^\d{1,20}$/.test(userId)) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const accounts = accountsStub(env);
    if (body.op === 'redeem') {
      const result = await accounts.redeemRobloxLink(userId, sanitizeName(body.name), body.code);
      if (result.error) return Response.json({ error: result.error }, { status: 400 });
    } else if (body.op === 'unlink') {
      await accounts.unlinkRoblox({ roblox: userId });
    } else if (body.op !== 'status') {
      return Response.json({ error: 'Bad request.' }, { status: 400 });
    }
    const account = await accounts.robloxAccount(userId);
    // Every game's rooms, named by game id, so each Roblox game can pick out its own.
    const games = account ? (await accounts.games(account)).map(({ game, code, updated }) => ({ game, code, updated })) : [];
    return Response.json({ linked: Boolean(account), admin: isAdmin(env, account), games });
  }
  // A game that is one shared world rather than rooms (Driftmail), or played alone (Legio), played
  // as the Roblox player: as their linked account, or as an island or career of their own.
  if (robloxWorldPath) {
    const game = robloxGame(robloxWorldPath[1]);
    if (!game?.world && !game?.solo) return Response.json({ error: 'That game is not on Roblox.' }, { status: 404 });
    const body = await readJson(request, MAX_LETTER_BODY);
    const userId = String(body?.userId ?? '');
    if (!body || !/^\d{1,20}$/.test(userId)) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const account = await accountsStub(env).robloxAccount(userId);
    if (game.solo) {
      const result = await robloxLegio(env[game.solo].get(env[game.solo].idFromName(game.id)), { ...body, userId, account });
      return Response.json(result, { status: result.error ? 400 : 200 });
    }
    const ocean = env[game.world].get(env[game.world].idFromName('ocean'));
    const result = await robloxWorld(ocean, { ...body, userId, name: sanitizeName(body.name, `Castaway ${userId.slice(-4)}`), account });
    return Response.json(result, { status: result.error && !('bridge' in result) ? 400 : 200 });
  }
  if (roblox) {
    const game = robloxGame(roblox[1]);
    if (!game?.rooms) return Response.json({ error: 'That game is not on Roblox.' }, { status: 404 });
    if (!ROOM_CODE.test(roblox[2])) return Response.json({ error: 'Bad room code.' }, { status: 400 });
    const body = await readJson(request, MAX_ROBLOX_BODY);
    if (!body) return Response.json({ error: 'Bad request.' }, { status: 400 });
    const code = roblox[2].toUpperCase();
    // A linked Roblox player takes their seat as their account: the router looks it up, so the
    // Roblox server can't name one.
    const account = body.op === 'join' && /^\d{1,20}$/.test(String(body.userId ?? ''))
      ? await accountsStub(env).robloxAccount(String(body.userId))
      : null;
    const rooms = env[game.rooms];
    const stub = rooms.get(rooms.idFromName(code));
    const result = await stub.roblox({ ...body, code, account });
    return Response.json(result, { status: result.error && !('version' in result) ? 400 : 200 });
  }

  const match = path.match(/^\/api\/match\/([^/]+)\/ws$/);
  if (match) {
    const game = findGame(match[1]);
    if (!game?.rooms) return new Response('Unknown game', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    // Signed-in players are queued by account, guests by their per-tab token, so the same
    // person can't be matched against themselves.
    const account = await accountName(request, env);
    if (game.id === 'cfo' && (await classicLocked(env, account))) return new Response(CLASSIC_LOCKED, { status: 403 });
    const token = url.searchParams.get('token');
    const who = account ? `account:${account.toLowerCase()}` : TOKEN.test(token ?? '') ? `guest:${token}` : '';
    const stub = env.MATCHMAKER.get(env.MATCHMAKER.idFromName(game.id));
    const { min, max } = tableSize(game);
    return stub.fetch(forward(request, url, { 'X-Player': who, 'X-Match-Min': String(min), 'X-Match-Max': String(max) }));
  }

  // /api/rooms/CODE/ws is Pong's, from before there were other games; others name their game.
  const room = path.match(/^\/api\/rooms\/([^/]+)\/ws$/) ?? path.match(/^\/api\/rooms\/([^/]+)\/([^/]+)\/ws$/);
  if (room) {
    const game = findGame(room.length === 3 ? room[1] : 'pong');
    if (!game?.rooms) return new Response('Unknown game', { status: 404 });
    const code = room.at(-1);
    if (!ROOM_CODE.test(code)) return new Response('Bad room code', { status: 400 });
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    // A signed-in player always plays under their account name; anyone else is marked a guest.
    const account = await accountName(request, env);
    if (game.id === 'cfo' && (await classicLocked(env, account))) return new Response(CLASSIC_LOCKED, { status: 403 });
    if (account) url.searchParams.set('name', account);
    const rooms = env[game.rooms];
    const stub = rooms.get(rooms.idFromName(code.toUpperCase()));
    const identity = { 'X-Room-Code': code.toUpperCase() };
    if (account) identity['X-Player-Account'] = account;
    return stub.fetch(forward(request, url, identity));
  }

  if (env.ASSETS) return env.ASSETS.fetch(request);
  return new Response('Not found', { status: 404 });
}

function offline(path) {
  const headers = { 'Cache-Control': 'no-store', 'Retry-After': '86400' };
  if (path.startsWith('/api/')) return Response.json({ error: 'The website is offline for now.' }, { status: 503, headers });
  return new Response(OFFLINE_PAGE, { status: 503, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
}

const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Offline for now</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#111;color:#eee;text-align:center;padding:16px}
p{color:#aaa}</style></head>
<body><main><h1>Offline for now</h1><p>The games are taking a break. Check back later.</p></main></body></html>`;

function officeStub(env) {
  return env.OFFICE.get(env.OFFICE.idFromName('career'));
}

// Miles: Classic CFO (the board game) is unlocked for an account once it has played CFO Career
// through and won. Off until the CLASSIC_LOCK var in wrangler.jsonc is "on"; admins always play.
const CLASSIC_LOCKED = 'Classic CFO unlocks once you have won CFO Career.';
async function classicLocked(env, account) {
  if (env.CLASSIC_LOCK !== 'on' || isAdmin(env, account)) return false;
  if (!account) return true;
  return !(await officeStub(env).classicUnlocked(account));
}

function accountsStub(env) {
  return env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
}

async function accountName(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null; // guests never wake the accounts object
  return (await accountsStub(env).session(token)) ?? null;
}

// Copies the request for a Durable Object, dropping any identity headers the browser sent
// so only the ones set here reach the object.
function forward(request, url, identity) {
  const headers = new Headers(request.headers);
  headers.delete('X-Player');
  headers.delete('X-Player-Account');
  headers.delete('X-Room-Code');
  headers.delete('Cookie');
  for (const [k, v] of Object.entries(identity)) headers.set(k, v);
  return new Request(url, { method: request.method, headers });
}

// Browsers always send Origin on POSTs and WebSocket handshakes; refuse other sites so a page
// elsewhere can't use a visitor's session cookie.
function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

// A Driftmail letter is up to 600 characters, which JSON escaping can grow a few times over.
const MAX_LETTER_BODY = 4096;

// The most a Roblox game server may send in one room request (a move with a journal entry fits).
const MAX_ROBLOX_BODY = 4096;

async function readJson(request, max = MAX_BODY_BYTES) {
  const text = await request.text();
  if (text.length > max) return null;
  try {
    const body = JSON.parse(text);
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

// Compares secrets without leaking how much of a guess was right through timing.
async function sameSecret(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map((x) => crypto.subtle.digest('SHA-256', enc.encode(x))));
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
