import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createAccountStore } from './account-store.js';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const callback = new URL('http://127.0.0.1:1455/auth/callback');
const directScope = 'chatgpt.tokens.use.direct';
const randomValue = () => randomBytes(32).toString('base64url');

function installationId() {
  const directory = path.join(homedir(), '.mica');
  const file = path.join(directory, 'device-id');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { writeFileSync(file, randomUUID(), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(file, 'utf8').trim();
}

async function openBrowser(url) {
  const [file, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] :
    process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  await new Promise((resolve, reject) => {
    const failed = () => reject(new Error('Impossible d’ouvrir le navigateur pour la connexion ChatGPT.'));
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', failed);
    child.once('exit', code => code === 0 ? resolve() : failed());
  });
}

function sendPage(response, status, title, message) {
  // Only constant strings from Mica go in this page, never callback parameters.
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  response.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mica — ${title}</title><style>
    :root{color-scheme:light dark} body{font:1rem system-ui;text-align:center;margin:15vh 1rem 0} h1{font-size:1.4rem}
    </style><main><h1>${title}</h1><p>${message}</p></main></html>`);
}

function parseRedirect(url, state) {
  if (url.origin !== callback.origin || url.pathname !== callback.pathname || url.searchParams.get('state') !== state) {
    throw new Error('Lien de retour OAuth invalide.');
  }
  if (url.searchParams.has('error')) return null;
  const code = url.searchParams.get('code');
  const clientId = url.searchParams.get('client_id');
  if (!code || !clientId) throw new Error('Lien de retour OAuth incomplet.');
  return { code, clientId };
}

async function waitForAuthorization({ state, authUrl, signal, launchBrowser, onStatus, promptRedirect }) {
  let finish;
  let fail;
  const returned = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const server = createServer((request, response) => {
    try {
      if (request.method !== 'GET' || request.headers.host !== callback.host) throw new Error();
      const grant = parseRedirect(new URL(request.url, callback), state);
      response.once('finish', () => finish(grant));
      if (grant) {
        sendPage(response, 200, 'Connexion reçue', 'Tu peux fermer cet onglet.');
      } else {
        sendPage(response, 400, 'Connexion refusée', 'Retourne dans Mica pour réessayer.');
      }
    } catch {
      sendPage(response, 400, 'Lien de retour invalide', 'Retourne dans Mica pour relancer la connexion si nécessaire.');
    }
  });
  const manual = new AbortController();
  let abort;
  try {
    const listening = once(server, 'listening');
    server.listen(Number(callback.port), callback.hostname);
    try { await listening; }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      throw new Error(`Le port de connexion ${callback.port} est occupé. Ferme l’autre connexion en cours et réessaie.`);
    }
    signal.throwIfAborted();
    server.on('error', fail);
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    const pasted = Promise.resolve().then(() => promptRedirect(manual.signal)).then(value => {
      let url;
      try { url = new URL(value); } catch { throw new Error('Colle l’URL complète du retour depuis le navigateur.'); }
      return parseRedirect(url, state);
    });
    onStatus('Connecte-toi dans le navigateur · Échap pour annuler');
    void Promise.resolve().then(() => launchBrowser(authUrl.href)).catch(fail);
    const grant = await Promise.race([returned, pasted, cancelled]);
    signal.throwIfAborted();
    if (!grant) throw new Error('Connexion ChatGPT refusée ou annulée.');
    return grant;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    manual.abort();
    server.close();
    server.closeAllConnections();
  }
}

export class ChatGPTOAuth {
  #credential;
  #refreshing;
  constructor({ launchBrowser = openBrowser, getDeviceId = installationId, request = fetch, store = createAccountStore() } = {}) {
    this.launchBrowser = launchBrowser;
    this.getDeviceId = getDeviceId;
    this.request = request;
    this.store = store;
  }
  async #save(credential, signal) {
    try { await this.store?.save(credential, signal); }
    catch {
      signal?.throwIfAborted();
      throw new Error('Impossible de sauvegarder la session dans %LOCALAPPDATA%\\Mica\\accounts.json.');
    }
  }
  async restore(signal) {
    signal.throwIfAborted();
    let credential;
    try { credential = this.#credential ?? await this.store?.load(signal); }
    catch {
      signal.throwIfAborted();
      throw new Error('Session Windows illisible. Choisis « Nouvelle connexion ChatGPT » pour la remplacer.');
    }
    if (!credential) return false;
    if (![credential.access, credential.refresh, credential.clientId].every(value => typeof value === 'string' && value.trim()) ||
      !Number.isFinite(credential.expires)) {
      throw new Error('Session Windows invalide. Choisis « Nouvelle connexion ChatGPT » pour la remplacer.');
    }
    this.#credential = credential;
    try { await this.getAccessToken(signal); }
    catch (error) {
      if (![400, 401].includes(error.status)) throw error;
      this.#credential = undefined;
      return false;
    }
    return true;
  }
  async #exchange(params, signal) {
    const response = await this.request(`${issuer}/api/accounts/oauth/token`, {
      method: 'POST', redirect: 'error', signal,
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, resource }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`OpenAI a refusé la connexion (HTTP ${response.status}). Relance /connect.`), { status: response.status });
    }
    const data = await response.json();
    if (!data || ![data.access_token, data.refresh_token].every(token => typeof token === 'string' && token.trim()) ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0 || typeof data.scope !== 'string' || !data.scope.split(/\s+/).includes(directScope)) {
      throw new Error('OpenAI n’a pas renvoyé les jetons attendus pour ChatGPT.');
    }
    const lifetime = data.expires_in * 1000;
    return { access: data.access_token, refresh: data.refresh_token, clientId: params.client_id,
      expires: Date.now() + lifetime - Math.min(180_000, lifetime / 2) };
  }
  async login(signal, { onStatus, promptRedirect, force = false }) {
    const authSignal = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    authSignal.throwIfAborted();
    if (!force && await this.restore(authSignal)) return;
    const device = this.getDeviceId();
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(device)) throw new Error('Identifiant d’installation Mica invalide.');
    const verifier = randomValue();
    const state = randomValue();
    const authUrl = new URL('/api/accounts/authorize', issuer);
    authUrl.search = new URLSearchParams({
      client_id: 'dynamic_agent_client', agent_name_hint: 'Mica', ext_agent_host_id: `urn:uuid:${device.toLowerCase()}`,
      response_type: 'code', redirect_uri: callback.href, resource, scope: `openid profile email offline_access resource.invoke ${directScope}`,
      state, nonce: randomValue(), code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const { code, clientId } = await waitForAuthorization({ state, authUrl, signal: authSignal,
      launchBrowser: this.launchBrowser, onStatus, promptRedirect });
    onStatus('Validation de la connexion ChatGPT…');
    this.#credential = await this.#exchange({ grant_type: 'authorization_code', client_id: clientId,
      code, code_verifier: verifier, redirect_uri: callback.href }, authSignal);
    await this.#save(this.#credential, authSignal);
  }
  async getAccessToken(signal) {
    signal?.throwIfAborted();
    const existing = this.#credential;
    if (!existing) throw new Error('Connecte-toi à ChatGPT avec /connect.');
    if (existing.expires <= Date.now()) {
      const timeout = AbortSignal.timeout(30_000);
      this.#refreshing ??= this.#exchange({ grant_type: 'refresh_token', client_id: existing.clientId,
        refresh_token: existing.refresh }, timeout)
        .then(async next => {
          if (this.#credential !== existing) return;
          this.#credential = next;
          await this.#save(next, timeout);
        })
        .finally(() => { this.#refreshing = undefined; });
      // A child can stop waiting without invalidating the shared refresh for its siblings.
      if (!signal) await this.#refreshing;
      else {
        const { promise, reject } = Promise.withResolvers();
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try { await Promise.race([this.#refreshing, promise]); }
        finally { signal.removeEventListener('abort', abort); }
      }
    }
    signal?.throwIfAborted();
    return this.#credential.access;
  }
}
