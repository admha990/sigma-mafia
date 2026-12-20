const express = require('express');
const session = require('express-session');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const QRCode = require('qrcode');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-this-password';
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'sigma-mafia.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS rounds (
 id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS players (
 id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL, name TEXT NOT NULL, is_mafia INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(round_id) REFERENCES rounds(id)
);
CREATE TABLE IF NOT EXISTS tokens (
 id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, used INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(round_id) REFERENCES rounds(id)
);
CREATE TABLE IF NOT EXISTS votes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL, token_id INTEGER NOT NULL UNIQUE, picks TEXT NOT NULL, correct INTEGER NOT NULL,
 FOREIGN KEY(round_id) REFERENCES rounds(id), FOREIGN KEY(token_id) REFERENCES tokens(id)
);
`);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({ secret: process.env.SESSION_SECRET || 'development-session-secret-change-me', resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' } }));
const admin = (req,res,next) => req.session.admin ? next() : res.redirect('/admin/login');
const currentRound = () => db.prepare("SELECT * FROM rounds ORDER BY id DESC LIMIT 1").get();
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
app.get('/', (req,res) => { const r=currentRound(); res.render('home',{round:r}); });
app.get('/admin/login',(req,res)=>res.render('login',{error:null}));
app.post('/admin/login',(req,res)=>{ if(req.body.password===ADMIN_PASSWORD){req.session.admin=true;return res.redirect('/admin');} res.render('login',{error:'كلمة المرور غير صحيحة'}); });
app.post('/admin/logout',admin,(req,res)=>req.session.destroy(()=>res.redirect('/')));
app.get('/admin',admin, async (req,res)=>{
 const r=currentRound(); let players=[],tokens=[],stats=null,qr=[];
 if(r){ players=db.prepare('SELECT * FROM players WHERE round_id=? ORDER BY id').all(r.id); tokens=db.prepare('SELECT * FROM tokens WHERE round_id=? ORDER BY id').all(r.id); const votes=db.prepare('SELECT correct, COUNT(*) n FROM votes WHERE round_id=? GROUP BY correct').all(r.id); stats={total:db.prepare('SELECT COUNT(*) n FROM votes WHERE round_id=?').get(r.id).n, full:0, two:0}; votes.forEach(v=>{if(v.correct===3)stats.full=v.n;if(v.correct===2)stats.two=v.n;});
 const base=(process.env.BASE_URL||`${req.protocol}://${req.get('host')}`).replace(/\/$/,'');
 qr=await Promise.all(tokens.map(async t=>({token:t.token,used:t.used,data:await QRCode.toDataURL(`${base}/vote/${t.token}`,{width:180,margin:1})})));
 }
 res.render('admin',{round:r,players,tokens,qr,stats});
});
app.post('/admin/round',admin,(req,res)=>{
 const names=(req.body.names||'').split('\n').map(x=>x.trim()).filter(Boolean);
 const mafia=String(req.body.mafia||'').split(',').filter(Boolean).map(Number);
 const tokenCount=Math.max(1,Math.min(300,Number(req.body.tokenCount)||50));
 if(names.length!==14 || new Set(names.map(x=>x.toLowerCase())).size!==14) return res.status(400).send('يجب إدخال 14 اسماً مختلفاً بالضبط. ارجع للوحة الإدارة.');
 if(mafia.length!==3 || new Set(mafia).size!==3 || mafia.some(i=>i<0||i>=14)) return res.status(400).send('اختَر ثلاثة مافيا بالضبط. ارجع للوحة الإدارة.');
 const create=db.transaction(()=>{db.prepare("UPDATE rounds SET status='closed' WHERE status='open'").run(); const info=db.prepare('INSERT INTO rounds(status) VALUES (?)').run('open');const id=info.lastInsertRowid;const ins=db.prepare('INSERT INTO players(round_id,name,is_mafia) VALUES (?,?,?)');names.forEach((n,i)=>ins.run(id,n,mafia.includes(i)?1:0));const it=db.prepare('INSERT INTO tokens(round_id,token) VALUES (?,?)');for(let i=0;i<tokenCount;i++)it.run(id,crypto.randomBytes(18).toString('hex'));});
 create();res.redirect('/admin');
});
app.post('/admin/close',admin,(req,res)=>{const r=currentRound();if(r)db.prepare("UPDATE rounds SET status='closed' WHERE id=?").run(r.id);res.redirect('/admin');});
app.post('/admin/reveal',admin,(req,res)=>{const r=currentRound();if(r)db.prepare("UPDATE rounds SET status='revealed' WHERE id=?").run(r.id);res.redirect('/admin');});
app.get('/vote/:token',(req,res)=>{
 const t=db.prepare('SELECT * FROM tokens WHERE token=?').get(req.params.token);if(!t)return res.status(404).render('message',{title:'رمز غير صالح',message:'تأكد من رمز المشاركة.'});
 const r=db.prepare('SELECT * FROM rounds WHERE id=?').get(t.round_id);if(t.used)return res.render('message',{title:'تم استخدام الرمز',message:'هذا الرمز صوّت مسبقاً ولا يمكن استخدامه مرة ثانية.'});if(r.status!=='open')return res.render('message',{title:'التصويت مغلق',message:'التصويت لهذه الجولة غير متاح حالياً.'});
 const players=db.prepare('SELECT id,name FROM players WHERE round_id=? ORDER BY id').all(r.id);res.render('vote',{players,token:t.token});
});
app.post('/vote/:token',(req,res)=>{
 const t=db.prepare('SELECT * FROM tokens WHERE token=?').get(req.params.token);if(!t||t.used)return res.status(400).render('message',{title:'تعذر التصويت',message:'الرمز غير صالح أو مستخدم مسبقاً.'});
 const r=db.prepare('SELECT * FROM rounds WHERE id=?').get(t.round_id);if(!r||r.status!=='open')return res.render('message',{title:'التصويت مغلق',message:'انتهت فترة التصويت.'});
 let picks=[req.body.p1,req.body.p2,req.body.p3].map(Number);if(picks.some(x=>!Number.isInteger(x))||new Set(picks).size!==3)return res.status(400).render('message',{title:'اختيار غير مكتمل',message:'اختَر ثلاثة أسماء مختلفة بالضبط.'});
 const valid=db.prepare(`SELECT id,is_mafia FROM players WHERE round_id=? AND id IN (?,?,?)`).all(r.id,...picks);if(valid.length!==3)return res.status(400).render('message',{title:'اختيار غير صالح',message:'حدّث الصفحة وحاول مرة ثانية.'});
 const correct=valid.filter(p=>p.is_mafia).length;
 const save=db.transaction(()=>{db.prepare('INSERT INTO votes(round_id,token_id,picks,correct) VALUES (?,?,?,?)').run(r.id,t.id,JSON.stringify(picks),correct);db.prepare('UPDATE tokens SET used=1 WHERE id=?').run(t.id);});save();
 const message=correct===3?'مبروك! عرفت المافيا الثلاثة وتستحق جائزة 5 دنانير.':correct===2?'مبروك! عرفت اثنين من المافيا وتستحق كوب سحلب مجاني.':'يعطيك العافية على المشاركة!';res.render('message',{title:'تم تسجيل تصويتك',message});
});
app.get('/results',admin,(req,res)=>{const r=currentRound();if(!r)return res.render('message',{title:'لا توجد جولة',message:'أنشئ جولة أولاً.'});const players=db.prepare('SELECT name,is_mafia FROM players WHERE round_id=?').all(r.id);const votes=db.prepare('SELECT correct,COUNT(*) n FROM votes WHERE round_id=? GROUP BY correct').all(r.id);res.render('results',{round:r,players,votes});});
app.listen(PORT,()=>console.log(`SIGMA MAFIA listening on ${PORT}`));
