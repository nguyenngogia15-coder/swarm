// Cloudflare Worker: cấp thông tin TURN (Cloudflare Realtime TURN) cho game NEON FANG: SWARM.
// Khóa TURN KHÔNG nằm trong code: TURN_KEY_ID và TURN_KEY_API_TOKEN là Worker secrets.
// Chặn chi phí: trước khi cấp TURN, Worker đọc tổng egress TURN của tài khoản trong tháng (UTC) qua
// GraphQL Analytics (dataset callsTurnUsageAdaptiveGroups). CF_ACCOUNT_ID và CF_ANALYTICS_TOKEN cũng là secrets.
// Chỉ tài khoản được mời mới nhận TURN: ALLOWED_EMAILS (secret, các email cách nhau bằng dấu phẩy).
import { createRemoteJWKSet, jwtVerify } from 'jose';

const DEFAULT_PROJECT_ID = 'neon-fang';
const DEFAULT_ALLOWED_ORIGIN = 'https://nguyenngogia15-coder.github.io';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const TURN_TTL_S = 7200; // [TỰ ĐẶT] thông tin TURN dùng được 2 giờ
const PREFLIGHT_MAX_AGE_S = 86400; // [TỰ ĐẶT] trình duyệt nhớ kết quả preflight 1 ngày
const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const DEFAULT_USAGE_LIMIT_GB = 900; // [TỰ ĐẶT] ngưỡng ngừng cấp TURN; mức miễn phí của Cloudflare là 1.000 GB/tháng
const BYTES_PER_GB = 1e9; // [TỰ ĐẶT] 1 GB = 10^9 byte (tài liệu không nói rõ; đơn vị nhỏ hơn nên chặn sớm hơn)
const USAGE_CACHE_MS = 5 * 60 * 1000; // [TỰ ĐẶT] nhớ số GB đọc được trong 5 phút
const USAGE_ERROR_RETRY_MS = 60 * 1000; // [TỰ ĐẶT] đọc lỗi thì 1 phút sau mới hỏi lại
const USAGE_TIMEOUT_MS = 5000; // [TỰ ĐẶT] chờ API analytics tối đa 5 giây

const USAGE_QUERY = `query TurnMonthEgress($accountTag: string!, $start: Date, $end: Date) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      callsTurnUsageAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: 1) {
        sum { egressBytes }
      }
    }
  }
}`;

// Ngày đầu tháng và hôm nay theo UTC, dạng YYYY-MM-DD.
export function monthRangeUtc(nowMs) {
  const d = new Date(nowMs);
  const iso = d.toISOString().slice(0, 10);
  return { start: iso.slice(0, 8) + '01', end: iso };
}

// Đọc tổng egress TURN (byte) của tài khoản từ đầu tháng. Lỗi thì ném ra.
export async function fetchMonthEgressBytes(env, fetchImpl, nowMs) {
  const { start, end } = monthRangeUtc(nowMs);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), USAGE_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(GRAPHQL_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: USAGE_QUERY, variables: { accountTag: env.CF_ACCOUNT_ID, start, end } }),
      signal: ctrl.signal
    });
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error('analytics HTTP ' + res.status);
  const body = await res.json();
  if (body && Array.isArray(body.errors) && body.errors.length) throw new Error('analytics: ' + body.errors.map(e => e && e.message).join('; '));
  const accounts = body && body.data && body.data.viewer && body.data.viewer.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new Error('analytics: account not found');
  const groups = accounts[0].callsTurnUsageAdaptiveGroups;
  if (!Array.isArray(groups)) throw new Error('analytics: bad response');
  // Chưa có lưu lượng nào trong tháng thì danh sách rỗng
  let total = 0;
  for (const g of groups) {
    const v = g && g.sum && g.sum.egressBytes;
    if (typeof v !== 'number' || !isFinite(v) || v < 0) throw new Error('analytics: bad egressBytes');
    total += v;
  }
  return total;
}

const googleJwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));

// Xác minh Firebase ID token: chữ ký theo khóa công khai securetoken của Google, aud, iss, exp, sub.
export async function verifyFirebaseIdToken(token, projectId, keySet = googleJwks) {
  const { payload } = await jwtVerify(token, keySet, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'sub']
  });
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('missing sub');
  if (typeof payload.auth_time === 'number' && payload.auth_time > Math.floor(Date.now() / 1000)) throw new Error('auth_time in future');
  return payload;
}

