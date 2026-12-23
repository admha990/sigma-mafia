const express = require('express');
const session = require('express-session');
const connectPgSimple = require('connect-pg-simple');
const { Pool } = require('pg');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const path = require('path');
const multer = require('multer');
const webauthnPromise = import('@simplewebauthn/server');
const webauthnConfig = {
  rpName: 'SIGMA MAFIA',
  rpID: process.env.WEBAUTHN_RP_ID || 'sigma-mafia-852r.onrender.com',
  origin: process.env.WEBAUTHN_ORIGIN || 'https://sigma-mafia-852r.onrender.com'
};


const app = express();
const PORT = process.env.PORT || 3000;

const profileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    cb(null, allowed.includes(file.mimetype));
  }
});

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});


async function initDB() {

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rounds (
      id SERIAL PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS players (
      id SERIAL PRIMARY KEY,
      round_id INTEGER NOT NULL REFERENCES rounds(id),
      name TEXT NOT NULL,
      is_mafia INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tokens (
      id SERIAL PRIMARY KEY,
      round_id INTEGER NOT NULL REFERENCES rounds(id),
      token TEXT NOT NULL UNIQUE,
      used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS votes (
      id SERIAL PRIMARY KEY,
      round_id INTEGER NOT NULL REFERENCES rounds(id),
      token_id INTEGER NOT NULL UNIQUE REFERENCES tokens(id),
      picks TEXT NOT NULL,
      correct INTEGER NOT NULL
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query("ALTER TABLE admins ADD COLUMN IF NOT EXISTS age INTEGER");
  await pool.query("ALTER TABLE admins ADD COLUMN IF NOT EXISTS photo_data BYTEA");
  await pool.query("ALTER TABLE admins ADD COLUMN IF NOT EXISTS photo_type TEXT");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_passkeys (
      id SERIAL PRIMARY KEY,
      admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BYTEA NOT NULL,
      counter BIGINT NOT NULL DEFAULT 0,
      transports TEXT[] NOT NULL DEFAULT '{}',
      device_type TEXT,
      backed_up BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query('ALTER TABLE rounds ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES admins(id)');
  const superEmail = (process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  const superName = (process.env.SUPER_ADMIN_NAME || 'المشرف الرئيسي').trim();
  const superPassword = process.env.SUPER_ADMIN_PASSWORD;

  if (!superEmail || !superPassword) {
    throw new Error('بيانات المشرف الرئيسي غير مكتملة في إعدادات البيئة');
  }

  const passwordHash = await bcrypt.hash(superPassword, 12);
  const superResult = await pool.query(
    `INSERT INTO admins (name,email,password_hash,role,status)
     VALUES ($1,$2,$3,'super','approved')
     ON CONFLICT (email) DO UPDATE SET
       password_hash=EXCLUDED.password_hash,
       role='super',
       status='approved'
     RETURNING id`,
    [superName, superEmail, passwordHash]
  );

  await pool.query(
    'UPDATE rounds SET owner_id=$1 WHERE owner_id IS NULL',
    [superResult.rows[0].id]
  );


  await pool.query("ALTER TABLE votes ADD COLUMN IF NOT EXISTS voter_name TEXT NOT NULL DEFAULT ''");
  await pool.query('ALTER TABLE tokens ADD COLUMN IF NOT EXISTS sent INTEGER NOT NULL DEFAULT 0');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS voting_token_batches (
      id SERIAL PRIMARY KEY,
      round_id INTEGER NOT NULL REFERENCES rounds(id),
      owner_id INTEGER NOT NULL REFERENCES admins(id),
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(
    'ALTER TABLE tokens ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES voting_token_batches(id)'
  );



  await pool.query(`
    CREATE TABLE IF NOT EXISTS mafia_games (
      id SERIAL PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES admins(id),
      player_count INTEGER NOT NULL,
      mafia_count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS mafia_game_players (
      id SERIAL PRIMARY KEY,
      game_id INTEGER NOT NULL REFERENCES mafia_games(id) ON DELETE CASCADE,
      player_number INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE,
      role_key TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      UNIQUE(game_id, player_number)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mafia_game_stock (
      game_id INTEGER PRIMARY KEY REFERENCES mafia_games(id) ON DELETE CASCADE,
      owner_id INTEGER NOT NULL REFERENCES admins(id),
      batch_code TEXT NOT NULL,
      stock_status TEXT NOT NULL DEFAULT 'ready'
        CHECK (stock_status IN ('ready', 'used')),
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS mafia_game_stock_owner_idx
      ON mafia_game_stock(owner_id, stock_status);
    CREATE INDEX IF NOT EXISTS mafia_game_stock_batch_idx
      ON mafia_game_stock(batch_code);
  `);

  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS room_token TEXT");
  await pool.query("ALTER TABLE mafia_game_players ADD COLUMN IF NOT EXISTS player_name TEXT");
  await pool.query("ALTER TABLE mafia_game_players ADD COLUMN IF NOT EXISTS drawn_at TIMESTAMP");
  await pool.query("ALTER TABLE mafia_game_players ADD COLUMN IF NOT EXISTS draw_token TEXT");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS mafia_games_room_token_unique ON mafia_games(room_token) WHERE room_token IS NOT NULL");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS mafia_game_unique_player_name ON mafia_game_players(game_id, LOWER(player_name)) WHERE player_name IS NOT NULL");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS mafia_game_draw_token_unique ON mafia_game_players(draw_token) WHERE draw_token IS NOT NULL");

  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS speaking_round INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS speaking_status TEXT NOT NULL DEFAULT 'waiting'");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS current_player_id INTEGER");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS turn_started_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS remaining_seconds INTEGER NOT NULL DEFAULT 30");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS silenced_player_id INTEGER");
  await pool.query("ALTER TABLE mafia_game_players ADD COLUMN IF NOT EXISTS is_eliminated BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS speaking_order JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE mafia_games ADD COLUMN IF NOT EXISTS speaking_index INTEGER NOT NULL DEFAULT 0");




  await pool.query(`
    CREATE TABLE IF NOT EXISTS pes_tournaments (
      id SERIAL PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES admins(id),
      title TEXT NOT NULL DEFAULT 'مسابقات بيس ٢١',
      player_count INTEGER NOT NULL CHECK (player_count IN (16,20)),
      status TEXT NOT NULL DEFAULT 'registration',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS pes_players (
      id SERIAL PRIMARY KEY,
      tournament_id INTEGER NOT NULL REFERENCES pes_tournaments(id) ON DELETE CASCADE,
      player_number INTEGER NOT NULL,
      player_name TEXT,
      group_number INTEGER,
      registered_at TIMESTAMP,
      UNIQUE(tournament_id, player_number)
    );

    CREATE TABLE IF NOT EXISTS pes_qr_tokens (
      id SERIAL PRIMARY KEY,
      tournament_id INTEGER NOT NULL REFERENCES pes_tournaments(id) ON DELETE CASCADE,
      player_id INTEGER NOT NULL UNIQUE REFERENCES pes_players(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      used BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS pes_matches (
      id SERIAL PRIMARY KEY,
      tournament_id INTEGER NOT NULL REFERENCES pes_tournaments(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      group_number INTEGER,
      home_player_id INTEGER REFERENCES pes_players(id),
      away_player_id INTEGER REFERENCES pes_players(id),
      home_score INTEGER,
      away_score INTEGER,
      home_penalties INTEGER,
      away_penalties INTEGER,
      winner_player_id INTEGER REFERENCES pes_players(id),
      status TEXT NOT NULL DEFAULT 'pending',
      match_order INTEGER NOT NULL DEFAULT 0
    );
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS pes_player_name_unique
    ON pes_players(tournament_id, LOWER(player_name))
    WHERE player_name IS NOT NULL;
  `);
}



app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.set("trust proxy", 1);
const PgSession = connectPgSimple(session);

app.use(session({
  store: new PgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: true
  }),
  secret: process.env.SESSION_SECRET || 'development-session-secret-change-me',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  }
}));

const admin = async (req, res, next) => {
  try {
    if (!req.session.adminId) return res.redirect('/admin/login');

    const result = await pool.query(
      'SELECT id,name,email,role,status FROM admins WHERE id=$1',
      [req.session.adminId]
    );

    const user = result.rows[0];
    if (!user || user.status !== 'approved') {
      req.session.destroy(() => {});
      return res.redirect('/admin/login');
    }

    req.admin = user;
    next();
  } catch (error) {
    next(error);
  }
};

const superAdmin = (req, res, next) =>
  req.admin && req.admin.role === 'super'
    ? next()
    : res.status(403).send('غير مصرح لك بالدخول.');

const currentRound = async (user = null) => {
  const result = user && user.role !== 'super'
    ? await pool.query(
        'SELECT * FROM rounds WHERE owner_id=$1 ORDER BY id DESC LIMIT 1',
        [user.id]
      )
    : await pool.query(
        'SELECT * FROM rounds ORDER BY id DESC LIMIT 1'
      );

  return result.rows[0] || null;
};

const escapeHtml = s => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
);

app.get('/', async (req, res) => {
  const r = await currentRound();
  res.render('home', { round: r });
});


app.get('/admin/login', (req, res) =>
  res.render('login', { error: null })
);

app.get('/admin/register', (req, res) =>
  res.render('register', { error: null, success: null })
);

app.post('/admin/register', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (name.length < 2 || name.length > 60 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 8 || password.length > 100) {
    return res.render('register', {
      error: 'تحقق من الاسم والبريد، وكلمة المرور يجب أن تكون 8 أحرف على الأقل.',
      success: null
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    await pool.query(
      'INSERT INTO admins(name,email,password_hash,role,status) VALUES($1,$2,$3,$4,$5)',
      [name, email, hash, 'admin', 'pending']
    );
    res.render('register', {
      error: null,
      success: 'تم إرسال طلبك. انتظر موافقة المشرف الرئيسي قبل تسجيل الدخول.'
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.render('register', {
        error: 'هذا البريد مسجل مسبقاً.',
        success: null
      });
    }
    throw error;
  }
});

app.post('/admin/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const result = await pool.query(
      'SELECT * FROM admins WHERE email=$1',
      [email]
    );
    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.render('login', { error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
    }

    if (user.status === 'pending') {
      return res.render('login', { error: 'طلبك قيد المراجعة، انتظر موافقة المشرف الرئيسي.' });
    }

    if (user.status !== 'approved') {
      return res.render('login', { error: 'لم تتم الموافقة على حسابك.' });
    }

    req.session.regenerate(error => {
      if (error) return next(error);
      req.session.adminId = user.id;
      res.redirect('/admin');
    });
  } catch (error) {
    next(error);
  }
});


