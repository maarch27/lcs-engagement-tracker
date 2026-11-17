const GENERIC = new Set(["nice", "nice post", "love it", "i like this product", "great", "great post", "so cute", "amazing", "beautiful", "love this"]);
const TRUSTED_ADMIN_USERNAMES = new Set(["marriaammi", "lizal", "itsimplymartha", "drlamarya"]);
const IG_RE = /https?:\/\/(?:www\.)?(?:instagram\.com|instagr\.am)\/\S+/ig;

const HOUR_MS = 60 * 60 * 1000;
const MIN_COMMENT_WORDS = 3;
const MAX_WARNINGS = 4; // warnings per calendar month before the posting limit applies
const WARN_AFTER_MS = 24 * HOUR_MS; // members have 24 hours to engage; checked at the next 21:00 Georgia run
const CLOSE_AFTER_MS = 48 * HOUR_MS; // links stay open for catch-up for 48 hours, then close

const RULES_TEXT = "💗 STAR LINKS RULES\n\n1. Links are open Monday to Saturday (Georgia time). Sunday is Saves day; links reopen Monday 00:00.\n2. The Links chat shows one board of open posts. Tap its button to open the bot: it shows you each post to engage with.\n3. For each post: like it, write a comment of at least 3 words (emojis only if the post says so), and send that comment to the bot. Use a different comment for every post.\n4. When you have engaged with every post, send your own link to the bot. The bot checks it and adds it to the board. Links dropped straight into the group are removed.\n5. You have 24 hours. Every day at 21:00 Georgia time the bot checks and warns members who did not engage. Posts stay open for catch-up for 48 hours.\n6. Saves: every Sunday (00:00 to 24:00 Georgia time) send a screen recording of your saved folder (in Star Saves or to the bot).\n7. One link per 24 hours. 4 warnings in a calendar month means a posting limit until next month.\n\nNote: Instagram does not let the bot see likes, comments or saves, so these are your honest reports. Admins may spot-check.";
const WELCOME_TEXT = "👋 Welcome to Star Links!\n\nPress /start here in this chat to open your menu, and read the rules below. The bot stays quiet in the group: reminders, warnings and your open posts all come to you privately here.\n\n" + RULES_TEXT;

let PROOF_REQUIRED = false; // set per request from env.REQUIRE_PROOF ("1" = members must send screenshot proof; default is one-tap reports)
const PROOF_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const PROOF_PROMPT = "You are checking a screenshot taken in the Instagram app. Reply with ONLY a JSON object, no other text: {\"is_instagram\": true or false, \"heart_filled\": true, false or null (is the like heart RED and filled in on the post), \"saved_filled\": true, false or null (is the save/bookmark icon FILLED solid rather than just an outline), \"comment_visible\": true or false (is a written comment visible), \"comment_text\": string or null (the text of the most recent visible comment by the account owner who took the screenshot), \"comment_username\": string or null (the username shown next to that comment)}. Use null whenever you cannot clearly see something. Never guess.";

function isCompleteReport(c) {
  if (c && c.tapped && !PROOF_REQUIRED) return true; // one-tap "I engaged" report
  if (!c || !c.comment || !c.comment.trim() || !c.likesConfirmed || !c.saveConfirmed) return false;
  if (PROOF_REQUIRED) return ["verified", "admin_approved"].includes(c.proofStatus);
  return true;
}
function hasCompleted(data, task, userId) {
  return (data.completions || []).some(c => Number(c.taskId) === Number(task.id) && String(c.userId) === String(userId) && isCompleteReport(c));
}
function isLiveTask(task, nowMs) {
  // Counts for engagement: approved/active (or legacy) and inside the 48-hour window.
  if (task.status && !["approved", "active"].includes(task.status)) return false;
  const start = new Date(task.at).getTime();
  return Number.isFinite(start) && nowMs < start + CLOSE_AFTER_MS;
}
function wasMemberWhenPosted(participants, userId, task) {
  // Members first seen after a post was dropped do not owe engagement on it.
  const p = (participants || []).find(x => String(x.userId) === String(userId));
  if (p && p.joinedAt && new Date(p.joinedAt).getTime() > new Date(task.at).getTime()) return false;
  return true;
}
function tasksOwedBy(data, userId, nowMs, minAgeMs) {
  return (data.tasks || []).filter(t =>
    isLiveTask(t, nowMs) &&
    String(t.posterId) !== String(userId) &&
    nowMs - new Date(t.at).getTime() >= minAgeMs &&
    wasMemberWhenPosted(data.participants, userId, t) &&
    !hasCompleted(data, t, userId));
}

