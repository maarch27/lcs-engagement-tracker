# lcs-engagement-tracker
LCS Engagement Tracker helps manage our creator engagement community by tracking daily participation, reminding members to engage, flagging skipped tasks and low-quality comments, monitoring link submissions, and generating daily reports. Built to encourage genuine, meaningful engagement, accountability, and fair community rules.


## Admin behavior

- Admins can post normal messages and Instagram links without the bot blocking or deleting their posts.
- Instagram links posted in the group are recorded as tasks for members.
- Admins can use `/admin`, `/report`, and `/flags`.
- `/flags` shows potentially weak/generic completion comments for manual review. Flags are not proof of a violation.
- The bot never bans anyone. It does delete a link dropped by a member who still owes engagement on other members' posts ("engage first, then drop"), and tells them privately why. Admins are exempt. There is no grace period: a member must finish every open post (the full 48-hour session) before any link of theirs is accepted. Set `ENGAGE_GRACE_HOURS` to allow a short grace.
- Every day at 21:00 Georgia time the bot checks every link older than 24 hours, warns members who did not engage (privately), and posts the list to the admin desk and the Saves chat (set `DAILY_REPORT_CHAT_ID`, comma separated, to choose where). Links stay open for catch-up for 48 hours, then close.
- `/dailycheck` (private chat, admins) previews who would be warned. `/dailycheck run` applies it immediately.
- The bot must be a **group admin with the Delete messages permission** in the Links chat, otherwise it cannot remove links or see join events.
- `/done TASK_ID | comment` records a self-report. The bot cannot independently verify Instagram likes or saves.

## Free Cloudflare Workers webhook version

The `cloudflare-worker.js` file is the webhook-based version intended for Cloudflare Workers. The existing `bot.py` is the Python long-polling version; do not run both against the same Telegram bot token at the same time.

### Setup

1. In Cloudflare, create a Worker and paste the full contents of `cloudflare-worker.js` into its editor, then deploy it.
2. In **Storage & databases → KV**, create a KV namespace and add it to the Worker as a binding named exactly `LCS_DATA`.
3. In the Worker settings, add these encrypted secrets:
   - `TELEGRAM_BOT_TOKEN`: your bot token from BotFather. Never commit it to this repository.
   - `WEBHOOK_SECRET`: a random 32-character string using letters, numbers, underscores, or hyphens.
   - `SETUP_KEY`: a different long random secret used only once to register the webhook.
4. Copy the deployed Worker URL. Open `<WORKER_URL>/setup?key=<SETUP_KEY>` once, replacing the placeholders locally. The response should show Telegram's `"ok": true`. Do not share the setup URL. Then remove the `SETUP_KEY` secret from Worker settings so the setup route can no longer be used.
5. Add the bot to your Telegram group. To read ordinary group messages and Instagram links, open @BotFather, use `/setprivacy`, select the bot, choose **Disable**, and remove/re-add the bot to the group if needed. Grant the bot the group access it needs.
6. Test `/start`, `/admin`, `/tasks`, and `/report` in the group.
7. Deploy with `wrangler deploy` (or paste the code in the dashboard). `wrangler.jsonc` sets the three schedules; if you manage them in the dashboard instead, use exactly these (Cloudflare cron runs in UTC):
   - `0 17 * * *` — the daily engagement check at 21:00 Georgia time (UTC+4).
   - `0 20 * * SAT` — opens Star Saves at Sunday 00:00 Georgia time.
   - `0 20 * * SUN` — closes Star Saves at Monday 00:00 Georgia time and sends the weekly evidence report.
   Remove the old hourly (`0 * * * *`) and `30 19 * * *` schedules. They are ignored now.
8. Set the Worker variables `LINK_CHAT_ID` (Links chat), `WARNING_CHAT_ID` (admin desk) and `SAVES_CHAT_ID`.

### How it works now (board + bot page)

