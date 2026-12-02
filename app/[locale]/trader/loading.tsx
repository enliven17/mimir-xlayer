import TraderSkeleton from "@/components/trader/TraderSkeleton";
import Skeleton from "@/components/ui/Skeleton";

/** /trader while the route streams in (the page renders on the server): the page header and the trader layout as placeholders. */
export default function TraderLoading() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 sm:gap-8">
      <header className="grid min-w-0 gap-2" aria-hidden>
        <Skeleton className="!h-[1em] w-64 max-w-full font-display text-app-h1" />
        <Skeleton lines={2} className="max-w-[60ch]" />
      </header>
      <TraderSkeleton />
    </div>
  );
}
