// 麻將計分 LINE 版：Bot webhook + LIFF API
//
// 路由（本機是 http://localhost:8000/...，Supabase 上是 .../functions/v1/mj/...）：
//   POST webhook          ← LINE Messaging API webhook
//   GET  api/room?code=   ← LIFF 讀取房間資料
//   GET  api/analysis?code=&player=  ← 個人分析
//   POST api/game         ← 管理員記一場
//   POST api/game/delete  ← 管理員刪一場
//   POST api/game/date    ← 管理員改某場的日期
//   POST api/game/split   ← 管理員把一場拆成兩桌
//   POST api/expense      ← 管理員記一筆額外消費（例如飲料錢）
//   POST api/expense/delete ← 管理員刪一筆額外消費
//   POST api/player       ← 管理員加玩家
//   POST api/claim        ← 玩家認領自己的名字
//
// 環境變數：
//   STORE=file（預設，存在 DATA_FILE，預設 ./data.json）或 supabase
//   LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN  (Messaging API channel)
//   LINE_LOGIN_CHANNEL_ID                           (LIFF 所在的 LINE Login channel)
//   LIFF_ID
//   PORT（本機執行時的埠號，預設 8000）
//   DEV_FAKE_LOGIN=1（僅本機測試：API 接受 "dev:<userId>" 當作登入，正式環境不要開）
// 沒設定 LINE_CHANNEL_ACCESS_TOKEN 時，Bot 要送的訊息只會印在 console，方便本機測試。

import {
  type Analysis, computeScopedAnalysis, computeStandings, cumulativeSeries, formatGameLine, houseLedger, makeRoomCode,
  monthLabel, monthOf, parseMonthArg, parseExpenseText, parseScoreText, signed, type Game, type Player, type Score, type Standing, standingsByMonth, validateEntries, validateSplit,
} from "./logic.ts";
import { checkExpense, isRoomAdmin, makeStore, parsePlayedAt, type Room, UserError } from "./store.ts";

const env = (k: string) => Deno.env.get(k) ?? "";
const store = await makeStore();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function cleanNames(names: string[]) {
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))]
    .filter((n) => n.length <= 20 && !/[0-9０-９+\-＋－]/.test(n));
}

// ───────────────────────── LINE API ─────────────────────────

type Message = Record<string, unknown>;

async function lineCall(path: string, body: unknown) {
  const token = env("LINE_CHANNEL_ACCESS_TOKEN");
  if (!token) {
    console.log(`[LINE ${path}]`, JSON.stringify(body));
    return;
  }
  const res = await fetch(`https://api.line.me/v2/bot/message/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) console.error(`LINE ${path} failed`, res.status, await res.text());
}

// 快速回覆按鈕：出現在輸入框上方，點了就會用使用者的名義送出指令（群組也能用）
const QUICK_COMMANDS = ["/選單", "/戰績", "/最近", "/分析", "/記分頁", "/撤銷", "/說明"];
const quickReply = {
  items: QUICK_COMMANDS.map((cmd) => ({
    type: "action",
    action: { type: "message", label: cmd.slice(1), text: cmd },
  })),
};

const reply = (replyToken: string, messages: Message[], withQuickReply = true) => {
  const msgs = messages.slice(0, 5);
  // 只掛在最後一則訊息上（LINE 只看最後一則的 quickReply）
  if (msgs.length && withQuickReply) msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], quickReply };
  return lineCall("reply", { replyToken, messages: msgs });
};
async function lineGet(path: string) {
  const token = env("LINE_CHANNEL_ACCESS_TOKEN");
  if (!token) return null;
  const res = await fetch(`https://api.line.me/v2/bot/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.ok ? await res.json() : null;
}

/** 群組成員的 LINE 顯示名稱；拿不到就用認領的玩家名字 */
async function displayName(groupId: string | null, roomId: string, lineUserId: string) {
  if (groupId) {
    const p = await lineGet(`group/${groupId}/member/${lineUserId}`).catch(() => null);
    if (p?.displayName) return p.displayName as string;
  }
  const claimed = (await store.playersOf(roomId)).find((pl) => pl.line_user_id === lineUserId);
  return claimed?.name ?? "（未知成員）";
}

const push = (to: string, messages: Message[]) =>
  lineCall("push", { to, messages: messages.slice(0, 5) });

const text = (t: string): Message => ({ type: "text", text: t.slice(0, 4900) });

export async function signBody(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

async function verifyIdToken(req: Request): Promise<{ userId: string }> {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "缺少登入資訊");
  if (env("DEV_FAKE_LOGIN") === "1" && token.startsWith("dev:")) return { userId: token.slice(4) };
  const res = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: token, client_id: env("LINE_LOGIN_CHANNEL_ID") }),
  });
  if (!res.ok) {
    // 常見：IdToken expired.（過期）、Invalid IdToken Audience.（LINE_LOGIN_CHANNEL_ID 設錯）
    const detail = await res.json().catch(() => ({}));
    const reason = String(detail.error_description ?? detail.error ?? res.status);
    console.error("LINE id_token verify failed:", reason);
    if (/expired/i.test(reason)) throw new HttpError(401, "登入已過期，請關掉頁面重新開啟");
    if (/audience/i.test(reason)) throw new HttpError(401, "LINE Login Channel ID 設定不符，請檢查 LINE_LOGIN_CHANNEL_ID");
    throw new HttpError(401, `LINE 登入驗證失敗：${reason}`);
  }
  const info = await res.json();
  return { userId: info.sub };
}

