// Tests de l'assistant, dans un vrai navigateur.
//
//   npm install --no-save playwright && npx playwright install chromium
//   node --test
//
// Aucun appel réel n'est fait et aucune clé n'est nécessaire : api.anthropic.com est remplacé par un
// serveur HTTPS local qui répond en streaming, et window.claude (version claude.ai) par un double.
// Il faut la commande openssl, pour le certificat jetable de ce serveur.
'use strict';
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), https = require('node:https'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const RACINE = path.resolve(__dirname, '..');
const CLE = 'sk-ant-fausse-cle-pour-les-tests-0000';
const pause = ms => new Promise(r => setTimeout(r, ms));
const net = s => String(s).replace(/[\u00a0\u202f]/g, ' ').trim();

/* ---------- faux serveurs ---------- */
const api = { journal: [], suite: [] };
let site, serveur, nav, base, dossier, nMsg = 0;

const USAGE = { input_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 1, service_tier: 'standard' };
const PENSEE = { type: 'thinking', signature: 'signature-de-test' };
const texte = text => ({ type: 'text', text });
let nOutil = 0;
const outil = (name, input) => ({ type: 'tool_use', id: 'toolu_' + (++nOutil), name, input });
const morceaux = (s, n) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) || [''];

// Une réponse en streaming, avec les mêmes événements que l'API Messages.
// `suspendre` : tout est envoyé sauf la fin, comme une réponse encore en cours. `casse` : erreur au milieu du flux. `coupe` : le réseau lâche.
function flux(blocs, { stop = 'end_turn', usage = {}, suspendre = false, casse = null, coupe = false, details = null } = {}) {
  return async (corps, r, cors) => {
    r.writeHead(200, { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'request-id': 'req_test' });
    const ev = (type, d) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev('message_start', { message: { id: 'msg_' + (++nMsg), type: 'message', role: 'assistant', model: corps.model, content: [], stop_reason: null, stop_sequence: null, stop_details: null, usage: { ...USAGE, ...usage, output_tokens: 1 } } });
    ev('ping', {});
    let index = 0;
    for (const b of blocs) {
      const vide = b.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : b.type === 'text' ? { type: 'text', text: '' } : b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: {} } : b;
      ev('content_block_start', { index, content_block: vide });
      if (b.type === 'thinking') ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: b.signature } });
      if (b.type === 'text') for (const m of morceaux(b.text, 9)) { ev('content_block_delta', { index, delta: { type: 'text_delta', text: m } }); await pause(1); }
      if (b.type === 'tool_use') for (const m of morceaux(b.brut ?? JSON.stringify(b.input), 11)) ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: m } });
      if (suspendre && index === blocs.length - 1) return;
      if (coupe && index === blocs.length - 1) { await pause(30); r.socket.destroy(); return; }
      ev('content_block_stop', { index }); index++;
    }
    if (casse) { ev('error', { error: { type: casse, message: 'Erreur simulée' }, request_id: 'req_test' }); r.end(); return; }
    ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null, stop_details: details }, usage: { ...USAGE, output_tokens: 20, ...usage } });
    ev('message_stop', {}); r.end();
  };
}
const erreur = (statut, type, message, details) => async (_, r, cors) => {
  r.writeHead(statut, { ...cors, 'content-type': 'application/json', 'request-id': 'req_test', 'retry-after-ms': '5' });
  r.end(JSON.stringify({ type: 'error', error: { type, message, ...(details ? { details } : {}) }, request_id: 'req_test' }));
};
const coupure = () => async (_, r) => r.socket.destroy();

before(async () => {
  dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'sextant-test-'));
  const f = n => path.join(dossier, n);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=api.anthropic.com', '-keyout', f('cle.pem'), '-out', f('cert.pem')], { stdio: 'ignore' });
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };
  site = http.createServer((q, r) => {
    const p = path.join(RACINE, decodeURIComponent(q.url.split('?')[0]));
    fs.readFile(p, (e, b) => { r.writeHead(e ? 404 : 200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' }); r.end(e ? '' : b); });
  });
  serveur = https.createServer({ key: fs.readFileSync(f('cle.pem')), cert: fs.readFileSync(f('cert.pem')) }, (q, r) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': q.headers['access-control-request-headers'] || '*' };
    if (q.method === 'OPTIONS') { r.writeHead(200, cors); r.end('OK'); return; }
    let b = '';
    q.on('data', d => b += d);
    q.on('end', () => {
      const n = { url: q.url, entetes: q.headers, corps: JSON.parse(b), coupee: false };
      api.journal.push(n);
      r.on('close', () => { if (!r.writableEnded) n.coupee = true; });
      (api.suite.shift() || erreur(500, 'api_error', 'aucune réponse prévue par le test'))(n.corps, r, cors);
    });
  });
  const port = s => new Promise(ok => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
  base = `http://127.0.0.1:${await port(site)}/index.html`;
  nav = await chromium.launch({ args: [`--host-resolver-rules=MAP api.anthropic.com:443 127.0.0.1:${await port(serveur)}`, '--no-proxy-server'] });
});
after(async () => {
  await nav?.close();
  for (const s of [site, serveur]) { s?.closeAllConnections(); s?.close(); }
  if (dossier) fs.rmSync(dossier, { recursive: true, force: true });
});

/* ---------- double de window.claude, d'après le contrat de la fonction `sample` ---------- */
function fauxClaude(cfg) {
  const appels = window.__appels = [], suite = cfg.suite || [];
  const rejeter = (code, extra) => Promise.reject({ code, message: 'message technique en anglais', ...extra });
  const octets = s => new TextEncoder().encode(s).length;
  const sample = async (input, o = {}) => {
    const tours = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
    if (!tours.length || tours[0].role !== 'user' || tours.at(-1).role !== 'user' || tours.some(t => !['user', 'assistant'].includes(t.role) || typeof t.content !== 'string' || !t.content)) return rejeter('invalid_request');
    if (tours.reduce((s, t) => s + octets(t.content), 0) > 262144) return rejeter('prompt_too_large');
    if (o.tools && (cfg.sansOutils || o.tools.length > 8)) return rejeter('tools_unavailable');
    if (o.tools && ('cache' in o) && o.cache !== false) return rejeter('invalid_request');
    for (const t of o.tools || []) if (!/^[\w-]{1,128}$/.test(t.name) || !t.description || octets(t.description) > 1024 || octets(JSON.stringify(t.inputSchema)) > 4096) return rejeter('invalid_request');
    if (o.signal?.aborted) return rejeter('cancelled');
    const appel = { tours: JSON.parse(JSON.stringify(tours)), cache: o.cache, tier: o.modelTier, outils: (o.tools || []).map(t => t.name), resultats: [], annule: false };
    appels.push(appel);
    let texte = '';
    const ecrire = d => { if (o.signal?.aborted) return; texte += d; o.onText?.({ text: texte, delta: d }); };
    const annule = new Promise((_, non) => o.signal?.addEventListener('abort', () => { appel.annule = true; non({ code: 'cancelled', message: 'aborted', ...(texte ? { text: texte } : {}) }); }));
    const travail = (async () => {
      await new Promise(r => setTimeout(r, 5));
      for (const e of suite.shift() || [{ texte: 'Réponse par défaut.' }]) {
        if (e.outil) {
          const t = o.tools.find(x => x.name === e.outil);
          let res; try { res = await t.execute(e.entree, { signal: new AbortController().signal }); } catch (x) { res = 'Error: ' + x.message; }
          if (octets(JSON.stringify(res)) > 32768) res = 'Error: result too large';
          appel.resultats.push(res);
        } else if (e.texte) for (const m of e.dUnBloc ? [e.texte] : e.texte.match(/[\s\S]{1,9}/g)) { ecrire(m); await new Promise(r => setTimeout(r, 1)); }
        else if (e.suspendre) await new Promise(() => {});
        else if (e.erreur) return rejeter(e.erreur, { ...(texte && e.erreur !== 'refused' ? { text: texte } : {}), ...(e.raison ? { reason: e.raison } : {}) });
      }
      return { text: texte, truncated: !!cfg.tronque, modelTierApplied: 'default' };
    })();
    return Promise.race([annule, travail]);
  };
  sample.limits = async () => ({ maxPromptBytes: 262144, ...(cfg.sansOutils ? {} : { tools: { maxCount: 8 } }) });
  window.claude = { use: async n => n === 'sample' && !cfg.absent ? Object.freeze(sample) : null };
}

/* ---------- gestes de l'utilisateur ---------- */
const pages = [];
async function ouvrir({ largeur = 1440, hauteur = 900, hash = '', claude = null, telephone = false } = {}) {
  const ctx = await nav.newContext({ viewport: { width: largeur, height: hauteur }, ignoreHTTPSErrors: true, ...(telephone ? { hasTouch: true, isMobile: true } : {}) });
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.fulfill({ contentType: 'text/css', body: '' }));
  ctx.setDefaultTimeout(+process.env.DELAI || 8000);
  if (claude) await ctx.addInitScript(fauxClaude, claude);
  const p = await ctx.newPage();
  p.erreurs = [];
  p.on('pageerror', e => p.erreurs.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) p.erreurs.push(m.text()); });
  await p.goto(base + hash);
  await p.waitForSelector('#list .row');
  pages.push(p);
  return p;
}
const commande = async (p, c) => { await p.click('#cmd'); await p.keyboard.type(c); await p.keyboard.press('Enter'); };
const panneau = p => p.getByRole('complementary', { name: 'Assistant' });
const ouvreur = p => p.getByRole('button', { name: 'Assistant', exact: true });
const champ = p => p.getByLabel('Ta question');
const envoyer = p => p.getByRole('button', { name: 'Envoyer' });
const arreter = p => p.getByRole('button', { name: 'Arrêter' });
const reponses = p => p.locator('.ia-bot');
async function connecter(p, { memoriser = false } = {}) {
  if (!await panneau(p).isVisible()) await ouvreur(p).click();
  await p.getByLabel('Clé API Anthropic').fill(CLE);
  if (memoriser) await p.getByLabel('Mémoriser sur cet appareil').check();
  await p.getByRole('button', { name: 'Connecter' }).click();
}
async function poser(p, q) { await champ(p).fill(q); await envoyer(p).click(); }
async function demander(p, q) { await poser(p, q); await envoyer(p).waitFor(); }
async function pret(o) { const p = await ouvrir(o); await connecter(p); return p; }
async function appeler(p, nom, entree) {
  const n = api.journal.length;
  api.suite.push(flux([PENSEE, outil(nom, entree)], { stop: 'tool_use' }), flux([texte('Fait.')]));
  await demander(p, 'Question de test');
  const r = api.journal[n + 1].corps.messages.at(-1).content[0];
  return r.is_error ? { erreur: r.content } : JSON.parse(r.content);
}

