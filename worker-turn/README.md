# worker-turn: cấp TURN Cloudflare cho NEON FANG: SWARM

Worker này nhận `GET /ice` từ trang game, kiểm tra Firebase ID token (project `neon-fang`),
rồi gọi Cloudflare Realtime TURN để tạo thông tin đăng nhập TURN ngắn hạn và trả `{ iceServers, ttl }`.

Khóa không nằm trong repo. Worker đọc 5 secret:

- `TURN_KEY_ID`
- `TURN_KEY_API_TOKEN`
- `CF_ACCOUNT_ID`: Account ID của tài khoản Cloudflare
- `CF_ANALYTICS_TOKEN`: API token chỉ có quyền đọc Analytics
- `ALLOWED_EMAILS`: email Google được mời chơi online, cách nhau bằng dấu phẩy (không phân biệt hoa thường)

## Chỉ tài khoản được mời

Worker chỉ cấp TURN khi ID token có `email_verified` là `true` và email nằm trong `ALLOWED_EMAILS`.
Không có trong danh sách: trả `403 {"error":"not invited"}`, game báo "Tài khoản này chưa được mời chơi online".
Chưa đặt `ALLOWED_EMAILS`: không cấp TURN cho ai (`503`).

Danh sách email không ghi trong repo vì repo công khai. Đặt nó là **secret** (không dùng biến thường trên dashboard,
vì `wrangler deploy` ghi đè các biến thường bằng `[vars]` trong `wrangler.toml`):

```
npx wrangler secret put ALLOWED_EMAILS
```

Khi được hỏi giá trị, dán cả danh sách, ví dụ `ban1@gmail.com,ban2@gmail.com`. Thêm người thì chạy lại lệnh với danh sách mới đầy đủ.
Secret có hiệu lực ngay, không cần deploy lại.

Luật Firebase Realtime Database cũng phải có cùng danh sách, nếu không người lạ vẫn vào được phòng (chỉ không có TURN).

## Tự ngừng cấp TURN khi gần hết mức miễn phí

Trước mỗi lần cấp TURN, Worker đọc tổng **egress** TURN của cả tài khoản từ ngày 1 của tháng (giờ UTC) tới hôm nay,
qua GraphQL Analytics API (`https://api.cloudflare.com/client/v4/graphql`, dataset `callsTurnUsageAdaptiveGroups`,
trường `sum.egressBytes`). Cloudflare tính tiền TURN theo egress, 1.000 GB đầu mỗi tháng miễn phí.

- Từ `USAGE_LIMIT_GB` (mặc định 900, trong `wrangler.toml`) trở lên: Worker trả `503`, game tự dùng STUN và Firebase như khi chưa có TURN.
- Số đọc được nhớ 5 phút, nên một người chơi mới không làm Worker gọi API mỗi lần.
- Không đọc được (token sai, API lỗi, quá 5 giây): Worker **cũng không cấp TURN** và thử đọc lại sau 1 phút. Chọn cách này vì
  mục tiêu là không phát sinh tiền; lúc đó game vẫn chơi được qua STUN và Firebase.
- Thiếu `CF_ACCOUNT_ID` hoặc `CF_ANALYTICS_TOKEN`: Worker không cấp TURN.

Giới hạn cần biết:

- Thông tin TURN đã cấp vẫn dùng được tới hết `ttl` (tối đa 2 giờ), nên sau khi chặn vẫn có thể phát sinh thêm một ít.
- Số liệu analytics có thể trễ so với thực tế; khoảng cách 900 → 1.000 GB là phần dự phòng.
- Mức miễn phí 1.000 GB dùng chung với Realtime SFU. Worker chỉ đếm TURN.
- Tài liệu Cloudflare không nói tháng tính tiền bắt đầu lúc nào; Worker tính theo tháng dương lịch UTC.
- Xem log khi bị chặn: `npx wrangler tail` (dòng bắt đầu bằng `[turn]`).

## Các bước deploy

1. Trên dashboard Cloudflare, vào phần Realtime và tạo một TURN key. Ghi lại TURN Key ID và API token của key đó.
2. Cài và đăng nhập:

```
cd worker-turn
npm install
npx wrangler login
```

3. Tạo API token để đọc mức dùng: trên dashboard vào phần API Tokens của tài khoản, tạo **custom token** với đúng một quyền
   **Account → Account Analytics → Read**, giới hạn ở tài khoản của bạn. Không cần quyền nào khác.
   Lấy thêm **Account ID** của tài khoản trên dashboard.

4. Nhập 4 secret (wrangler sẽ hỏi giá trị, dán vào):

```
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
npx wrangler secret put CF_ACCOUNT_ID
npx wrangler secret put CF_ANALYTICS_TOKEN
```

5. Deploy:

```
npx wrangler deploy
```

Lệnh in ra địa chỉ dạng `https://neon-fang-turn.<tên-tài-khoản>.workers.dev`.

6. Mở `index.html`, điền hằng `TURN_ENDPOINT` bằng địa chỉ đó thêm `/ice`, rồi commit và push.

## Kiểm tra nhanh

```
curl -i -H "Origin: https://nguyenngogia15-coder.github.io" https://neon-fang-turn.<tên-tài-khoản>.workers.dev/ice
```

Không có token phải trả `401`. Origin khác phải trả `403`.

Kiểm tra token analytics đọc được số liệu (thay `<ACCOUNT_ID>`, `<TOKEN>` và ngày đầu tháng; chạy trên máy bạn, không dán token vào đâu khác):

```
curl -s https://api.cloudflare.com/client/v4/graphql \
  -H "Authorization: Bearer <TOKEN>" -H "Content-Type: application/json" \
  --data '{"query":"query($a: string!, $s: Date, $e: Date){viewer{accounts(filter:{accountTag:$a}){callsTurnUsageAdaptiveGroups(filter:{date_geq:$s,date_leq:$e},limit:1){sum{egressBytes}}}}}","variables":{"a":"<ACCOUNT_ID>","s":"2026-12-01","e":"2026-12-31"}}'
```

Kết quả đúng có `"errors":null` và số `egressBytes` (hoặc danh sách rỗng nếu tháng này chưa dùng TURN).
Nếu có `errors` thì Worker cũng sẽ không cấp TURN; xem nội dung lỗi để sửa quyền token hoặc Account ID.

## Ghi chú

- `ALLOWED_ORIGIN` và `FIREBASE_PROJECT_ID` nằm trong `[vars]` của `wrangler.toml` (không phải bí mật).
- `ttl` của thông tin TURN là 7200 giây (tự đặt, sửa ở `TURN_TTL_S` trong `src/index.js`).
- Có thể nhập các secret trên dashboard (phần biến và secret của Worker `neon-fang-turn`) thay cho lệnh ở bước 4.
- Đổi ngưỡng: sửa `USAGE_LIMIT_GB` trong `wrangler.toml` rồi `npx wrangler deploy`.