const liffUrl = (room: Room, tab?: string) =>
  `https://liff.line.me/${env("LIFF_ID") || "2011866186-iudTebek"}?room=${room.code}${tab ? `&tab=${tab}` : ""}`;

// ───────────────────────── 訊息樣式 ─────────────────────────

/** scope 是 "YYYY-MM" 或 "all"；months 是有對局的月份，用來做切換按鈕 */
function standingsFlex(room: Room, list: Standing[], scope: string, months: string[], current: string): Message {
  const title = scope === "all" ? "全部戰績" : `${monthLabel(scope, current)}戰績`;
  const btn = (label: string, arg: string) => ({
    type: "button", style: "secondary", height: "sm", flex: 1,
    action: { type: "message", label, text: arg ? `/戰績 ${arg}` : "/戰績" },
  });
  const monthBtn = (m: string, label: string) => btn(label, m === current ? "" : m);
  const short = (m: string) => m.slice(0, 4) === current.slice(0, 4) ? `${Number(m.slice(5))}月` : `${m.slice(2, 4)}/${Number(m.slice(5))}`;
  const keys = [...new Set([current, ...months])].sort();
  const prev = keys.filter((m) => m < scope).at(-1);
  const next = keys.find((m) => m > scope);
  const nav = scope === "all" ? [monthBtn(current, "本月")] : [
    ...(prev ? [monthBtn(prev, `‹ ${short(prev)}`)] : []),
    btn("全部", "全部"),
    ...(next ? [monthBtn(next, `${short(next)} ›`)] : []),
  ];
  const rows = list.filter((s) => s.games > 0).slice(0, 12).map((s, i) => ({
    type: "box", layout: "horizontal", spacing: "sm",
    contents: [
      { type: "text", text: `${i + 1}`, size: "sm", color: "#999999", flex: 1 },
      { type: "text", text: s.name, size: "sm", flex: 4, weight: i === 0 ? "bold" : "regular" },
      { type: "text", text: `${s.games}場 ${Math.round(s.winRate * 100)}%`, size: "xs", color: "#888888", flex: 4, align: "end", gravity: "center" },
      { type: "text", text: signed(s.total), size: "sm", flex: 3, align: "end",
        color: s.total > 0 ? "#C0392B" : s.total < 0 ? "#2E7D32" : "#555555", weight: "bold" },
    ],
  }));
  return {
    type: "flex",
    altText: `${room.name}｜${title}`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", spacing: "md",
        contents: [
          { type: "text", text: room.name, weight: "bold", size: "lg" },
          { type: "text", text: title, size: "xs", color: "#888888" },
          { type: "separator" },
          ...(rows.length ? rows : [{ type: "text", text: scope === "all" ? "還沒有任何對局" : "這個月還沒有對局", size: "sm", color: "#888888" }]),
        ],
      },
      footer: {
        type: "box", layout: "vertical", spacing: "sm",
        contents: [{ type: "box", layout: "horizontal", spacing: "sm", contents: nav }, {
          type: "button", style: "primary", color: "#1F2937", height: "sm",
          action: { type: "uri", label: "開啟記分頁", uri: liffUrl(room) },
        }],
      },
    },
  };
}

