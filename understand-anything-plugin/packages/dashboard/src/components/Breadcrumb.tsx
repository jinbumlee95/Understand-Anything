import { ChevronRight, Home } from "lucide-react";
import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import { getLayerColor } from "../utils/layerColors";
import { Kbd } from "@/components/ui/kbd";

/** Floating location pill in the top-left corner of the canvas. */
export default function Breadcrumb() {
  const navigationLevel = useDashboardStore((s) => s.navigationLevel);
  const activeLayerId = useDashboardStore((s) => s.activeLayerId);
  const layers = useDashboardStore((s) => s.graph?.layers);
  const navigateToOverview = useDashboardStore((s) => s.navigateToOverview);
  const { t } = useI18n();

  const layerIndex = layers?.findIndex((l) => l.id === activeLayerId) ?? -1;
  const activeLayer = layerIndex >= 0 ? layers?.[layerIndex] : undefined;

  return (
    <nav className="absolute left-3 top-3 z-10 flex items-center gap-1 rounded-lg border bg-card/95 p-1 text-sm shadow-sm backdrop-blur-sm">
      <button
        type="button"
        onClick={navigateToOverview}
        disabled={navigationLevel === "overview"}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground transition-colors enabled:hover:bg-accent enabled:hover:text-foreground disabled:text-foreground"
      >
        <Home className="size-3.5" />
        {navigationLevel === "overview" ? t.breadcrumb.projectOverview : t.breadcrumb.project}
      </button>
      {navigationLevel === "layer-detail" && (
        <>
          <ChevronRight className="size-3.5 text-muted-foreground" />
          <span className="flex items-center gap-1.5 px-1.5 py-1 font-medium">
            <span
              className="size-2 rounded-full"
              style={{ backgroundColor: getLayerColor(Math.max(0, layerIndex)).label }}
            />
            {activeLayer?.name ?? t.layer.defaultName}
          </span>
          <Kbd className="mr-1">Esc</Kbd>
        </>
      )}
    </nav>
  );
}
