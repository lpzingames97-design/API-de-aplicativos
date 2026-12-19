'use strict';

/**
 * LojaApps API — API própria de loja de aplicativos.
 *
 * Sem dependências: roda com Node.js 18+ puro (`npm start`).
 * Os dados ficam em data/apps.json. Para produção com muitos usuários,
 * troque o arquivo por um banco de verdade (Supabase/Postgres) — a
 * estrutura das rotas continua a mesma.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'apps.json');
const MAX_BODY_BYTES = 256 * 1024;
const RATE_LIMIT = { max: 300, windowMs: 60 * 1000 };

// ---------------------------------------------------------------- banco ---

function loadDb() {
  const seedFile = path.join(__dirname, '..', 'data', 'apps.json');
  for (const file of [DATA_FILE, seedFile]) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.apps)) return parsed;
    } catch (_) {
      /* tenta o próximo arquivo */
    }
  }
  return { apps: [] };
}

let db = loadDb();

function saveDb() {
  const tmp = DATA_FILE + '.tmp';
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// -------------------------------------------------------------- utilidades ---

function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function findApp(idOrPackage) {
  const key = decodeURIComponent(idOrPackage || '').toLowerCase();
  return db.apps.find(
    (a) => a.id.toLowerCase() === key || a.packageName.toLowerCase() === key
  );
}

function publicApp(app) {
  return { ...app };
}

const EDITABLE_FIELDS = [
  'name', 'packageName', 'developer', 'category', 'shortDescription',
  'description', 'iconUrl', 'screenshots', 'apkUrl', 'versionName',
  'versionCode', 'sizeMb', 'featured',
];

function validateAppInput(input, { partial = false } = {}) {
  const errors = [];
  const required = ['name', 'packageName', 'category', 'apkUrl'];
  if (!partial) {
    for (const field of required) {
      if (!input[field] || String(input[field]).trim() === '') {
        errors.push(`Campo obrigatório faltando: ${field}`);
      }
    }
  }
  if (input.packageName && !/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(input.packageName)) {
    errors.push('packageName inválido. Exemplo válido: com.seunome.seuapp');
  }
  if (input.apkUrl && !/^https?:\/\//.test(input.apkUrl)) {
    errors.push('apkUrl precisa ser um link http(s) direto para o APK.');
  }
  if (input.versionCode !== undefined && (!Number.isInteger(input.versionCode) || input.versionCode < 1)) {
    errors.push('versionCode precisa ser um número inteiro a partir de 1.');
  }
  if (input.screenshots !== undefined && !Array.isArray(input.screenshots)) {
    errors.push('screenshots precisa ser uma lista de links.');
  }
  return errors;
}

function buildApp(input, existing) {
  const now = new Date().toISOString();
  const app = existing ? { ...existing } : {
    id: slugify(input.name),
    rating: 0,
    ratingCount: 0,
    downloads: 0,
    featured: false,
    isExample: false,
    createdAt: now,
  };
  for (const field of EDITABLE_FIELDS) {
    if (input[field] !== undefined) app[field] = input[field];
  }
  app.developer = app.developer || 'Desenvolvedor independente';
  app.shortDescription = app.shortDescription || '';
  app.description = app.description || app.shortDescription;
  app.iconUrl = app.iconUrl || '';
  app.screenshots = app.screenshots || [];
  app.versionName = app.versionName || '1.0.0';
  app.versionCode = app.versionCode || 1;
  app.sizeMb = app.sizeMb || 0;
  app.updatedAt = now;
  return app;
}

// --------------------------------------------------------------- respostas ---

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message, details) {
  sendJson(res, status, { ok: false, error: message, ...(details ? { details } : {}) });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Corpo da requisição grande demais.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('JSON inválido no corpo da requisição.'));
      }
    });
    req.on('error', reject);
  });
}

// -------------------------------------------------------------- segurança ---

const rateBuckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { count: 0, resetAt: now + RATE_LIMIT.windowMs };
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + RATE_LIMIT.windowMs;
  }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  return bucket.count > RATE_LIMIT.max;
}

