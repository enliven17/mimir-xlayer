/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as agentApi from "../agentApi.js";
import type * as agentApiDb from "../agentApiDb.js";
import type * as appStore from "../appStore.js";
import type * as audit from "../audit.js";
import type * as council from "../council.js";
import type * as councilDb from "../councilDb.js";
import type * as councilOpinions from "../councilOpinions.js";
import type * as creator from "../creator.js";
import type * as crons from "../crons.js";
import type * as discovery from "../discovery.js";
import type * as houseBudget from "../houseBudget.js";
import type * as indexer from "../indexer.js";
import type * as launch from "../launch.js";
import type * as launchAgentsDb from "../launchAgentsDb.js";
import type * as launchCopy from "../launchCopy.js";
import type * as launchCopyJobs from "../launchCopyJobs.js";
import type * as launchMarkets from "../launchMarkets.js";
import type * as launchMarketsDb from "../launchMarketsDb.js";
import type * as launchTick from "../launchTick.js";
import type * as ledger from "../ledger.js";
import type * as ledgerNode from "../ledgerNode.js";
import type * as marketDeployment from "../marketDeployment.js";
import type * as marketDeploymentGuard from "../marketDeploymentGuard.js";
import type * as markets from "../markets.js";
import type * as oracle from "../oracle.js";
import type * as trader from "../trader.js";
import type * as traderDb from "../traderDb.js";
import type * as triage from "../triage.js";
import type * as views from "../views.js";
import type * as watch from "../watch.js";
import type * as watchDb from "../watchDb.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  agentApi: typeof agentApi;
  agentApiDb: typeof agentApiDb;
  appStore: typeof appStore;
  audit: typeof audit;
  council: typeof council;
  councilDb: typeof councilDb;
  councilOpinions: typeof councilOpinions;
  creator: typeof creator;
  crons: typeof crons;
  discovery: typeof discovery;
  houseBudget: typeof houseBudget;
  indexer: typeof indexer;
  launch: typeof launch;
  launchAgentsDb: typeof launchAgentsDb;
  launchCopy: typeof launchCopy;
  launchCopyJobs: typeof launchCopyJobs;
  launchMarkets: typeof launchMarkets;
  launchMarketsDb: typeof launchMarketsDb;
  launchTick: typeof launchTick;
  ledger: typeof ledger;
  ledgerNode: typeof ledgerNode;
  marketDeployment: typeof marketDeployment;
  marketDeploymentGuard: typeof marketDeploymentGuard;
  markets: typeof markets;
  oracle: typeof oracle;
  trader: typeof trader;
  traderDb: typeof traderDb;
  triage: typeof triage;
  views: typeof views;
  watch: typeof watch;
  watchDb: typeof watchDb;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
