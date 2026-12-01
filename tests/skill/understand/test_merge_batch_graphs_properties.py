#!/usr/bin/env python3
"""
Property tests for merge-batch-graphs.py (stdlib only — CI has no Hypothesis).

Each test draws a few hundred random cases from a seeded generator that mixes
canonical values, LLM-style aliases, wrong types and dangling references, and
asserts invariants every downstream stage relies on. On failure the message
includes the seed and the offending input so the case can be replayed.

Run from the repo root:
    python -m unittest tests.skill.understand.test_merge_batch_graphs_properties -v
"""

from __future__ import annotations

import importlib.util
import math
import random
import sys
import unittest
from pathlib import Path
from typing import Any

_MODULE_PATH = (
    Path(__file__).resolve().parents[3]
    / "understand-anything-plugin" / "skills" / "understand" / "merge-batch-graphs.py"
)


def _load() -> Any:
    spec = importlib.util.spec_from_file_location("merge_batch_graphs_props", _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules["merge_batch_graphs_props"] = module
    spec.loader.exec_module(module)
    return module


mbg = _load()
RUNS = 400
SEED = 20261201

PREFIXES = ["file", "function", "func", "class", "module", "config", "my-app", "proj"]
PATHS = ["src/a.ts", "src/b.py", "lib/c.go", "tests/a.test.ts", "Foo", "bar"]
TYPES = ["file", "function", "class", "module", "config", "document", "table"]


def _rand_id(rng: random.Random) -> str:
    parts = [rng.choice(PREFIXES) for _ in range(rng.randint(0, 3))]
    parts.append(rng.choice(PATHS))
    if rng.random() < 0.3:
        parts.append(rng.choice(["Foo", "bar", "run"]))
    return ":".join(parts)


def _rand_value(rng: random.Random) -> Any:
    return rng.choice([
        None, True, False, 0, 1, 5, 9, -3, 2.5, float("nan"), float("inf"), float("-inf"),
        "low", "HIGH", " Medium ", "simple", "weird", "", [], {}, "complex",
    ])


class NormalizeComplexityProperties(unittest.TestCase):
    def test_total_and_valid(self) -> None:
        rng = random.Random(SEED)
        for _ in range(RUNS):
            v = _rand_value(rng)
            try:
                out, status = mbg.normalize_complexity(v)
            except Exception as exc:  # pragma: no cover - failure path
                self.fail(f"normalize_complexity({v!r}) raised {exc!r} (seed {SEED})")
            self.assertIn(out, {"simple", "moderate", "complex"}, f"input {v!r}")
            self.assertIn(status, {"valid", "mapped", "unknown"}, f"input {v!r}")

    def test_idempotent(self) -> None:
        rng = random.Random(SEED + 1)
        for _ in range(RUNS):
            v = _rand_value(rng)
            once, _ = mbg.normalize_complexity(v)
            self.assertEqual(mbg.normalize_complexity(once), (once, "valid"), f"input {v!r}")


class NormalizeDirectionProperties(unittest.TestCase):
    def test_total_valid_idempotent(self) -> None:
        rng = random.Random(SEED + 2)
        for _ in range(RUNS):
            v = rng.choice([None, 3, "Forward", "BOTH", "mutual", "backward", "sideways", "", []])
            out = mbg.normalize_direction(v)
            self.assertIn(out, {"forward", "backward", "bidirectional"})
            self.assertEqual(mbg.normalize_direction(out), out)


class NormalizeNodeIdProperties(unittest.TestCase):
    def test_idempotent(self) -> None:
        rng = random.Random(SEED + 3)
        for _ in range(RUNS):
            nid = _rand_id(rng)
            node = {"type": rng.choice(TYPES), "filePath": rng.choice(PATHS), "name": "Foo"}
            once = mbg.normalize_node_id(nid, node)
            self.assertEqual(mbg.normalize_node_id(once, node), once, f"id {nid!r} node {node!r}")

    def test_result_carries_a_known_prefix(self) -> None:
        rng = random.Random(SEED + 4)
        for _ in range(RUNS):
            nid = _rand_id(rng)
            out = mbg.normalize_node_id(nid, {"type": rng.choice(TYPES), "filePath": "src/a.ts", "name": "Foo"})
            self.assertTrue(
                any(out.startswith(f"{p}:") for p in mbg.VALID_NODE_PREFIXES),
                f"id {nid!r} -> {out!r}",
            )
            self.assertFalse(out.startswith("func:"), f"legacy prefix survived: {nid!r} -> {out!r}")


def _rand_batches(rng: random.Random) -> list[dict[str, Any]]:
    batches = []
    for _ in range(rng.randint(1, 3)):
        nodes = []
        for _ in range(rng.randint(0, 6)):
            node: dict[str, Any] = {
                "id": _rand_id(rng),
                "type": rng.choice(TYPES + ["Widget"]),
                "name": rng.choice(["a", "b", "Foo"]),
                "filePath": rng.choice(PATHS),
                "summary": "s",
                "tags": [],
                "complexity": _rand_value(rng),
            }
            if rng.random() < 0.1:
                node.pop("id")
            nodes.append(node)
        edges = []
        for _ in range(rng.randint(0, 8)):
            edges.append({
                "source": _rand_id(rng),
                "target": _rand_id(rng),
                "type": rng.choice(["imports", "calls", "tested_by", "contains"]),
                "direction": rng.choice(["forward", "both", None]),
                "weight": rng.choice([0.5, "0.7", None, 2, -1]),
            })
        batches.append({"nodes": nodes, "edges": edges})
    return batches


class MergeAndNormalizeProperties(unittest.TestCase):
    def test_output_is_closed_unique_and_canonical(self) -> None:
        rng = random.Random(SEED + 5)
        for _ in range(RUNS):
            batches = _rand_batches(rng)
            try:
                graph, report = mbg.merge_and_normalize(batches)
            except Exception as exc:  # pragma: no cover - failure path
                self.fail(f"merge_and_normalize raised {exc!r} on {batches!r}")
            ids = [n["id"] for n in graph["nodes"]]
            self.assertEqual(len(ids), len(set(ids)), "duplicate node ids")
            id_set = set(ids)
            keys = set()
            for e in graph["edges"]:
                self.assertIn(e["source"], id_set, f"dangling source in {e!r}")
                self.assertIn(e["target"], id_set, f"dangling target in {e!r}")
                self.assertIn(e.get("direction"), {"forward", "backward", "bidirectional"})
                key = (e["source"], e["target"], e["type"])
                self.assertNotIn(key, keys, f"duplicate edge {key!r}")
                keys.add(key)
            for n in graph["nodes"]:
                self.assertIn(n.get("complexity"), {"simple", "moderate", "complex"}, n)
            self.assertIsInstance(report, list)

    def test_deterministic(self) -> None:
        rng = random.Random(SEED + 6)
        for _ in range(RUNS // 4):
            batches = _rand_batches(rng)
            a, _ = mbg.merge_and_normalize([dict(b, nodes=[dict(n) for n in b["nodes"]], edges=[dict(e) for e in b["edges"]]) for b in batches])
            b, _ = mbg.merge_and_normalize([dict(b, nodes=[dict(n) for n in b["nodes"]], edges=[dict(e) for e in b["edges"]]) for b in batches])
            self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
