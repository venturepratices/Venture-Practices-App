import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-[1080px] p-4 sm:p-6" aria-busy="true">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-6 border-b pb-5">
        <Skeleton className="h-14 w-56" />
        <Skeleton className="h-16 w-full sm:w-52" />
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-24 w-full rounded-lg" />
        <Skeleton className="h-24 w-full rounded-lg" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>
    </div>
  );
}