function toBase64(bytes) {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(out);
}
async function tgJson(env, method, payload) {
  const r = await telegram(env, method, payload);
  try { return await r.json(); } catch { return { ok: false }; }
}
function triBool(v) { return v === true || v === "true" ? true : (v === false || v === "false" ? false : null); }
async function analyseScreenshot(env, fileId) {
  // Returns {unavailable:true} if the AI could not give a usable answer; the proof then goes to an admin.
  if (!env.AI || typeof env.AI.run !== "function") return { unavailable: true, why: "AI not connected" };
  try {
    const info = await tgJson(env, "getFile", { file_id: fileId });
    if (!info.ok || !info.result || !info.result.file_path) return { unavailable: true, why: "file lookup failed" };
    const res = await fetch("https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN + "/" + info.result.file_path);
    if (!res.ok) return { unavailable: true, why: "download failed" };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length || bytes.length > 3500000) return { unavailable: true, why: "image size" };
    const out = await env.AI.run(PROOF_MODEL, {
      messages: [{ role: "user", content: [{ type: "text", text: PROOF_PROMPT }, { type: "image_url", image_url: { url: "data:image/jpeg;base64," + toBase64(bytes) } }] }],
      max_tokens: 300, temperature: 0
    });
    let j = out && out.response;
    if (typeof j === "string") { const m = j.match(/\{[\s\S]*\}/); j = m ? JSON.parse(m[0]) : null; }
    if (!j || typeof j !== "object") return { unavailable: true, why: "unreadable AI answer" };
    return { ok: true, is_instagram: triBool(j.is_instagram), heart_filled: triBool(j.heart_filled), saved_filled: triBool(j.saved_filled),
      comment_visible: triBool(j.comment_visible), comment_text: typeof j.comment_text === "string" ? j.comment_text : "", comment_username: typeof j.comment_username === "string" ? j.comment_username.replace(/^@/, "").toLowerCase() : "" };
  } catch (err) {
    console.error("Screenshot analysis failed:", String(err && err.message || err).slice(0, 200));
    return { unavailable: true, why: "analysis error" };
  }
}
function words(t) { return String(t || "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(w => w.length > 1); }
function commentMatches(reported, seen) {
  const want = words(reported);
  if (!want.length) return true; // emoji-only comments: just require that a comment is visible
  const have = new Set(words(seen));
  const hit = want.filter(w => have.has(w)).length;
  return hit / want.length >= 0.5;
}
function judgeProof(shots, reportedComment, profileUsername) {
  if (shots.some(x => x.a.unavailable)) return { verdict: "review", note: "automatic check unavailable (" + (shots.find(x => x.a.unavailable).a.why || "unknown") + ")" };
  const ig = shots.filter(x => x.a.is_instagram === true);
  if (!ig.length) return shots.length >= 2 ? { verdict: "review", note: "screenshots did not look like Instagram" } : { verdict: "not_instagram" };
  const likeSave = ig.some(x => x.a.heart_filled === true && x.a.saved_filled === true);
  const commentShots = ig.filter(x => x.a.comment_visible === true && commentMatches(reportedComment, x.a.comment_text));
  if (likeSave && commentShots.length) {
    const seenUser = commentShots.map(x => x.a.comment_username).find(Boolean);
    if (profileUsername && seenUser && seenUser !== profileUsername) return { verdict: "review", note: "comment username @" + seenUser + " does not match registered profile @" + profileUsername };
    return { verdict: "ok" };
  }
  const missing = [];
  if (!likeSave) missing.push("a screenshot of the post showing the RED heart and the FILLED save icon");
  if (!commentShots.length) missing.push("a screenshot showing your comment (matching what you reported) under your username");
  if (shots.length >= 4 || (shots.length >= 2 && ig.length >= 2)) return { verdict: "review", note: "AI could not confirm: missing " + missing.join(" and ") };
  return { verdict: "need_more", missing };
}
async function profileUsernameFor(env, userId) {
  const profiles = await loadGlobal(env, "memberProfiles", []);
  const p = profiles.find(x => String(x.userId) === String(userId));
  const m = p && String(p.url || "").match(/instagram\.com\/([A-Za-z0-9._]+)/i);
  return m ? m[1].toLowerCase() : "";
}
async function setCompletionProof(env, dataChatId, taskId, userId, status) {
  const data = await load(env, dataChatId);
  const c = (data.completions || []).find(x => Number(x.taskId) === Number(taskId) && String(x.userId) === String(userId));
  if (!c) return false;
  c.proofStatus = status;
  c.proofAt = dateNow();
  if (["verified", "admin_approved"].includes(status)) { c.likesConfirmed = true; c.saveConfirmed = true; c.confirmedAt = dateNow(); }
  await save(env, dataChatId, data);
  return true;
}
const PROOF_ASK = "📸 Now send me 2 screenshots here in this chat:\n1) the post showing the RED heart and the FILLED save icon\n2) your comment visible under your username\n\nI check them within seconds. If I am not sure, an admin looks at them.";

async function publishPostCard(env, chatId, task, how) {
  const botUsername = await loadGlobal(env, "botUsername", "");
  const rows = [[{ text: "✅ I engaged (liked, saved, commented)", callback_data: "done:" + task.id }]];
  if (botUsername) rows.push([{ text: "📋 My open posts", url: "https://t.me/" + botUsername + "?start=posts" }]);
  return tgJson(env, "sendMessage", {
    chat_id: chatId, disable_web_page_preview: false,
    text: "🔥 NEW POST — shared by " + task.posterName + "\n📸 " + task.url + "\n📝 " + how + "\n\n⏳ Engage within 24 hours, then tap the button below. Task #" + task.id,
    reply_markup: { inline_keyboard: rows }
  });
}
async function handleCallback(cb, env) {
  const answer = (text, alert) => telegram(env, "answerCallbackQuery", { callback_query_id: cb.id, text, show_alert: !!alert });
  const m = String(cb.data || "").match(/^done:(\d+)$/);
  if (!m || !cb.from) return answer("");
  const user = cb.from, taskId = Number(m[1]);
  const dataChatId = env.LINK_CHAT_ID || (cb.message && cb.message.chat && cb.message.chat.id);
  if (!dataChatId) return answer("Not configured yet.", true);
  const data = await load(env, dataChatId);
  const task = (data.tasks || []).find(t => t.id === taskId);
  if (!task) return answer("I couldn't find this post.", true);
  if (String(task.posterId) === String(user.id)) return answer("This is your own post 💗", true);
  if (!isLiveTask(task, Date.now())) return answer("This post is closed.", true);
  if (PROOF_REQUIRED) return answer("Open the bot privately: /done " + taskId + " | your comment, then send the screenshots.", true);
  data.participants = data.participants || [];
  if (!data.participants.some(p => String(p.userId) === String(user.id))) data.participants.push({ userId: user.id, name: nameOf(user), username: user.username || "", seenAt: dateNow(), joinedAt: dateNow() });
  data.completions = (data.completions || []).filter(c => !(Number(c.taskId) === taskId && String(c.userId) === String(user.id)));
  data.completions.push({ taskId, userId: user.id, name: nameOf(user), comment: "", likesConfirmed: true, saveConfirmed: true, tapped: true, at: dateNow(), confirmedAt: dateNow() });
  await save(env, dataChatId, data);
  return answer("✅ Recorded. Thank you!");
}

function isSundayGeorgia(date = new Date()) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tbilisi", weekday: "short" }).format(date) === "Sun";
}
function botLink(botUsername, start) { return botUsername ? "https://t.me/" + botUsername + (start ? "?start=" + start : "") : ""; }
const NOTICE_LIFETIME_MS = 10 * 60 * 1000;
async function cleanupNotices(env, force = false) {
  const notices = await loadGlobal(env, "notices", []);
  if (!notices.length) return;
  const keep = [];
  for (const n of notices) {
    const due = n.deleteAt ? new Date(n.deleteAt).getTime() : new Date(n.at).getTime() + NOTICE_LIFETIME_MS;
    if (force || Date.now() >= due) await telegram(env, "deleteMessage", { chat_id: n.chatId, message_id: n.messageId });
    else keep.push(n);
  }
  await saveGlobal(env, "notices", keep);
}
async function postClickNotice(env, chatId, text, start, buttonText) {
  // A short group message with one button that opens the bot. It removes itself 10 minutes after it was posted,
  // or 10 minutes after the member clicked it (whichever is later).
  const botUsername = await loadGlobal(env, "botUsername", "");
  if (!botUsername) return null;
  const key = String(Date.now()).slice(-9);
  const sentMsg = await tgJson(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, reply_markup: { inline_keyboard: [[{ text: buttonText || "👉 Open the bot", url: botLink(botUsername, start + "_" + key) }]] } });
  if (sentMsg.ok && sentMsg.result) {
    const notices = await loadGlobal(env, "notices", []);
    notices.push({ key, chatId, messageId: sentMsg.result.message_id, at: dateNow(), deleteAt: new Date(Date.now() + NOTICE_LIFETIME_MS).toISOString() });
    await saveGlobal(env, "notices", notices.slice(-50));
  }
  return sentMsg;
}
async function markNoticeClicked(env, key) {
  const notices = await loadGlobal(env, "notices", []);
  const n = notices.find(x => x.key === key);
  if (!n) return;
  n.clickedAt = dateNow();
  n.deleteAt = new Date(Date.now() + NOTICE_LIFETIME_MS).toISOString();
  await saveGlobal(env, "notices", notices);
}
const GROUP_ASKS = { "/start": "go", "/menu": "go", "/help": "go", "/go": "go", "/links": "go", "/link": "go", "/posts": "go", "/bot": "go", "/admins": "admins", "/rules": "rules" };
const WORD_ASKS = { "bot": "go", "the bot": "go", "bot link": "go", "link": "go", "links": "go", "admin": "admins", "admins": "admins", "rules": "rules", "rule": "rules" };
const ASK_TEXT = { go: "👉 Tap below to open the bot: engage with the posts and drop your link.", admins: "🛡 Tap below to see the admins.", rules: "📜 Tap below to read the rules." };
async function refreshBoard(env) {
  // One tidy board message in the Links chat listing every open post. It is edited in place, never re-posted per link.
  if (!env.LINK_CHAT_ID || !env.LCS_DATA) return;
  const data = await load(env, env.LINK_CHAT_ID);
  const live = (data.tasks || []).filter(t => isLiveTask(t, Date.now())).slice(-30);
  const botUsername = await loadGlobal(env, "botUsername", "");
  const lines = live.map((t, i) => (i + 1) + ") " + t.url + "\n     shared by " + t.posterName);
  const text = ("📋 STAR LINKS — ENGAGE FIRST, THEN DROP YOURS\n\n" + (lines.length ? lines.join("\n") : "No open posts right now.") +
    "\n\n👇 Tap the button: the bot shows you each post. Like it, comment (3+ words) and report it, then drop your own link there. Links are open Monday to Saturday (Georgia time).").slice(0, 3900);
  const keyboard = botUsername ? { inline_keyboard: [[{ text: "👉 Engage & drop your link", url: botLink(botUsername, "go") }]] } : undefined;
  const board = await loadGlobal(env, "board", null);
  if (board && board.messageId) {
    const edited = await tgJson(env, "editMessageText", { chat_id: env.LINK_CHAT_ID, message_id: board.messageId, text, disable_web_page_preview: true, reply_markup: keyboard });
    if (edited.ok || /not modified/i.test(edited.description || "")) { await cleanupNotices(env); return; }
  }
  const sent = await tgJson(env, "sendMessage", { chat_id: env.LINK_CHAT_ID, text, disable_web_page_preview: true, reply_markup: keyboard });
  if (sent.ok && sent.result) {
    if (board && board.messageId) await telegram(env, "deleteMessage", { chat_id: env.LINK_CHAT_ID, message_id: board.messageId });
    await saveGlobal(env, "board", { chatId: env.LINK_CHAT_ID, messageId: sent.result.message_id });
    await telegram(env, "pinChatMessage", { chat_id: env.LINK_CHAT_ID, message_id: sent.result.message_id, disable_notification: true });
  }
  await cleanupNotices(env);
}
async function submitLink(env, user, text) {
  // Shared by the bot's private "drop your link" page and by links dropped straight into the Links chat.
  IG_RE.lastIndex = 0;
  const found = (text.match(IG_RE) || []).map(cleanInstagramUrl);
  IG_RE.lastIndex = 0;
  const postLink = found.find(l => /^https:\/\/www\.instagram\.com\/(?:p|reel|tv)\/[^/]+\/$/i.test(l));
  if (!postLink) return { status: "invalid", text: "I couldn't find a valid Instagram post or Reel link. Please send a direct link such as https://www.instagram.com/p/ABC123/ ." };
  if (!env.LINK_CHAT_ID) return { status: "error", text: "⚠️ Posting is not connected yet. Ask an admin to configure LINK_CHAT_ID." };
  if (isSundayGeorgia(new Date())) return { status: "closed", text: "🗓 Links are closed on Sundays (Saves day). You can drop your link from Monday 00:00 Georgia time. Today, send me a screenshot of your saved folder instead." };
  const data = await load(env, env.LINK_CHAT_ID);
  const limits = await loadGlobal(env, "limits", {});
  if (limits[String(user.id)] && limits[String(user.id)].untilMonth === monthKey()) return { status: "limit", text: "⛔ Your posting limit is active because you reached " + MAX_WARNINGS + " warnings this month. Contact an admin if you need help." };
  const approvals = await loadGlobal(env, "postApprovals", {});
  const approval = approvals[String(user.id)];
  const lastPost = (data.tasks || []).filter(t => String(t.posterId) === String(user.id) && t.status !== "rejected").sort((x, y) => new Date(y.at) - new Date(x.at))[0];
  if (lastPost && Date.now() - new Date(lastPost.at).getTime() < 24 * HOUR_MS && !(approval && !approval.used)) {
    return { status: "rate", text: "⏳ You can drop another link after " + formatGeorgian(new Date(new Date(lastPost.at).getTime() + 24 * HOUR_MS).toISOString()) + ". Contact an admin if you need an exception." };
  }
  const graceMs = (Number(env.ENGAGE_GRACE_HOURS) >= 0 && env.ENGAGE_GRACE_HOURS !== undefined && env.ENGAGE_GRACE_HOURS !== "" ? Number(env.ENGAGE_GRACE_HOURS) : 0) * HOUR_MS;
  const isAdm = await isAdmin(env, env.LINK_CHAT_ID, user.id, user.username);
  const owed = isAdm ? [] : tasksOwedBy(data, user.id, Date.now(), graceMs);
  if (owed.length) return { status: "owed", owed, text: "🛑 Nothing was added. You haven't engaged with these post(s) yet:\n\n" + owed.slice(0, 15).map((t, i) => (i + 1) + ") " + t.url).join("\n") + (owed.length > 15 ? "\n…and " + (owed.length - 15) + " more" : "") + "\n\nEngage with them first, then send your link again." };
  if ((data.tasks || []).some(t => t.url === postLink && isLiveTask(t, Date.now()))) return { status: "duplicate", text: "That link is already on the board." };
  if (approval && !approval.used) { approvals[String(user.id)] = { ...approval, used: true, usedAt: dateNow() }; await saveGlobal(env, "postApprovals", approvals); }
  const instructionText = text.replace(IG_RE, "").trim().slice(0, 500);
  IG_RE.lastIndex = 0;
  let instruction = "ALL";
  if (/emoji[- ]only/i.test(instructionText)) instruction = "EMOJI_ONLY";
  else if (/repost.*\bx\b/i.test(instructionText)) instruction = "ALL + REPOST TO X";
  else if (/repost/i.test(instructionText)) instruction = "ALL + REPOST";
  const id = data.nextId++;
  const createdAt = dateNow();
  const task = { id, chatId: env.LINK_CHAT_ID, messageId: null, url: postLink, instruction, instructionText, posterId: user.id, posterName: displayUser(user), at: createdAt, cycle: georgianCycle(new Date(createdAt)), deadline: new Date(Date.now() + WARN_AFTER_MS).toISOString(), status: "active" };
  data.tasks.push(task);
  await save(env, env.LINK_CHAT_ID, data);
  await refreshBoard(env);
  return { status: "added", task, text: "✅ Your post is on the board as Task #" + id + ".\n\n📸 " + postLink + "\n\nMembers have 24 hours to engage. You can drop another link after " + formatGeorgian(task.deadline) + "." };
}
async function showEngagement(env, chatId, user) {
  if (!env.LINK_CHAT_ID) return reply(env, chatId, "⚠️ The engagement list is not connected yet. Ask an admin to configure LINK_CHAT_ID.");
  const data = await load(env, env.LINK_CHAT_ID);
  const owed = tasksOwedBy(data, user.id, Date.now(), 0).sort((a, b) => new Date(a.at) - new Date(b.at));
  if (!owed.length) {
    await saveGlobal(env, "engageState:" + user.id, null);
    if (isSundayGeorgia(new Date())) return reply(env, chatId, "🎉 You're all caught up! Links are closed today (Sunday). Please send me a screenshot of your saved folder now.");
    await saveGlobal(env, "postDraft:" + user.id, { state: "awaiting_link", at: dateNow() });
    return reply(env, chatId, "🎉 You're all caught up! Send me your Instagram post or Reel link now and I will add it to the board.");
  }
  const t = owed[0];
  await saveGlobal(env, "engageState:" + user.id, { taskId: t.id, at: dateNow() });
  return reply(env, chatId, "📋 " + owed.length + " post(s) left to engage with.\n\n🔗 " + t.url + "\nShared by " + t.posterName + (t.instructionText ? "\nInstructions: " + t.instructionText : "") +
    "\n\n1) Open it and like it ❤️\n2) Write a comment of at least " + MIN_COMMENT_WORDS + " words" + (t.instruction === "EMOJI_ONLY" ? " (emojis are fine for this post)" : "") + "\n3) Send me the exact comment you wrote here.\n\n(Saves are done once a week, on Sunday.)");
}
async function handleEngagementComment(env, chatId, user, text) {
  const state = await loadGlobal(env, "engageState:" + user.id, null);
  if (!state || !state.taskId) return null;
  IG_RE.lastIndex = 0;
  if (IG_RE.test(text)) {
    // They sent a link instead of a comment: treat it as dropping their link.
    IG_RE.lastIndex = 0;
    await reply(env, chatId, "🔎 Checking your engagement… one moment.");
    const result = await submitLink(env, user, text);
    await reply(env, chatId, result.text);
    if (result.status === "owed") return showEngagement(env, chatId, user);
    if (result.status === "added") await saveGlobal(env, "engageState:" + user.id, null);
    return true;
  }
  IG_RE.lastIndex = 0;
  const data = await load(env, env.LINK_CHAT_ID);
  const task = (data.tasks || []).find(t => t.id === state.taskId);
  if (!task || !isLiveTask(task, Date.now())) return showEngagement(env, chatId, user);
  const raw = text.trim();
  const emojiOk = task.instruction === "EMOJI_ONLY";
  const tokens = raw.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w));
  const normalized = raw.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  if (!emojiOk && tokens.length < MIN_COMMENT_WORDS) return reply(env, chatId, "✍️ Your comment needs at least " + MIN_COMMENT_WORDS + " words. Write a real comment on the post, then send it to me again.");
  if (!raw) return reply(env, chatId, "✍️ Please send the comment you wrote.");
  if (!emojiOk && GENERIC.has(normalized)) {
    data.flags = data.flags || [];
    data.flags.push({ id: data.flags.length + 1, chatId: env.LINK_CHAT_ID, userId: user.id, name: nameOf(user), reason: "Task #" + task.id + ": generic comment: " + raw.slice(0, 180), at: dateNow() });
    await save(env, env.LINK_CHAT_ID, data);
    return reply(env, chatId, "✍️ That comment is too generic. Please write something specific about the post (3+ words) and send it again.");
  }
  const dup = (data.completions || []).some(c => String(c.userId) === String(user.id) && Number(c.taskId) !== Number(task.id) && c.comment && c.comment.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim() === normalized && normalized && Date.now() - new Date(c.at).getTime() < CLOSE_AFTER_MS);
  if (dup) return reply(env, chatId, "✍️ Please use a different comment for each post. Write a new one for this post and send it.");
  data.completions = (data.completions || []).filter(c => !(Number(c.taskId) === Number(task.id) && String(c.userId) === String(user.id)));
  data.completions.push({ taskId: task.id, userId: user.id, name: nameOf(user), comment: raw.slice(0, 500), likesConfirmed: !PROOF_REQUIRED, saveConfirmed: !PROOF_REQUIRED, selfReported: true, at: dateNow(), confirmedAt: PROOF_REQUIRED ? undefined : dateNow() });
  await save(env, env.LINK_CHAT_ID, data);
  if (PROOF_REQUIRED) {
    await saveGlobal(env, "engageState:" + user.id, null);
    await saveGlobal(env, "proofState:" + user.id, { taskId: task.id, comment: raw.slice(0, 500), shots: [], at: dateNow() });
    return reply(env, chatId, "💗 Comment recorded for task #" + task.id + ".\n\n" + PROOF_ASK);
  }
  await reply(env, chatId, "✅ Recorded for Task #" + task.id + ". Thank you!");
  return showEngagement(env, chatId, user);
}

