import { SURFACE } from "@/components/arena/surface";
import Skeleton from "@/components/ui/Skeleton";
import { Strip, StripCell } from "@/components/ui/Strip";
import { STAKE_TOKEN } from "@/lib/chains/registry";

// Inline-block inside a sized text line, so each placeholder row is as tall as the real one.
const bar = (w: string) => <Skeleton className={`!h-[1em] ${w} inline-block align-middle`} />;

/** A KPI strip value that has not arrived yet; 1em of the cell's own font size, so the cell keeps its height. */
export const STRIP_VALUE = <Skeleton className="!h-[1em] w-20 max-w-full" />;

/** Three decision rows at the size of a real one (question, numbers, rationale, links). */
export function DecisionsSkeleton() {
  return (
    <>
      <p className="sr-only">
        Loading decisions…
      </p>
      <ol className="m-0 grid list-none p-0" aria-hidden>
        {[0, 1, 2].map((i) => (
          <li key={i} className="grid gap-2 border-b border-line py-3 last:border-0">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-[14px]">{bar("w-80 max-w-full")}</span>
              <span className="text-[12px]">{bar("w-24")}</span>
            </div>
            <p className="m-0 text-[12px]">{bar("w-96 max-w-full")}</p>
            <p className="m-0 text-[13px] leading-relaxed">
              {bar("w-full")}
              <br />
              {bar("w-2/3")}
            </p>
            <p className="m-0 text-[12px]">{bar("w-56 max-w-full")}</p>
          </li>
        ))}
      </ol>
    </>
  );
}

/** /trader while the route streams in: identity card, books strip, the explainer and the decision feed as placeholders. */
export default function TraderSkeleton() {
  return (
    <div className="grid gap-6" aria-busy="true">
      <section className={`${SURFACE} grid gap-1 p-4 text-[13px]`} aria-hidden>
        <p className="m-0">{bar("w-48")}</p>
        <p className="m-0 text-[12px]">{bar("w-72 max-w-full")}</p>
      </section>
      <Strip label="The News Trader's books">
        {["X Layer account", STAKE_TOKEN, "OKB", "Staked (recent)", "Waiting for approval"].map((l) => (
          <StripCell key={l} label={l} value={STRIP_VALUE} />
        ))}
      </Strip>
      <section className={`${SURFACE} grid gap-2 p-4`} aria-hidden>
        <h2 className="m-0 text-[14px] text-cream">How it decides</h2>
        <Skeleton lines={3} />
      </section>
      <section aria-label="Decisions" className={`${SURFACE} p-4`}>
        <h2 className="m-0 mb-1 text-[14px] text-cream">Decisions</h2>
        <DecisionsSkeleton />
      </section>
    </div>
  );
}
