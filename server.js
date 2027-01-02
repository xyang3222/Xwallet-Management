require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const admin = require('firebase-admin');
const path = require('path');
const axios = require('axios'); 
const speakeasy = require('speakeasy');
const qrcode = require('qrcode');
const multer = require('multer');
const FormData = require('form-data');
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024, files: 3 } });

// Validate uploaded image bytes (not only the filename or client-supplied MIME type).
// Existing upload endpoints in this server accept image evidence/photos only.
function isAllowedImageFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) return false;
  const name = String(file.originalname || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (!['jpg', 'jpeg', 'png'].includes(ext)) return false;
  const b = file.buffer;
  const isJpeg = b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const isPng = b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (ext === 'png') return isPng && (!file.mimetype || file.mimetype === 'image/png');
  return isJpeg && (!file.mimetype || file.mimetype === 'image/jpeg' || file.mimetype === 'image/jpg');
}
function withImageUpload(parser) {
  return (req, res, next) => parser(req, res, err => {
    if (err) {
      const tooLarge = err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_FILE_COUNT';
      return res.status(tooLarge ? 413 : 400).json({ ok: false, error: tooLarge ? 'file-too-large-or-too-many-files' : 'invalid-upload' });
    }
    const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
    if (files.some(file => file.size > 10 * 1024 * 1024 || !isAllowedImageFile(file))) {
      return res.status(400).json({ ok: false, error: 'only-valid-jpg-jpeg-png-images-up-to-10mb-are-allowed' });
    }
    return next();
  });
}
  

const app = express();
// Railway/edge reverse proxy: trust the single platform proxy so req.ip resolves
// to the originating client instead of the internal proxy address.
app.set('trust proxy', 1);
app.disable('etag');
app.use(cors());
app.use(express.json({ limit: '16mb' }));

const PORT = process.env.PORT || 8080;

/* ---------------------------------------------------------
   Telegram Loan Notify Function
--------------------------------------------------------- */
async function sendLoanToTelegram(text, photos = []) {
  const token = process.env.LOAN_TELEGRAM_BOT_TOKEN;
  const chats = (process.env.LOAN_TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean);

  if (!token || chats.length === 0) {
    console.error('❌ Loan Telegram bot not configured');
    return;
  }

  for (const chatId of chats) {
    try {
      // 先发文字
      await axios.post(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          chat_id: chatId,
          text,
          parse_mode: 'HTML'
        },
        { timeout: 10000 }
      );

      // 再发图片
      for (const photo of photos) {
        if (!photo) continue;

        const fd = new FormData();
        fd.append('chat_id', chatId);
        fd.append('photo', photo.buffer, {
          filename: photo.originalname || 'loan.jpg'
        });

        await axios.post(
          `https://api.telegram.org/bot${token}/sendPhoto`,
          fd,
          { headers: fd.getHeaders(), timeout: 15000 }
        );
      }

    } catch (err) {
      console.error(`Telegram loan send error for chat ${chatId}:`, err.response?.data || err.message);
    }
  }
}

/* ---------------------------------------------------------
   Multi-Platform Telegram Config Cache
--------------------------------------------------------- */
const platformConfigCache = {};

function getPlatformConfig(name) {
  try {
    const key = String(name || 'default').trim();
    if (platformConfigCache[key]) return platformConfigCache[key];

    const tokenEnv = `PLATFORM_${key.toUpperCase()}_BOT_TOKEN`;
    const chatIdsEnv = `PLATFORM_${key.toUpperCase()}_CHAT_IDS`;

    const token = process.env[tokenEnv] || (key === 'default' ? process.env.TELEGRAM_BOT_TOKEN || '' : '');
    const chatIds = (process.env[chatIdsEnv] || (key === 'default' ? process.env.TELEGRAM_CHAT_IDS || '' : '')).split(',').filter(Boolean);

    // Recharge-specific
    const rechargeToken = key === 'default'
      ? (process.env.RECHARGE_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '')
      : '';
    const rechargeChats = key === 'default'
      ? (process.env.RECHARGE_TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean)
      : [];
    // Withdraw-specific
    const withdrawToken = key === 'default'
      ? (process.env.WITHDRAW_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '')
      : '';
    const withdrawChats = key === 'default'
      ? (process.env.WITHDRAW_TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean)
      : [];
    // Trade-specific
    const tradeToken = key === 'default'
      ? (process.env.TRADE_TELEGRAM_BOT_TOKEN || process.env.TRADE_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '')
      : '';
    const tradeChats = key === 'default'
      ? (process.env.TRADE_TELEGRAM_CHAT_IDS || process.env.TRADE_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean)
      : [];
    // PLAN-specific
    const planToken = key === 'default'
      ? (process.env.PLAN_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '')
      : '';
    const planChats = key === 'default'
      ? (process.env.PLAN_TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean)
      : [];
    // Loan-specific
    const loanToken = key === 'default'
      ? (process.env.LOAN_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '')
      : '';
    const loanChats = key === 'default'
      ? (process.env.LOAN_TELEGRAM_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean)
      : [];

    const config = {
      platform_id: key,
      bot_token: token,
      chat_ids: chatIds,
      recharge_bot_token: rechargeToken,
      recharge_chat_ids: rechargeChats,
      withdraw_bot_token: withdrawToken,
      withdraw_chat_ids: withdrawChats,
      trade_bot_token: tradeToken,
      trade_chat_ids: tradeChats,
      plan_bot_token: planToken,
      plan_chat_ids: planChats,
      loan_bot_token: loanToken,
      loan_chat_ids: loanChats
    };

    // Also resolve a display name: look for PLATFORM_<NAME>_NAME or capitalize key
    const nameEnv = `PLATFORM_${key.toUpperCase()}_NAME`;
    config.platform_name = process.env[nameEnv] || (key === 'default' ? 'Default' : key.toUpperCase());

    platformConfigCache[key] = config;
    console.log('[PLATFORM] Loaded config for:', key, 'token:', token ? '***' : 'MISSING', 'chats:', chatIds.length);
    return config;
  } catch (e) {
    console.error('[PLATFORM] getPlatformConfig error:', e.message);
    return { platform_id: String(name || 'default'), bot_token: '', chat_ids: [], recharge_bot_token: '', recharge_chat_ids: [], withdraw_bot_token: '', withdraw_chat_ids: [], trade_bot_token: '', trade_chat_ids: [], plan_bot_token: '', plan_chat_ids: [], loan_bot_token: '', loan_chat_ids: [], platform_name: String(name || 'Default') };
  }
}

async function sendPlatformTelegram(platformId, message, photoData, type = '') {
  try {
    // 1. 先从内存 cache 查
    let cfg = getPlatformConfig(platformId);

    // 2. 如果 cache 没有 token，从 Firebase platforms 表查
    if ((!cfg.bot_token || cfg.chat_ids.length === 0) && db && platformId !== 'default') {
      try {
        const snap = await db.ref(`platforms/${platformId}`).once('value');
        if (snap.exists()) {
          const p = snap.val();
          const fbToken = String(p.bot_token || '').trim();
          const fbChats = String(p.chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          const fbRechargeToken = String(p.recharge_bot_token || '').trim();
          const fbRechargeChats = String(p.recharge_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          const fbWithdrawToken = String(p.withdraw_bot_token || '').trim();
          const fbWithdrawChats = String(p.withdraw_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          const fbTradeToken = String(p.trade_bot_token || '').trim();
          const fbTradeChats = String(p.trade_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          const fbPlanToken = String(p.plan_bot_token || '').trim();
          const fbPlanChats = String(p.plan_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          const fbLoanToken = String(p.loan_bot_token || '').trim();
          const fbLoanChats = String(p.loan_chat_ids || '').split(',').map(s => s.trim()).filter(Boolean);
          if (fbToken && fbChats.length > 0) {
            cfg = {
              platform_id: platformId,
              bot_token: fbToken,
              chat_ids: fbChats,
              recharge_bot_token: fbRechargeToken,
              recharge_chat_ids: fbRechargeChats,
              withdraw_bot_token: fbWithdrawToken,
              withdraw_chat_ids: fbWithdrawChats,
              trade_bot_token: fbTradeToken,
              trade_chat_ids: fbTradeChats,
              plan_bot_token: fbPlanToken,
              plan_chat_ids: fbPlanChats,
              loan_bot_token: fbLoanToken,
              loan_chat_ids: fbLoanChats,
              platform_name: p.name || platformId
            };
            // 回写内存 cache，后续调用直接命中
            platformConfigCache[platformId] = cfg;
            console.log('[PLATFORM] Loaded config from Firebase for:', platformId, 'token:', cfg.bot_token ? '***' : 'MISSING', 'chats:', fbChats.length);
          }
        }
      } catch (e) {
        console.error('[PLATFORM] Firebase lookup error for', platformId, ':', e.message);
      }
    }

    // Select type-specific or fallback token/chat_ids
    let activeToken = cfg.bot_token;
    let activeChatIds = cfg.chat_ids;
    if (type === 'recharge') {
      activeToken = cfg.recharge_bot_token || cfg.bot_token;
      activeChatIds = (cfg.recharge_chat_ids && cfg.recharge_chat_ids.length > 0) ? cfg.recharge_chat_ids : cfg.chat_ids;
    } else if (type === 'withdraw') {
      activeToken = cfg.withdraw_bot_token || cfg.bot_token;
      activeChatIds = (cfg.withdraw_chat_ids && cfg.withdraw_chat_ids.length > 0) ? cfg.withdraw_chat_ids : cfg.chat_ids;
    } else if (type === 'trade') {
      activeToken = cfg.trade_bot_token || cfg.bot_token;
      activeChatIds = (cfg.trade_chat_ids && cfg.trade_chat_ids.length > 0) ? cfg.trade_chat_ids : cfg.chat_ids;
    } else if (type === 'plan') {
      activeToken = cfg.plan_bot_token || cfg.bot_token;
      activeChatIds = (cfg.plan_chat_ids && cfg.plan_chat_ids.length > 0) ? cfg.plan_chat_ids : cfg.chat_ids;
    } else if (type === 'loan') {
      activeToken = cfg.loan_bot_token || cfg.bot_token;
      activeChatIds = (cfg.loan_chat_ids && cfg.loan_chat_ids.length > 0) ? cfg.loan_chat_ids : cfg.chat_ids;
    }

    if (!activeToken || activeChatIds.length === 0) {
      // 3. 最终 fallback 到 default
      if (platformId !== 'default') {
        console.log('[PLATFORM] No config for', platformId, 'falling back to default');
        return sendPlatformTelegram('default', message, photoData, type);
      }
      return;
    }
    const text = String(message || '').slice(0, 4096);
    for (const chatId of activeChatIds) {
      try {
        await axios.post(
          `https://api.telegram.org/bot${activeToken}/sendMessage`,
          { chat_id: chatId, text, parse_mode: 'HTML' },
          { timeout: 10000 }
        );
      } catch (err) {
        console.error(`[PLATFORM] TG send error for ${cfg.platform_id} chat ${chatId}:`, err.response?.data || err.message);
      }
      // 发送图片（如果有）
      if (photoData && photoData.buffer) {
        try {
          const fd = new FormData();
          fd.append('chat_id', chatId);
          fd.append('photo', photoData.buffer, {
            filename: photoData.filename || 'proof.jpg'
          });
          await axios.post(
            `https://api.telegram.org/bot${activeToken}/sendPhoto`,
            fd,
            { headers: fd.getHeaders ? fd.getHeaders() : { 'Content-Type': 'multipart/form-data' }, timeout: 15000 }
          );
        } catch (err) {
          console.error(`[PLATFORM] TG sendPhoto error for ${cfg.platform_id} chat ${chatId}:`, err.response?.data || err.message);
        }
      }
    }
  } catch (e) {
    console.error('[PLATFORM] sendPlatformTelegram error:', e.message);
  }
}

/* --------------------- Global safety handlers --------------------- */
process.on('unhandledRejection', (reason, p) => {
  console.error('UNHANDLED REJECTION at: Promise', p, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION', err);
});
// 生成 2FA 密钥和二维码
app.post('/api/admin/generate-2fa', async (req, res) => {
  const { adminId } = req.body;

  if (!adminId) {
    return res.status(400).json({ ok: false, message: '管理员账号不能为空' });
  }

  try {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !await isValidAdminToken(auth.slice(7).trim()))
      return res.status(403).json({ok:false,message:'无权绑定'});
    const token = auth.slice(7).trim();
    const actorTokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    const targetSnap = await db.ref(`admins/${adminId}`).once('value');
    const target = targetSnap.exists() ? (targetSnap.val() || {}) : null;
    if (!target) return res.status(404).json({ok:false,message:'账号不存在'});
    if (!actorId || (actor.isSuper !== true && adminId !== actorId && !(await isAdminInSubtree(String(adminId), actorId))))
      return res.status(403).json({ok:false,message:'你无权绑定上级管理员账号'});
    // 查询管理员昵称
    let nickname = '';
    const adminSnap = await db.ref(`admins/${adminId}`).once('value');
    if (adminSnap.exists()) {
      nickname = adminSnap.val().nickname || adminId;
    }

    const name = nickname ? `管理后台-${nickname}` : '管理后台';
    const secret = speakeasy.generateSecret({ name });

    // 写入待验证密钥
    await db.ref(`admins/${adminId}/2fa_pending_secret`).set(secret.base32);

    qrcode.toDataURL(secret.otpauth_url, function (err, qr_code) {
      if (err) {
        return res.status(500).json({ ok: false, message: '二维码生成失败' });
      }
      res.json({
        ok: true,
        qr_code: qr_code,
        secret: secret.base32
      });
    });
  } catch (e) {
    console.error('generate-2fa error', e);
    return res.status(500).json({ ok: false, message: '服务器错误' });
  }
});

// 验证 2FA 验证码
app.post('/api/admin/verify-2fa', async (req, res) => {
  const { adminId, code } = req.body;

  if (!adminId || !code) {
    return res.status(400).json({ ok: false, message: '管理员账号和验证码不能为空' });
  }

  try {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !await isValidAdminToken(auth.slice(7).trim()))
      return res.status(403).json({ok:false,message:'无权绑定'});
    const token = auth.slice(7).trim();
    const actorTokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    const targetSnap = await db.ref(`admins/${adminId}`).once('value');
    const target = targetSnap.exists() ? (targetSnap.val() || {}) : null;
    if (!target) return res.status(404).json({ok:false,message:'账号不存在'});
    if (!actorId || (actor.isSuper !== true && adminId !== actorId && !(await isAdminInSubtree(String(adminId), actorId))))
      return res.status(403).json({ok:false,message:'你无权绑定上级管理员账号'});
    const secretSnap = await db.ref(`admins/${adminId}/2fa_pending_secret`).once('value');
    if (!secretSnap.exists()) {
      return res.status(400).json({ ok: false, message: '请先生成2FA密钥' });
    }

    const secret = secretSnap.val();
    const verified = speakeasy.totp.verify({
      secret: secret,
      encoding: 'base32',
      token: code
    });

    if (verified) {
      await db.ref(`admins/${adminId}/_2fa_secret`).set(secret);
      await db.ref(`admins/${adminId}/_2fa_bound`).set(true);
      await db.ref(`admins/${adminId}/2fa_pending_secret`).remove();
      return res.json({ ok: true, message: '2FA绑定成功' });
    } else {
      return res.status(400).json({ ok: false, message: '验证码错误' });
    }
  } catch (e) {
    console.error('verify-2fa error', e);
    return res.status(500).json({ ok: false, message: '服务器错误' });
  }
});
/* ---------------------------------------------------------
   Middleware
--------------------------------------------------------- */
app.use(cors({
  origin: '*',
  methods: ['GET','POST','OPTIONS'],
  allowedHeaders: ['Content-Type','x-user-id','x-userid','Authorization','X-User-Id']
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname,'public')));

/* ---------------------------------------------------------
   Firebase RTDB init (optional)
--------------------------------------------------------- */
let db = null;
try {
  const admin = require('firebase-admin');
  if (process.env.FIREBASE_SERVICE_ACCOUNT && process.env.FIREBASE_DATABASE_URL) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DATABASE_URL
    });
    db = admin.database();
    console.log('✅ Firebase RTDB connected');
  } else {
    console.warn('⚠️ Firebase ENV missing');
  }
} catch (e) {
  console.warn('❌ Firebase init failed:', e.message);
}

/* ---------------------------------------------------------
   Firebase readiness / health check
   Railway must not report the backend healthy when RTDB is unavailable.
--------------------------------------------------------- */
app.get('/health', async (_req, res) => {
  if (!db) {
    return res.status(503).json({
      ok: false,
      service: 'crypto-management',
      firebase: { configured: false, connected: false },
      error: 'Firebase is not initialized. Check FIREBASE_SERVICE_ACCOUNT and FIREBASE_DATABASE_URL.'
    });
  }

  try {
    // A read against Firebase confirms that credentials, URL and RTDB access work.
    await db.ref('.info/serverTimeOffset').once('value');
    return res.status(200).json({
      ok: true,
      service: 'crypto-management',
      firebase: { configured: true, connected: true }
    });
  } catch (error) {
    console.error('[HEALTH] Firebase connectivity check failed:', error.message);
    return res.status(503).json({
      ok: false,
      service: 'crypto-management',
      firebase: { configured: true, connected: false },
      error: 'Firebase connection check failed'
    });
  }
});

/* ---------------------------------------------------------
   Helpers
--------------------------------------------------------- */
function now(){ return Date.now(); }
function usTime(ts){ return new Date(ts).toLocaleString('en-US',{ timeZone:'America/New_York' }); }
function genOrderId(prefix){ return `${prefix || 'ORD'}-${now()}-${Math.floor(1000+Math.random()*9000)}`; }
function safeNumber(v, fallback=0){
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function isSafeUid(uid){
  if(!uid || typeof uid !== 'string') return false;
  if(/[.#$\[\]]/.test(uid)) return false;
  if(uid.indexOf('{{') !== -1 || uid.indexOf('}}') !== -1) return false;
  if(uid.length < 2 || uid.length > 512) return false;
  return true;
}

// Use the same canonical Wallet Login Password created by /api/user/set-password.
// Older records may have the plaintext value under legacy wallet-login keys or only a bcrypt hash.
async function verifyWalletLoginPassword(user, candidate){
  const input = String(candidate == null ? '' : candidate);
  if(!input || input.length > 256) return false;
  const settings = user && user.settings && typeof user.settings === 'object' ? user.settings : {};
  const plainCandidates = [
    settings.loginPassword,
    user && user.loginPassword,
    user && user.walletLoginPassword,
    settings.walletLoginPassword,
    settings.walletPassword
  ];
  for(const stored of plainCandidates){
    if(stored === undefined || stored === null || String(stored) === '') continue;
    const a=Buffer.from(input), b=Buffer.from(String(stored));
    if(a.length===b.length && a.length>0 && crypto.timingSafeEqual(a,b)) return true;
  }
  const hashCandidates = [user && user.passwordHash, user && user.loginPasswordHash, user && user.walletPasswordHash, settings.loginPasswordHash];
  for(const hash of hashCandidates){
    if(!hash) continue;
    try{ if(await bcrypt.compare(input,String(hash))) return true; }catch(_){}
  }
  return false;
}
function hashPhrase(phrase) {
  return crypto.createHash('sha256').update(String(phrase).trim().toLowerCase()).digest('hex');
}
async function ensureUserExists(uid){
  if(!db) return;
  if(!isSafeUid(uid)) return;

  const ref = db.ref(`users/${uid}`);
  const snap = await ref.once('value');

  if(snap.exists()) return;

  const ts = now();
  await ref.update({
  userid: uid,
  wallet: "",
  balance: 0,

  created: ts,        // 注册时间
  loginTime: ts,      // 上线时间
  lastOnline: ts,     // 最后在线

  updated: ts
 });
}

// ================================
// USDT 价格缓存（CoinGecko）
// ================================
const PRICE_CACHE = {
  USDT: 1
};

// CoinGecko 币种映射（常用 + 可无限扩展）
const COINGECKO_IDS = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  BNB: 'binancecoin',
  SOL: 'solana',
  XRP: 'ripple',
  ADA: 'cardano',
  DOGE: 'dogecoin',
  TRX: 'tron',
  AVAX: 'avalanche-2',
  DOT: 'polkadot',
  MATIC: 'matic-network',
  LTC: 'litecoin',
  BCH: 'bitcoin-cash',
  LINK: 'chainlink',
  ATOM: 'cosmos',
  ETC: 'ethereum-classic',
  FIL: 'filecoin',
  ICP: 'internet-computer',
  APT: 'aptos',
  ARB: 'arbitrum',
  OP: 'optimism',
  NEAR: 'near',
  EOS: 'eos',
  XTZ: 'tezos',
  XLM: 'stellar',
  SAND: 'the-sandbox',
  MANA: 'decentraland',
  APE: 'apecoin',
  AXS: 'axie-infinity',
  GALA: 'gala',
  FTM: 'fantom',
  RUNE: 'thorchain',
  KAVA: 'kava',
  CRV: 'curve-dao-token',
  UNI: 'uniswap',
  AAVE: 'aave',
  CAKE: 'pancakeswap-token',
  DYDX: 'dydx',
  INJ: 'injective-protocol',
  SUI: 'sui'
};

// 拉取 CoinGecko 行情（稳定，不封云）
async function fetchCoinGeckoPrices(){
  try{
    const ids = Object.values(COINGECKO_IDS).join(',');
    const res = await axios.get(
      'https://api.coingecko.com/api/v3/simple/price',
      {
        params: {
          ids,
          vs_currencies: 'usd'
        },
        timeout: 10000
      }
    );

    for(const [symbol, id] of Object.entries(COINGECKO_IDS)){
      const price = res.data[id]?.usd;
      if(price && price > 0){
        PRICE_CACHE[symbol] = price;
      }
    }

    PRICE_CACHE.USDT = 1;
    console.log('[PRICE] CoinGecko updated:', Object.keys(PRICE_CACHE).length);

  }catch(e){
    console.log('[PRICE] CoinGecko error:', e.message);
  }
}

// 启动 & 定时刷新（10 秒一次，后台足够）
fetchCoinGeckoPrices();
setInterval(fetchCoinGeckoPrices, 10000);

// ================================
// USDT 估算工具（统一）
// ================================
function getUSDTPrice(coin){
  if(!coin) return null;
  return PRICE_CACHE[String(coin).toUpperCase()] || null;
}

function calcEstimateUSDT(amount, coin){
  const p = getUSDTPrice(coin);
  if(!p) return null;
  return Number((safeNumber(amount, 0) * p).toFixed(4));
}
/* ---------------------------------------------------------
   SSE utilities
   - Used by: recharge page, withdraw page, buy/sell, and
     🔔 notification bell (main page listens for update events
     with typeName 'recharge'/'withdraw' to show notifications)
--------------------------------------------------------- */
global.__sseClients = global.__sseClients || [];

function sendSSE(res, payloadStr, eventName){
  try {
    if (res.finished || (res.connection && res.connection.destroyed)) return false;
    if (eventName) res.write(`event: ${eventName}\n`);
    res.write(`data: ${payloadStr}\n\n`);
    return true;
  } catch(e){
    return false;
  }
}

function broadcastSSE(payloadObj){
  const payload = JSON.stringify(payloadObj);
  const toKeep = [];
  global.__sseClients.forEach(client => {
    try {
      const { res, uid } = client;
      if (!res || (res.finished || (res.connection && res.connection.destroyed))) {
        return;
      }
      const eventName = payloadObj && payloadObj.type ? String(payloadObj.type) : null;

      if (payloadObj && payloadObj.order && payloadObj.order.userId) {
        if (uid === null || uid === undefined || String(uid) === String(payloadObj.order.userId)) {
          const ok = sendSSE(res, payload, eventName);
          if (ok) toKeep.push(client);
        } else {
          toKeep.push(client);
        }
      } else if (payloadObj && payloadObj.userId) {
        if (uid === null || uid === undefined || String(uid) === String(payloadObj.userId)) {
          const ok = sendSSE(res, payload, eventName);
          if (ok) toKeep.push(client);
        } else {
          toKeep.push(client);
        }
      } else {
        const ok = sendSSE(res, payload, eventName);
        if (ok) toKeep.push(client);
      }
    } catch(e){}
  });
  global.__sseClients = toKeep;
}

// Read only the requested user's orders. The two indexed queries preserve legacy records
// that stored the owner in either `userId` or `user`.
async function queryOrdersForUser(type, uid){
  if(!db) throw new Error('firebase-unavailable');
  const ref = db.ref(`orders/${type}`);
  const [byUserId, byLegacyUser, byLegacyUid] = await Promise.all([
    ref.orderByChild('userId').equalTo(String(uid)).once('value'),
    ref.orderByChild('user').equalTo(String(uid)).once('value'),
    ref.orderByChild('uid').equalTo(String(uid)).once('value')
  ]);
  const found = new Map();
  for(const snap of [byUserId, byLegacyUser, byLegacyUid]){
    const value = snap.exists() ? snap.val() : null;
    if(!value) continue;
    if(Array.isArray(value)){
      value.forEach((order, index)=>{
        if(order && (String(order.userId||'')===String(uid) || String(order.user||'')===String(uid) || String(order.uid||'')===String(uid))) found.set(String(index), order);
      });
    }else{
      Object.entries(value).forEach(([key, order])=>{
        if(order && (String(order.userId||'')===String(uid) || String(order.user||'')===String(uid) || String(order.uid||'')===String(uid))) found.set(key, order);
      });
    }
  }
  return Array.from(found.values());
}

// Build a complete, user-scoped snapshot while excluding credentials and secrets.
function sanitizeXwRecoveryValue(value, depth=0){
  if(depth>12||value===null||value===undefined)return value===undefined?null:value;
  if(Array.isArray(value))return value.slice(0,50000).map(v=>sanitizeXwRecoveryValue(v,depth+1));
  if(typeof value!=='object')return value;
  const blocked=/(?:password|passwd|secret|token|otp|recoveryhash|privatekey|mnemonic|seedphrase|deviceSessions|sessionToken|apiKey|authCredential|twoFactorSecret)/i;
  const out={};
  for(const [key,val] of Object.entries(value)){
    if(blocked.test(key))continue;
    out[key]=sanitizeXwRecoveryValue(val,depth+1);
  }
  return out;
}
async function buildXwAccountSnapshot(uid){
  const userSnap=await db.ref(`users/${uid}`).once('value');
  if(!userSnap.exists())return null;
  const rawUser=userSnap.val()||{};
  const types=['recharge','withdraw','buysell','swap','plan','loans'];
  const results=await Promise.all(types.map(type=>queryOrdersForUser(type,uid)));
  const orders={recharge:[],withdraw:[],buysell:[],swap:[],plan:[],loans:[],transfers:[]};
  types.forEach((type,index)=>{orders[type]=sanitizeXwRecoveryValue(sortByTimeDesc(results[index]||[]))||[];});
  const transferRaw=rawUser.internalTransfers||{};
  orders.transfers=Object.values(transferRaw).filter(Boolean).sort((a,b)=>Number(b.timestamp||0)-Number(a.timestamp||0));
  const portfolio=await calcPortfolio(uid);
  const [profileSnap,referralSnap,commissionSnap]=await Promise.all([
    db.ref(`profiles/${uid}`).once('value'),
    db.ref(`referrals/${uid}`).once('value'),
    db.ref(`commission_logs/${uid}`).once('value')
  ]);
  const safeUser=sanitizeXwRecoveryValue(rawUser)||{};
  const relatedData={
    profile:sanitizeXwRecoveryValue(profileSnap.val()||{}),
    referrals:sanitizeXwRecoveryValue(referralSnap.val()||{}),
    commissionLogs:sanitizeXwRecoveryValue(commissionSnap.val()||{})
  };
  const balance=safeNumber(rawUser.balance,0);
  const rewardState={
    checkinRecords:sanitizeXwRecoveryValue(rawUser.checkinRecords||{}),
    dailyCheckinState:sanitizeXwRecoveryValue(rawUser.dailyCheckinState||null),
    signIn:rawUser.signIn===true,
    luckyWheelRecords:sanitizeXwRecoveryValue(rawUser.luckyWheelRecords||{}),
    rouletteSpinConsumed:String(rawUser.rouletteSpinConsumed||'')
  };
  return {ok:true,uid,userExists:true,balance,portfolio,orders,settings:safeUser.settings||{},userData:safeUser,transfers:sanitizeXwRecoveryValue(transferRaw)||{},relatedData,rewardState,syncedAt:Date.now()};
}

async function calcPortfolio(uid){
  const port = {};
  const [buysellOrders, swapOrders, transferSnap] = await Promise.all([
    queryOrdersForUser('buysell', uid),
    queryOrdersForUser('swap', uid),
    db.ref(`users/${uid}/internalTransfers`).once('value')
  ]);
  for(const o of buysellOrders){
    const coin = String(o.coin || '').toUpperCase();
    const qty = Number(o.coinQty || o.qty || o.quantity || 0);
    const isBuy = String(o.side || o.tradeType || o.type || '').toLowerCase() === 'buy';
    if(coin && qty > 0) port[coin] = (port[coin] || 0) + (isBuy ? qty : -qty);
  }
  for(const o of swapOrders){
    const scoin = String(o.coin || '').toUpperCase();
    const samt = Number(o.amount || 0);
    const uamt = Number(o.usdtAmount || 0);
    if(scoin && samt > 0) port[scoin] = (port[scoin] || 0) - samt;
    if(uamt > 0) port.USDT = (port.USDT || 0) + uamt;
  }
  const transferRows = transferSnap.exists() ? Object.values(transferSnap.val() || {}) : [];
  for(const t of transferRows){
    if(!t || !t.coin || String(t.coin).toUpperCase()==='USDT') continue;
    const coin=String(t.coin).toUpperCase(), amount=Number(t.amount||0), fee=Number(t.fee||0);
    if(!Number.isFinite(amount)||amount<=0) continue;
    if(t.direction==='sent') port[coin]=(port[coin]||0)-amount-fee;
    if(t.direction==='received') port[coin]=(port[coin]||0)+amount;
  }
  const filtered = {};
  for(const [coin, qty] of Object.entries(port)){
    if(qty > 0.0000001) filtered[coin] = Number(qty.toFixed(6));
  }
  return filtered;
}

function objToSortedArray(objOrNull){
  if(!objOrNull) return [];
  try {
    const arr = Object.values(objOrNull);
    return arr.sort((a,b)=> (b.timestamp||b.time||0) - (a.timestamp||a.time||0));
  } catch(e){
    return [];
  }
}

/* ---------------------------------------------------------
   Root
--------------------------------------------------------- */
app.get('/', (_,res)=> res.send('✅ NEXBIT Backend (RTDB) Running'));

/* ---------------------------------------------------------
   Basic user sync
--------------------------------------------------------- */
app.post('/api/users/sync', async (req, res) => {
  try {
    const { userid, userId, invitedBy } = req.body;
    const uid = String(userid || userId || '').trim();
    if(!uid || !isSafeUid(uid)) return res.status(400).json({ ok:false, message:'invalid uid' });
    if(!db) return res.status(503).json({ ok:false, userExists:false, error:'firebase-unavailable' });

    const userRef = db.ref('users/' + uid);
    const createdSnap = await userRef.child('created').once('value');
    const createdVal = createdSnap.exists() ? createdSnap.val() : null;
    const created = (createdVal !== null && createdVal !== undefined) ? createdVal : now();
    const balanceSnap = await userRef.child('balance').once('value');

    const balance = safeNumber(balanceSnap.exists() ? balanceSnap.val() : 0, 0);

const userSnap = await userRef.once('value');
const oldData = userSnap.val() || {};

// ===================================
// ✅ 防止覆盖上级关系
// ===================================

const updateData = {

  userid: uid,

  created,
  updated: now(),
  balance,

  loginTime: now(),
  lastOnline: now()

};

// 只有第一次才允许绑定上级
if (
    invitedBy &&
    !oldData.invitedBy &&
    invitedBy !== uid
) {

    updateData.invitedBy = invitedBy;

    console.log(
      '推荐关系绑定成功:',
      uid,
      '->',
      invitedBy
    );
}

await userRef.update(updateData);
    // =====================================
// ✅ 自动创建下级列表
// =====================================
if (
    invitedBy &&
    !oldData.invitedBy &&
    invitedBy !== uid
) {

    await db.ref(`referrals/${invitedBy}/${uid}`).set({

        uid,
        createdAt: Date.now()

    });

    console.log(
        '下级列表创建成功:',
        invitedBy,
        '->',
        uid
    );
}

    const verifiedSnap = await userRef.once('value');
    if (!verifiedSnap.exists()) return res.status(503).json({ ok:false, uid, userExists:false, error:'user-sync-not-confirmed' });
    const verifiedUser = verifiedSnap.val() || {};
    return res.json({
      ok:true,
      uid,
      userExists:true,
      balance:safeNumber(verifiedUser.balance, 0),
      syncedAt:now()
    });
  } catch(e){
    console.error('users sync error', e);
    return res.status(500).json({ ok:false, userExists:false, error:'users-sync-failed' });
  }
});
app.post('/api/users/online', async (req,res)=>{
  try{

    const { userid, userId } = req.body;
    const uid = userid || userId;

    if(!uid){
      return res.json({ok:false,message:'no uid'});
    }

    if(!db){
      return res.json({ok:true,message:'no-db'});
    }

    const ref = db.ref('users/' + uid);

    await ref.update({
      lastOnline: now()
    });

    res.json({ok:true});

  }catch(e){
    console.error('online error',e);
    res.json({ok:false});
  }
});
// ===== X-WALLET private account recovery backup =====
// The browser generates a high-entropy proprietary 12-word recovery phrase.
// Only its SHA-256 hash reaches this server; the phrase itself is never stored or logged.
app.post('/api/recovery/snapshot/backup', async (req,res)=>{
  try{
    if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const userId=String(req.body&&req.body.userId||'').trim();
    const phraseHash=String(req.body&&req.body.phraseHash||'').toLowerCase();
    const password=String(req.body&&req.body.password||'');
    if(!isSafeUid(userId)||!/^[a-f0-9]{64}$/.test(phraseHash)||!password)return res.status(400).json({ok:false,error:'invalid-recovery-request'});
    const userSnap=await db.ref(`users/${userId}`).once('value');
    if(!userSnap.exists())return res.status(404).json({ok:false,error:'account-not-found'});
    if(!(await verifyWalletLoginPassword(userSnap.val()||{},password)))return res.status(401).json({ok:false,error:'wallet-password-incorrect'});
    const snapshot=await buildXwAccountSnapshot(userId);
    if(!snapshot)return res.status(404).json({ok:false,error:'account-not-found'});
    const encoded=JSON.stringify(snapshot);
    if(encoded.length>8*1024*1024)return res.status(413).json({ok:false,error:'account-backup-too-large-contact-support'});
    const created=now();
    const userRef=db.ref(`users/${userId}`);
    const oldHashSnap=await userRef.child('recoveryHash').once('value');
    const oldHash=String(oldHashSnap.val()||'').toLowerCase();
    const ref=db.ref(`recovery/${phraseHash}`);
    const existing=await ref.once('value');
    if(existing.exists()&&String((existing.val()||{}).userId||'')!==userId)return res.status(409).json({ok:false,error:'recovery-phrase-already-registered'});
    await ref.set({userId,created,snapshotVersion:2,snapshot});
    const verify=await ref.once('value');
    const saved=verify.val()||{};
    if(saved.userId!==userId||!saved.snapshot||saved.snapshot.uid!==userId)return res.status(503).json({ok:false,error:'backup-write-not-confirmed'});
    // Switch the account pointer only after the new phrase record is confirmed.
    await userRef.child('recoveryHash').set(phraseHash);
    // Revoke every prior recovery record for this UID after the new phrase is active.
    // This also cleans up orphaned older hashes left by previous backup versions.
    const priorRecords=await db.ref('recovery').orderByChild('userId').equalTo(userId).once('value');
    const revokeUpdates={};
    priorRecords.forEach(child=>{
      if(child.key!==phraseHash) revokeUpdates[`recovery/${child.key}`]=null;
    });
    if(oldHash && oldHash!==phraseHash) revokeUpdates[`recovery/${oldHash}`]=null;
    if(Object.keys(revokeUpdates).length) await db.ref().update(revokeUpdates);
    return res.json({ok:true,snapshotVersion:2,recordCounts:Object.fromEntries(Object.entries(snapshot.orders).map(([k,v])=>[k,Array.isArray(v)?v.length:0])),created});
  }catch(e){console.error('[XW recovery backup] failed:',String(e.message||e).slice(0,180));return res.status(500).json({ok:false,error:'recovery-backup-failed'});}
});

app.post('/api/recovery/snapshot/restore',async(req,res)=>{
  try{
    if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const phraseHash=String(req.body&&req.body.phraseHash||'').toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(phraseHash))return res.status(400).json({ok:false,error:'invalid-recovery-phrase'});
    const snap=await db.ref(`recovery/${phraseHash}`).once('value');
    if(!snap.exists())return res.status(404).json({ok:false,error:'recovery-phrase-not-found'});
    const record=snap.val()||{},backupSnapshot=record.snapshot||{};
    const recoveredUid=String(record.userId||'');
    if(!isSafeUid(recoveredUid)||backupSnapshot.uid!==recoveredUid||backupSnapshot.userExists===false){
      return res.status(409).json({ok:false,error:'recovery-backup-incomplete-contact-support'});
    }
    // A phrase is valid only while it is the account's currently active recovery credential.
    // This prevents an old phrase from being accepted if an orphaned record remains.
    const activeHashSnap=await db.ref(`users/${recoveredUid}/recoveryHash`).once('value');
    if(String(activeHashSnap.val()||'').toLowerCase()!==phraseHash){
      return res.status(401).json({ok:false,error:'recovery-phrase-revoked'});
    }
    // Firebase is the live source of truth. Rebuild every supported account category
    // instead of restoring a stale browser-local copy of the original backup.
    const snapshot=await buildXwAccountSnapshot(recoveredUid);
    const requiredOrderTypes=['recharge','withdraw','buysell','swap','plan','loans'];
    if(!snapshot||snapshot.userExists!==true||!Number.isFinite(Number(snapshot.balance))||
       !snapshot.portfolio||typeof snapshot.portfolio!=='object'||
       !snapshot.userData||typeof snapshot.userData!=='object'||
       !snapshot.transfers||typeof snapshot.transfers!=='object'||
       !snapshot.rewardState||typeof snapshot.rewardState!=='object'||
       !snapshot.orders||requiredOrderTypes.some(type=>!Array.isArray(snapshot.orders[type]))||
       !Array.isArray(snapshot.orders.transfers)){
      return res.status(409).json({ok:false,error:'recovery-account-snapshot-incomplete'});
    }
    // Recovery must establish a real device session. The previous implementation
    // returned account data but only set browser sessionStorage flags, so the next
    // authenticated sync could not prove this device was authorized.
    const sessionId=crypto.randomBytes(16).toString('hex');
    const sessionToken=crypto.randomBytes(32).toString('hex');
    const sessionRef=db.ref(`users/${recoveredUid}/deviceSessions/${sessionId}`);
    await sessionRef.set({
      status:'active',tokenHash:crypto.createHash('sha256').update(sessionToken).digest('hex'),
      createdAt:Date.now(),lastSeenAt:Date.now(),label:String(req.body&&req.body.deviceLabel||'Mobile recovery device').slice(0,100),
      userAgent:String(req.headers['user-agent']||'').slice(0,240),authMethod:'recovery-phrase'
    });
    const sessionCheck=await sessionRef.once('value');
    const storedSession=sessionCheck.val()||{};
    const expectedTokenHash=crypto.createHash('sha256').update(sessionToken).digest('hex');
    if(storedSession.status!=='active'||storedSession.tokenHash!==expectedTokenHash){
      await sessionRef.remove().catch(()=>{});
      return res.status(503).json({ok:false,error:'recovery-device-session-not-saved'});
    }
    res.set('Cache-Control','no-store');
    res.set('Pragma','no-cache');
    return res.json({...snapshot,ok:true,userExists:true,restoredFromBackup:true,
      snapshotVersion:Number(record.snapshotVersion||1),
      deviceSession:{sessionId,sessionToken}});
  }catch(e){console.error('[XW recovery restore] failed:',String(e.message||e).slice(0,180));return res.status(500).json({ok:false,error:'recovery-restore-failed'});}
});

// Authenticated desktop snapshot for QR pairing. UID alone is not sufficient:
// the one-time QR approval must have created this active device session.
app.get('/api/device-sync/:uid',async(req,res)=>{
  try{
    if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const uid=String(req.params.uid||'').trim();
    const sessionId=String(req.headers['x-xw-device-session']||'');
    const sessionToken=String(req.headers['x-xw-device-token']||'');
    if(!isSafeUid(uid)||!/^[a-f0-9]{32}$/i.test(sessionId)||!/^[a-f0-9]{64}$/i.test(sessionToken))return res.status(401).json({ok:false,error:'device-session-required'});
    const sessionSnap=await db.ref(`users/${uid}/deviceSessions/${sessionId}`).once('value');
    const session=sessionSnap.val()||{};
    const suppliedHash=crypto.createHash('sha256').update(sessionToken).digest('hex');
    const stored=String(session.tokenHash||'');
    const a=Buffer.from(suppliedHash),b=Buffer.from(stored);
    if(session.status!=='active'||a.length!==b.length||!a.length||!crypto.timingSafeEqual(a,b))return res.status(401).json({ok:false,error:'device-session-invalid'});
    await db.ref(`users/${uid}/deviceSessions/${sessionId}/lastSeenAt`).set(Date.now());
    const snapshot=await buildXwAccountSnapshot(uid);
    if(!snapshot)return res.status(404).json({ok:false,uid,userExists:false,error:'user-not-found'});
    res.set('Cache-Control','no-store');
    return res.json(snapshot);
  }catch(e){console.error('[XW device sync] failed:',String(e.message||e).slice(0,180));return res.status(500).json({ok:false,error:'device-sync-failed'});}
});

// ===== X-WALLET internal transfer support (same Firebase account ledger) =====
app.get('/api/internal-transfer/qr', async (req,res)=>{
  try{
    const uid=String(req.query.uid||'').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ok:false,error:'invalid-uid'});
    const qrDataUrl=await qrcode.toDataURL(JSON.stringify({type:'xwallet-transfer',uid}),{errorCorrectionLevel:'H',margin:2,width:320,color:{dark:'#071226',light:'#FFFFFF'}});
    return res.json({ok:true,uid,qrDataUrl});
  }catch(e){console.error('/api/internal-transfer/qr error',e);return res.status(500).json({ok:false,error:'qr-generation-failed'});}
});

