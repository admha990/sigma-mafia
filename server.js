const express = require('express');
const session = require('express-session');
const { Pool } = require('pg');
const crypto = require('crypto');
const QRCode = require('qrcode');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-this-password';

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
  await pool.query("ALTER TABLE votes ADD COLUMN IF NOT EXISTS voter_name TEXT NOT NULL DEFAULT ''");
  await pool.query('ALTER TABLE tokens ADD COLUMN IF NOT EXISTS sent INTEGER NOT NULL DEFAULT 0');
}



app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));

app.set("trust proxy", 1);
app.use(session({
  secret: process.env.SESSION_SECRET || 'development-session-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  }
}));

const admin = (req, res, next) =>
  req.session.admin ? next() : res.redirect('/admin/login');

const currentRound = async () => {
  const result = await pool.query(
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

app.post('/admin/login', (req, res) => {
  if (req.body.password === ADMIN_PASSWORD) {
    req.session.admin = true;
    return res.redirect('/admin');
  }
  res.render('login', { error: 'كلمة المرور غير صحيحة' });
});

app.post('/admin/logout', admin, (req, res) =>
  req.session.destroy(() => res.redirect('/'))
);

app.get('/admin', admin, async (req, res) => {
  const r = await currentRound();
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

  res.render('admin', { round: r, players, tokens, qr, stats });
});


app.post('/admin/token-sent', admin, async (req, res) => {
  await pool.query(
    'UPDATE tokens SET sent=1 WHERE token=$1 AND used=0',
    [req.body.token]
  );
  res.redirect('/admin');
});

app.post('/admin/round', admin, async (req, res) => {
  const names = (req.body.names || '').split('\n')
    .map(x => x.trim()).filter(Boolean);


  const tokenCount = Math.max(
    1, Math.min(5000, Number(req.body.tokenCount) || 500)
  );

  if (names.length < 8 || names.length > 14 ||
      new Set(names.map(x => x.toLowerCase())).size !== names.length) {
    return res.status(400).send(
      'يجب إدخال 8 إلى 14 اسماً مختلفاً. ارجع للوحة الإدارة.'
    );
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    await client.query(
      "UPDATE rounds SET status='closed' WHERE status='open'"
    );

    const info = await client.query(
      "INSERT INTO rounds(status) VALUES ('open') RETURNING id"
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
    res.redirect('/admin');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

app.post('/admin/close', admin, async (req, res) => {
  const r = await currentRound();
  if (r) {
    await pool.query(
      "UPDATE rounds SET status='closed' WHERE id=$1", [r.id]
    );
  }
  res.redirect('/admin');
});

app.post('/admin/reveal', admin, async (req, res) => {
  const r = await currentRound();
  if (!r || r.status !== 'closed') return res.redirect('/admin');

  const positions = String(req.body.mafiaText || '')
    .split(',').map(x => Number(x.trim()) - 1);

  if (positions.length !== 3 ||
      new Set(positions).size !== 3 ||
      positions.some(x => !Number.isInteger(x) || x < 0)) {
    return res.status(400).send('أدخل ثلاثة أرقام مختلفة ضمن عدد اللاعبين.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const p = await client.query(
      'SELECT id FROM players WHERE round_id=$1 ORDER BY id',
      [r.id]
    );

    if (p.rows.length < 8 || p.rows.length > 14 || positions.some(x => x >= p.rows.length)) {
      throw new Error('عدد اللاعبين يجب أن يكون من 8 إلى 14، ومواقع المافيا ضمن العدد.');
    }

    const mafiaIds = positions.map(i => p.rows[i].id);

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
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  res.redirect('/admin');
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
  const r = await currentRound();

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
