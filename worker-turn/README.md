# worker-turn: cấp TURN Cloudflare cho NEON FANG: SWARM

Worker này nhận `GET /ice` từ trang game, kiểm tra Firebase ID token (project `neon-fang`),
rồi gọi Cloudflare Realtime TURN để tạo thông tin đăng nhập TURN ngắn hạn và trả `{ iceServers, ttl }`.

Khóa TURN không nằm trong repo. Worker đọc 2 secret:

- `TURN_KEY_ID`
- `TURN_KEY_API_TOKEN`

## Các bước deploy

1. Trên dashboard Cloudflare, vào phần Realtime và tạo một TURN key. Ghi lại TURN Key ID và API token của key đó.
2. Cài và đăng nhập:

```
cd worker-turn
npm install
npx wrangler login
```

3. Nhập 2 secret (wrangler sẽ hỏi giá trị, dán vào):

```
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

4. Deploy:

```
npx wrangler deploy
```

Lệnh in ra địa chỉ dạng `https://neon-fang-turn.<tên-tài-khoản>.workers.dev`.

5. Mở `index.html`, điền hằng `TURN_ENDPOINT` bằng địa chỉ đó thêm `/ice`, rồi commit và push.

## Kiểm tra nhanh

```
curl -i -H "Origin: https://nguyenngogia15-coder.github.io" https://neon-fang-turn.<tên-tài-khoản>.workers.dev/ice
```

Không có token phải trả `401`. Origin khác phải trả `403`.

## Ghi chú

- `ALLOWED_ORIGIN` và `FIREBASE_PROJECT_ID` nằm trong `[vars]` của `wrangler.toml` (không phải bí mật).
- `ttl` của thông tin TURN là 7200 giây (tự đặt, sửa ở `TURN_TTL_S` trong `src/index.js`).
- Có thể nhập 2 secret trên dashboard (phần biến và secret của Worker `neon-fang-turn`) thay cho lệnh ở bước 3.
