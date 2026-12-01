import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDashboardStore, ALL_NODE_TYPES, ALL_COMPLEXITIES, ALL_EDGE_CATEGORIES } from "../store";
import type { NodeType, Complexity, EdgeCategory } from "../store";
import { useI18n } from "../contexts/I18nContext";

export default function FilterPanel() {
  const graph = useDashboardStore((s) => s.graph);
  const filters = useDashboardStore((s) => s.filters);
  const setFilters = useDashboardStore((s) => s.setFilters);
  const resetFilters = useDashboardStore((s) => s.resetFilters);
  const hasActiveFilters = useDashboardStore((s) => s.hasActiveFilters);
  const filterPanelOpen = useDashboardStore((s) => s.filterPanelOpen);
  const toggleFilterPanel = useDashboardStore((s) => s.toggleFilterPanel);
  const { t } = useI18n();

  const allNodeTypes = ALL_NODE_TYPES;
  const allComplexities = ALL_COMPLEXITIES;
  const allEdgeCategories = ALL_EDGE_CATEGORIES;
  const layers = graph?.layers ?? [];

  const toggleNodeType = (type: NodeType) => {
    const newTypes = new Set(filters.nodeTypes);
    if (newTypes.has(type)) {
      newTypes.delete(type);
    } else {
      newTypes.add(type);
    }
    setFilters({ nodeTypes: newTypes });
  };

  const toggleComplexity = (complexity: Complexity) => {
    const newComplexities = new Set(filters.complexities);
    if (newComplexities.has(complexity)) {
      newComplexities.delete(complexity);
    } else {
      newComplexities.add(complexity);
    }
    setFilters({ complexities: newComplexities });
  };

  const toggleLayer = (layerId: string) => {
    const newLayers = new Set(filters.layerIds);
    if (newLayers.has(layerId)) {
      newLayers.delete(layerId);
    } else {
      newLayers.add(layerId);
    }
    setFilters({ layerIds: newLayers });
  };

  const toggleEdgeCategory = (category: EdgeCategory) => {
    const newCategories = new Set(filters.edgeCategories);
    if (newCategories.has(category)) {
      newCategories.delete(category);
    } else {
      newCategories.add(category);
    }
    setFilters({ edgeCategories: newCategories });
  };

  const isActive = hasActiveFilters();

  const sections: {
    title: string;
    items: { key: string; label: string; checked: boolean; toggle: () => void }[];
  }[] = [
    {
      title: t.filterPanel.nodeTypes,
      items: allNodeTypes.map((type) => ({
        key: type,
        label: type,
        checked: filters.nodeTypes.has(type),
        toggle: () => toggleNodeType(type),
      })),
    },
    {
      title: t.filterPanel.complexity,
      items: allComplexities.map((c) => ({
        key: c,
        label: c,
        checked: filters.complexities.has(c),
        toggle: () => toggleComplexity(c),
      })),
    },
    ...(layers.length > 0
      ? [
          {
            title: t.filterPanel.layers,
            items: layers.map((layer) => ({
              key: layer.id,
              label: layer.name,
              checked: filters.layerIds.has(layer.id),
              toggle: () => toggleLayer(layer.id),
            })),
          },
        ]
      : []),
    {
      title: t.filterPanel.edgeCategories,
      items: allEdgeCategories.map((c) => ({
        key: c,
        label: c.replace(/-/g, " "),
        checked: filters.edgeCategories.has(c),
        toggle: () => toggleEdgeCategory(c),
      })),
    },
  ];

  return (
    <Popover open={filterPanelOpen} onOpenChange={(open) => {
      if (useDashboardStore.getState().filterPanelOpen !== open) toggleFilterPanel();
    }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant={isActive ? "secondary" : "ghost"} size="icon" className="relative size-8">
              <SlidersHorizontal />
              {isActive && <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-highlight" />}
              <span className="sr-only">{t.common.filter}</span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>
          {t.common.filter} <Kbd>F</Kbd>
        </TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-72 p-0">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-sm font-medium">{t.common.filter}</span>
          {isActive && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={resetFilters}>
              {t.common.resetAll}
            </Button>
          )}
        </div>
        <ScrollArea className="h-[min(60vh,440px)]">
          <div className="space-y-4 p-3">
            {sections.map((section) => (
              <div key={section.title}>
                <div className="mb-1.5 text-xs font-medium text-muted-foreground">{section.title}</div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-0.5">
                  {section.items.map((item) => (
                    <label
                      key={item.key}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm capitalize hover:bg-accent"
                    >
                      <Checkbox checked={item.checked} onCheckedChange={item.toggle} />
                      <span className="truncate">{item.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
