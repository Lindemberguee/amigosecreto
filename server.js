// Amigo Secreto - servidor sem dependências (apenas Node 16+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 7735;
const PARTICIPANTS_FILE = path.join(__dirname, 'participants.json');
const STATE_FILE = path.join(__dirname, 'state.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const readJSON = (f, fallback) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};

const participants = () => readJSON(PARTICIPANTS_FILE, []);

// Estado: { names, assignments: { quem: tirou }, codes: { quem: codigo }, revealed: [quem já sorteou], selfCodes: true }
// Cada pessoa cria o próprio código no primeiro acesso (codes[nome] só existe depois disso).
function newState(names) {
  const state = { names, assignments: makeAssignments(names), codes: {}, revealed: [], selfCodes: true };
  saveState(state);
  return state;
}

// A lista de nomes fica no state.json. O participants.json só é usado para criar o sorteio inicial.
function loadState() {
  let state = readJSON(STATE_FILE, null);
  if (!state || !Array.isArray(state.names)) return newState(participants());
  if (!state.selfCodes) {
    // Migra estado antigo (códigos gerados pelo servidor): mantém só o código de quem já sorteou
    state.codes = state.codes || {};
    for (const n of state.names) if (!state.revealed.includes(n)) delete state.codes[n];
    state.selfCodes = true;
    saveState(state);
  }
  return state;
}

// Senha do admin: variável ADMIN_PASSWORD, ou uma senha gerada e salva em admin-senha.txt
const ADMIN_FILE = path.join(__dirname, 'admin-senha.txt');
function adminPassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  try { return fs.readFileSync(ADMIN_FILE, 'utf8').trim(); } catch {}
  const pw = crypto.randomBytes(6).toString('base64url');
  fs.writeFileSync(ADMIN_FILE, pw + '\n');
  return pw;
}
const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const adminFails = { n: 0, until: 0 };

// Proteção contra tentativas em sequência: 5 erros bloqueiam o nome por 5 minutos
const fails = {};
const MAX_FAILS = 5, LOCK_MS = 5 * 60 * 1000;

const saveState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

// Embaralha e liga todos em um único ciclo: ninguém tira a si mesmo e nunca trava.
function makeAssignments(names) {
  const a = [...names];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  const map = {};
  a.forEach((n, i) => { map[n] = a[(i + 1) % a.length]; });
  return map;
}