beforeEach(() => { api.journal.length = 0; api.suite.length = 0; });
afterEach(async () => {
  for (const p of pages.splice(0)) { const e = p.erreurs; await p.context().close(); assert.deepEqual(e, [], 'erreurs JavaScript dans la page'); }
});

/* ---------- valeurs attendues, recalculées sans le code de la page ---------- */
const JOUR = 864e5, jour = s => Date.parse(s + 'T00:00:00Z') / JOUR, iso = n => new Date(n * JOUR).toISOString().slice(0, 10);
const lireSeries = f => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(RACINE, f))).slice(1).map(r => [r.id, { ...r, t: r.d.map(x => jour(r.d0) + x) }]));
const COURS = lireSeries('markets.json'), FRED = lireSeries('fred.json');
const AU = jour(JSON.parse(fs.readFileSync(path.join(RACINE, 'markets.json')))[0].asof);
const ilYA = (n, mois) => { const d = new Date(n * JOUR); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - mois, d.getUTCDate()) / JOUR; };
const rang = (t, d) => { let k = -1; while (k + 1 < t.length && t[k + 1] <= d) k++; return k; };
const ecartType = a => { const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const seancesParAn = r => r.t.filter(t => t > r.t.at(-1) - 365).length;
const perfDe = (r, d) => r.c.at(-1) / r.c[rang(r.t, d)] - 1;
const volDe = (r, d) => { const c = r.c.slice(rang(r.t, d)), x = c.slice(1).map((v, k) => Math.log(v / c[k])); return ecartType(x) * Math.sqrt(seancesParAn(r)); };
const chute = c => { let haut = -Infinity, pire = 0; for (const x of c) { haut = Math.max(haut, x); pire = Math.min(pire, x / haut - 1); } return pire; };
const communs = (a, b, d) => { const m = new Map(b.t.map((t, k) => [t, b.c[k]])), x = a.t.map((t, k) => [t, a.c[k], m.get(t)]).filter(v => v[2] != null); return x.slice(rang(x.map(v => v[0]), d)); };
const proche = (a, b, tol, quoi) => assert.ok(typeof a === 'number' && Math.abs(a - b) <= tol, `${quoi} : ${a} au lieu de ${b}`);
const fr = (x, d) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }).format(x);

/* ====================================================================== */
describe('ligne de commande', () => {
  for (const [c, hash, titre] of [
    ['nvda gr 6m', '#gr-nvda', 'Nvidia'], ['lvmh', '#mc-pa', 'LVMH'], ['courbe', '#courbe', /^Courbe des taux US/],
    ['opt tsla', '#opt-tsla', 'Tesla'], ['comp aapl msft nvda', '#comp', 'Comparaison en base 100'], ['corr 3a', '#corr', /^Corrélations/], ['?', '#aide', 'Commandes du terminal'],
  ]) test(`« ${c} » ouvre toujours ${hash}`, async () => {
    const p = await ouvrir();
    await commande(p, c);
    assert.equal(await p.evaluate(() => location.hash), hash);
    assert.match(await p.textContent('#view h1'), titre instanceof RegExp ? titre : new RegExp(`^${titre}$`));
  });

  test('une commande inconnue est signalée et ne change pas l’écran', async () => {
    const p = await ouvrir({ hash: '#courbe' });
    await commande(p, 'xyz');
    assert.match(await p.textContent('#msg'), /Inconnu : xyz/);
    assert.equal(await p.evaluate(() => location.hash), '#courbe');
  });

  test('IA ouvre l’assistant', async () => {
    const p = await ouvrir();
    assert.equal(await panneau(p).isVisible(), false);
    await commande(p, 'ia');
    await panneau(p).waitFor();
  });

  test('IA suivi d’un texte pose directement la question, dans sa casse d’origine', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, texte('Bien reçu.')]));
    await commande(p, 'ia Pourquoi l’Or monte ?');
    await reponses(p).getByText('Bien reçu.').waitFor();
    assert.match(api.journal[0].corps.messages[0].content, /Pourquoi l’Or monte \?$/);
    assert.equal(net(await p.textContent('.ia-user')), 'Pourquoi l’Or monte ?');
  });
});

