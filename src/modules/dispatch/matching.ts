export interface MatchOrder {
  id: string;
  readyMs: number;
  candidates: { id: string; slots: number; cost: number }[];
}

interface Edge { to: number; reverse: number; capacity: number; cost: number }

// Residual reverse edges let a later order move an earlier match rather than
// lose a feasible pair. Augment until no path remains, even for costly trips.
export function matchOrders(input: MatchOrder[], now = Date.now()) {
  const orders = [...input].sort((a,b) => a.readyMs - b.readyMs || a.id.localeCompare(b.id));
  const slots = new Map<string,number>();
  for (const order of orders) for (const c of order.candidates) {
    slots.set(c.id, Math.min(slots.get(c.id) ?? Infinity, c.slots));
  }
  const source = 0;
  const sink = orders.length + slots.size + 1;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  function add(a: number, b: number, cost: number) {
    const edge = { to:b, reverse:graph[b]!.length, capacity:1, cost };
    graph[a]!.push(edge);
    graph[b]!.push({to:a, reverse:graph[a]!.length-1, capacity:0, cost:-cost});
    return edge;
  }
  const riders = new Map<string,number>();
  for (const [id, count] of slots) {
    const node = orders.length + riders.size + 1;
    riders.set(id,node);
    // Prefer distributing trips before using a second free slot.
    for (let i=0; i<Math.min(count,orders.length); i++) add(node,sink,i*20_000);
  }
  const pairs = orders.flatMap((order,i) => {
    const age = Math.max(0,Math.floor((now-order.readyMs)/30_000));
    add(source,i+1,-age*100_000);
    return order.candidates.map(c => ({
      order:order.id, rider:c.id, edge:add(i+1,riders.get(c.id)!,Math.round(c.cost*1000)),
    }));
  });
  // Shortest augmenting paths with negative residual costs. Worker windows
  // are bounded by local concurrency and capped at 32 orders.
  for (;;) {
    const dist = Array<number>(graph.length).fill(Infinity);
    const prev = new Map<number,Edge>();
    const queue = [source];
    const queued = new Set(queue);
    dist[source] = 0;
    for (let i=0; i<queue.length; i++) {
      const from = queue[i]!;
      queued.delete(from);
      for (const edge of graph[from]!) {
        const cost = dist[from]! + edge.cost;
        if (!edge.capacity || cost >= dist[edge.to]!) continue;
        dist[edge.to] = cost;
        prev.set(edge.to,edge);
        if (!queued.has(edge.to)) { queue.push(edge.to); queued.add(edge.to); }
      }
    }
    if (!prev.has(sink)) break;
    for (let node=sink; node!==source;) {
      const edge = prev.get(node)!;
      const reverse = graph[node]![edge.reverse]!;
      edge.capacity--;
      reverse.capacity++;
      node = reverse.to;
    }
  }
  return new Map(pairs.filter(pair => !pair.edge.capacity).map(pair => [pair.order,pair.rider]));
}
