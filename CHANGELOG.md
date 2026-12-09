# Changelog
<!-- freeqwenapi_ux_patch:created -->

<!-- freeqwenapi_ux_patch2:begin -->
## 2026-12-08 - ux patch 2 (review follow-ups)

- `POST /api/chats` nhan Stop va cho captcha toi da CAPTCHA_WAIT_NONSTREAM_MS (khong con 5 phut).
- createChatV2: guard ngay truoc khi gui POST (Stop den giua luc cho browser/tab/token truoc day de POST di ma khong huy
  duoc); disposeAbortFetch cung duoc catch goi; bo `clientAborted` khong ai doc; `result.data?.success`.
- Explicit ids: message system dung dau duoc bo qua khi so lech lich su (system prompt doi moi luot khong con gay rebuild);
  co moi `SESSION_VERIFY_EXPLICIT_HISTORY` de tat rieng quy tac gui-lai-lich-su. Phan biet gui-lai-lich-su voi chi-gui-tin-moi
  bang noi dung, khong bang so message: lich su da sua roi bi cat ngan (hoac rut ngan khong sua) nay duoc rebuild; client
  khong co assistant nao va client gui cua so cac luot gan day van di fallback.
- looseText: dong trong dau/cuoi hoac giua hai fence khong con la sua noi dung.
- Sua loi cua patch 1: comment SESSION_ASSISTANT_DELTA trong config.js co `\n` nguyen van; dong CHANGELOG cua verify-parser.
- Test: them case vao `verify-session-parent.mjs` (cached-empty, explicit + empty reply, system prompt doi, co moi) va
  `verify-ux-findings.mjs` (POST /api/chats, thu tu guard, tripwire hep hon, dem guard >= 6); khong tao file test moi.
<!-- freeqwenapi_ux_patch2:end -->

<!-- freeqwenapi_ux_patch:begin -->
## 2026-12-08 - ux patch (stream idle deadline, edited assistant text, create-chat captcha, assistant delta)

- [P1] Stream Node: `: ping` va dong trong khong con dich deadline idle (`hasSseProgress`); chi frame SSE co du lieu that
  moi dich. Upstream ngung sinh nhung van ping gio timeout + retry chat moi thay vi treo vo han. Them option
  `idleTimeoutMs` cho executeApiRequestWithNodeStreaming.
- [P1] Session: sua text assistant trong history khong con bi bo qua. Fingerprint so dang da bo format; text doi = diem
  lech tren moi duong noi session (history-prefix, conversation_id, explicit chat id): fork tu checkpoint truoc do hoac chat
  moi voi toan bo history. `SESSION_VERIFY_ASSISTANT_TEXT=false` de ve hanh vi cu.
- [P2] createChatV2 nhan {signal, captchaNotify, captchaWaitMs} va chuyen qua cac lan retry: Stop thoat cho captcha ngay,
  tab ve pool, client stream thay notice captcha. Stop cung huy chinh POST /chats/new trong tab va moi lan retry
  (forward abort vao fetch + kiem tra signal dau createChatV2 va ngay sau POST, truoc moi nhanh retry).
- Session: explicit chat id + parent id, session da biet, client gui lai lich su da sua (user hoac assistant) -> rebuild
  (`explicit_history_diverged`) thay vi fallback tin ID chi gui phan duoi; client chi gui tin moi van di fallback.
- Session: delta `[user, assistant(text), user]` (vd. client giu cau tra loi do sau khi bam Stop) khong con `bad_delta` ->
  chat moi; tiep tuc tu responseId da ghi, delta render thanh transcript co nhan. `SESSION_ASSISTANT_DELTA=false` de ve hanh vi cu.
- `verify-parser.mjs`: SKIP (exit 0) khi thieu `session/ui-full-capture.json` thay vi nem loi; thoat 1 khi parse ra cau tra loi rong hoac chi khoang trang (truoc day luon thoat 0).
- Middleware go prefix /v1 /v2 chi ap len pathname (`stripApiVersion`): `?url=https://cdn.../v2/x.png` khong con bi sua.
- AGENTS.md: 10 script verify, them `verify-ux-findings.mjs`, bien moi, gotcha #64 (i), #65-#69.
- Session: duong explicit chat id (+ parent id) co session da biet cung chap nhan delta co text assistant (truoc day mat tin user truoc cau tra loi do).
- Test: them case vao `verify-session-parent.mjs`, `verify-audit-fixes.mjs`, `verify-ux-findings.mjs` (khong tao file test moi);
  case #16 cua verify-session-parent doi sang thay doi chi-dinh-dang vi 'Hello' -> 'Hello!' nay la sua noi dung.
<!-- freeqwenapi_ux_patch:end -->