app.get('/admin/approvals', admin, superAdmin, async (req, res) => {
  const result = await pool.query(
    "SELECT id,name,email,created_at FROM admins WHERE role='admin' AND status='pending' ORDER BY created_at"
  );
  res.render('approvals', { admins: result.rows });
});

app.post('/admin/approve/:id', admin, superAdmin, async (req, res) => {
  await pool.query(
    "UPDATE admins SET status='approved' WHERE id=$1 AND role='admin' AND status='pending'",
    [req.params.id]
  );
  res.redirect('/admin/approvals');
});

app.post('/admin/reject/:id', admin, superAdmin, async (req, res) => {
  await pool.query(
    "UPDATE admins SET status='rejected' WHERE id=$1 AND role='admin' AND status='pending'",
    [req.params.id]
  );
  res.redirect('/admin/approvals');
});

app.get('/admin/history', admin, superAdmin, async (req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT r.id, r.status, r.created_at,
             a.name AS admin_name,
             (SELECT COUNT(*)::int FROM players p WHERE p.round_id = r.id) AS player_count,
             (SELECT COUNT(*)::int FROM votes v WHERE v.round_id = r.id) AS vote_count
      FROM rounds r
      LEFT JOIN admins a ON a.id = r.owner_id
      ORDER BY r.id DESC
    `);
    res.render('history', { rounds: result.rows });
  } catch (error) {
    next(error);
  }
});


const mafiaRoleNames = {
  mafia_boss: 'شيخ المافيا',
  mafia_sniper: 'مافيا القناص',
  mafia_silencer: 'مافيا التسكيت',
  mafia_reserve: 'مافيا الاحتياط',
  righteous_boss: 'شيخ الصالحين',
  doctor: 'طبيب الصالحين',
  righteous_child: 'ولد صالح',
  citizen: 'مواطن صالح'
};

const mafiaRoleImages = {
  mafia_boss: 'mafia-boss.jpg',
  mafia_sniper: 'mafia-sniper.jpg',
  mafia_silencer: 'mafia-silencer.jpg',
  mafia_reserve: 'mafia-reserve.jpg',
  righteous_boss: 'righteous-sheikh.jpg',
  doctor: 'righteous-doctor.jpg',
  righteous_child: 'righteous-child.jpg',
  citizen: 'good-citizen.jpg'
};


async function advanceMafiaTurn(client, game) {
  const order = Array.isArray(game.speaking_order) ? game.speaking_order : [];
  let index = Number(game.speaking_index || 0);

  for (let nextIndex = index + 1; nextIndex < order.length; nextIndex++) {
    const playerId = Number(order[nextIndex]);
    const result = await client.query(
      'SELECT id, is_eliminated FROM mafia_game_players WHERE id=$1 AND game_id=$2',
      [playerId, game.id]
    );

    if (result.rows.length && !result.rows[0].is_eliminated) {
      await client.query(
        "UPDATE mafia_games SET current_player_id=$1, speaking_index=$2, turn_started_at=NOW(), remaining_seconds=30, speaking_status='running' WHERE id=$3",
        [playerId, nextIndex, game.id]
      );
      return true;
    }
  }

  await client.query(
    "UPDATE mafia_games SET current_player_id=NULL, turn_started_at=NULL, remaining_seconds=30, speaking_status='waiting', speaking_order='[]'::jsonb, speaking_index=0, silenced_player_id=NULL WHERE id=$1",
    [game.id]
  );
  return false;
}

async function syncMafiaTimer(client, game) {
  if (game.speaking_status !== 'running' || !game.turn_started_at) return game;

  const elapsed = Math.floor((Date.now() - new Date(game.turn_started_at).getTime()) / 1000);
  const remaining = Math.max(0, Number(game.remaining_seconds) - elapsed);

  if (remaining > 0) {
    return { ...game, remaining_seconds: remaining };
  }

  await advanceMafiaTurn(client, game);

  const updated = await client.query(
    'SELECT * FROM mafia_games WHERE id=$1',
    [game.id]
  );
  return updated.rows[0] || game;
}


app.get('/admin/mafia/stock', admin, async (req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT s.game_id, s.batch_code, s.stock_status, s.used_at,
             s.created_at, g.player_count, g.mafia_count, g.room_token
      FROM mafia_game_stock s
      JOIN mafia_games g ON g.id=s.game_id
      WHERE s.owner_id=$1
      ORDER BY s.created_at DESC, s.game_id DESC
    `, [req.admin.id]);

    res.render('mafia-stock', { games: result.rows });
  } catch (error) {
    next(error);
  }
});

app.post('/admin/mafia/stock/create', admin, async (req, res, next) => {
  const counts = [1, 2, 3, 4].map(i => Number(req.body['playerCount' + i]));
  if (counts.some(n => !Number.isInteger(n) || n < 10 || n > 15)) {
    return res.status(400).send('اختر عدد اللاعبين لكل لعبة بين 10 و15.');
  }

  const reserveSelected = req.body.reserve === 'yes';
  const mafiaCount = reserveSelected ? 4 : 3;
  const mandatoryRoles = [
    'mafia_boss', 'mafia_sniper', 'mafia_silencer',
    'righteous_boss', 'doctor', 'righteous_child'
  ];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batchCode = crypto.randomBytes(12).toString('hex');

    for (const playerCount of counts) {
      const roles = [...mandatoryRoles];
      if (reserveSelected) roles.push('mafia_reserve');
      while (roles.length < playerCount) roles.push('citizen');

      for (let i = roles.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [roles[i], roles[j]] = [roles[j], roles[i]];
      }

      const roomToken = crypto.randomBytes(24).toString('hex');
      const created = await client.query(
        `INSERT INTO mafia_games(owner_id,player_count,mafia_count,room_token)
         VALUES($1,$2,$3,$4) RETURNING id`,
        [req.admin.id, playerCount, mafiaCount, roomToken]
      );
      const gameId = created.rows[0].id;

      await client.query(
        `INSERT INTO mafia_game_stock(game_id,owner_id,batch_code)
         VALUES($1,$2,$3)`,
        [gameId, req.admin.id, batchCode]
      );

      for (let i = 0; i < playerCount; i++) {
        const token = crypto.randomBytes(24).toString('hex');
        await client.query(
          `INSERT INTO mafia_game_players(game_id,player_number,token,role_key)
           VALUES($1,$2,$3,$4)`,
          [gameId, i + 1, token, roles[i]]
        );
      }
    }

    await client.query('COMMIT');
    res.redirect('/admin/mafia/stock');
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});

app.get('/admin/mafia/stock/:gameId/print', admin, async (req, res, next) => {
  try {
    const gameResult = await pool.query(`
      SELECT g.* FROM mafia_games g
      JOIN mafia_game_stock s ON s.game_id=g.id
      WHERE g.id=$1 AND s.owner_id=$2
    `, [req.params.gameId, req.admin.id]);

    const game = gameResult.rows[0];
    if (!game) return res.status(404).send('اللعبة غير موجودة في مخزونك.');

    const players = await pool.query(
      'SELECT player_number, token FROM mafia_game_players WHERE game_id=$1 ORDER BY player_number',
      [game.id]
    );

    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const cards = [{
      number: 'الغرفة',
      token: 'سحب الأدوار الجماعي',
      qr: await QRCode.toDataURL(`${base}/mafia-room/${game.room_token}`, { width: 180, margin: 1 })
    }];

    for (const player of players.rows) {
      cards.push({
        number: player.player_number,
        token: player.token,
        qr: await QRCode.toDataURL(`${base}/mafia/${player.token}`, { width: 180, margin: 1 })
      });
    }

    const pages = [];
    for (let i = 0; i < cards.length; i += 30) {
      pages.push(cards.slice(i, i + 30));
    }

    res.render('game-qr-print', {
      title: 'بطاقات لعبة المافيا الجاهزة',
      subtitle: `اللعبة رقم #${game.id} — تشمل رمز الغرفة`,
      total: cards.length,
      pages
    });
  } catch (error) {
    next(error);
  }
});

app.get('/admin/mafia', admin, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id,player_count,mafia_count,status,room_token FROM mafia_games WHERE owner_id=$1 ORDER BY id DESC LIMIT 1',
      [req.admin.id]
    );
    const game = result.rows[0] || null;
    let qr = [];

    if (game) {
      const players = await pool.query(
        'SELECT player_number,token,sent,player_name,drawn_at FROM mafia_game_players WHERE game_id=$1 ORDER BY player_number',
        [game.id]
      );
      qr = players.rows;
    }

    const drawnCount = qr.filter(p => p.player_name).length;
    res.render('mafia', { game, qr, drawnCount, allDrawn: !!game && drawnCount === Number(game.player_count) });
  } catch (error) {
    next(error);
  }
});


app.get('/admin/mafia/print', admin, async (req, res, next) => {
  try {
    const gameResult = req.admin.role === 'super'
      ? await pool.query('SELECT * FROM mafia_games ORDER BY id DESC LIMIT 1')
      : await pool.query('SELECT * FROM mafia_games WHERE owner_id=$1 ORDER BY id DESC LIMIT 1', [req.admin.id]);

    const game = gameResult.rows[0];
    if (!game) return res.status(404).send('لا توجد لعبة مافيا.');

    const players = await pool.query(
      'SELECT player_number, token FROM mafia_game_players WHERE game_id=$1 ORDER BY player_number',
      [game.id]
    );

    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const cards = await Promise.all(players.rows.map(async player => {
      const url = `${base}/mafia/${player.token}`;
      return {
        number: player.player_number,
        token: player.token,
        qr: await QRCode.toDataURL(url, { width: 180, margin: 1 })
      };
    }));

    const pages = [];
    for (let i = 0; i < cards.length; i += 30) pages.push(cards.slice(i, i + 30));

    res.render('game-qr-print', {
      title: 'بطاقات لعبة المافيا',
      subtitle: `اللعبة رقم #${game.id}`,
      total: cards.length,
      pages
    });
  } catch (error) { next(error); }
});

