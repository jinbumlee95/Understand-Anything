import { Braces, Download, ImageIcon, PenTool } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import type { KnowledgeGraph } from "@understand-anything/core/types";
import { filterNodes, filterEdges } from "../utils/filters";

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function ExportMenu() {
  const graph = useDashboardStore((s) => s.graph);
  const nodeIdToLayerIds = useDashboardStore((s) => s.nodeIdToLayerIds);
  const filters = useDashboardStore((s) => s.filters);
  const exportMenuOpen = useDashboardStore((s) => s.exportMenuOpen);
  const toggleExportMenu = useDashboardStore((s) => s.toggleExportMenu);
  const reactFlowInstance = useDashboardStore((s) => s.reactFlowInstance);
  const persona = useDashboardStore((s) => s.persona);
  const { t } = useI18n();

  const buildCleanSvg = () => {
    if (!reactFlowInstance) return null;

    const nodes = reactFlowInstance.getNodes();
    const edges = reactFlowInstance.getEdges();
    if (nodes.length === 0) return null;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach((node) => {
      const x = node.position.x;
      const y = node.position.y;
      const width = (node.width ?? 200);
      const height = (node.height ?? 80);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + width);
      maxY = Math.max(maxY, y + height);
    });

    const padding = 40;
    const width = maxX - minX + padding * 2;
    const height = maxY - minY + padding * 2;
    const offsetX = -minX + padding;
    const offsetY = -minY + padding;

    let svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
    svgContent += `<rect width="100%" height="100%" fill="#ffffff"/>`;

    edges.forEach((edge) => {
      const sourceNode = nodes.find((n) => n.id === edge.source);
      const targetNode = nodes.find((n) => n.id === edge.target);
      if (!sourceNode || !targetNode) return;

      const sx = sourceNode.position.x + (sourceNode.width ?? 200) / 2 + offsetX;
      const sy = sourceNode.position.y + (sourceNode.height ?? 80) / 2 + offsetY;
      const tx = targetNode.position.x + (targetNode.width ?? 200) / 2 + offsetX;
      const ty = targetNode.position.y + (targetNode.height ?? 80) / 2 + offsetY;

      svgContent += `<line x1="${sx}" y1="${sy}" x2="${tx}" y2="${ty}" stroke="#a1a1aa" stroke-width="1.5"/>`;
    });

    nodes.forEach((node) => {
      if (node.type === "group") return;

      const x = node.position.x + offsetX;
      const y = node.position.y + offsetY;
      const w = node.width ?? 200;
      const h = node.height ?? 80;

      svgContent += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#ffffff" stroke="#e4e4e7" stroke-width="1"/>`;
      svgContent += `<text x="${x + w / 2}" y="${y + h / 2}" fill="#18181b" text-anchor="middle" dominant-baseline="middle" font-size="12">${escapeXml(String(node.data.label ?? node.id))}</text>`;
    });

    svgContent += `</svg>`;
    return { svgContent, width, height };
  };

  const exportPNG = async () => {
    if (!reactFlowInstance) {
      alert("Graph not ready for export");
      return;
    }

    try {
      const result = buildCleanSvg();
      if (!result) {
        alert("No nodes to export");
        return;
      }

      const { svgContent, width, height } = result;
      const svgBlob = new Blob([svgContent], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);

      const img = new Image();
      img.onerror = () => {
        URL.revokeObjectURL(url);
        alert("Failed to export PNG: could not render graph as image.");
      };
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = width * 2;
        canvas.height = height * 2;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(url);
          alert("Failed to create canvas context");
          return;
        }
        ctx.drawImage(img, 0, 0, width * 2, height * 2);
        URL.revokeObjectURL(url);

        const filename = `${graph?.project.name ?? "knowledge-graph"}-export.png`;
        canvas.toBlob((blob) => {
          if (blob) {
            downloadBlob(blob, filename);
            toggleExportMenu();
          } else {
            alert("Failed to export PNG: image encoding failed.");
          }
        }, "image/png");
      };
      img.src = url;
    } catch (error) {
      console.error("PNG export failed:", error);
      alert(`Failed to export PNG: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const exportSVG = () => {
    if (!reactFlowInstance) {
      alert("Graph not ready for export");
      return;
    }

    try {
      const result = buildCleanSvg();
      if (!result) {
        alert("No nodes to export");
        return;
      }

      const blob = new Blob([result.svgContent], { type: "image/svg+xml;charset=utf-8" });
      const filename = `${graph?.project.name ?? "knowledge-graph"}-export.svg`;
      downloadBlob(blob, filename);
      toggleExportMenu();
    } catch (error) {
      console.error("SVG export failed:", error);
      alert(`Failed to export SVG: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const exportJSON = () => {
    if (!graph) {
      alert("No graph loaded");
      return;
    }

    try {
      // Apply persona and filters to create filtered graph
      // Non-technical persona: hide function/class sub-nodes, keep everything else
      const subFileTypes = new Set(["function", "class"]);
      let filteredGraphNodes = persona === "non-technical"
        ? graph.nodes.filter((n) => !subFileTypes.has(n.type))
        : graph.nodes;

      filteredGraphNodes = filterNodes(filteredGraphNodes, nodeIdToLayerIds, filters);
      const filteredNodeIds = new Set(filteredGraphNodes.map((n) => n.id));

      let filteredGraphEdges = graph.edges.filter(
        (e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target)
      );
      filteredGraphEdges = filterEdges(filteredGraphEdges, filteredNodeIds, filters);

      const filteredGraph: KnowledgeGraph = {
        ...graph,
        nodes: filteredGraphNodes,
        edges: filteredGraphEdges,
      };

      const json = JSON.stringify(filteredGraph, null, 2);
      const blob = new Blob([json], { type: "application/json" });
      const filename = `${graph.project.name ?? "knowledge-graph"}-export.json`;
      downloadBlob(blob, filename);
      toggleExportMenu();
    } catch (error) {
      console.error("JSON export failed:", error);
      alert(`Failed to export JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <DropdownMenu open={exportMenuOpen} onOpenChange={(open) => {
      if (useDashboardStore.getState().exportMenuOpen !== open) toggleExportMenu();
    }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8">
              <Download />
              <span className="sr-only">{t.export.label}</span>
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          {t.export.title} <Kbd>E</Kbd>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuLabel>{t.export.label}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={exportPNG} disabled={!reactFlowInstance}>
          <ImageIcon /> {t.export.asPNG}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={exportSVG} disabled={!reactFlowInstance}>
          <PenTool /> {t.export.asSVG}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={exportJSON} disabled={!graph}>
          <Braces /> {t.export.asJSON}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
