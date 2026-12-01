
// Shared layer color palette — used by layer cluster, container and portal nodes, the breadcrumb and toolbar
const layerColor = (v: string) => ({
  bg: `color-mix(in oklch, var(${v}) 12%, transparent)`,
  border: `color-mix(in oklch, var(${v}) 45%, transparent)`,
  label: `var(${v})`,
});
export const LAYER_PALETTE = [
  layerColor("--node-file"),
  layerColor("--node-function"),
  layerColor("--node-class"),
  layerColor("--node-module"),
  layerColor("--node-pipeline"),
  layerColor("--node-config"),
  layerColor("--node-source"),
];

export function getLayerColor(index: number) {
  return LAYER_PALETTE[index % LAYER_PALETTE.length];
}
