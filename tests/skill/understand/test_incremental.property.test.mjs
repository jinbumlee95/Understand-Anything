/**
 * Property tests for the incremental-update helpers in the /understand skill
 * (prepare-incremental.mjs, finalize-incremental.mjs).
 *
 * Regressions covered:
 *   3189170  literal backslashes in POSIX paths stay part of the name
 *   cc20b4b  incremental inventory and import map must agree on paths
 *   bd9d0f3 / 0877806  finalizer output must stay a closed, consistent graph
 *   bcb8ae9  tours are normalized against the same resolver as the graph
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  normalizeRelativePath,
  parseNameStatusZ,
  pruneExistingGraph,
} from '../../../understand-anything-plugin/skills/understand/prepare-incremental.mjs';
import {
  assignLayers,
  buildPathIndex,
  commonParentDepth,
  normalizeAssembled,
  normalizeTour,
} from '../../../understand-anything-plugin/skills/understand/finalize-incremental.mjs';

const RUNS = { numRuns: 300 };

const segment = fc.constantFrom('src', 'lib', 'a', 'b', 'x.ts', 'y.py', '..', '.', 'we\\ird', 'sp ace', 'ü');
const rawPath = fc.oneof(
  fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join('/')),
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => `./${s.join('/')}`),
  fc.constantFrom('', '/abs/x.ts', 'C:/x.ts', '..', 'a/../b'),
);
const goodPath = fc
  .array(fc.constantFrom('src', 'lib', 'docs', 'test'), { maxLength: 2 })
  .chain((dirs) => fc.constantFrom('a.ts', 'b.py', 'c.md', 'd.json').map((f) => [...dirs, f].join('/')));

describe('normalizeRelativePath', () => {
  it('never yields a parent traversal, an absolute path or a ./ prefix', () => {
    fc.assert(
      fc.property(rawPath, (p) => {
        const out = normalizeRelativePath(p);
        if (out === null) return;
        expect(out.split('/')).not.toContain('..');
        expect(out.startsWith('/')).toBe(false);
        expect(out.startsWith('./')).toBe(false);
        expect(out.length).toBeGreaterThan(0);
      }),
      RUNS,
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(rawPath, (p) => {
        const once = normalizeRelativePath(p);
        if (once !== null) expect(normalizeRelativePath(once)).toBe(once);
      }),
      RUNS,
    );
  });

  it('keeps POSIX backslashes literal (3189170)', () => {
    if (process.platform === 'win32') return;
    expect(normalizeRelativePath('dir/we\\ird.ts')).toBe('dir/we\\ird.ts');
  });
});

describe('parseNameStatusZ', () => {
  const change = fc.oneof(
    fc.record({ status: fc.constantFrom('A', 'M', 'D', 'T'), path: goodPath }),
    fc.record({
      status: fc.constantFrom('R100', 'R075', 'C090'),
      oldPath: goodPath,
      newPath: goodPath,
    }),
  );

  it('round-trips `git diff --name-status -z` output', () => {
    fc.assert(
      fc.property(fc.array(change, { maxLength: 8 }), fc.boolean(), (changes, trailingNul) => {
        const fields = changes.flatMap((c) => (c.path ? [c.status, c.path] : [c.status, c.oldPath, c.newPath]));
        const text = fields.join('\0') + (trailingNul && fields.length ? '\0' : '');
        expect(parseNameStatusZ(text)).toEqual(changes);
      }),
      RUNS,
    );
  });
});

const nodeType = fc.constantFrom('file', 'config', 'document', 'function', 'class', 'table', 'endpoint');
const graphArb = fc
  .uniqueArray(fc.tuple(nodeType, goodPath, fc.constantFrom('', ':Foo', ':bar')), {
    selector: ([t, p, s]) => `${t}:${p}${s}`,
    maxLength: 14,
  })
  .chain((triples) => {
    const nodes = triples.map(([type, filePath, suffix]) => ({
      id: `${type}:${filePath}${['file', 'config', 'document'].includes(type) ? '' : suffix || ':x'}`,
      type,
      filePath,
      name: filePath,
    }));
    const uniq = [...new Map(nodes.map((n) => [n.id, n])).values()];
    return fc
      .array(fc.tuple(fc.nat(), fc.nat(), fc.constantFrom('imports', 'calls', 'contains')), { maxLength: 24 })
      .map((pairs) => ({
        nodes: uniq,
        edges: uniq.length
          ? pairs.map(([s, t, type]) => ({
              source: uniq[s % uniq.length].id,
              target: uniq[t % uniq.length].id,
              type,
            }))
          : [],
      }));
  });

describe('pruneExistingGraph', () => {
  it('removes exactly the replaced files and leaves a closed graph', () => {
    fc.assert(
      fc.property(graphArb, fc.uniqueArray(goodPath, { maxLength: 4 }), (graph, replace) => {
        const toReplace = new Set(replace);
        const out = pruneExistingGraph(graph, toReplace);
        const expected = graph.nodes.filter((n) => !toReplace.has(n.filePath));
        expect(out.nodes).toEqual(expected);
        const ids = new Set(out.nodes.map((n) => n.id));
        for (const e of out.edges) {
          expect(ids.has(e.source) && ids.has(e.target)).toBe(true);
        }
        // Nothing that survives on both ends is lost.
        const kept = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
        expect(out.edges).toEqual(kept);
      }),
      RUNS,
    );
  });

  it('refreshing imports only drops import edges out of refreshed whole-file nodes', () => {
    fc.assert(
      fc.property(graphArb, fc.uniqueArray(goodPath, { maxLength: 3 }), (graph, refresh) => {
        const out = pruneExistingGraph(graph, new Set(), new Set(refresh));
        expect(out.nodes).toEqual(graph.nodes);
        const dropped = graph.edges.filter((e) => !out.edges.includes(e));
        for (const e of dropped) {
          expect(e.type).toBe('imports');
          const src = graph.nodes.find((n) => n.id === e.source);
          expect(refresh).toContain(src.filePath);
        }
      }),
      RUNS,
    );
  });
});

describe('normalizeAssembled', () => {
  it('yields unique nodes and closed, loop-free, unique edges, idempotently', () => {
    fc.assert(
      fc.property(graphArb, fc.array(fc.nat(), { maxLength: 5 }), (graph, dupes) => {
        const noisy = {
          nodes: [...graph.nodes, ...dupes.map((i) => graph.nodes[i % Math.max(1, graph.nodes.length)]).filter(Boolean), null, { id: '' }],
          edges: [...graph.edges, ...graph.edges, { source: 'ghost', target: 'ghost', type: 'x' }],
        };
        const out = normalizeAssembled(noisy);
        const ids = out.nodes.map((n) => n.id);
        expect(new Set(ids).size).toBe(ids.length);
        const idSet = new Set(ids);
        const keys = new Set();
        for (const e of out.edges) {
          expect(idSet.has(e.source) && idSet.has(e.target)).toBe(true);
          expect(e.source).not.toBe(e.target);
          const k = `${e.source}\0${e.target}\0${e.type}`;
          expect(keys.has(k)).toBe(false);
          keys.add(k);
        }
        expect(normalizeAssembled(out)).toEqual(out);
      }),
      RUNS,
    );
  });
});

describe('assignLayers', () => {
  const LAYERABLE = new Set(['file', 'config', 'document', 'service', 'pipeline', 'table', 'schema', 'resource', 'endpoint']);

  it('places every layerable node in exactly one non-empty layer', () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.array(
          fc.record({ name: fc.constantFrom('API', 'Core', 'Docs'), picks: fc.array(fc.nat(), { maxLength: 4 }) }),
          { maxLength: 3 },
        ),
        (graph, rawLayers) => {
          const layers = rawLayers.map((l) => ({
            name: l.name,
            nodeIds: graph.nodes.length ? l.picks.map((i) => graph.nodes[i % graph.nodes.length].id) : [],
          }));
          const out = assignLayers(layers, graph.nodes, graph.edges);
          const all = out.flatMap((l) => l.nodeIds);
          const nodeIds = new Set(graph.nodes.map((n) => n.id));
          for (const id of all) expect(nodeIds.has(id)).toBe(true);
          expect(new Set(all).size).toBe(all.length);
          for (const n of graph.nodes) {
            if (LAYERABLE.has(n.type)) expect(all).toContain(n.id);
          }
          for (const l of out) expect(l.nodeIds.length).toBeGreaterThan(0);
        },
      ),
      RUNS,
    );
  });
});

/**
 * The original O(nodes x members) placement, kept as an oracle: the indexed
 * rewrite must place every node in exactly the same layer, in the same order.
 */
