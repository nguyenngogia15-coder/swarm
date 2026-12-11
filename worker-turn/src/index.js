// Cloudflare Worker: cấp thông tin TURN (Cloudflare Realtime TURN) cho game NEON FANG: SWARM.
// Khóa TURN KHÔNG nằm trong code: TURN_KEY_ID và TURN_KEY_API_TOKEN là Worker secrets.
import { createRemoteJWKSet, jwtVerify } from 'jose';

const DEFAULT_PROJECT_ID = 'neon-fang';
const DEFAULT_ALLOWED_ORIGIN = 'https://nguyenngogia15-coder.github.io';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const TURN_TTL_S = 7200; // [TỰ ĐẶT] thông tin TURN dùng được 2 giờ
const PREFLIGHT_MAX_AGE_S = 86400; // [TỰ ĐẶT] trình duyệt nhớ kết quả preflight 1 ngày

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

export function makeHandler({ keySet = googleJwks, fetchImpl = (...a) => fetch(...a) } = {}) {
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
    try { await verifyFirebaseIdToken(m[1].trim(), projectId, keySet); }
    catch (_) { return json({ error: 'invalid token' }, 401, cors); }

    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ error: 'TURN not configured' }, 500, cors);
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