describe('panneau', () => {
  test('le bouton ouvre puis ferme, et l’état ouvert survit au rechargement', async () => {
    const p = await ouvrir();
    await ouvreur(p).click();
    await panneau(p).waitFor();
    await p.reload(); await p.waitForSelector('#list .row');
    await panneau(p).waitFor();
    await p.getByRole('button', { name: 'Fermer l’assistant' }).click();
    await panneau(p).waitFor({ state: 'hidden' });
    await p.reload(); await p.waitForSelector('#list .row');
    assert.equal(await panneau(p).isVisible(), false);
  });

  test('l’adresse #assistant ouvre le panneau', async () => {
    const p = await ouvrir({ hash: '#assistant' });
    await panneau(p).waitFor();
  });

  test('taper dans la question n’envoie rien à la ligne de commande', async () => {
    const p = await pret();
    await champ(p).click(); await p.keyboard.type('aapl');
    assert.equal(await champ(p).inputValue(), 'aapl');
    assert.equal(await p.inputValue('#cmd'), '');
  });

  test('Entrée envoie, Maj+Entrée va à la ligne', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Vu.')]));
    await champ(p).click();
    await p.keyboard.type('ligne 1'); await p.keyboard.press('Shift+Enter'); await p.keyboard.type('ligne 2');
    assert.equal(api.journal.length, 0);
    await p.keyboard.press('Enter');
    await reponses(p).getByText('Vu.').waitFor();
    assert.match(api.journal[0].corps.messages[0].content, /ligne 1\nligne 2$/);
    assert.equal(await champ(p).inputValue(), '');
  });

  test('les questions proposées suivent l’écran affiché et partent d’un clic', async () => {
    const p = await pret({ hash: '#nvda' });
    const q = panneau(p).locator('.ia-sug button');
    assert.match((await q.allTextContents()).join(' '), /Nvidia/);
    await commande(p, 'courbe');
    assert.match((await q.allTextContents()).join(' '), /courbe/i);
    api.suite.push(flux([texte('Vu.')]));
    const attendu = await q.first().textContent();
    await q.first().click();
    await reponses(p).getByText('Vu.').waitFor();
    assert.ok(api.journal[0].corps.messages[0].content.endsWith(net(attendu)));
  });

  test('les questions proposées conviennent à l’actif affiché', async () => {
    const p = await pret({ hash: '#spx' });
    const textes = async () => (await panneau(p).locator('.ia-sug button').allTextContents()).join(' ');
    assert.doesNotMatch(await textes(), /indice de référence/, 'le S&P 500 est sa propre référence');
    for (const c of ['sx5e', 'dax', 'nvda']) { await commande(p, c); assert.match(await textes(), /indice de référence/, c); }
    for (const c of ['spx', 'or', 'spx gr', 'or gr', 'opt or']) { await commande(p, c); assert.doesNotMatch(await textes(), /(^| )(de|sur|que) (S&P 500|Or)( |$)/, `article manquant avec ${c}`); }
  });

  test('sur un grand écran, le panneau se place à côté de l’écran sans le recouvrir', async () => {
    for (const largeur of [1440, 1000]) {
      const p = await ouvrir({ largeur, hash: '#gr-nvda' });
      await ouvreur(p).click();
      await pause(250);
      const m = await p.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(); return { vue: r('#view'), ia: r('#ia'), graphe: r('#fg'), svg: document.querySelector('#fg svg').viewBox.baseVal.width, w: innerWidth, doc: document.documentElement.scrollWidth }; });
      assert.ok(m.vue.right <= m.ia.left + 1, `à ${largeur} px, le panneau recouvre l’écran`);
      assert.ok(m.vue.width >= 560, `à ${largeur} px, il ne reste que ${m.vue.width} px pour l’écran`);
      assert.ok(m.ia.right <= m.w + 1 && m.doc <= m.w);
      proche(m.svg, m.graphe.width, 1.5, 'le graphique n’a pas été redessiné à la nouvelle largeur');
    }
  });

  const LONGUE = Array.from({ length: 40 }, (_, k) => `Paragraphe ${k + 1}, avec assez de texte pour remplir une ligne ou deux dans le panneau.`).join('\n\n');
  for (const [nom, o] of [['ordinateur', { largeur: 1440, hauteur: 900 }], ['tablette', { largeur: 760, hauteur: 1000 }], ['téléphone', { largeur: 390, hauteur: 844, telephone: true }]])
    test(`sur ${nom}, le champ reste en bas du panneau, et une longue réponse se lit depuis la question`, async () => {
      const p = await pret(o);
      const mesure = () => p.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(); const u = [...document.querySelectorAll('.ia-user')].at(-1)?.getBoundingClientRect(); return { bas: r('#ia').bottom - r('#iaf').bottom, champ: r('#iaq').bottom <= r('#ia').bottom && r('#iaq').height >= 40, question: u ? u.top - r('#ial').top : null }; });
      const vide = await mesure();
      proche(vide.bas, 0, 1, 'conversation vide, distance entre le champ et le bas du panneau');
      api.suite.push(flux([texte(LONGUE)]), flux([texte(LONGUE)]));
      for (const q of ['Une longue réponse', 'Encore une']) {
        await demander(p, q);
        const m = await mesure();
        proche(m.bas, 0, 1, 'longue réponse, distance entre le champ et le bas du panneau');
        assert.equal(m.champ, true);
        proche(m.question, 8, 9, 'position de la question par rapport au haut de la conversation');
      }
    });

  test('sur téléphone, le cours est aligné avec sa variation', async () => {
    const p = await ouvrir({ largeur: 390, hauteur: 844, telephone: true });
    await commande(p, 'nvda');
    const [cours, variation] = await p.evaluate(() => ['.px b', '.px span'].map(s => document.querySelector(s).getBoundingClientRect().left));
    proche(cours, variation, 1, 'bord gauche du cours');
  });

  test('sur téléphone, le panneau couvre l’écran et une commande cliquée montre l’écran demandé', async () => {
    const p = await pret({ largeur: 390, hauteur: 844, telephone: true });
    const b = await panneau(p).boundingBox();
    assert.deepEqual([b.x, b.y, b.width, b.height].map(Math.round), [0, 0, 390, 844]);
    const c = await champ(p).boundingBox();
    assert.ok(c.y + c.height <= 844);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    api.suite.push(flux([texte('Regarde `NVDA GR 1A`.')]));
    await demander(p, 'Montre Nvidia');
    await reponses(p).getByRole('button', { name: 'NVDA GR 1A' }).click();
    await panneau(p).waitFor({ state: 'hidden' });
    assert.equal(await p.evaluate(() => location.hash), '#gr-nvda');
  });
});

describe('clé API (site public)', () => {
  test('sans clé, la page explique quoi faire et n’appelle personne', async () => {
    const p = await ouvrir();
    await ouvreur(p).click();
    await p.getByLabel('Clé API Anthropic').waitFor();
    assert.equal(await p.getByRole('link', { name: /platform\.claude\.com/ }).getAttribute('href'), 'https://platform.claude.com/keys/api-keys');
    assert.equal(await champ(p).isVisible(), false);
    assert.equal(api.journal.length, 0);
  });

  test('sur téléphone, se connecter ne fait pas surgir le clavier sur les questions proposées', async () => {
    const p = await pret({ largeur: 390, hauteur: 844, telephone: true });
    await champ(p).waitFor();
    assert.notEqual(await p.evaluate(() => document.activeElement?.id), 'iaq');
  });

  test('une question tapée avant la connexion part dès que la clé est donnée', async () => {
    const p = await ouvrir();
    await commande(p, 'ia résume le marché');
    assert.equal(api.journal.length, 0);
    api.suite.push(flux([texte('Résumé.')]));
    await connecter(p);
    await reponses(p).getByText('Résumé.').waitFor();
    assert.match(api.journal[0].corps.messages[0].content, /résume le marché$/);
  });

  test('un texte qui n’est pas une clé Anthropic est refusé sans être envoyé', async () => {
    const p = await ouvrir();
    await ouvreur(p).click();
    for (const faux of ['', 'bonjour', 'sk-proj-une-cle-d-un-autre-service', 'sk-ant-avec un espace']) {
      await p.getByLabel('Clé API Anthropic').fill(faux);
      await p.getByRole('button', { name: 'Connecter' }).click();
      await panneau(p).getByRole('alert').getByText(/sk-ant-/).waitFor();
      assert.equal(await champ(p).isVisible(), false);
    }
    assert.equal(await p.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]).includes('sk-')), false);
  });

  const ou = p => p.evaluate(c => ({ local: JSON.stringify({ ...localStorage }).includes(c), session: JSON.stringify({ ...sessionStorage }).includes(c), page: document.documentElement.outerHTML.includes(c), adresse: location.href.includes(c) }), CLE);

  test('par défaut, la clé reste dans l’onglet', async () => {
    const p = await pret();
    assert.deepEqual(await ou(p), { local: false, session: true, page: false, adresse: false });
    await p.reload(); await p.waitForSelector('#list .row');
    await champ(p).waitFor();
  });

  test('« Mémoriser » la garde sur l’appareil, « Oublier » l’efface partout', async () => {
    const p = await ouvrir();
    await connecter(p, { memoriser: true });
    assert.equal((await ou(p)).local, true);
    await p.getByRole('button', { name: 'Réglages' }).click();
    await p.getByRole('button', { name: 'Oublier la clé' }).click();
    await p.getByLabel('Clé API Anthropic').waitFor();
    assert.deepEqual(await ou(p), { local: false, session: false, page: false, adresse: false });
  });

  test('la clé part dans l’en-tête prévu, et la page ne peut contacter que l’API', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Vu.')]));
    await demander(p, 'Bonjour');
    const { url, entetes, corps } = api.journal[0];
    assert.match(url, /^\/v1\/messages/);
    assert.equal(entetes.authorization, 'Bearer ' + CLE); // forme utilisée par le SDK officiel
    assert.equal(entetes['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(JSON.stringify(corps).includes(CLE), false);
    const bloque = await p.evaluate(() => new Promise(r => { document.addEventListener('securitypolicyviolation', e => r(e.effectiveDirective), { once: true }); fetch('https://example.org/').catch(() => {}); setTimeout(() => r('rien n’est bloqué'), 1500); }));
    assert.equal(bloque, 'connect-src');
    p.erreurs.length = 0; // le blocage volontaire ci-dessus écrit une erreur dans la console
  });
});

