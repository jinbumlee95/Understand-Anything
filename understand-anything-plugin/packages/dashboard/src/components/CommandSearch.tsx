import { useEffect, useState } from "react";
import { Search, X } from "lucide-react";
import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import { nodeTypeColor } from "./CustomNode";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";

/** Opens the command palette from anywhere (keyboard shortcuts, buttons). */
export function openCommandSearch() {
  window.dispatchEvent(new CustomEvent("ua:open-search"));
}

/**
 * ⌘K / "/" command palette. Ranking comes from the store's off-thread
 * search worker (cmdk's own filter is disabled), and the query stays in the
 * store after the palette closes so matching nodes remain highlighted on the
 * canvas.
 */
export default function CommandSearch() {
  const [open, setOpen] = useState(false);
  const searchQuery = useDashboardStore((s) => s.searchQuery);
  const searchResults = useDashboardStore((s) => s.searchResults);
  const nodesById = useDashboardStore((s) => s.nodesById);
  const setSearchQuery = useDashboardStore((s) => s.setSearchQuery);
  const navigateToNodeInLayer = useDashboardStore((s) => s.navigateToNodeInLayer);
  const { t } = useI18n();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("ua:open-search", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("ua:open-search", onOpen);
    };
  }, []);

  const hasQuery = searchQuery.trim().length > 0;
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

  return (
    <>
      <div className="flex min-w-0 items-center gap-1">
        <Button
          variant="outline"
          onClick={() => setOpen(true)}
          className="h-8 w-full min-w-0 justify-start gap-2 bg-muted/40 px-2.5 font-normal text-muted-foreground shadow-none sm:w-64 lg:w-80"
        >
          <Search className="size-4 shrink-0" />
          <span className="truncate">{hasQuery ? searchQuery : t.shell.searchShort}</span>
          {hasQuery ? (
            <span className="ml-auto shrink-0 rounded bg-highlight/15 px-1.5 text-xs font-medium text-highlight">
              {searchResults.length}
            </span>
          ) : (
            <Kbd className="ml-auto hidden sm:inline-flex">{isMac ? "⌘" : "Ctrl"} K</Kbd>
          )}
        </Button>
        {hasQuery && (
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            onClick={() => setSearchQuery("")}
            aria-label={t.shell.clearSearch}
          >
            <X />
          </Button>
        )}
      </div>

      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        shouldFilter={false}
        title={t.shell.searchShort}
        description={t.search.placeholder}
        className="sm:max-w-xl"
      >
        <CommandInput
          value={searchQuery}
          onValueChange={setSearchQuery}
          placeholder={t.search.placeholder}
          data-testid="search-input"
        />
        <CommandList className="max-h-[min(60vh,420px)]">
          {hasQuery && <CommandEmpty>{t.shell.noResults}</CommandEmpty>}
          {searchResults.length > 0 && (
            <CommandGroup heading={`${searchResults.length} ${t.search.result}${searchResults.length !== 1 ? "s" : ""}`}>
              {searchResults.map((result) => {
                const node = nodesById.get(result.nodeId);
                if (!node) return null;
                return (
                  <CommandItem
                    key={result.nodeId}
                    value={result.nodeId}
                    onSelect={() => {
                      navigateToNodeInLayer(result.nodeId);
                      setOpen(false);
                    }}
                    className="gap-2.5"
                  >
                    <span
                      className="size-2 shrink-0 rounded-[3px]"
                      style={{ backgroundColor: nodeTypeColor(node.type) }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{node.name}</div>
                      {(node.filePath || node.summary) && (
                        <div className="truncate text-xs text-muted-foreground">
                          {node.filePath ?? node.summary}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">{node.type}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
    </>
  );
}