app.post('/api/internal-transfer', async(req,res)=>{
  let debitApplied=false,creditApplied=false,senderBalanceRef=null,receiverBalanceRef=null,senderLockRef=null,lockToken='',requestRef=null,requestId='',senderUid='',receiverUid='',coin='',amount=0,totalDebit=0;
  try{
    if(!db) return res.status(503).json({ok:false,error:'database-unavailable'});
    senderUid=String(req.body.fromUid||'').trim();receiverUid=String(req.body.toUid||'').trim();coin=String(req.body.coin||'').trim().toUpperCase();amount=Number(req.body.amount);requestId=String(req.body.requestId||'').trim();
    if(!/^[A-Za-z0-9_-]{8,100}$/.test(requestId))return res.status(400).json({ok:false,error:'Invalid transfer request. Please retry.'});
    if(!isSafeUid(senderUid)||!isSafeUid(receiverUid)||!/^[A-Za-z0-9_-]{4,128}$/.test(senderUid)||!/^[A-Za-z0-9_-]{4,128}$/.test(receiverUid)||senderUid===receiverUid)return res.status(400).json({ok:false,error:'Invalid recipient UID'});
    if(!/^[A-Z0-9]{2,12}$/.test(coin))return res.status(400).json({ok:false,error:'Invalid asset'});
    if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({ok:false,error:'Enter a valid amount'});
    const [fromSnap,toSnap]=await Promise.all([db.ref(`users/${senderUid}`).once('value'),db.ref(`users/${receiverUid}`).once('value')]);
    if(!fromSnap.exists())return res.status(404).json({ok:false,error:'Sender account not found'});
    if(!toSnap.exists())return res.status(404).json({ok:false,error:'Recipient account not found'});
    const fromUser=fromSnap.val()||{};
    requestRef=db.ref(`internal_transfer_requests/${requestId}`);
    const reserve=await requestRef.transaction(current=>{if(current&&current.status==='success')return;if(current&&current.status==='processing'&&Number(current.updatedAt||0)>Date.now()-120000)return;return{status:'processing',fromUid:senderUid,toUid:receiverUid,coin,amount,updatedAt:Date.now()}});
    if(!reserve.committed){const existing=(await requestRef.once('value')).val()||{};if(existing.status==='success')return res.json({ok:true,duplicate:true,...(existing.result||{})});return res.status(409).json({ok:false,error:'This transfer request is already processing. Please wait and check your order history.'})}
    const price=coin==='USDT'?1:Number(getUSDTPrice(coin));if(!Number.isFinite(price)||price<=0)throw new Error('Asset price is temporarily unavailable. Please try again.');
    const usdValue=amount*price,feeRate=usdValue<1000?0.005:(usdValue<5000?0.01:0.015),fee=Number((amount*feeRate).toFixed(8));totalDebit=Number((amount+fee).toFixed(8));
    const transferId='IT'+Date.now().toString(36).toUpperCase()+crypto.randomBytes(5).toString('hex').toUpperCase();
    if(coin==='USDT'){
      senderBalanceRef=db.ref(`users/${senderUid}/balance`);receiverBalanceRef=db.ref(`users/${receiverUid}/balance`);
      const debit=await senderBalanceRef.transaction(v=>{const n=Number(v||0);return n+1e-10>=totalDebit?Number((n-totalDebit).toFixed(8)):undefined});if(!debit.committed)throw new Error('Insufficient available USDT balance including transfer fee');debitApplied=true;
      const credit=await receiverBalanceRef.transaction(v=>Number(((Number(v)||0)+amount).toFixed(8)));if(!credit.committed)throw new Error('Unable to credit recipient balance');creditApplied=true;
    }else{
      senderLockRef=db.ref(`users/${senderUid}/internalTransferLocks/${coin}`);lockToken=uuidv4();
      const lock=await senderLockRef.transaction(current=>{if(current&&Number(current.expiresAt||0)>Date.now())return;return{token:lockToken,expiresAt:Date.now()+30000}});if(!lock.committed)throw new Error('Another transfer for this asset is being processed. Please retry shortly.');
      // Re-read the server-calculated Trade holdings while the per-asset lock is held.
      // Never trust the amount/asset list sent by the browser for non-USDT transfers.
      const portfolio = await calcPortfolio(senderUid);
      const available = Number(portfolio[coin] || 0);
      if (!Number.isFinite(available) || available <= 0 || available + 1e-10 < totalDebit) {
        throw new Error(`Insufficient ${coin} holdings`);
      }
    }
    const ts=Date.now(),record={orderId:transferId,transferId,requestId,fromUid:senderUid,toUid:receiverUid,coin,amount:Number(amount.toFixed(8)),fee,totalDebit,feeRate,usdValue:Number(usdValue.toFixed(2)),status:'success',timestamp:ts,createdAt:ts};
    const updates={};updates[`orders/transfers/${transferId}`]=record;updates[`users/${senderUid}/internalTransfers/${transferId}`]={...record,direction:'sent'};updates[`users/${receiverUid}/internalTransfers/${transferId}`]={...record,direction:'received'};updates[`internal_transfer_requests/${requestId}`]={status:'success',fromUid:senderUid,toUid:receiverUid,coin,amount,transferId,updatedAt:Date.now(),result:{transferId,coin,amount:record.amount,fee,totalDebit,status:'success'}};
    try{await db.ref().update(updates)}catch(writeError){if(creditApplied)await receiverBalanceRef.transaction(v=>Number(((Number(v)||0)-amount).toFixed(8)));if(debitApplied)await senderBalanceRef.transaction(v=>Number(((Number(v)||0)+totalDebit).toFixed(8)));debitApplied=false;creditApplied=false;throw writeError}
    broadcastSSE({type:'internal-transfer',userId:senderUid,order:record,direction:'sent'});broadcastSSE({type:'internal-transfer',userId:receiverUid,order:record,direction:'received'});
    if(coin==='USDT'){
      broadcastSSE({type:'balance',userId:senderUid,balance:Number((Number((await senderBalanceRef.once('value')).val())||0).toFixed(8)),source:'internal-transfer'});
      broadcastSSE({type:'balance',userId:receiverUid,balance:Number((Number((await receiverBalanceRef.once('value')).val())||0).toFixed(8)),source:'internal-transfer'});
    }else{
      const [senderPortfolio,receiverPortfolio]=await Promise.all([calcPortfolio(senderUid),calcPortfolio(receiverUid)]);
      broadcastSSE({type:'balance',userId:senderUid,portfolio:senderPortfolio,source:'internal-transfer'});
      broadcastSSE({type:'balance',userId:receiverUid,portfolio:receiverPortfolio,source:'internal-transfer'});
    }
    return res.json({ok:true,transferId,coin,amount:record.amount,fee,totalDebit,feeRate,usdValue:record.usdValue});
  }catch(e){
    if(creditApplied&&receiverBalanceRef){try{await receiverBalanceRef.transaction(v=>Number(((Number(v)||0)-amount).toFixed(8)))}catch(x){console.error('[internal-transfer] receiver rollback failed',x.message)}}
    if(debitApplied&&senderBalanceRef){try{await senderBalanceRef.transaction(v=>Number(((Number(v)||0)+totalDebit).toFixed(8)))}catch(x){console.error('[internal-transfer] sender rollback failed',x.message)}}
    if(requestRef&&requestId){try{await requestRef.update({status:'failed',error:String(e.message||'transfer-failed').slice(0,180),updatedAt:Date.now()})}catch(x){}}
    console.error('/api/internal-transfer error',e);const message=String(e.message||'Transfer failed');return res.status(/Insufficient|unavailable|processing|retry/i.test(message)?400:500).json({ok:false,error:message});
  }finally{if(senderLockRef&&lockToken){try{await senderLockRef.transaction(current=>current&&current.token===lockToken?null:undefined)}catch(e){}}}
});

// ===== 统一同步端点：余额 + 持仓 + 所有订单（钱包页用） =====
app.get('/api/sync/:uid', async (req, res) => {
  const startedAt = Date.now();
  try {
    const uid = String(req.params.uid || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });

    const [userSnap, balanceSnap, settingsSnap] = await Promise.all([
      db.ref(`users/${uid}`).once('value'),
      db.ref(`users/${uid}/balance`).once('value'),
      db.ref(`users/${uid}/settings`).once('value')
    ]);
    if (!userSnap.exists()) return res.status(404).json({ ok:false, uid, userExists:false, error:'user-not-found' });

    const orderTypes = ['recharge', 'withdraw', 'buysell', 'swap', 'plan', 'loans'];
    const grouped = { recharge:[], withdraw:[], buysell:[], swap:[], plan:[], loans:[], transfers:[] };
    const snapshots = await Promise.all(orderTypes.map(type => queryOrdersForUser(type, uid)));
    const portfolioMap = {};

    for(let i=0; i<orderTypes.length; i++){
      const type = orderTypes[i];
      const orders = snapshots[i];
      for(const order of orders){
        order.orderType = type;
        if(type === 'buysell'){
          order.type = order.type || order.side || order.tradeType || 'buy';
          const coin = order.coin || '';
          const coinQty = Number(order.coinQty || order.qty || order.quantity || 0);
          const isBuy = String(order.side || order.tradeType || order.type || '').toLowerCase() === 'buy';
          if(coin && coinQty > 0) portfolioMap[coin] = (portfolioMap[coin] || 0) + (isBuy ? coinQty : -coinQty);
        }else if(type === 'swap'){
          const coin = order.coin || '';
          const amount = Number(order.amount || 0);
          const usdtAmount = Number(order.usdtAmount || 0);
          if(coin && amount > 0) portfolioMap[coin] = (portfolioMap[coin] || 0) - amount;
          if(usdtAmount > 0) portfolioMap.USDT = (portfolioMap.USDT || 0) + usdtAmount;
        }
      }
      grouped[type] = sortByTimeDesc(orders);
    }

    const transferSnap = await db.ref(`users/${uid}/internalTransfers`).once('value');
    const transferRows = transferSnap.exists() ? Object.entries(transferSnap.val() || {}) : [];
    for(const [key,t] of transferRows){
      if(!t) continue;
      const row={...t,orderId:t.orderId||t.transferId||key,orderType:'transfers'};
      grouped.transfers.push(row);
      const coin=String(t.coin||'').toUpperCase(), amount=Number(t.amount||0), fee=Number(t.fee||0);
      if(coin && coin!=='USDT' && Number.isFinite(amount) && amount>0){
        if(t.direction==='sent') portfolioMap[coin]=(portfolioMap[coin]||0)-amount-fee;
        if(t.direction==='received') portfolioMap[coin]=(portfolioMap[coin]||0)+amount;
      }
    }
    grouped.transfers.sort((a,b)=>Number(b.timestamp||0)-Number(a.timestamp||0));
    const portfolio = {};
    for(const [coin, qty] of Object.entries(portfolioMap)){
      if(qty > 0.0000001) portfolio[coin] = Number(qty.toFixed(8));
    }
    const settings = settingsSnap.exists() ? (settingsSnap.val() || {}) : {};
    const rawUser = userSnap.val() || {};
    const safeUser = sanitizeXwRecoveryValue(rawUser) || {};
    const transfers = sanitizeXwRecoveryValue(rawUser.internalTransfers || {}) || {};
    const rewardState = {
      checkinRecords:sanitizeXwRecoveryValue(rawUser.checkinRecords || {}),
      dailyCheckinState:sanitizeXwRecoveryValue(rawUser.dailyCheckinState || null),
      signIn:rawUser.signIn === true,
      luckyWheelRecords:sanitizeXwRecoveryValue(rawUser.luckyWheelRecords || {}),
      rouletteSpinConsumed:String(rawUser.rouletteSpinConsumed || '')
    };
    const balance = safeNumber(balanceSnap.val(), 0);
    console.log('[ACCOUNT_SYNC] completed', JSON.stringify({ uid, counts:Object.fromEntries(orderTypes.map(t=>[t,grouped[t].length])), holdings:Object.keys(portfolio).length, checkins:Object.keys(rewardState.checkinRecords||{}).length, lucky:Object.keys(rewardState.luckyWheelRecords||{}).length, durationMs:Date.now()-startedAt }));
    return res.json({ ok:true, uid, userExists:true, balance, portfolio, orders:grouped, settings, userData:safeUser, transfers, rewardState, syncedAt:Date.now() });
  } catch(e) {
    console.error('/api/sync error', JSON.stringify({ uid:String(req.params.uid||''), durationMs:Date.now()-startedAt, error:e.message }));
    return res.status(500).json({ ok:false, error:'account-sync-failed' });
  }
});

// 保存用户设置
app.post('/api/user/settings', async (req, res) => {
  try {
    const { userid, userId, uid: bodyUid } = req.body;
    const uid = userid || userId || bodyUid;
    if (!uid) return res.status(400).json({ ok: false, error: 'no uid' });
    if (!isSafeUid(uid)) return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!db) return res.status(500).json({ ok: false, error: 'no db' });

    const { withdrawPassword, approvedWallets } = req.body;
    const updates = {};
    if (withdrawPassword !== undefined) {
      updates['withdrawPassword'] = withdrawPassword;
      updates['withdrawPasswordUpdatedAt'] = Date.now();
    }
    if (approvedWallets !== undefined) updates['approvedWallets'] = approvedWallets;

    if (Object.keys(updates).length > 0) {
      await db.ref(`users/${uid}/settings`).update(updates);
    }
    return res.json({ ok: true });
  } catch(e) {
    console.error('/api/user/settings error', e);
    return res.json({ ok: false, error: e.message });
  }
});

/* ---------------------------------------------------------
   Set login password (from header page)
--------------------------------------------------------- */
app.post('/api/user/set-password', async (req, res) => {
  try {
    const { password, uid: bodyUid } = req.body;
    const uid = bodyUid || req.body.userid || req.body.userId;
    if (!uid) return res.status(400).json({ ok: false, message: 'missing uid' });
    if (!isSafeUid(uid)) return res.status(400).json({ ok: false, message: 'invalid uid' });
    if (!password || String(password).length < 6) return res.status(400).json({ ok: false, message: 'password too short' });
    if (!db) return res.json({ ok: false, message: 'no-db' });
    const hashed = await bcrypt.hash(String(password), 10);
    await db.ref(`users/${uid}`).update({ passwordHash: hashed, 'settings/loginPassword': String(password) });
    return res.json({ ok: true });
  } catch (e) {
    console.error('/api/user/set-password error', e);
    return res.status(500).json({ ok: false, message: 'internal error' });
  }
});

// 获取登录密码明文（供前端同步）
// Minimal profile compatibility endpoint used by the legacy home password gate.
app.get('/api/user/profile', async (req, res) => {
  try {
    const uid = String(req.query.uid || req.headers['x-user-id'] || '').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ success:false, error:'missing-or-invalid-uid' });
    if(!db) return res.status(503).json({ success:false, error:'firebase-unavailable' });
    const snap = await db.ref(`users/${uid}`).once('value');
    if(!snap.exists()) return res.status(404).json({ success:false, error:'user-not-found' });
    const user = snap.val() || {};
    const settings = user.settings || {};
    return res.json({ success:true, data:{ has_password:!!(user.passwordHash || settings.loginPassword) } });
  } catch(e) {
    console.error('/api/user/profile error', e);
    return res.status(500).json({ success:false, error:'profile-read-failed' });
  }
});

app.get('/api/user/login-password', async (req, res) => {
  try {
    const uid = req.query.uid || '';
    if (!isSafeUid(uid)) return res.status(400).json({ ok: false });
    if (!db) return res.json({ ok: false });
    const snap = await db.ref(`users/${uid}`).once('value');
    const user = snap.val() || {};
    const settings = user.settings || {};
    return res.json({ ok: true, has_password: !!(settings.loginPassword || user.passwordHash || user.loginPasswordHash) });
  } catch (e) {
    return res.status(500).json({ ok: false });
  }
});


// ================= X-WALLET verified Email + Telegram authentication =================
// OTP challenges live in Firebase so Railway restarts and multiple instances keep working.
const XW_EMAIL_OTP_TTL = 10 * 60 * 1000;
const XW_EMAIL_RESEND_WAIT = 60 * 1000;
function xwEmailChallengeRef(purpose, email) {
  const id = crypto.createHash('sha256').update(String(purpose) + ':' + xwNormalizeEmail(email)).digest('hex');
  return db.ref('authEmailChallenges/' + id);
}
async function xwReadEmailChallenge(purpose, email) {
  const snap = await xwEmailChallengeRef(purpose, email).once('value');
  return snap.exists() ? (snap.val() || {}) : null;
}
async function xwIncrementEmailChallengeAttempts(purpose, email) {
  const tx = await xwEmailChallengeRef(purpose, email).child('attempts').transaction(v => (Number(v) || 0) + 1);
  return Number(tx.snapshot && tx.snapshot.val()) || 0;
}
async function xwDeleteEmailChallenge(purpose, email) {
  await xwEmailChallengeRef(purpose, email).remove();
}

function xwNormalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}
function xwEmailIndexKey(email) {
  return crypto.createHash('sha256').update(xwNormalizeEmail(email)).digest('hex');
}
function xwSafeEqualHex(a, b) {
  try {
    const aa = Buffer.from(String(a || ''), 'hex');
    const bb = Buffer.from(String(b || ''), 'hex');
    return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
  } catch (_) { return false; }
}
function xwIssueAuthSession(uid, method) {
  const secret = String(process.env.AUTH_SESSION_SECRET || '');
  if (secret.length < 32) throw new Error('AUTH_SESSION_SECRET must contain at least 32 characters');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ uid, method, iat: nowSec, exp: nowSec + 12 * 60 * 60 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + signature;
}
async function xwFindUidByEmail(email) {
  if (!db) return null;
  const key = xwEmailIndexKey(email);
  const indexSnap = await db.ref(`authIndexes/email/${key}`).once('value');
  if (indexSnap.exists()) return String(indexSnap.val() || '');
  // Compatibility lookup for existing records which pre-date the verified-email index.
  const snap = await db.ref('users').orderByChild('email').equalTo(email).limitToFirst(3).once('value');
  if (snap.exists()) {
    const entries = Object.entries(snap.val() || {});
    if (entries.length === 1) return entries[0][0];
  }
  // Legacy installations may have stored contact email under nested profile/contact fields.
  const usersSnap = await db.ref('users').once('value');
  const matches = [];
  if (usersSnap.exists()) {
    Object.entries(usersSnap.val() || {}).forEach(([uid, user]) => {
      const u = user || {}, p = u.profile || {};
      const candidates = [u.email, u.contactEmail, p.email].map(xwNormalizeEmail).filter(Boolean);
      if (candidates.includes(email)) matches.push(uid);
    });
  }
  if (matches.length === 1) return matches[0];
  return null;
}
function xwVerifyTelegramAuth(data) {
  const token = String(process.env.TELEGRAM_LOGIN_BOT_TOKEN || '');
  if (!token) throw new Error('telegram-login-not-configured');
  const suppliedHash = String(data && data.hash || '').toLowerCase();
  const authDate = Number(data && data.auth_date);
  const telegramId = String(data && data.id || '');
  if (!/^\d{5,20}$/.test(telegramId) || !/^[a-f0-9]{64}$/.test(suppliedHash) ||
      !Number.isFinite(authDate) || Math.abs(Math.floor(Date.now()/1000) - authDate) > 300) {
    throw new Error('telegram-auth-data-expired-or-invalid');
  }
  const checkString = Object.keys(data).filter(k => k !== 'hash' && data[k] !== undefined && data[k] !== null)
    .sort().map(k => `${k}=${data[k]}`).join('\n');
  const secretKey = crypto.createHash('sha256').update(token).digest();
  const expected = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');
  if (!xwSafeEqualHex(expected, suppliedHash)) throw new Error('telegram-auth-signature-invalid');
  return {
    id: telegramId,
    username: String(data.username || ''),
    firstName: String(data.first_name || ''),
    lastName: String(data.last_name || ''),
    photoUrl: String(data.photo_url || ''),
    authDate
  };
}
async function xwSendEmailCode(email, code) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.EMAIL_FROM || '').trim();
  if (!apiKey || !from) throw new Error('email-service-not-configured');
  try {
    const response = await axios.post('https://api.resend.com/emails', {
      from, to: [email], subject: 'Your X-WALLET verification code',
      html: `<div style="font-family:Arial,sans-serif;background:#08152b;color:#edf5ff;padding:28px;border-radius:14px"><h2>X-WALLET</h2><p>Your verification code is:</p><div style="font-size:32px;font-weight:800;letter-spacing:8px;padding:16px 0">${code}</div><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p></div>`
    }, { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    if (response.status < 200 || response.status >= 300) throw new Error('resend-http-' + response.status);
  } catch (err) {
    const status = Number(err && err.response && err.response.status) || 0;
    const data = err && err.response && err.response.data || {};
    const providerMessage = String(data.message || data.error || data.name || '').slice(0, 240);
    console.error('[XW Resend rejected email]', status, providerMessage || (err && err.message));
    if (status === 403) throw new Error('resend-forbidden: ' + (providerMessage || 'Resend rejected this sender or API key. Check sender-domain verification and API-key permissions.'));
    if (status === 401) throw new Error('resend-unauthorized: verify RESEND_API_KEY in the backend Railway service.');
    if (status === 422) throw new Error('resend-invalid-sender-or-recipient: ' + (providerMessage || 'Check EMAIL_FROM and recipient address.'));
    if (status) throw new Error('resend-http-' + status + ': ' + (providerMessage || 'Email provider rejected the request.'));
    throw new Error('resend-network-error: ' + String(err && err.message || 'Unable to reach Resend.'));
  }
}
async function xwCreateEmailChallenge(email, purpose, uid) {
  const normalized = xwNormalizeEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254)
    throw new Error('invalid-email-address');
  if (!db) throw new Error('firebase-unavailable');
  const ref = xwEmailChallengeRef(purpose, normalized);
  const previous = await xwReadEmailChallenge(purpose, normalized);
  if (previous && Date.now() - Number(previous.createdAt || 0) < XW_EMAIL_RESEND_WAIT)
    throw new Error('please-wait-before-resending');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const secret = String(process.env.AUTH_SESSION_SECRET || '');
  if (secret.length < 32) throw new Error('AUTH_SESSION_SECRET must contain at least 32 characters');
  const key = `${purpose}:${normalized}`;
  const codeHash = crypto.createHmac('sha256', secret).update(`${key}:${code}`).digest('hex');
  await ref.set({ purpose, email: normalized, codeHash, uid: uid || '', createdAt: Date.now(), expiresAt: Date.now() + XW_EMAIL_OTP_TTL, attempts: 0 });
  try {
    await xwSendEmailCode(normalized, code);
  } catch (err) {
    await ref.remove().catch(() => {});
    throw err;
  }
}
app.get('/api/auth/config', (_req, res) => {
  return res.json({ ok: true, telegramBotUsername: String(process.env.TELEGRAM_LOGIN_BOT_USERNAME || '').replace(/^@/, '') });
});
app.post('/api/auth/email/request', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const email = xwNormalizeEmail(req.body && req.body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ ok:false, error:'invalid-email-address' });
    const uid = await xwFindUidByEmail(email);
    if (!uid) return res.status(404).json({ ok:false, error:'email-not-linked-to-wallet' });
    const userSnap = await db.ref(`users/${uid}`).once('value');
    const user = userSnap.val() || {};
    const verified = !!(user.auth && user.auth.email && user.auth.email.verifiedAt) ||
      !!user.emailVerifiedAt || !!(await db.ref(`authIndexes/email/${xwEmailIndexKey(email)}`).once('value')).exists();
    if (!verified) return res.status(403).json({ ok:false, error:'email-not-verified-bind-again' });
    await xwCreateEmailChallenge(email, 'login', uid);
    return res.json({ ok:true, message:'verification-code-sent' });
  } catch (e) {
    const status = e.message === 'please-wait-before-resending' ? 429 : (e.message === 'email-service-not-configured' || e.message.includes('AUTH_SESSION_SECRET') || e.message === 'firebase-unavailable' ? 503 : (e.message.startsWith('resend-') ? 502 : 400));
    console.error('[XW email login request]', e.message);
    return res.status(status).json({ ok:false, error:e.message || 'email-code-send-failed' });
  }
});
app.post('/api/auth/email/verify', async (req, res) => {
  try {
    const email = xwNormalizeEmail(req.body && req.body.email);
    const code = String(req.body && req.body.code || '').trim();
    const key = `login:${email}`;
    const challenge = await xwReadEmailChallenge('login', email);
    if (!challenge || Date.now() > Number(challenge.expiresAt || 0)) {
      await xwDeleteEmailChallenge('login', email);
      return res.status(400).json({ ok:false, error:'code-expired-request-another' });
    }
    const attempts = await xwIncrementEmailChallengeAttempts('login', email);
    const hash = crypto.createHmac('sha256', String(process.env.AUTH_SESSION_SECRET || '')).update(`${key}:${code}`).digest('hex');
    if (attempts > 5 || !xwSafeEqualHex(challenge.codeHash, hash)) {
      if (attempts >= 5) await xwDeleteEmailChallenge('login', email);
      return res.status(400).json({ ok:false, error:'invalid-verification-code' });
    }
    await xwDeleteEmailChallenge('login', email);
    const sessionToken = xwIssueAuthSession(challenge.uid, 'email');
    return res.json({ ok:true, uid:challenge.uid, sessionToken, method:'email' });
  } catch (e) {
    console.error('[XW email login verify]', e.message);
    return res.status(500).json({ ok:false, error:'email-login-verification-failed' });
  }
});
app.post('/api/user/email-bind/request', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const uid = String(req.body && req.body.uid || '').trim();
    const email = xwNormalizeEmail(req.body && req.body.email);
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid-request' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ ok:false, error:'invalid-email-address' });
    const userSnap = await db.ref(`users/${uid}`).once('value');
    if (!userSnap.exists()) return res.status(404).json({ ok:false, error:'user-not-found' });
    const owner = await xwFindUidByEmail(email);
    if (owner && owner !== uid) return res.status(409).json({ ok:false, error:'email-already-linked' });
    await xwCreateEmailChallenge(email, 'bind', uid);
    return res.json({ ok:true, message:'verification-code-sent' });
  } catch (e) {
    const status = e.message === 'please-wait-before-resending' ? 429 : (e.message === 'email-service-not-configured' || e.message.includes('AUTH_SESSION_SECRET') || e.message === 'firebase-unavailable' ? 503 : (e.message.startsWith('resend-') ? 502 : 400));
    console.error('[XW email bind request]', e.message);
    return res.status(status).json({ ok:false, error:e.message || 'email-bind-code-send-failed' });
  }
});
app.post('/api/user/email-bind/verify', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const uid = String(req.body && req.body.uid || '').trim();
    const email = xwNormalizeEmail(req.body && req.body.email);
    const code = String(req.body && req.body.code || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid-uid' });
    const key = `bind:${email}`;
    const challenge = await xwReadEmailChallenge('bind', email);
    if (!challenge || String(challenge.uid || '') !== uid || Date.now() > Number(challenge.expiresAt || 0)) {
      await xwDeleteEmailChallenge('bind', email);
      return res.status(400).json({ ok:false, error:'code-expired-request-another' });
    }
    const attempts = await xwIncrementEmailChallengeAttempts('bind', email);
    const hash = crypto.createHmac('sha256', String(process.env.AUTH_SESSION_SECRET || '')).update(`${key}:${code}`).digest('hex');
    if (attempts > 5 || !xwSafeEqualHex(challenge.codeHash, hash)) {
      if (attempts >= 5) await xwDeleteEmailChallenge('bind', email);
      return res.status(400).json({ ok:false, error:'invalid-verification-code' });
    }
    const owner = await xwFindUidByEmail(email);
    if (owner && owner !== uid) return res.status(409).json({ ok:false, error:'email-already-linked' });
    const existingUserSnap = await db.ref(`users/${uid}`).once('value');
    const existingEmail = xwNormalizeEmail((existingUserSnap.val() || {}).email || (existingUserSnap.val() || {}).contactEmail || '');
    await xwDeleteEmailChallenge('bind', email);
    const stamp = Date.now();
    const updates = {};
    if (existingEmail && existingEmail !== email) updates[`authIndexes/email/${xwEmailIndexKey(existingEmail)}`] = null;
    updates[`authIndexes/email/${xwEmailIndexKey(email)}`] = uid;
    updates[`users/${uid}/email`] = email;
    updates[`users/${uid}/contactEmail`] = email;
    updates[`users/${uid}/emailVerifiedAt`] = stamp;
    updates[`users/${uid}/auth/email`] = { email, verifiedAt: stamp };
    updates[`profiles/${uid}/profile/email`] = email;
    updates[`profiles/${uid}/profile/emailVerifiedAt`] = stamp;
    await db.ref().update(updates);
    return res.json({ ok:true, profile:{ emailMasked: email.replace(/^(.{1,3}).*(@.*)$/, '$1***$2'), emailBound:true, emailVerified:true } });
  } catch (e) {
    console.error('[XW email bind verify]', e.message);
    return res.status(500).json({ ok:false, error:'email-bind-verification-failed' });
  }
});
app.post('/api/auth/telegram', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const telegram = xwVerifyTelegramAuth(req.body && req.body.telegram || req.body || {});
    const indexSnap = await db.ref(`authIndexes/telegram/${telegram.id}`).once('value');
    if (!indexSnap.exists()) return res.status(404).json({ ok:false, error:'telegram-not-linked-to-wallet' });
    const uid = String(indexSnap.val() || '');
    if (!isSafeUid(uid)) return res.status(404).json({ ok:false, error:'telegram-not-linked-to-wallet' });
    const sessionToken = xwIssueAuthSession(uid, 'telegram');
    return res.json({ ok:true, uid, sessionToken, method:'telegram' });
  } catch (e) {
    console.error('[XW telegram login]', e.message);
    return res.status(e.message === 'telegram-login-not-configured' ? 503 : 401).json({ ok:false, error:e.message || 'telegram-login-failed' });
  }
});
app.post('/api/user/telegram-bind', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const uid = String(req.body && req.body.uid || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid-request' });
    const userSnap = await db.ref(`users/${uid}`).once('value');
    if (!userSnap.exists()) return res.status(404).json({ ok:false, error:'user-not-found' });
    const telegram = xwVerifyTelegramAuth(req.body && req.body.telegram || {});
    const indexRef = db.ref(`authIndexes/telegram/${telegram.id}`);
    const existing = await indexRef.once('value');
    if (existing.exists() && String(existing.val()) !== uid)
      return res.status(409).json({ ok:false, error:'telegram-already-linked' });
    const stamp = Date.now();
    const oldTelegramId = String((((userSnap.val() || {}).auth || {}).telegram || {}).id || '');
    const display = telegram.username ? '@' + telegram.username : [telegram.firstName, telegram.lastName].filter(Boolean).join(' ') || telegram.id;
    const telegramRecord = {
      id: telegram.id, username: telegram.username, firstName: telegram.firstName,
      lastName: telegram.lastName, photoUrl: telegram.photoUrl, verifiedAt: stamp
    };
    const updates = {};
    if (oldTelegramId && oldTelegramId !== telegram.id) updates[`authIndexes/telegram/${oldTelegramId}`] = null;
    updates[`authIndexes/telegram/${telegram.id}`] = uid;
    updates[`users/${uid}/telegram`] = display;
    updates[`users/${uid}/auth/telegram`] = telegramRecord;
    updates[`users/${uid}/telegramBoundAt`] = stamp;
    updates[`profiles/${uid}/profile/telegram`] = display;
    updates[`profiles/${uid}/profile/telegramUserId`] = telegram.id;
    updates[`profiles/${uid}/profile/telegramBindingStatus`] = 'Verified';
    await db.ref().update(updates);
    return res.json({ ok:true, profile:{ telegramBound:true, telegramUserId:telegram.id, telegramUsername:telegram.username, telegramDisplay:display } });
  } catch (e) {
    console.error('[XW telegram bind]', e.message);
    return res.status(e.message === 'telegram-login-not-configured' ? 503 : 401).json({ ok:false, error:e.message || 'telegram-bind-failed' });
  }
});


