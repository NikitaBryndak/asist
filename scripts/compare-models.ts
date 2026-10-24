/**
 * Offline model comparison for one Kyiv day: digests the same posts with several OpenRouter models and prints
 * model, latency, news count, script length and a sample. Sends nothing to Telegram and stores nothing.
 * Usage: OPENROUTER_API_KEY=... npx tsx scripts/compare-models.ts 2026-10-23 deepseek/deepseek-v3.2 google/gemini-2.5-flash
 */
import { kyivDayLabel, kyivDayWindow } from "../src/day-window.js";
import { buildDigest, type DigestInputPost } from "../src/digest.js";
import { resolveChannels } from "../src/channels.js";
import { scrapeChannel } from "../src/scrape.js";

try {
    process.loadEnvFile(".env.local");
} catch {
    // fall back to the real environment
}

const [day, ...models] = process.argv.slice(2);
const window = day ? kyivDayWindow(day) : null;
if (!window || models.length === 0) {
    console.error("Usage: npx tsx scripts/compare-models.ts YYYY-MM-DD <model> [model…]");
    process.exit(1);
}

const posts: DigestInputPost[] = [];
for (const channel of resolveChannels()) {
    const result = await scrapeChannel(channel, window.sinceMs, 80, window.untilMs);
    if (result.error) console.log(`[compare] ${channel}: ${result.error}`);
    posts.push(...result.posts.map((post) => ({ ...post, label: channel })));
}
console.log(`[compare] ${day}: ${posts.length} posts, ${posts.reduce((sum, post) => sum + post.text.length, 0)} chars`);

const label = kyivDayLabel(window.day);
for (const model of models) {
    const started = Date.now();
    try {
        const digest = await buildDigest(posts, 24, `за ${label}`, label, model);
        const links = digest.news.reduce((sum, item) => sum + item.links.length, 0);
        const first = digest.news[0];
        console.log(
            JSON.stringify({
                model,
                ms: Date.now() - started,
                news: digest.news.length,
                links,
                scriptChars: digest.script.length,
                headline: digest.headline,
                sample: first ? `${first.title} — ${first.summary.slice(0, 120)}` : null,
            }),
        );
    } catch (error) {
        console.log(JSON.stringify({ model, ms: Date.now() - started, error: error instanceof Error ? error.message.slice(0, 200) : String(error) }));
    }
}