describe('requête envoyée à Claude', () => {
  test('paramètres acceptés par le modèle, écran affiché joint à la question', async () => {
    const p = await pret({ hash: '#nvda' });
    api.suite.push(flux([PENSEE, texte('Vu.')]));
    await demander(p, 'Explique cet écran');
    const c = api.journal[0].corps;
    assert.equal(c.model, 'claude-opus-5-6');
    assert.equal(c.stream, true);
    assert.deepEqual(c.output_config, { effort: 'medium' });
    assert.deepEqual(c.tool_choice, { type: 'auto' });
    for (const interdit of ['temperature', 'top_p', 'top_k']) assert.equal(interdit in c, false);
    assert.deepEqual(c.tools.map(t => t.name).sort(), ['afficher_ecran', 'analyser_actif', 'comparer_actifs', 'courbe_taux', 'historique', 'pricer_option']);
    assert.equal(c.fallbacks, 'default');
    assert.match(api.journal[0].entetes['anthropic-beta'], /server-side-fallback-2026-07-01/);
    assert.equal(c.messages.length, 1);
    assert.match(c.messages[0].content, /NVDA[\s\S]*Explique cet écran$/);
  });

  test('les consignes contiennent les vrais chiffres et la date des données', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Vu.')]));
    await demander(p, 'Bonjour');
    const sys = api.journal[0].corps.system.map(b => b.text).join('\n');
    assert.ok(sys.includes(iso(AU)));
    for (const id of ['SPX', 'NVDA', 'MC.PA', 'BTC']) {
      const l = sys.split('\n').find(x => x.startsWith(id + '|')).split('|'), r = COURS[id];
      proche(+l[3], r.c.at(-1), 10 ** -r.dec, id + ' dernier cours');
      proche(+l[7], 100 * perfDe(r, ilYA(r.t.at(-1), 12)), .051, id + ' performance sur 1 an');
      proche(+l[10], 100 * volDe(r, ilYA(r.t.at(-1), 12)), .051, id + ' volatilité sur 1 an');
    }
    assert.equal(sys.split('\n').filter(l => /^[A-Z0-9.]+\|.*\|/.test(l) && COURS[l.split('|')[0]]).length, Object.keys(COURS).length);
    assert.match(sys, new RegExp(`10A[^\\n]*${String(FRED.DGS10.v.at(-1)).replace('.', '\\.')}`));
  });

  test('le modèle choisi dans les réglages est utilisé et retenu', async () => {
    const p = await pret();
    await p.getByRole('button', { name: 'Réglages' }).click();
    await p.getByLabel('Modèle').selectOption('claude-sonnet-5-6');
    api.suite.push(flux([texte('Vu.')]), flux([texte('Encore vu.')]));
    await demander(p, 'Un');
    assert.equal(api.journal[0].corps.model, 'claude-sonnet-5-6');
    await p.reload(); await p.waitForSelector('#list .row');
    await demander(p, 'Deux');
    assert.equal(api.journal[1].corps.model, 'claude-sonnet-5-6');
  });
});

describe('réponse', () => {
  test('le texte s’affiche au fur et à mesure', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, texte('Début de la réponse, la suite arrive')], { suspendre: true }));
    await poser(p, 'Bonjour');
    await reponses(p).getByText('la suite arrive').waitFor();
    assert.equal(await arreter(p).isVisible(), true);
  });

  test('titres, gras, listes et tableaux sont mis en forme', async () => {
    const p = await pret();
    api.suite.push(flux([texte('## Synthèse\n\nHausse de **12,3 %** *nette*.\n\n- un\n- deux\n  - deux bis\n\n1. premier\n2. second\n\n| Actif | Perf |\n|---|---:|\n| NVDA | +5 % |\n| AAPL | −2 % |\n\nFin.')]));
    await demander(p, 'Synthèse');
    const r = await reponses(p).locator('.ia-txt').evaluate(e => ({ h: e.querySelector('h3')?.textContent, b: e.querySelector('strong')?.textContent, i: e.querySelector('em')?.textContent, ul: e.querySelectorAll('ul').length, bis: e.querySelector('ul ul li')?.textContent, ol: e.querySelectorAll('ol li').length, th: [...e.querySelectorAll('th')].map(x => x.textContent), td: [...e.querySelectorAll('td')].map(x => x.textContent), brut: /[*#|]/.test(e.textContent) }));
    assert.deepEqual(r, { h: 'Synthèse', b: '12,3\u202f%', i: 'nette', ul: 2, bis: 'deux bis', ol: 2, th: ['Actif', 'Perf'], td: ['NVDA', '+5\u202f%', 'AAPL', '−2\u202f%'], brut: false });
  });

  test('les étoiles d’une formule ne deviennent pas de l’italique', async () => {
    const p = await pret();
    const formule = 'C = S*N(d1) - K*e^(-rT)*N(d2), avec 2 * 3 * 4 = 24. Rendement*, risque* : hors dividendes.';
    api.suite.push(flux([texte(formule)]));
    await demander(p, 'Formule');
    assert.equal(net(await reponses(p).locator('.ia-txt').textContent()), formule);
  });

  test('la ponctuation et les unités ne passent jamais seules à la ligne', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Hausse de 12,3 % : **forte ?** Oui ; « très » forte, 1 234,5 points et 25 pb en 3 ans, soit 5 $. `a ? b : c`')]));
    await demander(p, 'Pourquoi ?');
    assert.equal(await reponses(p).locator('.ia-txt').textContent(), 'Hausse de 12,3\u202f%\u202f: forte\u202f? Oui\u202f; «\u202ftrès\u202f» forte, 1\u202f234,5 points et 25\u202fpb en 3\u202fans, soit 5\u202f$. a ? b : c');
    assert.equal(await panneau(p).locator('.ia-user').textContent(), 'Pourquoi\u202f?');
  });

  test('pendant l’écriture, le gras et le code pas encore fermés n’affichent pas leurs signes', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Hausse de **12,3')], { suspendre: true }));
    await poser(p, 'Bonjour');
    await reponses(p).locator('strong').getByText('12,3').waitFor();
    assert.equal(await reponses(p).locator('.ia-txt').textContent(), 'Hausse de 12,3');
  });

  test('un lien écrit par le modèle reste du texte, avec son adresse visible', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Voir [le site](https://example.org/piege).')]));
    await demander(p, 'Lien');
    assert.equal(await reponses(p).locator('a').count(), 0);
    assert.match(await reponses(p).textContent(), /le site \(https:\/\/example\.org\/piege\)/);
  });

  test('« Copier » met le texte d’origine dans le presse-papiers', async () => {
    const p = await pret();
    await p.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    api.suite.push(flux([texte('Hausse de **12,3 %**.')]));
    await demander(p, 'Bonjour');
    await reponses(p).getByRole('button', { name: 'Copier' }).click();
    await reponses(p).getByRole('button', { name: 'Copié' }).waitFor();
    assert.equal(await p.evaluate(() => navigator.clipboard.readText()), 'Hausse de **12,3 %**.');
  });

  test('du HTML dans la réponse reste du texte', async () => {
    const p = await pret();
    const pirate = '<img src=x onerror="window.pirate=1"> **<script>window.pirate=2</script>** `<svg onload=window.pirate=3>`\n\n| <b onclick=a>x</b> | y |\n|---|---|\n| "><i>z</i> | w |';
    api.suite.push(flux([texte(pirate)]));
    await demander(p, '<img src=x onerror="window.pirate=4">');
    await pause(150);
    const r = await p.evaluate(() => ({ pirate: window.pirate, balises: document.querySelectorAll('#ia :is(img,script,i,b[onclick])').length, texte: document.querySelector('.ia-bot').textContent.includes('<img src=x onerror') }));
    assert.deepEqual(r, { pirate: undefined, balises: 0, texte: true });
  });

  test('une commande citée est cliquable, un autre code ne l’est pas', async () => {
    const p = await pret({ hash: '#spx' });
    api.suite.push(flux([texte('Ouvre `COMP AAPL MSFT` ; la formule utilise `N(d1)` et `1A`.')]));
    await demander(p, 'Compare');
    assert.deepEqual(await reponses(p).locator('.ia-txt button').allTextContents(), ['COMP AAPL MSFT']);
    await reponses(p).getByRole('button', { name: 'COMP AAPL MSFT' }).click();
    assert.equal(await p.evaluate(() => location.hash), '#comp');
    assert.deepEqual((await p.locator('#view .chip').allTextContents()).map(s => s.replace('×', '')), ['AAPL', 'MSFT']);
  });

  test('le coût affiché suit les tarifs du modèle', async () => {
    // Opus 5.6 : 2000×4 + 4000×5 + 10000×0,20 + 500×20 = 40 000 → 0,040 $ ; Sonnet 5.6 : la moitié.
    const usage = { input_tokens: 2000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 10000, output_tokens: 500 };
    const p = await pret();
    api.suite.push(flux([texte('A.')], { usage }), flux([texte('B.')], { usage }));
    await demander(p, 'Un');
    assert.match(net(await reponses(p).last().locator('.ia-cost').textContent()), /16 500 tokens.*0,040 \$/);
    await p.getByRole('button', { name: 'Réglages' }).click();
    await p.getByLabel('Modèle').selectOption('claude-sonnet-5-6');
    await demander(p, 'Deux');
    assert.match(net(await reponses(p).last().locator('.ia-cost').textContent()), /0,020 \$/);
  });

  test('une réponse interrompue affiche un coût minimal, annoncé comme tel', async () => {
    // 5000 tokens lus à 4 $ par million = 0,020 $ ; la partie déjà écrite n'est pas connue.
    const p = await pret();
    api.suite.push(flux([texte('Un début')], { usage: { input_tokens: 5000 }, suspendre: true }));
    await poser(p, 'Un');
    await reponses(p).getByText('Un début').waitFor();
    await arreter(p).click();
    await envoyer(p).waitFor();
    assert.match(net(await reponses(p).locator('.ia-cost').textContent()), /au moins 0,020 \$/);
  });

  test('si un modèle au tarif inconnu a pris le relais, seuls les tokens sont affichés', async () => {
    const p = await pret();
    const essai = (type, model, n) => ({ type, model, input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, output_tokens: 100 });
    api.suite.push(flux([texte('A.')], { usage: { input_tokens: 2000, output_tokens: 100, iterations: [essai('message', 'claude-opus-5-6', 1000), essai('fallback_message', 'claude-modele-inconnu', 2000)] } }));
    await demander(p, 'Un');
    const cout = net(await reponses(p).locator('.ia-cost').textContent());
    assert.match(cout, /3 200 tokens/);
    assert.doesNotMatch(cout, /\$/);
  });

  test('une réponse coupée par la limite de longueur est signalée, et la suite reste possible', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, texte('Une longue rép'), outil('analyser_actif', { actif: 'NV' })], { stop: 'max_tokens' }), flux([texte('Suite.')]));
    await demander(p, 'Long');
    assert.match(await reponses(p).textContent(), /Une longue rép[\s\S]*coupée/);
    await demander(p, 'Continue');
    const m = api.journal[1].corps.messages;
    assert.deepEqual(m.map(x => x.role), ['user', 'assistant', 'user']);
    assert.equal(JSON.stringify(m).includes('tool_use'), false);
  });
});