function isAdmin(req) {
  if (!ADMIN_API_KEY) return false;
  const provided = req.headers['x-api-key'] || '';
  const a = Buffer.from(String(provided));
  const b = Buffer.from(ADMIN_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res) {
  if (!ADMIN_API_KEY) {
    sendError(res, 503, 'ADMIN_API_KEY não configurada no servidor. Defina a variável de ambiente para publicar aplicativos.');
    return false;
  }
  if (!isAdmin(req)) {
    sendError(res, 401, 'Chave de administrador inválida. Envie o cabeçalho x-api-key correto.');
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ rotas ---

function listApps(url) {
  const search = (url.searchParams.get('search') || '').toLowerCase().trim();
  const category = (url.searchParams.get('category') || '').toLowerCase().trim();
  const sort = url.searchParams.get('sort') || 'downloads';
  const page = Math.max(1, Number(url.searchParams.get('page') || 1));
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 20)));

  let apps = [...db.apps];
  if (category) apps = apps.filter((a) => a.category.toLowerCase() === category);
  if (search) {
    apps = apps.filter((a) =>
      [a.name, a.developer, a.category, a.shortDescription]
        .join(' ')
        .toLowerCase()
        .includes(search)
    );
  }
  const sorters = {
    downloads: (a, b) => b.downloads - a.downloads,
    rating: (a, b) => b.rating - a.rating,
    newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
    name: (a, b) => a.name.localeCompare(b.name, 'pt-BR'),
  };
  apps.sort(sorters[sort] || sorters.downloads);

  const total = apps.length;
  const start = (page - 1) * limit;
  return {
    ok: true,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    apps: apps.slice(start, start + limit).map(publicApp),
  };
}