/** 群組裡的按鈕選單：上面兩排開記分頁的分頁，下面一排直接送出指令 */
function menuFlex(room: Room, houseName = ""): Message {
  const tile = (emoji: string, label: string, action: Record<string, string>) => ({
    type: "box", layout: "vertical", flex: 1, spacing: "xs",
    backgroundColor: "#F4F1EA", cornerRadius: "12px", paddingTop: "12px", paddingBottom: "10px",
    action,
    contents: [
      { type: "text", text: emoji, size: "xl", align: "center" },
      { type: "text", text: label, size: "sm", align: "center", color: "#1D2B24", weight: "bold" },
    ],
  });
  const page = (emoji: string, label: string, tab: string) =>
    tile(emoji, label, { type: "uri", label, uri: liffUrl(room, tab) });
  const row = (contents: unknown[]) => ({ type: "box", layout: "horizontal", spacing: "sm", contents });
  const cmd = (label: string, t: string) => ({
    type: "button", style: "secondary", height: "sm", flex: 1,
    action: { type: "message", label, text: t },
  });
  return {
    type: "flex",
    altText: `${room.name}｜選單`,
    contents: {
      type: "bubble",
      header: {
        type: "box", layout: "vertical", backgroundColor: "#1F5C46", paddingAll: "14px",
        contents: [
          { type: "text", text: `🀄 ${room.name}`, color: "#F4F1EA", weight: "bold", size: "md" },
          { type: "text", text: "點一下直接開啟", color: "#F4F1EAAA", size: "xs" },
        ],
      },
      body: {
        type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px",
        contents: [
          row([page("📝", "記分", "record"), page("🏆", "排行", "rank"), page("📊", "分析", "analysis")]),
          row([page("📈", "走勢", "trend"), page("📜", "紀錄", "history"), page("🧾", houseName ? `${houseName}的消費`.slice(0, 6) : "額外消費", "expense")]),
          { type: "separator", margin: "md" },
          { type: "box", layout: "horizontal", spacing: "sm", margin: "md",
            contents: [cmd("戰績", "/戰績"), cmd("最近", "/最近"), cmd("本月帳", "/消費")] },
        ],
      },
    },
  };
}

const pct = (r: number) => `${Math.round(r * 100)}%`;
/** 夥伴、剋星這類「挑一個代表」的統計，至少要同桌幾場才列出 */
const MIN_PAIR_GAMES = 3;

function analysisText(a: Analysis, room: Room, scopeLabel: string) {
  if (!a.games) {
    return scopeLabel === "全部" ? `${a.name} 還沒有任何對局。` : `${a.name} ${scopeLabel}還沒有對局。\n看全部請輸入：/分析 ${a.name} 全部`;
  }
  const pairs = a.partners.filter((p) => p.games >= MIN_PAIR_GAMES);
  const rivals = a.rivals.filter((p) => p.games >= MIN_PAIR_GAMES);
  const streak = a.streak > 0 ? `連勝 ${a.streak} 場 🔥` : a.streak < 0 ? `連敗 ${-a.streak} 場` : "—";
  const lines = [
    `📊 ${a.name} 的分析（${scopeLabel}・${a.games} 場）`,
    `勝率 ${pct(a.winRate)}｜場均 ${signed(a.avg)}｜累計 ${signed(a.total)}`,
    `近 ${a.last10Games} 場場均 ${signed(a.last10Avg)}｜目前 ${streak}`,
  ];
  if (pairs.length) {
    const b = pairs[0];
    lines.push(`🤝 最順的同桌：${b.name}（${b.games} 場，勝率 ${pct(b.winRate)}，場均 ${signed(b.avg)}）`);
  }
  if (rivals.length) {
    const top = rivals[0], low = rivals[rivals.length - 1];
    if (low.avgDiff < 0) lines.push(`😈 剋星：${low.name}（同桌 ${low.games} 場，平均輸他 ${-low.avgDiff}）`);
    if (top.avgDiff > 0 && top !== low) lines.push(`💰 提款機：${top.name}（同桌 ${top.games} 場，平均贏他 ${top.avgDiff}）`);
  }
  if (!pairs.length) lines.push(`（同桌滿 ${MIN_PAIR_GAMES} 場才會分析夥伴和對手）`);
  lines.push("", `完整分析：記分頁 → 分析\n${liffUrl(room)}`);
  return lines.join("\n");
}

/** 台灣時間的 M/D */
function mdTaipei(iso: string) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600e3);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

function gameResultText(room: Room, entries: { name: string; points: number }[], gameNo: number, playedAt?: string) {
  // 補記以前的牌局時，標上日期
  const date = playedAt && mdTaipei(playedAt) !== mdTaipei(new Date().toISOString()) ? `（${mdTaipei(playedAt)}）` : "";
  return `🀄 ${room.name}｜第 ${gameNo} 場${date}\n${formatGameLine(entries)}`;
}