describe('outils', () => {
  test('la boucle renvoie la réponse intacte et le résultat du calcul, puis affiche l’étape', async () => {
    const p = await pret();
    const appel = outil('analyser_actif', { actif: 'NVDA', periode: '1A' });
    api.suite.push(flux([PENSEE, appel], { stop: 'tool_use' }), flux([PENSEE, texte('Nvidia a bougé.')]));
    await demander(p, 'Analyse Nvidia sur 1 an');
    assert.equal(api.journal.length, 2);
    const [q, a, r] = api.journal[1].corps.messages;
    assert.deepEqual(q, api.journal[0].corps.messages[0]);
    assert.deepEqual(a, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: PENSEE.signature }, { type: 'tool_use', id: appel.id, name: appel.name, input: appel.input }] });
    assert.equal(r.role, 'user');
    assert.equal(r.content[0].tool_use_id, appel.id);
    assert.match(await reponses(p).locator('.ia-step').textContent(), /NVDA.*1A/);
    assert.match(await reponses(p).textContent(), /Nvidia a bougé\./);
  });

  test('deux appels du même tour reviennent dans un seul message', async () => {
    const p = await pret();
    const a = outil('analyser_actif', { actif: 'NVDA' }), b = outil('analyser_actif', { actif: 'AAPL' });
    api.suite.push(flux([a, b], { stop: 'tool_use' }), flux([texte('Fait.')]));
    await demander(p, 'Compare');
    const m = api.journal[1].corps.messages;
    assert.equal(m.length, 3);
    assert.deepEqual(m[2].content.map(x => [x.type, x.tool_use_id, JSON.parse(x.content).actif]), [['tool_result', a.id, 'NVDA'], ['tool_result', b.id, 'AAPL']]);
  });

  test('analyser_actif : performance, volatilité, drawdown, bêta', async () => {
    const p = await pret();
    const v = await appeler(p, 'analyser_actif', { actif: 'Nvidia', periode: '1A' });
    const r = COURS.NVDA, d = ilYA(r.t.at(-1), 12), k = rang(r.t, d);
    assert.deepEqual([v.actif, v.du, v.au], ['NVDA', iso(r.t[k]), iso(r.t.at(-1))]);
    proche(v.perf_pct, 100 * perfDe(r, d), .006, 'performance');
    proche(v.volatilite_ann_pct, 100 * volDe(r, d), .06, 'volatilité');
    proche(v.drawdown_max_pct, 100 * chute(r.c.slice(k)), .06, 'drawdown');
    const c = communs(r, COURS.SPX, d), x = c.slice(1).map((z, j) => Math.log(z[1] / c[j][1])), y = c.slice(1).map((z, j) => Math.log(z[2] / c[j][2])), mx = x.reduce((s, z) => s + z) / x.length, my = y.reduce((s, z) => s + z) / y.length;
    proche(v.beta, x.reduce((s, z, j) => s + (z - mx) * (y[j] - my), 0) / y.reduce((s, z) => s + (z - my) ** 2, 0), .006, 'bêta');
    assert.equal(v.reference, 'SPX');
  });

  test('analyser_actif : une date de fin passée ignore les cours suivants', async () => {
    const p = await pret();
    const v = await appeler(p, 'analyser_actif', { actif: 'SPX', debut: '2024-12-31', fin: '2025-06-30' });
    const r = COURS.SPX, a = rang(r.t, jour('2024-12-31')), b = rang(r.t, jour('2025-06-30'));
    assert.deepEqual([v.du, v.au], [iso(r.t[a]), iso(r.t[b])]);
    proche(v.perf_pct, 100 * (r.c[b] / r.c[a] - 1), .006, 'performance');
    proche(v.drawdown_max_pct, 100 * chute(r.c.slice(a, b + 1)), .06, 'drawdown');
    proche(v.plus_bas.cloture, Math.min(...r.c.slice(a, b + 1)), .01, 'plus bas');
  });

  test('comparer_actifs : un groupe entier, trié', async () => {
    const p = await pret();
    const v = await appeler(p, 'comparer_actifs', { actifs: ['Actions Europe'], periode: 'YTD', trier_par: 'perf' });
    const g = Object.values(COURS).filter(r => r.group === 'Actions Europe');
    assert.equal(v.actifs.length, g.length);
    const attendu = g.map(r => [r.id, perfDe(r, jour(new Date(r.t.at(-1) * JOUR).getUTCFullYear() - 1 + '-12-31'))]).sort((a, b) => b[1] - a[1]);
    assert.deepEqual(v.actifs.map(x => x.actif), attendu.map(x => x[0]));
    proche(v.actifs[0].perf_pct, 100 * attendu[0][1], .006, 'performance du premier');
  });

  test('comparer_actifs : portefeuille rebalancé chaque jour aux dates communes', async () => {
    const p = await pret();
    const v = await appeler(p, 'comparer_actifs', { actifs: ['SPX', 'GOLD'], periode: '3A', poids_pct: [60, 40] });
    const c = communs(COURS.SPX, COURS.GOLD, ilYA(AU, 36)), val = [1];
    for (let k = 1; k < c.length; k++) val.push(val[k - 1] * (1 + .6 * (c[k][1] / c[k - 1][1] - 1) + .4 * (c[k][2] / c[k - 1][2] - 1)));
    proche(v.portefeuille.perf_pct, 100 * (val.at(-1) - 1), .006, 'performance du portefeuille');
    proche(v.portefeuille.drawdown_max_pct, 100 * chute(val), .06, 'drawdown du portefeuille');
    assert.deepEqual(v.portefeuille.poids_pct, { SPX: 60, GOLD: 40 });
    assert.equal(v.correlations.matrice[0][1], v.correlations.matrice[1][0]);
    assert.ok((await appeler(p, 'comparer_actifs', { actifs: ['SPX', 'GOLD'], poids_pct: [60, 60] })).erreur.includes('100'));
    assert.ok((await appeler(p, 'comparer_actifs', { actifs: ['SPX', 'GOLD'], poids_pct: [100] })).erreur);
  });

  test('historique : série courte avec les vrais extrêmes, pour un actif, un taux et un indicateur', async () => {
    const p = await pret();
    const r = COURS.BTC, a = await appeler(p, 'historique', { serie: 'bitcoin', debut: iso(r.t[0]) });
    assert.ok(a.points.length <= 130 && a.points.length >= 40, `${a.points.length} points`);
    assert.deepEqual([a.points.at(-1)[0], a.max[0], a.min[0]], [iso(r.t.at(-1)), iso(r.t[r.c.indexOf(Math.max(...r.c))]), iso(r.t[r.c.indexOf(Math.min(...r.c))])]);
    const t = await appeler(p, 'historique', { serie: 'DGS10', debut: '2026-01-01', pas: 'mois' });
    proche(t.points.at(-1)[1], FRED.DGS10.v.at(-1), 1e-9, 'dernier taux 10 ans');
    assert.ok(t.points.length <= 13);
    const cpi = await appeler(p, 'historique', { serie: 'cpi' }), F = FRED.CPIAUCSL;
    const k = F.t.findLastIndex(x => F.t.includes(ilYA(x, 12))); // un mois peut manquer à la source (octobre 2025), et la variation avec lui
    assert.equal(cpi.points.at(-1)[0], iso(F.t[k]));
    proche(cpi.points.at(-1)[1], 100 * (F.v[k] / F.v[F.t.indexOf(ilYA(F.t[k], 12))] - 1), .006, 'inflation sur 1 an');
  });

  test('courbe_taux : la courbe à une date passée', async () => {
    const p = await pret();
    const v = await appeler(p, 'courbe_taux', { date: '2025-06-30' });
    const a = id => FRED[id].v[rang(FRED[id].t, jour('2025-06-30'))];
    assert.equal(v.taux_pct['10A'], a('DGS10'));
    assert.equal(v.taux_pct['3M'], a('DGS3MO'));
    proche(v.pente_10a_2a_pb, 100 * (a('DGS10') - a('DGS2')), .6, 'pente 10 ans − 2 ans');
  });

  test('pricer_option : cas d’école, grecques, vol implicite, et chargement dans le pricer', async () => {
    // S = K = 100, 1 an, r = 5 %, σ = 20 %, sans dividende : C = 10,4506, P = 5,5735, Δ = 0,6368, d1 = 0,35 (Hull).
    const p = await pret();
    const base = { actif: 'SPX', S: 100, K: 100, jours: 365, vol_pct: 20, r_pct: 5, q_pct: 0 };
    const c = await appeler(p, 'pricer_option', { ...base, type: 'call', prix_marche: 10.4506 });
    proche(c.prix, 10.4506, .001, 'call'); proche(c.delta, .6368, .0005, 'delta'); proche(c.d1, .35, .0005, 'd1');
    proche(c.vol_implicite_pct, 20, .02, 'vol implicite');
    proche(c.point_mort, 110.4506, .001, 'point mort');
    const q = await appeler(p, 'pricer_option', { ...base, type: 'put', afficher: true });
    proche(q.prix, 5.5735, .001, 'put');
    assert.deepEqual(await p.evaluate(() => [location.hash, document.querySelector('#o-K').value, document.querySelector('#o-days').value, document.querySelector('#op').textContent]), ['#opt-spx', '100', '365', '5,57']);
  });

  test('pricer_option : sans précision, à la monnaie avec la volatilité réalisée sur 3 mois', async () => {
    const p = await pret();
    const v = await appeler(p, 'pricer_option', { actif: 'AAPL', type: 'call', jours: 90 });
    const r = COURS.AAPL;
    assert.equal(v.S, r.c.at(-1));
    proche(v.vol_pct, 100 * volDe(r, ilYA(r.t.at(-1), 3)), .06, 'volatilité par défaut');
    assert.match(v.vol_source, /réalisée/);
    assert.ok(Math.abs(v.K / v.S - 1) < .03);
  });

  test('afficher_ecran change l’écran sans toucher à l’historique des commandes', async () => {
    const p = await pret({ hash: '#spx' });
    await commande(p, 'aapl');
    const v = await appeler(p, 'afficher_ecran', { commande: 'NVDA GR 6M' });
    assert.equal(v.ecran, 'Nvidia');
    assert.equal(await p.evaluate(() => location.hash), '#gr-nvda');
    await p.click('#cmd'); await p.keyboard.press('ArrowUp');
    assert.equal(await p.inputValue('#cmd'), 'aapl');
  });

  test('une demande invalide revient à Claude comme une erreur claire, sans bloquer', async () => {
    const p = await pret();
    for (const [nom, entree, motif] of [
      ['analyser_actif', {}, /actif/], ['analyser_actif', { actif: 'ZZZZ' }, /ZZZZ/], ['analyser_actif', { actif: 'NVDA', periode: '2A' }, /periode/],
      ['analyser_actif', { actif: 'NVDA', debut: '2026-13-45' }, /2026-13-45/], ['analyser_actif', { actif: 'NVDA', debut: '1999-01-01' }, /1999-01-01/], ['analyser_actif', { actif: 'NVDA', debut: '2026-06-01', fin: '2026-01-01' }, /fin/],
      ['analyser_actif', { actif: 'NVDA', period: '1A' }, /period/], ['analyser_actif', { actif: 'NVDA', periode: '5A', fin: '2024-06-28' }, /2021-11-22/], ['analyser_actif', { actif: 'NVDA', debut: '2027-01-01' }, /2027-01-01/],
      ['historique', { serie: 'inflation martienne' }, /inflation martienne/], ['courbe_taux', { date: '2001-01-01' }, /2001-01-01/], ['pricer_option', { actif: 'AAPL', type: 'call', K: -5 }, /K/], ['afficher_ecran', { commande: 'IA bonjour' }, /IA/],
      ['comparer_actifs', { actifs: 'SPX' }, /actifs/], ['afficher_ecran', { commande: 'BLABLA' }, /BLABLA/], ['pricer_option', { actif: 'AAPL', type: 'call', jours: 0 }, /jours/], ['outil_inventé', {}, /outil_inventé/],
    ]) {
      const v = await appeler(p, nom, entree);
      assert.match(v.erreur || '', motif, `${nom} ${JSON.stringify(entree)} → ${JSON.stringify(v).slice(0, 200)}`);
      assert.match(await reponses(p).last().textContent(), /Fait\./);
    }
  });

  test('les plus gros résultats tiennent dans la limite de claude.ai (32 Ko)', async () => {
    const p = await pret();
    for (const [nom, entree] of [['comparer_actifs', { actifs: ['tous'], periode: '3A', trier_par: 'sharpe' }], ['historique', { serie: 'BTC', periode: '3M' }], ['courbe_taux', {}]]) {
      const v = await appeler(p, nom, entree);
      assert.equal(v.erreur, undefined);
      const octets = Buffer.byteLength(JSON.stringify(JSON.stringify(v)));
      assert.ok(octets < 16000, `${nom} : ${octets} octets`);
    }
  });

  test('un appel d’outil illisible est redemandé, sans fin', async () => {
    const p = await pret();
    const casse = () => flux([{ ...outil('analyser_actif', {}), brut: '{"actif": oups}' }], { stop: 'tool_use' });
    api.suite.push(casse(), flux([texte('Bon.')]));
    await demander(p, 'Analyse');
    assert.match(await reponses(p).textContent(), /Bon\./);
    assert.deepEqual(api.journal[1].corps.messages, api.journal[0].corps.messages);
    api.journal.length = 0;
    api.suite.push(casse(), casse(), casse(), casse());
    await demander(p, 'Encore');
    assert.equal(api.journal.length, 3);
    assert.equal(await reponses(p).last().getByRole('button', { name: 'Réessayer' }).isVisible(), true);
  });

  test('un modèle qui demande toujours un outil est arrêté et doit conclure', async () => {
    const p = await pret();
    const sansFin = async (corps, r, cors) => { api.suite.push(sansFin); await (corps.tool_choice.type === 'none' ? flux([texte('Conclusion.')]) : flux([outil('courbe_taux', {})], { stop: 'tool_use' }))(corps, r, cors); };
    api.suite.push(sansFin);
    await demander(p, 'Boucle');
    assert.match(await reponses(p).textContent(), /Conclusion\./);
    assert.ok(api.journal.length <= 12, `${api.journal.length} requêtes`);
    assert.equal(api.journal.at(-1).corps.tool_choice.type, 'none');
  });
});

