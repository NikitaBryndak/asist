/**
 * Prints the chat id of the most recent private message sent to your bot.
 * 1) Put TELEGRAM_BOT_TOKEN in .env.local  2) message your bot (e.g. /start)  3) npm run chat-id
 */
import { getUpdates } from "../src/telegram.js";

try {
    process.loadEnvFile(".env.local");
} catch {
    // fall back to the real environment
}

const updates = (await getUpdates()).filter((u) => u.message?.chat.type === "private");
const latest = updates.at(-1)?.message?.chat;
if (!latest) {
    console.error("Не знайдено повідомлень. Надішліть боту повідомлення в Telegram і повторіть.");
    process.exit(1);
}
console.log(`TELEGRAM_CHAT_ID=${latest.id}  (${latest.first_name ?? latest.username ?? "?"})`);