function referencePlacement(layers, nodes, edges) {
  const LAYERABLE = new Set(['file', 'config', 'document', 'service', 'pipeline', 'table', 'schema', 'resource', 'endpoint']);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const assigned = new Set();
  const out = layers.map((l) => ({ ...l, nodeIds: l.nodeIds.filter((id) => nodeIds.has(id) && !assigned.has(id) && assigned.add(id)) }));
  const adjacency = new Map();
  for (const e of edges) {
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) continue;
    if (!adjacency.has(e.source)) adjacency.set(e.source, new Set());
    if (!adjacency.has(e.target)) adjacency.set(e.target, new Set());
    adjacency.get(e.source).add(e.target);
    adjacency.get(e.target).add(e.source);
  }
  const candidates = out.filter((l) => l.nodeIds.length > 0);
  for (const node of nodes.filter((n) => LAYERABLE.has(n.type))) {
    if (assigned.has(node.id)) continue;
    if (candidates.length === 0) {
      const fallback = { id: 'layer:other', name: 'Other', nodeIds: [] };
      out.push(fallback);
      candidates.push(fallback);
    }
    let best = candidates[0];
    let bestDepth = -1;
    let bestConn = -1;
    for (const layer of candidates) {
      let depth = 0;
      for (const id of layer.nodeIds) {
        const m = nodeById.get(id);
        if (m?.filePath && node.filePath) depth = Math.max(depth, commonParentDepth(node.filePath, m.filePath));
      }
      const nb = adjacency.get(node.id) ?? new Set();
      const conn = layer.nodeIds.reduce((c, id) => c + (nb.has(id) ? 1 : 0), 0);
      if (depth > bestDepth || (depth === bestDepth && conn > bestConn)) {
        best = layer;
        bestDepth = depth;
        bestConn = conn;
      }
    }
    best.nodeIds.push(node.id);
    assigned.add(node.id);
  }
  return out.filter((l) => l.nodeIds.length > 0).map((l) => [l.id, l.nodeIds]);
}

