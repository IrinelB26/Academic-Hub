from app.backend.algoritmi import (
    transitive_reduction,
    would_create_cycle,
    ancestors,
    descendants,
    layered_layout,
)


def test_transitive_reduction_triangle():
    # Triunghi clasic: A->B, B->C, A->C
    # A->C este redundantă deoarece se poate ajunge la C prin B
    nodes = ["A", "B", "C"]
    edges = [("A", "B"), ("B", "C"), ("A", "C")]

    reduced = transitive_reduction(nodes, edges)
    assert ("A", "B") in reduced
    assert ("B", "C") in reduced
    assert ("A", "C") not in reduced
    assert len(reduced) == 2


def test_transitive_reduction_diamond():
    # Romb: A->B, A->C, B->D, C->D
    # Nicio muchie nu este redundantă!
    nodes = ["A", "B", "C", "D"]
    edges = [("A", "B"), ("A", "C"), ("B", "D"), ("C", "D")]

    reduced = transitive_reduction(nodes, edges)
    assert len(reduced) == 4
    for e in edges:
        assert e in reduced


def test_cycle_detection():
    edges = [("A", "B"), ("B", "C"), ("C", "D")]

    # Adăugarea D->A ar crea un ciclu
    assert would_create_cycle(edges, "D", "A") is True

    # Adăugarea D->B ar crea un ciclu
    assert would_create_cycle(edges, "D", "B") is True

    # Adăugarea A->D sau A->A
    assert would_create_cycle(edges, "A", "A") is True
    assert would_create_cycle(edges, "A", "D") is False
    assert would_create_cycle(edges, "B", "D") is False


def test_ancestors_and_descendants():
    edges = [("A", "B"), ("B", "C"), ("C", "D"), ("X", "C")]

    # Strămoșii lui D sunt C, B, A, X
    anc_d = ancestors("D", edges)
    assert anc_d == {"A", "B", "C", "X"}

    # Descendenții lui A sunt B, C, D
    desc_a = descendants("A", edges)
    assert desc_a == {"B", "C", "D"}


def test_layered_layout():
    nodes = ["A", "B", "C", "Orphan"]
    edges = [("A", "B"), ("B", "C")]

    res = layered_layout(nodes, edges, node_w=200, node_h=80)
    pos = res["positions"]

    assert "A" in pos and "B" in pos and "C" in pos and "Orphan" in pos

    # Nivelul Y pentru precondiții trebuie să fie strict mai mic (adică desenat mai sus)
    assert pos["A"][1] < pos["B"][1]
    assert pos["B"][1] < pos["C"][1]


def test_layered_layout_stagger_rows():
    # Nodurile B1, B2, B3 se află pe același nivel topologic (copiii lui A, părinții lui C)
    nodes = ["A", "B3", "B1", "B2", "C"]
    edges = [("A", "B1"), ("A", "B2"), ("A", "B3"), ("B1", "C"), ("B2", "C"), ("B3", "C")]
    order_map = {"A": 0, "B1": 1, "B2": 2, "B3": 3, "C": 4}

    res = layered_layout(
        nodes,
        edges,
        sort_key=lambda n: order_map[n],
        node_w=250,
        node_h=96,
        stagger_rows=True,
    )
    pos = res["positions"]

    # Toate muchiile merg strict în jos, iar nodurile de pe același rând (B1, B2, B3)
    # sunt ierarhizate pe verticală cu pas de o jumătate de chenar (0.5 * node_h = 48px)
    assert pos["A"][1] < pos["B1"][1] < pos["B2"][1] < pos["B3"][1] < pos["C"][1]
    assert pos["B2"][1] - pos["B1"][1] == 48.0
    assert pos["B3"][1] - pos["B2"][1] == 48.0
    # Și își păstrează coloanele orizontale distincte fără suprapunere
    xs = sorted([pos["B1"][0], pos["B2"][0], pos["B3"][0]])
    assert xs[1] - xs[0] >= 250
    assert xs[2] - xs[1] >= 250