export default {
  async scheduled(controller, env, ctx) {
    const cron = controller.cron || "";
    PROOF_REQUIRED = env.REQUIRE_PROOF === "1";
    if (cron === "0 17 * * *") {
      // 17:00 UTC = 21:00 Georgia time (UTC+4, no daylight saving).
      ctx.waitUntil((async () => {
        const now = controller.scheduledTime ? new Date(controller.scheduledTime) : new Date();
        await processDailyCheck(env, now, { dryRun: false });
      })());
    } else if (cron === "*/5 * * * *") {
      ctx.waitUntil(cleanupNotices(env));
    } else if (cron === "0 * * * *" || cron === "30 19 * * *") {
      // Legacy schedules from the old setup. Deliberately do nothing: the only engagement check is the daily 21:00 Georgia run.
      console.log("Ignoring legacy cron", cron);
    } else if (cron === "0 20 * * SAT") {
      ctx.waitUntil((async () => {
        await setSavesChatOpen(env, true);
        // Chat permissions change automatically, but the bot does not post an announcement.
      })());
    } else if (cron === "0 20 * * SUN") {
      ctx.waitUntil((async () => {
        await setSavesChatOpen(env, false);
        await sendWeeklyEvidenceReport(env, controller.scheduledTime ? new Date(controller.scheduledTime) : new Date());
      })());
    } else {
      console.error("Unknown scheduled cron trigger:", cron);
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    PROOF_REQUIRED = env.REQUIRE_PROOF === "1";
    if (request.method === "GET" && url.pathname === "/setup") {
      if (!env.SETUP_KEY || url.searchParams.get("key") !== env.SETUP_KEY) return new Response("Not found", { status: 404 });
      if (!env.TELEGRAM_BOT_TOKEN || !env.WEBHOOK_SECRET || !env.LCS_DATA) return new Response("Missing required Worker secrets or KV binding.", { status: 500 });
      const webhookUrl = url.origin + "/";
      const result = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: webhookUrl, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "edited_message", "chat_member", "my_chat_member", "callback_query"] })
      });
      const meResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`);
      const meJson = await meResponse.json();
      if (meJson.ok && meJson.result && meJson.username) await saveGlobal(env, "botUsername", meJson.result.username);
      const menuResult = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commands: [
            { command: "start", description: "Open your Star Links welcome menu" },
            { command: "menu", description: "Show the Star Links menu again" },
            { command: "admin", description: "Open the admin controls (authorized admins only)" },
            { command: "posts", description: "Open posts assigned to you" },
            { command: "tasks", description: "View posts you still need to engage with" },
            { command: "done", description: "Report your comment: /done TASK_ID | comment" },
            { command: "confirm", description: "Confirm you liked and saved a post" },
            { command: "reviewposts", description: "Admin: review pending post submissions" },
            { command: "approve", description: "Admin: approve a pending post by task ID" },
            { command: "reject", description: "Admin: reject a pending post with a reason" },
            { command: "warnings", description: "Check your warning count" },
            { command: "rules", description: "Read the engagement rules" },
            { command: "help", description: "Open help and menu" },
            { command: "ai", description: "Ask the private admin AI assistant" }
          ],
          scope: { type: "all_private_chats" }
        })
      });
      return new Response(JSON.stringify({ webhook: await result.json(), privateMenu: await menuResult.json() }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (request.method !== "POST") return new Response("Star Links Engagement Tracker webhook is ready.");
    const secret = env.WEBHOOK_SECRET;
    if (!secret || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
      return new Response("Unauthorized", { status: 401 });
    }
    let update;
    try { update = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    try { await handleUpdate(update, env); } catch (err) { console.error("Update failed", err); }
    return new Response("OK");
  }
};

async function telegram(env, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  if (!response.ok) console.error("Telegram API error", method, await response.text());
  return response;
}
async function reply(env, chatId, text, replyTo) {
  const payload = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyTo) payload.reply_to_message_id = replyTo;
  return telegram(env, "sendMessage", payload);
}
async function isAdmin(env, chatId, userId, username) {
  // Explicit trusted usernames are accepted even if Telegram's membership lookup fails.
  const normalized = (username || "").replace(/^@/, "").toLowerCase();
  if (TRUSTED_ADMIN_USERNAMES.has(normalized)) return true;
  // Native Telegram group admins and the creator are also trusted.
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChatMember?chat_id=${chatId}&user_id=${userId}`);
    const j = await r.json();
    return j.ok && ["administrator", "creator"].includes(j.result.status);
  } catch { return false; }
}
async function load(env, chatId) {
  return await env.LCS_DATA.get(`chat:${chatId}`, "json") || { tasks: [], completions: [], flags: [], participants: [], nextId: 1 };
}
async function save(env, chatId, data) {
  await env.LCS_DATA.put(`chat:${chatId}`, JSON.stringify(data));
}

async function loadGlobal(env, key, fallback) {
  return await env.LCS_DATA.get(`global:${key}`, "json") || fallback;
}
async function saveGlobal(env, key, value) {
  await env.LCS_DATA.put(`global:${key}`, JSON.stringify(value));
}
function monthKey(date = new Date()) {
  return date.toISOString().slice(0, 7);
}
function monthlyWarnings(warnings, userId, month = monthKey()) {
  return warnings.filter(w => String(w.userId) === String(userId) && w.month === month);
}
function savesChat(env, chatId) {
  return !!env.SAVES_CHAT_ID && String(chatId) === String(env.SAVES_CHAT_ID);
}
async function sendPrivate(env, userId, text) {
  return telegram(env, "sendMessage", { chat_id: userId, text, disable_web_page_preview: true });
}
function nameOf(user) { return user.username ? "@" + user.username : (user.first_name || "member"); }
function displayUser(user) { return user.username ? "@" + user.username : (user.first_name || "Telegram member"); }
function cleanInstagramUrl(raw) {
  const trimmed = String(raw || "").replace(/[.,!?]+$/g, "");
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!["instagram.com", "instagr.am"].includes(host)) return trimmed;
    const match = u.pathname.match(/^\/(reel|reels|p|tv)\/([^/]+)\/?/i);
    if (match) return `https://www.instagram.com/${match[1].toLowerCase() === "reels" ? "reel" : match[1].toLowerCase()}/${match[2]}/`;
    const profile = u.pathname.match(/^\/([A-Za-z0-9._]+)\/?$/);
    if (profile) return `https://www.instagram.com/${profile[1]}/`;
    return `https://www.instagram.com${u.pathname.endsWith("/") ? u.pathname : u.pathname + "/"}`;
  } catch { return trimmed; }
}
function taskChatIdFor(chat, env) {
  return chat.type === "private" && env.LINK_CHAT_ID ? env.LINK_CHAT_ID : chat.id;
}
function dateNow() { return new Date().toISOString(); }
function tbilisiParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
  return Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
}
function georgianCycle(date = new Date()) {
  const p = tbilisiParts(date);
  const start = new Date(Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0));
  // Cycle labels use the Georgian calendar date on which the 21:00 cycle began.
  if (p.hour < 21) start.setUTCDate(start.getUTCDate() - 1);
  return start.toISOString().slice(0, 10);
}
function nextGeorgianDeadline(date = new Date()) {
  const p = tbilisiParts(date);
  // Georgia is UTC+4. Deadline is the next 21:00 Asia/Tbilisi cutoff.
  const localMidnightUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  const todayCutoff = localMidnightUtc + (21 - 4) * 60 * 60 * 1000;
  const candidate = new Date(todayCutoff);
  if (date.getTime() >= todayCutoff) candidate.setTime(todayCutoff + 24 * 60 * 60 * 1000);
  return candidate.toISOString();
}
function formatGeorgian(dateString) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(dateString)) + " Georgia time";
}