describe('conversation', () => {
  test('la question suivante prolonge l’historique sans le modifier', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, outil('courbe_taux', {})], { stop: 'tool_use' }), flux([PENSEE, texte('Pentue.')]), flux([texte('Oui.')]));
    await demander(p, 'La courbe ?');
    await commande(p, 'nvda');
    await demander(p, 'Sûr ?');
    const [a, b, c] = api.journal.map(x => x.corps);
    assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages);
    assert.deepEqual(c.messages.slice(0, b.messages.length), b.messages);
    assert.deepEqual(c.messages[b.messages.length].content, [{ type: 'thinking', thinking: '', signature: PENSEE.signature }, { type: 'text', text: 'Pentue.' }]);
    assert.equal(c.messages.length, b.messages.length + 2);
    assert.deepEqual([c.system, c.tools], [a.system, a.tools]);
  });

  test('après un rechargement, la conversation est là et Claude s’en souvient', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, texte('Réponse **une**.')]), flux([texte('Réponse deux.')]));
    await demander(p, 'Question une');
    await p.reload(); await p.waitForSelector('#list .row');
    assert.equal(await p.textContent('.ia-user'), 'Question une');
    assert.equal(await reponses(p).locator('strong').textContent(), 'une');
    await demander(p, 'Question deux');
    const m = api.journal[1].corps.messages;
    assert.deepEqual(m.map(x => x.role), ['user', 'assistant', 'user']);
    assert.match(JSON.stringify(m[1].content), /Réponse \*\*une\*\*\./);
  });

  test('« Nouvelle conversation » repart de zéro', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Un.')]), flux([texte('Deux.')]));
    await demander(p, 'Question une');
    await p.getByRole('button', { name: 'Nouvelle conversation' }).click();
    assert.equal(await reponses(p).count(), 0);
    await demander(p, 'Question deux');
    assert.equal(api.journal[1].corps.messages.length, 1);
    await p.reload(); await p.waitForSelector('#list .row');
    assert.deepEqual(await p.locator('.ia-user').allTextContents(), ['Question deux']);
  });

  test('« Arrêter » coupe la requête, garde le texte reçu, et la suite fonctionne', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE, texte('Un début de réponse')], { suspendre: true }), flux([texte('Suite.')]));
    await poser(p, 'Longue question');
    await reponses(p).getByText('Un début de réponse').waitFor();
    await arreter(p).click();
    await envoyer(p).waitFor();
    await pause(100);
    assert.equal(api.journal[0].coupee, true);
    assert.match(await reponses(p).textContent(), /Un début de réponse[\s\S]*[Ii]nterrompu/);
    await demander(p, 'Et ensuite ?');
    const m = api.journal[1].corps.messages;
    assert.deepEqual(m.map(x => x.role), ['user', 'assistant', 'user']);
    assert.match(JSON.stringify(m[1].content), /Un début de réponse/);
    assert.equal(JSON.stringify(m).includes('thinking'), false);
  });

  test('arrêter avant le premier mot ne laisse pas de question orpheline', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE], { suspendre: true }), flux([texte('Oui.')]));
    await poser(p, 'Première');
    await pause(150);
    await arreter(p).click();
    await envoyer(p).waitFor();
    await demander(p, 'Seconde');
    const m = api.journal[1].corps.messages;
    assert.equal(m.length, 1);
    assert.match(m[0].content, /Seconde$/);
  });

  test('une seule question à la fois', async () => {
    const p = await pret();
    api.suite.push(flux([texte('En cours')], { suspendre: true }));
    await poser(p, 'Une');
    await reponses(p).getByText('En cours').waitFor();
    await champ(p).fill('Deux'); await champ(p).press('Enter');
    await commande(p, 'ia trois');
    await pause(100);
    assert.equal(api.journal.length, 1);
    assert.equal(await champ(p).inputValue(), 'Deux');
  });

  test('après un changement de modèle en cours de réponse, les blocs périmés ne sont pas renvoyés', async () => {
    const p = await pret();
    const relais = { type: 'fallback', from: { model: 'claude-opus-5-6' }, to: { model: 'claude-opus-4-8' }, trigger: { type: 'refusal', category: null } };
    api.suite.push(flux([PENSEE, texte('Première partie, '), relais, texte('seconde partie.')]), flux([texte('Oui.')]));
    await demander(p, 'Un');
    assert.match(await reponses(p).textContent(), /Première partie, seconde partie\./);
    await demander(p, 'Deux');
    assert.deepEqual(api.journal[1].corps.messages[1].content.map(b => b.type), ['text', 'fallback', 'text']);
  });
});