const ROUTES_DOC = {
  nome: 'LojaApps API',
  versao: '1.0.0',
  descricao: 'API própria de loja de aplicativos.',
  rotas: [
    'GET    /api/health                  -> status da API',
    'GET    /api/apps                    -> lista (search, category, sort, page, limit)',
    'GET    /api/apps/featured           -> aplicativos em destaque',
    'GET    /api/apps/top                -> mais baixados',
    'GET    /api/categories              -> categorias com quantidade',
    'GET    /api/apps/:id                -> detalhes (id ou packageName)',
    'GET    /api/apps/:id/download       -> registra download e devolve o link do APK',
    'POST   /api/apps/:id/rate           -> avaliar { "stars": 5 }',
    'GET    /api/updates?package=...&versionCode=1 -> verificar atualização',
    'POST   /api/apps                    -> publicar app (admin, x-api-key)',
    'PUT    /api/apps/:id                -> editar app (admin, x-api-key)',
    'DELETE /api/apps/:id                -> apagar app (admin, x-api-key)',
  ],
};

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  if (method === 'OPTIONS') return sendJson(res, 204, {});

  const ip = req.socket.remoteAddress || 'desconhecido';
  if (rateLimited(ip)) {
    return sendError(res, 429, 'Muitas requisições. Aguarde um minuto e tente de novo.');
  }

  if (pathname === '/' && method === 'GET') return sendJson(res, 200, ROUTES_DOC);
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, status: 'online', apps: db.apps.length, hora: new Date().toISOString() });
  }

  if (pathname === '/api/categories' && method === 'GET') {
    const counts = new Map();
    for (const app of db.apps) counts.set(app.category, (counts.get(app.category) || 0) + 1);
    const categories = [...counts.entries()]
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total);
    return sendJson(res, 200, { ok: true, categories });
  }

  if (pathname === '/api/apps' && method === 'GET') {
    return sendJson(res, 200, listApps(url));
  }

  if (pathname === '/api/apps/featured' && method === 'GET') {
    const apps = db.apps.filter((a) => a.featured)
      .sort((a, b) => b.downloads - a.downloads)
      .map(publicApp);
    return sendJson(res, 200, { ok: true, total: apps.length, apps });
  }

  if (pathname === '/api/apps/top' && method === 'GET') {
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 10)));
    const apps = [...db.apps].sort((a, b) => b.downloads - a.downloads)
      .slice(0, limit).map(publicApp);
    return sendJson(res, 200, { ok: true, total: apps.length, apps });
  }

  if (pathname === '/api/updates' && method === 'GET') {
    const pkg = url.searchParams.get('package') || '';
    const installed = Number(url.searchParams.get('versionCode') || 0);
    const app = findApp(pkg);
    if (!app) return sendError(res, 404, 'Aplicativo não encontrado na loja.');
    const hasUpdate = app.versionCode > installed;
    return sendJson(res, 200, {
      ok: true,
      packageName: app.packageName,
      installedVersionCode: installed,
      latestVersionCode: app.versionCode,
      latestVersionName: app.versionName,
      hasUpdate,
      apkUrl: hasUpdate ? app.apkUrl : null,
    });
  }

  if (pathname === '/api/apps' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    const input = await readBody(req);
    const errors = validateAppInput(input);
    if (errors.length) return sendError(res, 400, 'Dados inválidos.', errors);
    if (findApp(input.packageName)) {
      return sendError(res, 409, 'Já existe um aplicativo com esse packageName. Use PUT para atualizar.');
    }
    const app = buildApp(input);
    if (db.apps.some((a) => a.id === app.id)) app.id = `${app.id}-${Date.now().toString(36)}`;
    db.apps.push(app);
    saveDb();
    return sendJson(res, 201, { ok: true, app: publicApp(app) });
  }

  const appMatch = pathname.match(/^\/api\/apps\/([^/]+)(\/download|\/rate)?$/);
  if (appMatch) {
    const [, id, action] = appMatch;
    const app = findApp(id);
    if (!app) return sendError(res, 404, 'Aplicativo não encontrado.');

    if (!action && method === 'GET') {
      return sendJson(res, 200, { ok: true, app: publicApp(app) });
    }

    if (action === '/download' && method === 'GET') {
      app.downloads += 1;
      saveDb();
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, { Location: app.apkUrl, 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
      return sendJson(res, 200, {
        ok: true,
        id: app.id,
        name: app.name,
        versionName: app.versionName,
        versionCode: app.versionCode,
        sizeMb: app.sizeMb,
        apkUrl: app.apkUrl,
        downloads: app.downloads,
      });
    }

    if (action === '/rate' && method === 'POST') {
      const input = await readBody(req);
      const stars = Number(input.stars);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        return sendError(res, 400, 'Envie { "stars": 1 a 5 }.');
      }
      const totalStars = app.rating * app.ratingCount + stars;
      app.ratingCount += 1;
      app.rating = Math.round((totalStars / app.ratingCount) * 10) / 10;
      saveDb();
      return sendJson(res, 200, { ok: true, id: app.id, rating: app.rating, ratingCount: app.ratingCount });
    }

    if (!action && method === 'PUT') {
      if (!requireAdmin(req, res)) return;
      const input = await readBody(req);
      const errors = validateAppInput(input, { partial: true });
      if (errors.length) return sendError(res, 400, 'Dados inválidos.', errors);
      if (input.packageName && input.packageName !== app.packageName && findApp(input.packageName)) {
        return sendError(res, 409, 'Outro aplicativo já usa esse packageName.');
      }
      const updated = buildApp(input, app);
      db.apps[db.apps.indexOf(app)] = updated;
      saveDb();
      return sendJson(res, 200, { ok: true, app: publicApp(updated) });
    }

    if (!action && method === 'DELETE') {
      if (!requireAdmin(req, res)) return;
      db.apps = db.apps.filter((a) => a !== app);
      saveDb();
      return sendJson(res, 200, { ok: true, apagado: app.id });
    }
  }

  return sendError(res, 404, 'Rota não encontrada. Veja a lista de rotas em GET /.');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendError(res, 400, err.message || 'Erro inesperado.');
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`LojaApps API online na porta ${PORT}`);
    console.log(`Catálogo com ${db.apps.length} aplicativos.`);
    if (!ADMIN_API_KEY) {
      console.log('Aviso: ADMIN_API_KEY não definida — publicar/editar/apagar está bloqueado.');
    }
  });
}

module.exports = { server };
