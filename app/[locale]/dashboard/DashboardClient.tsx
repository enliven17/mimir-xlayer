"use client";

/** /dashboard (Portfolio): the connected wallet's side of Mimir on X Layer (MarketDashboard). */
import MarketDashboard from "@/components/market/dashboard/MarketDashboard";
import PullToRefresh from "@/components/app/PullToRefresh";
import { arenaEnabled } from "@/components/market/arena/enabled";

export default function DashboardClient() {
  return arenaEnabled ? (
    <PullToRefresh>
      <MarketDashboard />
    </PullToRefresh>
  ) : (
    <p className="m-0 py-10 text-center text-[14px] text-muted">Markets are not configured on this site yet.</p>
  );
}