app.post('/admin/mafia/create', admin, async (req, res, next) => {
  const playerCount = Number(req.body.playerCount);
  const reserveSelected = [].concat(req.body.roleKeys || []).includes('mafia_reserve');

  const mafiaCount = reserveSelected ? 4 : 3;

  if (!Number.isInteger(playerCount) || playerCount < 10 || playerCount > 15) {
    return res.status(400).send('عدد اللاعبين يجب أن يكون بين 10 و15.');
  }

  const mandatoryRoles = [
    'mafia_boss',
    'mafia_sniper',
    'mafia_silencer',
    'righteous_boss',
    'doctor',
    'righteous_child'
  ];

  const roles = [...mandatoryRoles];
  if (reserveSelected) roles.push('mafia_reserve');

  while (roles.length < playerCount) roles.push('citizen');

  for (let i = roles.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roomToken = crypto.randomBytes(24).toString('hex');
    const created = await client.query(
      'INSERT INTO mafia_games(owner_id,player_count,mafia_count,room_token) VALUES($1,$2,$3,$4) RETURNING id',
      [req.admin.id, playerCount, mafiaCount, roomToken]
    );

    const gameId = created.rows[0].id;

    for (let i = 0; i < playerCount; i++) {
      const token = crypto.randomBytes(24).toString('hex');
      await client.query(
        'INSERT INTO mafia_game_players(game_id,player_number,token,role_key) VALUES($1,$2,$3,$4)',
        [gameId, i + 1, token, roles[i]]
      );
    }

    await client.query('COMMIT');
    res.redirect('/admin/mafia');
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});


app.post('/admin/mafia/sent', admin, async (req, res) => {
  await pool.query(
    'UPDATE mafia_game_players SET sent=1 WHERE token=$1 AND game_id IN (SELECT id FROM mafia_games WHERE owner_id=$2)',
    [req.body.token, req.admin.id]
  );
  res.redirect('/admin/mafia');
});


app.post('/admin/passkeys/register-options', admin, async (req, res, next) => {
  try {
    const wa = await webauthnPromise;
    const existing = await pool.query(
      'SELECT credential_id, transports FROM admin_passkeys WHERE admin_id=$1',
      [req.admin.id]
    );

    const options = await wa.generateRegistrationOptions({
      rpName: webauthnConfig.rpName,
      rpID: webauthnConfig.rpID,
      userID: new TextEncoder().encode(String(req.admin.id)),
      userName: req.admin.email,
      userDisplayName: req.admin.name,
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required'
      },
      excludeCredentials: existing.rows.map(item => ({
        id: item.credential_id,
        transports: item.transports
      }))
    });

    req.session.passkeyRegisterChallenge = options.challenge;
    req.session.passkeyRegisterAdminId = req.admin.id;
    res.json(options);
  } catch (error) {
    next(error);
  }
});

app.post('/admin/passkeys/register-verify', admin, async (req, res, next) => {
  try {
    if (req.session.passkeyRegisterAdminId !== req.admin.id ||
        !req.session.passkeyRegisterChallenge) {
      return res.status(400).json({ error: 'انتهت صلاحية التسجيل. حاول مرة أخرى.' });
    }

    const wa = await webauthnPromise;
    const verification = await wa.verifyRegistrationResponse({
      response: req.body,
      expectedChallenge: req.session.passkeyRegisterChallenge,
      expectedOrigin: webauthnConfig.origin,
      expectedRPID: webauthnConfig.rpID,
      requireUserVerification: true
    });

    delete req.session.passkeyRegisterChallenge;
    delete req.session.passkeyRegisterAdminId;

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'تعذر التحقق من البصمة.' });
    }

    const credential = verification.registrationInfo.credential;

    await pool.query(
      'INSERT INTO admin_passkeys (admin_id,credential_id,public_key,counter,transports,device_type,backed_up) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (credential_id) DO NOTHING',
      [
        req.admin.id,
        credential.id,
        Buffer.from(credential.publicKey),
        credential.counter,
        credential.transports || [],
        verification.registrationInfo.credentialDeviceType || null,
        verification.registrationInfo.credentialBackedUp || false
      ]
    );

    res.json({ verified: true, message: 'تم تسجيل مفتاح الدخول بنجاح.' });
  } catch (error) {
    next(error);
  }
});

app.post('/admin/passkeys/login-options', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'أدخل البريد الإلكتروني أولاً.' });
    }

    const userResult = await pool.query(
      'SELECT id,status FROM admins WHERE email=$1',
      [email]
    );
    const user = userResult.rows[0];

    if (!user || user.status !== 'approved') {
      return res.status(400).json({ error: 'الحساب غير موجود أو غير موافق عليه.' });
    }

    const credentials = await pool.query(
      'SELECT credential_id,transports FROM admin_passkeys WHERE admin_id=$1',
      [user.id]
    );

    if (!credentials.rows.length) {
      return res.status(400).json({ error: 'لم يتم تسجيل مفتاح دخول لهذا الحساب.' });
    }

    const wa = await webauthnPromise;
    const options = await wa.generateAuthenticationOptions({
      rpID: webauthnConfig.rpID,
      userVerification: 'required',
      allowCredentials: credentials.rows.map(item => ({
        id: item.credential_id,
        transports: item.transports
      }))
    });

    req.session.passkeyLoginChallenge = options.challenge;
    req.session.passkeyLoginAdminId = user.id;
    res.json(options);
  } catch (error) {
    next(error);
  }
});

app.post('/admin/passkeys/login-verify', async (req, res, next) => {
  try {
    const adminId = req.session.passkeyLoginAdminId;
    const challenge = req.session.passkeyLoginChallenge;

    if (!adminId || !challenge) {
      return res.status(400).json({ error: 'انتهت صلاحية المحاولة. حاول مرة أخرى.' });
    }

    const result = await pool.query(
      'SELECT * FROM admin_passkeys WHERE admin_id=$1 AND credential_id=$2',
      [adminId, req.body.id]
    );
    const saved = result.rows[0];

    if (!saved) {
      return res.status(400).json({ error: 'مفتاح الدخول غير معروف لهذا الحساب.' });
    }

    const wa = await webauthnPromise;
    const verification = await wa.verifyAuthenticationResponse({
      response: req.body,
      expectedChallenge: challenge,
      expectedOrigin: webauthnConfig.origin,
      expectedRPID: webauthnConfig.rpID,
      credential: {
        id: saved.credential_id,
        publicKey: new Uint8Array(saved.public_key),
        counter: Number(saved.counter),
        transports: saved.transports
      },
      requireUserVerification: true
    });

    delete req.session.passkeyLoginChallenge;
    delete req.session.passkeyLoginAdminId;

    if (!verification.verified) {
      return res.status(401).json({ error: 'فشل التحقق من مفتاح الدخول.' });
    }

    const userResult = await pool.query(
      "SELECT id,status FROM admins WHERE id=$1",
      [adminId]
    );
    const user = userResult.rows[0];

    if (!user || user.status !== 'approved') {
      return res.status(403).json({ error: 'الحساب غير موافق عليه.' });
    }

    await pool.query(
      'UPDATE admin_passkeys SET counter=$1 WHERE id=$2',
      [verification.authenticationInfo.newCounter, saved.id]
    );

    req.session.regenerate(error => {
      if (error) return next(error);
      req.session.adminId = user.id;
      req.session.save(saveError => {
        if (saveError) return next(saveError);
        res.json({ verified: true, redirect: '/admin' });
      });
    });
  } catch (error) {
    next(error);
  }
});


app.get('/admin/profile', admin, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id,name,email,role,status,age,(photo_data IS NOT NULL) AS has_photo FROM admins WHERE id=$1',
      [req.admin.id]
    );
    res.render('profile', { admin: result.rows[0], error: null, success: null });
  } catch (error) { next(error); }
});

app.get('/admin/profile/photo', admin, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT photo_data,photo_type FROM admins WHERE id=$1',
      [req.admin.id]
    );
    const user = result.rows[0];
    if (!user || !user.photo_data) return res.sendStatus(404);
    res.set('Content-Type', user.photo_type);
    res.set('Cache-Control', 'private, no-store');
    res.send(user.photo_data);
  } catch (error) { next(error); }
});

app.post('/admin/profile', admin, profileUpload.single('photo'), async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const ageText = String(req.body.age || '').trim();
    const age = ageText === '' ? null : Number(ageText);

    if (name.length < 2 || name.length > 60 ||
        (age !== null && (!Number.isInteger(age) || age < 1 || age > 120))) {
      const result = await pool.query(
        'SELECT id,name,email,role,status,age,(photo_data IS NOT NULL) AS has_photo FROM admins WHERE id=$1',
        [req.admin.id]
      );
      return res.render('profile', {
        admin: result.rows[0],
        error: 'تأكد من الاسم، والعمر يجب أن يكون بين 1 و120 أو اتركه فارغاً.',
        success: null
      });
    }

    if (req.body.photoSelected === 'yes' && !req.file) {
      const result = await pool.query(
        'SELECT id,name,email,role,status,age,(photo_data IS NOT NULL) AS has_photo FROM admins WHERE id=$1',
        [req.admin.id]
      );
      return res.render('profile', {
        admin: result.rows[0],
        error: 'الصورة غير صالحة. استخدم JPG أو PNG أو WebP بحجم لا يتجاوز 2 ميغابايت.',
        success: null
      });
    }

    await pool.query(
      `UPDATE admins
       SET name=$1, age=$2,
           photo_data=COALESCE($3,photo_data),
           photo_type=COALESCE($4,photo_type)
       WHERE id=$5`,
      [name, age, req.file ? req.file.buffer : null,
       req.file ? req.file.mimetype : null, req.admin.id]
    );

    res.redirect('/admin/profile');
  } catch (error) { next(error); }
});

app.post('/admin/logout', admin, (req, res) =>
  req.session.destroy(() => res.redirect('/'))
);

app.get('/admin', admin, (req, res) => {
  res.render('admin-home', { admin: req.admin });
});

