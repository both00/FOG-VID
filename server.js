require("dotenv").config();
const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const multer = require("multer");
const helmet = require("helmet");
const morgan = require("morgan");
const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");

const app = express();
const PORT = process.env.PORT || 10000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)
    ? { rejectUnauthorized: false } : false
});
const s3Ready = !!(process.env.S3_ENDPOINT && process.env.S3_BUCKET &&
  process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY && process.env.S3_PUBLIC_URL);
const s3 = s3Ready ? new S3Client({
  region: process.env.S3_REGION || "auto",
  endpoint: process.env.S3_ENDPOINT,
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY }
}) : null;

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(morgan("tiny"));
app.use(express.json({limit:"2mb"}));
app.use(express.urlencoded({extended:true}));
app.use(session({
  store: new PgSession({ pool, tableName:"user_sessions", createTableIfMissing:true }),
  secret: process.env.SESSION_SECRET || "development-only-change-this",
  resave:false, saveUninitialized:false,
  cookie:{ httpOnly:true, sameSite:"lax", secure:process.env.NODE_ENV==="production", maxAge:30*24*60*60*1000 }
}));
app.use(passport.initialize());
app.use(passport.session());
app.use(express.static(path.join(__dirname,"public")));
app.use("/media/local", express.static(path.join(__dirname,"uploads")));

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try { const r=await pool.query("SELECT id,email,username,display_name,avatar,bio,created_at FROM users WHERE id=$1",[id]); done(null,r.rows[0]||false); }
  catch(e){done(e);}
});

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_CALLBACK_URL) {
  passport.use(new GoogleStrategy({
    clientID:process.env.GOOGLE_CLIENT_ID, clientSecret:process.env.GOOGLE_CLIENT_SECRET,
    callbackURL:process.env.GOOGLE_CALLBACK_URL, scope:["profile","email"]
  }, async (_at,_rt,profile,done) => {
    try {
      const email=(profile.emails?.[0]?.value||"").toLowerCase();
      if(!email) return done(null,false);
      let r=await pool.query("SELECT * FROM users WHERE lower(email)=lower($1)",[email]);
      let user=r.rows[0];
      if(!user){
        const username=await uniqueUsername(profile.displayName||email.split("@")[0]);
        r=await pool.query("INSERT INTO users(email,username,display_name,email_verified,auth_provider,avatar) VALUES($1,$2,$3,true,'google',$4) RETURNING *",
          [email,username,profile.displayName||username,profile.photos?.[0]?.value||null]);
        user=r.rows[0];
      } else if(!user.email_verified) {
        await pool.query("UPDATE users SET email_verified=true WHERE id=$1",[user.id]);
      }
      done(null,user);
    } catch(e){done(e);}
  }));
}

