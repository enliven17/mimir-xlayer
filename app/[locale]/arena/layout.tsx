import type { ReactNode } from "react";

import { pageMeta } from "@/lib/seo";
import { STAKE_TOKEN } from "@/lib/chains/registry";

// The wallet connection lives in the root layout, so this group only sets its metadata. Pages below set their
// own canonical (a layout's would otherwise be inherited by every market).
export const metadata = pageMeta({
  path: "/arena",
  title: "Arena · Live prediction markets · Mimir Markets",
  description: `Live markets on crypto prices, sports, stocks and more. Take a side with ${STAKE_TOKEN} on X Layer; an AI oracle settles each one with its reasoning.`,
});

export default function ArenaLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