describe('erreurs', () => {
  for (const [nom, suite, motif] of [
    ['401, clé refusée', [erreur(401, 'authentication_error', 'invalid x-api-key')], /clé/i],
    ['402, paiement', [erreur(402, 'billing_error', 'billing')], /crédit/i],
    ['403, accès', [erreur(403, 'permission_error', 'no')], /accès/i],
    ['404, modèle', [erreur(404, 'not_found_error', 'model')], /modèle/i],
    ['400, avec l’explication d’Anthropic', [erreur(400, 'invalid_request_error', 'Your credit balance is too low <b>x</b>')], /Your credit balance is too low <b>x<\/b>/],
    ['429, trop de requêtes', [1, 2, 3].map(() => erreur(429, 'rate_limit_error', 'slow down')), /trop de requêtes/i],
    ['429, plafond mensuel', [1, 2, 3].map(() => erreur(429, 'rate_limit_error', 'cap', { error_code: 'enforced_spend_limit_reached' })), /plafond/i],
    ['529, surcharge', [1, 2, 3].map(() => erreur(529, 'overloaded_error', 'Overloaded')), /surcharg|indisponible/i],
    ['réseau coupé', [1, 2, 3].map(coupure), /connexion/i],
  ]) test(nom + ' : message clair, puis « Réessayer » repart proprement', async () => {
    const p = await pret();
    api.suite.push(...suite);
    await demander(p, 'Question');
    const bot = reponses(p).last();
    assert.match(net(await bot.getByRole('alert').textContent()), motif);
    const n = api.journal.length;
    api.suite.push(flux([texte('Cette fois oui.')]));
    await bot.getByRole('button', { name: 'Réessayer' }).click();
    await reponses(p).getByText('Cette fois oui.').waitFor();
    assert.deepEqual(await p.locator('.ia-user').allTextContents(), ['Question']);
    assert.equal(await reponses(p).count(), 1);
    assert.equal(api.journal[n].corps.messages.length, 1);
  });

  test('une erreur au milieu de la réponse garde le texte reçu', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Le début')], { casse: 'overloaded_error' }));
    await demander(p, 'Question');
    assert.match(await reponses(p).textContent(), /Le début/);
    assert.equal(await reponses(p).getByRole('alert').isVisible(), true);
  });

  test('le réseau coupé au milieu de la réponse : texte gardé, rien n’est renvoyé sans demander', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Le début')], { coupe: true }));
    await demander(p, 'Question');
    assert.match(await reponses(p).textContent(), /Le début/);
    assert.match(await reponses(p).getByRole('alert').textContent(), /connexion/i);
    assert.equal(api.journal.length, 1);
  });

  test('une réponse vide est signalée et n’entre pas dans l’historique', async () => {
    const p = await pret();
    api.suite.push(flux([PENSEE]), flux([texte('Oui.')]));
    await demander(p, 'Première');
    assert.match(await reponses(p).getByRole('alert').textContent(), /vide/);
    await demander(p, 'Seconde');
    assert.equal(api.journal[1].corps.messages.length, 1);
  });

  test('un refus retire le texte partiel et n’entre pas dans l’historique', async () => {
    const p = await pret();
    api.suite.push(flux([texte('Bout retiré')], { stop: 'refusal', details: { type: 'refusal', category: 'cyber', explanation: null } }), flux([texte('Oui.')]));
    await demander(p, 'Question refusée');
    const t = await reponses(p).textContent();
    assert.match(t, /refus/i); assert.doesNotMatch(t, /Bout retiré/);
    assert.equal(await reponses(p).getByRole('button', { name: 'Réessayer' }).count(), 0); // la même question serait encore refusée
    await demander(p, 'Autre question');
    assert.equal(api.journal[1].corps.messages.length, 1);
    assert.equal(JSON.stringify(api.journal[1].corps.messages).includes('refusée'), false);
  });
});