const HELP = [
  "🀄 麻將計分小幫手",
  "",
  "/開房 房間名稱　把這個群組設成計分房（建房的人是管理員）",
  "/加人 小明 阿華 老王　加入玩家",
  "/記 小明+100 阿華-30 老王-70　記一場（總和要是 0）",
  "/戰績　看這個月的排行榜",
  "/戰績 12月　看某個月（也可以打「上個月」「全部」）",
  "/最近　看最近 5 場",
  "/分析 名字　某人這個月的勝率、最順的同桌、剋星（不打名字＝看自己）",
  "/分析 名字 全部　看全部；也可以打「12月」「上個月」",
  "/撤銷　刪掉最後一場（管理員）",
  "/刪房　刪除這個房間和所有紀錄（管理員）",
  "/設台費 名字　把場主設備錢之類的帳戶排除在分析外（管理員）",
  "/消費 飲料 300　記一筆額外消費，不算進輸贏（管理員）",
  "/消費　看這個月的台費收入、消費和結餘（/消費 12月 看某個月）",
  "/設管理員 @某人　把他設成管理員（管理員）",
  "/移除管理員 @某人　取消他的管理員（管理員）",
  "/管理員　看目前有哪些管理員",
  "/選單　叫出按鈕選單，點了直接開啟各個頁面",
  "/記分頁　開啟記分頁面",
  "",
  "＊輸入框上方的按鈕點了就會送出指令",
  "＊加人、記分、撤銷、刪房、設管理員只有管理員能操作",
  "＊分數只作為遊戲紀錄，不具任何金錢價值",
].join("\n");

/** 這個月的台費收入、額外消費、結餘，加上最近幾筆消費 */
async function expenseSummary(room: Room, head = "", month = monthOf(new Date().toISOString())) {
  const [players, { games, scores }, expenses] = await Promise.all([
    store.playersOf(room.id), store.gamesOf(room.id), store.expensesOf(room.id),
  ]);
  const row = houseLedger(players, games, scores, expenses).find((m) => m.month === month);
  const houseName = players.filter((p) => p.is_house).map((p) => p.name).join("、");
  const recent = expenses.filter((e) => monthOf(e.spent_at) === month).slice(0, 5)
    .map((e) => `・${mdTaipei(e.spent_at)} ${e.item} ${e.amount}`);
  const lines: string[] = [];
  if (head) lines.push(head);
  lines.push(`🧾 ${room.name}｜${monthLabel(month, monthOf(new Date().toISOString()))}${houseName ? `（${houseName}）` : ""}`);
  if (houseName) lines.push(`台費收入 ${signed(row?.income ?? 0)}（${row?.games ?? 0} 場）`);
  lines.push(`額外消費 -${row?.expense ?? 0}`);
  if (houseName) lines.push(`結餘 ${signed(row?.net ?? 0)}`);
  lines.push("", recent.length ? `最近的消費：\n${recent.join("\n")}` : "這個月份沒有消費紀錄");
  lines.push("", `明細：記分頁 → 紀錄\n${liffUrl(room)}`);
  return lines.join("\n");
}

// ───────────────────────── Webhook ─────────────────────────

/** 從 @標記 或「已認領的玩家名字」找出要操作的 LINE 使用者 */
// deno-lint-ignore no-explicit-any
async function resolveTargets(ev: any, room: Room): Promise<string[]> {
  // deno-lint-ignore no-explicit-any
  const mentioned = ((ev.message?.mention?.mentionees ?? []) as any[])
    .filter((m) => m.type !== "all" && m.userId && !m.isSelf)
    .map((m) => m.userId as string);
  if (mentioned.length) return [...new Set(mentioned)];
  const names = String(ev.message?.text ?? "").split(/\s+/).slice(1).map((n) => n.replace(/^@/, "")).filter(Boolean);
  const players = await store.playersOf(room.id);
  return [...new Set(names.map((n) => players.find((p) => p.name === n)?.line_user_id).filter((x): x is string => !!x))];
}

