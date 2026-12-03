import { memo, useCallback, useMemo, useRef } from "react";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps, Node } from "@xyflow/react";
import { ChevronDown, ChevronRight, Folder, Boxes } from "lucide-react";
import { getLayerColor } from "../utils/layerColors";
import { useDashboardStore, selectRelatedSet, selectSearchScores } from "../store";
import { cn } from "@/lib/utils";

export interface ContainerNodeData extends Record<string, unknown> {
  containerId: string;
  name: string;
  childCount: number;
  strategy: "folder" | "community";
  colorIndex: number;
  isExpanded: boolean;
  /** Ids of the nodes grouped in this container (for overlay lookups). */
  childIds: string[];
  onToggle: (containerId: string) => void;
}

export type ContainerFlowNode = Node<ContainerNodeData, "container">;

interface ContainerOverlay {
  searchHitCount: number;
  isDiffAffected: boolean;
  isFocusedViaChild: boolean;
}

/** Selector + cache returning a stable object while the overlay is unchanged. */
function useShallowOverlay(childIds: string[]) {
  const ref = useRef<ContainerOverlay>({ searchHitCount: 0, isDiffAffected: false, isFocusedViaChild: false });
  const childSet = useMemo(() => new Set(childIds), [childIds]);
  return useCallback(
    (s: Parameters<typeof selectRelatedSet>[0]): ContainerOverlay => {
      let hits = 0;
      for (const id of selectSearchScores(s).keys()) if (childSet.has(id)) hits++;
      let diff = false;
      if (s.diffMode) {
        for (const id of childIds) {
          if (s.changedNodeIds.has(id) || s.affectedNodeIds.has(id)) {
            diff = true;
            break;
          }
        }
      }
      let focused = false;
      const related = selectRelatedSet(s);
      if (related.size > 0) {
        for (const id of related) {
          if (childSet.has(id)) {
            focused = true;
            break;
          }
        }
      }
      const prev = ref.current;
      if (prev.searchHitCount === hits && prev.isDiffAffected === diff && prev.isFocusedViaChild === focused) {
        return prev;
      }
      ref.current = { searchHitCount: hits, isDiffAffected: diff, isFocusedViaChild: focused };
      return ref.current;
    },
    [childIds, childSet],
  );
}

function ContainerNodeComponent({ data, width, height }: NodeProps<ContainerFlowNode>) {
  const color = getLayerColor(data.colorIndex);
  // Overlay state is derived per container from the store: O(children) per
  // update for a few dozen containers, instead of rebuilding node data.
  const { searchHitCount, isDiffAffected, isFocusedViaChild } = useDashboardStore(
    useShallowOverlay(data.childIds),
  );
  const labelDimmed = data.name === "~";
  const labelText = labelDimmed ? "(root)" : data.name;
  const Icon = data.strategy === "folder" ? Folder : Boxes;

  const handleToggle = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    data.onToggle(data.containerId);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={data.isExpanded}
      aria-label={`${labelText} container, ${data.childCount} item${data.childCount !== 1 ? "s" : ""}, ${data.isExpanded ? "expanded" : "collapsed"}`}
      className={cn(
        "relative cursor-pointer rounded-xl border border-dashed outline-none focus-visible:ring-2 focus-visible:ring-ring",
        (data.isExpanded || isFocusedViaChild) && "border-solid",
        isFocusedViaChild && "border-highlight",
        isDiffAffected && "border-solid border-diff-changed",
      )}
      style={{
        width,
        height,
        background: color.bg,
        borderColor: isDiffAffected || isFocusedViaChild ? undefined : color.border,
      }}
      onClick={handleToggle}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleToggle(e);
        }
      }}
    >
      {/* Aggregated container-to-container edges attach here. Without
          handles React Flow drops those edges and warns on every render. */}
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !opacity-0" />
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !opacity-0" />
      <div className="flex items-center gap-2 px-3.5 py-3 text-sm">
        {data.isExpanded ? (
          <ChevronDown className="size-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-4 text-muted-foreground" />
        )}
        <Icon className="size-4 shrink-0" style={{ color: color.label }} />
        <span className={cn("truncate font-medium", labelDimmed && "opacity-50")}>{labelText}</span>
        {searchHitCount > 0 && (
          <span className="rounded-full bg-highlight/15 px-2 py-0.5 text-[11px] font-medium text-highlight">
            {searchHitCount} hit{searchHitCount !== 1 ? "s" : ""}
          </span>
        )}
        <span className="ml-auto rounded-md bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          {data.childCount}
        </span>
      </div>
    </div>
  );
}

const ContainerNode = memo(ContainerNodeComponent);
ContainerNode.displayName = "ContainerNode";

export default ContainerNode;