describe('sur claude.ai', () => {
  const appels = p => p.evaluate(() => window.__appels);

  test('pas de clé à donner : la question passe par le compte du lecteur', async () => {
    const p = await ouvrir({ hash: '#nvda', claude: { suite: [[{ texte: 'Bonjour de **Claude**.' }], [{ texte: 'Encore.' }]] } });
    await ouvreur(p).click();
    assert.equal(await p.getByLabel('Clé API Anthropic').count(), 0);
    await demander(p, 'Explique');
    assert.equal(await reponses(p).locator('strong').textContent(), 'Claude');
    await demander(p, 'Encore');
    const [a, b] = await appels(p);
    assert.equal(a.cache, false);
    assert.equal(a.outils.length, 6);
    assert.ok(a.tours[0].content.includes(iso(AU)) && a.tours[0].content.includes('NVDA|'));
    assert.match(a.tours.at(-1).content, /Explique$/);
    assert.deepEqual(b.tours.slice(0, 2), a.tours);
    assert.deepEqual(b.tours[2], { role: 'assistant', content: 'Bonjour de **Claude**.' });
    assert.equal(api.journal.length, 0);
  });

  test('les calculs tournent dans la page et leurs erreurs reviennent à Claude', async () => {
    const p = await ouvrir({ claude: { suite: [[{ outil: 'analyser_actif', entree: { actif: 'SPX', periode: '1A' } }, { outil: 'analyser_actif', entree: { actif: 'ZZZZ' } }, { texte: 'Voilà.' }]] } });
    await ouvreur(p).click();
    await demander(p, 'Analyse');
    const [{ resultats: [ok, ko] }] = await appels(p), r = COURS.SPX;
    proche((typeof ok === 'string' ? JSON.parse(ok) : ok).perf_pct, 100 * perfDe(r, ilYA(r.t.at(-1), 12)), .006, 'performance');
    assert.match(ko, /^Error: .*ZZZZ/);
    assert.match(await reponses(p).locator('.ia-step').first().textContent(), /SPX/);
  });

  test('sans outils dans cette vue, l’assistant répond quand même', async () => {
    const p = await ouvrir({ claude: { sansOutils: true, suite: [[{ texte: 'Sans outil.' }]] } });
    await ouvreur(p).click();
    await demander(p, 'Question');
    assert.match(await reponses(p).textContent(), /Sans outil\./);
    assert.doesNotMatch((await appels(p))[0].tours[0].content, /outil|analyser_actif|afficher_ecran/);
  });

  test('une conversation trop longue perd ses plus vieux échanges, jamais les consignes', async () => {
    const long = c => [{ texte: c.repeat(130000), dUnBloc: true }];
    const p = await ouvrir({ claude: { suite: [long('a'), long('b'), [{ texte: 'Fin.' }]] } });
    await ouvreur(p).click();
    for (const q of ['Un', 'Deux', 'Trois']) await demander(p, q);
    const [un, , trois] = await appels(p);
    assert.equal(trois.tours[0].content, un.tours[0].content);
    assert.deepEqual(trois.tours.slice(1).map(t => t.content.slice(-5)), ['\n\nDeux', 'bbbbb', '\n\nTrois'].map(x => x.slice(-5)));
  });

  test('un calcul lancé après un début de texte laisse voir que Claude travaille encore', async () => {
    const p = await ouvrir({ claude: { suite: [[{ texte: 'Je regarde.' }, { outil: 'courbe_taux', entree: {} }, { suspendre: true }]] } });
    await ouvreur(p).click();
    await poser(p, 'La courbe ?');
    await reponses(p).getByText('Courbe des taux US').waitFor();
    await reponses(p).getByText('Je regarde.').waitFor();
    await reponses(p).getByText('Réflexion…').waitFor();
    await arreter(p).click();
  });

  test('« Arrêter » annule l’appel et garde le texte', async () => {
    const p = await ouvrir({ claude: { suite: [[{ texte: 'Un début' }, { suspendre: true }]] } });
    await ouvreur(p).click();
    await poser(p, 'Question');
    await reponses(p).getByText('Un début').waitFor();
    await arreter(p).click();
    await envoyer(p).waitFor();
    assert.equal((await appels(p))[0].annule, true);
    assert.match(await reponses(p).textContent(), /Un début[\s\S]*[Ii]nterrompu/);
  });

  test('Claude absent de cette vue : c’est dit, sans champ inutile', async () => {
    const p = await ouvrir({ claude: { absent: true } });
    await ouvreur(p).click();
    await panneau(p).getByText(/n’est pas disponible/).waitFor();
    assert.equal(await champ(p).isVisible(), false);
  });

  for (const code of ['sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed'])
    test(`échec définitif « ${code} » : l’assistant se dit indisponible et retire le champ`, async () => {
      const p = await ouvrir({ claude: { suite: [[{ erreur: code }]] } });
      await ouvreur(p).click();
      await poser(p, 'Question');
      await panneau(p).getByText(/n’est pas disponible/).waitFor();
      assert.equal(await champ(p).isVisible(), false);
    });

  // Un refus d'autorisation vaut pour toute la visite, et une question refusée le serait encore : pas de « Réessayer ».
  for (const [code, motif, reprise, extra] of [['not_granted', /autoris[\s\S]*recharge/i, false], ['rate_limited', /limite/i, true, { raison: 'usage_limit' }], ['session_expired', /connect/i, true], ['refused', /refus/i, false], ['prompt_too_large', /nouvelle conversation/i, false], ['upstream_error', /réessa/i, true], ['code_futur', /réessa/i, true]])
    test(`échec « ${code} » expliqué en français`, async () => {
      const p = await ouvrir({ claude: { suite: [[{ texte: 'Bout' }, { erreur: code, ...extra }]] } });
      await ouvreur(p).click();
      await poser(p, 'Question');
      const alerte = panneau(p).getByRole('alert');
      await alerte.waitFor();
      assert.match(await alerte.textContent(), motif);
      assert.doesNotMatch(await panneau(p).textContent(), /message technique/);
      assert.equal(await reponses(p).getByRole('button', { name: 'Réessayer' }).isVisible(), reprise);
      if (code === 'refused') assert.doesNotMatch(await reponses(p).textContent(), /Bout/);
    });
});
