"use client";

/**
 * /arena: the market feed on X Layer (components/market/arena/MarketArena.tsx), live from the Convex index. Without the X Layer
 * contracts and Convex configured (docs/CHAINS.md) there is nothing to show.
 */
import { useTranslations } from "next-intl";

import MarketArena from "@/components/market/arena/MarketArena";
import PullToRefresh from "@/components/app/PullToRefresh";
import { arenaEnabled } from "@/components/market/arena/enabled";
import EmptyState from "@/components/ui/EmptyState";

export default function ArenaPage() {
  const t = useTranslations("arena.feed");
  return arenaEnabled ? (
    <PullToRefresh>
      <MarketArena />
    </PullToRefresh>
  ) : (
    <EmptyState>{t("offline")}</EmptyState>
  );
}
