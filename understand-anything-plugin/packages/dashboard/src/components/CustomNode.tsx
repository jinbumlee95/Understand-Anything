import { memo } from "react";
import { Handle, Position } from "@xyflow/react";
import type { NodeProps, Node } from "@xyflow/react";
import type { NodeType } from "@understand-anything/core/types";
import { useI18n } from "../contexts/I18nContext";
import {
  useDashboardStore,
  selectRelatedSet,
  selectSearchScores,
  selectTourSet,
} from "../store";
import { cn } from "@/lib/utils";

// CSS variable per NodeType — must be kept in sync with core NodeType union.
export const NODE_TYPE_COLOR: Record<NodeType, string> = {
  file: "var(--node-file)",
  function: "var(--node-function)",
  class: "var(--node-class)",
  module: "var(--node-module)",
  concept: "var(--node-concept)",
  config: "var(--node-config)",
  document: "var(--node-document)",
  service: "var(--node-service)",
  table: "var(--node-table)",
  endpoint: "var(--node-endpoint)",
  pipeline: "var(--node-pipeline)",
  schema: "var(--node-schema)",
  resource: "var(--node-resource)",
  domain: "var(--node-concept)",
  flow: "var(--node-pipeline)",
  step: "var(--node-function)",
  article: "var(--node-article)",
  entity: "var(--node-entity)",
  topic: "var(--node-topic)",
  claim: "var(--node-claim)",
  source: "var(--node-source)",
  page: "var(--node-concept)",
  screen: "var(--node-service)",
  component: "var(--node-class)",
  componentSet: "var(--node-module)",
  instance: "var(--node-function)",
  token: "var(--node-config)",
};

export function nodeTypeColor(type: string): string {
  return NODE_TYPE_COLOR[type as NodeType] ?? NODE_TYPE_COLOR.file;
}

const complexityDot: Record<string, string> = {
  simple: "bg-emerald-500",
  moderate: "bg-amber-500",
  complex: "bg-rose-500",
};

/**
 * Static, layout-time data only. Interactive state (selection, neighbour,
 * search hit, tour, diff) is read per node from the store below so a click
 * or keystroke re-renders only the handful of nodes whose state changed,
 * instead of rebuilding and re-rendering every node on the canvas.
 */
export interface CustomNodeData extends Record<string, unknown> {
  label: string;
  nodeType: string;
  summary: string;
  complexity: string;
  tags?: string[];
}

export type CustomFlowNode = Node<CustomNodeData, "custom">;

function CustomNodeComponent({ id, data }: NodeProps<CustomFlowNode>) {
  const { t } = useI18n();
  // One subscription per node (not five): the selector packs every
  // interactive flag into a short string, so zustand compares one primitive
  // per node per store update and re-renders only nodes whose flags changed.
  const flags = useDashboardStore((s) => {
    let f = "";
    if (s.selectedNodeId === id) f += "s";
    if (selectRelatedSet(s).has(id)) f += "r";
    if (selectSearchScores(s).has(id)) f += "h";
    if (selectTourSet(s).has(id)) f += "t";
    if (s.diffMode) {
      if (s.changedNodeIds.has(id)) f += "c";
      else if (s.affectedNodeIds.has(id)) f += "a";
    }
    return f;
  });
  const isSelected = flags.includes("s");
  const isRelated = flags.includes("r");
  const isSearchHit = flags.includes("h");
  const isTour = flags.includes("t");
  const diff = flags.includes("c") ? "changed" : flags.includes("a") ? "affected" : undefined;

  const color = nodeTypeColor(data.nodeType);

  return (
    <div
      data-related={isRelated || undefined}
      data-diff={diff}
      style={{ "--node-color": color } as React.CSSProperties}
      className={cn(
        "ua-node relative w-[240px] cursor-pointer rounded-lg border bg-card text-card-foreground shadow-xs",
        "hover:border-ring",
        isSelected && "ring-2 ring-highlight border-transparent",
        !isSelected && isRelated && "border-highlight/60",
        !isSelected && isSearchHit && "ring-2 ring-highlight/70",
        isTour && "ua-tour-pulse",
        diff === "changed" && "ring-2 ring-diff-changed",
        diff === "affected" && "ring-1 ring-diff-affected",
      )}
    >
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
      <div className="ua-node-body flex flex-col gap-1 px-3 py-2.5">
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="size-2 shrink-0 rounded-[3px]" style={{ backgroundColor: color }} />
          <span className="font-medium">{data.nodeType}</span>
          <span className="ml-auto flex items-center gap-1.5">
            {data.tags?.includes("tested") && (
              <span
                className="rounded bg-emerald-500/10 px-1 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                title={t.customNode.hasTests}
              >
                {t.customNode.tested}
              </span>
            )}
            <span
              className={cn("size-1.5 rounded-full", complexityDot[data.complexity] ?? complexityDot.simple)}
              title={data.complexity}
            />
          </span>
        </div>
        <div className="truncate text-sm font-medium leading-tight" title={data.label}>
          {data.label ?? "unnamed"}
        </div>
        {data.summary && (
          <div className="line-clamp-2 text-xs leading-snug text-muted-foreground">{data.summary}</div>
        )}
      </div>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-muted-foreground/50" />
    </div>
  );
}

const CustomNode = memo(CustomNodeComponent);
export default CustomNode;