// deno-lint-ignore no-explicit-any
async function handleEvent(ev: any) {
  const src = ev.source ?? {};
  const groupId: string | undefined = src.groupId ?? src.roomId;
  const userId: string | undefined = src.userId;

  if (ev.type === "join") return void await reply(ev.replyToken, [text(HELP)]);
  if (ev.type === "leave" && groupId) return void await store.unlinkGroup(groupId);
  if (ev.type !== "message" || ev.message?.type !== "text") return;

  const raw: string = ev.message.text.trim();
  if (!raw.startsWith("/")) return; // 不是指令就不回，避免洗版
  const [cmd, ...rest] = raw.split(/\s+/);
  const args = rest.join(" ");
  const r = (msgs: Message[]) => reply(ev.replyToken, msgs);

  try {
    if (cmd === "/說明" || cmd === "/help") return void await r([text(HELP)]);

    if (!groupId) {
      return void await r([text("請把我加進牌友的 LINE 群組，再在群組裡輸入「/開房 房間名稱」開始使用。")]);
    }

    const room = await store.roomByGroup(groupId);
    const isAdmin = !!room && await isRoomAdmin(store, room, userId);

    if (cmd === "/開房") {
      if (room) return void await r([text(`這個群組已經有房間「${room.name}」了。\n記分頁：${liffUrl(room)}`)]);
      if (!userId) return void await r([text("讀不到你的 LINE 身分，請先把我加為好友再試一次。")]);
      const created = await store.createRoom({
        code: makeRoomCode(), name: args.slice(0, 30) || "麻將房",
        line_group_id: groupId, admin_line_user_id: userId,
      });
      return void await r([text(
        `✅ 已建立房間「${created.name}」，你是管理員。\n\n下一步：/加人 小明 阿華 老王 阿美\n記分頁：${liffUrl(created)}`,
      )]);
    }

    if (!room) return void await r([text("這個群組還沒有房間，請輸入「/開房 房間名稱」。")]);

    switch (cmd) {
      case "/記分頁":
        return void await r([text(`📋 ${room.name} 記分頁：\n${liffUrl(room)}`)]);

      case "/選單":
        return void await r([menuFlex(room, (await store.playersOf(room.id)).filter((p) => p.is_house).map((p) => p.name)[0])]);

      case "/戰績":
      case "/排行": {
        const current = monthOf(new Date().toISOString());
        const scope = parseMonthArg(args, current);
        if (!scope) return void await r([text("用法：/戰績（本月）、/戰績 12月、/戰績 2026/12、/戰績 上個月、/戰績 全部")]);
        const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
        const byMonth = standingsByMonth(players, games, scores);
        const list = scope === "all" ? computeStandings(players, scores) : byMonth[scope] ?? [];
        return void await r([standingsFlex(room, list, scope, Object.keys(byMonth), current)]);
      }

      case "/管理員": {
        const ids = [room.admin_line_user_id, ...(await store.adminsOf(room.id))];
        const names = await Promise.all(ids.map((id) => displayName(room.line_group_id, room.id, id)));
        return void await r([text(`👑 ${room.name} 的管理員\n${names.map((n, i) => `${i === 0 ? "房主" : "管理員"}：${n}`).join("\n")}`)]);
      }

      case "/分析": {
        const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
        // 最後一段可以是月份（名字不能有數字，不會混淆；名字剛好叫「全部」之類時以名字優先）
        const current = monthOf(new Date().toISOString());
        const words = args.replace(/^@/, "").trim().split(/\s+/).filter(Boolean);
        const tail = words.at(-1) ?? "";
        const tailScope = tail && !(words.length === 1 && players.some((p) => p.name === tail)) ? parseMonthArg(tail, current) : null;
        const scope = tailScope ?? current;
        const name = (tailScope ? words.slice(0, -1) : words).join(" ");
        const target = name
          ? players.find((p) => p.name === name)
          : players.find((p) => p.line_user_id && p.line_user_id === userId);
        if (!target) {
          return void await r([text(name
            ? `找不到玩家「${name}」。目前玩家：${players.map((p) => p.name).join("、")}`
            : `用法：/分析 名字（本月）、/分析 名字 12月、/分析 名字 全部\n或先到記分頁「認領」自己的名字，之後打 /分析 就會看自己的。`)]);
        }
        if (target.is_house) return void await r([text(`「${target.name}」是台費帳戶，不列入分析。`)]);
        return void await r([text(analysisText(
          computeScopedAnalysis(target.id, players, games, scores, scope)!, room, scope === "all" ? "全部" : monthLabel(scope, current),
        ))]);
      }

      case "/消費": {
        // 「12月」「2026/12」「上個月」是看帳；單純數字（/消費 300）仍然是記一筆
        const viewMonth = /月|^\d{4}[-/.]\d{1,2}$/.test(args.trim()) ? parseMonthArg(args, monthOf(new Date().toISOString())) : null;
        if (viewMonth) return void await r([text(await expenseSummary(room, "", viewMonth))]);
        if (args.trim() && !isAdmin) return void await r([text("只有管理員可以記消費。輸入 /消費 可以看這個月的帳。")]);
        if (args.trim()) {
          const parsed = parseExpenseText(args);
          if (!parsed) return void await r([text("用法：/消費 飲料 300（品項 金額）")]);
          const { item, amount } = checkExpense(parsed.item, parsed.amount);
          await store.addExpense(room.id, userId!, item, amount);
        }
        return void await r([text(await expenseSummary(room, args.trim() ? "🧾 已記錄。" : ""))]);
      }

      case "/最近": {
        const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
        if (!games.length) return void await r([text("還沒有任何對局。")]);
        const names = new Map(players.map((p) => [p.id, p.name]));
        const lines = games.slice(-5).map((g, i, arr) => {
          const no = games.length - arr.length + i + 1;
          const es = scores.filter((s) => s.game_id === g.id)
            .map((s) => ({ name: names.get(s.player_id) ?? "?", points: s.points }));
          return `#${no} ${formatGameLine(es)}`;
        });
        return void await r([text(`🀄 ${room.name}｜最近 ${lines.length} 場\n${lines.join("\n")}`)]);
      }
    }

    if (["/加人", "/記", "/撤銷", "/刪房", "/設管理員", "/移除管理員", "/設台費", "/取消台費"].includes(cmd) && !isAdmin) {
      return void await r([text("只有管理員可以操作這個指令。")]);
    }

    switch (cmd) {
      case "/加人": {
        const names = cleanNames(args.split(/[\s,，、]+/));
        if (!names.length) return void await r([text("用法：/加人 小明 阿華 老王（名字不能有數字或 +、-）")]);
        const added = await store.insertPlayers(room.id, names);
        const all = (await store.playersOf(room.id)).map((p) => p.name);
        return void await r([text(
          (added.length ? `✅ 已加入：${added.join("、")}` : "沒有新加入的玩家（名字已存在）") +
            `\n目前玩家：${all.join("、")}`,
        )]);
      }

      case "/記": {
        const players = await store.playersOf(room.id);
        const check = validateEntries(parseScoreText(args), players);
        if (!check.ok) return void await r([text(`⚠️ ${check.error}`)]);
        await store.recordGame(room.id, userId!, check.entries.map((e) => ({ player_id: e.player.id, points: e.points })), "");
        const { games } = await store.gamesOf(room.id);
        return void await r([
          text(gameResultText(room, check.entries.map((e) => ({ name: e.player.name, points: e.points })), games.length)),
        ]);
      }

      case "/撤銷": {
        const ok = await store.deleteLastGame(room.id);
        return void await r([text(ok ? "↩️ 已刪除最後一場。" : "沒有可以撤銷的對局。")]);
      }

      case "/設台費":
      case "/取消台費": {
        const players = await store.playersOf(room.id);
        const name = args.replace(/^@/, "").trim();
        const target = players.find((p) => p.name === name);
        if (!target) {
          const house = players.filter((p) => p.is_house).map((p) => p.name);
          return void await r([text(
            `用法：${cmd} 名字\n台費帳戶（例如場主的設備錢）照樣記分，但不列入個人分析。` +
              `\n目前的台費帳戶：${house.length ? house.join("、") : "沒有"}`,
          )]);
        }
        const on = cmd === "/設台費";
        await store.setHouse(room.id, target.id, on);
        return void await r([text(on
          ? `✅ 「${target.name}」設為台費帳戶，之後不列入分析。`
          : `✅ 「${target.name}」恢復成一般玩家。`)]);
      }

      case "/設管理員":
      case "/移除管理員": {
        const targets = await resolveTargets(ev, room);
        if (!targets.length) {
          return void await r([text(
            `用法：${cmd} @某人（在群組裡用 @ 標記他）\n` +
              `或是對方先在記分頁「認領」自己的名字，再輸入：${cmd} 名字`,
          )]);
        }
        const done: string[] = [];
        const skipped: string[] = [];
        for (const t of targets) {
          const name = await displayName(room.line_group_id, room.id, t);
          if (cmd === "/設管理員") {
            if (t === room.admin_line_user_id || (await store.adminsOf(room.id)).includes(t)) skipped.push(`${name}（已經是管理員）`);
            else { await store.addAdmin(room.id, t, userId!); done.push(name); }
          } else {
            if (t === room.admin_line_user_id) skipped.push(`${name}（房主不能移除）`);
            else if (await store.removeAdmin(room.id, t)) done.push(name);
            else skipped.push(`${name}（本來就不是管理員）`);
          }
        }
        const verb = cmd === "/設管理員" ? "設為管理員" : "移除管理員";
        return void await r([text([
          done.length ? `✅ 已${verb}：${done.join("、")}` : "",
          skipped.length ? `略過：${skipped.join("、")}` : "",
        ].filter(Boolean).join("\n"))]);
      }

      case "/刪房": {
        if (args.trim() !== "確認") {
          const { games } = await store.gamesOf(room.id);
          return void await reply(ev.replyToken, [{
            ...text(`⚠️ 確定要刪除房間「${room.name}」嗎？\n所有玩家和 ${games.length} 場紀錄都會一起刪除，無法復原。\n\n確定的話請輸入：/刪房 確認`),
            quickReply: { items: [
              { type: "action", action: { type: "message", label: "確認刪除", text: "/刪房 確認" } },
              { type: "action", action: { type: "message", label: "取消", text: "/戰績" } },
            ] },
          }], false);
        }
        await store.deleteRoom(room.id);
        return void await reply(ev.replyToken, [text(`🗑️ 已刪除房間「${room.name}」。\n要重新開始請輸入：/開房 房間名稱`)], false);
      }
    }

    await r([text(`看不懂「${cmd}」，輸入 /說明 看所有指令。`)]);
  } catch (e) {
    if (e instanceof UserError) return void await r([text(`⚠️ ${e.message}`)]);
    throw e;
  }
}

