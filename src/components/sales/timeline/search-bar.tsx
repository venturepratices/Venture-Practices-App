import { Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";

export function SearchBar({ value, matchCount, onChange, onClear }: { value: string; matchCount: number | null; onChange: (v: string) => void; onClear: () => void }) {
  return (
    <div className="flex items-center gap-3">
      <div className="relative flex-1">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder="Search this history" aria-label="Search this history" className="px-8 [&::-webkit-search-cancel-button]:appearance-none" />
        {value && (
          <button type="button" onClick={onClear} aria-label="Clear search" className="absolute right-1.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {matchCount !== null && (
        <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">
          {matchCount} {matchCount === 1 ? "match" : "matches"}
        </span>
      )}
    </div>
  );
}
