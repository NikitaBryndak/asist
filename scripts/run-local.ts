/** Runs the whole pipeline locally against real services (reads .env.local). Usage: npm run digest:local [-- hours] */
import { notifyFailure, runDigest } from "../src/run.js";

try {
    process.loadEnvFile(".env.local");
} catch {
    // fall back to the real environment
}

const hours = Number(process.argv[2]) || 24;
try {
    console.log(JSON.stringify(await runDigest(hours), null, 2));
} catch (error) {
    console.error(error);
    await notifyFailure(error);
    process.exit(1);
}