describe('assignLayers (indexed) matches the reference placement', () => {
  it('places every node exactly like the original algorithm', () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.array(fc.record({ name: fc.constantFrom('API', 'Core', 'Docs', 'Infra'), picks: fc.array(fc.nat(), { maxLength: 5 }) }), { maxLength: 4 }),
        (graph, rawLayers) => {
          const layers = rawLayers.map((l, i) => ({
            id: `layer:${i}`,
            name: l.name,
            description: 'd',
            nodeIds: graph.nodes.length ? l.picks.map((p) => graph.nodes[p % graph.nodes.length].id) : [],
          }));
          const actual = assignLayers(layers.map((l) => ({ ...l, nodeIds: [...l.nodeIds] })), graph.nodes, graph.edges)
            .map((l) => [l.id, l.nodeIds]);
          expect(actual).toEqual(referencePlacement(layers, graph.nodes, graph.edges));
        },
      ),
      RUNS,
    );
  });
});

describe('normalizeTour', () => {
  it('only references existing nodes, without duplicates within a step', () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.array(fc.array(fc.oneof(fc.nat(), goodPath, fc.constant('ghost')), { maxLength: 4 }), { maxLength: 4 }),
        (graph, rawSteps) => {
          const nodeIds = new Set(graph.nodes.map((n) => n.id));
          const steps = rawSteps.map((refs, i) => ({
            title: `S${i}`,
            nodeIds: refs.map((r) => (typeof r === 'number' && graph.nodes.length ? graph.nodes[r % graph.nodes.length].id : r)),
          }));
          const out = normalizeTour(steps, nodeIds, buildPathIndex(graph.nodes));
          for (const step of out) {
            for (const id of step.nodeIds) expect(nodeIds.has(id)).toBe(true);
            expect(new Set(step.nodeIds).size).toBe(step.nodeIds.length);
          }
        },
      ),
      RUNS,
    );
  });
});
