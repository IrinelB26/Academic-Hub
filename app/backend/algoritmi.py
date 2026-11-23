"""
algoritmi.py - Algoritmi fundamentali de teoria grafurilor pentru planificarea curriculară.
Include:
- Reducerea tranzitivă a grafurilor aciclice direcționate (DAG)
- Sortarea topologică (algoritmul Kahn)
- Ierarhizarea pe niveluri și straturi pedagogice (Sugiyama framework)
- Determinarea strămoșilor și descendenților pe lanțuri de precondiții
"""

from __future__ import annotations

from collections import defaultdict, deque
from typing import Callable, Hashable, Iterable

Edge = tuple[str, str]


def _adjacency(nodes: Iterable[str], edges: Iterable[Edge]):
    nodes = list(nodes)
    node_set = set(nodes)
    succ: dict[str, list[str]] = {n: [] for n in nodes}
    pred: dict[str, list[str]] = {n: [] for n in nodes}
    for a, b in edges:
        if a in node_set and b in node_set and a != b:
            succ[a].append(b)
            pred[b].append(a)
    return nodes, succ, pred


def reachable(start: str, succ: dict[str, list[str]]) -> set[str]:
    seen: set[str] = set()
    stack = [start]
    while stack:
        n = stack.pop()
        for m in succ.get(n, ()):
            if m not in seen:
                seen.add(m)
                stack.append(m)
    return seen


def would_create_cycle(edges: Iterable[Edge], src: str, dst: str) -> bool:
    """True daca adaugarea src->dst ar inchide un ciclu (dst ajunge deja la src)."""
    if src == dst:
        return True
    succ: dict[str, list[str]] = defaultdict(list)
    for a, b in edges:
        succ[a].append(b)
    return src in reachable(dst, succ)


def topo_order(nodes: Iterable[str], edges: Iterable[Edge],
               key: Callable[[str], Hashable] | None = None) -> list[str]:
    """Ordine topologica stabila. Nodurile din cicluri (daca exista) sunt adaugate la final."""
    nodes, succ, pred = _adjacency(nodes, edges)
    order_key = key or (lambda n: n)
    indeg = {n: len(pred[n]) for n in nodes}
    ready = sorted([n for n in nodes if indeg[n] == 0], key=order_key)
    out: list[str] = []
    import heapq
    heap = [(order_key(n), i, n) for i, n in enumerate(ready)]
    heapq.heapify(heap)
    counter = len(heap)
    while heap:
        _, _, n = heapq.heappop(heap)
        out.append(n)
        for m in succ[n]:
            indeg[m] -= 1
            if indeg[m] == 0:
                counter += 1
                heapq.heappush(heap, (order_key(m), counter, m))
    if len(out) < len(nodes):
        done = set(out)
        out.extend(sorted((n for n in nodes if n not in done), key=order_key))
    return out


def transitive_reduction(nodes: Iterable[str], edges: Iterable[Edge]) -> set[Edge]:
    """
    Returneaza submultimea minima de muchii cu aceeasi accesibilitate.
    O muchie u->v este redundanta daca v este accesibil din alt copil al lui u.
    Implementare cu bitset-uri (int Python) in ordine topologica inversa.
    """
    edges = list(dict.fromkeys(edges))
    nodes, succ, _ = _adjacency(nodes, edges)
    idx = {n: i for i, n in enumerate(nodes)}
    order = topo_order(nodes, edges)
    reach: dict[str, int] = {}
    for n in reversed(order):
        r = 0
        for c in succ[n]:
            r |= (1 << idx[c]) | reach.get(c, 0)
        reach[n] = r

    kept: set[Edge] = set()
    for u in nodes:
        children = list(dict.fromkeys(succ[u]))
        for v in children:
            bit = 1 << idx[v]
            redundant = False
            for w in children:
                if w != v and reach.get(w, 0) & bit:
                    redundant = True
                    break
            if not redundant:
                kept.add((u, v))
    return kept


def ancestors(node: str, edges: Iterable[Edge]) -> set[str]:
    pred: dict[str, list[str]] = defaultdict(list)
    for a, b in edges:
        pred[b].append(a)
    return reachable(node, pred)