- The Links chat holds one **board** message (edited in place, pinned) listing every open post, with a button **Engage & drop your link** that opens the bot.
- In the bot, each member sees the posts they still owe one at a time: like it, write a comment of at least 3 words (emojis only if the post says emoji only), send that comment to the bot. A different comment is needed for each post. When nothing is left, the bot asks for their own link, checks it and adds it to the board.
- Links dropped straight into the Links chat vanish. If the member is eligible the link is added to the board; otherwise they get a private warning with a button to the bot that shows the posts they skipped. If the bot cannot message them, a short notice appears and is cleaned up automatically.
- When someone writes `bot`, `links`, `admins`, `rules` or `/start`, `/admins`, `/rules` in the Links chat, their message is removed and the bot posts one small message with a button that opens the bot. That message deletes itself 10 minutes after it was posted, or 10 minutes after the button was clicked. It needs the `*/5 * * * *` schedule (already in `wrangler.jsonc`; the free plan allows 5 schedules per account).
- While the bot checks a link it says so, then either adds the post or privately lists the exact posts the member skipped.
- Links are open Monday to Saturday (Georgia time). Sunday is Saves day: members send a **screen recording** of their saved folder in Star Saves or to the bot (screenshots do not count). On Monday 00:00 Georgia the admin desk gets the list of who sent one and who did not.
- Warnings: 4 in a calendar month (`MAX_WARNINGS` in the code) means a posting limit until next month. It is not a ban.
- The daily 21:00 Georgia check lists who did not engage (admin desk and Saves chat) and warns them privately.
- Instagram does not let any bot see likes, comments or saves, so all of this relies on members' own reports. Admins can spot-check.

### Older one-tap card mode and optional screenshot proof

- Every post becomes a card with a **✅ I engaged** button. Members tap it after liking, saving and commenting. Nothing to type. A link dropped by an eligible member is replaced by this card. Make sure `callback_query` updates are on: run `/setup?key=SETUP_KEY` again after deploying.
- Taps are the member's word; the bot cannot check Instagram. The daily 21:00 check lists everyone who did not tap.
- Set `REQUIRE_PROOF` to `1` to demand screenshot proof instead (details below).

### Screenshot proof (optional, `REQUIRE_PROOF=1`)

- `/done TASK_ID | comment` makes the bot ask for 2 screenshots in the private chat: the post with the red heart and filled save icon, and the member's comment. The bot reads them with Cloudflare Workers AI (Llama 4 Scout), checks the comment matches what was reported and, if the member registered `/profile`, that the username matches. If it is sure, the task counts as complete. If not, the screenshots go to the admin desk: `/proofs`, `/proofok ID`, `/proofno ID | reason`.
- Needs the Workers AI binding named `AI` (Worker → Settings → Bindings). Without it every proof goes to admin review.
- The same screenshot file cannot be reused.
- Members can submit their own link privately (menu → Post). The bot posts it in the Links chat itself once every earlier post is verified. Links dropped directly in the group are deleted if the member still owes engagement.
- AI screenshot checks are not foolproof and have not been tested on real Instagram screenshots yet. Try it on a test bot first.

### Important limitations

- This Worker uses Cloudflare KV to store task data. KV is suitable for a small community prototype, but writes are not transactional and simultaneous updates can race.
- Completion is self-reported; the bot cannot confirm Instagram likes/saves through Telegram.
- The Worker code is prepared but has not yet been deployed or tested against your live Telegram bot.
- Cloudflare free-plan limits and account requirements can change; check your dashboard before deployment.


## Deadline-based prototype branch

A separate prototype is being prepared on the `nightly-deadline-review` branch. It adds `deadline_bot.py`, a 24-hour per-link deadline, and a nightly pending-review queue using Georgia time. See `DEADLINE_BOT_SETUP.md` for configuration, limitations, and safe rollout steps.

This prototype is not live just because it is in GitHub. Do not run it with the same token as the current bot until the existing deployment has been identified and safely stopped. It requires a Python host with persistent storage and the `TELEGRAM_BOT_TOKEN` secret configured outside GitHub.
