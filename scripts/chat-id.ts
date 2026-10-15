/**
 * Lists every private chat that has messaged your bot (Telegram keeps updates ~24 h), one per person.
 * 1) Put TELEGRAM_BOT_TOKEN in .env.local  2) each person sends the bot /start  3) npm run chat-id
 * Put the ids, comma separated, into TELEGRAM_CHAT_IDS (the first one is the owner and gets failure notices).
 */
import { getUpdates } from "../src/telegram.js";

try {
    process.loadEnvFile(".env.local");
} catch {
    // fall back to the real environment
}

const chats = new Map<number, string>();
for (const update of await getUpdates()) {
    const chat = update.message?.chat;
    if (chat?.type === "private") chats.set(chat.id, chat.first_name ?? chat.username ?? "?");
}
if (chats.size === 0) {
    console.error("Не знайдено повідомлень. Нехай кожен надішле боту /start і повторіть.");
    process.exit(1);
}
for (const [id, name] of chats) console.log(`${id}  ${name}`);
console.log(`\nTELEGRAM_CHAT_IDS=${[...chats.keys()].join(",")}`);