const send = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
};

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/participants') {
    const s = loadState();
    return send(res, 200, s.names.map((n) => ({ name: n, drawn: s.revealed.includes(n), hasCode: !!s.codes[n] })));
  }

  if (req.method === 'POST' && req.url === '/api/draw') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      let name, code;
      try { ({ name, code } = JSON.parse(body)); } catch { return send(res, 400, { error: 'Pedido inválido' }); }
      const s = loadState();
      if (!s.names.includes(name)) return send(res, 404, { error: 'Participante não encontrado' });

      const f = fails[name] || (fails[name] = { n: 0, until: 0 });
      if (Date.now() < f.until) return send(res, 429, { error: 'Muitas tentativas. Tente de novo em alguns minutos.' });
      const given = String(code || '').trim();
      if (!s.codes[name]) {
        // Primeiro acesso: a pessoa define o próprio código (4 dígitos)
        if (!/^\d{4}$/.test(given)) return send(res, 400, { error: 'O código precisa ter 4 números.' });
        s.codes[name] = given;
        saveState(s);
      } else {
        const a = Buffer.from(given), b = Buffer.from(s.codes[name]);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          if (++f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + LOCK_MS; }
          return send(res, 403, { error: 'Código incorreto.' });
        }
      }
      f.n = 0;
      const alreadyDrawn = s.revealed.includes(name);
      if (!alreadyDrawn) { s.revealed.push(name); saveState(s); }
      send(res, 200, { friend: s.assignments[name], alreadyDrawn });
    });
    return;
  }

  // Admin: devolve apenas os códigos pessoais e quem já sorteou (nunca os resultados)
  if (req.method === 'POST' && req.url === '/api/admin/codes') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      let password, reset, add, resetAll, remove;
      try { ({ password, reset, add, resetAll, remove } = JSON.parse(body)); } catch { return send(res, 400, { error: 'Pedido inválido' }); }
      if (Date.now() < adminFails.until) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
      if (!safeEqual(password || '', adminPassword())) {
        if (++adminFails.n >= MAX_FAILS) { adminFails.n = 0; adminFails.until = Date.now() + LOCK_MS; }
        return send(res, 403, { error: 'Senha incorreta.' });
      }
      adminFails.n = 0;
      if (resetAll) {
        // Recomeça do zero: novo sorteio, sem códigos, ninguém "já sorteou"
        const current = readJSON(STATE_FILE, null);
        newState(current && current.names ? current.names : participants());
        for (const k of Object.keys(fails)) delete fails[k];
      }
      let s = loadState();
      if (add !== undefined) {
        const name = String(add).replace(/\s+/g, ' ').trim().toLocaleUpperCase('pt-BR');
        if (!name) return send(res, 400, { error: 'Digite um nome.' });
        if (s.names.some((n) => n.toLocaleUpperCase('pt-BR') === name)) return send(res, 400, { error: 'Esse nome já está na lista.' });
        // Encaixa a pessoa no ciclo, entre alguém que ainda NÃO viu o resultado e quem essa pessoa tirou.
        // Assim ninguém que já sorteou tem o resultado alterado.
        const free = s.names.filter((n) => !s.revealed.includes(n));
        if (!free.length) return send(res, 400, { error: 'Todos já sortearam. Para incluir alguém, use "Recomeçar tudo".' });
        const giver = free[crypto.randomInt(free.length)];
        s.assignments[name] = s.assignments[giver];
        s.assignments[giver] = name;
        s.names.push(name);
        s.names.sort((a, b) => a.localeCompare(b, 'pt-BR'));
        saveState(s);
      }
      if (remove !== undefined) {
        if (!s.names.includes(remove)) return send(res, 404, { error: 'Participante não encontrado.' });
        if (s.names.length <= 2) return send(res, 400, { error: 'É preciso ter pelo menos 2 participantes.' });
        // Tira a pessoa do ciclo: quem a tirava passa a tirar quem ela tirou.
        const giver = s.names.find((n) => s.assignments[n] === remove);
        if (s.revealed.includes(giver)) {
          return send(res, 400, { error: 'Quem tirou essa pessoa já sorteou e teria o resultado alterado. Use "Recomeçar tudo".' });
        }
        s.assignments[giver] = s.assignments[remove];
        delete s.assignments[remove];
        delete s.codes[remove];
        s.revealed = s.revealed.filter((n) => n !== remove);
        s.names = s.names.filter((n) => n !== remove);
        saveState(s);
        delete fails[remove];
      }
      if (reset && s.names.includes(reset)) {
        // Gera um novo código aleatório para quem esqueceu / teve o nome usado por outra pessoa
        s.codes[reset] = String(crypto.randomInt(10000)).padStart(4, '0');
        saveState(s);
        if (fails[reset]) fails[reset] = { n: 0, until: 0 };
      }
      send(res, 200, s.names.map((n) => ({ name: n, code: s.codes[n] || null, drawn: s.revealed.includes(n) })));
    });
    return;
  }

  // Arquivos estáticos
  const urlPath = req.url.split('?')[0];
  const file = urlPath === '/' ? '/index.html' : urlPath === '/admin' ? '/admin.html' : decodeURIComponent(urlPath);
  const full = path.join(PUBLIC_DIR, path.normalize(file));
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => {
  loadState();
  console.log(`Amigo Secreto rodando em http://localhost:${PORT}`);
  console.log(`Painel admin: http://localhost:${PORT}/admin  (senha em admin-senha.txt ou variável ADMIN_PASSWORD)`);
  adminPassword(); // garante que a senha exista
});