app.get('/admin/voting', admin, async (req, res) => {
  const r = await currentRound(req.admin);
  let players = [], tokens = [], stats = null, qr = [];

  if (r) {
    const p = await pool.query(
      'SELECT * FROM players WHERE round_id=$1 ORDER BY id', [r.id]
    );
    players = p.rows;

    const t = await pool.query(
      'SELECT * FROM tokens WHERE round_id=$1 ORDER BY id', [r.id]
    );
    tokens = t.rows;

    const v = await pool.query(
      'SELECT correct, COUNT(*)::int AS n FROM votes WHERE round_id=$1 GROUP BY correct',
      [r.id]
    );

    const total = await pool.query(
      'SELECT COUNT(*)::int AS n FROM votes WHERE round_id=$1', [r.id]
    );

    stats = { total: total.rows[0].n, full: 0, two: 0 };

    v.rows.forEach(vote => {
      if (vote.correct === 3) stats.full = vote.n;
      if (vote.correct === 2) stats.two = vote.n;
    });

    const base = (process.env.BASE_URL ||
      `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

    qr = await Promise.all(tokens.filter(t => !t.used && !t.sent).slice(0, 1).map(async t => ({
      token: t.token,
      used: t.used,
      data: await QRCode.toDataURL(
        `${base}/vote/${t.token}`, { width: 180, margin: 1 }
      )
    })));
  }

  res.render('admin', { round: r, players, tokens, qr, stats, admin: req.admin });
});


app.post('/admin/token-sent', admin, async (req, res) => {
  if (req.admin.role === 'super') {
    await pool.query(
      'UPDATE tokens SET sent=1 WHERE token=$1 AND used=0',
      [req.body.token]
    );
  } else {
    await pool.query(
      'UPDATE tokens SET sent=1 WHERE token=$1 AND used=0 AND round_id IN (SELECT id FROM rounds WHERE owner_id=$2)',
      [req.body.token, req.admin.id]
    );
  }
  res.redirect('/admin/voting');
});


app.post('/admin/voting/batches', admin, async (req, res, next) => {
  const client = await pool.connect();

  try {
    const r = await currentRound(req.admin);
    const count = Number(req.body.count);
    const allowed = [10, 20, 30, 50, 100];

    if (!r || r.status !== 'open' || !allowed.includes(count)) {
      return res.status(400).send('الجولة مغلقة أو عدد الأكواد غير صحيح.');
    }

    await client.query('BEGIN');

    const batch = await client.query(
      'INSERT INTO voting_token_batches(round_id, owner_id) VALUES($1, $2) RETURNING id',
      [r.id, req.admin.id]
    );

    const batchId = batch.rows[0].id;
    const values = Array.from(
      { length: count },
      () => crypto.randomBytes(12).toString('hex')
    );

    await client.query(
      'INSERT INTO tokens(round_id, token, batch_id) SELECT $1, u.token, $3 FROM unnest($2::text[]) AS u(token)',
      [r.id, values, batchId]
    );

    await client.query('COMMIT');
    return res.redirect('/admin/voting/print/' + batchId);
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});

app.get('/admin/voting/print/:batchId', admin, async (req, res, next) => {
  try {
    const batchId = Number(req.params.batchId);

    if (!Number.isInteger(batchId) || batchId < 1) {
      return res.status(404).send('الدفعة غير موجودة.');
    }

    const params = [batchId];
    let ownerFilter = '';

    if (req.admin.role !== 'super') {
      params.push(req.admin.id);
      ownerFilter = ' AND b.owner_id=$2';
    }

    const result = await pool.query(`
      SELECT b.id AS batch_id, b.round_id, t.token
      FROM voting_token_batches b
      JOIN tokens t ON t.batch_id=b.id
      WHERE b.id=$1 ${ownerFilter}
      ORDER BY t.id
    `, params);

    if (!result.rows.length) {
      return res.status(404).send('الدفعة غير موجودة أو لا تحتوي على أكواد.');
    }

    const base = (process.env.BASE_URL ||
      `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

    const cards = await Promise.all(result.rows.map(async (t, i) => ({
      number: i + 1,
      token: t.token,
      qr: await QRCode.toDataURL(
        `${base}/vote/${t.token}`,
        { width: 300, margin: 2, errorCorrectionLevel: 'M' }
      )
    })));

    const pages = [];
    for (let i = 0; i < cards.length; i += 30) {
      pages.push(cards.slice(i, i + 30));
    }

    res.render('voting-print', {
      pages,
      batchId,
      roundId: result.rows[0].round_id,
      total: cards.length
    });
  } catch (error) {
    next(error);
  }
});


app.post('/admin/round', admin, async (req, res) => {
  const names = (req.body.names || '').split('\n')
    .map(x => x.trim()).filter(Boolean);


  const tokenCount = Math.max(
    1, Math.min(5000, Number(req.body.tokenCount) || 500)
  );

  if (names.length < 8 || names.length > 16 ||
      new Set(names.map(x => x.toLowerCase())).size !== names.length) {
    return res.status(400).send(
      'يجب إدخال 8 إلى 16 اسماً مختلفاً. ارجع للوحة الإدارة.'
    );
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    await client.query(
      "UPDATE rounds SET status='closed' WHERE status='open'"
    );

    const info = await client.query(
      "INSERT INTO rounds(status,owner_id) VALUES ('open',$1) RETURNING id",
      [req.admin.id]
    );

    const id = info.rows[0].id;

    for (let i = 0; i < names.length; i++) {
      await client.query(
        'INSERT INTO players(round_id,name,is_mafia) VALUES ($1,$2,$3)',
        [id, names[i], 0]
      );
    }

    const tokenValues = Array.from(
      { length: tokenCount },
      () => crypto.randomBytes(18).toString('hex')
    );

    await client.query(
      'INSERT INTO tokens(round_id,token) SELECT $1, unnest($2::text[])',
      [id, tokenValues]
    );

    await client.query('COMMIT');
    res.redirect('/admin/voting');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

app.post('/admin/close', admin, async (req, res, next) => {
  try {
    const r = await currentRound(req.admin);
    if (!r) return res.status(404).send('لا توجد جولة حالية.');
    if (r.status !== 'open') return res.redirect('/admin/voting');

    const result = await pool.query(
      "UPDATE rounds SET status='closed' WHERE id=$1 AND status='open' RETURNING id",
      [r.id]
    );

    if (!result.rowCount) {
      return res.status(409).send('تعذر إغلاق التصويت. حدّث الصفحة وحاول مرة أخرى.');
    }

    return res.redirect('/admin/voting');
  } catch (error) {
    next(error);
  }
});

app.post('/admin/reveal', admin, async (req, res, next) => {
  const r = await currentRound(req.admin);
  if (!r || r.status !== 'closed') return res.redirect('/admin/voting');

  const selectedIds = [].concat(req.body.mafiaIds || [])
    .map(x => Number(x));

  if (selectedIds.length !== 3 ||
      new Set(selectedIds).size !== 3 ||
      selectedIds.some(x => !Number.isInteger(x) || x <= 0)) {
    return res.status(400).send('اختَر ثلاثة لاعبين مختلفين من القائمة.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const p = await client.query(
      'SELECT id FROM players WHERE round_id=$1 ORDER BY id',
      [r.id]
    );

    if (p.rows.length < 8 || p.rows.length > 16 ||
        selectedIds.some(id => !p.rows.some(player => player.id === id))) {
      throw new Error('اختيارات المافيا غير صحيحة.');
    }

    const mafiaIds = selectedIds;

    await client.query(
      'UPDATE players SET is_mafia=0 WHERE round_id=$1',
      [r.id]
    );

    await client.query(
      'UPDATE players SET is_mafia=1 WHERE round_id=$1 AND id=ANY($2::int[])',
      [r.id, mafiaIds]
    );

    const votes = await client.query(
      'SELECT id,picks FROM votes WHERE round_id=$1',
      [r.id]
    );

    const mafiaSet = new Set(mafiaIds);

    for (const vote of votes.rows) {
      const picks = JSON.parse(vote.picks);
      const correct = picks.filter(id => mafiaSet.has(Number(id))).length;
      await client.query(
        'UPDATE votes SET correct=$1 WHERE id=$2',
        [correct, vote.id]
      );
    }

    await client.query(
      "UPDATE rounds SET status='revealed' WHERE id=$1",
      [r.id]
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client.release();
  }

  return res.redirect('/results');
});


app.get('/admin/pes21', admin, async (req, res, next) => {
  try {
    const result = req.admin.role === 'super'
      ? await pool.query('SELECT * FROM pes_tournaments ORDER BY id DESC LIMIT 1')
      : await pool.query('SELECT * FROM pes_tournaments WHERE owner_id=$1 ORDER BY id DESC LIMIT 1', [req.admin.id]);

    const tournament = result.rows[0] || null;
    let qr = [];
    let registeredCount = 0;
    let groups = [];
    let groupMatches = [];
    let knockoutMatches = [];

    if (tournament) {
      const players = await pool.query(
        'SELECT p.id,p.player_number,p.player_name,q.token,p.group_number FROM pes_players p JOIN pes_qr_tokens q ON q.player_id=p.id WHERE p.tournament_id=$1 ORDER BY p.player_number',
        [tournament.id]
      );
      registeredCount = players.rows.filter(p => p.player_name).length;
      const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      qr = await Promise.all(players.rows.map(async p => ({
        ...p,
        register_url: p.player_name ? null : `${base}/pes21/register/${p.token}`,
        qr_data: p.player_name ? null : await QRCode.toDataURL(`${base}/pes21/register/${p.token}`, { width: 180, margin: 1 })
      })));

      groups = [1, 2, 3, 4].map(number => ({
        number,
        players: players.rows.filter(p => Number(p.group_number) === number)
      }));

      const matches = await pool.query(
        `SELECT m.*, h.player_name AS home_name, a.player_name AS away_name
         FROM pes_matches m
         JOIN pes_players h ON h.id=m.home_player_id
         JOIN pes_players a ON a.id=m.away_player_id
         WHERE m.tournament_id=$1
         ORDER BY CASE WHEN m.stage='group' THEN 0 ELSE 1 END,
                  m.group_number NULLS LAST, m.match_order`,
        [tournament.id]
      );
      groupMatches = matches.rows.filter(m => m.stage === 'group');
      knockoutMatches = matches.rows.filter(m => m.stage !== 'group');

      groups = groups.map(group => {
        const table = group.players.map(player => ({
          ...player,
          played: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          goalsFor: 0,
          goalsAgainst: 0,
          goalDifference: 0,
          points: 0
        }));

        for (const match of groupMatches.filter(m =>
          Number(m.group_number) === group.number && m.status === 'completed'
        )) {
          const home = table.find(p => Number(p.id) === Number(match.home_player_id));
          const away = table.find(p => Number(p.id) === Number(match.away_player_id));
          if (!home || !away) continue;

          const hs = Number(match.home_score);
          const as = Number(match.away_score);

          home.played++;
          away.played++;
          home.goalsFor += hs;
          home.goalsAgainst += as;
          away.goalsFor += as;
          away.goalsAgainst += hs;

          if (hs > as) {
            home.wins++;
            away.losses++;
            home.points += 3;
          } else if (hs < as) {
            away.wins++;
            home.losses++;
            away.points += 3;
          } else {
            home.draws++;
            away.draws++;
            home.points++;
            away.points++;
          }
        }

        table.forEach(p => {
          p.goalDifference = p.goalsFor - p.goalsAgainst;
        });

        table.sort((a, b) =>
          b.points - a.points ||
          b.goalDifference - a.goalDifference ||
          b.goalsFor - a.goalsFor ||
          a.player_name.localeCompare(b.player_name, 'ar')
        );

        return { ...group, standings: table };
      });
    }

    res.render('pes21', { tournament, qr, registeredCount, groups, groupMatches, knockoutMatches, admin: req.admin });
  } catch (error) { next(error); }
});


app.get('/admin/pes21/:id/print', admin, async (req, res, next) => {
  try {
    const tournamentResult = req.admin.role === 'super'
      ? await pool.query('SELECT * FROM pes_tournaments WHERE id=$1', [req.params.id])
      : await pool.query('SELECT * FROM pes_tournaments WHERE id=$1 AND owner_id=$2', [req.params.id, req.admin.id]);

    const tournament = tournamentResult.rows[0];
    if (!tournament) return res.status(404).send('البطولة غير موجودة أو لا تملك صلاحية عرضها.');

    const players = await pool.query(
      `SELECT p.player_number, q.token
       FROM pes_players p
       JOIN pes_qr_tokens q ON q.player_id=p.id
       WHERE p.tournament_id=$1
       ORDER BY p.player_number`,
      [tournament.id]
    );

    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const cards = await Promise.all(players.rows.map(async player => {
      const url = `${base}/pes21/register/${player.token}`;
      return {
        number: player.player_number,
        token: player.token,
        qr: await QRCode.toDataURL(url, { width: 180, margin: 1 })
      };
    }));

    const pages = [];
    for (let i = 0; i < cards.length; i += 30) pages.push(cards.slice(i, i + 30));

    res.render('game-qr-print', {
      title: 'بطاقات التسجيل في بيس 21',
      subtitle: `${tournament.title} — البطولة رقم #${tournament.id}`,
      total: cards.length,
      pages
    });
  } catch (error) { next(error); }
});

app.post('/admin/pes21/create', admin, async (req, res, next) => {
  const playerCount = Number(req.body.playerCount);
  const title = String(req.body.title || 'بطولة SIGMA بيس ٢١').trim().slice(0, 100);
  if (![16, 20].includes(playerCount) || !title) {
    return res.status(400).send('اختر 16 أو 20 لاعباً واكتب اسم البطولة.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      'INSERT INTO pes_tournaments(owner_id,title,player_count) VALUES($1,$2,$3) RETURNING id',
      [req.admin.id, title, playerCount]
    );
    const tournamentId = created.rows[0].id;

    for (let i = 1; i <= playerCount; i++) {
      const player = await client.query(
        'INSERT INTO pes_players(tournament_id,player_number) VALUES($1,$2) RETURNING id',
        [tournamentId, i]
      );
      const token = crypto.randomBytes(24).toString('hex');
      await client.query(
        'INSERT INTO pes_qr_tokens(tournament_id,player_id,token) VALUES($1,$2,$3)',
        [tournamentId, player.rows[0].id, token]
      );
    }

    await client.query('COMMIT');
    res.redirect('/admin/pes21');
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

app.get('/pes21/register/:token', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT q.used, p.player_name
       FROM pes_qr_tokens q
       JOIN pes_players p ON p.id=q.player_id
       WHERE q.token=$1`,
      [req.params.token]
    );
    if (!result.rows.length) return res.status(404).send('رمز التسجيل غير صالح.');
    if (result.rows[0].used || result.rows[0].player_name) {
      return res.status(410).send('هذا الرمز تم استخدامه مسبقاً.');
    }
    res.render('pes21-register', { token: req.params.token });
  } catch (error) { next(error); }
});

app.post('/pes21/register/:token', async (req, res, next) => {
  const playerName = String(req.body.playerName || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!playerName) return res.status(400).send('يرجى إدخال اسم اللاعب.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT q.id, q.used, p.id AS player_id, p.player_name, p.tournament_id
       FROM pes_qr_tokens q
       JOIN pes_players p ON p.id=q.player_id
       WHERE q.token=$1
       FOR UPDATE OF q, p`,
      [req.params.token]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).send('رمز التسجيل غير صالح.');
    }

    const seat = result.rows[0];
    if (seat.used || seat.player_name) {
      await client.query('ROLLBACK');
      return res.status(410).send('هذا الرمز تم استخدامه مسبقاً.');
    }

    await client.query(
      'UPDATE pes_players SET player_name=$1, registered_at=CURRENT_TIMESTAMP WHERE id=$2',
      [playerName, seat.player_id]
    );
    await client.query(
      'UPDATE pes_qr_tokens SET used=TRUE WHERE id=$1',
      [seat.id]
    );
    await client.query('COMMIT');
    res.redirect('/pes21/tournament/' + seat.tournament_id);
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).send('هذا الاسم مسجل مسبقاً في البطولة.');
    next(error);
  } finally {
    client.release();
  }
});

app.post('/admin/pes21/:id/draw', admin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(
      'SELECT * FROM pes_tournaments WHERE id=$1 FOR UPDATE',
      [req.params.id]
    );
    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).send('البطولة غير موجودة.');
    }

    const tournament = found.rows[0];
    if (req.admin.role !== 'super' && Number(tournament.owner_id) !== Number(req.admin.id)) {
      await client.query('ROLLBACK');
      return res.status(403).send('غير مسموح لك بإدارة هذه البطولة.');
    }
    if (tournament.status !== 'registration') {
      await client.query('ROLLBACK');
      return res.status(409).send('تم إجراء القرعة مسبقاً أو بدأت البطولة.');
    }

    const result = await client.query(
      'SELECT id, player_name FROM pes_players WHERE tournament_id=$1 ORDER BY player_number FOR UPDATE',
      [tournament.id]
    );
    const players = result.rows;
    if (players.length !== tournament.player_count || players.some(p => !p.player_name)) {
      await client.query('ROLLBACK');
      return res.status(400).send('لا يمكن إجراء القرعة قبل تسجيل جميع اللاعبين.');
    }

    for (let i = players.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [players[i], players[j]] = [players[j], players[i]];
    }

    for (let i = 0; i < players.length; i++) {
      const groupNumber = Math.floor(i / (players.length / 4)) + 1;
      await client.query(
        'UPDATE pes_players SET group_number=$1 WHERE id=$2',
        [groupNumber, players[i].id]
      );
    }

    let matchOrder = 0;
    for (let group = 1; group <= 4; group++) {
      const members = players.slice(
        (group - 1) * (players.length / 4),
        group * (players.length / 4)
      );
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          await client.query(
            `INSERT INTO pes_matches
             (tournament_id,stage,group_number,home_player_id,away_player_id,match_order)
             VALUES($1,'group',$2,$3,$4,$5)`,
            [tournament.id, group, members[i].id, members[j].id, ++matchOrder]
          );
        }
      }
    }

    await client.query(
      "UPDATE pes_tournaments SET status='groups' WHERE id=$1",
      [tournament.id]
    );
    await client.query('COMMIT');
    res.redirect('/admin/pes21');
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});