async function handleWebhook(req: Request) {
  const body = await req.text();
  const expected = await signBody(body, env("LINE_CHANNEL_SECRET"));
  if (req.headers.get("x-line-signature") !== expected) {
    return new Response("bad signature", { status: 401 });
  }
  const { events = [] } = JSON.parse(body);
  // 單一事件失敗不影響其他事件，也讓 LINE 收到 200
  await Promise.all(events.map((ev: unknown) =>
    handleEvent(ev).catch((e) => console.error("event error", e))
  ));
  return new Response("ok");
}

// ───────────────────────── LIFF API ─────────────────────────

/** 紀錄分頁的對局清單，由新到舊；no 是全部場次中的第幾場。有 month 就只列那個月 */
function gameCards(players: Player[], games: Game[], scores: Score[], month?: string) {
  const names = new Map(players.map((p) => [p.id, p.name]));
  const byGame = new Map<string, Score[]>();
  for (const s of scores) byGame.set(s.game_id, [...(byGame.get(s.game_id) ?? []), s]);
  return games.map((g, i) => ({ g, no: i + 1 })).filter(({ g }) => !month || monthOf(g.played_at) === month)
    .reverse().map(({ g, no }) => ({
      id: g.id, played_at: g.played_at, note: g.note, no,
      scores: (byGame.get(g.id) ?? [])
        .map((s) => ({ player_id: s.player_id, name: names.get(s.player_id) ?? "?", points: s.points }))
        .sort((a, b) => b.points - a.points),
    }));
}