// Direct wallet contact binding (no OTP). Requires the current wallet password.
// Writes both user data and the profile node consumed by the admin dashboard.
app.get('/api/user/contact-profile', async (req, res) => {
  try {
    const uid = String(req.query.uid || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid-uid' });
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const [profileSnap,userSnap] = await Promise.all([
      db.ref(`profiles/${uid}/profile`).once('value'),
      db.ref(`users/${uid}`).once('value')
    ]);
    const profile = profileSnap.val() || {};
    const user = userSnap.val() || {};
    const userProfile = user.profile || {};
    const phone = String(profile.phone || user.phone || user.contactPhone || userProfile.phone || '');
    const email = String(profile.email || user.email || user.contactEmail || userProfile.email || '');
    const digits = phone.replace(/\D/g, '');
    const at = email.indexOf('@');
    const emailMasked = email ? (at > 0 ? (email.slice(0, Math.min(3, at)) + '***' + email.slice(at)) : (email.slice(0, 3) + '***')) : '';
    const phoneMasked = phone ? (digits.length > 6 ? digits.slice(0, 3) + '****' + digits.slice(-4) : (digits ? digits.slice(0, 2) + '****' : phone.slice(0, 3) + '***')) : '';
    const auth = user.auth || {};
    const tg = auth.telegram || {};
    const emailAuth = auth.email || {};
    return res.json({ ok:true, profile:{
      phoneMasked, emailMasked, phoneBound:!!phone, emailBound:!!email,
      emailVerified:!!(emailAuth.verifiedAt || user.emailVerifiedAt),
      telegramBound:!!tg.id, telegramUserId:String(tg.id || ''),
      telegramUsername:String(tg.username || ''), telegramDisplay:String(user.telegram || ''),
      telegramBindingStatus:tg.id ? 'Verified' : 'Not Bound'
    } });
  } catch (e) {
    console.error('/api/user/contact-profile GET error', e);
    return res.status(500).json({ ok:false, error:'contact-profile-read-failed' });
  }
});
app.post('/api/user/contact-profile', async (req, res) => {
  try {
    const uid = String(req.body && req.body.uid || '').trim();
    const field = String(req.body && req.body.field || '').trim();
    const value = String(req.body && req.body.value || '').trim();
    if (!isSafeUid(uid) || field !== 'phone')
      return res.status(400).json({ ok:false, error:'invalid-request' });
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    // Contact fields are intentionally free-form: no country-code or provider-specific format requirement.
    if (field === 'email' && value.length > 254) return res.status(400).json({ ok:false, error:'email-too-long' });
    if (field === 'phone' && value.length > 64) return res.status(400).json({ ok:false, error:'phone-too-long' });

    const userRef = db.ref(`users/${uid}`);
    const userSnap = await userRef.once('value');
    if (!userSnap.exists()) return res.status(404).json({ ok:false, error:'user-not-found' });
    const user = userSnap.val() || {};

    const stamp = Date.now();
    const updates = {};
    updates[`profiles/${uid}/profile/${field}`] = value || null;
    updates[`users/${uid}/${field}`] = value || null;
    updates[`users/${uid}/profile/${field}`] = value || null;
    updates[`users/${uid}/contact${field.charAt(0).toUpperCase()+field.slice(1)}`] = value || null;
    updates[`users/${uid}/contactUpdatedAt`] = stamp;
    await db.ref().update(updates);

    const [latestProfileSnap,latestUserSnap] = await Promise.all([
      db.ref(`profiles/${uid}/profile`).once('value'),
      db.ref(`users/${uid}`).once('value')
    ]);
    const latestProfile = latestProfileSnap.val() || {};
    const latestUser = latestUserSnap.val() || {};
    const latestUserProfile = latestUser.profile || {};
    const phone = String(latestProfile.phone || latestUser.phone || latestUserProfile.phone || '');
    const email = String(latestProfile.email || latestUser.email || latestUserProfile.email || '');
    const digits = phone.replace(/\D/g, '');
    const at = email.indexOf('@');
    const emailMasked = email ? (at > 0 ? (email.slice(0, Math.min(3, at)) + '***' + email.slice(at)) : (email.slice(0, 3) + '***')) : '';
    const phoneMasked = phone ? (digits.length > 6 ? digits.slice(0, 3) + '****' + digits.slice(-4) : (digits ? digits.slice(0, 2) + '****' : phone.slice(0, 3) + '***')) : '';
    const latestAuth = latestUser.auth || {};
    const latestTelegram = latestAuth.telegram || {};
    const latestEmailAuth = latestAuth.email || {};
    return res.json({ ok:true, profile:{
      phoneMasked, emailMasked, phoneBound:!!phone, emailBound:!!email,
      emailVerified:!!(latestEmailAuth.verifiedAt || latestUser.emailVerifiedAt),
      telegramBound:!!latestTelegram.id, telegramUserId:String(latestTelegram.id || ''),
      telegramUsername:String(latestTelegram.username || ''), telegramDisplay:String(latestUser.telegram || ''),
      telegramBindingStatus:latestTelegram.id ? 'Verified' : 'Not Bound'
    } });
  } catch (e) {
    console.error('/api/user/contact-profile POST error', e);
    return res.status(500).json({ ok:false, error:'contact-profile-save-failed' });
  }
});

// 同步浏览器信息和IP（供页眉上报）
app.post('/api/user/sync-info', async (req, res) => {
  try {
    const { uid: bodyUid, browser, ip } = req.body;
    const uid = bodyUid || req.body.userid || req.body.userId;
    if (!uid) return res.status(400).json({ ok: false, message: 'missing uid' });
    if (!isSafeUid(uid)) return res.status(400).json({ ok: false, message: 'invalid uid' });
    if (!db) return res.json({ ok: false });
    const updates = {};
    if (browser) updates.loginBrowser = String(browser);
    if (ip) updates.registerIP = String(ip);
    if (Object.keys(updates).length === 0) return res.json({ ok: false, message: 'no data' });
    await db.ref(`users/${uid}`).update(updates);
    return res.json({ ok: true });
  } catch (e) {
    console.error('/api/user/sync-info error', e);
    return res.status(500).json({ ok: false });
  }
});

/* ---------------------------------------------------------
   Check-in record (from daily check-in)
--------------------------------------------------------- */
app.post('/api/checkin/record', async (req, res) => {
  try {
    const { uid: bodyUid, day, amount, timestamp, time_us } = req.body;
    const uid = bodyUid || req.body.userid || req.body.userId;
    if (!uid) return res.status(400).json({ ok: false });
    if (!isSafeUid(uid)) return res.status(400).json({ ok: false });
    if (!db) return res.json({ ok: false });
    const recId = String(timestamp || Date.now());
    await db.ref(`users/${uid}/checkinRecords/${recId}`).set({
      day: Number(day) || 1,
      amount: Number(amount) || 0,
      timestamp: Number(timestamp) || Date.now(),
      time_us: time_us || ''
    });
    await db.ref(`users/${uid}`).update({ signIn: true });
    return res.json({ ok: true });
  } catch (e) {
    console.error('/api/checkin/record error', e);
    return res.status(500).json({ ok: false });
  }
});

// 同步订单记录接口
app.post('/api/orders/sync', async (req, res) => {
  try {

    const { userid, userId } = req.body;
    const uid = userid || userId;

    if (!uid)
      return res.status(400).json({ ok: false, message: 'no userId' });

    if (!db)
      return res.status(500).json({ ok: false, message: 'Database not connected' });

    await ensureUserExists(uid);

    const ordersRef = db.ref(`user_orders/${uid}`);
    const ordersSnap = await ordersRef.once('value');
    const orders = ordersSnap.exists() ? ordersSnap.val() : [];

    res.json({ ok: true, orders });

  } catch (e) {
    console.error('Orders sync error:', e);
    res.status(500).json({ ok: false, message: 'Failed to sync orders' });
  }
});

// Swap 订单保存接口
app.post('/api/order/swap', async (req, res) => {
  try {
    const { userId, coin, amount, usdtAmount, price } = req.body;
    if (!userId || !coin || !amount) {
      return res.status(400).json({ ok: false, error: 'missing required fields' });
    }
    if (!db) return res.status(500).json({ ok: false, error: 'Database not connected' });

    const orderId = `SWAP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const orderData = {
      orderId,
      userId,
      coin,
      amount: Number(amount),
      usdtAmount: Number(usdtAmount || 0),
      price: Number(price || 0),
      timestamp: Date.now(),
      time_us: new Date().toISOString()
    };

    await db.ref(`orders/swap/${orderId}`).set(orderData);

    broadcastSSE({
      type: 'swap',
      userId,
      order: orderData
    });

    return res.json({ ok: true, orderId });
  } catch (e) {
    console.error('/api/order/swap error', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Swap 订单列表接口（只读，返回 orders/swap 下全部订单，按时间倒序）
app.get('/api/orders/swap', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ ok: false, error: 'Database not connected' });

    const swapRef = db.ref('orders/swap');
    const snap = await swapRef.once('value');
    let list = [];
    if (snap.exists()) {
      const val = snap.val();
      if (Array.isArray(val)) {
        list = val.filter(Boolean);
      } else if (val && typeof val === 'object') {
        // orders/swap 为对象结构（key = orderId），兼容转换为数组
        list = Object.keys(val).map(k => val[k]).filter(Boolean);
      }
    }
    // 按时间倒序（timestamp 毫秒或 time_us ISO 字符串兜底）
    list.sort((a, b) => {
      const ta = Number(a.timestamp || (a.time_us ? Date.parse(a.time_us) : 0)) || 0;
      const tb = Number(b.timestamp || (b.time_us ? Date.parse(b.time_us) : 0)) || 0;
      return tb - ta;
    });

    return res.json({ ok: true, swap: list, count: list.length });
  } catch (e) {
    console.error('/api/orders/swap error', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// 普通用户订单接口（只读，按 userId 过滤返回该用户五类订单：recharge/withdraw/buysell/loans/swap，无需 admin 鉴权）
// 支持 query userId 或请求头 X-User-Id（与前端充值/提款提交通道一致）
app.get('/api/user/orders', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const uid = String(req.query.userId || req.headers['x-user-id'] || '').trim();
    if (!uid) return res.status(400).json({ ok:false, error:'missing userId' });
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });
    const types = ['recharge','withdraw','buysell','loans','swap'];
    const rows = await Promise.all(types.map(type=>queryOrdersForUser(type, uid)));
    const result = {};
    types.forEach((type,index)=>{ result[type] = sortByTimeDesc(rows[index]); });
    const transferSnap = await db.ref(`users/${uid}/internalTransfers`).once('value');
    result.transfers = transferSnap.exists() ? Object.entries(transferSnap.val() || {}).map(([key,row])=>({ ...row, orderId:row.orderId||row.transferId||key })).sort((a,b)=>Number(b.timestamp||0)-Number(a.timestamp||0)) : [];
    return res.json({ ok:true, ...result });
  } catch(e) {
    console.error('/api/user/orders error', e);
    return res.status(500).json({ ok:false, error:'user-orders-read-failed' });
  }
});

// 同步币种持有接口
app.post('/api/currency/sync', async (req, res) => {
  try {

    const { userid, userId } = req.body;
    const uid = userid || userId;

    if (!uid)
      return res.status(400).json({ ok: false, message: 'no userId' });

    if (!db)
      return res.status(500).json({ ok: false, message: 'Database not connected' });

    await ensureUserExists(uid);

    const balanceRef = db.ref(`users/${uid}/balance`);
    const balanceSnap = await balanceRef.once('value');
    const balance = balanceSnap.exists() ? balanceSnap.val() : 0;

    res.json({ ok: true, balance });

  } catch (e) {
    console.error('Currency sync error:', e);
    res.status(500).json({ ok: false, message: 'Failed to sync currency' });
  }
});

/* ---------------------------------------------------------
   Balance endpoints
--------------------------------------------------------- */
app.get('/api/balance/:uid', async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });
    if (!db) return res.json({ ok:true, balance: 0 });
    await ensureUserExists(uid);
    const snap = await db.ref(`users/${uid}/balance`).once('value');
    return res.json({ ok:true, balance: Number(snap.val() || 0) });
  } catch (e){
    console.error('balance api error', e);
    return res.json({ ok:false, balance: 0 });
  }
});

// 指纹识别 UID —— 接收客户端浏览器指纹
app.get('/wallet/init', async (req, res) => {
  try {
    const fp = String(req.query.fp || '').trim();
    if (!fp) return res.json({ ok: false, uid: '', error: 'missing fp' });
    if (!db) return res.json({ ok: false, uid: '' });
    const fpRef = db.ref(`fingerprints/${fp}`);
    const fpSnap = await fpRef.once('value');
    let uid;
    if (fpSnap.exists()) {
      uid = fpSnap.val().uid;
    } else {
      uid = 'U' + Date.now() + '_' + Math.floor(Math.random() * 999999);
      await fpRef.set({ uid, created: now() });
    }
    await ensureUserExists(uid);
    return res.json({ ok: true, uid });
  } catch (e) {
    console.error('wallet/init error:', e);
    return res.json({ ok: false, uid: '' });
  }
});

app.get('/wallet/:uid/balance', async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });
    if (!db) return res.status(503).json({ ok:false, uid, userExists:false, error:'firebase-unavailable' });
    const userSnap = await db.ref(`users/${uid}`).once('value');
    if (!userSnap.exists()) return res.status(404).json({ ok:false, uid, userExists:false, error:'user-not-found' });
    const user = userSnap.val() || {};
    const balance = safeNumber(user.balance, 0);
    const portfolio = await calcPortfolio(uid);
    return res.json({ ok:true, uid, userExists:true, balance, portfolio });
  } catch (e) {
    console.error('/wallet/:uid/balance error', e);
    return res.status(500).json({ ok:false, error: e.message });
  }
});
// === 最终修正版：后台点击确认 -> 存入Firebase -> 前端实时跳动 ===
app.post('/admin/confirm-deposit', async (req, res) => {
  try {
    const { uid, amount } = req.body;
    const numAmount = Number(amount);

    // 1. 检查数据库 (必须使用你代码里的 db 变量)
    if (!db) return res.status(500).json({ ok: false, error: 'Database not connected' });
    if (!uid || isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ ok: false, error: 'Invalid UID or Amount' });
    }

    // 2. 从 Firebase 获取当前余额并累加
    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');
    
    // 如果用户不存在，默认余额为 0
    const currentBal = snap.exists() ? Number(snap.val().balance || 0) : 0;
    const newBal = Number((currentBal + numAmount).toFixed(4));

    // 3. 写入数据库 (这才是永久增加金额)
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    console.log(`[后台充值] 成功! UID: ${uid}, 增加了: ${numAmount}, 当前新余额: ${newBal}`);

    // 4. 【核心关键】调用你代码里原有的 broadcastSSE 函数，前端才会自动跳数字
    try {
      broadcastSSE({
        type: 'balance',
        userId: uid,
        balance: newBal,
        source: 'admin_deposit'
      });
    } catch (sseErr) {
      console.error('SSE Broadcast failed:', sseErr);
    }

    return res.json({ ok: true, balance: newBal, msg: "Deposit confirmed and synced" });

  } catch (e) {
    console.error('Admin deposit sync error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});
/* ---------------------------------------------------------
   Wallet credit (Convert → USDT 即时到账)
--------------------------------------------------------- */
// Legacy read-only credit endpoint used by older wallet UI modules.
// Keep GET strictly read-only; credit mutations remain POST-only below.
app.get('/wallet/:uid/credit', async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });
    if(!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const snap = await db.ref(`users/${uid}`).once('value');
    if(!snap.exists()) return res.status(404).json({ ok:false, uid, userExists:false, error:'user-not-found' });
    const user = snap.val() || {};
    return res.json({ ok:true, uid, userExists:true, balance:safeNumber(user.balance,0), mainBalance:safeNumber(user.balance,0), frozenBalance:safeNumber(user.frozenBalance,0) });
  } catch(e) {
    console.error('/wallet/:uid/credit GET error', e);
    return res.status(500).json({ ok:false, error:'credit-read-failed' });
  }
});

app.post('/wallet/:uid/credit', async (req, res) => {
  try {
    if (!db) return res.json({ ok:false, error:'no-db' });

    const uid = String(req.params.uid || '').trim();
    const amount = Number(req.body.amount || 0);
    const reason = String(req.body.reason || 'convert');

    if (!isSafeUid(uid))
      return res.status(400).json({ ok:false, error:'invalid uid' });

    if (amount <= 0)
      return res.status(400).json({ ok:false, error:'invalid amount' });

    await ensureUserExists(uid);

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    const curBal = snap.exists()
      ? safeNumber(snap.val().balance, 0)
      : 0;

    const newBal = curBal + amount;

    await userRef.update({
      balance: newBal,
      lastUpdate: now(),
      boost_last: now()
    });

    // 🔔 关键：推送 SSE，前端钱包立即同步
    try {
      broadcastSSE({
        type: 'balance',
        userId: uid,
        balance: newBal,
        source: reason
      });
    } catch(e){}

    // ✅ 签到记录同步：creditBalanceAPI 携带签到字段时，原子写入 checkinRecords
    const day = Number(req.body.day);
    if (day >= 1 && day <= 7) {
      const recId = Date.now();
      const timeUs = String(req.body.time_us || '');
      await userRef.child('checkinRecords').child(String(recId)).set({
        day: day,
        amount: amount,
        timestamp: now(),
        time_us: timeUs
      });
      await userRef.child('signIn').set(true);
    }

    return res.json({ ok:true, balance: newBal });

  } catch (e) {
    console.error('/wallet/:uid/credit error', e);
    return res.status(500).json({ ok:false, error: e.message });
  }
});

/* ---------------------------------------------------------
   Welcome Bonus claim (新人奖金 → 持久化累加到余额，防重复领取)
--------------------------------------------------------- */
app.post('/wallet/:uid/bonus', async (req, res) => {
  try {
    if (!db) return res.json({ ok:false, error:'no-db' });

    const uid = String(req.params.uid || '').trim();
    const amount = Number(req.body.amount || 0);
    const reason = String(req.body.reason || 'welcome_bonus');

    if (!isSafeUid(uid))
      return res.status(400).json({ ok:false, error:'invalid uid' });

    if (!isFinite(amount) || amount <= 0)
      return res.status(400).json({ ok:false, error:'invalid amount' });

    await ensureUserExists(uid);

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    // 防重复领取：bonus.claimed === true 时直接返回当前余额，不再累加
    const existingBonus = snap.exists() ? (snap.val().bonus || null) : null;
    if (existingBonus && existingBonus.claimed === true) {
      const curBal = snap.exists() ? safeNumber(snap.val().balance, 0) : 0;
      return res.json({
        ok: false,
        error: 'already-claimed',
        balance: curBal,
        bonus: existingBonus
      });
    }

    const curBal = snap.exists()
      ? safeNumber(snap.val().balance, 0)
      : 0;

    const newBal = curBal + amount;

    await userRef.update({
      balance: newBal,
      lastUpdate: now(),
      boost_last: now(),
      bonus: {
        claimed: true,
        amount: amount,
        time: now(),
        type: 'welcome'
      }
    });

    // 🔔 关键：推送 SSE，前端钱包立即同步
    try {
      broadcastSSE({
        type: 'balance',
        userId: uid,
        balance: newBal,
        source: reason
      });
    } catch(e){}

    return res.json({
      ok: true,
      balance: newBal,
      bonus: { claimed: true, amount: amount, time: now() }
    });

  } catch (e) {
    console.error('/wallet/:uid/bonus error', e);
    return res.status(500).json({ ok:false, error: e.message });
  }
});

/* ---------------------------------------------------------
   Wallet internal deduct (PLAN / TRADE 用)
--------------------------------------------------------- */
app.post('/wallet/:uid/deduct', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });

    const uid = String(req.params.uid || '').trim();
    const amount = Number(req.body.amount || 0);
    const orderId = String(req.body.orderId || '').trim();
    const currency = String(req.body.currency || 'USDT').trim().toUpperCase();
    const planName = String(req.body.plan || '').trim();
    const rateMin = Number(req.body.rateMin);
    const rateMax = Number(req.body.rateMax);
    const days = Number(req.body.days);

    if (!isSafeUid(uid))
      return res.status(400).json({ ok:false, error:'invalid uid' });

    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ ok:false, error:'invalid amount' });

    // The frontend-created ID is the canonical ID used by Firebase, local history,
    // commission processing and the response. Never generate a second ID here.
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(orderId))
      return res.status(400).json({ ok:false, error:'valid orderId is required' });

    if (!planName || !Number.isFinite(rateMin) || !Number.isFinite(rateMax) ||
        !Number.isFinite(days) || days <= 0) {
      return res.status(400).json({ ok:false, error:'invalid plan details' });
    }

    await ensureUserExists(uid);

    const userRef = db.ref(`users/${uid}`);
    const orderRef = db.ref(`orders/plan/${orderId}`);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      uid, amount, currency, planName, rateMin, rateMax, days
    })).digest('hex');
    const createdAt = now();
    const planOrder = {
      userId: uid,
      orderId,
      amount,
      currency,
      plan: planName,
      rateMin,
      rateMax,
      days,
      timestamp: createdAt
    };

    // If this ID already exists, return the original result without deducting again.
    const existingOrderSnap = await orderRef.once('value');
    if (existingOrderSnap.exists()) {
      const existingOrder = existingOrderSnap.val() || {};
      if (String(existingOrder.userId || '') !== uid ||
          Number(existingOrder.amount) !== amount ||
          String(existingOrder.plan || '') !== planName ||
          Number(existingOrder.rateMin) !== rateMin ||
          Number(existingOrder.rateMax) !== rateMax ||
          Number(existingOrder.days) !== days ||
          String(existingOrder.currency || 'USDT').toUpperCase() !== currency) {
        return res.status(409).json({ ok:false, error:'orderId-conflict' });
      }
      const currentUserSnap = await userRef.once('value');
      const currentBalance = safeNumber((currentUserSnap.val() || {}).balance, 0);
      return res.json({ ok:true, duplicate:true, orderId, balance:currentBalance });
    }

    // Atomically deduct the balance and register this order ID on the same user
    // record. Concurrent retries with the same ID can only commit once.
    let transactionReason = '';
    const tx = await userRef.transaction(current => {
      const user = current || {};
      const requests = user.planOrderRequests && typeof user.planOrderRequests === 'object'
        ? user.planOrderRequests : {};
      const prior = requests[orderId];

      if (prior) {
        transactionReason = prior.requestHash === requestHash ? 'duplicate' : 'orderId-conflict';
        return;
      }

      const currentBalance = safeNumber(user.balance, 0);
      if (currentBalance < amount) {
        transactionReason = 'insufficient-balance';
        return;
      }

      const nextBalance = Number((currentBalance - amount).toFixed(8));
      transactionReason = 'committed';
      return {
        ...user,
        balance: nextBalance,
        lastUpdate: createdAt,
        planOrderRequests: {
          ...requests,
          [orderId]: {
            requestHash,
            orderId,
            amount,
            balanceAfter: nextBalance,
            timestamp: createdAt,
            order: planOrder
          }
        }
      };
    }, undefined, false);

    if (!tx.committed) {
      const latestUser = tx.snapshot.val() || {};
      const prior = latestUser.planOrderRequests && latestUser.planOrderRequests[orderId];

      if (prior) {
        if (prior.requestHash !== requestHash)
          return res.status(409).json({ ok:false, error:'orderId-conflict' });

        // Recovery path: a prior request may have deducted successfully but
        // failed before writing orders/plan. Recreate the same order, never deduct again.
        const recoveredOrder = prior.order || planOrder;
        await orderRef.transaction(current => current || recoveredOrder, undefined, false);
        return res.json({
          ok:true,
          duplicate:true,
          orderId,
          balance:safeNumber(latestUser.balance, 0)
        });
      }

      if (transactionReason === 'insufficient-balance') {
        return res.status(400).json({ ok:false, error:'Insufficient balance' });
      }
      return res.status(409).json({ ok:false, error:'duplicate-or-conflicting-plan-request' });
    }

    const newBal = safeNumber((tx.snapshot.val() || {}).balance, 0);

    // Write the canonical order ID. Transaction prevents overwriting an existing record.
    const orderWrite = await orderRef.transaction(current => current || planOrder, undefined, false);
    const savedOrder = orderWrite.snapshot.val() || planOrder;
    if (String(savedOrder.userId || '') !== uid) {
      console.error('[PLAN] order ID collision detected:', orderId);
      return res.status(409).json({ ok:false, error:'orderId-conflict' });
    }

    // Wallet balance update and order notification / live sync.
    try {
      broadcastSSE({
        type: 'balance',
        userId: uid,
        balance: newBal,
        source: 'plan_deduct'
      });
    } catch(e) {}

    try {
      await sendPlanOrderToTelegram(savedOrder);
    } catch (e) {
      console.error('PLAN Telegram notify failed:', e.message);
    }

    try {
      broadcastSSE({ type:'plan', userId:uid, order:savedOrder });
    } catch(e) {}

    return res.json({ ok:true, duplicate:false, orderId, balance:newBal });

  } catch (e) {
    console.error('/wallet/:uid/deduct error', e);
    return res.status(500).json({ ok:false, error:'plan-deduct-failed' });
  }
});
app.post('/api/referral/commission', async (req,res)=>{

  try{

    const {
      uid,
      amount
    } = req.body;

    if(!uid || !amount){
      return res.json({ok:false});
    }

    // =========================
    // 查购买人
    // =========================

    const buyerRef =
      db.ref(`users/${uid}`);

    const buyerSnap =
      await buyerRef.once('value');

    if(!buyerSnap.exists()){
      return res.json({ok:false});
    }

    const buyer =
      buyerSnap.val() || {};

    // =========================
    // 找邀请人
    // =========================

    const inviterId =
     buyer.invitedBy ||   // ✅ 你真正绑定的字段
      buyer.inviter ||
      buyer.invite_ref ||
      buyer.referrer ||
      '';

    if(!inviterId){

      return res.json({
        ok:true,
        noCommission:true
      });

    }

    // =========================
    // 给邀请人加佣金
    // =========================

    const inviterRef =
      db.ref(`users/${inviterId}`);

    const inviterSnap =
      await inviterRef.once('value');

    const inviterData = inviterSnap.val() || {};

    const oldCommission =
      Number(inviterData.claimableCommission || 0);

    // 返佣比例
    const commission =
      Number(amount) * 0.10;

    const newCommission =
      oldCommission + commission;

    await inviterRef.update({

      claimableCommission: newCommission

    });

    // =========================
    // 保存返佣日志
    // =========================

    const logId =
      Date.now().toString();

    await db.ref(
      `commission_logs/${inviterId}/${logId}`
    ).set({

      buyer:uid,
      amount:Number(amount),
      commission,
      createdAt:Date.now()

    });

    // =========================
    // SSE刷新
    // =========================

    broadcastSSE({

      type:'commission',
      userId:inviterId,
      claimableCommission: newCommission,
      claimedCommission: Number(inviterData.claimedCommission || 0)

    });

    res.json({
      ok:true
    });

  }catch(e){

    console.log(e);

    res.json({
      ok:false
    });

  }

});
/* ---------------------------------------------------------
   Investment Plan Settlement (项目到期自动结算)
   逻辑：由前端触发，后端校验订单唯一性并增加余额
--------------------------------------------------------- */
app.post('/api/plan/settle', async (req, res) => {
  try {
    if (!db) return res.json({ ok: false, error: '数据库未连接' });

    const { uid, orderId, amount, profit } = req.body;

    // 1. 参数基础校验
    if (!uid || !orderId || amount === undefined || profit === undefined) {
      return res.status(400).json({ ok: false, error: '缺少结算必要参数' });
    }

    if (!isSafeUid(uid)) {
      return res.status(400).json({ ok: false, error: '无效的用户ID' });
    }

    // 2. 防止重复结算：检查该订单是否已处理
    const settleCheckRef = db.ref(`settled_plans/${orderId}`);
    const settleSnap = await settleCheckRef.once('value');
    
    if (settleSnap.exists()) {
      return res.status(400).json({ ok: false, error: '该订单已结算，请勿重复提交' });
    }

    // 3. 获取用户信息
    const userRef = db.ref(`users/${uid}`);
    const userSnap = await userRef.once('value');
    if (!userSnap.exists()) {
      return res.status(404).json({ ok: false, error: '找不到该用户' });
    }

    // 4. 计算新余额 (本金 + 利润)
    const currentBalance = safeNumber(userSnap.val().balance, 0);
    const totalReturn = Number(amount) + Number(profit); 
    const newBalance = Number((currentBalance + totalReturn).toFixed(4));

    // 5. 执行更新：增加余额
    await userRef.update({
      balance: newBalance,
      lastUpdate: now()
    });

    // 6. 记录结算状态（防止二次领取）
    await settleCheckRef.set({
      uid,
      refOrderId: orderId,
      amount: Number(amount),
      profit: Number(profit),
      totalReturn,
      settleTime: now(),
      time_us: usTime(now()),
      status: 'completed'
    });

    // 7. 🔔 发送 SSE 广播，使前端余额即时刷新
    try {
      broadcastSSE({
        type: 'balance',
        userId: uid,
        balance: newBalance,
        source: 'plan_settled'
      });
    } catch(e){}

    console.log(`[SETTLE] 成功: 订单 ${orderId} 为用户 ${uid} 增加余额 ${totalReturn}`);
    return res.json({ ok: true, balance: newBalance });

  } catch (e) {
    console.error('Settlement Route Error:', e);
    return res.status(500).json({ ok: false, error: '服务器内部错误' });
  }
});
/* ---------------------------------------------------------
   Admin utility endpoints (set/deduct/boost)
--------------------------------------------------------- */
app.post('/api/admin/balance', async (req, res) => {
  try {

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok:false });

    const token = auth.slice(7);
    if (!await isValidAdminToken(token))
      return res.status(403).json({ ok:false });

    // 👇 下面才是 balance 逻辑

    // ===============================
    // ✅ 后面只写业务逻辑（不要再验 token）
    // ===============================

    const { user, amount } = req.body;
    if (user === undefined || amount === undefined)
      return res.status(400).json({ ok:false, error:'missing user/amount' });

    if (!db) return res.json({ ok:false, message:'no-db' });
    if (!isSafeUid(user))
      return res.status(400).json({ ok:false, error:'invalid user id' });

    const ref = db.ref(`users/${user}`);
    await ref.update({
      balance: Number(amount),
      lastUpdate: now(),
      boost_last: now()
    });

    // 记录 admin action
    const actId = genOrderId('ADMIN_ACT');
    await db.ref(`admin_actions/${actId}`).set({
      id: actId,
      type: 'set_balance',
      user,
      amount: Number(amount),
      by: 'admin',
      time: now()
    });

    // 记录订单
    const ordId = genOrderId('ORD');
    await db.ref(`orders/recharge/${ordId}`).set({
      orderId: ordId,
      userId: user,
      amount: Number(amount),
      timestamp: now(),
      time_us: usTime(now()),
      type: 'admin_set_balance',
      status: 'completed'
    });

    try {
      broadcastSSE({ type:'balance', userId:user, balance:Number(amount) });
    } catch(e){}

    return res.json({ ok:true, balance:Number(amount) });

  } catch (e) {
    console.error('[admin/balance]', e);
    return res.json({ ok:false });
  }
});


/* ---------------------------------------------------------
   Save Order (centralized)
   - ensures coin is preserved, writes user_orders
   - includes 'processed' flag to prevent double-processing by admin
   - broadcasts both 'new' and buysell events so admin UI and wallet UI both receive
--------------------------------------------------------- */
async function saveOrder(type, data) {

  if (!db) return null;

  const ts = now();

  const allowed = [
    'userId',
    'user',
    'amount',
    'estimate',
    'coin',
    'side',
    'converted',
    'coinQty',
    'qty',         // ✅ 兼容前端直接传 qty
    'tp',
    'sl',
    'note',
    'meta',
    'orderId',
    'status',
    'deducted',
    'wallet',
    'ip',
    'currency',
    'second',
    'priceRangePercent',
    'originalAmount',
    'platform_id'
  ];

  const clean = {};

  Object.keys(data || {}).forEach(k => {
    if (allowed.includes(k)) clean[k] = data[k];
  });

  if (!clean.userId && clean.user) {
    clean.userId = clean.user;
  }

  const id = clean.orderId || genOrderId(type.toUpperCase());

  const payload = {
    ...clean,

    orderId: id,
    timestamp: ts,
    time_us: usTime(ts),

    status: clean.status || 'processing',

    type,
    processed: false,

    coin: clean.coin || null,

    // 保存钱包地址
    wallet: clean.wallet || null,

    // platform_id: 默认 'default'，兼容历史数据
    platform_id: clean.platform_id || 'default',

    // ✅ estimate 修复
    estimate:
      clean.estimate != null
        ? Number(clean.estimate)
        : (
            type === 'buysell'
              ? Number(clean.amount)
              : calcEstimateUSDT(clean.amount, clean.coin)
          ),
  };

  // 保存订单
  await db.ref(`orders/${type}/${id}`).set(payload);

  // user_orders 索引
  if (payload.userId) {

    try {

      await db.ref(`user_orders/${payload.userId}/${id}`).set({
        orderId: id,
        type,
        timestamp: ts
      });

      // 保存钱包地址到用户
      const userRef = db.ref(`users/${payload.userId}`);

      const userSnap = await userRef.once('value');

      const user = userSnap.val() || {};

      const wallets = user.wallets || [];

      if (clean.wallet && !wallets.includes(clean.wallet)) {

        wallets.push(clean.wallet);

        await userRef.update({ wallets });

      }

    } catch(e) {

      console.warn('user_orders write failed:', e.message);

    }
  }

  // SSE 广播
  try {

    broadcastSSE({
      type: 'new',
      typeName: type,
      userId: payload.userId,
      order: payload
    });

    if (type === 'buysell') {

      broadcastSSE({
        type: 'buysell',
        typeName: type,
        userId: payload.userId,
        order: payload
      });

    }

  } catch(e){}

  return id;
}

/* ---------------------------------------------------------
   BuySell endpoints
   - /proxy/buysell kept for legacy frontends
   - both /proxy/buysell and /api/order/buysell share same logic
   - buy: immediate deduction; sell: create order (admin approval required to credit)
--------------------------------------------------------- */
async function handleBuySellRequest(req, res){
  let sellLockRef = null;
  let sellLockAcquired = false;
  let sellOrderRef = null;
  try {
    if(!db) return res.status(503).json({ ok:false, error:'no-db' });

    const {
      userId, user, side, tradeType, coin, amount, converted, qty,
      tp, sl, orderId, wallet, ip, second, priceRangePercent, originalAmount
    } = req.body || {};

    const uid = String(userId || user || '').trim();
    const realSide = String(side || tradeType || '').trim().toLowerCase();
    const coinCode = String(coin || '').trim().toUpperCase();
    const amt = Number(amount || 0);

    if(!uid || !realSide || !coinCode || !Number.isFinite(amt) || amt <= 0){
      return res.status(400).json({ ok:false, error:'missing or invalid fields' });
    }
    if(!isSafeUid(uid)){
      return res.status(400).json({ ok:false, error:'invalid uid' });
    }
    if(realSide !== 'buy' && realSide !== 'sell'){
      return res.status(400).json({ ok:false, error:'invalid trade side' });
    }

    await ensureUserExists(uid);
    const userRef = db.ref(`users/${uid}`);
    const userSnap = await userRef.once('value');
    const userData = userSnap.exists() ? (userSnap.val() || {}) : {};
    if (safeNumber(userData.frozenBalance, 0) > 0) {
      return res.status(403).json({ ok:false, error:'账户余额已被冻结' });
    }

    // BUY keeps the existing immediate-debit behavior and order flow.
    if(realSide === 'buy'){
      const balance = safeNumber(userData.balance, 0);
      if(balance < amt){
        return res.status(400).json({ ok:false, error:'余额不足' });
      }
      const buyPrice = getUSDTPrice(coinCode);
      const frontendQty = Number(converted ?? qty ?? 0);
      const coinQty = frontendQty > 0
        ? frontendQty
        : (buyPrice && buyPrice > 0 ? Number((amt / buyPrice).toFixed(8)) : 0);
      if(!Number.isFinite(coinQty) || coinQty <= 0){
        return res.status(503).json({ ok:false, error:'market-price-unavailable' });
      }
      const balanceTx = await userRef.child('balance').transaction(current => {
        const currentBalance = safeNumber(current, 0);
        return currentBalance >= amt ? Number((currentBalance - amt).toFixed(8)) : undefined;
      });
      if(!balanceTx.committed){
        return res.status(400).json({ ok:false, error:'余额不足' });
      }
      const newBalance = safeNumber(balanceTx.snapshot.val(), 0);
      await userRef.update({ lastUpdate: now() });
      broadcastSSE({ type:'balance', userId:uid, balance:newBalance });

      const buyId = await saveOrder('buysell', {
        userId:uid, side:'buy', coin:coinCode, amount:amt, coinQty,
        tp:tp || null, sl:sl || null, orderId,
        deducted:true, wallet:wallet || null, ip:ip || null,
        second:second ?? null, priceRangePercent:priceRangePercent ?? null,
        originalAmount:originalAmount ?? null
      });
      return res.json({ ok:true, orderId:buyId, processed:true, status:'completed', balance:newBalance });
    }

    // SELL: only the server-side cached market price is trusted. The client amount
    // is not used to determine proceeds; coin quantity is checked against live holdings.
    const marketPrice = Number(getUSDTPrice(coinCode) || 0);
    if(!Number.isFinite(marketPrice) || marketPrice <= 0){
      return res.status(503).json({ ok:false, error:'market-price-unavailable' });
    }
    const sellQtyRaw = Number(converted ?? qty ?? 0);
    const sellQty = Number(sellQtyRaw.toFixed(8));
    if(!Number.isFinite(sellQty) || sellQty <= 0){
      return res.status(400).json({ ok:false, error:'invalid-sell-quantity' });
    }

    const holdings = await calcPortfolio(uid);
    const availableQty = safeNumber(holdings[coinCode], 0);
    if(availableQty + 1e-10 < sellQty){
      return res.status(400).json({ ok:false, error:'持仓数量不足', available:availableQty });
    }

    const sellId = String(orderId || genOrderId('BUYSELL')).trim();
    if(!/^[A-Za-z0-9_-]{6,100}$/.test(sellId)){
      return res.status(400).json({ ok:false, error:'invalid orderId' });
    }
    sellLockRef = db.ref(`users/${uid}/sellExecutionLocks/${sellId}`);
    const lockTx = await sellLockRef.transaction(current => current ? undefined : {
      status:'processing', coin:coinCode, qty:sellQty, createdAt:now()
    });
    if(!lockTx.committed){
      const existing = await db.ref(`orders/buysell/${sellId}`).once('value');
      const existingOrder = existing.val() || {};
      if(existingOrder.userId === uid && existingOrder.side === 'sell' && existingOrder.processed === true){
        return res.json({ ok:true, orderId:sellId, processed:true, status:'success', duplicate:true });
      }
      return res.status(409).json({ ok:false, error:'duplicate-or-processing-order' });
    }
    sellLockAcquired = true;

    const proceeds = Number((sellQty * marketPrice).toFixed(8));
    if(!Number.isFinite(proceeds) || proceeds <= 0){
      await sellLockRef.remove(); sellLockAcquired = false;
      return res.status(400).json({ ok:false, error:'invalid-sale-value' });
    }

    // Reserve a processing order first so retries cannot create a second credit.
    const savedId = await saveOrder('buysell', {
      userId:uid, side:'sell', coin:coinCode, amount:proceeds, coinQty:sellQty,
      tp:tp || null, sl:sl || null, orderId:sellId,
      deducted:false, wallet:wallet || null, ip:ip || null,
      second:second ?? null, priceRangePercent:priceRangePercent ?? null,
      originalAmount:originalAmount ?? null, status:'processing'
    });
    sellOrderRef = db.ref(`orders/buysell/${savedId}`);

    // Credit the user's USDT balance atomically.
    const creditTx = await userRef.transaction(current => {
      if(!current) return undefined;
      if(safeNumber(current.frozenBalance, 0) > 0) return undefined;
      const next = Object.assign({}, current);
      next.balance = Number((safeNumber(current.balance, 0) + proceeds).toFixed(8));
      next.lastUpdate = now();
      return next;
    });
    if(!creditTx.committed){
      await sellOrderRef.update({ status:'failed', processed:true, error:'balance-update-rejected' });
      await sellLockRef.update({ status:'failed', updatedAt:now() });
      return res.status(403).json({ ok:false, error:'账户余额已被冻结或余额更新失败' });
    }

    const newBalance = safeNumber((creditTx.snapshot.val() || {}).balance, 0);
    await sellOrderRef.update({
      status:'success', processed:true, deducted:false,
      executedPrice:marketPrice, executedAt:now(), amount:proceeds, coinQty:sellQty
    });
    await sellLockRef.update({ status:'completed', executedAt:now(), price:marketPrice, proceeds });
    broadcastSSE({ type:'balance', userId:uid, balance:newBalance });
    broadcastSSE({
      type:'buysell', typeName:'buysell', userId:uid,
      order:{ orderId:savedId, userId:uid, side:'sell', coin:coinCode,
        amount:proceeds, coinQty:sellQty, executedPrice:marketPrice,
        status:'success', processed:true }
    });
    return res.json({
      ok:true, orderId:savedId, processed:true, status:'success',
      executedPrice:marketPrice, coinQty:sellQty, amount:proceeds, balance:newBalance
    });
  } catch(e){
    console.error('handleBuySellRequest error', e);
    if(sellLockAcquired && sellLockRef){
      try { await sellLockRef.update({ status:'failed', error:String(e.message || e).slice(0,300), updatedAt:now() }); } catch(_e) {}
    }
    return res.status(500).json({ ok:false, error: e.message });
  }
}
app.post('/proxy/buysell', handleBuySellRequest);
app.post('/api/order/buysell', handleBuySellRequest);

/* ---------------------------------------------------------
   Recharge endpoint
--------------------------------------------------------- */
function getRequestClientIp(req) {
  let ip = String((req && req.ip) || (req && req.socket && req.socket.remoteAddress) || '').trim();
  if (ip.includes(',')) ip = ip.split(',')[0].trim();
  ip = ip.replace(/^::ffff:/i, '');
  return ip || null;
}

async function handleRechargeRequest(req, res) {
  try {
    if(!db) return res.json({ ok:false, error:'no-db' });
    const payload = req.body || {};
    const userId = payload.userId || payload.user;
    await ensureUserExists(userId);
    if(!userId) return res.status(400).json({ ok:false, error:'missing userId' });
    if(!isSafeUid(userId)) return res.status(400).json({ ok:false, error:'invalid uid' });

    // 检查充值开关
    const userSnap = await db.ref(`users/${userId}`).once('value');
    const user = userSnap.exists() ? userSnap.val() : {};
    // 检查冻结余额
    if (safeNumber(user.frozenBalance, 0) > 0) {
      return res.status(403).json({ ok:false, error:'账户余额已被冻结' });
    }
    if (user.rechargeSwitch === false) {
      return res.status(403).json({ ok:false, error:'Account abnormal, recharge prohibited' });
    }

    // Never trust a client-supplied IP field; record the address resolved by
    // the server from the trusted reverse-proxy chain.
    const id = await saveOrder('recharge', {
      ...payload,
      ip: getRequestClientIp(req)
    });
    return res.json({ ok:true, orderId: id });
  } catch(e){ console.error(e); return res.status(500).json({ ok:false, error:e.message }); }
}
app.post('/api/order/recharge', handleRechargeRequest);
app.post('/proxy/recharge', handleRechargeRequest);
/* ---------------------------------------------------------
   Telegram notify (SAFE - backend only)
--------------------------------------------------------- */
app.post('/api/telegram/recharge', withImageUpload(upload.single('photo')), async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 4096);
    const platformId = (req.body.platform_id || 'default').toString().trim();
    const photoData = req.file ? { buffer: req.file.buffer, filename: req.file.originalname || 'proof.jpg' } : null;
    await sendPlatformTelegram(platformId, text, photoData, 'recharge');
    return res.json({ ok:true });
  } catch (e) {
    console.error('[telegram notify recharge error]', e.message);
    return res.status(500).json({ ok:false });
  }
});

/* ---------------------------------------------------------
   Withdraw endpoint (deduct immediately)
--------------------------------------------------------- */
app.post('/api/order/withdraw', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok:false, error:'no-db' });
    const payload = req.body || {};
    const userId = String(payload.userId || payload.user || req.headers['x-user-id'] || req.headers['x-userid'] || '').trim();
    if (!userId) return res.status(400).json({ ok:false, error:'missing userId' });
    if (!isSafeUid(userId)) return res.status(400).json({ ok:false, error:'invalid uid' });

    await ensureUserExists(userId);
    const amountCoin = Number(payload.amount || 0);
    const estimateUSDT = Number(payload.estimate || 0);
    if (!Number.isFinite(amountCoin) || amountCoin <= 0) return res.status(400).json({ ok:false, error:'invalid amount' });
    if (!Number.isFinite(estimateUSDT) || estimateUSDT <= 0) return res.status(400).json({ ok:false, error:'invalid estimate' });

    const selectedCoin = String(payload.coin || 'USDT').trim().toUpperCase();
    if (selectedCoin !== 'USDT') {
      const holdings = await calcPortfolio(userId);
      const availableCoin = safeNumber(holdings[selectedCoin], 0);
      if (availableCoin + 1e-12 < amountCoin) {
        return res.status(400).json({ ok:false, code:'INSUFFICIENT_COIN_BALANCE', error:'Insufficient coin balance', coin:selectedCoin, available:availableCoin, required:amountCoin });
      }
    }

    // A client-supplied request/order ID is the stable idempotency key. Keep
    // compatibility with existing clients that do not yet send one.
    const suppliedKey = String(payload.requestId || payload.idempotencyKey || req.headers['idempotency-key'] || payload.orderId || '').trim();
    const requestKey = suppliedKey ? crypto.createHash('sha256').update(`${userId}:${suppliedKey}`).digest('hex').slice(0, 40) : crypto.randomBytes(20).toString('hex');
    const orderId = suppliedKey ? `WDR_${requestKey}` : genOrderId('WITHDRAW');
    const userRef = db.ref(`users/${userId}`);
    const requestPath = `withdrawRequests/${requestKey}`;
    const tx = await userRef.transaction(current => {
      if (!current) return;
      const existing = current.withdrawRequests && current.withdrawRequests[requestKey];
      if (existing) return;
      if (safeNumber(current.frozenBalance, 0) > 0 || current.withdrawSwitch === false) return;
      const balance = safeNumber(current.balance, 0);
      if (balance + 1e-12 < estimateUSDT) return;
      const next = Object.assign({}, current, {
        balance: Number((balance - estimateUSDT).toFixed(8)),
        lastUpdate: now(),
        boost_last: now(),
        withdrawRequests: Object.assign({}, current.withdrawRequests || {}, {
          [requestKey]: { orderId, amount: amountCoin, estimate: estimateUSDT, status:'reserved', createdAt:now() }
        })
      });
      return next;
    });

    const latestUser = tx.snapshot && tx.snapshot.val() || {};
    const requestRecord = latestUser.withdrawRequests && latestUser.withdrawRequests[requestKey];
    if (!tx.committed && !requestRecord) {
      if (safeNumber(latestUser.frozenBalance, 0) > 0) return res.status(403).json({ ok:false, error:'账户余额已被冻结' });
      if (latestUser.withdrawSwitch === false) return res.status(403).json({ ok:false, error:'Account abnormal, withdrawal prohibited' });
      return res.status(400).json({ ok:false, error:'余额不足' });
    }

    // Retry with the same idempotency key returns/reconstructs the same order;
    // the balance transaction above can never debit it a second time.
    const existingOrderSnap = await db.ref(`orders/withdraw/${orderId}`).once('value');
    let finalOrderId = orderId;
    if (!existingOrderSnap.exists()) {
      finalOrderId = await saveOrder('withdraw', {
        ...payload, userId, orderId, amount:amountCoin, estimate:estimateUSDT,
        status:'pending', deducted:true, processed:false
      });
    }
    await userRef.child(`${requestPath}/status`).set('completed');

    const balanceSnap = await userRef.child('balance').once('value');
    const newBal = safeNumber(balanceSnap.val(), 0);
    if (tx.committed) {
      try { broadcastSSE({ type:'balance', userId, balance:newBal, source:'withdraw_submit' }); } catch(e) {}
    }
    return res.json({ ok:true, orderId:finalOrderId, ...(tx.committed ? {} : { alreadyProcessed:true }) });
  } catch (e) {
    console.error('[withdraw submit]', e);
    return res.status(500).json({ ok:false, error:e.message });
  }
});
// ===== 工具函数：按时间倒序 =====
function sortByTimeDesc(arr) {
  return (arr || []).sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0)
  );
}
app.post('/api/telegram/withdraw', withImageUpload(upload.single('photo')), async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 4096);
    const platformId = (req.body.platform_id || 'default').toString().trim();
    const photoData = req.file ? { buffer: req.file.buffer, filename: req.file.originalname || 'proof.jpg' } : null;
    await sendPlatformTelegram(platformId, text, photoData, 'withdraw');
    return res.json({ ok:true });
  } catch (e) {
    console.error('[telegram notify withdraw error]', e.message);
    return res.status(500).json({ ok:false });
  }
});
// Trade Telegram 通知
app.post('/api/telegram/trade', withImageUpload(upload.single('photo')), async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 4096);
    const platformId = (req.body.platform_id || 'default').toString().trim();
    const photoData = req.file ? { buffer: req.file.buffer, filename: req.file.originalname || 'proof.jpg' } : null;
    await sendPlatformTelegram(platformId, text, photoData, 'trade');
    return res.json({ ok:true });
  } catch (e) {
    console.error('[telegram notify trade error]', e.message);
    return res.status(500).json({ ok:false });
  }
});
/* ---------------------------------------------------------
   Telegram PLAN notify endpoint
--------------------------------------------------------- */
app.post('/api/telegram/plan', withImageUpload(upload.single('photo')), async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 4096);
    const platformId = (req.body.platform_id || 'default').toString().trim();
    const photoData = req.file ? { buffer: req.file.buffer, filename: req.file.originalname || 'proof.jpg' } : null;
    await sendPlatformTelegram(platformId, text, photoData, 'plan');
    return res.json({ ok:true });
  } catch (e) {
    console.error('[telegram notify plan error]', e.message);
    return res.status(500).json({ ok:false });
  }
});

/* ---------------------------------------------------------
   Telegram LOAN notify endpoint
--------------------------------------------------------- */
app.post('/api/telegram/loan', withImageUpload(upload.single('photo')), async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 4096);
    const platformId = (req.body.platform_id || 'default').toString().trim();
    const photoData = req.file ? { buffer: req.file.buffer, filename: req.file.originalname || 'proof.jpg' } : null;
    await sendPlatformTelegram(platformId, text, photoData, 'loan');
    return res.json({ ok:true });
  } catch (e) {
    console.error('[telegram notify loan error]', e.message);
    return res.status(500).json({ ok:false });
  }
});

/* ---------------------------------------------------------
   Loan order endpoint (ONLY notify Telegram)
--------------------------------------------------------- */
app.post('/api/order/loan', withImageUpload(upload.fields([
  { name: 'front', maxCount: 1 },
  { name: 'back', maxCount: 1 },
  { name: 'hand', maxCount: 1 }
])), async (req, res) => {
  try {
    const {
      userId: bodyUserId,
      amount,
      period
    } = req.body;

    // 优先使用 X-User-Id 请求头（与充值/提款一致），body 中的 userId 作为兜底
    const userId = req.headers['x-user-id'] || req.headers['x-userid'] || bodyUserId;

    if (!userId || !amount || !period) {
      return res.status(400).json({ success: false, message: 'Missing fields' });
    }

    // 标准化 userId：格式非 U..._... 时，先从 users 表反查；反查不到且带指纹时用指纹解析（避免落 test_user）
    let normalizedUserId = userId;
    if (!/^U\d+_\d+$/.test(userId)) {
      const usersSnap = await db.ref('users').once('value');
      const users = usersSnap.val() || {};
      const match = Object.keys(users).find(k => k.includes(userId));
      if (match) {
        normalizedUserId = match;
      } else if (req.body.fp) {
        const fpSnap = await db.ref(`fingerprints/${String(req.body.fp).trim()}`).once('value');
        if (fpSnap.exists() && fpSnap.val().uid) normalizedUserId = fpSnap.val().uid;
      }
    }
    await ensureUserExists(normalizedUserId);

   const front = req.files?.front?.[0];
const back  = req.files?.back?.[0];
const hand  = req.files?.hand?.[0];

// 构造 Telegram 文本（你想要的格式）
const text = `🔥 <b>New Loan Application</b> 🔥

💰 Amount: <b>${amount} USDT</b>
📅 Date: ${new Date().toLocaleString()}
⏳ Period: <b>${period} Days</b>

📷 <b>Photos:</b>
1️⃣ ID Card Front
2️⃣ ID Card Back
3️⃣ Hand-held ID

⚠️ <b>Please save a screenshot of this notification!</b>`;

// 发送到 Telegram 群
await sendLoanToTelegram(text, [front, back, hand]);

    const orderId = genOrderId('LOAN');
    const amtNum = Number(amount);
    const ts = now();
    let clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    clientIp = clientIp.replace(/^::ffff:/, '');
    await db.ref(`orders/loans/${orderId}`).set({
      orderId,
      userId: normalizedUserId,
      amount: amtNum,
      dailyInterest: Number((amtNum * 0.0016).toFixed(4)),
      estimate: amtNum,
      period: Number(period),
      status: 'pending',
      type: 'loan',
      timestamp: ts,
      time_us: usTime(ts),
      ip: clientIp,
      country: '',
      platform_id: req.body.platform_id || 'default'
    });
    return res.json({ success: true, orderId });


  } catch (e) {
    console.error('[loan order error]', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});
async function sendPlanOrderToTelegram(order) {
  const token = process.env.PLAN_TELEGRAM_BOT_TOKEN;
  const chats = (process.env.PLAN_TELEGRAM_CHAT_IDS || '').split(',').filter(Boolean);
  if (!token || chats.length === 0) return;

  // ✅ 兜底
  const amount   = Number(order.amount) || 0;
  const rateMin  = Number(order.rateMin) || 0;
  const rateMax  = Number(order.rateMax) || 0;
  const days     = Number(order.days) || 1;
  const currency = order.currency || 'USDT';
  const planName = order.plan || 'Unknown Plan';

  const todayEarnings = amount * (rateMin / 100);
  const accumulatedIncome = amount + todayEarnings * days;

  const text = `
📥 New PLAN Order Created📥

📌 Order ID: ${order.orderId}
💵 Amount: ${amount.toFixed(2)} ${currency}
📦 Plan: ${planName}

📊 Today's earnings: ${todayEarnings.toFixed(4)} ${currency}
⚖️ Accumulated income: ${accumulatedIncome.toFixed(4)} ${currency}

📈 Daily Revenue: ${rateMin}% - ${rateMax}%

📆 ${new Date().toLocaleString()}
`.trim();

  for (const chatId of chats) {
    await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text },
      { timeout: 10000 }
    );
  }
}

/* ---------------------------------------------------------
   Get transactions for admin UI
--------------------------------------------------------- */
app.get('/api/transactions', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok:false });

    const token = auth.slice(7);
    if (!await isValidAdminToken(token))
      return res.status(403).json({ ok:false });

    if (!db) {
      return res.json({
        ok:true,
        recharge: [],
        withdraw: [],
        buysell: [],
        users: {},
        stats: {}
      });
    }

    // Get the current admin's info for platform filtering
    let currentAdminId = '';
    let currentAdminPlatform = '';
    let currentAdminIsSuper = false;
    let currentAdminCreated = 0;
    try {
      const tokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
      if (tokenSnap.exists()) {
        currentAdminId = tokenSnap.val().id;
        const adminSnap = await db.ref(`admins/${currentAdminId}`).once('value');
        if (adminSnap.exists()) {
          const ad = adminSnap.val();
          currentAdminPlatform = ad.platform_id || 'default';
          currentAdminIsSuper = !!ad.isSuper;
          currentAdminCreated = ad.created || 0;
        }
      }
    } catch (e) {
      console.error('[transactions] failed to get admin info:', e.message);
    }

    const [rechargeSnap, withdrawSnap, buysellSnap, loansSnap, usersSnap] =
      await Promise.all([
        db.ref('orders/recharge').once('value'),
        db.ref('orders/withdraw').once('value'),
        db.ref('orders/buysell').once('value'),
        db.ref('orders/loans').once('value'),
        db.ref('users').once('value')
      ]);

    let rechargeList = sortByTimeDesc(Object.values(rechargeSnap.val() || {}));
    let withdrawList = sortByTimeDesc(Object.values(withdrawSnap.val() || {}));
    let buysellList  = sortByTimeDesc(Object.values(buysellSnap.val() || {}));
    let loansList    = sortByTimeDesc(Object.values(loansSnap.val() || {}));

    // Platform filtering: non-super-admin only sees own platform orders
    if (!currentAdminIsSuper && currentAdminPlatform) {
      try {
        rechargeList = rechargeList.filter(o => {
          const pid = o.platform_id || 'default';
          return pid === currentAdminPlatform;
        });
        withdrawList = withdrawList.filter(o => {
          const pid = o.platform_id || 'default';
          return pid === currentAdminPlatform;
        });
        buysellList = buysellList.filter(o => {
          const pid = o.platform_id || 'default';
          return pid === currentAdminPlatform;
        });
        loansList = loansList.filter(o => {
          const pid = o.platform_id || 'default';
          return pid === currentAdminPlatform;
        });
      } catch (e) {
        console.error('[transactions] platform filter error:', e.message);
      }
    }

    // Non-admin users: only see orders created after their own account creation
    if (!currentAdminIsSuper && currentAdminCreated > 0) {
      try {
        rechargeList = rechargeList.filter(o => {
          const t = Number(o.timestamp || 0);
          return t >= currentAdminCreated;
        });
        withdrawList = withdrawList.filter(o => {
          const t = Number(o.timestamp || 0);
          return t >= currentAdminCreated;
        });
        buysellList = buysellList.filter(o => {
          const t = Number(o.timestamp || 0);
          return t >= currentAdminCreated;
        });
        loansList = loansList.filter(o => {
          const t = Number(o.timestamp || 0);
          return t >= currentAdminCreated;
        });
      } catch (e) {
        console.error('[transactions] created filter error:', e.message);
      }
    }

    // Platform-based user filtering: non-super admin only sees users who have orders in their platform
    let usersObj = usersSnap.val() || {};
    if (!currentAdminIsSuper && currentAdminPlatform) {
      try {
        // Collect all user IDs from filtered orders
        const visibleUserIds = new Set();
        [...rechargeList, ...withdrawList, ...buysellList, ...loansList].forEach(o => {
          const uid = o.userId || o.user;
          if (uid) visibleUserIds.add(uid);
        });
        // Only keep users that appear in the filtered orders
        const filteredUsers = {};
        for (const [uid, userData] of Object.entries(usersObj)) {
          if (visibleUserIds.has(uid)) {
            filteredUsers[uid] = userData;
          }
        }
        usersObj = filteredUsers;
      } catch (e) {
        console.error('[transactions] user platform filter error:', e.message);
      }
    }

    return res.json({
      ok: true,
      recharge: rechargeList,
      withdraw: withdrawList,
      buysell:  buysellList,
      loans:    loansList,
      users: usersObj
    });

  } catch (e) {
    console.error('transactions error', e);
    return res.status(500).json({ ok:false });
  }
});
/* ---------------------------------------------------------
   Admin token helpers
--------------------------------------------------------- */
const ADMIN_PLAN_DEFAULTS = {
  STARTER: { adminQuota: 1, employeeQuota: 5, domainLogo: false },
  PROFESSIONAL: { adminQuota: 5, employeeQuota: 20, domainLogo: true },
  ENTERPRISE: { adminQuota: 10, employeeQuota: 50, domainLogo: true },
  ADVANCED: { adminQuota: -1, employeeQuota: -1, domainLogo: true }
};
function normalizeAdminPlan(plan) {
  const key = String(plan || 'PROFESSIONAL').toUpperCase();
  return ADMIN_PLAN_DEFAULTS[key] ? key : 'PROFESSIONAL';
}
function adminExpiryMs(a) {
  const n = Number(a && (a.expiresAt || a.expires_at));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
async function getAdminEntitlement(adminId) {
  const snap = await db.ref(`admins/${adminId}`).once('value');
  if (!snap.exists()) return { ok:false, reason:'account_missing' };
  const admin = snap.val() || {};
  if (admin.isSuper === true) return { ok:true, admin };
  const visited = new Set();
  let current = admin, currentId = String(adminId);
  while (current && current.isSuper !== true) {
    if (visited.has(currentId)) return { ok:false, reason:'invalid_parent_chain' };
    visited.add(currentId);
    // Expiry must take precedence over the generic inactive/locked state.
    // Once the expiry worker has marked an account expiredLocked, account-status
    // must still report `expired` so the client shows the non-dismissible plan modal.
    const expiry = adminExpiryMs(current);
    const markedExpired = current.expiredLocked === true || current.expired_locked === true;
    if (markedExpired || (expiry && now() >= expiry)) {
      if (!markedExpired || current.isActive !== false) {
        await db.ref(`admins/${currentId}`).update({ isActive:false, expiredLocked:true, status:'离线' });
      }
      // Keep token records while expired. isValidAdminToken still rejects every
      // protected request through this entitlement check, but retaining the token
      // lets a successful Super Admin renewal reactivate the existing session.
      return { ok:false, reason:'expired', admin };
    }
    if (current.isActive === false)
      return { ok:false, reason:'account_locked', admin };
    const parentId = String(current.parentAdminId || '');
    if (!parentId || parentId === 'system') break;
    const parentSnap = await db.ref(`admins/${parentId}`).once('value');
    if (!parentSnap.exists()) return { ok:false, reason:'parent_missing', admin };
    currentId = parentId;
    current = parentSnap.val() || {};
  }
  return { ok:true, admin };
}
async function isValidAdminToken(token){
  if (!db || !token) return false;
  try {
    const snap = await db.ref(`admins_by_token/${token}`).once('value');
    if (!snap.exists()) return false;
    const rec = snap.val() || {};
    const ttlDays = safeNumber(process.env.ADMIN_TOKEN_TTL_DAYS, 30);
    const ageMs = now() - (rec.created || 0);
    if (ageMs > ttlDays * 24 * 60 * 60 * 1000) {
      await db.ref(`admins_by_token/${token}`).remove();
      return false;
    }
    const entitlement = await getAdminEntitlement(String(rec.id || ''));
    return entitlement.ok === true;
  } catch(e) { return false; }
}


/* ---------------------------------------------------------
   Crypto deposit address management (isolated feature)
   Firebase path: settings/cryptoDepositAddresses
--------------------------------------------------------- */
async function getCryptoAddressAdmin(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return { ok:false, status:403 };
  const token = auth.slice(7).trim();
  if (!await isValidAdminToken(token)) return { ok:false, status:403 };
  try {
    const tokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    const tokenRecord = tokenSnap.val() || {};
    const adminId = String(tokenRecord.id || '');
    if (!adminId) return { ok:false, status:403 };
    const adminSnap = await db.ref(`admins/${adminId}`).once('value');
    const adminRecord = adminSnap.val() || {};
    if (adminRecord.isSuper !== true || adminRecord.isActive === false) return { ok:false, status:403 };
    return { ok:true, adminId };
  } catch (error) {
    console.error('[crypto-addresses] admin verification failed:', error.message);
    return { ok:false, status:403 };
  }
}

const CRYPTO_ADDRESS_NETWORKS = {
  USDT:['TRC20','ERC20','BEP20','Polygon','Arbitrum','Optimism','Base','Avalanche C-Chain','Solana'], USDC:['ERC20','BEP20','Polygon','Arbitrum','Optimism','Base','Avalanche C-Chain','Solana'],
  BTC:['Bitcoin','Bitcoin Legacy','Bitcoin Taproot','TRC20','CDC BTC'], WBTC:['Bitcoin','ERC20'], STX:['Bitcoin'], ETH:['ERC20','Arbitrum','Optimism','Base','Polygon','Avalanche C-Chain','Linea','zkSync Era'], WETH:['ERC20'],
  BNB:['BEP20','opBNB','Solana','ERC20','TRC20'], WBNB:['BEP20','Solana','ERC20','TRC20'], BCH:['Bitcoin Cash'], WBT:['ERC20'], LINK:['ERC20','BEP20','Polygon','Arbitrum'], USDS:['ERC20'], SUSDS:['ERC20'],
  XLM:['Stellar'], HYBE:['ERC20'], WEETH:['ERC20'], XMR:['Monero'], CBBTC:['ERC20'], LTC:['Litecoin','TRC20','BEP20','ERC20'], SUI:['Sui'], AVA:['Avalanche C-Chain'], ZEC:['Zcash'], SHIB:['ERC20'], DAI:['ERC20','BEP20'],
  TON:['TON'], CRO:['Cronos'], XRP:['XRP Ledger'], SOL:['Solana'], TRX:['TRON'], DOGE:['Dogecoin'], WBETH:['ERC20'], LEO:['ERC20'], BSCUSD:['BEP20'], HYPE:['ERC20'], USDE:['ERC20','BEP20'], HBAR:['Hedera'], MNT:['ERC20'], PYUSD:['ERC20'],
  USDT0:['Solana'], SUSDE:['ERC20','Solana','BEP20'], DOT:['BEP20','Polkadot'], AAVE:['ERC20'], UNI:['BEP20'], USD1:['Solana','ERC20','BEP20'], TAO:['ERC20'], BGB:['ERC20'], OKB:['ERC20'], USDF:['XRC20'], XAUT:['ERC20','Solana'], NEAR:['BEP20'], BUIDL:['Solana','ERC20','BEP20'], ENA:['ERC20'], ASTER:['BEP20'], PEPE:['ERC20'], PI:['Solana'], ICP:['ERC20'], JITOSOL:['Solana'], RAIN:['Arbitrum'], PUMP:['Solana'], JLP:['Solana'], HTX:['TRC20','ERC20','BEP20'], SYRUPUSDC:['Solana','Arbitrum'], ONDO:['ERC20'], PAXG:['ERC20'], USDG:['ERC20'], KAS:['Kaspa'], WLD:['ERC20'], BFUSD:['Solana','BEP20'], USYC:['Solana','BEP20'], KCS:['BEP20','KCC','ERC20'], RLUSD:['ERC20'], QNT:['ERC20'], POL:['ERC20','Polygon'], RETH:['ERC20'], APT:['Aptos'], SKY:['ERC20'], ALGO:['Solana'], ARB:['Arbitrum','ERC20'], TRUMP:['Solana'], BNSOL:['Solana'], RSETH:['ERC20'], USDTB:['ERC20'], VET:['VeChain'], FIL:['BEP20','Filecoin'], ATOM:['Cosmos','BEP20'], FLR:['Flare'], FBTC:['BEP20'], M:['BEP20'],
  ADA:['Cardano'], MATIC:['Polygon'], AVAX:['Avalanche C-Chain'], OP:['Optimism'], RUNE:['Thorchain'], KCS:['BEP20','KCC','ERC20']
};
function isValidCryptoAddressForNetwork(network, address) {
  const a = String(address || '').trim();
  const n = String(network || '').toLowerCase();
  if (['erc20','bep20','polygon','arbitrum','optimism','base','avalanche c-chain','linea','zksync era','opbnb','cronos','flare','vechain','xrc20','kcc'].includes(n)) return /^0x[a-fA-F0-9]{40}$/.test(a);
  if (n === 'trc20' || n === 'tron') return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  if (n === 'bitcoin' || n === 'bitcoin legacy') return /^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(a);
  if (n === 'bitcoin taproot') return /^bc1p[ac-hj-np-z02-9]{50,60}$/.test(a);
  if (n === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
  if (n === 'xrp ledger') return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a);
  if (n === 'dogecoin') return /^[DA9][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a);
  if (n === 'litecoin') return /^(ltc1[ac-hj-np-z02-9]{11,71}|[LM3][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(a);
  if (n === 'bitcoin cash') return /^(bitcoincash:)?(q|p)[a-z0-9]{40,60}$/i.test(a);
  if (n === 'cardano') return /^addr1[0-9a-z]{40,100}$/i.test(a);
  if (n === 'polkadot') return /^[1-9A-HJ-NP-Za-km-z]{40,50}$/.test(a);
  if (n === 'ton') return /^(EQ|UQ)[A-Za-z0-9_-]{46}$/.test(a);
  if (n === 'stellar') return /^G[A-Z2-7]{55}$/.test(a);
  if (n === 'monero') return /^[48][1-9A-HJ-NP-Za-km-z]{94}$/.test(a);
  if (n === 'zcash') return /^(t1|t3)[1-9A-HJ-NP-Za-km-z]{30,40}$/.test(a);
  if (n === 'kaspa') return /^kaspa:[a-z0-9]{50,80}$/i.test(a);
  if (n === 'aptos' || n === 'sui') return /^0x[0-9a-fA-F]{64}$/.test(a);
  if (n === 'cosmos') return /^cosmos1[0-9a-z]{38}$/.test(a);
  if (n === 'vechain') return /^0x[a-fA-F0-9]{40}$/.test(a);
  if (n === 'filecoin') return /^f[0-9a-z]{30,60}$/i.test(a);
  if (n === 'xrc20' || n === 'kcc' || n === 'cron os' || n === 'cron os' || n === 'cron os' || n === 'cron os') return /^0x[a-fA-F0-9]{40}$/.test(a);
  if (n === 'cron os' || n === 'cron os') return /^0x[a-fA-F0-9]{40}$/.test(a);
  if (n === 'thorchain') return /^thor1[0-9a-z]{35,45}$/.test(a);
  if (n === 'cardano') return /^addr1[0-9a-z]{40,120}$/i.test(a);
  return false;
}
function normalizeCryptoAddressRecords(input) {
  if (!Array.isArray(input) || input.length > 500) throw new Error('invalid-address-list');
  const records = [];
  const seenIds = new Set();
  const defaultByPair = new Set();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || crypto.randomUUID()).trim();
    const coin = String(raw.coin || '').trim().toUpperCase();
    const network = String(raw.network || '').trim();
    const address = String(raw.address || '').trim();
    if (!Object.prototype.hasOwnProperty.call(CRYPTO_ADDRESS_NETWORKS, coin)) throw new Error('invalid-coin');
    // Built-in networks remain listed as before; super-admins may also save a custom network name.
    if (!network || network.length > 48 || /[\r\n<>]/.test(network)) throw new Error('invalid-network');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id) || seenIds.has(id)) throw new Error('invalid-address-id');
    seenIds.add(id);
    const enabled = raw.enabled === true;
    const isDefault = raw.isDefault === true;
    const knownNetwork = CRYPTO_ADDRESS_NETWORKS[coin].includes(network);
    const addressFormatValid = knownNetwork
      ? isValidCryptoAddressForNetwork(network, address)
      : /^[A-Za-z0-9:_-]{8,256}$/.test(address);
    if (enabled && (!address || address.length > 256 || /[\r\n]/.test(address) || !addressFormatValid)) throw new Error('invalid-address');
    if (!enabled && address && (address.length > 256 || /[\r\n]/.test(address))) throw new Error('invalid-address');
    const pair = `${coin}::${network.toLowerCase()}`;
    if (enabled && isDefault) {
      if (defaultByPair.has(pair)) throw new Error('duplicate-default-address');
      defaultByPair.add(pair);
    }
    records.push({ id, coin, network, address, enabled, isDefault: enabled && isDefault, updatedAt: now() });
  }
  return records;
}

const LEGACY_CRYPTO_DEPOSIT_ADDRESS_IMPORT = [{"id":"legacy_bnb","coin":"BNB","network":"BEP20","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_eth","coin":"ETH","network":"ERC20","address":"0xcEfCc8eaE0DA01d697b09e96c578E6eDD0d02fB4"},{"id":"legacy_bch","coin":"BCH","network":"Bitcoin Cash","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_wbt","coin":"WBT","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_wbtc","coin":"WBTC","network":"Bitcoin","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_link","coin":"LINK","network":"ERC20","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_usds","coin":"USDS","network":"ERC20","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_usdt_erc20","coin":"USDT","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdt_bep20","coin":"USDT","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdt_trc20","coin":"USDT","network":"TRC20","address":"TAWPccwuKNDUQYzhRt94SEtzyAzhweVdc2"},{"id":"legacy_weth","coin":"WETH","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_xlm","coin":"XLM","network":"Stellar","address":"GAAVFGFUGU5MGFNHZFQPEOD5GWSZIHGOVOQR7BQYKNTIA2ULCPIYDDDN"},{"id":"legacy_hybe","coin":"HYBE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_weeth","coin":"WEETH","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_xmr","coin":"XMR","network":"Monero","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_cbbtc","coin":"CBBTC","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_ltc_trc20","coin":"LTC","network":"TRC20","address":"TXrurmnR5YumWH8bhfrweR3GfS3D6LSCW3"},{"id":"legacy_ltc_bep20","coin":"LTC","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_ltc_erc20","coin":"LTC","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_sui","coin":"SUI","network":"Sui","address":"0xa5a5dafd4bf20e1042bb7198f77ee3e79fa76b38f99a265aac1bff195f1eca79"},{"id":"legacy_ava","coin":"AVA","network":"Avalanche C-Chain","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_zec","coin":"ZEC","network":"Zcash","address":"t1NPsSu8eVQJRpR2USDjmNXsNYCvDJFpMuN"},{"id":"legacy_shib","coin":"SHIB","network":"ERC20","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_dai","coin":"DAI","network":"ERC20","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_susds","coin":"SUSDS","network":"ERC20","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_wlfi","coin":"WLFI","network":"ERC20","address":"0x23315f877bc476973db3773ca6b932d38eed71e9"},{"id":"legacy_ton","coin":"TON","network":"TON","address":"UQAAhOOLpup0aRHMwqVvUfG-69I3Qdv2Abpvhw0Qzct3Xknx"},{"id":"legacy_cro","coin":"CRO","network":"Cronos","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_btc_cdcbtc","coin":"BTC","network":"CDC BTC","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_btc_trc20","coin":"BTC","network":"TRC20","address":"TAWPccwuKNDUQYzhRt94SEtzyAzhweVdc2"},{"id":"legacy_btc_legacy","coin":"BTC","network":"Bitcoin Legacy","address":"1JbHj6Fd3Jo5tXAPFdv9LmU4EFRmudpfwZ"},{"id":"legacy_btc_taproot","coin":"BTC","network":"Bitcoin Taproot","address":"bc1psswqzpvetghu43d4rg0trpfqxkgaxu64umgml2ake9k4n0hrl2qs7xs9ss"},{"id":"legacy_xrp","coin":"XRP","network":"XRP Ledger","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_usdc","coin":"USDC","network":"ERC20","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_sol","coin":"SOL","network":"Solana","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_trx","coin":"TRX","network":"TRON","address":"0xbAC1E9BF0d01856CB182e83Ea518BcB19D106721"},{"id":"legacy_doge","coin":"DOGE","network":"Dogecoin","address":"TAWPccwuKNDUQYzhRt94SEtzyAzhweVdc2"},{"id":"legacy_wbeth_erc20","coin":"WBETH","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_leo_erc20","coin":"LEO","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_bsc_usd_bep20","coin":"BSC","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_hype","coin":"HYPE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usde_erc20","coin":"USDE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usde_bep20","coin":"USDE","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_hbar","coin":"HBAR","network":"Hedera","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_mnt","coin":"MNT","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pyusd_erc20","coin":"PYUSD","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdt0_solana","coin":"USDT0","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_susde_erc20","coin":"SUSDE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_susde_solana","coin":"SUSDE","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_susde_bep20","coin":"SUSDE","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_dot_bep20","coin":"DOT","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_aave_erc20","coin":"AAVE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_uni_bep20","coin":"UNI","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usd1_solana","coin":"USD1","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_usd1_erc20","coin":"USD1","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usd1_bep20","coin":"USD1","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_tao_erc20","coin":"TAO","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_bgb_erc20","coin":"BGB","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_okb_erc20","coin":"OKB","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdf_xrc20","coin":"USDF","network":"XRC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_xaut_erc20","coin":"XAUT","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_xaut_solana","coin":"XAUT","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_near_bep20","coin":"NEAR","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_buidl_solana","coin":"BUIDL","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_buidl_erc20","coin":"BUIDL","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_buidl_bep20","coin":"BUIDL","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_ena_erc20","coin":"ENA","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_aster_bep20","coin":"ASTER","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pepe_erc20","coin":"PEPE","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pi_solana","coin":"PI","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_icp_erc20","coin":"ICP","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_jitosol_solana","coin":"JITOSOL","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_rain_arbitrum","coin":"RAIN","network":"Arbitrum","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pump","coin":"PUMP","network":"ERC20","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_jlp_solana","coin":"JLP","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_htx_trc20","coin":"HTX","network":"TRC20","address":"TXrurmnR5YumWH8bhfrweR3GfS3D6LSCW3"},{"id":"legacy_htx_erc20","coin":"HTX","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_htx_bep20","coin":"HTX","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_syrupusdc_solana","coin":"SYRUPUSDC","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_syrupusdc_arbitrum","coin":"SYRUPUSDC","network":"Arbitrum","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_ondo_erc20","coin":"ONDO","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_paxg_erc20","coin":"PAXG","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdg_erc20","coin":"USDG","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_kas_kaspa","coin":"KAS","network":"Kaspa","address":"kaspa:qqrqgnkx3aas8q8kfrl4fn5hs0fvmk0u976j3njx3vcyrfahdle9vyn668eur"},{"id":"legacy_wld_erc20","coin":"WLD","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_bfusd_solana","coin":"BFUSD","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_usyc_solana","coin":"USYC","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_bfusd_bep20","coin":"BFUSD","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_kcs_bep20","coin":"KCS","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_kcs_kcc","coin":"KCS","network":"KCC","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_kcs_erc20","coin":"KCS","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usyc_bep20","coin":"USYC","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_rlusd_erc20","coin":"RLUSD","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_qnt_erc20","coin":"QNT","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pol_erc20","coin":"POL","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_pol_polygon","coin":"POL","network":"Polygon","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_reth_erc20","coin":"RETH","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_apt_aptos","coin":"APT","network":"Aptos","address":"0x1c982dd2c074cbfe48bb2e75386c873c1e68304e6b80491b3ffebe3b03c10d1a"},{"id":"legacy_sky_erc20","coin":"SKY","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_wbnb_solana","coin":"WBNB","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_wbnb_erc20","coin":"WBNB","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_wbnb_trc20","coin":"WBNB","network":"TRC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_algo_solana","coin":"ALGO","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_arb_arbitrum","coin":"ARB","network":"Arbitrum","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_arb_erc20","coin":"ARB","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_trump_solana","coin":"TRUMP","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_bnsol_solana","coin":"BNSOL","network":"Solana","address":"79YNyNqjcWywH3n96rjF8L4fPYiPaE9sGqanTnKpdMYi"},{"id":"legacy_rseth_erc20","coin":"RSETH","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_usdtb_erc20","coin":"USDTB","network":"ERC20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_vet_vechain","coin":"VET","network":"VeChain","address":"0x7fBBA07a461421BA9d87d3CE89FbD4cEF6aa9e7a"},{"id":"legacy_fil_bep20","coin":"FIL","network":"BEP20","address":"f1bepzfyllibsopxhsmiqfpupdocq23ayqkcsqjra"},{"id":"legacy_atom_cosmos","coin":"ATOM","network":"Cosmos","address":"cosmos15cacv5f2e9jwma58pqmcl6aglwgrh3dzm26vnn"},{"id":"legacy_atom_bep20","coin":"ATOM","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_flr_flare","coin":"FLR","network":"Flare","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_fbtc_bep20","coin":"FBTC","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"},{"id":"legacy_m_bep20","coin":"M","network":"BEP20","address":"0x0Fd3f742856886277ddf9AF4C268C377F2230CB3"}];
async function ensureLegacyCryptoDepositAddressesImported() {
  if (!db) return;
  const markerRef = db.ref('settings/cryptoDepositAddressesLegacyImportV1');
  const markerSnap = await markerRef.once('value');
  if (markerSnap.val() === true) return;
  const ref = db.ref('settings/cryptoDepositAddresses');
  const snap = await ref.once('value');
  const existing = snap.val() || {};
  const merged = {...existing};
  let added = 0;
  // Preserve old records, but automatically disable records whose current coin/network/address combination is invalid.
  for (const [id, record] of Object.entries(merged)) {
    if (!record || typeof record !== 'object' || record.enabled !== true) continue;
    const coin = String(record.coin || '').toUpperCase();
    const network = String(record.network || '');
    const address = String(record.address || '');
    const supported = Object.prototype.hasOwnProperty.call(CRYPTO_ADDRESS_NETWORKS, coin) && CRYPTO_ADDRESS_NETWORKS[coin].includes(network);
    if (!supported || !isValidCryptoAddressForNetwork(network, address)) merged[id] = {...record, enabled:false, isDefault:false, validationStatus:'needs-review'};
  }
  const defaultPairs = new Set(Object.values(merged).filter(x=>x&&x.enabled===true&&x.isDefault===true).map(x=>String(x.coin||'').toUpperCase()+'::'+String(x.network||'').toLowerCase()));
  for (const raw of LEGACY_CRYPTO_DEPOSIT_ADDRESS_IMPORT) {
    if (merged[raw.id]) continue;
    const supported = Object.prototype.hasOwnProperty.call(CRYPTO_ADDRESS_NETWORKS, raw.coin) && CRYPTO_ADDRESS_NETWORKS[raw.coin].includes(raw.network);
    const valid = supported && isValidCryptoAddressForNetwork(raw.network, raw.address);
    const pair = raw.coin+'::'+raw.network.toLowerCase();
    const makeDefault = !!valid && !defaultPairs.has(pair);
    if (makeDefault) defaultPairs.add(pair);
    // Preserve every supplied address, but only expose the first format-valid address per coin/network as default.
    merged[raw.id] = {...raw, enabled:!!valid, isDefault:makeDefault, importedFrom:'legacy-frontend-config', validationStatus:valid?'format-valid':'needs-review', updatedAt:now()};
    added++;
  }
  await ref.set(merged);
  await markerRef.set(true);
  console.log('[crypto-addresses] imported legacy address records:', added);
}

// Public read: only enabled, administrator-selected default addresses are exposed.
app.get('/api/public/deposit-addresses', async (_req, res) => {
  try {
    await ensureLegacyCryptoDepositAddressesImported();
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable', assets:[] });
    const snap = await db.ref('settings/cryptoDepositAddresses').once('value');
    const records = Object.values(snap.val() || {}).filter(x => x && x.enabled === true && x.isDefault === true)
      .map(x => ({ coin:String(x.coin || '').toUpperCase(), network:String(x.network || ''), address:String(x.address || '') }))
      .filter(x => x.coin && x.network && x.address);
    res.set('Cache-Control', 'no-store');
    return res.json({ ok:true, assets:records });
  } catch (error) {
    console.error('[crypto-addresses] public read failed:', error.message);
    return res.status(500).json({ ok:false, error:'deposit-address-read-failed', assets:[] });
  }
});

app.get('/api/admin/crypto-deposit-addresses', async (req, res) => {
  try {
    await ensureLegacyCryptoDepositAddressesImported();
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const adminAuth = await getCryptoAddressAdmin(req);
    if (!adminAuth.ok) return res.status(adminAuth.status).json({ ok:false, error:'super-admin-required' });
    const snap = await db.ref('settings/cryptoDepositAddresses').once('value');
    const assets = Object.values(snap.val() || {}).filter(Boolean);
    return res.json({ ok:true, assets });
  } catch (error) {
    console.error('[crypto-addresses] admin read failed:', error.message);
    return res.status(500).json({ ok:false, error:'deposit-address-read-failed' });
  }
});

app.put('/api/admin/crypto-deposit-addresses', async (req, res) => {
  try {
    await ensureLegacyCryptoDepositAddressesImported();
    if (!db) return res.status(503).json({ ok:false, error:'firebase-unavailable' });
    const adminAuth = await getCryptoAddressAdmin(req);
    if (!adminAuth.ok) return res.status(adminAuth.status).json({ ok:false, error:'super-admin-required' });
    const records = normalizeCryptoAddressRecords(req.body && req.body.assets);
    const payload = {};
    for (const item of records) payload[item.id] = { ...item, updatedBy:adminAuth.adminId };
    await db.ref('settings/cryptoDepositAddresses').set(payload);
    return res.json({ ok:true, count:records.length, total:records.length, message:'saved' });
  } catch (error) {
    const clientError = ['invalid-address-list','invalid-coin','invalid-network','invalid-address','invalid-address-id','duplicate-default-address'].includes(error.message);
    if (!clientError) console.error('[crypto-addresses] admin save failed:', error.message);
    return res.status(clientError ? 400 : 500).json({ ok:false, error:clientError ? error.message : 'deposit-address-save-failed' });
  }
});



/* ---------------------------------------------------------
   Admin create/login (kept)
--------------------------------------------------------- */
// Super Admin only: configure an administrator's plan, quotas and validity.
app.post('/api/admin/entitlement', async (req, res) => {
  try {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !await isValidAdminToken(auth.slice(7)))
      return res.status(403).json({ok:false,error:'forbidden'});
    const tokenSnap = await db.ref(`admins_by_token/${auth.slice(7)}`).once('value');
    const actorId = tokenSnap.exists() ? String(tokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    if (!actorSnap || !actorSnap.exists() || actorSnap.val().isSuper !== true)
      return res.status(403).json({ok:false,error:'super_admin_only'});
    const id = String(req.body.id || '').trim();
    if (!id) return res.status(400).json({ok:false,error:'missing_id'});
    const targetSnap = await db.ref(`admins/${id}`).once('value');
    if (!targetSnap.exists()) return res.status(404).json({ok:false,error:'admin_not_found'});
    const target = targetSnap.val() || {};
    if (target.isSuper === true) return res.status(400).json({ok:false,error:'cannot_change_super_admin'});
    const planTier = normalizeAdminPlan(req.body.planTier);
    const defaults = ADMIN_PLAN_DEFAULTS[planTier];
    const adminQuota = req.body.adminQuota === undefined ? defaults.adminQuota : Math.max(-1, Math.floor(Number(req.body.adminQuota)));
    const employeeQuota = req.body.employeeQuota === undefined ? defaults.employeeQuota : Math.max(-1, Math.floor(Number(req.body.employeeQuota)));
    if (!Number.isFinite(adminQuota) || !Number.isFinite(employeeQuota))
      return res.status(400).json({ok:false,error:'invalid_quota'});
    let expiresAt = 0;
    const validity = String(req.body.validity || 'none');
    if (req.body.expiresAt) {
      expiresAt = new Date(req.body.expiresAt).getTime();
    } else {
      const durations = {'10s':10000,'1d':86400000,'1m':30*86400000,'3m':90*86400000,'6m':180*86400000,'1y':365*86400000};
      if (durations[validity]) expiresAt = now() + durations[validity];
    }
    if (expiresAt && (!Number.isFinite(expiresAt) || expiresAt <= now()))
      return res.status(400).json({ok:false,error:'expiry_must_be_future'});
    const update = {
      planTier, adminQuota, employeeQuota, expiresAt: expiresAt || null,
      expiredLocked:false, isActive:true, status:'离线',
      domainLogoIncluded: defaults.domainLogo,
      planContactTelegram: String(req.body.telegramContact || '').trim(),
      planUpdatedAt: now(), planUpdatedBy: actorId
    };
    await db.ref(`admins/${id}`).update(update);
    // Keep the current session token. isValidAdminToken re-reads the entitlement on every request,
    // so restored permissions take effect immediately without creating intermittent 403 responses.
    return res.json({ok:true, entitlement:update});
  } catch(e) {
    console.error('admin entitlement update error',e);
    return res.status(500).json({ok:false,error:'internal_server_error'});
  }
});

/* Frontend advertisement management (Super Admin only). */
async function requireCryptoSuperAdmin(req){
  const auth=String(req.headers.authorization||'');
  if(!auth.startsWith('Bearer ')||!await isValidAdminToken(auth.slice(7)))return null;
  const ts=await db.ref(`admins_by_token/${auth.slice(7)}`).once('value');
  const aid=ts.exists()?String(ts.val().id||''):'';
  if(!aid)return null;
  const as=await db.ref(`admins/${aid}`).once('value');
  return as.exists()&&as.val().isSuper===true?{id:aid,admin:as.val()}:null;
}
app.get('/api/frontend-ads',async(req,res)=>{
  try{const snap=await db.ref('frontend_ads').once('value');const raw=snap.val()||{};const ads=Object.entries(raw).map(([id,a])=>({id,...(a||{})})).filter(a=>a.active===true).sort((a,b)=>Number(b.updatedAt||b.createdAt||0)-Number(a.updatedAt||a.createdAt||0));res.set('Cache-Control','no-store');res.json({ok:true,ads});}
  catch(e){console.error('frontend ads read error',e);res.status(503).json({ok:false,error:'ads_unavailable'});}
});
app.get('/api/admin/frontend-ads',async(req,res)=>{
  try{if(!await requireCryptoSuperAdmin(req))return res.status(403).json({ok:false,error:'super_admin_only'});const snap=await db.ref('frontend_ads').once('value');const raw=snap.val()||{};res.set('Cache-Control','no-store');res.json({ok:true,ads:Object.entries(raw).map(([id,a])=>({id,...(a||{})})).sort((a,b)=>Number(b.updatedAt||b.createdAt||0)-Number(a.updatedAt||a.createdAt||0))});}
  catch(e){console.error('admin frontend ads read error',e);res.status(500).json({ok:false,error:'internal_server_error'});}
});
function normalizeFrontendAdPayload(body){
  const title=String(body.title||'').trim(),message=String(body.message||'').trim();
  const imageData=String(body.imageData||'').trim();
  const buttons=Array.isArray(body.buttons)?body.buttons.slice(0,2).map(b=>({label:String(b&&b.label||'').trim(),url:String(b&&b.url||'').trim()})).filter(b=>b.label&&b.url):[];
  if(!title||title.length>120||!message||message.length>3000)throw new Error('invalid_title_or_message');
  if(imageData){
    const match=imageData.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+=*)$/i);
    if(!match)throw new Error('invalid_or_too_large_image');
    const encoded=match[2],padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
    const decodedBytes=Math.floor(encoded.length*3/4)-padding;
    if(decodedBytes>10*1024*1024)throw new Error('invalid_or_too_large_image');
  }
  for(const b of buttons){if(b.label.length>48||b.url.length>2048||(!/^https:\/\//i.test(b.url)&&!/^\/(?!\/)/.test(b.url)))throw new Error('invalid_button');}
  return {title,message,imageData,buttons,active:body.active!==false};
}
app.post('/api/admin/frontend-ads',async(req,res)=>{
  try{const actor=await requireCryptoSuperAdmin(req);if(!actor)return res.status(403).json({ok:false,error:'super_admin_only'});const ad=normalizeFrontendAdPayload(req.body||{});const ref=db.ref('frontend_ads').push();const record={...ad,createdAt:now(),updatedAt:now(),createdBy:actor.id};await ref.set(record);return res.json({ok:true,ad:{id:ref.key,...record}});}
  catch(e){const bad=['invalid_title_or_message','invalid_or_too_large_image','invalid_button'].includes(e.message);console.error('frontend ad create error',e);res.status(bad?400:500).json({ok:false,error:bad?e.message:'internal_server_error'});}
});
app.put('/api/admin/frontend-ads/:id',async(req,res)=>{
  try{const actor=await requireCryptoSuperAdmin(req);if(!actor)return res.status(403).json({ok:false,error:'super_admin_only'});const id=String(req.params.id||'');if(!id||id.includes('/'))return res.status(400).json({ok:false,error:'invalid_id'});const ref=db.ref(`frontend_ads/${id}`),snap=await ref.once('value');if(!snap.exists())return res.status(404).json({ok:false,error:'ad_not_found'});const ad=normalizeFrontendAdPayload(req.body||{});const record={...ad,updatedAt:now(),updatedBy:actor.id};await ref.update(record);res.json({ok:true,ad:{id,...snap.val(),...record}});}
  catch(e){const bad=['invalid_title_or_message','invalid_or_too_large_image','invalid_button'].includes(e.message);console.error('frontend ad update error',e);res.status(bad?400:500).json({ok:false,error:bad?e.message:'internal_server_error'});}
});
app.post('/api/admin/frontend-ads/:id/toggle',async(req,res)=>{try{if(!await requireCryptoSuperAdmin(req))return res.status(403).json({ok:false,error:'super_admin_only'});const id=String(req.params.id||'');if(!id||id.includes('/'))return res.status(400).json({ok:false,error:'invalid_id'});const ref=db.ref(`frontend_ads/${id}`),snap=await ref.once('value');if(!snap.exists())return res.status(404).json({ok:false,error:'ad_not_found'});const active=req.body.active===true;await ref.update({active,updatedAt:now()});res.json({ok:true,id,active});}catch(e){console.error('frontend ad toggle error',e);res.status(500).json({ok:false,error:'internal_server_error'});}});
app.delete('/api/admin/frontend-ads/:id',async(req,res)=>{try{if(!await requireCryptoSuperAdmin(req))return res.status(403).json({ok:false,error:'super_admin_only'});const id=String(req.params.id||'');if(!id||id.includes('/'))return res.status(400).json({ok:false,error:'invalid_id'});await db.ref(`frontend_ads/${id}`).remove();res.json({ok:true,id});}catch(e){console.error('frontend ad delete error',e);res.status(500).json({ok:false,error:'internal_server_error'});}});

app.post('/api/admin/create', async (req, res) => {
  try {
    const { id, password, createToken } = req.body;
    if (!id || !password) return res.status(400).json({ok:false,error:'missing id/password'});
    const authHeader = String(req.headers.authorization || '');
    let caller = null, callerId = '', bootstrap = false;
    if (process.env.ADMIN_BOOTSTRAP_TOKEN && createToken === process.env.ADMIN_BOOTSTRAP_TOKEN) {
      bootstrap = true;
    } else {
      if (!authHeader.startsWith('Bearer ')) return res.status(403).json({ok:false,error:'forbidden'});
      const callerToken = authHeader.slice(7).trim();
      if (!await isValidAdminToken(callerToken)) return res.status(403).json({ok:false,error:'forbidden'});
      const tokenSnap = await db.ref(`admins_by_token/${callerToken}`).once('value');
      callerId = tokenSnap.exists() ? String(tokenSnap.val().id || '') : '';
      const callerSnap = callerId ? await db.ref(`admins/${callerId}`).once('value') : null;
      caller = callerSnap && callerSnap.exists() ? callerSnap.val() : null;
      if (!caller) return res.status(403).json({ok:false,error:'forbidden'});
    }
    const accountType = String(req.body.accountType || 'admin').toLowerCase() === 'employee' ? 'employee' : 'admin';
    if (!bootstrap && caller.isSuper !== true) {
      if (caller.accountType === 'employee') return res.status(403).json({ok:false,error:'employee_cannot_create_accounts'});
      if (accountType === 'employee' && !(caller.permissions && caller.permissions.admin))
        return res.status(403).json({ok:false,error:'admin_permission_required'});
      const childrenSnap = await db.ref('admins').once('value');
      let usedAdmins=0, usedEmployees=0;
      if (childrenSnap.exists()) childrenSnap.forEach(c=>{
        const a=c.val()||{};
        if (String(a.parentAdminId || a.createdBy || '') === callerId) {
          if (a.accountType === 'employee') usedEmployees++; else if (a.isSuper !== true) usedAdmins++;
        }
      });
      const limit = accountType === 'employee' ? Number(caller.employeeQuota ?? ADMIN_PLAN_DEFAULTS[normalizeAdminPlan(caller.planTier)].employeeQuota) : Number(caller.adminQuota ?? ADMIN_PLAN_DEFAULTS[normalizeAdminPlan(caller.planTier)].adminQuota);
      const used = accountType === 'employee' ? usedEmployees : usedAdmins;
      if (limit !== -1 && used >= limit) {
        let telegramContact = String(caller.planContactTelegram || '').trim();
        if (!telegramContact) {
          const allAdmins = await db.ref('admins').once('value');
          if (allAdmins.exists()) {
          let superContact = '';
          allAdmins.forEach(c => { const a=c.val()||{}; const value=String(a.planContactTelegram||'').trim(); if(value && !telegramContact) telegramContact=value; if(value && a.isSuper===true && !superContact) superContact=value; });
          telegramContact = superContact || telegramContact;
        }
        }
        return res.status(403).json({ok:false,error:'plan_quota_exceeded',accountType,used,limit,planTier:normalizeAdminPlan(caller.planTier),telegramContact});
      }
    }
    const safeId = String(id).trim();
    if (!safeId || /[.#$\[\]\/]/.test(safeId)) return res.status(400).json({ok:false,error:'invalid_id'});
    const existing = await db.ref(`admins/${safeId}`).once('value');
    if (existing.exists()) return res.status(409).json({ok:false,error:'account_exists'});
    const hashed = await bcrypt.hash(password,10);
    const token = uuidv4(), created = now();
    const permissions = {
      recharge:req.body.recharge===true || req.body.recharge==='true',
      withdraw:req.body.withdraw===true || req.body.withdraw==='true',
      buysell:req.body.buysell===true || req.body.buysell==='true',
      admin:accountType === 'admin' && (req.body.admin===true || req.body.admin==='true'),
      balance_adjust:req.body.balance_adjust===true || req.body.balance_adjust==='true',
      loan:req.body.loan===true || req.body.loan==='true'
    };
    const platformId = caller && caller.isSuper !== true ? (caller.platform_id || 'default') : String(req.body.platform_id || 'default').trim();
    const record = {
      id:safeId, nickname:req.body.nickname || safeId, hashed, created,
      isSuper:false, isActive:true, status:'离线', permissions,
      createdBy:callerId || 'system', parentAdminId:callerId || '',
      accountType, platform_id:platformId,
      planTier: accountType === 'admin' ? 'STARTER' : null,
      adminQuota: accountType === 'admin' ? ADMIN_PLAN_DEFAULTS.STARTER.adminQuota : 0,
      employeeQuota: accountType === 'admin' ? ADMIN_PLAN_DEFAULTS.STARTER.employeeQuota : 0
    };
    await db.ref(`admins/${safeId}`).set(record);
    await db.ref(`admins_by_token/${token}`).set({id:safeId,created});
    await db.ref(`admins/${safeId}/loginToken`).set(token);
    return res.json({ok:true,id:safeId,token,nickname:record.nickname,accountType});
  } catch(e) {
    console.error('admin create error',e);
    return res.status(500).json({ok:false,error:'internal server error'});
  }
});

// 管理员调整用户余额
app.post('/api/admin/adjust-balance', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { uid, amount } = req.body;
    if (!uid || amount === undefined || amount === null)
      return res.status(400).json({ ok: false, error: 'missing uid/amount' });

    if (!isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });

    const numAmount = Number(amount);
    if (isNaN(numAmount))
      return res.status(400).json({ ok: false, error: 'invalid amount' });

    const balRef = db.ref(`users/${uid}/balance`);
    const snap = await balRef.once('value');
    const current = safeNumber(snap.exists() ? snap.val() : 0, 0);
    const newBalance = current + numAmount;

    await balRef.set(newBalance);

    // 记录操作日志
    const logRef = db.ref(`users/${uid}/balance_logs`).push();
    await logRef.set({
      previous: current,
      change: numAmount,
      after: newBalance,
      admin: 'admin',
      timestamp: now()
    });

    return res.json({ ok: true, newBalance, previous: current, change: numAmount });
  } catch (e) {
    console.error('adjust-balance error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 会员标签/备注
app.post('/api/admin/member-tag', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { uid, color, remark } = req.body;
    if (!uid)
      return res.status(400).json({ ok: false, error: 'missing uid' });

    if (!isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });

    const tagRef = db.ref(`users/${uid}/tag`);
    await tagRef.set({
      color: color || '',
      remark: remark || '',
      updatedBy: 'admin',
      updatedAt: now()
    });
    // 同步到 memberTag 字段供 member-overview 读取
    await db.ref(`users/${uid}`).update({ memberTag: remark || '' });

    return res.json({ ok: true });
  } catch (e) {
    console.error('member-tag error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 判断目标账号是否位于当前管理员的下级树中（包含多层下级，不包含自己或上级）
async function isAdminInSubtree(targetId, ancestorId) {
  const target = String(targetId || '');
  const ancestor = String(ancestorId || '');
  if (!target || !ancestor || target === ancestor) return false;
  const seen = new Set();
  let currentId = target;
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const snap = await db.ref(`admins/${currentId}`).once('value');
    if (!snap.exists()) return false;
    const record = snap.val() || {};
    const parentId = String(record.parentAdminId || record.createdBy || '');
    if (!parentId) return false;
    if (parentId === ancestor) return true;
    currentId = parentId;
  }
  return false;
}

// 当前登录账号资料：登录（包括2FA）后从服务器重新读取真实权限，避免旧缓存导致菜单丢失
app.get('/api/admin/me', async (req, res) => {
  try {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return res.status(403).json({ok:false,error:'forbidden'});
    const token = auth.slice(7).trim();
    if (!await isValidAdminToken(token)) return res.status(403).json({ok:false,error:'forbidden'});
    const tokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    const id = tokenSnap.exists() ? String(tokenSnap.val().id || '') : '';
    if (!id) return res.status(403).json({ok:false,error:'forbidden'});
    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists()) return res.status(404).json({ok:false,error:'admin not found'});
    const a = snap.val() || {};
    const entitlement = await getAdminEntitlement(id);
    if (!entitlement.ok) return res.status(403).json({ok:false,error:'account_expired',expired:true,telegramContact:a.planContactTelegram || ''});
    return res.json({ok:true,account:{id,nickname:a.nickname || id,permissions:a.permissions || {},isSuper:!!a.isSuper,accountType:a.accountType || 'admin',platform_id:a.platform_id || 'default',isActive:a.isActive !== false}});
  } catch(e) {
    console.error('admin me error',e);
    return res.status(500).json({ok:false,error:'internal_server_error'});
  }
});

// 管理员列表
app.get('/api/admin/list', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    // Resolve current admin info for platform filtering
    let currentAdminPlatform = '';
    let currentAdminIsSuper = false;
    let currentAdminId = '';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) {
        const adminId = tokenSnap.val().id;
        currentAdminId = String(adminId || '');
        const adminSnap = await db.ref(`admins/${adminId}`).once('value');
        if (adminSnap.exists()) {
          const ad = adminSnap.val();
          currentAdminPlatform = ad.platform_id || 'default';
          currentAdminIsSuper = !!ad.isSuper;
        }
      }
    } catch(e) { console.error('[admin list] failed to get admin info:', e.message); }

    const snap = await db.ref('admins').once('value');
    const list = [];
    const adminsById = {};
    if (snap.exists()) snap.forEach(child => { adminsById[String(child.key)] = child.val() || {}; });
    if (snap.exists()) {
      // Pre-load Firebase platforms for nickname lookup
      let firebasePlatforms = {};
      try {
        const pSnap = await db.ref('platforms').once('value');
        if (pSnap.exists()) {
          pSnap.forEach(child => {
            try {
              const p = child.val();
              const pid = String(p.id || child.key || '').trim();
              if (pid) firebasePlatforms[pid] = p.name || pid;
            } catch(e) {}
          });
        }
      } catch(e) { console.error('[admin list] failed to load platforms:', e.message); }

      // 预加载所有有效 token，用于校验“在线”状态是否真实有效
      let activeTokenAdminIds = new Set();
      try {
        const tSnap = await db.ref('admins_by_token').once('value');
        if (tSnap.exists()) {
          tSnap.forEach(tChild => {
            try {
              const tVal = tChild.val();
              if (tVal && tVal.id) activeTokenAdminIds.add(String(tVal.id));
            } catch(e) {}
          });
        }
      } catch(e) { console.error('[admin list] failed to load tokens:', e.message); }

      snap.forEach(child => {
        try {
          const a = child.val();
          const platformId = a.platform_id || 'default';

          // Platform isolation: non-super admin only sees admins on same platform
          if (!currentAdminIsSuper) {
            const isSelf = String(a.id) === currentAdminId;
            let isDescendant = false;
            if (!isSelf) {
              let parentId = String(a.parentAdminId || a.createdBy || '');
              const seenParents = new Set();
              while (parentId && !seenParents.has(parentId)) {
                if (parentId === currentAdminId) { isDescendant = true; break; }
                seenParents.add(parentId);
                const parentRecord = adminsById[parentId];
                if (!parentRecord) break;
                parentId = String(parentRecord.parentAdminId || parentRecord.createdBy || '');
              }
            }
            if (!isSelf && !isDescendant) return;
            if (currentAdminPlatform && platformId !== currentAdminPlatform) return;
          }

          // 优先从 Firebase platforms 查真实昵称，查不到 fallback 到环境变量
          const cfg = getPlatformConfig(platformId);
          let platformName = firebasePlatforms[platformId] || cfg.platform_name || platformId;
          if (platformId === 'default' && !firebasePlatforms['default']) {
            platformName = 'Default';
          }
          // 校验在线状态：status 为“在线”但 admins_by_token 中无对应 token → 离线
          let adminStatus = a.status || '离线';
          if (adminStatus === '在线' && !activeTokenAdminIds.has(String(a.id))) {
            adminStatus = '离线';
          }
          list.push({
            id: a.id,
            nickname: a.nickname || a.id,
            loginToken: a.loginToken || '',
            isSuper: !!a.isSuper,
            isActive: a.isActive !== false,
            status: adminStatus,
            permissions: a.permissions || { recharge: true, withdraw: true, buysell: true },
            createdBy: a.createdBy || 'system',
            created: a.created || 0,
            lastLogin: a.lastLogin || 0,
            last_operator: a.last_operator || a.createdBy || 'system',
            platform_id: platformId,
            platform_name: platformName,
            _2fa_bound: !!a._2fa_bound,
            accountType: a.accountType || 'admin',
            parentAdminId: a.parentAdminId || a.createdBy || '',
            planTier: a.planTier || 'PROFESSIONAL',
            adminQuota: a.adminQuota === undefined ? null : a.adminQuota,
            employeeQuota: a.employeeQuota === undefined ? null : a.employeeQuota,
            expiresAt: adminExpiryMs(a) || null,
            expiredLocked: !!(a.expiredLocked || a.expired_locked),
            domainLogoIncluded: !!a.domainLogoIncluded,
            planContactTelegram: a.planContactTelegram || ''
          });
        } catch (e) {
          console.error('[admin list] skipped one entry due to:', e.message);
        }
      });
    }
    const currentId = currentAdminId;
    const currentAdminSnap = currentId ? await db.ref(`admins/${currentId}`).once('value') : null;
    const currentAdmin = currentAdminSnap && currentAdminSnap.exists() ? currentAdminSnap.val() : {};
    return res.json({ ok: true, admins: list, account: {
      id: currentId, isSuper: !!currentAdmin.isSuper, accountType: currentAdmin.accountType || 'admin',
      planTier: currentAdmin.planTier || 'PROFESSIONAL', adminQuota: currentAdmin.adminQuota ?? ADMIN_PLAN_DEFAULTS[normalizeAdminPlan(currentAdmin.planTier)].adminQuota,
      employeeQuota: currentAdmin.employeeQuota ?? ADMIN_PLAN_DEFAULTS[normalizeAdminPlan(currentAdmin.planTier)].employeeQuota,
      expiresAt: adminExpiryMs(currentAdmin) || null, telegramContact: currentAdmin.planContactTelegram || ''
    }});
  } catch (e) {
    console.error('admin list error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 删除管理员
app.delete('/api/admin/delete', async (req, res) => {
  try {
    const id = req.query.id || req.body.id;
    if (!id) return res.status(400).json({ ok: false, error: 'missing id' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const actorTokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    const target = snap.val() || {};
    if (!actorId || (actor.isSuper !== true && !(await isAdminInSubtree(String(id), actorId))))
      return res.status(403).json({ok:false,error:'cannot_manage_this_account'});

    // 清理相关 token
    const tokenSnap = await db.ref('admins_by_token').once('value');
    if (tokenSnap.exists()) {
      const deletions = [];
      tokenSnap.forEach(child => {
        if (child.val().id === id) deletions.push(child.key);
      });
      for (const tk of deletions) {
        await db.ref(`admins_by_token/${tk}`).remove();
      }
    }

    // Entitlement fields live on the admin record; remove that record and any legacy sidecar
    // entitlement record atomically so the Super Admin overview cannot retain deleted accounts.
    const updates = {};
    updates[`admins/${id}`] = null;
    updates[`admin_entitlements/${id}`] = null;
    await db.ref().update(updates);
    return res.json({ ok: true, deletedId: String(id), entitlementRemoved: true });
  } catch (e) {
    console.error('admin delete error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 启用/禁用管理员
app.post('/api/admin/toggle-status', async (req, res) => {
  try {
    const { id, isActive } = req.body;
    if (!id || isActive === undefined)
      return res.status(400).json({ ok: false, error: 'missing id/isActive' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const actorTokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    const target = snap.val() || {};
    if (!actorId || (actor.isSuper !== true && !(await isAdminInSubtree(String(id), actorId))))
      return res.status(403).json({ok:false,error:'cannot_manage_this_account'});

    // 记录操作人
    let operatorIdToggle = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorIdToggle = tokenSnap.val().id || 'system';
    } catch(e) {}
    await db.ref(`admins/${id}`).update({ isActive, last_operator: operatorIdToggle });
    return res.json({ ok: true });
  } catch (e) {
    console.error('admin toggle-status error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 踢出管理员（强制下线）
app.post('/api/admin/kick', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ ok: false, error: 'missing id' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const admin = snap.val();
    if (admin.isSuper)
      return res.status(403).json({ ok: false, error: 'cannot kick super admin' });

    const actorTokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    if (!actorId || (actor.isSuper !== true && !(await isAdminInSubtree(String(id), actorId))))
      return res.status(403).json({ok:false,error:'cannot_manage_this_account'});

    // 清除该管理员的所有 token
    const tokenSnap = await db.ref('admins_by_token').once('value');
    if (tokenSnap.exists()) {
      const deletions = [];
      tokenSnap.forEach(child => {
        if (child.val().id === id) deletions.push(child.key);
      });
      for (const tk of deletions) {
        await db.ref(`admins_by_token/${tk}`).remove();
      }
    }

    // 记录操作人
    let operatorIdKick = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorIdKick = tokenSnap.val().id || 'system';
    } catch(e) {}
    // 更新状态为离线，并标记强制登出时间戳
    await db.ref(`admins/${id}`).update({ status: '离线', forceLogoutAt: Date.now(), last_operator: operatorIdKick });

    return res.json({ ok: true });
  } catch (e) {
    console.error('admin kick error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 管理员主动退出登录，更新状态为离线
app.post('/api/admin/logout', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ ok: false });

    const tokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    if (!tokenSnap.exists()) return res.status(401).json({ ok: false });

    const adminId = tokenSnap.val().id;
    await db.ref(`admins/${adminId}`).update({ status: '离线' });
    await db.ref(`admins_by_token/${token}`).remove();

    return res.json({ ok: true });
  } catch (e) {
    console.error('admin logout error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 检查是否被踢出（客户端轮询用）
app.get('/api/admin/check-kicked', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ ok: false });
    const tokenEntry = (await db.ref(`admins_by_token/${token}`).once('value')).val();
    if (!tokenEntry) return res.status(401).json({ ok: false });
    const adminSnap = await db.ref(`admins/${tokenEntry.id}`).once('value');
    if (!adminSnap.exists()) return res.status(401).json({ ok: false });
    const admin = adminSnap.val();
    // 1. 管理员自己被踢出
    if (admin.forceLogoutAt) {
      return res.json({ kicked: true });
    }
    // 2. 所属平台被禁用或踢出（非超管才检测）
    if (!admin.isSuper) {
      const platformId = admin.platform_id;
      if (platformId && platformId !== 'default') {
        const platformSnap = await db.ref(`platforms/${platformId}`).once('value');
        if (platformSnap.exists()) {
          const plat = platformSnap.val();
          if (plat.forceLogoutAt || plat.isActive === false || plat.kicked === true) {
            return res.json({ kicked: true });
          }
        }
      }
    }
    return res.json({ kicked: false });
  } catch (e) {
    console.error('check-kicked error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 更新管理员权限
app.post('/api/admin/update-permissions', async (req, res) => {
  try {
    const { id, permissions } = req.body;
    if (!id || !permissions)
      return res.status(400).json({ ok: false, error: 'missing id/permissions' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });
    const actorTokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? actorSnap.val() : {};
    const target = snap.val() || {};
    if (!actorId || (actor.isSuper !== true && !(await isAdminInSubtree(String(id), actorId))))
      return res.status(403).json({ok:false,error:'cannot_manage_this_account'});

    // 记录操作人
    let operatorIdPerm = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorIdPerm = tokenSnap.val().id || 'system';
    } catch(e) {}
    await db.ref(`admins/${id}`).update({
      permissions: {
        recharge: !!permissions.recharge,
        withdraw: !!permissions.withdraw,
        buysell:  !!permissions.buysell,
        admin:    !!permissions.admin,
        balance_adjust: !!permissions.balance_adjust,
        loan: !!permissions.loan
      },
      last_operator: operatorIdPerm,
      configVersion: now()
    });
    return res.json({ ok: true, configVersion: now() });
  } catch (e) {
    console.error('admin update-permissions error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 推送配置更新给下级管理员
app.post('/api/admin/push-update', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { id } = req.body;
    if (!id)
      return res.status(400).json({ ok: false, error: 'missing id' });

    const targetId = String(id);
    const targetSnap = await db.ref(`admins/${targetId}`).once('value');
    if (!targetSnap.exists()) return res.status(404).json({ok:false,error:'admin not found'});
    const actorTokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const actorId = actorTokenSnap.exists() ? String(actorTokenSnap.val().id || '') : '';
    const actorSnap = actorId ? await db.ref(`admins/${actorId}`).once('value') : null;
    const actor = actorSnap && actorSnap.exists() ? (actorSnap.val() || {}) : {};
    const target = targetSnap.val() || {};
    if (!actorId || (actor.isSuper !== true && !(await isAdminInSubtree(String(id), actorId))))
      return res.status(403).json({ok:false,error:'cannot_manage_this_account'});

    // 记录操作人
    let operatorIdPush = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorIdPush = tokenSnap.val().id || 'system';
    } catch(e) {}
    await db.ref(`admins/${id}`).update({ configVersion: now(), last_operator: operatorIdPush });
    return res.json({ ok: true });
  } catch (e) {
    console.error('admin push-update error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 检查是否有配置更新（同时检查 admin 自身和所属平台的 configVersion）
app.get('/api/admin/check-update', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'missing id' });
    const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
    const tokenAdminId = tokenSnap.exists() ? String((tokenSnap.val() || {}).id || '') : '';
    if (!tokenAdminId || tokenAdminId !== id) return res.status(403).json({ok:false,error:'token_account_mismatch'});

    const snap = await db.ref(`admins/${id}/configVersion`).once('value');
    let ver = snap.exists() ? snap.val() : 0;

    // 同时检查所属平台的 configVersion（平台推送更新时写入）
    try {
      const adminSnap = await db.ref(`admins/${id}/platform_id`).once('value');
      const platformId = adminSnap.exists() ? String(adminSnap.val()).trim() : 'default';
      const platSnap = await db.ref(`platforms/${platformId}/configVersion`).once('value');
      if (platSnap.exists()) {
        ver = Math.max(ver, platSnap.val());
      }
    } catch(e) {}

    return res.json({ ok: true, configVersion: ver });
  } catch (e) {
    console.error('admin check-update error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 重置管理员登录密码
app.post('/api/admin/reset-password', async (req, res) => {
  try {
    const { id, newPassword } = req.body;
    if (!id || !newPassword)
      return res.status(400).json({ ok: false, error: 'missing id/newPassword' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const hashed = await bcrypt.hash(newPassword, 10);
    await db.ref(`admins/${id}/hashed`).set(hashed);

    // 使其所有现有 token 失效
    const tokenSnap = await db.ref('admins_by_token').once('value');
    if (tokenSnap.exists()) {
      const deletions = [];
      tokenSnap.forEach(child => {
        if (child.val().id === id) deletions.push(child.key);
      });
      for (const tk of deletions) {
        await db.ref(`admins_by_token/${tk}`).remove();
      }
    }

    return res.json({ ok: true });
  } catch (e) {
    console.error('admin reset-password error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// 重置用户提款密码（管理员操作）
app.post('/api/admin/reset-withdraw-password', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ success: false, error: 'no db' });

    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ success: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ success: false, error: 'forbidden' });

    const { newWithdrawPwd, orderId, walletAddress, userId } = req.body;

    if (!newWithdrawPwd) {
      return res.status(400).json({ success: false, error: '新提款密码不能为空' });
    }

    let targetUid = null;

    // 1. 如果直接提供了 userId，先验证用户存在
    if (userId) {
      const userSnap = await db.ref(`users/${userId}`).once('value');
      if (userSnap.exists()) {
        targetUid = userId;
      }
    }

    // 2. 通过订单号在提款订单中查找 userId
    if (!targetUid && orderId) {
      const orderSnap = await db.ref(`orders/withdraw/${orderId}`).once('value');
      if (orderSnap.exists()) {
        targetUid = orderSnap.val().userId;
      }
    }

    // 3. 通过钱包地址在提款订单中查找 userId
    if (!targetUid && walletAddress) {
      const withdrawSnap = await db.ref('orders/withdraw').once('value');
      if (withdrawSnap.exists()) {
        const orders = withdrawSnap.val();
        for (const [oid, order] of Object.entries(orders)) {
          if (order.wallet && order.wallet.toLowerCase() === walletAddress.toLowerCase()) {
            targetUid = order.userId;
            break;
          }
        }
      }
    }

    // 4. 综合兜底：如果以上都没匹配到，用所有提供的字段遍历提款订单
    if (!targetUid && (orderId || userId || walletAddress)) {
      const withdrawSnap = await db.ref('orders/withdraw').once('value');
      if (withdrawSnap.exists()) {
        const orders = withdrawSnap.val();
        for (const [oid, order] of Object.entries(orders)) {
          if (orderId && order.orderId === orderId) { targetUid = order.userId; break; }
          if (userId && order.userId === userId) { targetUid = order.userId; break; }
          if (walletAddress && order.wallet && order.wallet.toLowerCase() === walletAddress.toLowerCase()) { targetUid = order.userId; break; }
        }
      }
    }

    if (!targetUid) {
      return res.status(404).json({ success: false, error: '未找到匹配的用户，请检查输入的订单号/用户ID/钱包地址是否正确' });
    }

    // 更新提款密码（同时写更新时间戳，前端按时间戳方向同步，避免本地旧密码覆盖新密码）
    await db.ref(`users/${targetUid}/settings`).update({
      withdrawPassword: newWithdrawPwd,
      withdrawPasswordUpdatedAt: Date.now()
    });

    return res.json({
      success: true,
      newWithdrawPassword: newWithdrawPwd,
      userId: targetUid
    });

  } catch (e) {
    console.error('reset-withdraw-password error', e);
    return res.status(500).json({ success: false, error: 'internal server error' });
  }
});

// 根据 token 获取当前管理员信息（用于自动登录）
app.get('/api/admin/me', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const token = auth.slice(7);
    const tokenSnap = await db.ref(`admins_by_token/${token}`).once('value');
    if (!tokenSnap.exists())
      return res.status(403).json({ ok: false, error: 'invalid token' });
    const adminId = tokenSnap.val().id;
    const adminSnap = await db.ref(`admins/${adminId}`).once('value');
    if (!adminSnap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });
    const admin = adminSnap.val();
    return res.json({
      ok: true,
      id: admin.id,
      nickname: admin.nickname || admin.id,
      permissions: (admin.permissions && typeof admin.permissions === 'object') ? admin.permissions : {},
      isSuper: !!admin.isSuper,
      accountType: admin.accountType || 'admin',
      platform_id: admin.platform_id || 'default'
    });
  } catch (e) {
    console.error('admin me error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

/* --------------------------------------------------
   Utils
-------------------------------------------------- */
app.get('/api/admin/account-status', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ok:false});
    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists()) return res.json({ok:false,canLogin:false});
    const a = snap.val() || {};
    const entitlement = await getAdminEntitlement(id);
    let telegramContact = String(a.planContactTelegram || '').trim();
    // A Telegram contact configured once by Super Admin is shared as the fallback for every account.
    if (!telegramContact) {
      const all = await db.ref('admins').once('value');
      if (all.exists()) {
        let superContact = '';
        let anyConfigured = '';
        all.forEach(child => {
          const item = child.val() || {};
          const value = String(item.planContactTelegram || '').trim();
          if (value && !anyConfigured) anyConfigured = value;
          if (value && item.isSuper === true && !superContact) superContact = value;
        });
        telegramContact = superContact || anyConfigured;
      }
    }
    const expired = entitlement.reason === 'expired';
    return res.json({ok:true,canLogin:entitlement.ok && a.isActive !== false,telegramContact,expired,planTier:a.planTier || 'STARTER',used:0,limit:Number(a.adminQuota ?? 0)});
  } catch(e) { return res.status(500).json({ok:false}); }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { id, password } = req.body;
    if (!id || !password)
      return res.status(400).json({ ok: false, error: 'missing id/password' });

    const snap = await db.ref(`admins/${id}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const admin = snap.val();
    const entitlement = await getAdminEntitlement(String(id));
    if (!entitlement.ok) return res.status(403).json({ok:false,error:entitlement.reason === 'expired' ? '账号套餐已到期，请联系超级管理员续期' : '账号或上级账号已锁定，请联系管理员', expired:true, telegramContact:admin.planContactTelegram || ''});
    const passOk = await bcrypt.compare(password, admin.hashed);  // 比较密码
    if (!passOk)
      return res.status(401).json({ ok: false, error: 'incorrect password' });

    // 检查是否被禁用
    if (admin.isActive === false)
      return res.status(403).json({ ok: false, error: '账号已被禁用，请联系超级管理员' });

    // 检查是否已绑定2FA
    if (admin._2fa_bound === true) {
      return res.json({ ok: true, require2FA: true, adminId: id });
    }

    const token = uuidv4();  // 生成新 token
    await db.ref(`admins_by_token/${token}`).set({
      id,
      created: now()  // 保存 token 和创建时间
    });

    // 更新状态为在线并记录最后登录时间
    await db.ref(`admins/${id}`).update({ status: '在线', lastLogin: now() });

    return res.json({ ok: true, token, id: String(id), nickname: admin.nickname || admin.id, permissions: admin.permissions || {}, isSuper: !!admin.isSuper, accountType: admin.accountType || 'admin', platform_id: admin.platform_id || 'default' });  // 返回登录成功的 token 和权限

  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// [临时] 清除2FA状态
app.post('/api/admin/clear-2fa-temp', async (req, res) => {
  const { adminId } = req.body;
  if (!adminId) return res.status(400).json({ ok: false });
  await db.ref(`admins/${adminId}`).update({ _2fa_bound: null, _2fa_secret: null, '2fa_pending_secret': null });
  return res.json({ ok: true });
});

// 登录2FA验证
app.post('/api/admin/login-2fa', async (req, res) => {
  try {
    const { adminId, code } = req.body;
    if (!adminId || !code)
      return res.status(400).json({ ok: false, error: 'missing adminId/code' });

    const secretSnap = await db.ref(`admins/${adminId}/_2fa_secret`).once('value');
    if (!secretSnap.exists())
      return res.status(400).json({ ok: false, error: '2FA未绑定' });

    const verified = speakeasy.totp.verify({
      secret: secretSnap.val(),
      encoding: 'base32',
      token: code
    });

    if (!verified)
      return res.status(400).json({ ok: false, error: '验证码错误' });

    const adminSnap = await db.ref(`admins/${adminId}`).once('value');
    if (!adminSnap.exists())
      return res.status(404).json({ ok: false, error: 'admin not found' });

    const admin = adminSnap.val();
    const entitlement = await getAdminEntitlement(String(adminId));
    if (!entitlement.ok) return res.status(403).json({ok:false,error:'账号套餐已到期或上级账号已锁定，请联系管理员',expired:true,telegramContact:admin.planContactTelegram || ''});
    const token = uuidv4();
    await db.ref(`admins_by_token/${token}`).set({
      id: adminId,
      created: now()
    });
    await db.ref(`admins/${adminId}`).update({ status: '在线', lastLogin: now() });

    return res.json({
      ok: true,
      token,
      nickname: admin.nickname || admin.id,
      permissions: admin.permissions || {},
      isSuper: !!admin.isSuper,
      accountType: admin.accountType || 'admin',
      platform_id: admin.platform_id || 'default'
    });
  } catch (e) {
    console.error('login-2fa error', e);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

/* ---------------------------------------------------------
   Admin: approve/decline transactions (idempotent)
   - prevents double-processing by checking 'processed' flag
--------------------------------------------------------- */
app.post('/api/transaction/update', async (req, res) => {
  try {
    if (!db) return res.json({ ok:false, error:'no-db' });

const auth = req.headers.authorization || '';
if (!auth.startsWith('Bearer '))
  return res.status(403).json({ ok:false });

const token = auth.slice(7);
if (!await isValidAdminToken(token))
  return res.status(403).json({ ok:false });


    const adminRec = await db.ref(`admins_by_token/${token}`).once('value');
    const adminId = adminRec.exists() ? adminRec.val().id : 'admin';
    let operatorNickname = adminId;
    try {
      const nickSnap = await db.ref(`admins/${adminId}`).once('value');
      if (nickSnap.exists()) {
        operatorNickname = nickSnap.val().nickname || adminId;
      }
    } catch(e) { operatorNickname = adminId; }

    const { type, orderId, status, note, frontNote } = req.body;
    if (!type || !orderId) return res.status(400).json({ ok:false, error:'missing type/orderId' });

    const dbType = type === 'loan' ? 'loans' : type;
    const ref = db.ref(`orders/${dbType}/${orderId}`);
    const snap = await ref.once('value');
    if (!snap.exists()) return res.status(404).json({ ok:false, error:'order not found' });

    const order = snap.val();

    // prevent double-processing
    if (order.processed === true) {
      if (note || frontNote) {
        const remarkUpdateData = {
          note: note || null,
          frontNote: frontNote || null,
          updated: now()
        };
        await ref.update(remarkUpdateData);

        const newSnap = await ref.once('value');
        const latestOrder = { ...newSnap.val(), orderId };

        broadcastSSE({
          type: 'update',
          typeName: type,
          userId: latestOrder.userId,
          order: latestOrder,
          action: { admin: adminId, status: order.status, note }
        });

        return res.json({ ok: true });
      }

      const actIdSkip = uuidv4();
      await db.ref(`admin_actions/${actIdSkip}`).set({ id: actIdSkip, admin: adminId, operatorNickname, type, orderId, status, note, time: now(), skipped: true });
      return res.json({ ok: true, message: 'already processed' });
    }

    // update order status and mark processed after applying business logic
    const actId = uuidv4();
    await db.ref(`admin_actions/${actId}`).set({ id: actId, admin: adminId, operatorNickname, type, orderId, status, note, time: now() });

    // handle balance effects
    const userId = order && order.userId ? order.userId : null;
    if (userId) {
      const userRef = db.ref(`users/${userId}`);
      const uSnap = await userRef.once('value');
      let curBal = uSnap.exists() ? safeNumber(uSnap.val().balance, 0) : 0;
      const amt = Number(order.estimate || 0);
// 锁定/解锁权限控制：只有锁定的下级或超级管理员才能解锁
const isLockAction = status === 'locked';
const isUnlockAction = order.status === 'locked' && status !== 'locked';
if (isUnlockAction) {
  const lockedBy = order.lockedBy || '';
  const adminSnap = await db.ref(`admins/${adminId}`).once('value');
  const isSuper = adminSnap.exists() && adminSnap.val().isSuper === true;
  if (!isSuper && lockedBy !== adminId && lockedBy !== operatorNickname) {
    return res.status(403).json({ ok: false, error: '该订单已被 ' + (lockedBy || '其他管理员') + ' 锁定，只有锁定者或超级管理员才能解锁' });
  }
}

// 1️⃣ 先更新状态（不 processed）
// Build update data but defer write for withdraw rejection (merge into single write)
const firstUpdateData = {
  status,
  note: note || null,
  frontNote: frontNote || null,
  updated: now(),
  operatorNickname
};
if (isLockAction) firstUpdateData.lockedBy = operatorNickname;

// 2️⃣ 统一计算状态
const statusNorm = String(status || '').toLowerCase();

// ✅ 统一批准
const isApproved = (
  statusNorm === 'success' ||
  statusNorm === 'approved' ||
  statusNorm === 'pass' ||
  statusNorm === '通过'
);

// ✅ 统一拒绝 / 取消（补全中文 & 常见值）
const isRejected = (
  statusNorm === 'failed' ||
  statusNorm === 'reject' ||
  statusNorm === 'rejected' ||
  statusNorm === 'cancel' ||
  statusNorm === 'canceled' ||
  statusNorm === 'decline' ||
  statusNorm === 'deny' ||
  statusNorm === '拒绝' ||
  statusNorm === '取消'
);

const isWithdrawReject = (type === 'withdraw' && isRejected);
if (!isWithdrawReject) {
  await ref.update(firstUpdateData);
}

if (isApproved) {
  if (type === 'recharge') {
    curBal += amt;
    await userRef.update({
      balance: curBal,
      lastUpdate: now(),
      boost_last: now()
    });

    broadcastSSE({
      type: 'balance',
      userId,
      balance: curBal,
      source: 'recharge_approved'
    });
  } else if (type === 'loan') {
    curBal += amt;
    await userRef.update({
      balance: curBal,
      creditLoan: amt,
      lastUpdate: now(),
      boost_last: now()
    });

    broadcastSSE({
      type: 'balance',
      userId,
      balance: curBal,
      creditLoan: amt,
      source: 'loan_approved'
    });
  }
 }

// ===== 所有余额业务逻辑 =====
// ===== withdraw 拒绝 → 退回 USDT（estimate）=====
if (
  type === 'withdraw' &&
  isRejected &&
  order.deducted === true &&
  order.refunded !== true
) {
  const refundUSDT = Number(order.estimate || 0); // ✅ USDT

  if (refundUSDT > 0) {
    curBal += refundUSDT;

    await userRef.update({
      balance: curBal,
      lastUpdate: now(),
      boost_last: now()
    });

    // refunded flag merged into final write below (single ref.update)

    broadcastSSE({
      type: 'balance',
      userId,
      balance: curBal,
      source: 'withdraw_refund'
    });
  }
}

// ===== buysell sell 通过 → 加钱（保持原样）=====
else if (
  type === 'buysell' &&
  isApproved &&
  String(order.side || '').toLowerCase() === 'sell'
) {
  curBal += amt; // amt 在 buysell 里本来就是 USDT
  await userRef.update({
    balance: curBal,
    lastUpdate: now(),
    boost_last: now()
  });

  broadcastSSE({
    type: 'balance',
    userId,
    balance: curBal
  });
}
// ===== 统一写回最终状态 + processed（提款拒绝合并 refunded/note 等字段）=====
let finalStatus = null;

if (isApproved) finalStatus = "success";
if (isRejected) finalStatus = "rejected";

if (finalStatus) {
  const orderUpdateObject = {
    status: finalStatus,
    processed: true,
    updated: now()
  };
  // For withdraw rejection, merge all deferred fields into single write
  if (isWithdrawReject) {
    orderUpdateObject.refunded = true;
    orderUpdateObject.note = firstUpdateData.note;
    orderUpdateObject.frontNote = firstUpdateData.frontNote;
    orderUpdateObject.operatorNickname = firstUpdateData.operatorNickname;
  }
  await ref.update(orderUpdateObject);
}

// ===== 再广播订单更新（🔔 供通知铃铛系统消费） =====
const newSnap = await ref.once('value');
const latestOrder = { ...newSnap.val(), orderId };

broadcastSSE({
  type: 'update',
  typeName: type,
  userId: latestOrder.userId,
  order: latestOrder,
  action: { admin: adminId, status, note }
});
}
return res.json({ ok: true });

} catch (e) {
  console.error('transaction.update err', e);
  return res.status(500).json({ ok:false, error: e.message });
}
});

/* ---------------------------------------------------------
   SSE endpoints
--------------------------------------------------------- */
app.get('/api/orders/stream', async (req, res) => {
  res.set({ 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache', 'Connection':'keep-alive' });
  res.flushHeaders();
  const ka = setInterval(()=>{ try{ res.write(':\n\n'); } catch(e){} }, 15000);
  global.__sseClients.push({ res, uid: null, ka });
  req.on('close', () => { clearInterval(ka); global.__sseClients = global.__sseClients.filter(c => c.res !== res); });
});

app.get('/wallet/:uid/sse', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  await ensureUserExists(uid);
  res.set({ 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache', 'Connection':'keep-alive' });
  res.flushHeaders();
  const ka = setInterval(()=>{ try{ res.write(':\n\n'); } catch(e){} }, 15000);
  global.__sseClients.push({ res, uid, ka });
  try {
    if (!db) sendSSE(res, JSON.stringify({ type:'balance', userId: uid, balance: 0, portfolio: {} }), 'balance');
    else {
      const snap = await db.ref(`users/${uid}/balance`).once('value');
      const bal = safeNumber(snap.exists() ? snap.val() : 0, 0);
      const pf = await calcPortfolio(uid);
      sendSSE(res, JSON.stringify({ type:'balance', userId: uid, balance: bal, portfolio: pf }), 'balance');
    }
  } catch(e){}
  req.on('close', () => { clearInterval(ka); global.__sseClients = global.__sseClients.filter(c => c.res !== res); });
});

/* ---------------------------------------------------------
   Firebase watchers
--------------------------------------------------------- */
try {
  if (db) {
    const ordersRef = db.ref('orders');
    ordersRef.on('child_changed', (snap) => {
      try {
        const kind = snap.key;
        const val = snap.val() || {};
        Object.values(val).forEach(ord => { try { broadcastSSE({ type:'update', typeName: kind, order:ord }); } catch(e){} });
      } catch(e){}
    });
    ordersRef.on('child_added', (snap) => {
      try {
        const kind = snap.key;
        const val = snap.val() || {};
        Object.values(val).forEach(ord => { try { broadcastSSE({ type: (kind === 'buysell' ? 'buysell' : 'new'), typeName: kind, order:ord }); } catch(e){} });
      } catch(e){}
    });

    const usersRef = db.ref('users');
    usersRef.on('child_changed', async (snap) => {
      try {
        const uid = snap.key;
        const data = snap.val() || {};
        broadcastSSE({ type:'account-sync', userId:uid, updatedAt:Date.now() });
        if (data.balance !== undefined) {
          const pf = await calcPortfolio(uid);
          broadcastSSE({ type:'balance', userId: uid, balance: safeNumber(data.balance,0), portfolio: pf });
        }
      } catch(e){}
    });
  }
} catch(e){ console.warn('SSE firebase watch failed', e.message); }

/* ---------------------------------------------------------
   Ensure default admin (bootstrap)
--------------------------------------------------------- */
async function ensureDefaultAdmin() {
  if (!db) return;

  const snap = await db.ref('admins/admin').once('value');
  if (snap.exists()) return;

  const hashed = await bcrypt.hash('970611', 10);
  const token = uuidv4();
  const created = now();

  await db.ref('admins/admin').set({
    id: 'admin',
    nickname: 'admin',
    hashed,
    created,
    isSuper: true,
    isActive: true,
    status: '离线',
    permissions: {
      recharge: true,
      withdraw: true,
      buysell: true,
      admin: true,
      balance_adjust: true
    },
    createdBy: 'system',
    platform_id: 'default'
  });

  await db.ref(`admins_by_token/${token}`).set({
    id: 'admin',
    created
  });

  console.log('✅ Default admin created');
}
ensureDefaultAdmin();

/* ---------------------------------------------------------
   【新增】自动结算定时任务 (每分钟检查一次)
   作用：即便用户不在线，服务器也会自动检查到期的 PLAN 并打钱
--------------------------------------------------------- */
// ✅ 修改后的代码（直接替换 server.js 最末尾的 setInterval 部分）
setInterval(async () => {
  if (!db) return;
  try {
    const nowTs = Date.now();
    const ordersSnap = await db.ref('orders/plan').once('value');
    if (!ordersSnap.exists()) return;

    const orders = ordersSnap.val();

    for (const orderId in orders) {
      const order = orders[orderId];
      const uid = order.userId || order.uid;
      
      // 1. 状态检查：只处理非 completed 的订单
      if (order.status === 'completed' || order.status === 'settled') continue;

      // 2. 强制转换数字，防止出现 NaN
      const amount = Number(order.amount || 0);
      const rateMin = Number(order.rateMin || 0);
      const days = Number(order.days || 1);
      let startTs = Number(order.timestamp);

      if (isNaN(amount) || amount <= 0) {
        console.warn(`[跳过] 订单 ${orderId} 金额异常`);
        continue;
      }

      // 时间兼容处理
      if (startTs < 10000000000) startTs *= 1000; 
      const endTime = startTs + (days * 86400000);

      // 3. 到期判断
      if (nowTs >= endTime) {
        // 二次防止重复结算
        const settleCheck = await db.ref(`settled_plans/${orderId}`).once('value');
        if (settleCheck.exists()) {
          await db.ref(`orders/plan/${orderId}`).update({ status: 'completed' });
          continue;
        }

        // 计算收益
        const profit = Number((amount * (rateMin / 100)).toFixed(4));
        const totalReturn = Number((amount + profit).toFixed(4));

        const userRef = db.ref(`users/${uid}`);
        const userSnap = await userRef.once('value');
        
        if (userSnap.exists()) {
          const currentBal = Number(userSnap.val().balance || 0);
          // 关键修复：确保加法运算不会产生 NaN
          const newBal = Number((currentBal + totalReturn).toFixed(4));

          if (isNaN(newBal)) {
            console.error(`[致命错误] 结算结果为NaN: User:${uid}, Bal:${currentBal}, Return:${totalReturn}`);
            continue; 
          }

          // 执行更新
          await userRef.update({
            balance: newBal,
            lastUpdate: nowTs
          });

          // 标记已结算
          await db.ref(`settled_plans/${orderId}`).set({
            uid,
            refOrderId: orderId,
            amount,
            profit,
            totalReturn,
            settleTime: nowTs,
            status: 'completed',
            auto: true
          });

          await db.ref(`orders/plan/${orderId}`).update({ status: 'completed' });

          broadcastSSE({
            type: 'balance',
            userId: uid,
            balance: newBal,
            source: 'auto_plan_settle'
          });

          console.log(`✅ [结算成功] 订单:${orderId}, 用户:${uid}, 新余额:${newBal}`);
        }
      }
    }
  } catch (err) {
    console.error('[自动结算任务出错]:', err.message);
  }
}, 60000);
/* =========================================================
   新平台专属：后台管理逻辑 (不影响旧平台)
========================================================= */
// 1. 后台拒绝提款：金额原路退回并同步
app.post('/admin/reject-withdraw', async (req, res) => {
  try {
    const { uid, amount, orderId } = req.body;
    const refundAmount = Number(amount);
    if (!db || isNaN(refundAmount)) return res.status(400).json({ ok: false });

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');
    const newBal = Number(((snap.exists() ? snap.val().balance : 0) + refundAmount).toFixed(4));

    // 退钱并修改订单状态
    await userRef.update({ balance: newBal });
    await db.ref(`orders/withdraw/${orderId}`).update({ status: 'rejected' });

    // 实时推送
    broadcastSSE({ type: 'balance', userId: uid, balance: newBal, source: 'withdraw_rejected' });
    return res.json({ ok: true, balance: newBal });
  } catch (e) { return res.status(500).json({ ok: false }); }
});
/* =========================================================
   Esport 下注逻辑：检测余额并直接扣除
========================================================= */
app.post('/admin/esport-bet', async (req, res) => {
  try {
    const { uid, amount, gameInfo } = req.body;
    const betAmount = Number(amount);

    if (!db) return res.status(500).json({ ok: false, error: '数据库未连接' });
    if (isNaN(betAmount) || betAmount <= 0) return res.status(400).json({ ok: false, error: '金额无效' });

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    if (!snap.exists()) return res.status(404).json({ ok: false, error: '用户不存在' });

    const currentBal = Number(snap.val().balance || 0);

    // --- 第一步：检测余额是否足够 ---
    if (currentBal < betAmount) {
      return res.status(400).json({ ok: false, error: '余额不足，无法下注' });
    }

    // --- 第二步：直接扣钱 ---
    const newBal = Number((currentBal - betAmount).toFixed(4));
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    // --- 第三步：记录订单 (写入 Firebase) ---
    const betId = 'BET' + Date.now();
    await db.ref(`orders/esport/${betId}`).set({
      uid,
      amount: betAmount,
      gameInfo,
      status: 'pending',
      time: Date.now()
    });

    // --- 第四步：实时同步前端余额 ---
    broadcastSSE({
      type: 'balance',
      userId: uid,
      balance: newBal,
      source: 'esport_bet'
    });

    console.log(`[Esport下注] 用户 ${uid} 下注成功，扣除: ${betAmount}, 剩余: ${newBal}`);
    
    return res.json({ ok: true, balance: newBal, betId });

  } catch (e) {
    console.error('Esport bet error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});
/* ---------------------------------------------------------
   Lucky Bonus Endpoint (新添加)
--------------------------------------------------------- */
app.post('/api/claim-bonus', async (req, res) => {
  try {
    const { uid, bonusAmount } = req.body;
    const amount = parseFloat(bonusAmount);

    // 安全校验：防止非法金额或缺失UID
    if (!uid || isNaN(amount) || amount <= 0 || amount > 100) {
      return res.status(400).json({ success: false, message: 'Invalid request' });
    }

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    if (!snap.exists()) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const currentBal = Number(snap.val().balance || 0);
    const newBal = Number((currentBal + amount).toFixed(4));

    // 更新 Firebase 中的余额
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    // 记录奖金日志（可选，建议加上以便对账）
    const bonusId = 'BN-' + Date.now();
    await db.ref(`orders/bonus/${bonusId}`).set({
      uid,
      amount: amount,
      type: 'lucky_wheel',
      time: Date.now()
    });

    // 关键：通过 SSE 实时通知前端刷新余额
    broadcastSSE({
      type: 'balance',
      userId: uid,
      balance: newBal,
      source: 'lucky_bonus'
    });

    return res.json({ success: true, balance: newBal });
  } catch (e) {
    console.error('Bonus claim error:', e);
    return res.status(500).json({ success: false });
  }
});
/* =========================================================
   UFC/NBA 下注逻辑：检测余额并扣除 (逻辑同 esport)
========================================================= */
app.post('/api/bet/ufcnba', async (req, res) => {
  try {
    const { uid, amount, projectName, name, result } = req.body;
    const betAmount = Number(amount);

    if (!db) return res.status(500).json({ success: false, message: '数据库连接失败' });
    if (isNaN(betAmount) || betAmount <= 0) return res.status(400).json({ success: false, message: '无效金额' });

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    if (!snap.exists()) return res.status(404).json({ success: false, message: '用户不存在' });

    const currentBal = Number(snap.val().balance || 0);

    // --- 步骤 1：余额检测 ---
    if (currentBal < betAmount) {
      return res.status(400).json({ success: false, message: '余额不足，请先充值' });
    }

    // --- 步骤 2：执行扣款 ---
    const newBal = Number((currentBal - betAmount).toFixed(4));
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    // --- 步骤 3：记录订单 ---
    const orderId = 'UFC-' + Date.now();
    await db.ref(`orders/ufcnba/${orderId}`).set({
      uid,
      projectName,
      teamName: name,
      betResult: result,
      amount: betAmount,
      status: 'pending',
      orderTime: Date.now()
    });

    // --- 步骤 4：实时推送 ---
    broadcastSSE({
      type: 'balance',
      userId: uid,
      balance: newBal,
      source: 'ufcnba_bet'
    });

    return res.json({ success: true, balance: newBal });

  } catch (e) {
    console.error('UFC/NBA bet error:', e);
    return res.status(500).json({ success: false, message: '系统错误' });
  }
});
/* =========================================================
   2-3D 彩票下注逻辑：检测余额并扣除
========================================================= */
app.post('/api/bet/2-3d', async (req, res) => {
  try {
    const { uid, amount, numbers, type, date, time } = req.body;
    const betAmount = Number(amount);

    if (!db) return res.status(500).json({ success: false, message: '数据库连接失败' });
    if (isNaN(betAmount) || betAmount <= 0) return res.status(400).json({ success: false, message: '无效金额' });

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    if (!snap.exists()) return res.status(404).json({ success: false, message: '用户不存在' });

    const currentBal = Number(snap.val().balance || 0);

    // --- 步骤 1：余额检测 ---
    if (currentBal < betAmount) {
      return res.status(400).json({ success: false, message: '余额不足，无法下注' });
    }

    // --- 步骤 2：执行扣款 ---
    const newBal = Number((currentBal - betAmount).toFixed(4));
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    // --- 步骤 3：记录订单 (存入 2-3d 专用路径) ---
    const orderId = 'LOT-' + Date.now();
    await db.ref(`orders/lottery_23d/${orderId}`).set({
      uid,
      betNumbers: numbers,
      betType: type,
      amount: betAmount,
      selectedDate: date,
      selectedTime: time,
      status: 'pending',
      createTime: Date.now()
    });

    // --- 步骤 4：实时推送余额更新 ---
    broadcastSSE({
      type: 'balance',
      userId: uid,
      balance: newBal,
      source: '2-3d_bet'
    });

    console.log(`[2-3D下注] 用户 ${uid} 成功, 扣除: ${betAmount}, 剩余: ${newBal}`);

    return res.json({ success: true, balance: newBal, orderId });

  } catch (e) {
    console.error('2-3D bet error:', e);
    return res.status(500).json({ success: false, message: '系统繁忙' });
  }
});
/* =========================================================
   Sport (体育/足球) 下注逻辑：检测余额并扣除
========================================================= */
app.post('/api/bet/sport', async (req, res) => {
  try {
    const { uid, amount, projectName, name, result, date, time } = req.body;
    const betAmount = Number(amount);

    if (!db) return res.status(500).json({ success: false, message: '数据库连接失败' });
    if (isNaN(betAmount) || betAmount <= 0) return res.status(400).json({ success: false, message: '无效下注金额' });

    const userRef = db.ref(`users/${uid}`);
    const snap = await userRef.once('value');

    if (!snap.exists()) return res.status(404).json({ success: false, message: '用户不存在' });

    const currentBal = Number(snap.val().balance || 0);

    // --- 步骤 1：余额安全检测 ---
    if (currentBal < betAmount) {
      return res.status(400).json({ success: false, message: '余额不足，请充值后再下注' });
    }

    // --- 步骤 2：执行扣款 ---
    const newBal = Number((currentBal - betAmount).toFixed(4));
    await userRef.update({
      balance: newBal,
      lastUpdate: Date.now()
    });

    // --- 步骤 3：记录体育订单 ---
    const orderId = 'SP-' + Date.now();
    await db.ref(`orders/sport/${orderId}`).set({
      uid,
      projectName, // 比赛名称/联赛
      teamName: name, // 下注的对象
      betSide: result, // 下注的方向 (如：主胜/客胜/大球)
      amount: betAmount,
      matchDate: date,
      matchTime: time,
      status: 'pending',
      createTime: Date.now()
    });

    // --- 步骤 4：实时同步前端余额 ---
    broadcastSSE({
      type: 'balance',
      userId: uid,
      balance: newBal,
      source: 'sport_bet'
    });

    console.log(`[Sport下注] 用户 ${uid} 成功, 扣除: ${betAmount}, 剩余: ${newBal}`);

    return res.json({ success: true, balance: newBal, orderId });

  } catch (e) {
    console.error('Sport bet error:', e);
    return res.status(500).json({ success: false, message: '服务器异常' });
  }
});
    /* =========================================================
   获取佣金信息
========================================================= */
app.post('/api/commission/info', async (req,res)=>{

    try{

        const { uid } = req.body;

        if(!uid){

            return res.json({
                ok:false,
                message:'missing uid'
            });

        }

        const userRef =
            db.ref(`users/${uid}`);

        const snap =
            await userRef.once('value');

        if(!snap.exists()){

            return res.json({
                ok:false,
                message:'user not found'
            });

        }

        const userData =
            snap.val() || {};

        res.json({

            ok:true,

            claimableCommission:
                Number(userData.claimableCommission || 0),

            claimedCommission:
                Number(userData.claimedCommission || 0)

        });

    }catch(e){

        console.log(e);

        res.json({
            ok:false,
            message:e.message
        });

    }

});
    /* =========================================================
   领取佣金
========================================================= */
app.post('/api/commission/claim', async (req,res)=>{

    try{

        const { uid } = req.body;

        if(!uid){

            return res.json({
                ok:false,
                message:'missing uid'
            });

        }

        const userRef =
            db.ref(`users/${uid}`);

        const snap =
            await userRef.once('value');

        if(!snap.exists()){

            return res.json({
                ok:false,
                message:'user not found'
            });

        }

        const userData =
            snap.val() || {};

        // 当前可领取佣金
        const claimable =
            Number(userData.claimableCommission || 0);

        if(claimable < 50){

            return res.json({
                ok:false,
                message:'Minimum claimable amount is $50 USD'
            });

        }

        // 当前余额
        const oldBalance =
            Number(userData.balance || 0);

        // 已领取佣金
        const oldClaimed =
            Number(userData.claimedCommission || 0);

        // 更新数据
       await userRef.update({

    balance:
        oldBalance + claimable,

    claimedCommission:
        oldClaimed + claimable,

    claimableCommission: 0

});

// 实时刷新余额
broadcastSSE({

    type:'balance',

    userId: uid,

    balance:
        oldBalance + claimable

});

// 实时刷新佣金
broadcastSSE({

    type:'commission',

    userId: uid,

    claimableCommission: 0,

    claimedCommission:
        oldClaimed + claimable

});

res.json({

    ok:true,

    amount: claimable,

    balance:
        oldBalance + claimable

});

    }catch(e){

        console.log(e);

        res.json({
            ok:false,
            message:e.message
        });

    }

});

/* =========================================================
   PLAN 投资返佣
========================================================= */
app.post('/api/plan/commission', async (req,res)=>{
    try {
        if (!db) return res.status(503).json({ ok:false, message:'firebase-unavailable' });

        const { uid, userid, userId, amount, orderId: rawOrderId, plan } = req.body || {};
        const realUid = String(uid || userid || userId || '').trim();
        const orderId = String(rawOrderId || '').trim();
        const amountNum = Number(amount);

        if (!isSafeUid(realUid) || !Number.isFinite(amountNum) || amountNum <= 0) {
            return res.status(400).json({ ok:false, message:'missing or invalid params' });
        }
        if (!/^[A-Za-z0-9_-]{3,128}$/.test(orderId)) {
            return res.status(400).json({ ok:false, message:'valid orderId is required' });
        }

        // Commission can only be created for the exact successful Plan order
        // already persisted by /wallet/:uid/deduct. Client-supplied amounts are
        // never trusted as the source of truth.
        const orderRef = db.ref(`orders/plan/${orderId}`);
        const orderSnap = await orderRef.once('value');
        if (!orderSnap.exists()) {
            return res.status(409).json({ ok:false, message:'plan-order-not-found' });
        }
        const order = orderSnap.val() || {};
        const orderUid = String(order.userId || order.uid || order.user || '');
        const canonicalAmount = Number(order.amount);
        if (orderUid !== realUid || !Number.isFinite(canonicalAmount) ||
            canonicalAmount <= 0 || canonicalAmount !== amountNum ||
            (plan && String(order.plan || order.planName || '') !== String(plan))) {
            return res.status(409).json({ ok:false, message:'plan-order-mismatch' });
        }

        const buyerRef = db.ref(`users/${realUid}`);
        const buyerSnap = await buyerRef.once('value');
        if (!buyerSnap.exists()) return res.status(404).json({ ok:false, message:'user-not-found' });
        const buyer = buyerSnap.val() || {};
        const inviterUid = String(buyer.invitedBy || '').trim();
        if (!inviterUid) return res.json({ ok:true, duplicate:false, noCommission:true, orderId, commission:0 });
        if (!isSafeUid(inviterUid) || inviterUid === realUid) {
            return res.status(400).json({ ok:false, message:'invalid-inviter' });
        }

        // Preserve the existing Plan rule exactly: >= 1,000 USDT => 50 USDT.
        const commission = canonicalAmount >= 1000 ? 50 : 0;
        if (commission <= 0) return res.json({ ok:true, duplicate:false, noCommission:true, orderId, commission:0 });

        const inviterRef = db.ref(`users/${inviterUid}`);
        const inviterSnap = await inviterRef.once('value');
        if (!inviterSnap.exists()) return res.status(404).json({ ok:false, message:'inviter-not-found' });

        const requestHash = crypto.createHash('sha256').update(JSON.stringify({
            orderId, realUid, inviterUid, amount:canonicalAmount, commission
        })).digest('hex');
        const createdAt = Number(order.timestamp || now());
        const logRef = db.ref(`commissionLogs/PLAN-${orderId}`);
        const expectedLog = {
            orderId, fromUid:realUid, inviterUid,
            amount:canonicalAmount, commission, createdAt
        };

        let txReason = '';
        const tx = await inviterRef.transaction(current => {
            const inviter = current || {};
            const processed = inviter.processedPlanCommissions && typeof inviter.processedPlanCommissions === 'object'
                ? inviter.processedPlanCommissions : {};
            const prior = processed[orderId];
            if (prior) {
                txReason = prior.requestHash === requestHash ? 'duplicate' : 'orderId-conflict';
                return;
            }
            const oldCommission = Number(inviter.claimableCommission || 0);
            if (!Number.isFinite(oldCommission)) {
                txReason = 'invalid-commission-balance';
                return;
            }
            txReason = 'committed';
            return {
                ...inviter,
                claimableCommission: Number((oldCommission + commission).toFixed(8)),
                processedPlanCommissions: {
                    ...processed,
                    [orderId]: {
                        requestHash, orderId, fromUid:realUid, inviterUid,
                        amount:canonicalAmount, commission, createdAt
                    }
                }
            };
        }, undefined, false);

        const latestInviter = (tx.snapshot && tx.snapshot.val()) || {};
        const processedRecord = latestInviter.processedPlanCommissions &&
            latestInviter.processedPlanCommissions[orderId];

        if (!tx.committed) {
            if (!processedRecord || processedRecord.requestHash !== requestHash) {
                if (processedRecord) return res.status(409).json({ ok:false, message:'orderId-conflict' });
                return res.status(409).json({ ok:false, message:txReason || 'commission-request-not-committed' });
            }
            // Recovery: if the balance transaction committed but the process
            // crashed before writing the log, a retry repairs only the log.
        }

        const logWrite = await logRef.transaction(current => {
            if (current) {
                if (String(current.orderId || '') !== orderId ||
                    String(current.fromUid || '') !== realUid ||
                    String(current.inviterUid || '') !== inviterUid ||
                    Number(current.commission) !== commission) return;
                return;
            }
            return expectedLog;
        }, undefined, false);
        const savedLog = (logWrite.snapshot && logWrite.snapshot.val()) || null;
        if (!savedLog || String(savedLog.orderId || '') !== orderId ||
            String(savedLog.fromUid || '') !== realUid ||
            String(savedLog.inviterUid || '') !== inviterUid ||
            Number(savedLog.commission) !== commission) {
            return res.status(500).json({ ok:false, message:'commission-log-recovery-failed', orderId });
        }

        const updatedSnap = await inviterRef.once('value');
        const updatedInviter = updatedSnap.val() || {};
        const updatedCommission = Number(updatedInviter.claimableCommission || 0);
        try {
            broadcastSSE({
                type:'commission', userId:inviterUid,
                claimableCommission:updatedCommission,
                claimedCommission:Number(updatedInviter.claimedCommission || 0)
            });
        } catch (e) {}

        console.log(`Plan commission ${tx.committed ? 'processed' : 'recovered'} ${realUid} -> ${inviterUid} +${commission} (order ${orderId})`);
        return res.json({
            ok:true, duplicate:!tx.committed, recovered:!tx.committed,
            orderId, commission:tx.committed ? commission : 0,
            claimableCommission:updatedCommission
        });
    } catch(e) {
        console.error('[PLAN COMMISSION] error:', e);
        return res.status(500).json({ ok:false, message:'plan-commission-failed' });
    }
});
/* =========================================================
   绑定邀请人
========================================================= */
app.post('/api/bind-inviter', async (req,res)=>{

    try{

        const { uid, inviterId } = req.body;

        if(!uid || !inviterId){

            return res.json({
                ok:false,
                message:'missing params'
            });

        }

        // 自己不能邀请自己
        if(uid === inviterId){

            return res.json({
                ok:false,
                message:'cannot invite self'
            });

        }

        const userRef =
            db.ref(`users/${uid}`);

        const snap =
            await userRef.once('value');

        // 用户不存在
        if(!snap.exists()){

            return res.json({
                ok:false,
                message:'user not found'
            });

        }

        const userData =
            snap.val() || {};

        // 已绑定过上级
        if(userData.invitedBy){

            return res.json({
                ok:true,
                message:'already binded'
            });

        }

        // 写入邀请关系
        await userRef.update({

            invitedBy: inviterId

        });
    
    // =====================================
// 🌟 新增：记录下级列表
// =====================================
await db.ref(`referrals/${inviterId}/${uid}`).set({

    uid,
    createdAt: Date.now()

});

        console.log(
            `绑定邀请成功 ${uid} -> ${inviterId}`
        );

        return res.json({
            ok:true
        });

    }catch(e){

        console.log(e);

        return res.json({
            ok:false,
            message:e.message
        });

    }

});
 // ======================================
// 获取下级列表
// ======================================

app.get('/api/referrals/:uid', async (req,res)=>{

    try{

        const uid =
            req.params.uid;

        if(!uid){

            return res.json({
                ok:false,
                list:[]
            });

        }

        const snap =
            await db.ref(
                `referrals/${uid}`
            ).once('value');

        const val =
            snap.val() || {};

        const list =
            Object.values(val);

        return res.json({

            ok:true,
            list

        });

    }catch(e){

        console.log(e);

        return res.json({

            ok:false,
            list:[]

        });

    }

});
/* ---------------------------------------------------------
   Profile API - 跨浏览器同步用户资料
--------------------------------------------------------- */
// 获取用户资料
app.get('/api/profiles/:uid', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const uid = req.params.uid;
    const snap = await db.ref(`profiles/${uid}`).once('value');
    const data = snap.exists() ? snap.val() : {};
    const userSnap = await db.ref(`users/${uid}`).once('value');
    const user = userSnap.val() || {};
    const userAuth = user.auth || {};
    const tg = userAuth.telegram || {};
    const emailAuth = userAuth.email || {};
    const profile = Object.assign({}, data.profile || {}, {
      telegramUserId: String(tg.id || data.profile?.telegramUserId || ''),
      telegramUsername: String(tg.username || ''),
      telegramBindingStatus: tg.id ? 'Verified' : 'Not Bound',
      emailVerificationStatus: (emailAuth.verifiedAt || user.emailVerifiedAt) ? 'Verified' : 'Not Verified'
    });
    return res.json({ ok: true, profile, avatar: data.avatar || '' });
  } catch (e) {
    console.error('get profile error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// 保存用户资料
app.post('/api/profiles/:uid', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const uid = req.params.uid;
    const { profile, avatar } = req.body;
    if (!uid || (profile === undefined && avatar === undefined))
      return res.status(400).json({ ok: false, error: 'invalid params' });

    // 先读已有数据，只更新传入的字段
    const snap = await db.ref(`profiles/${uid}`).once('value');
    const existing = snap.exists() ? snap.val() : {};
    const update = {};
    if (profile !== undefined) update.profile = profile;
    if (avatar !== undefined) update.avatar = avatar;

    await db.ref(`profiles/${uid}`).update(update);
    return res.json({ ok: true });
  } catch (e) {
    console.error('save profile error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// 批量获取用户头像
app.post('/api/profiles/batch', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { uids } = req.body;
    if (!Array.isArray(uids) || uids.length === 0)
      return res.status(400).json({ ok: false, error: 'invalid params' });

    const snap = await db.ref('profiles').once('value');
    const allProfiles = snap.exists() ? snap.val() : {};
    const result = {};
    for (const uid of uids) {
      result[uid] = (allProfiles[uid] && allProfiles[uid].avatar) ? allProfiles[uid].avatar : '';
    }
    return res.json({ ok: true, avatars: result });
  } catch (e) {
    console.error('batch profiles error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

/* ---------------------------------------------------------
   会员概览 - 读取聚合数据
--------------------------------------------------------- */

app.post('/api/admin/member-email/:uid', async (req,res)=>{
  try{
    const auth=req.headers.authorization||'';
    if(!auth.startsWith('Bearer '))return res.status(403).json({ok:false,error:'forbidden'});
    if(!await isValidAdminToken(auth.slice(7)))return res.status(403).json({ok:false,error:'forbidden'});
    const uid=String(req.params.uid||'').trim(),email=xwNormalizeEmail(req.body&&req.body.email);
    if(!isSafeUid(uid))return res.status(400).json({ok:false,error:'invalid-uid'});
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return res.status(400).json({ok:false,error:'invalid-email-address'});
    if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const [userSnap,profileSnap]=await Promise.all([db.ref(`users/${uid}`).once('value'),db.ref(`profiles/${uid}/profile`).once('value')]);
    if(!userSnap.exists())return res.status(404).json({ok:false,error:'user-not-found'});
    const owner=await xwFindUidByEmail(email);
    if(owner&&owner!==uid)return res.status(409).json({ok:false,error:'email-already-linked'});
    const user=userSnap.val()||{},profile=profileSnap.val()||{},old=xwNormalizeEmail(profile.email||user.email||user.contactEmail||'');
    const stamp=Date.now(),updates={};
    if(old&&old!==email)updates[`authIndexes/email/${xwEmailIndexKey(old)}`]=null;
    updates[`authIndexes/email/${xwEmailIndexKey(email)}`]=uid;
    updates[`users/${uid}/email`]=email;
    updates[`users/${uid}/contactEmail`]=email;
    updates[`users/${uid}/emailVerifiedAt`]=stamp;
    updates[`users/${uid}/auth/email`]={email,verifiedAt:stamp,verifiedByAdmin:true};
    updates[`profiles/${uid}/profile/email`]=email;
    updates[`profiles/${uid}/profile/emailVerifiedAt`]=stamp;
    updates[`profiles/${uid}/profile/emailBindingStatus`]='Verified';
    await db.ref().update(updates);
    return res.json({ok:true,email,emailVerified:true});
  }catch(e){console.error('[admin member email update]',e.message);return res.status(500).json({ok:false,error:'admin-email-update-failed'});}
});

app.get('/api/admin/member-overview/:uid', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const uid = req.params.uid;
    if (!uid || !isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!db) return res.json({ ok: false, message: 'no-db' });

    const userSnap = await db.ref(`users/${uid}`).once('value');
    const user = userSnap.exists() ? userSnap.val() : {};
    const contactProfileSnap = await db.ref(`profiles/${uid}/profile`).once('value');
    const contactProfile = contactProfileSnap.val() || {};
    const emailValue = String(contactProfile.email || user.email || user.contactEmail || '');
    const telegramAuth = user.auth && user.auth.telegram || {};
    const emailAuth = user.auth && user.auth.email || {};

    // 直接读取登录密码明文路径，防止嵌套对象层级缺失导致读取失败
    const pwdSnap = await db.ref(`users/${uid}/settings/loginPassword`).once('value');
    const loginPassword = pwdSnap.exists() ? String(pwdSnap.val()) : '';
    const wpSnap = await db.ref(`users/${uid}/settings/withdrawPassword`).once('value');
    const withdrawPassword = wpSnap.exists() ? String(wpSnap.val()) : '';

    // 累计充值 - 从 orders/recharge/ 按 userId 过滤，只统计成功的
    const rechargeSnap = await db.ref('orders/recharge').once('value');
    const rechargeAll = rechargeSnap.exists() ? rechargeSnap.val() : {};
    const rechargeList = Object.values(rechargeAll).filter(o =>
      (o.userId === uid || o.user === uid) && (o.status === 'approved' || o.status === 'success')
    );
    const rechargeTotal = rechargeList.reduce((s, r) => s + (Number(r.estimate) || 0), 0);
    const rechargeCount = rechargeList.length;
    const todayStart = new Date(); todayStart.setHours(0,0,0,0);
    const rechargeToday = rechargeList
      .filter(r => r.timestamp && new Date(r.timestamp).getTime() >= todayStart.getTime())
      .reduce((s, r) => s + (Number(r.estimate) || 0), 0);
    const rechargeMax = rechargeList.reduce((m, r) => Math.max(m, Number(r.estimate) || 0), 0);

    // 累计提款 - 从 orders/withdraw/ 按 userId 过滤，只统计成功的
    const withdrawSnap = await db.ref('orders/withdraw').once('value');
    const withdrawAll = withdrawSnap.exists() ? withdrawSnap.val() : {};
    const withdrawList = Object.values(withdrawAll).filter(o =>
      (o.userId === uid || o.user === uid) && (o.status === 'approved' || o.status === 'success')
    );
    const withdrawTotal = withdrawList.reduce((s, r) => s + (Number(r.estimate) || 0), 0);
    const withdrawCount = withdrawList.length;
    const withdrawToday = withdrawList
      .filter(r => r.timestamp && new Date(r.timestamp).getTime() >= todayStart.getTime())
      .reduce((s, r) => s + (Number(r.estimate) || 0), 0);
    const withdrawMax = withdrawList.reduce((m, r) => Math.max(m, Number(r.estimate) || 0), 0);

    // 注册天数
    let registerDays = 0;
    if (user.registerTime) {
      const rt = new Date(user.registerTime).getTime();
      if (!isNaN(rt)) registerDays = Math.max(0, Math.floor((Date.now() - rt) / 86400000));
    }

    // 签到记录
    const checkinRecordsSnap = user.checkinRecords || {};
    const checkinRecords = Object.entries(checkinRecordsSnap)
      .map(([id, rec]) => ({ id, ...rec }))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    const data = {
      memberStatus: user.memberStatus || 'normal',
      rechargeSwitch: user.rechargeSwitch !== false,
      withdrawSwitch: user.withdrawSwitch !== false,
      availableBalance: Number(user.balance) || 0,
      frozenBalance: Number(user.frozenBalance) || 0,
      creditLoan: Number(user.creditLoan) || 0,
      rechargeStats: {
        totalAmount: rechargeTotal,
        count: rechargeCount,
        todayAmount: rechargeToday,
        maxSingle: rechargeMax
      },
      withdrawStats: {
        totalAmount: withdrawTotal,
        count: withdrawCount,
        todayAmount: withdrawToday,
        maxSingle: withdrawMax
      },
      withdrawDifference: rechargeTotal - withdrawTotal,
      todaySignIn: !!user.signIn,
      memberTag: user.memberTag || '',
      loginPasswordHash: user.passwordHash || '',
      loginPassword: loginPassword,
      withdrawPassword: withdrawPassword,
      registerIP: user.registerIP || '',
      registerCountry: user.registerCountry || '',
      registerDays: registerDays,
      loginBrowser: user.loginBrowser || '',
      memberNote: user.memberNote || '',
      email: emailValue,
      emailVerified: !!(emailAuth.verifiedAt || user.emailVerifiedAt || contactProfile.emailVerifiedAt),
      telegram: String(contactProfile.telegram || user.telegram || ''),
      telegramUserId: String(contactProfile.telegramUserId || telegramAuth.id || ''),
      telegramBindingStatus: String(contactProfile.telegramBindingStatus || (telegramAuth.id ? 'Verified' : 'Not Bound')),
      checkinRecords: checkinRecords
    };

    return res.json({ ok: true, data });
  } catch (e) {
    console.error('get member overview error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

/* ---------------------------------------------------------
   会员记录 - 充值/提款明细
--------------------------------------------------------- */
app.get('/api/admin/member-records/:uid', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const uid = req.params.uid;
    const type = req.query.type; // 'recharge' or 'withdraw'
    if (!type || !['recharge','withdraw'].includes(type))
      return res.status(400).json({ ok: false, error: 'invalid type' });
    const snap = await db.ref(`orders/${type}`).once('value');
    const all = snap.exists() ? snap.val() : {};
    const records = Object.values(all).filter(o => o.userId === uid || o.user === uid);
    records.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return res.json({ ok: true, records });
  } catch (e) {
    console.error('get member records error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

/* ---------------------------------------------------------
   会员概览 - 单字段更新
--------------------------------------------------------- */
app.post('/api/admin/member-overview/:uid', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const uid = req.params.uid;
    if (!uid || !isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!db) return res.json({ ok: false, message: 'no-db' });

    const { field, value } = req.body;
    if (!field) return res.status(400).json({ ok: false, error: 'missing field' });

    // 密码重置特殊处理
    if (field === 'loginPassword') {
      const hashed = await bcrypt.hash(String(value), 10);
      await db.ref(`users/${uid}`).update({ passwordHash: hashed, 'settings/loginPassword': String(value) });
      return res.json({ ok: true });
    }
    if (field === 'withdrawPassword') {
      await db.ref(`users/${uid}/settings`).update({ withdrawPassword: String(value) });
      return res.json({ ok: true });
    }

    // 充正/提正：更新累计统计节点
    if (field === 'rechargeAdjust') {
      await db.ref(`users/${uid}`).update({ rechargeTotalAdjust: Number(value) || 0 });
      return res.json({ ok: true });
    }
    if (field === 'withdrawAdjust') {
      await db.ref(`users/${uid}`).update({ withdrawTotalAdjust: Number(value) || 0 });
      return res.json({ ok: true });
    }

    // 签到状态
    if (field === 'todaySignIn') {
      await db.ref(`users/${uid}`).update({ signIn: value === true || value === 'true' });
      return res.json({ ok: true });
    }

    // 开关类字段 — 确保保存为布尔值
    if (field === 'rechargeSwitch' || field === 'withdrawSwitch') {
      await db.ref(`users/${uid}`).update({ [field]: value === true || value === 'true' });
      return res.json({ ok: true });
    }

    // 会员标签 — 同步到 tag 节点供会员管理列表读取
    if (field === 'memberTag') {
      await db.ref(`users/${uid}`).update({ memberTag: String(value) });
      await db.ref(`users/${uid}/tag`).update({ remark: String(value) });
      return res.json({ ok: true });
    }

    // 普通字段直接持久化到 users/{uid}/{field}
    await db.ref(`users/${uid}`).update({ [field]: value });
    return res.json({ ok: true });
  } catch (e) {
    console.error('save member field error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

/* ---------------------------------------------------------
   冻结/解冻余额
--------------------------------------------------------- */
app.post('/api/admin/freeze-balance', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const { uid, amount } = req.body;
    if (!uid || !isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });
    const freezeAmount = Number(amount);
    if (!freezeAmount || freezeAmount <= 0)
      return res.status(400).json({ ok: false, error: 'invalid amount' });
    if (!db) return res.json({ ok: false, message: 'no-db' });
    await db.ref(`users/${uid}`).update({ frozenBalance: freezeAmount });
    return res.json({ ok: true, frozenBalance: freezeAmount });
  } catch (e) {
    console.error('freeze-balance error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

app.post('/api/admin/unfreeze-balance', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const { uid } = req.body;
    if (!uid || !isSafeUid(uid))
      return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!db) return res.json({ ok: false, message: 'no-db' });
    await db.ref(`users/${uid}`).update({ frozenBalance: 0 });
    return res.json({ ok: true, frozenBalance: 0 });
  } catch (e) {
    console.error('unfreeze-balance error', e);
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

/* ---------------------------------------------------------
   Platform CRUD APIs (admin-only + public)
--------------------------------------------------------- */

// GET /api/platforms/public — 公开接口，供前端下拉使用
app.get('/api/platforms/public', async (req, res) => {
  try {
    if (!db) return res.json({ platforms: [{ id: 'default', name: 'Default' }] });
    const snap = await db.ref('platforms').once('value');
    const platforms = [];
    // Always include default
    platforms.push({ id: 'default', name: 'Default' });
    if (snap.exists()) {
      snap.forEach(child => {
        try {
          const p = child.val();
          const pid = String(p.id || child.key || '').trim();
          if (pid && pid !== 'default') {
            platforms.push({ id: pid, name: p.name || pid, domain: p.domain || '' });
          }
        } catch(e) {}
      });
    }
    return res.json({ platforms });
  } catch(e) {
    console.error('[platforms/public] error:', e.message);
    return res.json({ platforms: [{ id: 'default', name: 'Default' }] });
  }
});

// POST /api/admin/platforms — 创建平台（需要 admin 权限）
app.post('/api/admin/platforms', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { name, bot_token, chat_ids, domain, recharge_bot_token, recharge_chat_ids, withdraw_bot_token, withdraw_chat_ids, trade_bot_token, trade_chat_ids, plan_bot_token, plan_chat_ids, loan_bot_token, loan_chat_ids } = req.body;
    if (!name || !String(name).trim())
      return res.status(400).json({ ok: false, error: '平台昵称不能为空' });

    const platformName = String(name).trim();
    // 自动生成 id：基于 name 的 slug
    const id = platformName.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '_').replace(/^_|_$/g, '') || ('platform_' + Date.now());

    // 获取创建人
    let createdBy = 'system';
    try {
      const callerSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (callerSnap.exists()) createdBy = callerSnap.val().id || 'system';
    } catch(e) {}

    const platformData = {
      id,
      name: platformName,
      bot_token: String(bot_token || '').trim(),
      chat_ids: String(chat_ids || '').trim(),
      domain: String(domain || '').trim(),
      recharge_bot_token: String(recharge_bot_token || '').trim(),
      recharge_chat_ids: String(recharge_chat_ids || '').trim(),
      withdraw_bot_token: String(withdraw_bot_token || '').trim(),
      withdraw_chat_ids: String(withdraw_chat_ids || '').trim(),
      trade_bot_token: String(trade_bot_token || '').trim(),
      trade_chat_ids: String(trade_chat_ids || '').trim(),
      plan_bot_token: String(plan_bot_token || '').trim(),
      plan_chat_ids: String(plan_chat_ids || '').trim(),
      loan_bot_token: String(loan_bot_token || '').trim(),
      loan_chat_ids: String(loan_chat_ids || '').trim(),
      created_at: now(),
      created_by: createdBy,
      isActive: true
    };

    await db.ref(`platforms/${id}`).set(platformData);

    // 同时写入环境变量缓存供 sendPlatformTelegram 使用
    platformConfigCache[id] = {
      platform_id: id,
      bot_token: platformData.bot_token,
      chat_ids: platformData.chat_ids.split(',').filter(Boolean),
      recharge_bot_token: platformData.recharge_bot_token,
      recharge_chat_ids: platformData.recharge_chat_ids.split(',').filter(Boolean),
      withdraw_bot_token: platformData.withdraw_bot_token,
      withdraw_chat_ids: platformData.withdraw_chat_ids.split(',').filter(Boolean),
      trade_bot_token: platformData.trade_bot_token,
      trade_chat_ids: platformData.trade_chat_ids.split(',').filter(Boolean),
      plan_bot_token: platformData.plan_bot_token,
      plan_chat_ids: platformData.plan_chat_ids.split(',').filter(Boolean),
      loan_bot_token: platformData.loan_bot_token,
      loan_chat_ids: platformData.loan_chat_ids.split(',').filter(Boolean),
      platform_name: platformName
    };

    return res.json({ ok: true, platform: { id, name: platformName, created_at: platformData.created_at } });
  } catch(e) {
    console.error('[platforms/create] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// GET /api/admin/platforms — 列出所有平台（需要 admin 权限）
app.get('/api/admin/platforms', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    if (!db) return res.json({ platforms: [] });

    const snap = await db.ref('platforms').once('value');
    const platforms = [];
    if (snap.exists()) {
      snap.forEach(child => {
        try {
          const p = child.val();
          const pid = String(p.id || child.key || '').trim();
          // 脱敏 bot_token：只显示前6后4位
          let masked = '';
          const raw = String(p.bot_token || '');
          if (raw.length > 10) {
            masked = raw.slice(0, 6) + '****' + raw.slice(-4);
          } else if (raw.length > 0) {
            masked = '****';
          }
          // 脱敏 recharge_bot_token
          let rechargeMasked = '';
          const rRaw = String(p.recharge_bot_token || '');
          if (rRaw.length > 10) {
            rechargeMasked = rRaw.slice(0, 6) + '****' + rRaw.slice(-4);
          } else if (rRaw.length > 0) {
            rechargeMasked = '****';
          }
          // 脱敏 withdraw_bot_token
          let withdrawMasked = '';
          const wRaw = String(p.withdraw_bot_token || '');
          if (wRaw.length > 10) {
            withdrawMasked = wRaw.slice(0, 6) + '****' + wRaw.slice(-4);
          } else if (wRaw.length > 0) {
            withdrawMasked = '****';
          }
          // 脱敏 trade_bot_token
          let tradeMasked = '';
          const tRaw = String(p.trade_bot_token || '');
          if (tRaw.length > 10) {
            tradeMasked = tRaw.slice(0, 6) + '****' + tRaw.slice(-4);
          } else if (tRaw.length > 0) {
            tradeMasked = '****';
          }
          // 脱敏 plan_bot_token
          let planMasked = '';
          const plRaw = String(p.plan_bot_token || '');
          if (plRaw.length > 10) {
            planMasked = plRaw.slice(0, 6) + '****' + plRaw.slice(-4);
          } else if (plRaw.length > 0) {
            planMasked = '****';
          }
          // 脱敏 loan_bot_token
          let loanMasked = '';
          const lRaw = String(p.loan_bot_token || '');
          if (lRaw.length > 10) {
            loanMasked = lRaw.slice(0, 6) + '****' + lRaw.slice(-4);
          } else if (lRaw.length > 0) {
            loanMasked = '****';
          }
          platforms.push({
            id: pid,
            name: p.name || pid,
            domain: p.domain || '',
            bot_token_masked: masked,
            chat_ids: p.chat_ids || '',
            recharge_bot_token_masked: rechargeMasked,
            recharge_chat_ids: p.recharge_chat_ids || '',
            withdraw_bot_token_masked: withdrawMasked,
            withdraw_chat_ids: p.withdraw_chat_ids || '',
            trade_bot_token_masked: tradeMasked,
            trade_chat_ids: p.trade_chat_ids || '',
            plan_bot_token_masked: planMasked,
            plan_chat_ids: p.plan_chat_ids || '',
            loan_bot_token_masked: loanMasked,
            loan_chat_ids: p.loan_chat_ids || '',
            created_at: p.created_at || 0,
            created_by: p.created_by || 'system',
            isActive: p.isActive !== false,
            last_operator: p.last_operator || p.created_by || 'system'
          });
        } catch(e) {}
      });
    }
    return res.json({ platforms });
  } catch(e) {
    console.error('[platforms/list] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// DELETE /api/admin/platforms/:id — 删除平台（需要 admin 权限，禁止删除 default）
app.delete('/api/admin/platforms/:id', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const pid = String(req.params.id || '').trim();
    if (!pid)
      return res.status(400).json({ ok: false, error: 'missing platform id' });
    if (pid === 'default')
      return res.status(400).json({ ok: false, error: '不能删除 Default 平台' });

    if (!db) return res.json({ ok: false, error: 'no-db' });

    const snap = await db.ref(`platforms/${pid}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: '平台不存在' });

    await db.ref(`platforms/${pid}`).remove();

    // 清理缓存
    try { delete platformConfigCache[pid]; } catch(e) {}

    return res.json({ ok: true });
  } catch(e) {
    console.error('[platforms/delete] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});


// POST /api/admin/platform/update — 更新平台信息（编辑保存）
app.post('/api/admin/platform/update', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { platformId, name, domain, bot_token, chat_ids, recharge_bot_token, recharge_chat_ids, withdraw_bot_token, withdraw_chat_ids, trade_bot_token, trade_chat_ids, plan_bot_token, plan_chat_ids, loan_bot_token, loan_chat_ids } = req.body;
    if (!platformId)
      return res.status(400).json({ ok: false, error: 'missing platformId' });

    if (!db) return res.json({ ok: false, error: 'no-db' });

    const snap = await db.ref(`platforms/${platformId}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: '平台不存在' });

    // 记录操作人
    let operatorId = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorId = tokenSnap.val().id || 'system';
    } catch(e) {}

    const updates = { last_operator: operatorId, configVersion: now() };
    if (name !== undefined) updates.name = String(name).trim();
    if (domain !== undefined) updates.domain = String(domain).trim();
    if (bot_token !== undefined) updates.bot_token = String(bot_token).trim();
    if (chat_ids !== undefined) updates.chat_ids = String(chat_ids).trim();
    if (recharge_bot_token !== undefined) updates.recharge_bot_token = String(recharge_bot_token).trim();
    if (recharge_chat_ids !== undefined) updates.recharge_chat_ids = String(recharge_chat_ids).trim();
    if (withdraw_bot_token !== undefined) updates.withdraw_bot_token = String(withdraw_bot_token).trim();
    if (withdraw_chat_ids !== undefined) updates.withdraw_chat_ids = String(withdraw_chat_ids).trim();
    if (trade_bot_token !== undefined) updates.trade_bot_token = String(trade_bot_token).trim();
    if (trade_chat_ids !== undefined) updates.trade_chat_ids = String(trade_chat_ids).trim();
    if (plan_bot_token !== undefined) updates.plan_bot_token = String(plan_bot_token).trim();
    if (plan_chat_ids !== undefined) updates.plan_chat_ids = String(plan_chat_ids).trim();
    if (loan_bot_token !== undefined) updates.loan_bot_token = String(loan_bot_token).trim();
    if (loan_chat_ids !== undefined) updates.loan_chat_ids = String(loan_chat_ids).trim();

    await db.ref(`platforms/${platformId}`).update(updates);

    // 同步更新缓存
    try {
      const updatedSnap = await db.ref(`platforms/${platformId}`).once('value');
      if (updatedSnap.exists()) {
        const p = updatedSnap.val();
        platformConfigCache[platformId] = {
          platform_id: platformId,
          bot_token: p.bot_token || '',
          chat_ids: (p.chat_ids || '').split(',').filter(Boolean),
          recharge_bot_token: p.recharge_bot_token || '',
          recharge_chat_ids: (p.recharge_chat_ids || '').split(',').filter(Boolean),
          withdraw_bot_token: p.withdraw_bot_token || '',
          withdraw_chat_ids: (p.withdraw_chat_ids || '').split(',').filter(Boolean),
          trade_bot_token: p.trade_bot_token || '',
          trade_chat_ids: (p.trade_chat_ids || '').split(',').filter(Boolean),
          plan_bot_token: p.plan_bot_token || '',
          plan_chat_ids: (p.plan_chat_ids || '').split(',').filter(Boolean),
          loan_bot_token: p.loan_bot_token || '',
          loan_chat_ids: (p.loan_chat_ids || '').split(',').filter(Boolean),
          platform_name: p.name || platformId
        };
      }
    } catch(e) {}

    return res.json({ ok: true });
  } catch(e) {
    console.error('[platform/update] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});


// POST /api/admin/platform/toggle-status — 启用/禁用平台
app.post('/api/admin/platform/toggle-status', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { platformId, isActive } = req.body;
    if (!platformId || isActive === undefined)
      return res.status(400).json({ ok: false, error: 'missing platformId/isActive' });

    if (!db) return res.json({ ok: false, error: 'no-db' });

    const snap = await db.ref(`platforms/${platformId}`).once('value');
    if (!snap.exists())
      return res.status(404).json({ ok: false, error: '平台不存在' });

    // 记录操作人
    let operatorId = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorId = tokenSnap.val().id || 'system';
    } catch(e) {}

    if (isActive) {
      // 启用：清除强制下线标记
      await db.ref(`platforms/${platformId}`).update({ isActive: true, kicked: null, forceLogoutAt: null, configVersion: now(), last_operator: operatorId });
    } else {
      // 禁用：写入 forceLogoutAt，清除该平台下所有非超管管理员的 token
      await db.ref(`platforms/${platformId}`).update({ isActive: false, forceLogoutAt: now(), configVersion: now(), last_operator: operatorId });
      // 清除该平台下所有非超管管理员的登录 token
      try {
        const adminsSnap = await db.ref('admins').once('value');
        if (adminsSnap.exists()) {
          const updates = {};
          adminsSnap.forEach(child => {
            const a = child.val();
            if (!a.isSuper && a.platform_id === platformId) {
              if (a.token) updates[`admins_by_token/${a.token}`] = null;
              updates[`admins/${child.key}/forceLogoutAt`] = now();
              updates[`admins/${child.key}/status`] = '离线';
            }
          });
          if (Object.keys(updates).length > 0) await db.ref().update(updates);
        }
      } catch(e) { console.error('[platform/toggle-status] clear token error:', e.message); }
    }
    return res.json({ ok: true });
  } catch(e) {
    console.error('[platform/toggle-status] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// POST /api/admin/platform/push-update — 推送配置更新
app.post('/api/admin/platform/push-update', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { platformId } = req.body;
    if (!platformId)
      return res.status(400).json({ ok: false, error: 'missing platformId' });

    if (!db) return res.json({ ok: false, error: 'no-db' });

    // 记录操作人
    let operatorId = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorId = tokenSnap.val().id || 'system';
    } catch(e) {}

    await db.ref(`platforms/${platformId}`).update({ configVersion: now(), last_operator: operatorId });
    return res.json({ ok: true });
  } catch(e) {
    console.error('[platform/push-update] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// POST /api/admin/platform/kick — 踢出平台（强制下线）
app.post('/api/admin/platform/kick', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const { platformId } = req.body;
    if (!platformId)
      return res.status(400).json({ ok: false, error: 'missing platformId' });

    if (!db) return res.json({ ok: false, error: 'no-db' });

    // 记录操作人
    let operatorId = 'system';
    try {
      const tokenSnap = await db.ref(`admins_by_token/${adminToken}`).once('value');
      if (tokenSnap.exists()) operatorId = tokenSnap.val().id || 'system';
    } catch(e) {}

    await db.ref(`platforms/${platformId}`).update({
      isActive: false,
      kicked: true,
      forceLogoutAt: now(),
      configVersion: now(),
      last_operator: operatorId
    });
    // 清除该平台下所有非超管管理员的登录 token
    try {
      const adminsSnap = await db.ref('admins').once('value');
      if (adminsSnap.exists()) {
        const updates = {};
        adminsSnap.forEach(child => {
          const a = child.val();
          if (!a.isSuper && a.platform_id === platformId) {
            if (a.token) updates[`admins_by_token/${a.token}`] = null;
            updates[`admins/${child.key}/forceLogoutAt`] = now();
            updates[`admins/${child.key}/status`] = '离线';
          }
        });
        if (Object.keys(updates).length > 0) await db.ref().update(updates);
      }
    } catch(e) { console.error('[platform/kick] clear token error:', e.message); }
    return res.json({ ok: true });
  } catch(e) {
    console.error('[platform/kick] error:', e.message);
    return res.status(500).json({ ok: false, error: 'internal server error' });
  }
});

// GET /api/admin/check-platform-update — 轮询配置版本变更
app.get('/api/admin/check-platform-update', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer '))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const adminToken = auth.slice(7);
    if (!await isValidAdminToken(adminToken))
      return res.status(403).json({ ok: false, error: 'forbidden' });

    const platformId = String(req.query.platformId || '').trim();
    if (!platformId || !db) return res.json({ ok: true, configVersion: 0 });

    const snap = await db.ref(`platforms/${platformId}/configVersion`).once('value');
    const ver = snap.exists() ? (snap.val() || 0) : 0;
    return res.json({ ok: true, configVersion: ver });
  } catch(e) {
    console.error('[check-platform-update] error:', e.message);
    return res.json({ ok: true, configVersion: 0 });
  }
});

/* ---------------------------------------------------------
   Start server
--------------------------------------------------------- */

// GET /api/platform/by-domain — 根据前端域名匹配平台
app.get('/api/platform/by-domain', async (req, res) => {
  try {
    const domain = String(req.query.domain || '').trim();
    if (!domain) {
      return res.json({ success: true, platform_id: 'default', name: '默认平台' });
    }

    if (!db) return res.json({ success: true, platform_id: 'default', name: '默认平台' });

    const snap = await db.ref('platforms').once('value');
    if (snap.exists()) {
      let found = null;
      snap.forEach(child => {
        try {
          const p = child.val();
          const pid = String(p.id || child.key || '').trim();
          const pDomain = String(p.domain || '').trim();
          if (pid && pid !== 'default' && pDomain && pDomain === domain) {
            found = { platform_id: pid, name: p.name || pid };
          }
        } catch(e) {}
      });
      if (found) {
        return res.json({ success: true, platform_id: found.platform_id, name: found.name });
      }
    }

    return res.json({ success: true, platform_id: 'default', name: '默认平台' });
  } catch(e) {
    console.error('[platform/by-domain] error:', e.message);
    return res.json({ success: true, platform_id: 'default', name: '默认平台' });
  }
});

/* ---------------------------------------------------------
   Loan Records Endpoint
--------------------------------------------------------- */
app.get('/api/loan/records', async (req, res) => {
  try {
    const userId = req.query.userId || '';
    if (!userId) return res.json({ success: true, loans: [] });
    if (!db) return res.json({ success: true, loans: [] });

    const snap = await db.ref('orders/loans').once('value');
    const allLoans = snap.val() || {};
    const loans = Object.values(allLoans).filter(o => o.userId === userId).map(o => ({
      ...o,
      createdAt: o.timestamp || o.createdAt
    }));
    return res.json({ success: true, orders: loans });
  } catch (e) {
    console.error('[loan records error]', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

/* ---------------------------------------------------------
   Loan Records by UserId (param-based, for client compat)
--------------------------------------------------------- */
app.get('/api/order/loans/user/:userId', async (req, res) => {
  try {
    const userIdParam = req.params.userId || '';
    if (!userIdParam) return res.json({ success: true, orders: [] });
    if (!db) return res.json({ success: true, orders: [] });

    // 标准化查询：支持 U..._... 格式和纯数字格式互查
    let userId = userIdParam;
    let fallbackUserIds = [];
    if (/^U\d+_\d+$/.test(userId)) {
      // 提取纯数字部分作为 fallback
      const m = userId.match(/^U(\d+)_/);
      if (m) fallbackUserIds.push(m[1]);
    } else if (/^\d+$/.test(userId)) {
      // 纯数字ID，从 users 表查完整格式
      const usersSnap = await db.ref('users').once('value');
      const users = usersSnap.val() || {};
      const match = Object.keys(users).find(k => k.includes(userId));
      if (match) {
        fallbackUserIds.push(userId);
        userId = match;
      }
    }

    const snap = await db.ref('orders/loans').once('value');
    const allLoans = snap.val() || {};
    const loans = Object.values(allLoans).filter(o => {
      if (o.userId === userId) return true;
      return fallbackUserIds.some(fid => o.userId === fid || o.userId.includes(fid));
    }).map(o => ({
      ...o,
      createdAt: o.timestamp || o.createdAt
    }));
    return res.json({ success: true, orders: loans });
  } catch (e) {
    console.error('[loan records error]', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

/* ---------------------------------------------------------
   VIP state persistence (纯新增，不改动任何现有功能)
   - GET  /wallet/:uid/vip  → 读取用户 VIP 领取状态（claimedLevel / claimedList / 统计项）
   - POST /wallet/:uid/vip  → 保存用户 VIP 领取状态（只增不减、幂等合并）
   与前端 VIP_TIERS 同款规则计算统计项，保证 Claim 后主余额与统计区永久保留
--------------------------------------------------------- */
app.get('/wallet/:uid/vip', async (req, res) => {
  try {
    if (!db) return res.json({ ok:false, error:'no-db' });

    const uid = String(req.params.uid || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });

    const snap = await db.ref(`users/${uid}/vipState`).once('value');
    const s = snap.exists() ? snap.val() : null;

    return res.json({
      ok: true,
      vip: s || { claimedLevel: 0, claimedList: [], claimedAmount: 0, totalRebate: 0, rebateRate: 10 }
    });
  } catch (e) {
    console.error('/wallet/:uid/vip GET error', e);
    return res.status(500).json({ ok:false, error: e.message });
  }
});

app.post('/wallet/:uid/vip', async (req, res) => {
  try {
    if (!db) return res.json({ ok:false, error:'no-db' });

    const uid = String(req.params.uid || '').trim();
    if (!isSafeUid(uid)) return res.status(400).json({ ok:false, error:'invalid uid' });

    const claimedLevel = Math.max(0, Math.min(10, Math.floor(Number(req.body.claimedLevel) || 0)));
    let claimedList = Array.isArray(req.body.claimedList) ? req.body.claimedList : [];
    claimedList = claimedList
      .map(function(l){ return Math.floor(Number(l)); })
      .filter(function(l){ return Number.isFinite(l) && l >= 1 && l <= 10; })
      .filter(function(v,i,a){ return a.indexOf(v) === i; })
      .sort(function(a,b){ return a-b; });

    await ensureUserExists(uid);
    const userRef = db.ref(`users/${uid}`);

    // 与后端已有 claim 状态合并（只增不减，防丢）
    const oldSnap = await userRef.child('vipState').once('value');
    let oldClaimedLevel = 0, oldClaimedList = [];
    if (oldSnap.exists()) {
      const old = oldSnap.val() || {};
      oldClaimedLevel = Math.max(0, Math.floor(Number(old.claimedLevel) || 0));
      if (Array.isArray(old.claimedList)) {
        oldClaimedList = old.claimedList
          .map(function(l){ return Math.floor(Number(l)); })
          .filter(function(l){ return Number.isFinite(l) && l >= 1 && l <= 10; });
      }
    }
    const finalLevel = Math.max(oldClaimedLevel, claimedLevel);
    const finalList = Array.from(new Set(oldClaimedList.concat(claimedList)))
      .filter(function(l){ return l >= 1 && l <= 10; })
      .sort(function(a,b){ return a-b; });

    // 与前端 VIP_TIERS 同款规则计算统计项（后端冗余落库）
    const vipTiers = [
      { level:1,  deposit:500,    reward:50    },
      { level:2,  deposit:1000,   reward:100   },
      { level:3,  deposit:3000,   reward:300   },
      { level:4,  deposit:5000,   reward:500   },
      { level:5,  deposit:10000,  reward:1000  },
      { level:6,  deposit:30000,  reward:3000  },
      { level:7,  deposit:50000,  reward:5000  },
      { level:8,  deposit:100000, reward:10000 },
      { level:9,  deposit:300000, reward:30000 },
      { level:10, deposit:500000, reward:50000 }
    ];
    let claimedAmount = 0;
    for (const t of vipTiers) {
      if (finalList.indexOf(t.level) !== -1 || finalLevel >= t.level) claimedAmount += t.reward;
    }

    const vipState = {
      claimedLevel: finalLevel,
      claimedList: finalList,
      claimedAmount: claimedAmount,
      totalRebate: claimedAmount,
      rebateRate: 10,
      updatedAt: now()
    };

    await userRef.child('vipState').set(vipState);

    return res.json({ ok:true, vip: vipState });
  } catch (e) {
    console.error('/wallet/:uid/vip POST error', e);
    return res.status(500).json({ ok:false, error: e.message });
  }
});

/* ---------------------------------------------------------
   Start server
--------------------------------------------------------- */


// X-WALLET durable profile and reward state; all data lives in Firebase.
app.get('/api/user/wallet-profile', async (req,res)=>{
  try {
    const uid=String(req.query.uid||'').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ok:false,error:'invalid-uid'});
    if(!db) return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const [p,u]=await Promise.all([db.ref(`profiles/${uid}`).once('value'),db.ref(`users/${uid}`).once('value')]);
    const root=p.val()||{}, profile=root.profile||{}, user=u.val()||{}, up=user.profile||{};
    return res.json({ok:true,profile:{name:String(profile.name||profile.walletName||user.walletName||up.name||''),avatarUrl:String(root.avatar||profile.avatarUrl||user.avatarUrl||up.avatarUrl||'')}});
  } catch(e){console.error('[wallet-profile GET]',e.message);return res.status(500).json({ok:false,error:'wallet-profile-read-failed'});}
});
app.post('/api/user/wallet-profile', async (req,res)=>{
  try {
    const uid=String(req.body&&req.body.uid||'').trim();
    if(!isSafeUid(uid)) return res.status(400).json({ok:false,error:'invalid-uid'});
    if(!db) return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const name=req.body&&req.body.name!==undefined?String(req.body.name).trim():undefined;
    const avatar=req.body&&req.body.avatarUrl!==undefined?String(req.body.avatarUrl).trim():undefined;
    const up={};
    if(name!==undefined){if(!name||name.length>50)return res.status(400).json({ok:false,error:'invalid-wallet-name'});up[`profiles/${uid}/profile/name`]=name;up[`profiles/${uid}/profile/walletName`]=name;up[`users/${uid}/walletName`]=name;up[`users/${uid}/profile/name`]=name;}
    if(avatar!==undefined){if(avatar.length>2048||(avatar&&!/^(https:\/\/|\/assets\/)/i.test(avatar)))return res.status(400).json({ok:false,error:'invalid-avatar-url'});up[`profiles/${uid}/avatar`]=avatar||null;up[`profiles/${uid}/profile/avatarUrl`]=avatar||null;up[`users/${uid}/avatarUrl`]=avatar||null;up[`users/${uid}/profile/avatarUrl`]=avatar||null;}
    if(!Object.keys(up).length)return res.status(400).json({ok:false,error:'no-profile-fields'});
    up[`profiles/${uid}/updatedAt`]=now();await db.ref().update(up);return res.json({ok:true});
  }catch(e){console.error('[wallet-profile POST]',e.message);return res.status(500).json({ok:false,error:'wallet-profile-save-failed'});}
});
app.get('/api/user/daily-state',async(req,res)=>{
  try{
    const uid=String(req.query.uid||'').trim();if(!isSafeUid(uid))return res.status(400).json({ok:false,error:'invalid-uid'});if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const [saved,ledgerSnap]=await Promise.all([
      db.ref(`users/${uid}/dailyCheckinState`).once('value'),
      db.ref(`users/${uid}/checkinRecords`).once('value')
    ]);
    const ledger=Object.values(ledgerSnap.val()||{}).filter(Boolean).sort((a,b)=>Number(a.timestamp||0)-Number(b.timestamp||0));
    if(!ledger.length)return res.json({ok:true,state:saved.exists()?(saved.val()||{}):null});
    const recent=ledger.slice(-50),last=recent[recent.length-1]||{};
    const df=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
    const tf=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true});
    const day=Math.max(1,Math.min(7,Number(last.day)||1));
    const state={currentDay:day>=7?1:day+1,lastCheckinDate:last.timestamp?df.format(new Date(Number(last.timestamp))):null,lastCheckinTime:Number(last.timestamp)||0,totalEarned:recent.reduce((s,r)=>s+(Number(r.amount)||0),0),checkedDays:day>=7?[]:Array.from({length:day},(_,i)=>i+1),checkinHistory:recent.slice().reverse().map(r=>({date:r.timestamp?df.format(new Date(Number(r.timestamp))):'--',time:r.time_us|| (r.timestamp?tf.format(new Date(Number(r.timestamp))):'--'),amount:Number(r.amount)||0,count:Number(r.day)||0}))};
    await db.ref(`users/${uid}/dailyCheckinState`).set(state);return res.json({ok:true,state});
  }catch(e){console.error('[daily-state GET]',e.message);return res.status(500).json({ok:false,error:'daily-state-read-failed'});}
});
app.post('/api/user/daily-state',async(req,res)=>{
  try{
    const uid=String(req.body&&req.body.uid||'').trim(),s=req.body&&req.body.state;
    if(!isSafeUid(uid)||!s||typeof s!=='object'||Array.isArray(s))return res.status(400).json({ok:false,error:'invalid-daily-state'});if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const state={currentDay:Math.max(1,Math.min(7,Math.floor(Number(s.currentDay)||1))),lastCheckinDate:s.lastCheckinDate?String(s.lastCheckinDate).slice(0,32):null,lastCheckinTime:Number(s.lastCheckinTime)||0,totalEarned:Number(s.totalEarned)||0,checkedDays:Array.isArray(s.checkedDays)?s.checkedDays.map(Number).filter(n=>Number.isInteger(n)&&n>=1&&n<=7):[],checkinHistory:Array.isArray(s.checkinHistory)?s.checkinHistory.slice(0,50).map(r=>({date:String(r.date||'').slice(0,32),time:String(r.time||'').slice(0,48),amount:Number(r.amount)||0,count:Math.max(0,Math.min(7,Number(r.count)||0))})):[]};
    const stateRef=db.ref(`users/${uid}/dailyCheckinState`);
    await stateRef.transaction(current=>{
      if(!current)return state;
      const currentTime=Number(current.lastCheckinTime)||0,incomingTime=Number(state.lastCheckinTime)||0;
      const latest=Object.assign({},incomingTime>=currentTime?state:current);
      const mergedRows=new Map();
      [...(Array.isArray(current.checkinHistory)?current.checkinHistory:[]),...state.checkinHistory].forEach(row=>{
        if(!row)return;
        mergedRows.set([row.date||'',row.time||'',row.count||'',row.amount||''].join('|'),row);
      });
      latest.checkinHistory=Array.from(mergedRows.values()).sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))||String(b.time||'').localeCompare(String(a.time||''))).slice(0,50);
      latest.totalEarned=Math.max(Number(current.totalEarned)||0,Number(state.totalEarned)||0);
      return latest;
    });
    return res.json({ok:true});
  }catch(e){console.error('[daily-state POST]',e.message);return res.status(500).json({ok:false,error:'daily-state-save-failed'});}
});
app.get('/api/user/lucky-history',async(req,res)=>{
  try{
    const uid=String(req.query.uid||'').trim();if(!isSafeUid(uid))return res.status(400).json({ok:false,error:'invalid-uid'});if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const [rs,cs]=await Promise.all([db.ref(`users/${uid}/luckyWheelRecords`).once('value'),db.ref(`users/${uid}/rouletteSpinConsumed`).once('value')]);
    const list=Object.values(rs.val()||{}).sort((a,b)=>Number(b.timestamp||0)-Number(a.timestamp||0));
    return res.json({ok:true,list,consumedMarker:String(cs.val()||'')});
  }catch(e){console.error('[lucky-history GET]',e.message);return res.status(500).json({ok:false,error:'lucky-history-read-failed'});}
});
app.post('/api/user/lucky-history',async(req,res)=>{
  try{
    const uid=String(req.body&&req.body.uid||'').trim();if(!isSafeUid(uid))return res.status(400).json({ok:false,error:'invalid-uid'});if(!db)return res.status(503).json({ok:false,error:'firebase-unavailable'});
    const up={},item=req.body&&req.body.item;
    if(item&&typeof item==='object'){const suppliedId=String(item.id||'');const id=/^[a-zA-Z0-9_-]{8,80}$/.test(suppliedId)?suppliedId:crypto.randomUUID();up[`users/${uid}/luckyWheelRecords/${id}`]={id,time:String(item.time||'').slice(0,80),label:String(item.label||'').slice(0,80),amount:Number(item.amount)||0,type:String(item.type||'').slice(0,32),timestamp:Number(item.timestamp)||now()};}
    if(req.body&&req.body.consumedMarker!==undefined)up[`users/${uid}/rouletteSpinConsumed`]=String(req.body.consumedMarker||'').slice(0,80);
    if(!Object.keys(up).length)return res.status(400).json({ok:false,error:'no-lucky-state'});await db.ref().update(up);return res.json({ok:true});
  }catch(e){console.error('[lucky-history POST]',e.message);return res.status(500).json({ok:false,error:'lucky-history-save-failed'});}
});


app.listen(PORT, () => { console.log('🚀 Server running on', PORT); });