app.post('/admin/pes21/match/:matchId/result', admin, async (req, res, next) => {
  const rawHome = req.body.homeScore;
  const rawAway = req.body.awayScore;
  const homeScore = Number(rawHome);
  const awayScore = Number(rawAway);

  if (rawHome === undefined || rawHome === '' ||
      rawAway === undefined || rawAway === '' ||
      !Number.isInteger(homeScore) || !Number.isInteger(awayScore) ||
      homeScore < 0 || awayScore < 0 || homeScore > 99 || awayScore > 99) {
    return res.status(400).send('نتيجة المباراة غير صحيحة.');
  }

  const tied = homeScore === awayScore;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const found = await client.query(
      `SELECT t.* FROM pes_tournaments t
       JOIN pes_matches m ON m.tournament_id=t.id
       WHERE m.id=$1 FOR UPDATE OF t`,
      [req.params.matchId]
    );

    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).send('المباراة غير موجودة.');
    }

    const tournament = found.rows[0];

    if (req.admin.role !== 'super' &&
        Number(tournament.owner_id) !== Number(req.admin.id)) {
      await client.query('ROLLBACK');
      return res.status(403).send('غير مسموح لك بإدارة هذه البطولة.');
    }

    const matchResult = await client.query(
      'SELECT * FROM pes_matches WHERE id=$1 FOR UPDATE',
      [req.params.matchId]
    );
    const match = matchResult.rows[0];

    if (match.status === 'completed') {
      await client.query('ROLLBACK');
      return res.status(409).send('تم تسجيل نتيجة هذه المباراة مسبقاً.');
    }

    const expectedStatus = {
      group: 'groups',
      quarterfinal: 'quarterfinals',
      semifinal: 'semifinals',
      final: 'final'
    }[match.stage];

    if (!expectedStatus || tournament.status !== expectedStatus) {
      await client.query('ROLLBACK');
      return res.status(409).send('هذه المباراة ليست ضمن المرحلة الحالية للبطولة.');
    }

    let winnerId = null;

    if (match.stage !== 'group') {
      if (tied) {
        const rawWinner = req.body.winnerPlayerId;
        const requestedWinner = Number(rawWinner);

        if (rawWinner === undefined || rawWinner === '' ||
            ![Number(match.home_player_id), Number(match.away_player_id)].includes(requestedWinner)) {
          await client.query('ROLLBACK');
          return res.status(400).send('المباراة تعادلت، اختر الفائز بعد ركلات الترجيح.');
        }

        winnerId = requestedWinner;
      } else {
        winnerId = homeScore > awayScore
          ? match.home_player_id
          : match.away_player_id;
      }
    }

    await client.query(
      `UPDATE pes_matches
       SET home_score=$1, away_score=$2,
           home_penalties=NULL, away_penalties=NULL,
           winner_player_id=$3, status='completed'
       WHERE id=$4`,
      [homeScore, awayScore, winnerId, match.id]
    );

    if (match.stage !== 'group') {
      const pending = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM pes_matches
         WHERE tournament_id=$1 AND stage=$2 AND status <> 'completed'`,
        [tournament.id, match.stage]
      );

      if (pending.rows[0].count === 0) {
        const winnersResult = await client.query(
          `SELECT winner_player_id
           FROM pes_matches
           WHERE tournament_id=$1 AND stage=$2
           ORDER BY match_order`,
          [tournament.id, match.stage]
        );

        const winners = winnersResult.rows.map(row => row.winner_player_id);

        if (winners.some(id => !id)) {
          throw new Error('لم يتم تحديد جميع المتأهلين.');
        }

        if (match.stage === 'quarterfinal') {
          if (winners.length !== 4) throw new Error('عدد الفائزين في ربع النهائي غير صحيح.');

          await client.query(
            `INSERT INTO pes_matches
             (tournament_id, stage, home_player_id, away_player_id, match_order)
             VALUES
             ($1, 'semifinal', $2, $3, 1),
             ($1, 'semifinal', $4, $5, 2)`,
            [tournament.id, winners[0], winners[1], winners[2], winners[3]]
          );

          await client.query(
            "UPDATE pes_tournaments SET status='semifinals' WHERE id=$1",
            [tournament.id]
          );
        } else if (match.stage === 'semifinal') {
          if (winners.length !== 2) throw new Error('عدد الفائزين في نصف النهائي غير صحيح.');

          await client.query(
            `INSERT INTO pes_matches
             (tournament_id, stage, home_player_id, away_player_id, match_order)
             VALUES($1, 'final', $2, $3, 1)`,
            [tournament.id, winners[0], winners[1]]
          );

          await client.query(
            "UPDATE pes_tournaments SET status='final' WHERE id=$1",
            [tournament.id]
          );
        } else if (match.stage === 'final') {
          await client.query(
            "UPDATE pes_tournaments SET status='completed' WHERE id=$1",
            [tournament.id]
          );
        }
      }
    }

    await client.query('COMMIT');
    res.redirect('/admin/pes21');
  } catch (error) {
    await client.query('ROLLBACK');

    if (error.message === 'لم يتم تحديد جميع المتأهلين.' ||
        error.message === 'عدد الفائزين في ربع النهائي غير صحيح.' ||
        error.message === 'عدد الفائزين في نصف النهائي غير صحيح.') {
      return res.status(400).send(error.message);
    }

    next(error);
  } finally {
    client.release();
  }
});

app.post('/admin/pes21/:id/quarterfinals', admin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const found = await client.query(
      'SELECT * FROM pes_tournaments WHERE id=$1 FOR UPDATE',
      [req.params.id]
    );
    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).send('البطولة غير موجودة.');
    }

    const tournament = found.rows[0];
    if (req.admin.role !== 'super' && Number(tournament.owner_id) !== Number(req.admin.id)) {
      await client.query('ROLLBACK');
      return res.status(403).send('غير مسموح لك بإدارة هذه البطولة.');
    }

    if (tournament.status !== 'groups') {
      await client.query('ROLLBACK');
      return res.status(409).send('البطولة ليست في مرحلة المجموعات.');
    }

    const existing = await client.query(
      "SELECT id FROM pes_matches WHERE tournament_id=$1 AND stage <> 'group' LIMIT 1",
      [tournament.id]
    );
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).send('تم إنشاء مباريات الأدوار الإقصائية مسبقاً.');
    }

    const matchesResult = await client.query(
      "SELECT * FROM pes_matches WHERE tournament_id=$1 AND stage='group' FOR UPDATE",
      [tournament.id]
    );
    const matches = matchesResult.rows;

    if (!matches.length || matches.some(m => m.status !== 'completed' ||
        m.home_score === null || m.away_score === null)) {
      await client.query('ROLLBACK');
      return res.status(400).send('يجب تسجيل نتائج جميع مباريات المجموعات أولاً.');
    }

    const playersResult = await client.query(
      'SELECT id, player_name, group_number FROM pes_players WHERE tournament_id=$1',
      [tournament.id]
    );
    const groups = [1, 2, 3, 4].map(number => {
      const table = playersResult.rows
        .filter(p => Number(p.group_number) === number)
        .map(p => ({
          ...p, played: 0, wins: 0, draws: 0, losses: 0,
          goalsFor: 0, goalsAgainst: 0, points: 0
        }));

      for (const match of matches.filter(m => Number(m.group_number) === number)) {
        const home = table.find(p => Number(p.id) === Number(match.home_player_id));
        const away = table.find(p => Number(p.id) === Number(match.away_player_id));
        if (!home || !away) throw new Error('بيانات إحدى مباريات المجموعة غير مكتملة.');

        const hs = Number(match.home_score);
        const as = Number(match.away_score);
        home.played++;
        away.played++;
        home.goalsFor += hs;
        home.goalsAgainst += as;
        away.goalsFor += as;
        away.goalsAgainst += hs;

        if (hs > as) {
          home.wins++; away.losses++; home.points += 3;
        } else if (hs < as) {
          away.wins++; home.losses++; away.points += 3;
        } else {
          home.draws++; away.draws++; home.points++; away.points++;
        }
      }

      table.forEach(p => p.goalDifference = p.goalsFor - p.goalsAgainst);
      table.sort((a, b) =>
        b.points - a.points ||
        b.goalDifference - a.goalDifference ||
        b.goalsFor - a.goalsFor ||
        a.player_name.localeCompare(b.player_name, 'ar')
      );

      const expectedPlayers = Number(tournament.player_count) / 4;
      const expectedMatches = expectedPlayers * (expectedPlayers - 1) / 2;
      if (table.length !== expectedPlayers ||
          matches.filter(m => Number(m.group_number) === number).length !== expectedMatches ||
          table.some(p => p.played !== expectedPlayers - 1)) {
        throw new Error('عدد لاعبي أو مباريات إحدى المجموعات غير مكتمل.');
      }
      return table;
    });

    const pairings = [
      [groups[0][0], groups[1][1]],
      [groups[1][0], groups[0][1]],
      [groups[2][0], groups[3][1]],
      [groups[3][0], groups[2][1]]
    ];

    for (let i = 0; i < pairings.length; i++) {
      await client.query(
        `INSERT INTO pes_matches
         (tournament_id, stage, home_player_id, away_player_id, match_order)
         VALUES($1, 'quarterfinal', $2, $3, $4)`,
        [tournament.id, pairings[i][0].id, pairings[i][1].id, i + 1]
      );
    }

    await client.query(
      "UPDATE pes_tournaments SET status='quarterfinals' WHERE id=$1",
      [tournament.id]
    );

    await client.query('COMMIT');
    res.redirect('/admin/pes21');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.message === 'بيانات إحدى مباريات المجموعة غير مكتملة.' ||
        error.message === 'عدد لاعبي أو مباريات إحدى المجموعات غير مكتمل.') {
      return res.status(400).send(error.message);
    }
    next(error);
  } finally {
    client.release();
  }
});

app.get('/pes21/tournament/:id', async (req, res, next) => {
  try {
    const tournamentResult = await pool.query(
      'SELECT * FROM pes_tournaments WHERE id=$1',
      [req.params.id]
    );

    if (!tournamentResult.rows.length) {
      return res.status(404).send('البطولة غير موجودة.');
    }

    const tournament = tournamentResult.rows[0];

    const playersResult = await pool.query(
      'SELECT id, player_number, player_name, group_number FROM pes_players WHERE tournament_id=$1 ORDER BY player_number',
      [tournament.id]
    );
    const players = playersResult.rows;

    const matchesResult = await pool.query(
      `SELECT m.*, h.player_name AS home_name, a.player_name AS away_name
       FROM pes_matches m
       JOIN pes_players h ON h.id=m.home_player_id
       JOIN pes_players a ON a.id=m.away_player_id
       WHERE m.tournament_id=$1
       ORDER BY CASE WHEN m.stage='group' THEN 0 ELSE 1 END,
                m.group_number NULLS LAST, m.match_order`,
      [tournament.id]
    );

    const allMatches = matchesResult.rows;
    const groupMatches = allMatches.filter(m => m.stage === 'group');
    const knockoutMatches = allMatches.filter(m => m.stage !== 'group');

    const groups = [1, 2, 3, 4].map(number => {
      const table = players
        .filter(p => Number(p.group_number) === number)
        .map(player => ({
          ...player,
          played: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          goalsFor: 0,
          goalsAgainst: 0,
          goalDifference: 0,
          points: 0
        }));

      for (const match of groupMatches.filter(m =>
        Number(m.group_number) === number && m.status === 'completed'
      )) {
        const home = table.find(p => Number(p.id) === Number(match.home_player_id));
        const away = table.find(p => Number(p.id) === Number(match.away_player_id));
        if (!home || !away) continue;

        const hs = Number(match.home_score);
        const as = Number(match.away_score);

        home.played++;
        away.played++;
        home.goalsFor += hs;
        home.goalsAgainst += as;
        away.goalsFor += as;
        away.goalsAgainst += hs;

        if (hs > as) {
          home.wins++;
          away.losses++;
          home.points += 3;
        } else if (hs < as) {
          away.wins++;
          home.losses++;
          away.points += 3;
        } else {
          home.draws++;
          away.draws++;
          home.points++;
          away.points++;
        }
      }

      table.forEach(p => {
        p.goalDifference = p.goalsFor - p.goalsAgainst;
      });

      table.sort((a, b) =>
        b.points - a.points ||
        b.goalDifference - a.goalDifference ||
        b.goalsFor - a.goalsFor ||
        a.player_name.localeCompare(b.player_name, 'ar')
      );

      return { number, players: table, standings: table };
    });

    let champion = null;
    if (tournament.status === 'completed') {
      const finalMatch = knockoutMatches.find(m => m.stage === 'final' && m.status === 'completed');
      if (finalMatch && finalMatch.winner_player_id) {
        const winner = players.find(p => Number(p.id) === Number(finalMatch.winner_player_id));
        champion = winner ? winner.player_name : null;
      }
    }

    res.render('pes21-public', {
      tournament,
      players,
      groups,
      groupMatches,
      knockoutMatches,
      champion
    });
  } catch (error) {
    next(error);
  }
});

app.get('/vote/:token', async (req, res) => {
  const result = await pool.query(
    'SELECT * FROM tokens WHERE token=$1', [req.params.token]
  );
  const t = result.rows[0];

  if (!t) return res.status(404).render('message', {
    title: 'رمز غير صالح', message: 'تأكد من رمز المشاركة.'
  });

  const roundResult = await pool.query(
    'SELECT * FROM rounds WHERE id=$1', [t.round_id]
  );
  const r = roundResult.rows[0];

  if (t.used) return res.render('message', {
    title: 'تم استخدام الرمز',
    message: 'هذا الرمز صوّت مسبقاً ولا يمكن استخدامه مرة ثانية.'
  });

  if (!r || r.status !== 'open') return res.render('message', {
    title: 'التصويت مغلق',
    message: 'التصويت لهذه الجولة غير متاح حالياً.'
  });

  const resultPlayers = await pool.query(
    'SELECT id,name FROM players WHERE round_id=$1 ORDER BY id',
    [r.id]
  );

  res.render('vote', { players: resultPlayers.rows, token: t.token });
});

app.post('/vote/:token', async (req, res) => {
  const result = await pool.query(
    'SELECT * FROM tokens WHERE token=$1', [req.params.token]
  );
  const t = result.rows[0];

  if (!t || t.used) return res.status(400).render('message', {
    title: 'تعذر التصويت',
    message: 'الرمز غير صالح أو مستخدم مسبقاً.'
  });

  const roundResult = await pool.query(
    'SELECT * FROM rounds WHERE id=$1', [t.round_id]
  );
  const r = roundResult.rows[0];

  if (!r || r.status !== 'open') return res.render('message', {
    title: 'التصويت مغلق', message: 'انتهت فترة التصويت.'
  });

  const voterName = String(req.body.voter_name || '').trim();
  if (!voterName || voterName.length > 60) return res.status(400).send('اكتب اسمك بشكل صحيح.');

  const picks = [req.body.p1, req.body.p2, req.body.p3].map(Number);

  if (picks.some(x => !Number.isInteger(x)) ||
      new Set(picks).size !== 3) {
    return res.status(400).render('message', {
      title: 'اختيار غير مكتمل',
      message: 'اختَر ثلاثة أسماء مختلفة بالضبط.'
    });
  }

  const valid = await pool.query(
    'SELECT id,is_mafia FROM players WHERE round_id=$1 AND id=ANY($2::int[])',
    [r.id, picks]
  );

  if (valid.rows.length !== 3) return res.status(400).render('message', {
    title: 'اختيار غير صالح',
    message: 'حدّث الصفحة وحاول مرة ثانية.'
  });

  const correct = 0;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const locked = await client.query(
      'SELECT used FROM tokens WHERE id=$1 FOR UPDATE', [t.id]
    );

    if (!locked.rows[0] || locked.rows[0].used) {
      await client.query('ROLLBACK');
      return res.status(400).render('message', {
        title: 'تم استخدام الرمز',
        message: 'هذا الرمز صوّت مسبقاً.'
      });
    }

    await client.query(
      'INSERT INTO votes(round_id,token_id,picks,correct,voter_name) VALUES ($1,$2,$3,$4,$5)',
      [r.id, t.id, JSON.stringify(picks), correct, voterName]
    );

    await client.query(
      'UPDATE tokens SET used=1 WHERE id=$1', [t.id]
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const message = 'تم تسجيل تصويتك بنجاح. سيتم احتساب النتائج والجوائز بعد إغلاق التصويت وكشف المافيا.';

  res.render('message', { title: 'تم تسجيل تصويتك', message });
});

app.get('/results/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(404).send('النتائج غير موجودة');
  }

  const result = await pool.query(
    "SELECT * FROM rounds WHERE id=$1 AND status='revealed'",
    [id]
  );
  const r = result.rows[0];

  if (!r) {
    return res.status(404).render('message', {
      title: 'النتائج غير متاحة',
      message: 'ستظهر النتائج بعد إغلاق التصويت وكشف المافيا.'
    });
  }

  const players = await pool.query(
    'SELECT id,name,is_mafia FROM players WHERE round_id=$1 ORDER BY id',
    [id]
  );

  const votes = await pool.query(
    'SELECT voter_name,picks,correct FROM votes WHERE round_id=$1 ORDER BY id',
    [id]
  );

  const base = (process.env.BASE_URL ||
    `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  res.render('results', {
    round: r,
    players: players.rows,
    votes: votes.rows,
    publicUrl: base + '/results/' + id,
    publicView: true
  });
});

