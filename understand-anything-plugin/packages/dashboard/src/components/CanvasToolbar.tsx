import { Filter, FunctionSquare, Layers } from "lucide-react";
import { useDashboardStore } from "../store";
import type { NodeCategory } from "../store";
import { useI18n } from "../contexts/I18nContext";
import DiffToggle from "./DiffToggle";
import { getLayerColor } from "../utils/layerColors";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Floating toolbar pinned to the bottom of the canvas: detail level,
 * node-category visibility, layer legend and the diff overlay.
 */
export default function CanvasToolbar() {
  const { t } = useI18n();
  const isKnowledgeGraph = useDashboardStore((s) => s.isKnowledgeGraph);
  const viewMode = useDashboardStore((s) => s.viewMode);
  const detailLevel = useDashboardStore((s) => s.detailLevel);
  const setDetailLevel = useDashboardStore((s) => s.setDetailLevel);
  const showFns = useDashboardStore((s) => s.showFunctionsInClassView);
  const toggleShowFns = useDashboardStore((s) => s.toggleShowFunctionsInClassView);
  const nodeTypeFilters = useDashboardStore((s) => s.nodeTypeFilters);
  const toggleNodeTypeFilter = useDashboardStore((s) => s.toggleNodeTypeFilter);
  const layers = useDashboardStore((s) => s.graph?.layers);
  const navigationLevel = useDashboardStore((s) => s.navigationLevel);
  const activeLayerId = useDashboardStore((s) => s.activeLayerId);
  const drillIntoLayer = useDashboardStore((s) => s.drillIntoLayer);

  const categories: { key: NodeCategory; label: string; color: string }[] = isKnowledgeGraph
    ? [{ key: "knowledge", label: t.nodeTypeLabels.all, color: "var(--node-article)" }]
    : [
        { key: "code", label: t.nodeTypeLabels.code, color: "var(--node-file)" },
        { key: "config", label: t.nodeTypeLabels.config, color: "var(--node-config)" },
        { key: "docs", label: t.nodeTypeLabels.docs, color: "var(--node-document)" },
        { key: "infra", label: t.nodeTypeLabels.infra, color: "var(--node-service)" },
        { key: "data", label: t.nodeTypeLabels.data, color: "var(--node-table)" },
        { key: "domain", label: t.nodeTypeLabels.domain, color: "var(--node-concept)" },
        { key: "knowledge", label: t.nodeTypeLabels.knowledge, color: "var(--node-article)" },
      ];
  const hiddenCount = categories.filter((c) => nodeTypeFilters[c.key] === false).length;
  const structural = !isKnowledgeGraph && viewMode !== "domain";

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4">
      <div className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border bg-card/95 p-1 shadow-lg backdrop-blur-sm scrollbar-hide">
        {structural && (
          <>
            <ToggleGroup
              type="single"
              variant="segmented"
              spacing={1}
              size="sm"
              value={detailLevel}
              onValueChange={(v) => v && setDetailLevel(v as "file" | "class")}
              className="h-8"
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <ToggleGroupItem value="file" className="px-2.5 text-xs">
                    {t.detailLevel.files}
                  </ToggleGroupItem>
                </TooltipTrigger>
                <TooltipContent>{t.detailLevel.filesTitle}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <ToggleGroupItem value="class" className="px-2.5 text-xs">
                    {t.detailLevel.classes}
                  </ToggleGroupItem>
                </TooltipTrigger>
                <TooltipContent>{t.detailLevel.classesTitle}</TooltipContent>
              </Tooltip>
            </ToggleGroup>
            {detailLevel === "class" && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <Toggle size="sm" pressed={showFns} onPressedChange={toggleShowFns} className="h-8 px-2 text-xs">
                      <FunctionSquare />
                      {t.detailLevel.fn}
                    </Toggle>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{t.detailLevel.fnTitle}</TooltipContent>
              </Tooltip>
            )}
            <Separator orientation="vertical" className="mx-0.5 !h-5" />
          </>
        )}

        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className="h-8 gap-1.5 px-2.5 text-xs">
              <Filter />
              {t.shell.categories}
              {hiddenCount > 0 && (
                <span className="rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                  -{hiddenCount}
                </span>
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent side="top" className="w-56 p-1.5">
            {categories.map((cat) => (
              <label
                key={cat.key}
                className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
              >
                <Checkbox
                  checked={nodeTypeFilters[cat.key] !== false}
                  onCheckedChange={() => toggleNodeTypeFilter(cat.key)}
                />
                <span className="size-2 rounded-[3px]" style={{ backgroundColor: cat.color }} />
                {cat.label}
              </label>
            ))}
          </PopoverContent>
        </Popover>

        {structural && layers && layers.length > 0 && (
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" className="h-8 gap-1.5 px-2.5 text-xs">
                <Layers />
                {t.shell.layers}
                <span className="font-mono text-[10px] text-muted-foreground">{layers.length}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" className="w-64 p-1.5">
              {layers.map((layer, i) => {
                const active = navigationLevel === "layer-detail" && layer.id === activeLayerId;
                return (
                  <button
                    key={layer.id}
                    type="button"
                    onClick={() => drillIntoLayer(layer.id)}
                    className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent data-[active=true]:bg-accent data-[active=true]:font-medium"
                    data-active={active}
                  >
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: getLayerColor(i).label }} />
                    <span className="flex-1 truncate">{layer.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">{layer.nodeIds.length}</span>
                  </button>
                );
              })}
            </PopoverContent>
          </Popover>
        )}

        <Separator orientation="vertical" className="mx-0.5 !h-5" />
        <DiffToggle />
      </div>
    </div>
  );
}