async function setSavesChatOpen(env, open) {
  if (!env.SAVES_CHAT_ID || !env.TELEGRAM_BOT_TOKEN) {
    console.error("Saves chat permissions unchanged: configure SAVES_CHAT_ID and TELEGRAM_BOT_TOKEN.");
    return;
  }
  const permissions = open ? {
    can_send_messages: true, can_send_audios: true, can_send_documents: true,
    can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
    can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
    can_add_web_page_previews: true, can_change_info: false, can_invite_users: false,
    can_pin_messages: false, use_independent_chat_permissions: true
  } : {
    can_send_messages: false, can_send_audios: false, can_send_documents: false,
    can_send_photos: false, can_send_videos: false, can_send_video_notes: false,
    can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false,
    can_add_web_page_previews: false, can_change_info: false, can_invite_users: false,
    can_pin_messages: false, use_independent_chat_permissions: true
  };
  const response = await telegram(env, "setChatPermissions", { chat_id: env.SAVES_CHAT_ID, permissions });
  if (response.ok) console.log("Saves chat", open ? "opened" : "closed");
}
function georgianDateKey(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
async function processDailyCheck(env, now = new Date(), { dryRun = false } = {}) {
  // Runs every day at 21:00 Georgia time. For every link older than 24 hours that has not been checked yet,
  // list the known members who did not file a complete engagement report, warn them privately, and tell admins.
  if (!env.LINK_CHAT_ID || !env.LCS_DATA) {
    console.error("Daily check skipped: configure LINK_CHAT_ID and LCS_DATA.");
    return "Daily check skipped: LINK_CHAT_ID or LCS_DATA is not configured.";
  }
  const nowMs = now.getTime();
  const data = await load(env, env.LINK_CHAT_ID);
  const participants = data.participants || [];
  const warnings = await loadGlobal(env, "warnings", []);
  const checked = [];
  const newlyIssued = [];
  const closed = [];

  for (const task of data.tasks || []) {
    if (task.status && !["approved", "active"].includes(task.status)) continue;
    const start = new Date(task.at).getTime();
    if (!Number.isFinite(start)) continue;

    if (!task.warnedAt && nowMs >= start + WARN_AFTER_MS) {
      const knownMembers = participants.filter(p => String(p.userId) !== String(task.posterId) && wasMemberWhenPosted(participants, p.userId, task));
      const missing = knownMembers.filter(p => !hasCompleted(data, task, p.userId));
      const issuedHere = [];
      for (const member of missing) {
        const alreadyWarned = warnings.some(w => String(w.userId) === String(member.userId) && Number(w.taskId) === Number(task.id) && w.reasonCode === "missed_24h_cycle");
        if (alreadyWarned) continue;
        const count = monthlyWarnings(warnings, member.userId, monthKey(now)).length + 1;
        const warning = {
          id: warnings.length ? Math.max(...warnings.map(w => w.id || 0)) + 1 : 1,
          userId: member.userId,
          name: member.name || member.username || "Member",
          adminId: 0,
          adminName: "Star Links daily 21:00 check",
          reason: "Did not engage (comment + like + save report) with Task #" + task.id + " within 24 hours.",
          reasonCode: "missed_24h_cycle",
          taskId: task.id,
          month: monthKey(now),
          at: now.toISOString(),
          count
        };
        if (!dryRun) warnings.push(warning);
        issuedHere.push({ member, warning, count });
        newlyIssued.push({ member, warning, task });
      }
      checked.push({ task, knownCount: knownMembers.length, missing, issuedHere });
      if (!dryRun) {
        task.warnedAt = now.toISOString();
        task.expiryReview = { checkedAt: now.toISOString(), knownParticipants: knownMembers.length, missingReports: missing.length, note: "Instagram likes and saves are self-reported; the bot cannot independently verify those actions." };
      }
    }

    if (nowMs >= start + CLOSE_AFTER_MS) {
      closed.push(task);
      if (!dryRun) {
        if (env.SAVES_CHAT_ID && String(task.publishedChatId) === String(env.SAVES_CHAT_ID) && task.publishedMessageId) {
          try { await telegram(env, "deleteMessage", { chat_id: task.publishedChatId, message_id: task.publishedMessageId }); }
          catch (err) { console.error("Could not remove closed post message", task.id, err); }
        }
        task.status = "expired";
        task.expiredAt = now.toISOString();
      }
    }
  }

  if (!dryRun) {
    if (checked.length || closed.length) await save(env, env.LINK_CHAT_ID, data);
    if (closed.length) await refreshBoard(env);
    if (newlyIssued.length) await saveGlobal(env, "warnings", warnings);
    for (const item of newlyIssued) {
      const count = monthlyWarnings(warnings, item.member.userId, monthKey(now)).length;
      await sendPrivate(env, item.member.userId,
        "⚠️ Star Links warning " + count + "/" + MAX_WARNINGS + "\n\nYou did not engage with Task #" + item.task.id + " (" + item.task.url + ") within 24 hours. You can still catch up: tap the ✅ I engaged button under the post, or send /posts to see your open posts.\n\nThe link stays open for catch-up until " + formatGeorgian(new Date(new Date(item.task.at).getTime() + CLOSE_AFTER_MS).toISOString()) + ", but this warning stays recorded. If this is a mistake, contact an admin.");
      if (count >= MAX_WARNINGS) {
        const limits = await loadGlobal(env, "limits", {});
        limits[String(item.member.userId)] = { untilMonth: monthKey(now), reason: "Reached " + MAX_WARNINGS + " warnings in one calendar month", at: now.toISOString() };
        await saveGlobal(env, "limits", limits);
      }
    }
  }

  const label = (m) => m.username ? "@" + m.username : (m.name || "Member");
  const header = dryRun ? "🧪 PREVIEW (nothing sent, nobody warned)\n" : "";
  let report;
  if (!checked.length) {
    report = header + "🧾 STAR LINKS — DAILY 21:00 CHECK (Georgia)\n\nNo links reached their 24-hour mark since the last check. Nobody was warned.";
  } else {
    const blocks = checked.map(({ task, knownCount, missing, issuedHere }) =>
      "• Task #" + task.id + " by " + (task.posterName || "member") + " — " + task.url + "\n  Dropped: " + formatGeorgian(task.at) +
      "\n  Did not engage (" + missing.length + " of " + knownCount + " known members): " + (missing.length ? missing.map(label).join(", ") : "everyone engaged ✅") +
      (issuedHere.length ? "\n  Warnings " + (dryRun ? "that would be " : "") + "issued: " + issuedHere.map(x => label(x.member) + " " + x.count + "/" + MAX_WARNINGS + "").join(", ") : ""));
    report = header + "🧾 STAR LINKS — DAILY 21:00 CHECK (Georgia)\n\n" + blocks.join("\n\n") +
      (closed.length ? "\n\nClosed after 48 hours: " + closed.map(t => "#" + t.id).join(", ") : "") +
      "\n\nEngagement is self-reported. Instagram does not let the bot see likes or saves, so admins can spot-check any member.";
  }
  if (!dryRun && (checked.length || closed.length)) {
    const targets = env.DAILY_REPORT_CHAT_ID ? String(env.DAILY_REPORT_CHAT_ID).split(",").map(x => x.trim()).filter(Boolean) : [...new Set([env.WARNING_CHAT_ID, env.SAVES_CHAT_ID].filter(Boolean).map(String))];
    for (const target of targets) await reply(env, target, report);
  }
  return report;
}

async function sendEngagementReminders(env, now = new Date()) {
  // Deliberately disabled: reminders in the group were noisy. Members can use /posts
  // in the private bot chat to see current tasks and deadlines.
  // Expiry processing still runs on schedule and sends individual warnings privately.
  return;
}

async function sendWeeklyEvidenceReport(env, scheduledTime = new Date()) {
  if (!env.WARNING_CHAT_ID || !env.SAVES_CHAT_ID || !env.LCS_DATA) {
    console.error("Weekly evidence report skipped: configure WARNING_CHAT_ID, SAVES_CHAT_ID and LCS_DATA.");
    return;
  }
  // Cloudflare cron 0 20 * * SUN runs at Monday 00:00 in Georgia (UTC+4).
  const localParts = tbilisiParts(scheduledTime);
  const previousDay = new Date(Date.UTC(localParts.year, localParts.month - 1, localParts.day) - 24 * 60 * 60 * 1000);
  const sundayKey = georgianDateKey(previousDay);
  const evidence = await loadGlobal(env, "evidence", []);
  const windowEvidence = evidence.filter(e => String(e.chatId) === String(env.SAVES_CHAT_ID) && georgianDateKey(new Date(e.at)) === sundayKey);
  const roster = await load(env, env.LINK_CHAT_ID || env.SAVES_CHAT_ID);
  const validEvidence = windowEvidence.filter(e => /recording|video/i.test(e.type || ""));
  const byMember = new Map();
  for (const item of validEvidence) {
    const key = String(item.userId);
    const current = byMember.get(key) || { name: item.name || key, count: 0, types: new Set() };
    current.count++;
    current.types.add(item.type || "evidence");
    byMember.set(key, current);
  }
  const observed = roster.participants || [];
  const missing = observed.filter(p => !byMember.has(String(p.userId)));
  const submissions = [...byMember.entries()].sort((a,b) => b[1].count-a[1].count).map(([id, v]) => `• ${v.name} (ID ${id}): ${v.count} submission(s) — ${[...v.types].join(", ")}`);
  const missingText = missing.length ? missing.map(p => `• ${p.name} (ID ${p.userId})`).join("\n") : "Every known member sent their saved folder.";
  const report = `📊 WEEKLY SAVES EVIDENCE REPORT\nEvidence window: Sunday 00:00–23:59 Georgia time (${sundayKey})\nReport generated: Monday 00:00 Georgia time\n\nScreen recordings: ${validEvidence.length}\nMembers who submitted: ${byMember.size}\nKnown Saves-chat participants without a submission: ${missing.length}\n\n📸 SUBMISSIONS\n${submissions.length ? submissions.join("\n") : "No evidence submissions were recorded during the window."}\n\n⚠️ NO SUBMISSION RECORDED\n${missingText}\n\nOnly screen recordings count (photos and screenshots do not). Admin review required: this report only includes members the bot has observed in the Saves chat. Missing evidence is not an automatic warning, and the bot cannot independently verify Instagram likes/saves.`;
  await reply(env, env.WARNING_CHAT_ID, report);
}
async function handleUpdate(update, env) {
  if (update.callback_query) return handleCallback(update.callback_query, env);
  // Automatically deactivate a member's active links when Telegram reports they left or were removed.
  const membership = update.chat_member;
  if (membership && membership.chat && ["group", "supergroup"].includes(membership.chat.type)) {
    const before = membership.old_chat_member && membership.old_chat_member.status;
    const after = membership.new_chat_member && membership.new_chat_member.status;
    const user = membership.new_chat_member && membership.new_chat_member.user;
    const wasMember = ["member", "administrator", "creator", "restricted"].includes(before);
    const isMember = ["member", "administrator", "creator", "restricted"].includes(after);
    if (user && wasMember && !isMember) {
      // Tasks are stored under LINK_CHAT_ID; Telegram's membership update chat ID is the group ID.
      const dataChatId = env.LINK_CHAT_ID || membership.chat.id;
      const data = await load(env, dataChatId);
      let changed = 0;
      const removedTasks = [];
      for (const task of data.tasks || []) {
        if (String(task.posterId) === String(user.id) && !["expired", "rejected", "withdrawn"].includes(task.status)) {
          if (env.SAVES_CHAT_ID && String(task.publishedChatId) === String(env.SAVES_CHAT_ID) && task.publishedMessageId) {
            try { await telegram(env, "deleteMessage", { chat_id: task.publishedChatId, message_id: task.publishedMessageId }); }
            catch (err) { console.error("Could not delete departed member's Saves post", task.id, err); }
          }
          task.status = "withdrawn";
          task.withdrawnAt = dateNow();
          task.withdrawnReason = "poster_left_group";
          removedTasks.push({ id: task.id, url: task.url || "", status: "withdrawn" });
          changed++;
        }
      }
      if (changed) await save(env, dataChatId, data);
      const leftMembers = await loadGlobal(env, "leftMembers", []);
      leftMembers.push({ userId: user.id, username: user.username || "", name: [user.first_name, user.last_name].filter(Boolean).join(" ") || ("User " + user.id), chatId: membership.chat.id, at: dateNow(), tasks: removedTasks });
      await saveGlobal(env, "leftMembers", leftMembers.slice(-500));
      if (env.WARNING_CHAT_ID) {
        await reply(env, env.WARNING_CHAT_ID,
          "🚪 MEMBER LEFT LINKS GROUP\nMember: " + (user.username ? "@" + user.username : ([user.first_name, user.last_name].filter(Boolean).join(" ") || "User")) +
          " (ID " + user.id + ")\nActive posts withdrawn: " + changed +
          (removedTasks.length ? "\n" + removedTasks.map(t => "Task #" + t.id + " — " + t.url).join("\n") : "") +
          "\nRecorded: " + dateNow());
      }
      console.log("Member left group; deactivated their active posts", { chatId: membership.chat.id, userId: user.id, changed });
    } else if (user && !wasMember && isMember) {
      // Register the new member and send the welcome privately (never in the group chat).
      if (!env.LINK_CHAT_ID || String(membership.chat.id) === String(env.LINK_CHAT_ID)) {
        const rosterChatId = env.LINK_CHAT_ID || membership.chat.id;
        const roster = await load(env, rosterChatId);
        roster.participants = roster.participants || [];
        const existing = roster.participants.find(p => String(p.userId) === String(user.id));
        if (!existing) roster.participants.push({ userId: user.id, name: nameOf(user), username: user.username || "", seenAt: dateNow(), joinedAt: dateNow() });
        else { existing.joinedAt = dateNow(); existing.seenAt = dateNow(); existing.name = nameOf(user); existing.username = user.username || ""; }
        await save(env, rosterChatId, roster);
        // Telegram only lets a bot message someone who has opened the bot. If this fails, stay silent in the group.
        const dm = await telegram(env, "sendMessage", { chat_id: user.id, text: WELCOME_TEXT, disable_web_page_preview: true });
        if (!dm.ok) console.log("Welcome DM not delivered (member has not started the bot)", user.id);
      }
      // Rejoining is allowed. Record the return, but do not automatically reactivate old withdrawn links.
      const leftMembers = await loadGlobal(env, "leftMembers", []);
      let latest = null;
      for (let i = leftMembers.length - 1; i >= 0; i--) {
        if (String(leftMembers[i].userId) === String(user.id) && !leftMembers[i].rejoinedAt) {
          latest = leftMembers[i];
          break;
        }
      }
      if (latest) {
        latest.rejoinedAt = dateNow();
        await saveGlobal(env, "leftMembers", leftMembers.slice(-500));
      }
      if (env.WARNING_CHAT_ID) {
        await reply(env, env.WARNING_CHAT_ID,
          "↩️ MEMBER REJOINED LINKS GROUP\nMember: " + (user.username ? "@" + user.username : ([user.first_name, user.last_name].filter(Boolean).join(" ") || "User")) +
          " (ID " + user.id + ")\nRejoining is allowed. Their previous withdrawn tasks remain closed; they can submit new links normally.");
      }
      console.log("Member rejoined group; access allowed", { chatId: membership.chat.id, userId: user.id });
    }
    return;
  }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;
  const chat = msg.chat, user = msg.from;
  if (user && user.is_bot) return;
  const chatId = chat.id;
  const text = msg.text || msg.caption || "";

  // In the Links chat, asking for the bot, the links, the admins or the rules gets one small click message (it removes itself).
  if (["group", "supergroup"].includes(chat.type) && user && (!env.LINK_CHAT_ID || String(chat.id) === String(env.LINK_CHAT_ID))) {
    const first = (text.trim().split(/\s+/)[0] || "").toLowerCase().replace(/@\w+$/, "");
    const plain = text.trim().toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();
    const ask = GROUP_ASKS[first] || (text.trim().length <= 20 ? WORD_ASKS[plain] : undefined);
    if (ask) {
      const cooldown = await loadGlobal(env, "askCooldown:" + user.id, 0);
      if (Date.now() - cooldown > 60 * 1000) {
        await saveGlobal(env, "askCooldown:" + user.id, Date.now());
        await telegram(env, "deleteMessage", { chat_id: chat.id, message_id: msg.message_id });
        await postClickNotice(env, chat.id, nameOf(user) + " " + ASK_TEXT[ask], ask);
      }
      return;
    }
  }
  // No other bot chatter or command replies in community groups; use the private bot menu instead.
  if (["group", "supergroup"].includes(chat.type) && /^\//.test(text.trim())) return;

  // STAR LINKS AI ASSISTANT: private, admin-only, with short per-admin conversation history.
  const aiCommand = text.match(/^\/ai(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (aiCommand && user) {
    if (chat.type !== "private") {
      return reply(env, chatId, "🔒 Please use /ai in the bot's private chat so admin questions stay private.", msg.message_id);
    }
    const adminChatId = env.LINK_CHAT_ID || chatId;
    if (!(await isAdmin(env, adminChatId, user.id, user.username))) {
      return reply(env, chatId, "🔒 The AI assistant is available to authorized Star Links admins only.");
    }
    const prompt = (aiCommand[1] || "").trim();
    if (!prompt) {
      return reply(env, chatId, "🤖 Star Links AI\n\nAsk me about bot errors, code, features, or debugging.\n\nExample: /ai Explain how the post approval flow works.\n\nThis first version can answer questions, but cannot directly edit GitHub or deploy the Worker.");
    }
    if (!env.AI || typeof env.AI.run !== "function") {
      return reply(env, chatId, "⚙️ AI is not connected yet. In Cloudflare, open this Worker → Settings → Bindings → Add binding → Workers AI, set the variable name to AI, save, then deploy. No paid API key is needed for the free Workers AI allowance.");
    }
    const historyKey = "global:aiHistory:" + String(user.id);
    const history = await loadGlobal(env, historyKey.replace(/^global:/, ""), []);
    const messages = [
      {
        role: "system",
        content: "You are Star Links AI, a careful coding and operations assistant for the Star Links Telegram engagement tracker running on Cloudflare Workers. Help the authorized admin understand, debug, and improve the bot. Be practical and concise. You do not have direct access to the repository, live logs, Telegram account, secrets, or deployment unless explicitly provided in the message. Never claim to have edited, tested, or deployed code when you have not. Ask the admin to share sanitized errors or relevant code when needed. Never ask them to paste API keys, bot tokens, webhook secrets, or personal data. Explain safe, reversible steps and recommend reviewing code changes before deployment."
      },
      ...history,
      { role: "user", content: prompt.slice(0, 3000) }
    ];
    try {
      const result = await env.AI.run("@cf/zai-org/glm-4.7-flash", {
        messages,
        max_tokens: 700,
        temperature: 0.3
      });
      const answer = String(result && (result.response || result.output_text || result.text) || "").trim();
      if (!answer) throw new Error("AI returned an empty response");
      const updated = [...history, { role: "user", content: prompt.slice(0, 3000) }, { role: "assistant", content: answer }].slice(-8);
      await saveGlobal(env, historyKey.replace(/^global:/, ""), updated);
      return reply(env, chatId, "🤖 Star Links AI\n\n" + answer.slice(0, 3500), msg.message_id);
    } catch (err) {
      console.error("Star Links AI request failed:", String(err && err.message || err).slice(0, 300));
      return reply(env, chatId, "⚠️ I couldn't get an AI response right now. Check that the Workers AI binding is enabled and that the free daily allowance has not been exhausted. Please try again later.");
    }
  }
  if (["group", "supergroup"].includes(chat.type) && user && !user.is_bot) {
    const roster = await load(env, chatId);
    roster.participants = roster.participants || [];
    if (!roster.participants.some(p => String(p.userId) === String(user.id))) {
      roster.participants.push({ userId: user.id, name: nameOf(user), username: user.username || "", seenAt: dateNow(), joinedAt: dateNow() });
      await save(env, chatId, roster);
    } else {
      roster.participants = roster.participants.map(p => String(p.userId) === String(user.id) ? { ...p, name: nameOf(user), username: user.username || "", seenAt: dateNow() } : p);
      await save(env, chatId, roster);
    }
  }
  if (chat.type === "private" && user && !text.startsWith("/") && !msg.photo) {
    const handled = await handleEngagementComment(env, chatId, user, text);
    if (handled) return handled;
  }
  if (chat.type === "private" && user && /^\/go(?:@\w+)?\s*$/i.test(text.trim())) return showEngagement(env, chatId, user);
  if (chat.type === "private" && user && (msg.video || (msg.document && /^video\//.test(msg.document.mime_type || "")))) {
    if (!isSundayGeorgia(new Date())) return reply(env, chatId, "💾 The saved-folder check opens every Sunday at 00:00 Georgia time. Send your screen recording then.");
    const media = msg.video || msg.document;
    const evidence = await loadGlobal(env, "evidence", []);
    evidence.push({ id: evidence.length ? Math.max(...evidence.map(e => e.id || 0)) + 1 : 1, userId: user.id, name: nameOf(user), chatId: env.SAVES_CHAT_ID || "private", type: "screen recording/video", fileId: media.file_id, caption: (msg.caption || "").slice(0, 300), messageId: msg.message_id, at: dateNow(), status: "pending_review" });
    await saveGlobal(env, "evidence", evidence);
    return reply(env, chatId, "💾 Saved-folder screen recording received for this week. Thank you!");
  }
  if (chat.type === "private" && user && msg.photo && msg.photo.length) {
    const state = await loadGlobal(env, "proofState:" + user.id, null);
    if (!state || !state.taskId) {
      // No proof pending: saved folders are shown with a screen recording, not a screenshot.
      if (!isSundayGeorgia(new Date())) return reply(env, chatId, "💾 The saved-folder check opens every Sunday at 00:00 Georgia time. Send your screen recording then.");
      return reply(env, chatId, "🎥 Please send a screen recording of your saved folder (scroll through it), not a screenshot.");
    }
    const dataChatId = env.LINK_CHAT_ID || chatId;
    const largest = msg.photo[msg.photo.length - 1];
    const used = await loadGlobal(env, "usedProofImages", []);
    if (used.includes(largest.file_unique_id)) return reply(env, chatId, "⚠️ That exact screenshot was already submitted before. Please send a fresh screenshot for this post.");
    const analysis = await analyseScreenshot(env, largest.file_id);
    state.shots.push({ fileId: largest.file_id, uniqueId: largest.file_unique_id, a: analysis });
    used.push(largest.file_unique_id);
    await saveGlobal(env, "usedProofImages", used.slice(-2000));
    const profileUser = await profileUsernameFor(env, user.id);
    const judged = judgeProof(state.shots, state.comment, profileUser);
    if (judged.verdict === "ok") {
      await setCompletionProof(env, dataChatId, state.taskId, user.id, "verified");
      await saveGlobal(env, "proofState:" + user.id, null);
      return reply(env, chatId, "✅ Verified! Task #" + state.taskId + " is complete: comment, like and save all confirmed. You can post your own link now if you have nothing else outstanding.");
    }
    if (judged.verdict === "not_instagram") {
      await saveGlobal(env, "proofState:" + user.id, { ...state, shots: [] });
      return reply(env, chatId, "🤔 That doesn't look like an Instagram screenshot. Please send a screenshot taken inside the Instagram app.");
    }
    if (judged.verdict === "need_more") {
      await saveGlobal(env, "proofState:" + user.id, state);
      return reply(env, chatId, "📸 Got it. Still needed: " + judged.missing.join(" and ") + ".");
    }
    // verdict === "review": an admin decides.
    const proofs = await loadGlobal(env, "proofs", []);
    const proof = { id: proofs.length ? Math.max(...proofs.map(x => x.id || 0)) + 1 : 1, taskId: state.taskId, userId: user.id, name: displayUser(user), comment: state.comment, fileIds: state.shots.map(x => x.fileId), note: judged.note, status: "pending", at: dateNow() };
    proofs.push(proof);
    await saveGlobal(env, "proofs", proofs.slice(-500));
    await setCompletionProof(env, dataChatId, state.taskId, user.id, "pending_admin");
    await saveGlobal(env, "proofState:" + user.id, null);
    if (env.WARNING_CHAT_ID) {
      await reply(env, env.WARNING_CHAT_ID, "🔎 PROOF NEEDS REVIEW #" + proof.id + "\nMember: " + proof.name + " (ID " + user.id + ")\nTask: #" + proof.taskId + "\nTheir comment: " + proof.comment + "\nWhy: " + proof.note + "\n\nApprove: /proofok " + proof.id + "\nReject: /proofno " + proof.id + " | reason");
      for (const fid of proof.fileIds.slice(0, 4)) await telegram(env, "sendPhoto", { chat_id: env.WARNING_CHAT_ID, photo: fid, caption: "Proof #" + proof.id });
    }
    return reply(env, chatId, "🕵️ I couldn't fully confirm those automatically, so an admin will check them. You'll get a message here once it's reviewed.");
  }
  const deepStart = chat.type === "private" ? text.match(/^\/start(?:@\w+)?(?:\s+(go|post|posts|members|admins|rules|warnings|chat|saves)(?:_(\w+))?)?(?:\s|$)/i) : null;
  if (deepStart && deepStart[1]) {
    const section = deepStart[1].toLowerCase();
    if (deepStart[2]) await markNoticeClicked(env, deepStart[2]);
    if (section === "go" || section === "post") return showEngagement(env, chatId, user);
    if (false) {
      await saveGlobal(env, "postDraft:" + user.id, { state: "awaiting_link", at: dateNow() });
      return reply(env, chatId, "📸 SUBMIT YOUR INSTAGRAM POST\n\nSend your Instagram post or Reel link here privately. Add any special comment instructions after the link (optional).\n\nIf you have engaged with every earlier post (screenshots verified), the bot posts your link in the Links chat straight away. Otherwise it tells you what is still outstanding.");
    }
    if (section === "posts") {
      if (!env.LINK_CHAT_ID) return reply(env, chatId, "⚠️ The Posts menu is not connected yet. The bot admin needs to configure LINK_CHAT_ID in Cloudflare.");
      const data = await load(env, env.LINK_CHAT_ID);
      const nowMs = Date.now();
      const ownOpen = data.tasks.filter(t => isLiveTask(t, nowMs) && String(t.posterId) !== String(user.id) && !hasCompleted(data, t, user.id)).slice(-30).reverse();
      const timeLeft = (deadline) => {
        if (!deadline) return "time not set";
        const diff = new Date(deadline).getTime() - nowMs;
        if (diff <= 0) return "⚠️ overdue";
        const hours = Math.floor(diff / 3600000);
        const minutes = Math.floor((diff % 3600000) / 60000);
        if (hours >= 24) return Math.floor(hours / 24) + "d " + (hours % 24) + "h left";
        if (hours > 0) return hours + "h " + minutes + "m left";
        return minutes + "m left";
      };
      const body = ownOpen.map((t, i) => (i + 1) + ") " + t.url + "\n   ⏳ " + timeLeft(t.deadline) + " · ID #" + t.id + "\n   Report: /done " + t.id + " | your comment").join("\n\n");
      return reply(env, chatId, body ? "📋 YOUR OPEN POSTS\nOne compact list — complete each post within its deadline.\n\n" + body : "💗 You have no open posts to engage with right now.");
    }
    if (!env.LINK_CHAT_ID) return reply(env, chatId, "⚠️ This menu is not connected yet. The bot admin needs to configure LINK_CHAT_ID in Cloudflare.");
    const data = await load(env, env.LINK_CHAT_ID);
    if (section === "rules") return reply(env, chatId, RULES_TEXT);
    if (section === "admins") return reply(env, chatId, "🛡️ STAR LINKS ADMINS\n\n@marriaammi\n@lizal\n@itsimplymartha\n@drlamarya");
    if (section === "warnings") return reply(env, chatId, "🛡️ WARNINGS & REPORTS\n\nUse #WARNING in Star Saves to flag an issue for admin review. Use #IMBACK when returning. These tags do not automatically issue a formal warning. Admins review reports and handle formal warnings.");
    if (section === "chat") return reply(env, chatId, "💬 Star Links Chat — the casual conversation group. Keep normal chatting here; use Links for engagement posts and Saves for weekly evidence.\n\nOpen Chat: " + (env.CHAT_CHAT_URL || "https://t.me/+_IwypUTODNIzNDI6"));
    if (section === "members") {
      const profiles = await loadGlobal(env, "memberProfiles", []);
      return reply(env, chatId, profiles.length
        ? "👥 STAR LINKS COMMUNITY — INSTAGRAM PROFILES\n\n" + profiles.slice(-100).reverse().map(p => (p.name || p.username || "Member") + "\n" + p.url).join("\n\n") + "\n\nAdd or update your profile with /profile followed by your Instagram profile URL."
        : "👥 COMMUNITY INSTAGRAM DIRECTORY\n\nNo Instagram profiles have been registered yet. Add yours with:\n/profile https://www.instagram.com/yourusername/\n\nMembers can then discover and follow each other.");
    }
    const members = (data.participants || []).slice(-100).reverse();
    return reply(env, chatId, members.length ? "👥 MEMBERS SEEN BY THE BOT\n\n" + members.map(p => p.username ? "@" + p.username.replace(/^@/, "") : p.name).join("\n") : "👥 No members have been recorded yet.");
  }
  if (text.startsWith("/start") || text.startsWith("/help") || text.startsWith("/menu")) {
    // Never post menus or welcome text into group chats. Members open the private bot menu from the bot profile/DM.
    if (chat.type !== "private") return;
    if (chat.type === "private") {
      const normalizedUsername = (user.username || "").replace(/^@/, "").toLowerCase();
      if (TRUSTED_ADMIN_USERNAMES.has(normalizedUsername)) {
        const botUsername = await loadGlobal(env, "botUsername", "");
        const botUrl = botUsername ? "https://t.me/" + botUsername : "";
        const adminRows = [
          [{ text: "📸 Post", url: botUrl + "?start=post" }, { text: "📋 Posts", url: botUrl + "?start=posts" }],
          [{ text: "👥 Members", url: botUrl + "?start=members" }, { text: "👩🏻‍💼 Admin", url: botUrl + "?start=admins" }],
          [{ text: "💾 Saves & ⚠️ Warnings", url: "https://t.me/+zvH-bkE_ZT45NTli" }],
          [{ text: "📜 Rules", url: botUrl + "?start=rules" }]
        ];
        return telegram(env, "sendMessage", {
          chat_id: chatId,
          text: "🛠 STAR LINKS ADMIN PANEL\n\n/admin — reopen admin controls\n/report — daily task summary\n/tracked — latest tracked posts privately\n/check TASK_ID — task reports\n/dailycheck — preview who would be warned (/dailycheck run to apply)\n/proofs — screenshots waiting for review (/proofok ID, /proofno ID | reason)\n/warnings — monthly warning summary\n/warn USER_ID | reason — issue a warning\n/reviewposts — pending submissions\n/approve TASK_ID — publish an approved submission\n/reject TASK_ID | reason — reject a submission\n/evidence — review Saves submissions\n/flags — review flagged comments\n\nUse the menu below to navigate the community sections.\n\nGitHub repository: https://github.com/maarch27/lcs-engagement-tracker",
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: adminRows }
        });
      }
      const botUsername = await loadGlobal(env, "botUsername", "");
      const botUrl = botUsername ? "https://t.me/" + botUsername : "";
      const privateMenu = [
        [{ text: "📸 Post", url: botUrl + "?start=post" }, { text: "📋 Posts", url: botUrl + "?start=posts" }],
        [{ text: "👥 Members", url: botUrl + "?start=members" }, { text: "👩🏻‍💼 Admin", url: botUrl + "?start=admins" }],
        [{ text: "💾 Saves & ⚠️ Warnings", url: "https://t.me/+zvH-bkE_ZT45NTli" }],
        [{ text: "📜 Rules", url: botUrl + "?start=rules" }]
      ];
      return telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "💗 STAR LINKS — ENGAGEMENT COMMUNITY\n\nChoose a section below.\n\n📸 Post — privately submit your Instagram post/Reel for admin approval.\n📋 Posts — view assigned links and deadlines.\n👥 Members — discover community Instagram profiles.\n👩🏻‍💼 Admin — contact moderators.\n💾 Saves & Warnings — weekly evidence and reports.\n📜 Rules — read community guidelines.\n\nGitHub repository: https://github.com/maarch27/lcs-engagement-tracker",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: privateMenu }
      });
    }
    if (savesChat(env, chatId)) return; // Keep Saves quiet; evidence is parsed by the dedicated handler above.
    if (env.WARNING_CHAT_ID && String(chatId) === String(env.WARNING_CHAT_ID)) return reply(env, chatId, "🛡️ WARNINGS — ADMIN DESK\n\nWarning alerts and the weekly Saves evidence report appear here.\n/warnings — monthly summary\n/warn USER_ID | reason — issue a warning\n/evidence — review evidence submissions");
    const botUsername = await loadGlobal(env, "botUsername", "");
    const menuText = "💗 STAR LINKS — ENGAGEMENT COMMUNITY\n\nChoose a section below.\n\n📸 Post — privately submit your Instagram post/Reel for admin approval.\n📋 Posts — view assigned links and deadlines.\n👥 Members — discover community Instagram profiles.\n👩🏻‍💼 Admin — contact moderators.\n💾 Saves & Warnings — weekly evidence and reports.\n📜 Rules — read community guidelines.\n\nGitHub repository: https://github.com/maarch27/lcs-engagement-tracker";
    if (botUsername && String(chatId) === String(env.LINK_CHAT_ID)) {
      const botUrl = "https://t.me/" + botUsername;
      const rows = [
        [{ text: "📸 Post", url: botUrl + "?start=post" }, { text: "📋 Posts", url: botUrl + "?start=posts" }],
        [{ text: "👥 Members", url: botUrl + "?start=members" }, { text: "👩🏻‍💼 Admin", url: botUrl + "?start=admins" }],
        [{ text: "💾 Saves & ⚠️ Warnings", url: "https://t.me/+zvH-bkE_ZT45NTli" }],
        [{ text: "📜 Rules", url: botUrl + "?start=rules" }]
      ];
      return telegram(env, "sendMessage", {
        chat_id: chatId, text: menuText, disable_web_page_preview: true,
        reply_markup: { inline_keyboard: rows }
      });
    }
    return reply(env, chatId, menuText + "\n\n⚠️ Menu buttons are not configured yet. Admin: deploy the latest Worker and run /setup?key=SETUP_KEY.");
  }
  if (text.startsWith("/rules")) return reply(env, chatId, RULES_TEXT);
  // Warning/evidence commands are backed by shared KV records so the saves chat and main group can share moderation history.
  if (text.startsWith("/confirm")) {
    if (PROOF_REQUIRED) return reply(env, chatId, "📸 Likes and saves are now confirmed with screenshots instead of /confirm.\n\nSend /done TASK_ID | your comment, then send the 2 screenshots here.");
    const match = text.match(/^\/confirm(?:@\w+)?\s+(\d+)$/);
    if (!match) return reply(env, chatId, "Format: /confirm TASK_ID — use this after you have liked and saved the post.");
    const taskId = Number(match[1]);
    const dataChatId = taskChatIdFor(chat, env);
    const data = await load(env, dataChatId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return reply(env, chatId, `I couldn't find task #${taskId} in this chat.`);
    if (String(task.posterId) === String(user.id)) return reply(env, chatId, "You don't need to engage with your own post.");
    const existing = data.completions.find(c => c.taskId === taskId && String(c.userId) === String(user.id));
    if (existing) {
      existing.likesConfirmed = true;
      existing.saveConfirmed = true;
      existing.confirmedAt = dateNow();
      existing.name = nameOf(user);
    } else {
      data.completions.push({ taskId, userId: user.id, name: nameOf(user), comment: "", likesConfirmed: true, saveConfirmed: true, at: dateNow(), confirmedAt: dateNow() });
    }
    await save(env, dataChatId, data);
    return reply(env, chatId, `💗 Like/save confirmation recorded for task #${taskId}. This is a self-report; the bot cannot verify Instagram actions directly.`);
  }
  if (text.startsWith("/proofs") || text.startsWith("/proofok") || text.startsWith("/proofno")) {
    if (!(await isAdmin(env, env.LINK_CHAT_ID || chatId, user.id, user.username))) return reply(env, chatId, "Only admins can review proofs.");
    const proofs = await loadGlobal(env, "proofs", []);
    if (text.startsWith("/proofs")) {
      const pending = proofs.filter(x => x.status === "pending");
      return reply(env, chatId, pending.length ? "🔎 PROOFS WAITING FOR REVIEW\n\n" + pending.map(x => "#" + x.id + " · " + x.name + " · Task #" + x.taskId + "\n" + x.note + "\n/proofok " + x.id + "   /proofno " + x.id + " | reason").join("\n\n") : "💗 No proofs waiting for review.");
    }
    const ok = text.startsWith("/proofok");
    const m = text.match(ok ? /^\/proofok(?:@\w+)?\s+(\d+)\s*$/ : /^\/proofno(?:@\w+)?\s+(\d+)\s*\|\s*(.+)$/s);
    if (!m) return reply(env, chatId, ok ? "Format: /proofok PROOF_ID" : "Format: /proofno PROOF_ID | reason");
    const proof = proofs.find(x => x.id === Number(m[1]));
    if (!proof) return reply(env, chatId, "I couldn't find that proof.");
    if (proof.status !== "pending") return reply(env, chatId, "That proof was already reviewed (" + proof.status + ").");
    proof.status = ok ? "approved" : "rejected";
    proof.reviewedBy = user.id; proof.reviewedAt = dateNow();
    await saveGlobal(env, "proofs", proofs);
    const dataChatId = env.LINK_CHAT_ID || chatId;
    await setCompletionProof(env, dataChatId, proof.taskId, proof.userId, ok ? "admin_approved" : "rejected");
    if (ok) await sendPrivate(env, proof.userId, "✅ An admin approved your proof for Task #" + proof.taskId + ". It is complete.");
    else {
      await saveGlobal(env, "proofState:" + proof.userId, { taskId: proof.taskId, comment: proof.comment, shots: [], at: dateNow() });
      await sendPrivate(env, proof.userId, "❌ Your proof for Task #" + proof.taskId + " was not accepted.\nReason: " + m[2].trim().slice(0, 300) + "\n\n" + PROOF_ASK);
    }
    return reply(env, chatId, (ok ? "✅ Proof #" : "❌ Proof #") + proof.id + (ok ? " approved." : " rejected.") + " The member was notified privately.");
  }
  if (text.startsWith("/dailycheck")) {
    if (!(await isAdmin(env, env.LINK_CHAT_ID || chatId, user.id, user.username))) return reply(env, chatId, "Only admins can run the daily check.");
    const run = /^\/dailycheck(?:@\w+)?\s+run\s*$/i.test(text.trim());
    const report = await processDailyCheck(env, new Date(), { dryRun: !run });
    return reply(env, chatId, report.slice(0, 3900) + (run ? "" : "\n\nThis was only a preview. Send /dailycheck run to warn people now."));
  }
  if (text.startsWith("/check")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can check a task.");
    const match = text.match(/^\/check(?:@\w+)?\s+(\d+)$/);
    if (!match) return reply(env, chatId, "Format: /check TASK_ID");
    const taskId = Number(match[1]);
    const data = await load(env, taskChatIdFor(chat, env));
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return reply(env, chatId, `I couldn't find task #${taskId} in this chat.`);
    const people = (data.participants || []).filter(p => String(p.userId) !== String(task.posterId));
    const status = people.map(p => {
      const record = data.completions.find(x => x.taskId === taskId && String(x.userId) === String(p.userId));
      const missing = [];
      if (!record || !record.comment || !record.comment.trim()) missing.push("comment");
      if (!record || !record.likesConfirmed) missing.push("like report");
      if (!record || !record.saveConfirmed) missing.push("save report");
      return { name: p.name, userId: p.userId, missing };
    });
    const incomplete = status.filter(x => x.missing.length);
    const complete = status.length - incomplete.length;
    const body = incomplete.length ? incomplete.map(x => `• ${x.name} (ID ${x.userId}): missing ${x.missing.join(", ")}`).join("\n") : "No known active participants are missing reports.";
    return reply(env, chatId, `🔎 Task #${taskId} report status\nPost: ${task.url}\nKnown participants checked: ${status.length}\nAll three reports present: ${complete}\nStill missing reports: ${incomplete.length}\n\n${body}\n\nImportant: this only covers members the bot has seen message in this chat. Like/save statuses are self-reported, not independently verified by Instagram.`);
  }
  if (text.startsWith("/warnings")) {
    const warnings = await loadGlobal(env, "warnings", []);
    const memberRows = monthlyWarnings(warnings, user.id);
    const admin = await isAdmin(env, chatId, user.id, user.username);
    if (!admin) return reply(env, chatId, `⚠️ Your warnings this month: ${memberRows.length}/${MAX_WARNINGS}.${memberRows.length >= MAX_WARNINGS ? "\n‼️ Your posting limit is active until next month." : ""}`);
    const grouped = new Map();
    for (const w of warnings.filter(x => x.month === monthKey())) {
      const key = String(w.userId);
      const current = grouped.get(key) || { name: w.name, count: 0 };
      current.count++;
      grouped.set(key, current);
    }
    const rows = [...grouped.entries()].sort((a,b) => b[1].count-a[1].count).slice(0,50);
    return reply(env, chatId, rows.length ? "‼️ Monthly warnings (" + monthKey() + ")\n\n" + rows.map(([id, v]) => `${v.name} (ID ${id}): ${v.count}/${MAX_WARNINGS}${v.count >= MAX_WARNINGS ? " — POSTING LIMIT ACTIVE" : ""}`).join("\n") : "No warnings this month 💗");
  }
  if (text.startsWith("/warn")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can issue warnings.");
    let target = msg.reply_to_message && msg.reply_to_message.from;
    let reason = "";
    const match = text.match(/^\/warn(?:@\w+)?\s+(\d+)\s*\|\s*(.+)$/s);
    if (match) {
      target = { id: Number(match[1]), first_name: "Member" };
      reason = match[2].trim();
    } else if (msg.reply_to_message && text.match(/^\/warn(?:@\w+)?(?:\s+(.+))?$/s)) {
      reason = (text.match(/^\/warn(?:@\w+)?(?:\s+(.+))?$/s) || [,"No reason provided"])[1] || "No reason provided";
    } else {
      return reply(env, chatId, "Reply to a member's message with /warn reason, or use /warn USER_ID | reason.");
    }
    if (!target || !target.id) return reply(env, chatId, "I couldn't identify that member. Reply to one of their messages or use their numeric Telegram user ID.");
    const warnings = await loadGlobal(env, "warnings", []);
    const count = monthlyWarnings(warnings, target.id).length + 1;
    const warning = { id: warnings.length ? Math.max(...warnings.map(w => w.id || 0)) + 1 : 1, userId: target.id, name: nameOf(target), adminId: user.id, adminName: nameOf(user), reason: reason.slice(0,500), month: monthKey(), at: dateNow(), count };
    warnings.push(warning);
    await saveGlobal(env, "warnings", warnings);
    const limitActive = count >= MAX_WARNINGS;
    await sendPrivate(env, target.id, `‼️ Star Links warning ${count}/${MAX_WARNINGS} for ${monthKey()}\nReason: ${warning.reason}${limitActive ? "\n\n⛔ Your posting limit is now active until the next calendar month. This is not a ban." : ""}`);
    if (limitActive) {
      const limits = await loadGlobal(env, "limits", {});
      limits[String(target.id)] = { untilMonth: monthKey(), reason: "Reached " + MAX_WARNINGS + " warnings in one calendar month", at: dateNow() };
      await saveGlobal(env, "limits", limits);
    }
    const alert = `⚠️ STAR LINKS WARNING RECORDED\nMember: ${warning.name} (ID ${target.id})\nWarnings this month: ${count}/" + MAX_WARNINGS + "\nReason: ${warning.reason}\nIssued by: ${warning.adminName}${limitActive ? "\nPOSTING LIMIT ACTIVE until next month (no ban)." : ""}`;
    if (env.WARNING_CHAT_ID) await reply(env, env.WARNING_CHAT_ID, alert);
    return reply(env, chatId, `‼️ Warning ${count}/${MAX_WARNINGS} recorded for ${warning.name} (ID ${target.id}).${limitActive ? " Posting limit activated until next month; no ban applied." : ""}`);
  }
  if (text.startsWith("/reviewposts")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can review pending posts.");
    const data = await load(env, taskChatIdFor(chat, env));
    const pending = data.tasks.filter(t => t.status === "pending_review").slice(-20).reverse();
    return reply(env, chatId, pending.length
      ? "🕵️ POSTS WAITING FOR REVIEW\n\n" + pending.map(t => "Task #" + t.id + " · " + t.posterName + " (ID " + t.posterId + ")\n" + t.url + "\nApprove: /approve " + t.id + "\nReject: /reject " + t.id + " | reason").join("\n\n")
      : "💗 There are no posts waiting for review.");
  }
  if (text.startsWith("/approve ") || text === "/approve") {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can approve posts.");
    const match = text.match(/^\/approve(?:@\w+)?\s+(\d+)$/);
    if (!match) return reply(env, chatId, "Format: /approve TASK_ID");
    const dataChatId = taskChatIdFor(chat, env);
    const data = await load(env, dataChatId);
    const task = data.tasks.find(t => t.id === Number(match[1]));
    if (!task) return reply(env, chatId, "I couldn't find that task.");
    if (task.status !== "pending_review") return reply(env, chatId, "This post is not waiting for review. Current status: " + (task.status || "legacy/active") + ".");
    task.status = "approved";
    task.reviewedAt = dateNow();
    task.reviewedBy = user.id;
    task.deadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await save(env, dataChatId, data);
    const botUsername = await loadGlobal(env, "botUsername", "");
    const botUrl = botUsername ? "https://t.me/" + botUsername : "";
    const postText = "🔥 STAR LINKS — NEW INSTAGRAM POST\n\n👤 Shared by: " + task.posterName + "\n📸 " + task.url + "\n📝 Instructions: " + (task.instructionText || (task.instruction === "EMOJI_ONLY" ? "Emoji-only comment" : task.instruction === "ALL + REPOST TO X" ? "Like, save, comment and repost to X" : task.instruction === "ALL + REPOST" ? "Like, save, comment and repost" : "Like, save and leave a meaningful, relevant comment")) + "\n\n⏳ Complete within 24 hours.\nTask ID: #" + task.id + "\n\nAfter engaging, open Posts in the bot to report your comment and confirm your like/save.";
    const rows = botUsername ? [
      [{ text: "📸 Post", url: botUrl + "?start=post" }, { text: "📋 Posts", url: botUrl + "?start=posts" }],
      [{ text: "👥 Members", url: botUrl + "?start=members" }, { text: "👩🏻‍💼 Admin", url: botUrl + "?start=admins" }],
      [{ text: "💾 Saves & ⚠️ Warnings", url: "https://t.me/+zvH-bkE_ZT45NTli" }],
      [{ text: "📜 Rules", url: botUrl + "?start=rules" }]
    ] : [];
    const keyboard = rows.length ? { reply_markup: { inline_keyboard: rows } } : {};
    const publishChatId = env.SAVES_CHAT_ID || task.chatId || dataChatId;
    const publishResponse = await telegram(env, "sendMessage", { chat_id: publishChatId, text: postText, disable_web_page_preview: false, ...keyboard });
    let publishResult = null;
    try { publishResult = await publishResponse.clone().json(); } catch {}
    if (publishResult && publishResult.ok && publishResult.result) {
      task.publishedChatId = publishChatId;
      task.publishedMessageId = publishResult.result.message_id;
      await save(env, dataChatId, data);
    }
    await sendPrivate(env, task.posterId, "✅ Your Instagram post has been approved and published in Star Saves!\n\n" + task.url + "\nTask ID: #" + task.id + "\nMembers can find the link in the Saves chat and the private Posts menu.");
    return reply(env, chatId, "✅ Task #" + task.id + " approved and published. The poster was notified privately.");
  }
  if (text.startsWith("/reject ") || text === "/reject") {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can reject posts.");
    const match = text.match(/^\/reject(?:@\w+)?\s+(\d+)\s*\|\s*(.+)$/s);
    if (!match) return reply(env, chatId, "Format: /reject TASK_ID | reason");
    const dataChatId = taskChatIdFor(chat, env);
    const data = await load(env, dataChatId);
    const task = data.tasks.find(t => t.id === Number(match[1]));
    if (!task) return reply(env, chatId, "I couldn't find that task.");
    if (task.status !== "pending_review") return reply(env, chatId, "This post is not waiting for review. Current status: " + (task.status || "legacy/active") + ".");
    task.status = "rejected";
    task.reviewedAt = dateNow();
    task.reviewedBy = user.id;
    task.reviewReason = match[2].trim().slice(0,300);
    await save(env, dataChatId, data);
    await sendPrivate(env, task.posterId, "❌ Your Instagram post was not approved.\nReason: " + task.reviewReason + "\nYou may correct the issue and submit a valid post link when eligible.");
    return reply(env, chatId, "❌ Task #" + task.id + " rejected. The poster was notified privately.");
  }
  if (text.startsWith("/approvepost")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can approve early posts.");
    const match = text.match(/^\/approvepost(?:@\w+)?\s+(\d+)$/);
    if (!match) return reply(env, chatId, "Format: /approvepost USER_ID");
    const approvals = await loadGlobal(env, "postApprovals", {});
    approvals[String(match[1])] = { approvedBy: user.id, at: dateNow(), used: false };
    await saveGlobal(env, "postApprovals", approvals);
    return reply(env, chatId, `✅ One early-post approval is ready for Telegram user ID ${match[1]}. It will be used on their next Instagram link.`);
  }
  if (text.startsWith("/evidence") || text.startsWith("/review")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "Only admins can review evidence.");
    const evidence = await loadGlobal(env, "evidence", []);
    const rows = evidence.slice(-15).reverse();
    return reply(env, chatId, rows.length ? "📸 Recent evidence submissions (manual review)\n\n" + rows.map(e => `Evidence #${e.id} · ${e.name} (ID ${e.userId})\nType: ${e.type} · ${e.at}\n${e.caption || "No caption"}${e.fileId ? "\nTelegram file ID saved" : ""}`).join("\n\n") : "No evidence submissions recorded yet.");
  }
  // Saves-chat notices are sent to the admin warning desk for review; they do not issue automatic warnings.
  if (savesChat(env, chatId) && /#(?:WARNING|IMBACK)\b/i.test(text)) {
    const kind = /#WARNING\b/i.test(text) ? "WARNING" : "IMBACK";
    const repliedUser = msg.reply_to_message && msg.reply_to_message.from;
    const usernameMatch = text.match(/@([A-Za-z0-9_]{5,32})/);
    const target = repliedUser && !repliedUser.is_bot ? repliedUser : (kind === "IMBACK" ? user : null);
    const targetName = target ? nameOf(target) : (usernameMatch ? "@" + usernameMatch[1] : "Unidentified member");
    const reason = text.replace(/#(?:WARNING|IMBACK)\b/ig, "").trim().slice(0,500);
    const notices = await loadGlobal(env, "savesNotices", []);
    const record = {
      id: notices.length ? Math.max(...notices.map(n => n.id || 0)) + 1 : 1,
      kind, userId: target ? target.id : null, username: usernameMatch ? usernameMatch[1] : (target && target.username) || "",
      name: targetName, reporterId: user.id, reporterName: nameOf(user), reason,
      chatId, messageId: msg.message_id, month: monthKey(), at: dateNow(), status: "pending_admin_review"
    };
    notices.push(record);
    await saveGlobal(env, "savesNotices", notices);
    if (env.WARNING_CHAT_ID) {
      await reply(env, env.WARNING_CHAT_ID,
        (kind === "WARNING" ? "⚠️ SAVES CHAT WARNING FLAG" : "💗 MEMBER RETURNED — #IMBACK") +
        "\nMember: " + targetName + (target && target.id ? " (ID " + target.id + ")" : "") +
        "\nReported by: " + nameOf(user) + "\nDetails: " + (reason || "No additional details") +
        "\nMonth: " + record.month + "\nNotice ID: #" + record.id +
        "\nAction: admin review required. Use /warn USER_ID | reason to issue a formal warning; this tag alone does not issue one.");
    }
    if (kind === "WARNING") {
      return; // Keep the Saves chat silent; admins receive the notice in the warning desk.
    }
    return; // Keep the Saves chat silent; admins receive the notice in the warning desk.
  }
  // Saves chat is an evidence-only room: record Instagram links as evidence, never as engagement tasks.
  if (savesChat(env, chatId) && IG_RE.test(text)) {
    IG_RE.lastIndex = 0;
    const links = text.match(IG_RE) || [];
    const evidence = await loadGlobal(env, "evidence", []);
    for (const rawLink of links) {
      const link = rawLink.replace(/[.,!?]+$/g, "");
      evidence.push({ id: evidence.length ? Math.max(...evidence.map(e => e.id || 0)) + 1 : 1, userId: user.id, name: nameOf(user), chatId, type: "Instagram link", url: link, caption: text.slice(0,300), messageId: msg.message_id, at: dateNow(), status: "pending_review" });
    }
    await saveGlobal(env, "evidence", evidence);
    return; // Evidence is stored silently; no public acknowledgement.
  }
  // Save-chat evidence mode: record incoming images/videos/documents without cluttering the chat with bot replies.
  if (savesChat(env, chatId) && (msg.photo || msg.video || msg.document || msg.animation || msg.video_note)) {
    const evidence = await loadGlobal(env, "evidence", []);
    const fileId = msg.photo ? msg.photo[msg.photo.length - 1].file_id : (msg.video || msg.document || msg.animation || msg.video_note || {}).file_id;
    const type = msg.photo ? "screenshot/photo" : (msg.video || (msg.document && /^video\//.test(msg.document.mime_type || ""))) ? "screen recording/video" : msg.video_note ? "video note" : msg.animation ? "animation" : "document";
    evidence.push({ id: evidence.length ? Math.max(...evidence.map(e => e.id || 0)) + 1 : 1, userId: user.id, name: nameOf(user), chatId, type, fileId, caption: (msg.caption || "").slice(0,300), messageId: msg.message_id, at: dateNow(), status: "pending_review" });
    await saveGlobal(env, "evidence", evidence);
    return; // Evidence is stored silently; no public acknowledgement.
  }
  if (text.startsWith("/left")) {
    if (!(await isAdmin(env, env.LINK_CHAT_ID || chatId, user.id, user.username))) return reply(env, chatId, "This command is available to Star Links admins only.");
    const leftMembers = await loadGlobal(env, "leftMembers", []);
    const rows = leftMembers.slice(-30).reverse();
    return reply(env, chatId, rows.length
      ? "🚪 MEMBERS WHO LEFT LINKS — latest 30\n\n" + rows.map(m => {
          const label = m.username ? "@" + m.username : (m.name || "User");
          const tasks = (m.tasks || []).map(t => "#" + t.id).join(", ");
          return label + " (ID " + m.userId + ")\nLeft: " + m.at + "\nWithdrawn tasks: " + (tasks || "none recorded");
        }).join("\n\n") + "\n\nTheir active tasks are withdrawn and their Saves cards are deleted when possible."
      : "No member departures recorded yet.");
  }
  if (text.startsWith("/tracked") || text.startsWith("/remove")) {
    if (!(await isAdmin(env, env.LINK_CHAT_ID || chatId, user.id, user.username))) return reply(env, chatId, "This command is available to Star Links admins only.");
    const data = await load(env, taskChatIdFor(chat, env));
    if (text.startsWith("/remove")) {
      const match = text.match(/^\/remove(?:@\w+)?\s+(\d+)$/);
      if (!match) return reply(env, chatId, "Format: /remove TASK_ID");
      const taskId = Number(match[1]);
      const index = data.tasks.findIndex(t => t.id === taskId);
      if (index < 0) return reply(env, chatId, `I couldn't find task #${taskId}.`);
      const removed = data.tasks.splice(index, 1)[0];
      data.completions = data.completions.filter(c => c.taskId !== taskId);
      await save(env, taskChatIdFor(chat, env), data);
      const dm = await telegram(env, "sendMessage", { chat_id: user.id, text: `🗑 Task #${taskId} has been removed from tracking.\nPost: ${removed.url}`, disable_web_page_preview: true });
      if (!dm.ok) return reply(env, chatId, "Task removed, but I couldn't DM you. Please start the bot privately with /start.");
      return reply(env, chatId, `✅ Task #${taskId} removed. Details sent to your bot chat.`);
    }
    const rows = data.tasks.slice(-30).reverse();
    const report = rows.length
      ? "📌 Tracked posts · latest 30\n\n" + rows.map(t => {
          const done = data.completions.filter(x => x.taskId === t.id && x.comment && x.comment.trim() && x.likesConfirmed && x.saveConfirmed);
          const overdue = t.deadline && Date.now() > new Date(t.deadline).getTime();
          return `Task #${t.id} · ${t.posterName} · ${t.instruction}\nStatus: ${done.length ? "Completion reported (self-reported)" : overdue ? "⚠️ OVERDUE — no report" : "⏳ Awaiting engagement"}\nDue: ${t.deadline ? formatGeorgian(t.deadline) : "Not set"}\nReports: ${done.length}\n${t.url}`;
        }).join("\n\n") + "\n\nAdmin control: use /remove TASK_ID in the group to stop tracking a post."
      : "📌 No tracked posts yet."
    const dm = await telegram(env, "sendMessage", { chat_id: user.id, text: report, disable_web_page_preview: true });
    if (!dm.ok) return reply(env, chatId, "I couldn't send the tracked-post list privately. Open the bot and send /start first, then run /tracked again in the group.");
    return reply(env, chatId, "📩 I sent the tracked-post list to your private bot chat.");
  }
  if (text.startsWith("/admin") || text.startsWith("/report") || text.startsWith("/flags")) {
    if (!(await isAdmin(env, chatId, user.id, user.username))) return reply(env, chatId, "This command is available to group admins only.");
    const adminDataChatId = chat.type === "private" && env.LINK_CHAT_ID ? env.LINK_CHAT_ID : chatId;
    const data = await load(env, adminDataChatId);
    if (text.startsWith("/admin")) return reply(env, chatId,
      "🛠 Admin controls\n/report — daily task and completion summary\n/flags — latest 20 flags for manual review\n/tracked — privately view tracked posts\n/warnings — monthly warning summary\n/warn USER_ID | reason — issue a warning (or reply to a member's message with /warn reason)\n/approvepost USER_ID — approve one early post\n/evidence — list recent screenshot/screen-recording submissions\n/check TASK_ID — check who has not reported each action\n/dailycheck — preview the 21:00 check (/dailycheck run to apply)\n\nAt 4 warnings in a calendar month, a posting limit is applied until next month and the member/admins are notified. No auto-ban. Links from members who still owe engagement are deleted automatically. Instagram likes/saves are not independently verified.");
    if (text.startsWith("/flags")) {
      const rows = data.flags.slice(-20).reverse();
      return reply(env, chatId, rows.length ? "🔎 Recent flags (manual review):\n\n" + rows.map(f => `Flag #${f.id} · ${f.name}\n${f.reason}\n${f.at}`).join("\n\n") + "\n\nNo automatic bans are applied." : "No flagged comments to review 💗");
    }
    const today = new Date().toISOString().slice(0, 10);
    const taskCount = data.tasks.filter(t => t.at.slice(0,10) === today).length;
    const doneCount = data.completions.filter(c => c.at.slice(0,10) === today).length;
    const openCount = data.tasks.filter(t => !data.completions.some(c => c.taskId === t.id && c.comment && c.comment.trim() && c.likesConfirmed && c.saveConfirmed)).length;
    const flags = data.flags.filter(f => f.at.slice(0,10) === today);
    return reply(env, chatId, `📊 Star Links daily report (UTC)\nTasks posted today: ${taskCount}\nCompletion self-reports today: ${doneCount}\nUnreported task entries: ${openCount}\nFlags today: ${flags.length}\n\nCompletion is self-reported; likes/saves are not independently verified.`);
  }
  if (text.startsWith("/tasks") || text.startsWith("/posts")) {
    const dataChatId = taskChatIdFor(chat, env);
    const data = await load(env, dataChatId);
    const nowMs = Date.now();
    const ownOpen = data.tasks.filter(t => isLiveTask(t, nowMs) && String(t.posterId) !== String(user.id) && !hasCompleted(data, t, user.id)).slice(-30).reverse();
    return reply(env, chatId, ownOpen.length ? "📋 Your unreported tasks (including overdue posts — please catch up on all of them):\n\n" + ownOpen.map(t => `#${t.id} · ${t.instruction} · posted by ${t.posterName}\n${t.deadline && Date.now() > new Date(t.deadline).getTime() ? "⚠️ OVERDUE — please complete this task" : "⏳ Deadline"}: ${t.deadline ? formatGeorgian(t.deadline) : "Check with an admin"}\n${t.url}`).join("\n\n") : "You have no open tasks recorded here 💗")
  }
  if (text.startsWith("/done")) {
    const match = text.match(/^\/done(?:@\w+)?\s+(\d+)\s*\|\s*(.+)$/s);
    if (!match) return reply(env, chatId, "Format: /done TASK_ID | the meaningful comment you left");
    const taskId = Number(match[1]), comment = match[2].trim();
    const dataChatId = taskChatIdFor(chat, env);
    const data = await load(env, dataChatId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return reply(env, chatId, `I couldn't find task #${taskId} in this chat. Use /tasks.`);
    if (task.posterId === user.id) return reply(env, chatId, "You can't mark your own post as an engagement task you completed.");
    const admin = await isAdmin(env, chatId, user.id, user.username);
    const normalized = comment.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
    const wordCount = normalized.split(/\s+/).filter(Boolean).length;
    const generic = GENERIC.has(normalized) || wordCount < MIN_COMMENT_WORDS;
    if (generic && task.instruction !== "EMOJI_ONLY" && !admin) {
      const flag = { id: data.flags.length + 1, chatId, userId: user.id, name: nameOf(user), reason: `Task #${taskId}: possibly short/generic comment: ${comment.slice(0,180)}`, at: dateNow() };
      data.flags.push(flag); await save(env, dataChatId, data);
      return reply(env, chatId, `⚠️ Your completion for task #${taskId} was flagged for admin review because the comment may be too short or generic. Please submit a specific, relevant comment. Likes and saves are still required.`);
    }
    // Record the comment report, but explicitly ask members to confirm likes and saves too.
    const previous = data.completions.find(c => c.taskId === taskId && String(c.userId) === String(user.id));
    data.completions = data.completions.filter(c => !(c.taskId === taskId && String(c.userId) === String(user.id)));
    data.completions.push({ taskId, userId: user.id, name: nameOf(user), comment: comment.slice(0,500), likesConfirmed: !!(previous && previous.likesConfirmed), saveConfirmed: !!(previous && previous.saveConfirmed), proofStatus: PROOF_REQUIRED ? undefined : (previous && previous.proofStatus), at: dateNow(), confirmedAt: previous && previous.confirmedAt });
    await save(env, dataChatId, data);
    if (PROOF_REQUIRED) {
      await saveGlobal(env, "proofState:" + user.id, { taskId, comment: comment.slice(0, 500), shots: [], at: dateNow() });
      return reply(env, chatId, "💗 Comment recorded for task #" + taskId + ".\n\n" + PROOF_ASK);
    }
    return reply(env, chatId, `💗 Comment report recorded for task #${taskId}.\n\n⚠️ After liking and saving, send /confirm ${taskId} to record those actions too.\n\nThe bot cannot verify Instagram likes or saves directly, so these records are self-reports, not proof.`);
  }
  if (chat.type === "private" && text.startsWith("/profile")) {
    const match = text.match(/^\/profile(?:@\w+)?\s+(https?:\/\/\S+)/i);
    if (!match) return reply(env, chatId, "Format: /profile https://www.instagram.com/yourusername/");
    const profileUrl = cleanInstagramUrl(match[1]);
    if (!/^https:\/\/www\.instagram\.com\/[A-Za-z0-9._]+\/$/i.test(profileUrl)) return reply(env, chatId, "Please send your Instagram profile URL, not a post or Reel URL. Example: /profile https://www.instagram.com/yourusername/");
    const profiles = await loadGlobal(env, "memberProfiles", []);
    const next = profiles.filter(p => String(p.userId) !== String(user.id));
    next.push({ userId: user.id, name: displayUser(user), username: user.username || "", url: profileUrl, at: dateNow() });
    await saveGlobal(env, "memberProfiles", next);
    return reply(env, chatId, "✅ Your Instagram profile has been added to the Members directory. Update it anytime with /profile followed by your new profile URL.");
  }
  if (chat.type === "private") {
    const draft = await loadGlobal(env, "postDraft:" + user.id, null);
    if (draft && draft.state === "awaiting_link" && !text.startsWith("/")) {
      IG_RE.lastIndex = 0;
      if (IG_RE.test(text)) { IG_RE.lastIndex = 0; await reply(env, chatId, "🔎 Checking your engagement… one moment."); }
      IG_RE.lastIndex = 0;
      const result = await submitLink(env, user, text);
      if (result.status === "invalid") return reply(env, chatId, result.text);
      await saveGlobal(env, "postDraft:" + user.id, null);
      if (result.status === "added") await saveGlobal(env, "engageState:" + user.id, null);
      await reply(env, chatId, result.text);
      if (result.status === "owed") return showEngagement(env, chatId, user);
      return;
    }
  }
  if (chat.type === "private") {
    if (text.trim() && env.WARNING_CHAT_ID) {
      const sender = displayUser(user) + " (Telegram ID " + user.id + ")";
      await reply(env, env.WARNING_CHAT_ID, "📩 PRIVATE BOT MESSAGE — ADMIN REVIEW\nFrom: " + sender + "\n\n" + text.slice(0, 3500) + "\n\nReply to this user in their private bot chat if follow-up is needed.");
      return reply(env, chatId, "💌 Your message has been sent to the Star Links admin team. Please do not send passwords or sensitive information here.");
    }
    return;
  }
  if (!["group", "supergroup"].includes(chat.type)) return;
  IG_RE.lastIndex = 0;
  const links = text.match(IG_RE);
  if (!links || !user) return;
  const postLinks = links.map(cleanInstagramUrl).filter(link => /^https:\/\/www\.instagram\.com\/(?:p|reel|tv)\/[^/]+\/$/i.test(link));
  if (!postLinks.length) return; // Ignore unrelated/invalid group messages without bot replies.
  // Links belong in the bot, not in the chat: the message disappears, the link is checked, and the member is told privately.
  const del = await telegram(env, "deleteMessage", { chat_id: chatId, message_id: msg.message_id });
  if (!del.ok) console.error("Could not delete link message. Make the bot a group admin with the Delete messages permission.");
  const result = await submitLink(env, user, text);
  if (result.status === "added") return; // The board shows it; no extra chatter.
  const botUsername = await loadGlobal(env, "botUsername", "");
  const dmText = result.status === "owed"
    ? "⚠️ Your link was removed. Engage first, then drop yours.\n\nYou skipped these post(s):\n" + result.owed.slice(0, 15).map((t, i) => (i + 1) + ") " + t.url).join("\n") + "\n\nTap the button and I will take you through them."
    : "⚠️ Your link was removed. " + result.text;
  const dm = await telegram(env, "sendMessage", { chat_id: user.id, text: dmText, disable_web_page_preview: true, ...(botUsername ? { reply_markup: { inline_keyboard: [[{ text: "👉 Open the bot", url: botLink(botUsername, "go") }]] } } : {}) });
  if (!dm.ok) {
    await postClickNotice(env, chatId, nameOf(user) + " your link wasn't added. Tap below to see why 👇", "go");
  }
}