async function handleApi(req: Request, route: string) {
  const me = await verifyIdToken(req);
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const code = String(body.code ?? url.searchParams.get("code") ?? "");
  const room = code ? await store.roomByCode(code) : null;
  if (!room) throw new HttpError(404, "找不到這個房間");
  const isAdmin = await isRoomAdmin(store, room, me.userId);
  const requireAdmin = () => { if (!isAdmin) throw new HttpError(403, "只有管理員可以操作"); };

  if (route === "room" && req.method === "GET") {
    const [players, { games, scores }, expenses] = await Promise.all([
      store.playersOf(room.id), store.gamesOf(room.id), store.expensesOf(room.id),
    ]);
    const recent = gameCards(players, games, scores).slice(0, 30);
    return json({
      room: { name: room.name, code: room.code, linked: !!room.line_group_id },
      me: { isAdmin, player: players.find((p) => p.line_user_id === me.userId)?.id ?? null },
      players: players.map((p) => ({ id: p.id, name: p.name, claimed: !!p.line_user_id, house: !!p.is_house })),
      standings: computeStandings(players, scores),
      standingsByMonth: standingsByMonth(players, games, scores),
      series: cumulativeSeries(players, games, scores),
      recent,
      totalGames: games.length,
      expenses,
      houseMonths: houseLedger(players, games, scores, expenses),
    });
  }

  // 某個月的所有對局（room 只附最近 30 場）
  if (route === "games" && req.method === "GET") {
    const month = String(url.searchParams.get("month") ?? "");
    if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, "月份格式不對");
    const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
    return json({ games: gameCards(players, games, scores, month) });
  }

  if (route === "analysis" && req.method === "GET") {
    const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
    const a = computeScopedAnalysis(
      String(url.searchParams.get("player") ?? ""), players, games, scores, url.searchParams.get("month") || "all",
    );
    if (!a) throw new HttpError(404, "找不到這位玩家，或他是台費帳戶");
    return json({ ...a, minPairGames: MIN_PAIR_GAMES });
  }

  if (route === "game" && req.method === "POST") {
    requireAdmin();
    const entries = (Array.isArray(body.scores) ? body.scores : [])
      .map((s: { player_id: unknown; points: unknown }) => ({ player_id: String(s.player_id), points: Math.trunc(Number(s.points)) }))
      .filter((s: { points: number }) => Number.isFinite(s.points));
    const playedAt = parsePlayedAt(body.played_at);
    const gameId = await store.recordGame(room.id, me.userId, entries, String(body.note ?? "").slice(0, 100), playedAt);

    if (room.line_group_id) {
      const [players, { games }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
      const names = new Map(players.map((p) => [p.id, p.name]));
      const line = entries.map((e: { player_id: string; points: number }) => ({ name: names.get(e.player_id) ?? "?", points: e.points }));
      // 補記的牌局依日期排序，不一定是最後一場
      const no = games.findIndex((g) => g.id === gameId) + 1 || games.length;
      // 主動推播會計入官方帳號訊息額度；只推一則文字（累計請看 /戰績 全部）
      await push(room.line_group_id, [text(gameResultText(room, line, no, playedAt))]);
    }
    return json({ ok: true });
  }

  if (route === "game/date" && req.method === "POST") {
    requireAdmin();
    const playedAt = parsePlayedAt(body.played_at);
    if (!playedAt) throw new HttpError(400, "請選擇日期");
    if (!(await store.setGameDate(room.id, String(body.game_id), playedAt))) throw new HttpError(404, "找不到這一場");
    return json({ ok: true });
  }

  if (route === "game/split" && req.method === "POST") {
    requireAdmin();
    const gameId = String(body.game_id ?? "");
    const [players, { games, scores }] = await Promise.all([store.playersOf(room.id), store.gamesOf(room.id)]);
    const game = games.find((g) => g.id === gameId);
    const original = scores.filter((s) => s.game_id === gameId).map(({ player_id, points }) => ({ player_id, points }));
    if (!game || !original.length) throw new HttpError(404, "找不到這一場");
    const tables = (Array.isArray(body.tables) ? body.tables : []).map((t: unknown) =>
      (Array.isArray(t) ? t : []).map((e: { player_id: unknown; points: unknown }) => ({
        player_id: String(e?.player_id), points: Number(e?.points),
      }))
    );
    const err = validateSplit(original, tables, new Set(players.filter((p) => p.is_house).map((p) => p.id)));
    if (err) throw new HttpError(400, err);
    // 用一般的記分新增各桌（日期同原本、備註加「第N桌」），全部成功才刪掉原本那場；
    // 中途失敗就把已新增的刪掉，避免重複計分
    const created: string[] = [];
    try {
      for (const [i, t] of tables.entries()) {
        const at = new Date(new Date(game.played_at).getTime() + i).toISOString();
        const note = [game.note, `第${i + 1}桌`].filter(Boolean).join("・");
        created.push(await store.recordGame(room.id, me.userId, t, note, at));
      }
      await store.deleteGame(room.id, gameId);
    } catch (e) {
      for (const id of created) await store.deleteGame(room.id, id).catch(() => {});
      throw e;
    }
    return json({ ok: true });
  }

  if (route === "expense" && req.method === "POST") {
    requireAdmin();
    const { item, amount } = checkExpense(body.item, body.amount);
    await store.addExpense(room.id, me.userId, item, amount, parsePlayedAt(body.spent_at));
    return json({ ok: true });
  }

  if (route === "expense/delete" && req.method === "POST") {
    requireAdmin();
    if (!(await store.deleteExpense(room.id, String(body.expense_id)))) throw new HttpError(404, "找不到這筆消費");
    return json({ ok: true });
  }

  if (route === "game/delete" && req.method === "POST") {
    requireAdmin();
    await store.deleteGame(room.id, String(body.game_id));
    return json({ ok: true });
  }

  if (route === "player" && req.method === "POST") {
    requireAdmin();
    const names = cleanNames([String(body.name ?? "")]);
    if (!names.length) throw new HttpError(400, "名字不能空白，也不能有數字或 +、-");
    const added = await store.insertPlayers(room.id, names);
    if (!added.length) throw new HttpError(400, "這個名字已經存在");
    return json({ ok: true });
  }

  if (route === "claim" && req.method === "POST") {
    await store.claimPlayer(room.id, String(body.player_id), me.userId);
    return json({ ok: true });
  }

  throw new HttpError(404, "not found");
}

// ───────────────────────── 入口 ─────────────────────────

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^\/(functions\/v1\/)?(mj\/?)?/, "");
  try {
    if (path === "webhook" && req.method === "POST") return await handleWebhook(req);
    if (path.startsWith("api/")) return await handleApi(req, path.slice(4));
    if (path === "" || path === "health") return json({ ok: true });
    return json({ error: "not found" }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    if (e instanceof UserError) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: "伺服器錯誤" }, 500);
  }
}

if (import.meta.main) {
  // 本機用 `deno task dev`（會設定 PORT）；Supabase 上沒有 PORT，由平台決定埠號
  if (env("PORT")) Deno.serve({ port: Number(env("PORT")) }, handler);
  else Deno.serve(handler);
}
