'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const db = require('./src/db');
const cfg = require('./src/config');
const auth = require('./src/auth');
const engine = require('./src/engine');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Inisialisasi sektor NPC galaksi saat pertama kali berjalan
engine.seedNpcGalaxy();

// Proses misi armada secara berkala setiap 2 detik
setInterval(() => {
  try {
    engine.processMissions();
  } catch (err) {
    console.error('[Mission Tick Error]', err);
  }
}, 2000);

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 65536) {
        reject(new Error('Payload terlalu besar'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Format JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function formatPlanetPayload(planet, user) {
  const stats = engine.getPlanetStats(planet, user);
  const sys = db.prepare('SELECT id, name, coord_x, coord_y FROM systems WHERE id = ?').get(planet.system_id);
  const ships = engine.safeParse(planet.ships_json, {});
  const defenses = engine.safeParse(planet.defenses_json, {});
  const buildQueue = engine.safeParse(planet.build_queue_json, null);
  const shipQueue = engine.safeParse(planet.ship_queue_json, []);
  const defQueue = engine.safeParse(planet.defense_queue_json, []);

  // Hitung biaya upgrade bangunan saat ini
  const buildingInfo = {};
  for (const [id, def] of Object.entries(cfg.BUILDINGS)) {
    const lv = stats.buildings[id] || 0;
    const cost = cfg.getBuildingCost(id, lv);
    const timeSec = cfg.getBuildingTime(id, lv, stats.buildings.command_center || 0);
    let reqMet = true;
    if (def.req) {
      for (const [rk, rv] of Object.entries(def.req)) {
        if ((stats.buildings[rk] || 0) < rv) reqMet = false;
      }
    }
    buildingInfo[id] = { level: lv, nextCost: cost, buildTime: timeSec, reqMet };
  }

  return {
    id: planet.id,
    systemId: planet.system_id,
    systemName: sys ? sys.name : '',
    coords: sys ? `[${sys.coord_x}:${sys.coord_y}:${planet.slot}]` : '',
    slot: planet.slot,
    name: planet.name,
    planetType: planet.planet_type,
    planetTypeInfo: stats.pType,
    isHomeworld: !!planet.is_homeworld,
    metal: Math.floor(planet.metal),
    crystal: Math.floor(planet.crystal),
    deut: Math.floor(planet.deut),
    metalFloat: planet.metal,
    crystalFloat: planet.crystal,
    deutFloat: planet.deut,
    ratesPerHour: {
      metal: stats.metalPerHour,
      crystal: stats.crystalPerHour,
      deut: stats.deutPerHour,
    },
    storage: {
      metal: stats.capMetal,
      crystal: stats.capCrystal,
      deut: stats.capDeut,
      bunkerPct: Math.round(stats.bunkerPct * 100),
    },
    energy: {
      produced: stats.energyProd,
      consumed: stats.energyUse,
      efficiencyPct: Math.round(stats.efficiency * 100),
    },
    buildings: stats.buildings,
    buildingInfo,
    ships,
    defenses,
    buildQueue,
    shipQueue,
    defQueue,
    shieldUntil: planet.shield_until || 0,
  };
}

function buildStatePayload(userId, requestedPlanetId) {
  engine.processMissions();
  engine.tickAllUserPlanets(userId);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  const cmdInfo = cfg.computeLevelFromXp(user.xp);
  const research = engine.safeParse(user.research_json, {});
  const activeResearch = engine.safeParse(user.active_research_json, null);

  const mySystem = db.prepare('SELECT * FROM systems WHERE owner_id = ?').get(userId);
  const mySystemPlanets = mySystem
    ? db.prepare('SELECT * FROM planets WHERE system_id = ? ORDER BY slot ASC').all(mySystem.id)
    : [];

  const ownedPlanets = db.prepare('SELECT * FROM planets WHERE owner_id = ? ORDER BY is_homeworld DESC, id ASC').all(userId);
  let activePlanetRow = ownedPlanets.find(p => p.id === Number(requestedPlanetId)) || ownedPlanets[0];
  if (activePlanetRow) {
    activePlanetRow = engine.tickPlanet(activePlanetRow.id);
  }

  // Hitung max lab level di seluruh koloni
  let maxLab = 0;
  for (const p of ownedPlanets) {
    const b = engine.safeParse(p.buildings_json, {});
    if ((b.research_lab || 0) > maxLab) maxLab = b.research_lab || 0;
  }

  const researchInfo = {};
  for (const [id, rDef] of Object.entries(cfg.RESEARCHES)) {
    const lv = research[id] || 0;
    researchInfo[id] = {
      level: lv,
      nextCost: cfg.getResearchCost(id, lv),
      timeSec: cfg.getResearchTime(id, lv, maxLab),
      reqMet: maxLab >= (rDef.reqLab || 1),
    };
  }

  // Misi aktif (milik pemain & serangan masuk ke planet pemain)
  const ownedIds = ownedPlanets.map(p => p.id);
  const activeMissions = db.prepare(`
    SELECT m.*,
      op.name AS origin_name, os.coord_x AS ox, os.coord_y AS oy, op.slot AS oslot,
      tp.name AS target_name, ts.coord_x AS tx, ts.coord_y AS ty, tp.slot AS tslot,
      ou.username AS owner_name
    FROM missions m
    JOIN planets op ON op.id = m.origin_planet_id
    JOIN systems os ON os.id = op.system_id
    JOIN planets tp ON tp.id = m.target_planet_id
    JOIN systems ts ON ts.id = tp.system_id
    JOIN users ou ON ou.id = m.owner_id
    WHERE m.status != 'done' AND (m.owner_id = ? OR m.target_planet_id IN (${ownedIds.length ? ownedIds.map(() => '?').join(',') : '-1'}))
    ORDER BY m.arrive_time ASC
  `).all(userId, ...ownedIds);

  const formattedMissions = activeMissions.map(m => ({
    id: m.id,
    isMine: m.owner_id === userId,
    ownerName: m.owner_name,
    missionType: m.mission_type,
    status: m.status,
    origin: `${m.origin_name} [${m.ox}:${m.oy}:${m.oslot}]`,
    target: `${m.target_name} [${m.tx}:${m.ty}:${m.tslot}]`,
    ships: engine.safeParse(m.ships_json, {}),
    cargo: engine.safeParse(m.cargo_json, {}),
    departTime: m.depart_time,
    arriveTime: m.arrive_time,
    returnTime: m.return_time,
  }));

  const unreadReports = db.prepare('SELECT COUNT(*) AS c FROM reports WHERE user_id = ? AND is_read = 0').get(userId).c;
  const faction = user.faction_id
    ? db.prepare('SELECT * FROM factions WHERE id = ?').get(user.faction_id)
    : null;

  const activeCutoff = Date.now() - 10 * 60 * 1000;
  const onlinePlayers = db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_npc = 0 AND last_seen >= ?').get(activeCutoff).c;
  const totalPlayers = db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_npc = 0').get().c;

  // Ringkasan armada global milik pemain
  const totalFleetCounts = {};
  let totalShipCount = 0;
  for (const p of ownedPlanets) {
    const sh = engine.safeParse(p.ships_json, {});
    for (const [k, v] of Object.entries(sh)) {
      if (v > 0) {
        totalFleetCounts[k] = (totalFleetCounts[k] || 0) + v;
        totalShipCount += v;
      }
    }
  }

  return {
    serverTime: Date.now(),
    user: {
      id: user.id,
      username: user.username,
      xp: user.xp,
      level: cmdInfo.level,
      currentXp: cmdInfo.currentXp,
      nextXp: cmdInfo.nextXp,
      faction,
    },
    statsSummary: {
      onlinePlayers,
      totalPlayers,
      colonizedCount: ownedPlanets.length,
      totalShipCount,
      totalFleetCounts,
    },
    unreadReports,
    mySystem: mySystem ? {
      id: mySystem.id,
      name: mySystem.name,
      coordX: mySystem.coord_x,
      coordY: mySystem.coord_y,
      planets: mySystemPlanets.map(p => ({
        id: p.id,
        slot: p.slot,
        name: p.name,
        planetType: p.planet_type,
        ownerId: p.owner_id,
        isOwned: p.owner_id === userId,
        isHomeworld: !!p.is_homeworld,
        shieldUntil: p.shield_until || 0,
      })),
    } : null,
    ownedPlanets: ownedPlanets.map(p => {
      const sys = db.prepare('SELECT coord_x, coord_y FROM systems WHERE id = ?').get(p.system_id);
      return {
        id: p.id,
        name: p.name,
        slot: p.slot,
        coords: `[${sys.coord_x}:${sys.coord_y}:${p.slot}]`,
        planetType: p.planet_type,
        isHomeworld: !!p.is_homeworld,
      };
    }),
    activePlanet: activePlanetRow ? formatPlanetPayload(activePlanetRow, user) : null,
    research,
    researchInfo,
    activeResearch,
    maxLab,
    missions: formattedMissions,
  };
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, filePath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Tidak Ditemukan');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.txt': 'text/plain; charset=utf-8',
    '.ico': 'image/x-icon',
  };

  const cacheControl = filePath.startsWith('/img/') ? 'public, max-age=86400' : 'no-cache';
  res.writeHead(200, {
    'Content-Type': mimeTypes[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // Static files
    if (!pathname.startsWith('/api/')) {
      serveStatic(req, res, pathname);
      return;
    }

    // Public API endpoints
    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        PLANET_TYPES: cfg.PLANET_TYPES,
        BUILDINGS: cfg.BUILDINGS,
        RESEARCHES: cfg.RESEARCHES,
        SHIPS: cfg.SHIPS,
        DEFENSES: cfg.DEFENSES,
      });
    }

    if (req.method === 'POST' && pathname === '/api/register') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');

      if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username)) {
        return sendJson(res, 400, { error: 'Nama Komandan harus 3-20 karakter (huruf, angka, _ atau -).' });
      }
      if (password.length < 4 || password.length > 64) {
        return sendJson(res, 400, { error: 'Kata sandi minimal 4 karakter.' });
      }

      const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (exists) {
        return sendJson(res, 409, { error: 'Nama Komandan sudah dipakai pemain lain.' });
      }

      const now = Date.now();
      const hash = auth.hashPassword(password);
      const ins = db.prepare(`
        INSERT INTO users (username, password_hash, xp, research_json, is_npc, created_at, last_seen)
        VALUES (?, ?, 0, '{}', 0, ?, ?)
      `).run(username, hash, now, now);
      const userId = Number(ins.lastInsertRowid);

      engine.createSystemForUser(userId, username, false);

      // Laporan selamat datang
      db.prepare(`
        INSERT INTO reports (user_id, report_type, title, body_json, is_read, created_at)
        VALUES (?, 'system', 'Selamat Datang di AstraFront', ?, 0, ?)
      `).run(
        userId,
        JSON.stringify({
          message: 'Komandan baru aktif! Kamu telah diberikan 1 Sistem Bintang berisi 7 planet. Bangun ekonomimu, kolonisasi planet lain di sistemmu, riset teknologi, dan ciptakan armada tanpa batas. Tanpa P2W, tanpa Rank — main sesuai gayamu!'
        }),
        now
      );

      const token = auth.createSession(userId);
      const state = buildStatePayload(userId, null);
      return sendJson(res, 200, { ok: true, token, state }, {
        'Set-Cookie': `af_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`,
      });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');

      const user = db.prepare('SELECT * FROM users WHERE username = ? AND is_npc = 0').get(username);
      if (!user || !auth.verifyPassword(password, user.password_hash)) {
        return sendJson(res, 401, { error: 'Nama Komandan atau kata sandi salah.' });
      }

      const token = auth.createSession(user.id);
      const state = buildStatePayload(user.id, null);
      return sendJson(res, 200, { ok: true, token, state }, {
        'Set-Cookie': `af_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`,
      });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const sess = auth.getSessionUser(req);
      if (sess) auth.deleteSession(sess.token);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': 'af_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      });
    }

    // Authenticated API endpoints
    const sess = auth.getSessionUser(req);
    if (!sess) {
      return sendJson(res, 401, { error: 'Sesi tidak aktif. Silakan masuk terlebih dahulu.' });
    }
    const userId = sess.user.id;

    // GET /api/state
    if (req.method === 'GET' && pathname === '/api/state') {
      const pid = urlObj.searchParams.get('planetId');
      const state = buildStatePayload(userId, pid);
      return sendJson(res, 200, state);
    }

    // POST /api/planet/rename
    if (req.method === 'POST' && pathname === '/api/planet/rename') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const newName = String(body.name || '').trim().slice(0, 24);
      if (newName.length < 2) return sendJson(res, 400, { error: 'Nama planet minimal 2 karakter.' });

      const planet = db.prepare('SELECT * FROM planets WHERE id = ? AND owner_id = ?').get(planetId, userId);
      if (!planet) return sendJson(res, 404, { error: 'Planet tidak ditemukan.' });

      db.prepare('UPDATE planets SET name = ? WHERE id = ?').run(newName, planetId);
      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/build/start
    if (req.method === 'POST' && pathname === '/api/build/start') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const buildingId = String(body.buildingId || '');
      const bDef = cfg.BUILDINGS[buildingId];
      if (!bDef) return sendJson(res, 400, { error: 'Bangunan tidak valid.' });

      const planet = engine.tickPlanet(planetId);
      if (!planet || planet.owner_id !== userId) return sendJson(res, 404, { error: 'Planet bukan milikmu.' });
      if (planet.build_queue_json) return sendJson(res, 400, { error: 'Masih ada bangunan dalam antrean di planet ini.' });

      const buildings = engine.safeParse(planet.buildings_json, {});
      if (bDef.req) {
        for (const [rk, rv] of Object.entries(bDef.req)) {
          if ((buildings[rk] || 0) < rv) {
            return sendJson(res, 400, { error: `Butuh ${cfg.BUILDINGS[rk].name} Lv.${rv}.` });
          }
        }
      }

      const curLv = buildings[buildingId] || 0;
      const cost = cfg.getBuildingCost(buildingId, curLv);
      if (planet.metal < cost.metal || planet.crystal < cost.crystal || planet.deut < cost.deut) {
        return sendJson(res, 400, { error: 'Sumber daya tidak mencukupi.' });
      }

      const timeSec = cfg.getBuildingTime(buildingId, curLv, buildings.command_center || 0);
      const now = Date.now();
      const queue = {
        buildingId,
        targetLevel: curLv + 1,
        startedAt: now,
        finishAt: now + timeSec * 1000,
        cost,
        costTotal: cost.metal + cost.crystal + cost.deut,
      };

      db.prepare(`
        UPDATE planets SET metal = metal - ?, crystal = crystal - ?, deut = deut - ?, build_queue_json = ?
        WHERE id = ?
      `).run(cost.metal, cost.crystal, cost.deut, JSON.stringify(queue), planet.id);

      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/build/cancel
    if (req.method === 'POST' && pathname === '/api/build/cancel') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const planet = engine.tickPlanet(planetId);
      if (!planet || planet.owner_id !== userId) return sendJson(res, 404, { error: 'Planet bukan milikmu.' });

      const q = engine.safeParse(planet.build_queue_json, null);
      if (!q) return sendJson(res, 400, { error: 'Tidak ada konstruksi aktif.' });

      const refM = Math.floor((q.cost?.metal || 0) * 0.8);
      const refC = Math.floor((q.cost?.crystal || 0) * 0.8);
      const refD = Math.floor((q.cost?.deut || 0) * 0.8);

      db.prepare(`
        UPDATE planets SET metal = metal + ?, crystal = crystal + ?, deut = deut + ?, build_queue_json = NULL
        WHERE id = ?
      `).run(refM, refC, refD, planet.id);

      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/research/start
    if (req.method === 'POST' && pathname === '/api/research/start') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const researchId = String(body.researchId || '');
      const rDef = cfg.RESEARCHES[researchId];
      if (!rDef) return sendJson(res, 400, { error: 'Riset tidak valid.' });

      const user = engine.tickUserResearch(userId);
      if (user.active_research_json) return sendJson(res, 400, { error: 'Masih ada riset yang sedang berjalan.' });

      const planet = engine.tickPlanet(planetId);
      if (!planet || planet.owner_id !== userId) return sendJson(res, 404, { error: 'Planet bukan milikmu.' });

      const ownedPlanets = db.prepare('SELECT buildings_json FROM planets WHERE owner_id = ?').all(userId);
      let maxLab = 0;
      for (const p of ownedPlanets) {
        const b = engine.safeParse(p.buildings_json, {});
        if ((b.research_lab || 0) > maxLab) maxLab = b.research_lab || 0;
      }
      if (maxLab < (rDef.reqLab || 1)) {
        return sendJson(res, 400, { error: `Butuh Laboratorium Riset Lv.${rDef.reqLab || 1}.` });
      }

      const research = engine.safeParse(user.research_json, {});
      const curLv = research[researchId] || 0;
      const cost = cfg.getResearchCost(researchId, curLv);

      if (planet.metal < cost.metal || planet.crystal < cost.crystal || planet.deut < cost.deut) {
        return sendJson(res, 400, { error: 'Sumber daya di planet aktif tidak mencukupi.' });
      }

      const timeSec = cfg.getResearchTime(researchId, curLv, maxLab);
      const now = Date.now();
      const activeObj = {
        researchId,
        targetLevel: curLv + 1,
        startedAt: now,
        finishAt: now + timeSec * 1000,
        costTotal: cost.metal + cost.crystal + cost.deut,
      };

      db.prepare('UPDATE planets SET metal = metal - ?, crystal = crystal - ?, deut = deut - ? WHERE id = ?')
        .run(cost.metal, cost.crystal, cost.deut, planet.id);
      db.prepare('UPDATE users SET active_research_json = ? WHERE id = ?')
        .run(JSON.stringify(activeObj), userId);

      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/shipyard/build (tanpa batas jumlah armada!)
    if (req.method === 'POST' && pathname === '/api/shipyard/build') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const shipId = String(body.shipId || '');
      const qty = Math.floor(Number(body.qty) || 0);

      const sDef = cfg.SHIPS[shipId];
      if (!sDef) return sendJson(res, 400, { error: 'Jenis kapal tidak valid.' });
      if (qty < 1 || !Number.isFinite(qty) || qty > 100000000) {
        return sendJson(res, 400, { error: 'Jumlah unit harus minimal 1.' });
      }

      const planet = engine.tickPlanet(planetId);
      if (!planet || planet.owner_id !== userId) return sendJson(res, 404, { error: 'Planet bukan milikmu.' });

      const user = db.prepare('SELECT research_json FROM users WHERE id = ?').get(userId);
      const buildings = engine.safeParse(planet.buildings_json, {});
      const research = engine.safeParse(user.research_json, {});

      for (const [rk, rv] of Object.entries(sDef.req || {})) {
        if (cfg.BUILDINGS[rk]) {
          if ((buildings[rk] || 0) < rv) return sendJson(res, 400, { error: `Butuh ${cfg.BUILDINGS[rk].name} Lv.${rv}.` });
        } else if (cfg.RESEARCHES[rk]) {
          if ((research[rk] || 0) < rv) return sendJson(res, 400, { error: `Butuh Riset ${cfg.RESEARCHES[rk].name} Lv.${rv}.` });
        }
      }

      const totalM = sDef.cost.metal * qty;
      const totalC = sDef.cost.crystal * qty;
      const totalD = sDef.cost.deut * qty;

      if (planet.metal < totalM || planet.crystal < totalC || planet.deut < totalD) {
        return sendJson(res, 400, { error: 'Sumber daya tidak mencukupi untuk jumlah kapal tersebut.' });
      }

      const secPerUnit = cfg.getShipBuildTime(shipId, buildings.shipyard || 1);
      const shipQueue = engine.safeParse(planet.ship_queue_json, []);
      shipQueue.push({
        unitId: shipId,
        remaining: qty,
        total: qty,
        secPerUnit,
        startedAt: shipQueue.length === 0 ? Date.now() : 0,
      });

      db.prepare(`
        UPDATE planets SET metal = metal - ?, crystal = crystal - ?, deut = deut - ?, ship_queue_json = ?
        WHERE id = ?
      `).run(totalM, totalC, totalD, JSON.stringify(shipQueue), planet.id);

      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/defense/build (tanpa batas jumlah turret!)
    if (req.method === 'POST' && pathname === '/api/defense/build') {
      const body = await readJsonBody(req);
      const planetId = Number(body.planetId);
      const defId = String(body.defId || '');
      const qty = Math.floor(Number(body.qty) || 0);

      const dDef = cfg.DEFENSES[defId];
      if (!dDef) return sendJson(res, 400, { error: 'Pertahanan tidak valid.' });
      if (qty < 1 || !Number.isFinite(qty) || qty > 100000000) {
        return sendJson(res, 400, { error: 'Jumlah unit harus minimal 1.' });
      }

      const planet = engine.tickPlanet(planetId);
      if (!planet || planet.owner_id !== userId) return sendJson(res, 404, { error: 'Planet bukan milikmu.' });

      const buildings = engine.safeParse(planet.buildings_json, {});
      for (const [rk, rv] of Object.entries(dDef.req || {})) {
        if ((buildings[rk] || 0) < rv) return sendJson(res, 400, { error: `Butuh ${cfg.BUILDINGS[rk].name} Lv.${rv}.` });
      }

      const totalM = dDef.cost.metal * qty;
      const totalC = dDef.cost.crystal * qty;
      const totalD = dDef.cost.deut * qty;

      if (planet.metal < totalM || planet.crystal < totalC || planet.deut < totalD) {
        return sendJson(res, 400, { error: 'Sumber daya tidak mencukupi.' });
      }

      const secPerUnit = cfg.getDefenseBuildTime(defId, buildings.defense_grid || 1);
      const defQueue = engine.safeParse(planet.defense_queue_json, []);
      defQueue.push({
        unitId: defId,
        remaining: qty,
        total: qty,
        secPerUnit,
        startedAt: defQueue.length === 0 ? Date.now() : 0,
      });

      db.prepare(`
        UPDATE planets SET metal = metal - ?, crystal = crystal - ?, deut = deut - ?, defense_queue_json = ?
        WHERE id = ?
      `).run(totalM, totalC, totalD, JSON.stringify(defQueue), planet.id);

      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, planetId) });
    }

    // POST /api/fleet/send
    if (req.method === 'POST' && pathname === '/api/fleet/send') {
      const body = await readJsonBody(req);
      const originPlanetId = Number(body.originPlanetId);
      const targetPlanetId = Number(body.targetPlanetId);
      const missionType = String(body.missionType || '');
      const shipsReq = body.ships || {};
      const cargoReq = body.cargo || { metal: 0, crystal: 0, deut: 0 };

      if (!['attack', 'spy', 'colonize', 'transport', 'deploy'].includes(missionType)) {
        return sendJson(res, 400, { error: 'Jenis misi tidak valid.' });
      }
      if (originPlanetId === targetPlanetId) {
        return sendJson(res, 400, { error: 'Planet asal dan tujuan tidak boleh sama.' });
      }

      const origin = engine.tickPlanet(originPlanetId);
      if (!origin || origin.owner_id !== userId) {
        return sendJson(res, 404, { error: 'Planet asal bukan milikmu.' });
      }
      const target = db.prepare('SELECT * FROM planets WHERE id = ?').get(targetPlanetId);
      if (!target) return sendJson(res, 404, { error: 'Planet tujuan tidak ditemukan.' });

      const originSys = db.prepare('SELECT * FROM systems WHERE id = ?').get(origin.system_id);
      const targetSys = db.prepare('SELECT * FROM systems WHERE id = ?').get(target.system_id);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      const research = engine.safeParse(user.research_json, {});

      // Validasi kapal tersedia
      const stationed = engine.safeParse(origin.ships_json, {});
      const sending = {};
      let totalSending = 0;
      let totalCargoCap = 0;
      const cargoBonus = 1 + (research.cargo_tech || 0) * 0.10;

      for (const [id, rawQty] of Object.entries(shipsReq)) {
        const qty = Math.floor(Number(rawQty) || 0);
        if (qty <= 0) continue;
        if (!cfg.SHIPS[id]) return sendJson(res, 400, { error: `Kapal tidak dikenal: ${id}` });
        if ((stationed[id] || 0) < qty) {
          return sendJson(res, 400, { error: `Jumlah ${cfg.SHIPS[id].name} di planet tidak mencukupi.` });
        }
        sending[id] = qty;
        totalSending += qty;
        totalCargoCap += cfg.SHIPS[id].cargo * qty * cargoBonus;
      }

      if (totalSending <= 0) {
        return sendJson(res, 400, { error: 'Pilih minimal 1 kapal untuk dikirim.' });
      }

      // Validasi aturan tiap misi
      if (missionType === 'colonize') {
        if (targetSys.owner_id !== userId) {
          return sendJson(res, 400, { error: 'Kamu hanya bisa mengolonisasi planet kosong di dalam Sistem Bintang milikmu sendiri.' });
        }
        if (target.owner_id) {
          return sendJson(res, 400, { error: 'Planet ini sudah dikolonisasi.' });
        }
        if ((sending.colony_ship || 0) < 1) {
          return sendJson(res, 400, { error: 'Misi kolonisasi membutuhkan minimal 1 Kapal Koloni.' });
        }
      } else if (missionType === 'deploy') {
        if (target.owner_id !== userId) {
          return sendJson(res, 400, { error: 'Pindah armada hanya bisa ke planet milikmu sendiri.' });
        }
      } else if (missionType === 'transport') {
        if (!target.owner_id) {
          return sendJson(res, 400, { error: 'Tidak bisa mengirim sumber daya ke planet tak berpenghuni.' });
        }
      } else if (missionType === 'attack') {
        if (!target.owner_id) {
          return sendJson(res, 400, { error: 'Planet tujuan kosong, tidak ada target untuk diserang.' });
        }
        if (target.owner_id === userId) {
          return sendJson(res, 400, { error: 'Tidak bisa menyerang planet milikmu sendiri.' });
        }
        const targetOwner = db.prepare('SELECT * FROM users WHERE id = ?').get(target.owner_id);
        if (targetOwner && !targetOwner.is_npc && target.shield_until > Date.now()) {
          const leftMin = Math.ceil((target.shield_until - Date.now()) / 60000);
          return sendJson(res, 400, { error: `Planet target sedang dilindungi Perisai Pasca-Raid (${leftMin} menit lagi).` });
        }
        // Cek faksi sama (peringatan lembut: tidak bisa serang teman satu faksi)
        if (user.faction_id && targetOwner && targetOwner.faction_id === user.faction_id) {
          return sendJson(res, 400, { error: 'Tidak bisa menyerang sesama anggota Faksi.' });
        }
      } else if (missionType === 'spy') {
        if ((sending.recon_probe || 0) < 1) {
          return sendJson(res, 400, { error: 'Misi pengintaian membutuhkan minimal 1 Probe Pengintai.' });
        }
      }

      // Validasi kargo & bahan bakar Deuterium
      const cargo = {
        metal: Math.max(0, Math.floor(Number(cargoReq.metal) || 0)),
        crystal: Math.max(0, Math.floor(Number(cargoReq.crystal) || 0)),
        deut: Math.max(0, Math.floor(Number(cargoReq.deut) || 0)),
      };
      const fuelCost = engine.calculateFuelCost(originSys, targetSys, sending);

      if (cargo.metal + cargo.crystal + cargo.deut > Math.floor(totalCargoCap)) {
        return sendJson(res, 400, { error: `Muatan melebihi kapasitas kargo armada (${Math.floor(totalCargoCap)}).` });
      }
      if (origin.metal < cargo.metal || origin.crystal < cargo.crystal || origin.deut < cargo.deut + fuelCost) {
        return sendJson(res, 400, { error: `Sumber daya/Deuterium bahan bakar tidak cukup (Butuh ${fuelCost} Deuterium bahan bakar).` });
      }

      // Kurangi kapal & sumber daya dari planet asal
      for (const [id, qty] of Object.entries(sending)) {
        stationed[id] -= qty;
        if (stationed[id] <= 0) delete stationed[id];
      }

      // Gaya COC: menyerang pemain manusia lain mencabut Perisai Damai di planet asalmu
      let originShield = origin.shield_until;
      if (missionType === 'attack') {
        const targetOwner = db.prepare('SELECT is_npc FROM users WHERE id = ?').get(target.owner_id);
        if (targetOwner && !targetOwner.is_npc) {
          originShield = 0;
        }
      }

      db.prepare(`
        UPDATE planets SET ships_json = ?, metal = metal - ?, crystal = crystal - ?, deut = deut - ?, shield_until = ?
        WHERE id = ?
      `).run(JSON.stringify(stationed), cargo.metal, cargo.crystal, cargo.deut + fuelCost, originShield, origin.id);

      const flightSec = engine.calculateFlightSeconds(originSys, origin.slot, targetSys, target.slot, sending, research.hyperdrive || 0);
      const now = Date.now();
      const arriveTime = now + flightSec * 1000;
      const returnTime = (missionType === 'deploy' || missionType === 'colonize')
        ? arriveTime + flightSec * 1000 // dipakai jika kolonisasi gagal
        : arriveTime + flightSec * 1000;

      db.prepare(`
        INSERT INTO missions (owner_id, origin_planet_id, target_planet_id, mission_type, ships_json, cargo_json, depart_time, arrive_time, return_time, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'outbound')
      `).run(userId, origin.id, target.id, missionType, JSON.stringify(sending), JSON.stringify(cargo), now, arriveTime, returnTime);

      return sendJson(res, 200, {
        ok: true,
        flightSec,
        fuelCost,
        state: buildStatePayload(userId, originPlanetId),
      });
    }

    // POST /api/fleet/recall
    if (req.method === 'POST' && pathname === '/api/fleet/recall') {
      const body = await readJsonBody(req);
      const missionId = Number(body.missionId);
      const m = db.prepare("SELECT * FROM missions WHERE id = ? AND owner_id = ? AND status = 'outbound'").get(missionId, userId);
      if (!m) return sendJson(res, 404, { error: 'Misi tidak dapat ditarik kembali.' });

      const now = Date.now();
      const elapsed = Math.max(2000, now - m.depart_time);
      db.prepare("UPDATE missions SET status = 'returning', return_time = ? WHERE id = ?").run(now + elapsed, m.id);
      return sendJson(res, 200, { ok: true, state: buildStatePayload(userId, m.origin_planet_id) });
    }

    // GET /api/galaxy (Diurutkan berdasarkan koordinat sistem, TANPA RANK!)
    if (req.method === 'GET' && pathname === '/api/galaxy') {
      engine.processMissions();
      const systems = db.prepare(`
        SELECT s.id, s.name, s.coord_x, s.coord_y, s.is_npc,
               u.id AS owner_id, u.username AS owner_name, u.xp AS owner_xp, u.last_seen,
               f.tag AS faction_tag,
               (SELECT COUNT(*) FROM planets p WHERE p.system_id = s.id AND p.owner_id IS NOT NULL) AS colonized_planets
        FROM systems s
        JOIN users u ON u.id = s.owner_id
        LEFT JOIN factions f ON f.id = u.faction_id
        ORDER BY s.coord_x ASC, s.coord_y ASC
      `).all();

      const list = systems.map(s => ({
        id: s.id,
        name: s.name,
        coords: `[${s.coord_x}:${s.coord_y}]`,
        coordX: s.coord_x,
        coordY: s.coord_y,
        isNpc: !!s.is_npc,
        isMine: s.owner_id === userId,
        ownerName: s.owner_name,
        ownerLevel: cfg.computeLevelFromXp(s.owner_xp).level,
        factionTag: s.faction_tag || '',
        colonizedPlanets: s.colonized_planets,
        isOnline: !s.is_npc && (Date.now() - s.last_seen < 10 * 60 * 1000),
      }));
      return sendJson(res, 200, { systems: list });
    }

    // GET /api/system/:id
    if (req.method === 'GET' && pathname.startsWith('/api/system/')) {
      const sysId = Number(pathname.split('/').pop());
      const sys = db.prepare(`
        SELECT s.*, u.username AS owner_name, u.xp AS owner_xp, f.tag AS faction_tag
        FROM systems s
        JOIN users u ON u.id = s.owner_id
        LEFT JOIN factions f ON f.id = u.faction_id
        WHERE s.id = ?
      `).get(sysId);
      if (!sys) return sendJson(res, 404, { error: 'Sistem bintang tidak ditemukan.' });

      const planets = db.prepare('SELECT * FROM planets WHERE system_id = ? ORDER BY slot ASC').all(sys.id);
      return sendJson(res, 200, {
        system: {
          id: sys.id,
          name: sys.name,
          coords: `[${sys.coord_x}:${sys.coord_y}]`,
          isNpc: !!sys.is_npc,
          isMine: sys.owner_id === userId,
          ownerName: sys.owner_name,
          ownerLevel: cfg.computeLevelFromXp(sys.owner_xp).level,
          factionTag: sys.faction_tag || '',
        },
        planets: planets.map(p => {
          const pt = cfg.PLANET_TYPES.find(t => t.id === p.planet_type) || cfg.PLANET_TYPES[0];
          return {
            id: p.id,
            slot: p.slot,
            coords: `[${sys.coord_x}:${sys.coord_y}:${p.slot}]`,
            name: p.name,
            planetType: p.planet_type,
            planetTypeName: pt.name,
            planetDesc: pt.desc,
            mods: {
              metal: Math.round(pt.metalMod * 100),
              crystal: Math.round(pt.crystalMod * 100),
              deut: Math.round(pt.deutMod * 100),
              energy: Math.round(pt.energyMod * 100),
            },
            isOccupied: !!p.owner_id,
            isMine: p.owner_id === userId,
            isHomeworld: !!p.is_homeworld,
            hasShield: !sys.is_npc && p.shield_until > Date.now(),
            shieldUntil: p.shield_until || 0,
          };
        }),
      });
    }

    // GET /api/reports
    if (req.method === 'GET' && pathname === '/api/reports') {
      const rows = db.prepare(
        'SELECT * FROM reports WHERE user_id = ? ORDER BY created_at DESC LIMIT 50'
      ).all(userId);
      return sendJson(res, 200, {
        reports: rows.map(r => ({
          id: r.id,
          type: r.report_type,
          title: r.title,
          body: engine.safeParse(r.body_json, {}),
          isRead: !!r.is_read,
          createdAt: r.created_at,
        })),
      });
    }

    // POST /api/reports/read
    if (req.method === 'POST' && pathname === '/api/reports/read') {
      db.prepare('UPDATE reports SET is_read = 1 WHERE user_id = ?').run(userId);
      return sendJson(res, 200, { ok: true });
    }

    // GET /api/comms
    if (req.method === 'GET' && pathname === '/api/comms') {
      const reqChannel = urlObj.searchParams.get('channel') || 'global';
      const user = db.prepare('SELECT faction_id FROM users WHERE id = ?').get(userId);
      let channel = 'global';
      if (reqChannel === 'faction' && user.faction_id) {
        channel = `faction:${user.faction_id}`;
      }
      const rows = db.prepare(
        'SELECT id, username, faction_tag, content, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 40'
      ).all(channel);
      return sendJson(res, 200, { channel: reqChannel, messages: rows.reverse() });
    }

    // POST /api/comms
    if (req.method === 'POST' && pathname === '/api/comms') {
      const body = await readJsonBody(req);
      const content = String(body.content || '').trim().slice(0, 260);
      const reqChannel = String(body.channel || 'global');
      if (!content) return sendJson(res, 400, { error: 'Pesan tidak boleh kosong.' });

      const user = db.prepare(`
        SELECT u.username, u.faction_id, f.tag AS faction_tag
        FROM users u LEFT JOIN factions f ON f.id = u.faction_id
        WHERE u.id = ?
      `).get(userId);

      let channel = 'global';
      if (reqChannel === 'faction') {
        if (!user.faction_id) return sendJson(res, 400, { error: 'Kamu belum bergabung dalam Faksi.' });
        channel = `faction:${user.faction_id}`;
      }

      db.prepare(`
        INSERT INTO messages (user_id, username, faction_tag, channel, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(userId, user.username, user.faction_tag || '', channel, content, Date.now());

      const rows = db.prepare(
        'SELECT id, username, faction_tag, content, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 40'
      ).all(channel);
      return sendJson(res, 200, { ok: true, messages: rows.reverse() });
    }

    // Faksi / Aliansi (Tanpa Rank!)
    if (req.method === 'GET' && pathname === '/api/factions') {
      const factions = db.prepare(`
        SELECT f.id, f.tag, f.name, f.description, f.created_at,
               (SELECT COUNT(*) FROM users u WHERE u.faction_id = f.id) AS member_count
        FROM factions f
        ORDER BY f.id ASC
      `).all();

      const user = db.prepare('SELECT faction_id FROM users WHERE id = ?').get(userId);
      let members = [];
      if (user.faction_id) {
        members = db.prepare(
          'SELECT username, xp, last_seen FROM users WHERE faction_id = ? ORDER BY username ASC'
        ).all(user.faction_id).map(m => ({
          username: m.username,
          level: cfg.computeLevelFromXp(m.xp).level,
          isOnline: (Date.now() - m.last_seen) < 10 * 60 * 1000,
        }));
      }
      return sendJson(res, 200, { factions, myFactionId: user.faction_id, members });
    }

    if (req.method === 'POST' && pathname === '/api/factions/create') {
      const body = await readJsonBody(req);
      const tag = String(body.tag || '').trim().toUpperCase();
      const name = String(body.name || '').trim().slice(0, 32);
      const description = String(body.description || '').trim().slice(0, 140);

      if (!/^[A-Z0-9]{2,5}$/.test(tag)) return sendJson(res, 400, { error: 'Tag Faksi harus 2-5 huruf/angka.' });
      if (name.length < 3) return sendJson(res, 400, { error: 'Nama Faksi minimal 3 karakter.' });

      const user = db.prepare('SELECT faction_id FROM users WHERE id = ?').get(userId);
      if (user.faction_id) return sendJson(res, 400, { error: 'Keluar dari Faksi saat ini terlebih dahulu.' });

      const dup = db.prepare('SELECT id FROM factions WHERE tag = ?').get(tag);
      if (dup) return sendJson(res, 409, { error: 'Tag Faksi sudah digunakan.' });

      const ins = db.prepare(
        'INSERT INTO factions (tag, name, description, founder_id, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(tag, name, description, userId, Date.now());
      db.prepare('UPDATE users SET faction_id = ? WHERE id = ?').run(Number(ins.lastInsertRowid), userId);

      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/factions/join') {
      const body = await readJsonBody(req);
      const factionId = Number(body.factionId);
      const f = db.prepare('SELECT id FROM factions WHERE id = ?').get(factionId);
      if (!f) return sendJson(res, 404, { error: 'Faksi tidak ditemukan.' });
      db.prepare('UPDATE users SET faction_id = ? WHERE id = ?').run(factionId, userId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/factions/leave') {
      const user = db.prepare('SELECT faction_id FROM users WHERE id = ?').get(userId);
      if (user.faction_id) {
        const fid = user.faction_id;
        db.prepare('UPDATE users SET faction_id = NULL WHERE id = ?').run(userId);
        const rem = db.prepare('SELECT COUNT(*) AS c FROM users WHERE faction_id = ?').get(fid).c;
        if (rem === 0) {
          db.prepare('DELETE FROM factions WHERE id = ?').run(fid);
        }
      }
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' });
  } catch (err) {
    console.error('[Server Error]', err);
    sendJson(res, 500, { error: err.message || 'Kesalahan internal server.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`AstraFront server berjalan di http://0.0.0.0:${PORT}`);
});