async function initDb(){
 await pool.query(`
 CREATE TABLE IF NOT EXISTS users(
  id BIGSERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,password_hash TEXT,avatar TEXT,banner TEXT,bio TEXT DEFAULT '',
  email_verified BOOLEAN DEFAULT false,auth_provider TEXT DEFAULT 'email',
  created_at TIMESTAMPTZ DEFAULT now(),is_admin BOOLEAN DEFAULT false,suspended BOOLEAN DEFAULT false
 );
 CREATE TABLE IF NOT EXISTS email_codes(
  id BIGSERIAL PRIMARY KEY,email TEXT NOT NULL,code_hash TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,
  attempts INT DEFAULT 0,created_at TIMESTAMPTZ DEFAULT now()
 );
 CREATE INDEX IF NOT EXISTS email_codes_email_idx ON email_codes(email);
 CREATE TABLE IF NOT EXISTS videos(
  id BIGSERIAL PRIMARY KEY,user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,description TEXT DEFAULT '',media_url TEXT NOT NULL,thumbnail_url TEXT,
  duration INT DEFAULT 0,visibility TEXT DEFAULT 'public',kind TEXT DEFAULT 'video',
  views BIGINT DEFAULT 0,likes BIGINT DEFAULT 0,created_at TIMESTAMPTZ DEFAULT now(),
  status TEXT DEFAULT 'ready'
 );
 CREATE INDEX IF NOT EXISTS videos_created_idx ON videos(created_at DESC);
 CREATE TABLE IF NOT EXISTS subscriptions(
  subscriber_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  channel_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(subscriber_id,channel_id),CHECK(subscriber_id<>channel_id)
 );
 CREATE TABLE IF NOT EXISTS video_likes(
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(user_id,video_id)
 );
 CREATE TABLE IF NOT EXISTS comments(
  id BIGSERIAL PRIMARY KEY,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,parent_id BIGINT REFERENCES comments(id) ON DELETE CASCADE,
  body TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT now()
 );
 CREATE TABLE IF NOT EXISTS playlists(
  id BIGSERIAL PRIMARY KEY,user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,description TEXT DEFAULT '',is_public BOOLEAN DEFAULT true,created_at TIMESTAMPTZ DEFAULT now()
 );
 CREATE TABLE IF NOT EXISTS playlist_videos(
  playlist_id BIGINT REFERENCES playlists(id) ON DELETE CASCADE,
  video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,position INT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(playlist_id,video_id)
 );
 CREATE TABLE IF NOT EXISTS watch_history(
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  watched_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(user_id,video_id)
 );
 CREATE TABLE IF NOT EXISTS watch_later(
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(user_id,video_id)
 );
 CREATE TABLE IF NOT EXISTS notifications(
  id BIGSERIAL PRIMARY KEY,user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  actor_id BIGINT REFERENCES users(id) ON DELETE CASCADE,kind TEXT NOT NULL,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  read BOOLEAN DEFAULT false,created_at TIMESTAMPTZ DEFAULT now()
 );
 CREATE TABLE IF NOT EXISTS reports(
  id BIGSERIAL PRIMARY KEY,reporter_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,reason TEXT NOT NULL,status TEXT DEFAULT 'open',
  created_at TIMESTAMPTZ DEFAULT now()
 );
 CREATE TABLE IF NOT EXISTS video_views(
  id BIGSERIAL PRIMARY KEY,video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  viewer_id BIGINT REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ DEFAULT now()
 );
 `);
}
function cleanUsername(s){return String(s||"user").toLowerCase().replace(/[^a-z0-9_]/g,"").slice(0,24)||"user";}
async function uniqueUsername(s){
 let base=cleanUsername(s),name=base,n=1;
 while((await pool.query("SELECT 1 FROM users WHERE username=$1",[name])).rowCount) name=(base.slice(0,19)+n++);
 return name;
}
const transporter = process.env.SMTP_HOST ? nodemailer.createTransport({
 host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:String(process.env.SMTP_SECURE)==="true",
 auth:process.env.SMTP_USER?{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}:undefined
}) : null;
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const requireAuth=(req,res,next)=>req.user?next():res.status(401).json({error:"Please sign in."});
const requireAdmin=(req,res,next)=>req.user?.is_admin?next():res.status(403).json({error:"Admin access required."});
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:(Number(process.env.MAX_UPLOAD_MB)||500)*1024*1024}});
function publicUser(u){return {id:u.id,username:u.username,displayName:u.display_name,avatar:u.avatar,banner:u.banner,bio:u.bio,createdAt:u.created_at};}
function videoSelect(){return `SELECT v.*,u.username,u.display_name,u.avatar,
 (SELECT count(*) FROM subscriptions s WHERE s.channel_id=u.id) AS subscribers
 FROM videos v JOIN users u ON u.id=v.user_id`;}
