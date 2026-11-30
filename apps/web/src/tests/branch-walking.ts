// Browser-compatible: no Node imports. Call runBranchWalkBench() from your app,
// a dev-only route, or Vitest browser mode (wrap it in a `test()` there).

type Part = { type: 'text'; text: string };
type Message = {
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  parts: Part[];
};

export type BenchOptions = {
  messages?: number;   // default 10_000
  kbPerMessage?: number; // default 3
  branchEvery?: number;  // default 20 (each branch point gets 2 dead siblings)
  samples?: number;      // default 50
};

type Stat = { median: number; p95: number; runsPerSample: number };

// Sortable ids, like ULIDs: key order == creation order.
const makeId = (i: number) => `m${String(i).padStart(6, '0')}`;

function makeParts(i: number, kb: number): Part[] {
  const perPart = Math.round((kb * 1000) / 3);
  return [0, 1, 2].map((p) => ({ type: 'text' as const, text: `${i}:${p}:` + 'x'.repeat(perPart) }));
}

export function makeThread(n: number, kb = 3, branchEvery = 20) {
  const messages: Message[] = [];
  let parentId: string | null = null;
  let activePathLength = 0;
  let i = 0;

  while (messages.length < n) {
    const position = activePathLength;
    const role = position % 2 === 0 ? 'user' : 'assistant';

    // Dead branches: earlier versions of this message (regenerations / edits).
    if (position > 0 && position % branchEvery === 0) {
      for (let b = 0; b < 2 && messages.length < n - 1; b++) {
        messages.push({ id: makeId(i), parentId, role, parts: makeParts(i, kb) });
        i++;
      }
    }

    const id = makeId(i);
    messages.push({ id, parentId, role, parts: makeParts(i, kb) });
    i++;
    parentId = id;
    activePathLength++;
  }

  return { messages, activeLeafId: parentId!, activePathLength };
}

// The code under test: what you'd run after getAll() on thread open.
export function walkActivePath(messages: Message[], leafId: string): Message[] {
  const byId = new Map<string, Message>();
  for (const m of messages) byId.set(m.id, m);

  const path: Message[] = [];
  for (let m = byId.get(leafId); m; m = m.parentId ? byId.get(m.parentId) : undefined) {
    path.push(m);
  }
  return path.reverse();
}

// For the "< 2/3 >" sibling switcher.
export function buildChildren(messages: Message[]): Map<string | null, string[]> {
  const children = new Map<string | null, string[]>();
  for (const m of messages) {
    const list = children.get(m.parentId);
    if (list) list.push(m.id);
    else children.set(m.parentId, [m.id]);
  }
  return children;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
let sink = 0; // keeps results alive so the JIT can't drop the work

// Browsers coarsen performance.now() (0.1ms–1ms) unless cross-origin isolated,
// so each sample repeats fn until it takes >= 10ms and reports the per-run average.
async function bench(fn: () => number, samples: number): Promise<Stat> {
  for (let i = 0; i < 3; i++) sink ^= fn();
  let k = 1;
  for (;;) {
    const t0 = performance.now();
    for (let i = 0; i < k; i++) sink ^= fn();
    if (performance.now() - t0 >= 10 || k >= 1024) break;
    k *= 2;
  }
  const times: number[] = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < k; i++) sink ^= fn();
    times.push((performance.now() - t0) / k);
    if (s % 5 === 4) await tick(); // let the page breathe
  }
  times.sort((a, b) => a - b);
  return {
    median: times[Math.floor(times.length / 2)],
    p95: times[Math.floor(times.length * 0.95)],
    runsPerSample: k,
  };
}

export async function runBranchWalkBench(opts: BenchOptions = {}) {
  const n = opts.messages ?? 10_000;
  const kb = opts.kbPerMessage ?? 3;
  const branchEvery = opts.branchEvery ?? 20;
  const samples = opts.samples ?? 50;

  const { messages, activeLeafId, activePathLength } = makeThread(n, kb, branchEvery);
  assert(messages.length === n, 'message count');

  // Correctness
  const path = walkActivePath(messages, activeLeafId);
  assert(path.length === activePathLength, 'path length');
  assert(path[0].parentId === null, 'path starts at root');
  assert(path.at(-1)!.id === activeLeafId, 'path ends at leaf');
  for (let i = 1; i < path.length; i++) {
    assert(path[i].parentId === path[i - 1].id, `parent link at ${i}`);
  }
  const branchPoints = [...buildChildren(messages).values()].filter((c) => c.length > 1);
  assert(branchPoints.every((c) => c.length === 3), 'branch points have 3 siblings');

  // Performance
  const walk = await bench(() => walkActivePath(messages, activeLeafId).length, samples);
  const children = await bench(() => buildChildren(messages).size, samples);
  // Roughly the deserialization cost IndexedDB pays on getAll().
  const clone = await bench(() => structuredClone(messages).length, Math.min(samples, 15));

  const results = {
    messages: n,
    activePath: activePathLength,
    deadBranchMessages: n - activePathLength,
    branchPoints: branchPoints.length,
    walk,
    children,
    clone,
  };

  console.table({
    'messages': n,
    'kb per message': kb,
    'branch every': branchEvery,
    'samples': samples,
    'walk (Map + path)': walk,
    'children map': children,
    structuredClone: clone,
  });

  assert(walk.median < 50, `walk took ${walk.median.toFixed(3)}ms`);
  return results;
}