import { memo } from "react";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps, Node } from "@xyflow/react";
import { ArrowRight } from "lucide-react";
import { getLayerColor } from "../utils/layerColors";

export interface PortalNodeData extends Record<string, unknown> {
  targetLayerId: string;
  targetLayerName: string;
  connectionCount: number;
  layerColorIndex: number;
}

export type PortalFlowNode = Node<PortalNodeData, "portal">;

function PortalNode({ data }: NodeProps<PortalFlowNode>) {
  const color = getLayerColor(data.layerColorIndex);
  return (
    <div
      className="w-[220px] cursor-pointer rounded-lg border border-dashed bg-card/80 px-3 py-2.5 text-card-foreground transition-colors hover:bg-accent"
      style={{ borderColor: color.border }}
    >
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
      <div className="flex items-center gap-2">
        <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color.label }} />
        <span className="truncate text-sm font-medium">{data.targetLayerName}</span>
        <ArrowRight className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
      </div>
      <div className="mt-0.5 pl-4 text-xs text-muted-foreground">
        {data.connectionCount} connection{data.connectionCount !== 1 ? "s" : ""}
      </div>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
    </div>
  );
}

export default memo(PortalNode);