async function saveMedia(file,prefix){
 const ext=path.extname(file.originalname||"").slice(0,10)||".bin";
 const key=`${prefix}/${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
 if(s3Ready){
  await s3.send(new PutObjectCommand({Bucket:process.env.S3_BUCKET,Key:key,Body:file.buffer,ContentType:file.mimetype}));
  return `${process.env.S3_PUBLIC_URL.replace(/\/$/,"")}/${key}`;
 }
 const dir=path.join(__dirname,"uploads",prefix);fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,path.basename(key)),file.buffer);
 return `/media/local/${prefix}/${path.basename(key)}`;
}
function validEmail(e){return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e||"");}

app.get("/api/health",(_req,res)=>res.json({ok:true,service:"FOG VID",storage:s3Ready?"object-storage":"local-ephemeral"}));
app.get("/api/me",(req,res)=>res.json({user:req.user?publicUser(req.user):null,googleEnabled:!!process.env.GOOGLE_CLIENT_ID, microsoftConfigured:false,fogIdConfigured:!!process.env.FOG_ID_ISSUER}));

app.post("/api/auth/register",asyncRoute(async(req,res)=>{
 const email=String(req.body.email||"").trim().toLowerCase(),username=cleanUsername(req.body.username),
 displayName=String(req.body.displayName||username).trim().slice(0,50),password=String(req.body.password||"");
 if(!validEmail(email))return res.status(400).json({error:"Enter a valid email."});
 if(password.length<10)return res.status(400).json({error:"Password must be at least 10 characters."});
 if(String(req.body.username||"").length<3)return res.status(400).json({error:"Username must be at least 3 characters."});
 if((await pool.query("SELECT 1 FROM users WHERE lower(email)=lower($1) OR username=$2",[email,username])).rowCount)
  return res.status(409).json({error:"Email or username is already registered."});
 if(!transporter)return res.status(503).json({error:"Email verification is not configured yet. Add SMTP settings in Render."});
 await pool.query("DELETE FROM email_codes WHERE email=$1",[email]);
 const code=String(crypto.randomInt(100000,1000000)),hash=await bcrypt.hash(code,10);
 await pool.query("INSERT INTO email_codes(email,code_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')",[email,hash]);
 await transporter.sendMail({from:process.env.SMTP_FROM||process.env.SMTP_USER,to:email,subject:"Your FOG VID verification code",
  text:`Your FOG VID verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
  html:`<div style="font-family:Arial;background:#111;color:#fff;padding:28px"><h1>FOG VID</h1><p>Your verification code:</p><h2 style="letter-spacing:8px">${code}</h2><p>Expires in 10 minutes.</p></div>`});
 req.session.pendingRegistration={email,username,displayName,passwordHash:await bcrypt.hash(password,12)};
 res.json({ok:true,message:"Verification code sent. Check your email."});
}));
app.post("/api/auth/verify",asyncRoute(async(req,res)=>{
 const pending=req.session.pendingRegistration,code=String(req.body.code||"").trim();
 if(!pending)return res.status(400).json({error:"Start registration again."});
 const r=await pool.query("SELECT * FROM email_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1",[pending.email]);
 if(!r.rowCount)return res.status(400).json({error:"Code expired. Request another."});
 const row=r.rows[0];
 if(new Date(row.expires_at)<new Date()||row.attempts>=5)return res.status(400).json({error:"Code expired or too many attempts."});
 await pool.query("UPDATE email_codes SET attempts=attempts+1 WHERE id=$1",[row.id]);
 if(!(await bcrypt.compare(code,row.code_hash)))return res.status(400).json({error:"Incorrect verification code."});
 const u=await pool.query("INSERT INTO users(email,username,display_name,password_hash,email_verified) VALUES($1,$2,$3,$4,true) RETURNING *",
  [pending.email,pending.username,pending.displayName,pending.passwordHash]);
 await pool.query("DELETE FROM email_codes WHERE email=$1",[pending.email]);
 delete req.session.pendingRegistration;req.login(u.rows[0],err=>{if(err)throw err;res.json({ok:true,user:publicUser(u.rows[0])});});
}));
app.post("/api/auth/login",asyncRoute(async(req,res)=>{
 const email=String(req.body.email||"").trim().toLowerCase(),password=String(req.body.password||"");
 const r=await pool.query("SELECT * FROM users WHERE lower(email)=lower($1)",[email]),u=r.rows[0];
 if(!u||!u.password_hash||!(await bcrypt.compare(password,u.password_hash)))return res.status(401).json({error:"Email or password is incorrect."});
 if(!u.email_verified)return res.status(403).json({error:"Verify your email first."});
 if(u.suspended)return res.status(403).json({error:"This account is suspended."});
 req.login(u,err=>{if(err)throw err;res.json({ok:true,user:publicUser(u)});});
}));
app.post("/api/auth/logout",(req,res)=>req.logout(()=>req.session.destroy(()=>res.json({ok:true}))));
app.get("/auth/google", (req,res,next)=>{if(!process.env.GOOGLE_CLIENT_ID)return res.status(503).send("Google sign-in is not configured.");passport.authenticate("google")(req,res,next);});
app.get("/auth/google/callback",(req,res,next)=>passport.authenticate("google",{failureRedirect:"/?authError=google"})(req,res,()=>res.redirect("/")));