app.get('/results/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(404).send('النتائج غير موجودة');
  }

  const result = await pool.query(
    "SELECT * FROM rounds WHERE id=$1 AND status='revealed'",
    [id]
  );
  const r = result.rows[0];

  if (!r) {
    return res.status(404).render('message', {
      title: 'النتائج غير متاحة',
      message: 'ستظهر النتائج بعد إغلاق التصويت وكشف المافيا.'
    });
  }

  const players = await pool.query(
    'SELECT id,name,is_mafia FROM players WHERE round_id=$1 ORDER BY id',
    [id]
  );

  const votes = await pool.query(
    'SELECT voter_name,picks,correct FROM votes WHERE round_id=$1 ORDER BY id',
    [id]
  );

  const base = (process.env.BASE_URL ||
    `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  res.render('results', {
    round: r,
    players: players.rows,
    votes: votes.rows,
    publicUrl: base + '/results/' + id,
    publicView: true
  });
});

app.get('/results', admin, async (req, res) => {
  const r = await currentRound(req.admin);

  if (!r) return res.render('message', {
    title: 'لا توجد جولة', message: 'أنشئ جولة أولاً.'
  });

  if (r.status !== 'revealed') return res.render('message', {
    title: 'النتائج غير جاهزة',
    message: 'سيتم عرض النتائج بعد إغلاق التصويت وكشف المافيا.'
  });

  const players = await pool.query(
    'SELECT id,name,is_mafia FROM players WHERE round_id=$1', [r.id]
  );

  const votes = await pool.query(
    'SELECT voter_name,picks,correct FROM votes WHERE round_id=$1 ORDER BY id',
    [r.id]
  );

  res.render('results', {
    round: r, players: players.rows, votes: votes.rows
  });
});


app.get('/mafia-room/:roomToken', async (req, res, next) => {
  try {
    const roomToken = req.params.roomToken;
    if (!/^[a-f0-9]{48}$/.test(roomToken)) {
      return res.status(404).send('رابط الغرفة غير صالح.');
    }

    const result = await pool.query(
      "SELECT id,player_count,status FROM mafia_games WHERE room_token=$1",
      [roomToken]
    );

    if (!result.rows.length) {
      return res.status(404).send('الغرفة غير موجودة.');
    }

    if (result.rows[0].status !== 'open') {
      return res.status(400).send('هذه اللعبة مغلقة.');
    }

    await pool.query(
      `UPDATE mafia_game_stock
       SET stock_status='used', used_at=COALESCE(used_at,CURRENT_TIMESTAMP)
       WHERE game_id=$1 AND stock_status='ready'`,
      [result.rows[0].id]
    );

    res.set('Cache-Control', 'no-store');
    res.render('mafia-room', { roomToken, error: null });
  } catch (error) {
    next(error);
  }
});

app.post('/mafia-room/:roomToken/draw', async (req, res, next) => {
  const roomToken = req.params.roomToken;
  const playerName = String(req.body.playerName || '').trim().replace(/\s+/g, ' ');

  if (!/^[a-f0-9]{48}$/.test(roomToken)) {
    return res.status(404).send('رابط الغرفة غير صالح.');
  }

  if (!playerName || playerName.length > 40) {
    return res.status(400).send('اكتب اسماً صحيحاً لا يتجاوز 40 حرفاً.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const gameResult = await client.query(
      "SELECT id,status FROM mafia_games WHERE room_token=$1 FOR UPDATE",
      [roomToken]
    );

    if (!gameResult.rows.length || gameResult.rows[0].status !== 'open') {
      await client.query('ROLLBACK');
      return res.status(400).send('الغرفة غير موجودة أو اللعبة مغلقة.');
    }

    const gameId = gameResult.rows[0].id;

    await client.query(
      `UPDATE mafia_game_stock
       SET stock_status='used', used_at=COALESCE(used_at,CURRENT_TIMESTAMP)
       WHERE game_id=$1 AND stock_status='ready'`,
      [gameId]
    );
    const draws = req.session.mafiaGroupDraws || {};
    const savedToken = draws[roomToken];

    if (savedToken) {
      const previous = await client.query(
        'SELECT role_key FROM mafia_game_players WHERE game_id=$1 AND draw_token=$2',
        [gameId, savedToken]
      );

      if (previous.rows.length) {
        await client.query('COMMIT');
        res.set('Cache-Control', 'no-store');
        const roleKey = previous.rows[0].role_key;
        return res.render('mafia-role', {
          roleName: mafiaRoleNames[roleKey],
          roleImage: mafiaRoleImages[roleKey]
        });
      }
    }

    const duplicate = await client.query(
      'SELECT id FROM mafia_game_players WHERE game_id=$1 AND LOWER(player_name)=LOWER($2)',
      [gameId, playerName]
    );

    if (duplicate.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).render('mafia-room', {
        roomToken,
        error: 'هذا الاسم سحب كرتاً من قبل. استخدم اسمك الذي أدخلته أول مرة.'
      });
    }

    const available = await client.query(
      'SELECT id FROM mafia_game_players WHERE game_id=$1 AND player_name IS NULL ORDER BY random() LIMIT 1 FOR UPDATE',
      [gameId]
    );

    if (!available.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).send('اكتملت جميع عمليات السحب.');
    }

    const drawToken = crypto.randomBytes(24).toString('hex');

    const assigned = await client.query(
      'UPDATE mafia_game_players SET player_name=$1,draw_token=$2,drawn_at=CURRENT_TIMESTAMP WHERE id=$3 RETURNING role_key',
      [playerName, drawToken, available.rows[0].id]
    );

    await client.query('COMMIT');

    req.session.mafiaGroupDraws = {
      ...draws,
      [roomToken]: drawToken
    };

    res.set('Cache-Control', 'no-store');
    const roleKey = assigned.rows[0].role_key;
    res.render('mafia-role', {
      roleName: mafiaRoleNames[roleKey],
      roleImage: mafiaRoleImages[roleKey]
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.get('/mafia/:token', async (req, res, next) => {
  try {
    const token = req.params.token;

    if (!/^[a-f0-9]{48}$/.test(token)) {
      return res.status(404).send('هذا الرمز غير صالح.');
    }

    const result = await pool.query(
      'SELECT p.role_key, g.id AS game_id FROM mafia_game_players p JOIN mafia_games g ON g.id=p.game_id WHERE p.token=$1',
      [token]
    );

    if (!result.rows.length) {
      return res.status(404).send('هذا الرمز غير موجود.');
    }

    await pool.query(
      `UPDATE mafia_game_stock
       SET stock_status='used', used_at=COALESCE(used_at,CURRENT_TIMESTAMP)
       WHERE game_id=$1 AND stock_status='ready'`,
      [result.rows[0].game_id]
    );

    const roleKey = result.rows[0].role_key;
    const roleName = mafiaRoleNames[roleKey];

    const roleImages = {
      mafia_boss: 'mafia-boss.jpg',
      mafia_sniper: 'mafia-sniper.jpg',
      mafia_silencer: 'mafia-silencer.jpg',
      mafia_reserve: 'mafia-reserve.jpg',
      righteous_boss: 'righteous-sheikh.jpg',
      doctor: 'righteous-doctor.jpg',
      righteous_child: 'righteous-child.jpg',
      citizen: 'good-citizen.jpg'
    };

    const roleImage = roleImages[roleKey];

    if (!roleName || !roleImage) {
      return res.status(404).send('الدور غير متاح.');
    }

    res.set('Cache-Control', 'no-store');
    res.render('mafia-role', { roleName, roleImage });
  } catch (error) {
    next(error);
  }
});


app.get('/mafia-room/:roomToken/table', async (req, res, next) => {
  try {
    const roomToken = req.params.roomToken;
    if (!/^[a-f0-9]{48}$/.test(roomToken)) {
      return res.status(404).send('رابط الغرفة غير صالح.');
    }

    const result = await pool.query(
      'SELECT id, player_count, status FROM mafia_games WHERE room_token=$1',
      [roomToken]
    );

    if (!result.rows.length || result.rows[0].status !== 'open') {
      return res.status(404).send('اللعبة غير موجودة أو مغلقة.');
    }

    const game = result.rows[0];
    const players = await pool.query(
      'SELECT COUNT(*)::int AS drawn FROM mafia_game_players WHERE game_id=$1 AND player_name IS NOT NULL',
      [game.id]
    );

    if (players.rows[0].drawn !== Number(game.player_count)) {
      return res.status(403).send('يجب إكمال سحب جميع الكروت أولاً.');
    }

    res.set('Cache-Control', 'no-store');
    res.render('mafia-live', { roomToken });
  } catch (error) {
    next(error);
  }
});

app.get('/mafia-room/:roomToken/state', async (req, res, next) => {
  const roomToken = req.params.roomToken;
  if (!/^[a-f0-9]{48}$/.test(roomToken)) {
    return res.status(404).json({ error: 'رابط الغرفة غير صالح.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      'SELECT * FROM mafia_games WHERE room_token=$1 FOR UPDATE',
      [roomToken]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'اللعبة غير موجودة.' });
    }

    let game = result.rows[0];
    game = await syncMafiaTimer(client, game);

    const playersResult = await client.query(
      'SELECT id, player_number, player_name, role_key, is_eliminated FROM mafia_game_players WHERE game_id=$1 ORDER BY player_number',
      [game.id]
    );

    const adminId = req.session && req.session.adminId;
    let isModerator = false;

    if (adminId) {
      const owner = await client.query(
        "SELECT id FROM admins WHERE id=$1 AND status='approved'",
        [adminId]
      );
      isModerator = owner.rows.length > 0 &&
        String(adminId) === String(game.owner_id);
    }

    const current = playersResult.rows.find(
      p => Number(p.id) === Number(game.current_player_id)
    );

    const statusText = {
      waiting: 'بانتظار المشرف لبدء جولة الحكي',
      running: 'جولة الحكي جارية',
      paused: 'الجولة متوقفة مؤقتاً'
    }[game.speaking_status] || 'بانتظار بدء الجولة';

    const players = playersResult.rows.map(p => {
      const eliminated = !!p.is_eliminated;
      return {
        id: p.id,
        name: p.player_name,
        playerNumber: p.player_number,
        isEliminated: eliminated,
        isSilenced: Number(p.id) === Number(game.silenced_player_id),
        isCurrent: Number(p.id) === Number(game.current_player_id),
        roleName: eliminated ? (mafiaRoleNames[p.role_key] || 'دور غير معروف') : null,
        roleImage: eliminated ? (mafiaRoleImages[p.role_key] || null) : null
      };
    });

    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    res.json({
      gameId: game.id,
      round: game.speaking_round,
      speakingStatus: game.speaking_status,
      remainingSeconds: Number(game.remaining_seconds),
      currentPlayerName: current ? current.player_name : null,
      statusText,
      isModerator,
      players
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.post('/admin/mafia/:gameId/speaking/:action', admin, async (req, res, next) => {
  const gameId = Number(req.params.gameId);
  const action = req.params.action;

  if (!Number.isInteger(gameId) || gameId <= 0) {
    return res.status(400).json({ error: 'رقم اللعبة غير صالح.' });
  }

  if (!['start', 'pause', 'resume', 'next', 'silence', 'eliminate'].includes(action)) {
    return res.status(400).json({ error: 'الأمر غير معروف.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(
      'SELECT * FROM mafia_games WHERE id=$1 AND owner_id=$2 FOR UPDATE',
      [gameId, req.admin.id]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'لا تملك صلاحية التحكم بهذه اللعبة.' });
    }

    let game = result.rows[0];

    if (game.status !== 'open') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'اللعبة مغلقة.' });
    }

    const playerId = Number(req.body.playerId);

    if (action === 'start') {
      if (game.speaking_status !== 'waiting') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'الجولة الحالية لم تنتهِ بعد.' });
      }

      const allPlayers = await client.query(
        'SELECT id, player_number, is_eliminated FROM mafia_game_players WHERE game_id=$1 AND player_name IS NOT NULL ORDER BY player_number DESC',
        [gameId]
      );

      const drawnCount = allPlayers.rows.length;
      if (drawnCount !== Number(game.player_count)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'لم يكتمل سحب جميع الكروت.' });
      }

      let eligible = allPlayers.rows.filter(p =>
        !p.is_eliminated &&
        Number(p.id) !== Number(game.silenced_player_id)
      );

      if (!eligible.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'لا يوجد لاعب مؤهل للحكي في هذه الجولة.' });
      }

      const randomStart = crypto.randomInt(eligible.length);
      eligible = eligible.slice(randomStart).concat(eligible.slice(0, randomStart));

      const order = eligible.map(p => Number(p.id));
      await client.query(
        "UPDATE mafia_games SET speaking_round=speaking_round+1, speaking_order=$1::jsonb, speaking_index=0, current_player_id=$2, turn_started_at=NOW(), remaining_seconds=30, speaking_status='running' WHERE id=$3",
        [JSON.stringify(order), order[0], gameId]
      );
    }

    if (action === 'pause') {
      game = await syncMafiaTimer(client, game);

      if (game.speaking_status !== 'running') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'لا توجد جولة جارية لإيقافها.' });
      }

      const remaining = Math.max(1, Number(game.remaining_seconds));

      await client.query(
        "UPDATE mafia_games SET speaking_status='paused', turn_started_at=NULL, remaining_seconds=$1 WHERE id=$2",
        [remaining, gameId]
      );
    }

    if (action === 'resume') {
      if (game.speaking_status !== 'paused') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'الجولة ليست متوقفة مؤقتاً.' });
      }

      await client.query(
        "UPDATE mafia_games SET speaking_status='running', turn_started_at=NOW() WHERE id=$1",
        [gameId]
      );
    }

    if (action === 'next') {
      if (game.speaking_status !== 'running') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'لا يوجد لاعب يتحدث حالياً.' });
      }

      const currentPlayerBeforeSync = Number(game.current_player_id);
      game = await syncMafiaTimer(client, game);

      // إذا انتهى الوقت تلقائياً أثناء الطلب، لا نتخطى اللاعب التالي مرة ثانية.
      if (
        game.speaking_status === 'running' &&
        Number(game.current_player_id) === currentPlayerBeforeSync
      ) {
        await advanceMafiaTurn(client, game);
      }
    }

    if (action === 'silence') {
      if (game.speaking_status !== 'waiting') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'يمكن منع لاعب بين الجولات فقط.' });
      }

      if (!Number.isInteger(playerId) || playerId <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'اختر لاعباً صحيحاً.' });
      }

      const target = await client.query(
        'SELECT id FROM mafia_game_players WHERE id=$1 AND game_id=$2 AND is_eliminated=FALSE AND player_name IS NOT NULL',
        [playerId, gameId]
      );

      if (!target.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'اللاعب غير موجود أو مُقصى.' });
      }

      await client.query(
        'UPDATE mafia_games SET silenced_player_id=$1 WHERE id=$2',
        [playerId, gameId]
      );
    }

    if (action === 'eliminate') {
      if (!Number.isInteger(playerId) || playerId <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'اختر لاعباً صحيحاً.' });
      }

      if (game.speaking_status === 'running') {
        game = await syncMafiaTimer(client, game);
      }

      const target = await client.query(
        'SELECT id FROM mafia_game_players WHERE id=$1 AND game_id=$2 AND is_eliminated=FALSE AND player_name IS NOT NULL',
        [playerId, gameId]
      );

      if (!target.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'اللاعب غير موجود أو مُقصى مسبقاً.' });
      }

      await client.query(
        'UPDATE mafia_game_players SET is_eliminated=TRUE WHERE id=$1 AND game_id=$2',
        [playerId, gameId]
      );

      if (Number(game.current_player_id) === playerId) {
        if (game.speaking_status === 'running') {
          await advanceMafiaTurn(client, game);
        } else if (game.speaking_status === 'paused') {
          const order = Array.isArray(game.speaking_order) ? game.speaking_order : [];
          let nextPlayer = null;

          for (let i = Number(game.speaking_index || 0) + 1; i < order.length; i++) {
            const candidate = await client.query(
              'SELECT id FROM mafia_game_players WHERE id=$1 AND game_id=$2 AND is_eliminated=FALSE',
              [Number(order[i]), gameId]
            );

            if (candidate.rows.length) {
              nextPlayer = { id: candidate.rows[0].id, index: i };
              break;
            }
          }

          if (nextPlayer) {
            await client.query(
              "UPDATE mafia_games SET current_player_id=$1, speaking_index=$2, turn_started_at=NULL WHERE id=$3",
              [nextPlayer.id, nextPlayer.index, gameId]
            );
          } else {
            await client.query(
              "UPDATE mafia_games SET current_player_id=NULL, turn_started_at=NULL, remaining_seconds=30, speaking_status='waiting', speaking_order='[]'::jsonb, speaking_index=0, silenced_player_id=NULL WHERE id=$1",
              [gameId]
            );
          }
        }
      }
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('حدث خطأ في الخادم. راجع سجل التشغيل.');
});

async function start() {
  await initDB();
  app.listen(PORT, () =>
    console.log(`SIGMA MAFIA listening on ${PORT}`)
  );
}

start().catch(error => {
  console.error('Database startup failed:', error);
  process.exit(1);
});