// Danh sách email được mời, so sánh chữ thường. Không cấu hình = không ai được.
export function parseAllowedEmails(raw) {
  return new Set(String(raw || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean));
}
export function isInvited(payload, allowed) {
  return payload && payload.email_verified === true && typeof payload.email === 'string' && allowed.has(payload.email.trim().toLowerCase());
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization',
    'Access-Control-Max-Age': String(PREFLIGHT_MAX_AGE_S),
    'Vary': 'Origin'
  };
}

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
}

export function makeHandler({ keySet = googleJwks, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  // Bộ nhớ đệm mức dùng, sống theo từng isolate của Worker
  let usage = { at: -Infinity, ok: false, bytes: 0, month: '' };

  // true = còn dưới ngưỡng, được cấp TURN. Đọc lỗi thì CHẶN (không cấp) để không phát sinh tiền.
  async function underLimit(env) {
    const t = now();
    const month = monthRangeUtc(t).start;
    const ttl = usage.ok ? USAGE_CACHE_MS : USAGE_ERROR_RETRY_MS;
    if (usage.month !== month || t - usage.at >= ttl) {
      try {
        const bytes = await fetchMonthEgressBytes(env, fetchImpl, t);
        usage = { at: t, ok: true, bytes, month };
      } catch (e) {
        console.error('[turn] không đọc được mức dùng TURN, tạm ngừng cấp:', e && e.message);
        usage = { at: t, ok: false, bytes: 0, month };
      }
    }
    if (!usage.ok) return { allowed: false, reason: 'usage unavailable' };
    const limitGb = Number(env.USAGE_LIMIT_GB) > 0 ? Number(env.USAGE_LIMIT_GB) : DEFAULT_USAGE_LIMIT_GB;
    if (usage.bytes >= limitGb * BYTES_PER_GB) {
      console.warn(`[turn] đã dùng ${(usage.bytes / BYTES_PER_GB).toFixed(1)} GB >= ${limitGb} GB trong tháng, ngừng cấp TURN`);
      return { allowed: false, reason: 'monthly limit reached' };
    }
    return { allowed: true };
  }

  return async function handle(request, env) {
    const url = new URL(request.url);
    const allowed = env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN;
    const projectId = env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID;
    const origin = request.headers.get('Origin');

    if (url.pathname !== '/ice') return json({ error: 'not found' }, 404);
    // Chỉ trang game trên GitHub Pages được gọi
    if (origin !== allowed) return json({ error: 'origin not allowed' }, 403);
    const cors = corsHeaders(allowed);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { ...cors, Allow: 'GET, OPTIONS' });

    const auth = request.headers.get('Authorization') || '';
    const m = /^Bearer\s+(.+)$/.exec(auth);
    if (!m) return json({ error: 'missing token' }, 401, cors);
    let claims;
    try { claims = await verifyFirebaseIdToken(m[1].trim(), projectId, keySet); }
    catch (_) { return json({ error: 'invalid token' }, 401, cors); }

    const allowedEmails = parseAllowedEmails(env.ALLOWED_EMAILS);
    if (!allowedEmails.size) return json({ error: 'allowlist not configured' }, 503, cors);
    if (!isInvited(claims, allowedEmails)) return json({ error: 'not invited' }, 403, cors);

    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ error: 'TURN not configured' }, 500, cors);
    // Thiếu secrets đọc mức dùng thì không cấp TURN (game tự dùng STUN và Firebase)
    if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return json({ error: 'usage check not configured' }, 503, cors);
    const gate = await underLimit(env);
    if (!gate.allowed) return json({ error: 'TURN paused', reason: gate.reason }, 503, cors);
    let res;
    try {
      res = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_S })
      });
    } catch (_) { return json({ error: 'TURN upstream unreachable' }, 502, cors); }
    if (!res.ok) return json({ error: 'TURN upstream error', status: res.status }, 502, cors);
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.iceServers)) return json({ error: 'TURN upstream bad response' }, 502, cors);
    return json({ iceServers: data.iceServers, ttl: TURN_TTL_S }, 200, cors);
  };
}

const handle = makeHandler();
export default { fetch: (request, env) => handle(request, env) };