app.get("/api/videos",asyncRoute(async(req,res)=>{
 const q=String(req.query.q||"").slice(0,100),kind=req.query.kind;
 const params=[],where=["v.visibility='public'","v.status='ready'"];
 if(q){params.push(`%${q}%`);where.push(`(v.title ILIKE $${params.length} OR v.description ILIKE $${params.length} OR u.username ILIKE $${params.length})`);}
 if(["video","short"].includes(kind)){params.push(kind);where.push(`v.kind=$${params.length}`);}
 const limit=Math.min(Math.max(Number(req.query.limit)||24,1),50),offset=Math.max(Number(req.query.offset)||0,0);
 const r=await pool.query(`${videoSelect()} WHERE ${where.join(" AND ")} ORDER BY v.created_at DESC LIMIT ${limit} OFFSET ${offset}`,params);
 res.json({videos:r.rows});
}));
app.get("/api/videos/:id",asyncRoute(async(req,res)=>{
 const r=await pool.query(`${videoSelect()} WHERE v.id=$1 AND (v.visibility='public' OR v.user_id=$2)`,[req.params.id,req.user?.id||null]);
 if(!r.rowCount)return res.status(404).json({error:"Video not found."});
 const v=r.rows[0];await pool.query("UPDATE videos SET views=views+1 WHERE id=$1",[v.id]);
 if(req.user){await pool.query("INSERT INTO watch_history(user_id,video_id) VALUES($1,$2) ON CONFLICT(user_id,video_id) DO UPDATE SET watched_at=now()",[req.user.id,v.id]);}
 res.json({video:v});
}));
app.post("/api/videos",requireAuth,upload.fields([{name:"video",maxCount:1},{name:"thumbnail",maxCount:1}]),asyncRoute(async(req,res)=>{
 const file=req.files?.video?.[0];if(!file)return res.status(400).json({error:"Choose a video file."});
 if(!file.mimetype.startsWith("video/"))return res.status(400).json({error:"Only video files are accepted."});
 const title=String(req.body.title||"").trim().slice(0,120);if(!title)return res.status(400).json({error:"Title is required."});
 const media=await saveMedia(file,"videos"),thumb=req.files?.thumbnail?.[0]?await saveMedia(req.files.thumbnail[0],"thumbnails"):null;
 const kind=req.body.kind==="short"?"short":"video",visibility=["public","unlisted","private"].includes(req.body.visibility)?req.body.visibility:"public";
 const r=await pool.query("INSERT INTO videos(user_id,title,description,media_url,thumbnail_url,visibility,kind) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
  [req.user.id,title,String(req.body.description||"").slice(0,5000),media,thumb,visibility,kind]);
 res.json({ok:true,video:r.rows[0]});
}));
app.put("/api/videos/:id",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("UPDATE videos SET title=$1,description=$2,visibility=$3 WHERE id=$4 AND user_id=$5 RETURNING *",
 [String(req.body.title||"").slice(0,120),String(req.body.description||"").slice(0,5000),["public","unlisted","private"].includes(req.body.visibility)?req.body.visibility:"public",req.params.id,req.user.id]);
 if(!r.rowCount)return res.status(404).json({error:"Video not found."});res.json({video:r.rows[0]});
}));
app.delete("/api/videos/:id",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("DELETE FROM videos WHERE id=$1 AND (user_id=$2 OR $3=true) RETURNING id",[req.params.id,req.user.id,!!req.user.is_admin]);
 if(!r.rowCount)return res.status(404).json({error:"Video not found."});res.json({ok:true});
}));
app.post("/api/videos/:id/like",requireAuth,asyncRoute(async(req,res)=>{
 const exists=await pool.query("SELECT 1 FROM video_likes WHERE user_id=$1 AND video_id=$2",[req.user.id,req.params.id]);
 if(exists.rowCount)await pool.query("DELETE FROM video_likes WHERE user_id=$1 AND video_id=$2",[req.user.id,req.params.id]);
 else await pool.query("INSERT INTO video_likes(user_id,video_id) VALUES($1,$2)",[req.user.id,req.params.id]);
 const c=await pool.query("SELECT count(*) FROM video_likes WHERE video_id=$1",[req.params.id]);
 await pool.query("UPDATE videos SET likes=$1 WHERE id=$2",[c.rows[0].count,req.params.id]);res.json({liked:!exists.rowCount,likes:Number(c.rows[0].count)});
}));
app.get("/api/videos/:id/comments",asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT c.*,u.username,u.display_name,u.avatar FROM comments c JOIN users u ON u.id=c.user_id WHERE c.video_id=$1 ORDER BY c.created_at DESC LIMIT 100",[req.params.id]);res.json({comments:r.rows});
}));
app.post("/api/videos/:id/comments",requireAuth,asyncRoute(async(req,res)=>{
 const body=String(req.body.body||"").trim().slice(0,2000);if(!body)return res.status(400).json({error:"Comment cannot be empty."});
 const r=await pool.query("INSERT INTO comments(video_id,user_id,parent_id,body) VALUES($1,$2,$3,$4) RETURNING *",[req.params.id,req.user.id,req.body.parentId||null,body]);res.json({comment:r.rows[0]});
}));
app.post("/api/videos/:id/report",requireAuth,asyncRoute(async(req,res)=>{
 await pool.query("INSERT INTO reports(reporter_id,video_id,reason) VALUES($1,$2,$3)",[req.user.id,req.params.id,String(req.body.reason||"Other").slice(0,200)]);res.json({ok:true});
}));
app.get("/api/channels/:username",asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT id,username,display_name,avatar,banner,bio,created_at FROM users WHERE username=$1",[req.params.username]);
 if(!r.rowCount)return res.status(404).json({error:"Channel not found."});
 const u=r.rows[0],subs=await pool.query("SELECT count(*) FROM subscriptions WHERE channel_id=$1",[u.id]);
 const vids=await pool.query(`${videoSelect()} WHERE v.user_id=$1 AND (v.visibility='public' OR v.user_id=$2) ORDER BY v.created_at DESC`,[u.id,req.user?.id||null]);
 res.json({channel:{...publicUser(u),subscribers:Number(subs.rows[0].count)},videos:vids.rows});
}));
app.post("/api/channels/:id/subscribe",requireAuth,asyncRoute(async(req,res)=>{
 if(String(req.user.id)===String(req.params.id))return res.status(400).json({error:"You cannot subscribe to yourself."});
 const ex=await pool.query("SELECT 1 FROM subscriptions WHERE subscriber_id=$1 AND channel_id=$2",[req.user.id,req.params.id]);
 if(ex.rowCount)await pool.query("DELETE FROM subscriptions WHERE subscriber_id=$1 AND channel_id=$2",[req.user.id,req.params.id]);
 else await pool.query("INSERT INTO subscriptions(subscriber_id,channel_id) VALUES($1,$2)",[req.user.id,req.params.id]);
 const c=await pool.query("SELECT count(*) FROM subscriptions WHERE channel_id=$1",[req.params.id]);res.json({subscribed:!ex.rowCount,subscribers:Number(c.rows[0].count)});
}));
app.get("/api/subscriptions",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT u.id,u.username,u.display_name,u.avatar FROM subscriptions s JOIN users u ON u.id=s.channel_id WHERE s.subscriber_id=$1 ORDER BY s.created_at DESC",[req.user.id]);res.json({channels:r.rows});
}));
app.get("/api/library/history",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`${videoSelect()} JOIN watch_history h ON h.video_id=v.id WHERE h.user_id=$1 ORDER BY h.watched_at DESC LIMIT 200`,[req.user.id]);res.json({videos:r.rows});
}));
app.delete("/api/library/history",requireAuth,asyncRoute(async(req,res)=>{await pool.query("DELETE FROM watch_history WHERE user_id=$1",[req.user.id]);res.json({ok:true});}));
app.get("/api/library/liked",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`${videoSelect()} JOIN video_likes l ON l.video_id=v.id WHERE l.user_id=$1 ORDER BY l.created_at DESC`,[req.user.id]);res.json({videos:r.rows});
}));
app.get("/api/library/watch-later",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query(`${videoSelect()} JOIN watch_later w ON w.video_id=v.id WHERE w.user_id=$1 ORDER BY w.created_at DESC`,[req.user.id]);res.json({videos:r.rows});
}));
app.post("/api/library/watch-later/:id",requireAuth,asyncRoute(async(req,res)=>{
 const ex=await pool.query("SELECT 1 FROM watch_later WHERE user_id=$1 AND video_id=$2",[req.user.id,req.params.id]);
 if(ex.rowCount)await pool.query("DELETE FROM watch_later WHERE user_id=$1 AND video_id=$2",[req.user.id,req.params.id]);
 else await pool.query("INSERT INTO watch_later(user_id,video_id) VALUES($1,$2)",[req.user.id,req.params.id]);
 res.json({saved:!ex.rowCount});
}));
app.get("/api/playlists",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT p.*,(SELECT count(*) FROM playlist_videos pv WHERE pv.playlist_id=p.id) AS video_count FROM playlists p WHERE p.user_id=$1 ORDER BY p.created_at DESC",[req.user.id]);res.json({playlists:r.rows});
}));
app.post("/api/playlists",requireAuth,asyncRoute(async(req,res)=>{
 const title=String(req.body.title||"").trim().slice(0,100);if(!title)return res.status(400).json({error:"Playlist title required."});
 const r=await pool.query("INSERT INTO playlists(user_id,title,description,is_public) VALUES($1,$2,$3,$4) RETURNING *",[req.user.id,title,String(req.body.description||"").slice(0,1000),req.body.isPublic!==false]);res.json({playlist:r.rows[0]});
}));
app.post("/api/playlists/:id/videos/:videoId",requireAuth,asyncRoute(async(req,res)=>{
 const p=await pool.query("SELECT id FROM playlists WHERE id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!p.rowCount)return res.status(404).json({error:"Playlist not found."});
 await pool.query("INSERT INTO playlist_videos(playlist_id,video_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[req.params.id,req.params.videoId]);res.json({ok:true});
}));
app.get("/api/playlists/:id",asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT p.*,u.username,u.display_name FROM playlists p JOIN users u ON u.id=p.user_id WHERE p.id=$1 AND (p.is_public=true OR p.user_id=$2)",[req.params.id,req.user?.id||null]);
 if(!r.rowCount)return res.status(404).json({error:"Playlist not found."});
 const v=await pool.query(`${videoSelect()} JOIN playlist_videos pv ON pv.video_id=v.id WHERE pv.playlist_id=$1 ORDER BY pv.position,pv.created_at`,[req.params.id]);res.json({playlist:r.rows[0],videos:v.rows});
}));
app.get("/api/notifications",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT n.*,u.username,u.display_name FROM notifications n LEFT JOIN users u ON u.id=n.actor_id WHERE n.user_id=$1 ORDER BY n.created_at DESC LIMIT 100",[req.user.id]);res.json({notifications:r.rows});
}));
app.get("/api/studio",requireAuth,asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT id,title,views,likes,visibility,kind,created_at FROM videos WHERE user_id=$1 ORDER BY created_at DESC",[req.user.id]);
 const totals=await pool.query("SELECT count(*) videos,coalesce(sum(views),0) views,coalesce(sum(likes),0) likes FROM videos WHERE user_id=$1",[req.user.id]);
 res.json({videos:r.rows,totals:totals.rows[0]});
}));
app.get("/api/admin/reports",requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 const r=await pool.query("SELECT r.*,u.username,v.title FROM reports r JOIN users u ON u.id=r.reporter_id LEFT JOIN videos v ON v.id=r.video_id ORDER BY r.created_at DESC");res.json({reports:r.rows});
}));
app.patch("/api/admin/reports/:id",requireAuth,requireAdmin,asyncRoute(async(req,res)=>{
 await pool.query("UPDATE reports SET status=$1 WHERE id=$2",[req.body.status==="closed"?"closed":"open",req.params.id]);res.json({ok:true});
}));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.use((err,req,res,next)=>{console.error(err);if(res.headersSent)return next(err);res.status(err.code==="LIMIT_FILE_SIZE"?413:500).json({error:err.code==="LIMIT_FILE_SIZE"?"File is too large.":"Server error. Check Render logs."});});

initDb().then(()=>app.listen(PORT,()=>console.log(`FOG VID listening on ${PORT}`))).catch(e=>{console.error("Database initialization failed",e);process.exit(1);});
