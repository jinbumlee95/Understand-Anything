import { GitCompare } from "lucide-react";
import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import { Toggle } from "@/components/ui/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export default function DiffToggle() {
  const diffMode = useDashboardStore((s) => s.diffMode);
  const toggleDiffMode = useDashboardStore((s) => s.toggleDiffMode);
  const changedCount = useDashboardStore((s) => s.changedNodeIds.size);
  const affectedCount = useDashboardStore((s) => s.affectedNodeIds.size);
  const { t } = useI18n();

  const hasDiff = changedCount > 0;
  const on = diffMode && hasDiff;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>
          <Toggle
            size="sm"
            pressed={on}
            onPressedChange={toggleDiffMode}
            disabled={!hasDiff}
            className="h-8 gap-1.5 px-2.5 text-xs data-[state=on]:bg-diff-changed/10 data-[state=on]:text-diff-changed"
          >
            <GitCompare />
            Diff
            {on && (
              <span className="flex items-center gap-1.5 pl-0.5 font-normal text-muted-foreground">
                <span className="size-1.5 rounded-full bg-diff-changed" />
                {changedCount}
                <span className="size-1.5 rounded-full bg-diff-affected" />
                {affectedCount}
              </span>
            )}
          </Toggle>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {hasDiff ? (on ? t.diffToggle.hideOverlay : t.diffToggle.showOverlay) : t.diffToggle.noData}
      </TooltipContent>
    </Tooltip>
  );
}
