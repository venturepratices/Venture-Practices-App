import { Skeleton } from "@/components/ui/skeleton";

// Same outer shell as the Backups page (title row, banner, four numbers, one tall list) so nothing jumps when the
// real page arrives. Reading the vault asks Google Drive a couple of hundred questions, so this can show for a few seconds.
export default function BackupsLoading() {
  return (
    <div aria-busy="true" className="mx-auto grid w-full max-w-5xl grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div>
          <Skeleton className="h-7 w-28" />
          <Skeleton className="mt-2 h-4 w-72 max-w-full" />
        </div>
        <Skeleton className="h-8 w-32 max-md:h-11 max-md:w-full pointer-coarse:h-11" />
      </div>
      <Skeleton className="h-28 w-full rounded-xl" />
      <div className="grid grid-cols-2 gap-3 min-[900px]:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-72 w-full rounded-xl" />
      <Skeleton className="h-96 w-full rounded-xl" />
    </div>
  );
}
