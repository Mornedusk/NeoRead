// D²RO, following PaddleX layout_analysis/utils.py. Detection rows are
// confidence-sorted and multiple labels can refer to the same query.
export function readingRanks(
  queries: number[],
  relative: Float32Array,
  successor: Float32Array,
  stride: number,
) {
  const ids = [...new Set(queries)].sort((a, b) => a - b);
  const edges = ids.map(() => new Map<number, number>());
  const votes = ids.map(() => 0);
  const scores = ids.map((from, i) =>
    ids.map((to, j) => {
      if (i === j) return 0;
      const offset = from * stride + to;
      if (successor[offset] > 0) edges[i].set(j, successor[offset]);
      const logit = relative[offset];
      if (!Number.isFinite(logit) || !Number.isFinite(successor[offset]))
        throw new Error("版面模型阅读顺序无效");
      const score = 1 / (1 + Math.exp(-logit));
      votes[j] += score;
      return score;
    }),
  );

  // Remove the weakest edge of the first DFS cycle, then search again.
  while (removeCycle(edges)) {}

  const incoming = ids.map(() => 0);
  const neighbors = ids.map(() => [] as number[]);
  edges.forEach((targets, i) => {
    for (const j of targets.keys()) {
      incoming[j]++;
      neighbors[i].push(j);
      neighbors[j].push(i);
    }
  });

  // Keep each weakly connected component contiguous. Its average number
  // of predicted predecessors determines its position on the page.
  const seen = new Set<number>();
  const components = [];
  for (let i = 0; i < ids.length; i++) {
    if (seen.has(i)) continue;
    const nodes = [i];
    seen.add(i);
    for (const node of nodes) {
      for (const neighbor of neighbors[node]) {
        if (seen.has(neighbor)) continue;
        seen.add(neighbor);
        nodes.push(neighbor);
      }
    }
    const mean = nodes.reduce((sum, j) => sum + votes[j], 0) / nodes.length;
    components.push({ nodes, mean });
  }

  const ranks = new Map<number, number>();
  for (const { nodes } of components.sort((a, b) => a.mean - b.mean)) {
    const ready = new Set(nodes.filter((i) => incoming[i] === 0));
    while (ready.size) {
      // Kahn's algorithm with Borda votes restricted to eligible nodes.
      let best = Infinity,
        highest = -1;
      for (const i of ready) {
        let sum = 0;
        for (const j of ready) sum += scores[i][j];
        if (sum > highest || (sum === highest && i < best)) {
          highest = sum;
          best = i;
        }
      }
      ready.delete(best);
      ranks.set(ids[best], ranks.size);
      for (const next of edges[best].keys())
        if (--incoming[next] === 0) ready.add(next);
    }
  }
  return ranks;
}

function removeCycle(edges: Map<number, number>[]) {
  const visited = new Set<number>();
  const path: number[] = [];
  function visit(i: number): boolean {
    visited.add(i);
    path.push(i);
    for (const j of edges[i].keys()) {
      if (!visited.has(j)) {
        if (visit(j)) return true;
        continue;
      }
      const start = path.indexOf(j);
      if (start < 0) continue;
      path.push(j);
      let weakest = start;
      for (let k = start + 1; k < path.length - 1; k++)
        if (
          edges[path[k]].get(path[k + 1])! <
          edges[path[weakest]].get(path[weakest + 1])!
        )
          weakest = k;
      edges[path[weakest]].delete(path[weakest + 1]);
      return true;
    }
    path.pop();
    return false;
  }
  return edges.some((_, i) => !visited.has(i) && visit(i));
}
