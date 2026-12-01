import type { TreeSitterNode } from "./types.js";
import type { CallGraphEntry } from "../../types.js";

/** Recursively traverse an AST tree, calling the visitor for each node. */
export function traverse(
  node: TreeSitterNode,
  visitor: (node: TreeSitterNode) => void,
): void {
  visitor(node);
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child) traverse(child, visitor);
  }
}

/** Extract the unquoted string value from a string-like node. */
export function getStringValue(node: TreeSitterNode): string {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && child.type === "string_fragment") {
      return child.text;
    }
  }
  return node.text.replace(/^['"`]|['"`]$/g, "");
}

/** Find the first child matching a type. */
export function findChild(node: TreeSitterNode, type: string): TreeSitterNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && child.type === type) return child;
  }
  return null;
}

/** Find all children matching a type. */
export function findChildren(node: TreeSitterNode, type: string): TreeSitterNode[] {
  const result: TreeSitterNode[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && child.type === type) result.push(child);
  }
  return result;
}

/** Check if a node has a child of the given type (used for export/visibility checks). */
export function hasChildOfType(node: TreeSitterNode, type: string): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && child.type === type) return true;
  }
  return false;
}

/**
 * Rules for walkCallGraph. Return `null`/`undefined` for "no"; any string
 * (including "") is taken as-is, so each language keeps its exact behavior.
 */
export interface CallGraphRules {
  /** Name of the function or method this node opens, if it opens one. */
  functionName(node: TreeSitterNode): string | null | undefined;
  /** Callee label when this node is a call (or construction), else null. */
  callee(node: TreeSitterNode): string | null | undefined;
}

/**
 * Shared call-graph walk: tracks the enclosing named function on a stack and
 * records each call inside it (calls outside any function are ignored).
 * A function node is pushed before its own subtree is inspected, matching
 * the per-language walkers this replaces.
 */
export function walkCallGraph(rootNode: TreeSitterNode, rules: CallGraphRules): CallGraphEntry[] {
  const entries: CallGraphEntry[] = [];
  const stack: string[] = [];
  const walk = (node: TreeSitterNode) => {
    const name = rules.functionName(node);
    const pushed = name !== null && name !== undefined;
    if (pushed) stack.push(name);
    if (stack.length > 0) {
      const callee = rules.callee(node);
      if (callee !== null && callee !== undefined) {
        entries.push({ caller: stack[stack.length - 1], callee, lineNumber: node.startPosition.row + 1 });
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) walk(child);
    }
    if (pushed) stack.pop();
  };
  walk(rootNode);
  return entries;
}
