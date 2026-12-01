import { memo } from "react";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps, Node } from "@xyflow/react";
import { ArrowUpRight, Layers } from "lucide-react";
import { getLayerColor } from "../utils/layerColors";
import { useDashboardStore } from "../store";

const complexityTone: Record<string, string> = {
  simple: "text-emerald-600 dark:text-emerald-400",
  moderate: "text-amber-600 dark:text-amber-400",
  complex: "text-rose-600 dark:text-rose-400",
};

export interface LayerClusterData extends Record<string, unknown> {
  layerId: string;
  layerName: string;
  layerDescription: string;
  fileCount: number;
  aggregateComplexity: string;
  layerColorIndex: number;
}

export type LayerClusterFlowNode = Node<LayerClusterData, "layer-cluster">;

function LayerClusterNode({ data }: NodeProps<LayerClusterFlowNode>) {
  const color = getLayerColor(data.layerColorIndex);
  // Search hits are read per layer here, so typing in search never re-runs
  // the overview layout (they used to be baked into node data, which
  // triggered a fresh ELK pass on every keystroke).
  const searchMatchCount = useDashboardStore((s) => {
    if (s.searchResults.length === 0) return 0;
    let n = 0;
    for (const r of s.searchResults) if (s.nodeIdToLayerId.get(r.nodeId) === data.layerId) n++;
    return n;
  });

  return (
    <div className="group relative w-[300px] cursor-pointer rounded-xl border bg-card p-4 text-card-foreground shadow-sm transition-shadow hover:shadow-md">
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
      <div className="mb-3 flex items-center gap-2">
        <span
          className="flex size-7 items-center justify-center rounded-md"
          style={{ background: color.bg, color: color.label }}
        >
          <Layers className="size-4" />
        </span>
        <div className="min-w-0 flex-1 truncate text-base font-semibold leading-tight">{data.layerName}</div>
        <ArrowUpRight className="size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      <p className="mb-3 line-clamp-2 min-h-8 text-xs leading-4 text-muted-foreground">{data.layerDescription}</p>
      <div className="flex items-center gap-2 text-xs">
        <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
          {data.fileCount} file{data.fileCount !== 1 ? "s" : ""}
        </span>
        <span className={complexityTone[data.aggregateComplexity] ?? complexityTone.simple}>
          {data.aggregateComplexity}
        </span>
        {searchMatchCount > 0 && (
          <span className="ml-auto rounded-full bg-highlight/15 px-2 py-0.5 font-medium text-highlight">
            {searchMatchCount} match{searchMatchCount !== 1 ? "es" : ""}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
    </div>
  );
}

export default memo(LayerClusterNode);
