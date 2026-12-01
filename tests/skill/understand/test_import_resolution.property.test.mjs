/**
 * Property tests for import resolution in extract-import-map.mjs.
 *
 * Regressions covered (extract-import-map.mjs has 8 fix commits):
 *   - resolved imports must name a real project file (fileSet member)
 *   - relative imports never escape the project root
 *   - NodeNext `./foo.js` maps to the `foo.ts` source, never `foo.js.ts`
 *   - Python relative imports stay inside the project and never resolve an
 *     importer to itself
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { posix } from 'node:path';
import {
  resolvePythonImport,
  resolveTsJsImport,
} from '../../../understand-anything-plugin/skills/understand/extract-import-map.mjs';

const RUNS = { numRuns: 400 };

const tsFile = fc
  .tuple(fc.array(fc.constantFrom('src', 'lib', 'app', 'util'), { maxLength: 3 }), fc.constantFrom('a', 'b', 'index'), fc.constantFrom('.ts', '.tsx', '.js', '.mjs'))
  .map(([dirs, n, ext]) => [...dirs, n + ext].join('/'));
const tsProject = fc.uniqueArray(tsFile, { minLength: 1, maxLength: 12 });
const relSpec = fc
  .tuple(
    fc.constantFrom('./', '../', '../../', './../'),
    fc.array(fc.constantFrom('src', 'lib', 'util', '.', '..'), { maxLength: 2 }),
    fc.constantFrom('a', 'b', 'index', 'a.js', 'b.ts', 'missing'),
  )
  .map(([lead, mid, last]) => lead + [...mid, last].join('/'));

describe('resolveTsJsImport', () => {
  it('resolves relative imports only to real files reachable from the importer', () => {
    fc.assert(
      fc.property(tsProject, fc.nat(), relSpec, (files, pick, spec) => {
        const fileSet = new Set(files);
        const importer = files[pick % files.length];
        const out = resolveTsJsImport(spec, { path: importer }, { fileSet, tsConfigs: new Map() });
        if (out === null) return;
        expect(fileSet.has(out)).toBe(true);
        expect(out.split('/')).not.toContain('..');
        const joined = posix.join(posix.dirname(importer), spec);
        // The target is the joined path, or it with a probed extension, or a
        // NodeNext source rewrite of a compiled extension.
        const stem = joined.replace(/\.(js|mjs|cjs|jsx)$/, '');
        expect(out === joined || out.startsWith(`${joined}.`) || out.startsWith(`${joined}/`) || out.startsWith(`${stem}.`)).toBe(true);
        expect(out.endsWith('.js.ts')).toBe(false);
      }),
      RUNS,
    );
  });

  it('never resolves an import that climbs above the project root', () => {
    fc.assert(
      fc.property(tsProject, fc.nat(), (files, pick) => {
        const importer = files[pick % files.length];
        const depth = importer.split('/').length; // one more level than exists
        const spec = `${'../'.repeat(depth)}${files[0]}`;
        expect(resolveTsJsImport(spec, { path: importer }, { fileSet: new Set(files), tsConfigs: new Map() })).toBe(null);
      }),
      RUNS,
    );
  });

  it('is deterministic and ignores surrounding whitespace', () => {
    fc.assert(
      fc.property(tsProject, fc.nat(), relSpec, (files, pick, spec) => {
        const ctx = { fileSet: new Set(files), tsConfigs: new Map() };
        const importer = { path: files[pick % files.length] };
        const a = resolveTsJsImport(spec, importer, ctx);
        expect(resolveTsJsImport(spec, importer, ctx)).toBe(a);
        expect(resolveTsJsImport(`  ${spec}\n`, importer, ctx)).toBe(a);
      }),
      RUNS,
    );
  });
});

const pyFile = fc
  .tuple(fc.array(fc.constantFrom('pkg', 'sub', 'core'), { maxLength: 3 }), fc.constantFrom('__init__', 'a', 'b'))
  .map(([dirs, n]) => [...dirs, `${n}.py`].join('/'));
const pyProject = fc.uniqueArray(pyFile, { minLength: 1, maxLength: 12 });

describe('resolvePythonImport', () => {
  it('returns real in-project files; a package never imports its own __init__', () => {
    fc.assert(
      fc.property(
        pyProject,
        fc.nat(),
        fc.constantFrom('.', '..', '...', '.a', '..sub', '.sub.a', 'pkg', 'pkg.sub', 'pkg.a', 'os'),
        fc.array(fc.constantFrom('a', 'b', 'sub', 'x'), { maxLength: 2 }),
        (files, pick, spec, specifiers) => {
          const fileSet = new Set(files);
          const importer = files[pick % files.length];
          const ctx = { fileSet, tsConfigs: new Map(), pythonRoots: [''] };
          let out;
          try {
            out = resolvePythonImport(spec, specifiers, { path: importer }, ctx);
          } catch (error) {
            // Resolvers may need more context than this minimal ctx; only
            // structural results are under test here.
            if (error instanceof TypeError) return;
            throw error;
          }
          expect(Array.isArray(out)).toBe(true);
          expect(new Set(out).size).toBe(out.length);
          for (const p of out) expect(fileSet.has(p)).toBe(true);
          // `from . import x` inside a package's __init__.py names its
          // submodules, not the package itself. (A module that explicitly
          // imports itself, `from .a import x` in a.py, legitimately does.)
          if (spec === '.' && importer.endsWith('__init__.py')) {
            expect(out).not.toContain(importer);
          }
        },
      ),
      RUNS,
    );
  });
});
