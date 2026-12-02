import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

// MIMIR_BACKEND_OFF=1 in a deployment's env turns every job below into a no-op (the old testnet backend).
// Node actions (oracle, council, watchdog, creator) are what the Convex compute quota pays for: keep them sparse.
// Sized for Convex's free plan (1M function calls and ~20 GB-hours of action compute a month): Node actions (oracle,
// council, trader, watchdog, launch) are the expensive part, so they run hourly or close to it; the indexer is a plain
// action every 2 minutes (~22k runs a month). User actions still index at once through markets:poke.
// User actions still trigger instant indexing via markets:poke.
const crons = cronJobs();
crons.interval("discovery cleanup", { hours: 6 }, internal.discovery.sweep, {});
// The X Layer indexer every 60s (~43k calls/mo).
crons.interval("xlayer indexer", { minutes: 2 }, internal.indexer.sync, { chain: "xlayer" });
// Settles, finalizes, refunds and pays on X Layer (convex/oracle.ts).
crons.interval("oracle", { minutes: 10 }, internal.oracle.tick, {});
// The council: forecast takes on open markets (convex/council.ts).
crons.interval("council", { hours: 1 }, internal.council.tick, {});
// The News Trader: reads headlines and trades open pools from its own X Layer account (convex/trader.ts).
crons.interval("news trader", { minutes: 30 }, internal.trader.tick, {});
// The house market creator: drafts and opens pools every 2 hours (convex/creator.ts).
crons.interval("market creator", { hours: 2 }, internal.creator.tick, {});
// The app store's housekeeping (convex/appStore.ts).
crons.interval("app store sweep", { minutes: 30 }, internal.appStore.sweep, {});
// The watchdog: admin alerts (convex/watch.ts).
crons.interval("watchdog", { hours: 1 }, internal.watch.tick, {});
// Mimir Launch agents: no-op until LAUNCH_AGENTS=1.
crons.interval("launch agents", { hours: 1 }, internal.launchTick.tick, {});
crons.interval("launch agent markets", { hours: 4 }, internal.launchMarketsDb.createAll, {});
export default crons;