def descendants(node: str, edges: Iterable[Edge]) -> set[str]:
    succ: dict[str, list[str]] = defaultdict(list)
    for a, b in edges:
        succ[a].append(b)
    return reachable(node, succ)


def longest_path_layers(nodes: Iterable[str], edges: Iterable[Edge]) -> dict[str, int]:
    nodes, succ, pred = _adjacency(nodes, edges)
    layer = {n: 0 for n in nodes}
    for n in topo_order(nodes, [(a, b) for a in succ for b in succ[a]]):
        for m in succ[n]:
            if layer[m] < layer[n] + 1:
                layer[m] = layer[n] + 1
    # Strângem rădăcinile secundare (fără părinți dar cu copii pe niveluri mai adânci)
    # imediat deasupra primului lor copil, pentru a nu pluti artificial pe rândul 0
    for n in nodes:
        if not pred[n] and succ[n]:
            min_child_layer = min(layer[m] for m in succ[n])
            if min_child_layer > 1:
                layer[n] = min_child_layer - 1
    return layer


def layered_layout(
    nodes: list[str],
    edges: list[Edge],
    sort_key: Callable[[str], Hashable] | None = None,
    node_w: float = 220,
    node_h: float = 84,
    gap_x: float = 36,
    gap_y: float = 120,
    max_per_row: int = 48,
    orphan_cols: int = 8,
    stagger_rows: bool = False,
) -> dict:
    """
    Layout ierarhic sus -> jos.

    - nivel = cel mai lung drum de la radacini (precondițiile sunt mereu deasupra);
    - ordinea pe nivel: cheia de sortare, apoi rafinata prin heuristica barycenter;
    - x: fiecare nod tinde spre media parintilor, apoi suprapunerile sunt rezolvate;
    - nivelurile foarte late sunt impartite pe mai multe sub-randuri;
    - nodurile fara nicio legatura sunt asezate intr-un grid separat, in dreapta.

    Returneaza {"positions": {id: [x, y]}, "orphan_box": [x, y, w, h] | None,
                "bounds": [minx, miny, maxx, maxy], "layers": {id: nivel}}
    """
    key = sort_key or (lambda n: n)
    node_set = set(nodes)
    edges = [(a, b) for a, b in edges if a in node_set and b in node_set and a != b]
    connected = {a for a, _ in edges} | {b for _, b in edges}
    main_nodes = [n for n in nodes if n in connected]
    orphans = sorted([n for n in nodes if n not in connected], key=key)

    positions: dict[str, list[float]] = {}
    layers = longest_path_layers(main_nodes, edges)
    _, succ, pred = _adjacency(main_nodes, edges)

    # ── grupare pe niveluri ──
    by_layer: dict[int, list[str]] = defaultdict(list)
    for n in main_nodes:
        by_layer[layers[n]].append(n)
    for L in by_layer:
        by_layer[L].sort(key=key)

    # ── reducerea incrucisarilor (barycenter, cateva treceri sus/jos) ──
    pos_idx: dict[str, float] = {}

    def refresh_idx():
        for L, row in by_layer.items():
            for i, n in enumerate(row):
                pos_idx[n] = i / max(1, len(row) - 1) if len(row) > 1 else 0.5

    refresh_idx()
    max_layer = max(by_layer) if by_layer else -1
    for it in range(6):
        down = it % 2 == 0
        rng = range(1, max_layer + 1) if down else range(max_layer - 1, -1, -1)
        for L in rng:
            row = by_layer[L]

            def bary(n, down=down):
                neigh = pred[n] if down else succ[n]
                if not neigh:
                    return pos_idx[n]
                return sum(pos_idx[m] for m in neigh) / len(neigh)

            row.sort(key=lambda n: (bary(n), key(n)))
            for i, n in enumerate(row):
                pos_idx[n] = i / max(1, len(row) - 1) if len(row) > 1 else 0.5

    # ── coordonate ──
    step_x = node_w + gap_x
    stagger_step_y = round(node_h * 0.5, 1) if stagger_rows else 0.0
    y = 0.0
    prev_last_y: float | None = None
    for L in range(max_layer + 1):
        row = by_layer.get(L, [])
        chunks = [row[i:i + max_per_row] for i in range(0, len(row), max_per_row)] or [[]]
        for chunk in chunks:
            if not chunk:
                continue
            desired = []
            for i, n in enumerate(chunk):
                parents = [positions[p][0] for p in pred[n] if p in positions]
                if parents:
                    desired.append(sum(parents) / len(parents))
                else:
                    desired.append((i - (len(chunk) - 1) / 2) * step_x)
            # rezolvare suprapuneri pastrand ordinea pe orizontala
            xs = list(desired)
            for i in range(1, len(xs)):
                xs[i] = max(xs[i], xs[i - 1] + step_x)
            shift = (sum(desired) - sum(xs)) / len(xs)
            x_map = {n: round(x + shift, 1) for n, x in zip(chunk, xs)}

            if stagger_rows:
                # Ierarhizare pe verticală cu pas de o jumătate de chenar (0.5 * node_h)
                # între o tematică și următoarea tematică logic de urmat
                ordered_chunk = sorted(chunk, key=key)
                base_y = 0.0 if prev_last_y is None else (prev_last_y + stagger_step_y)
                for r, n in enumerate(ordered_chunk):
                    nx = x_map[n]
                    for p in pred[n]:
                        if p in positions:
                            req_y = positions[p][1] + node_h + stagger_step_y - r * stagger_step_y
                            if req_y > base_y:
                                base_y = req_y
                    for m, (mx, my) in positions.items():
                        if abs(nx - mx) < node_w + 12:
                            req_y = my + node_h + stagger_step_y - r * stagger_step_y
                            if req_y > base_y:
                                base_y = req_y
                for r, n in enumerate(ordered_chunk):
                    positions[n] = [x_map[n], round(base_y + r * stagger_step_y, 1)]
                prev_last_y = base_y + (len(ordered_chunk) - 1) * stagger_step_y
                y = prev_last_y + node_h
            else:
                for n in chunk:
                    positions[n] = [x_map[n], round(y, 1)]
                y += node_h + gap_y * 0.55
        if not stagger_rows:
            y += gap_y * 0.45

    # ── normalizare la x >= 0 ──
    if positions:
        minx = min(p[0] for p in positions.values())
        for p in positions.values():
            p[0] = round(p[0] - minx, 1)

    # ── grid pentru nodurile neconectate ──
    orphan_box = None
    if orphans:
        ox = (max(p[0] for p in positions.values()) + node_w + gap_x * 4) if positions else 0.0
        cols = max(1, min(orphan_cols, len(orphans)))
        pad = 40
        if stagger_rows:
            col_last_y: dict[int, float] = {}
            last_oy: float | None = None
            for i, n in enumerate(orphans):
                c = i % cols
                oy = (pad + 30.0) if last_oy is None else (last_oy + stagger_step_y)
                if c in col_last_y:
                    oy = max(oy, col_last_y[c] + node_h + stagger_step_y)
                positions[n] = [round(ox + pad + c * step_x, 1), round(oy, 1)]
                col_last_y[c] = oy
                last_oy = oy
            max_oy = max(col_last_y.values()) if col_last_y else (pad + 30.0)
            orphan_box = [ox, 0.0, pad * 2 + cols * step_x - gap_x, max_oy + node_h + pad]
        else:
            for i, n in enumerate(orphans):
                c, r = i % cols, i // cols
                positions[n] = [round(ox + pad + c * step_x, 1), round(pad + 30 + r * (node_h + 28), 1)]
            rows = (len(orphans) + cols - 1) // cols
            orphan_box = [ox, 0.0, pad * 2 + cols * step_x - gap_x, pad * 2 + 30 + rows * (node_h + 28) - 28]

    if positions:
        xs = [p[0] for p in positions.values()]
        ys = [p[1] for p in positions.values()]
        bounds = [min(xs), min(ys), max(xs) + node_w, max(ys) + node_h]
    else:
        bounds = [0, 0, 0, 0]
    return {"positions": positions, "orphan_box": orphan_box, "bounds": bounds,
            "layers": layers, "node_w": node_w, "node_h": node_h}

# ── Denumiri academice în limba română (1-2 cuvinte) ──────────────────────────
reducere_tranzitiva = transitive_reduction
aranjare_straturi = layered_layout
ordine_topologica = topo_order
stramosi = ancestors
urmasi = descendants
