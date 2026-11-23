from pathlib import Path
from app.backend.curricula import (
    load_corpus,
    DEFAULT_EXCLUDE,
    TEXT_DIR,
    parse_file,
    parse_competente_list,
    parse_obiective_list,
    extract_hw_sw_conditii,
    deduce_hw_sw_conditions,
    extract_discipline_keywords,
)


def test_corpus_loading():
    disciplines = load_corpus(TEXT_DIR)
    assert len(disciplines) >= 1, f"Expected at least 1 discipline, got {len(disciplines)}"

    # Verificăm că excluderile funcționează
    for d in disciplines:
        hay = (d.id + " " + d.title).lower()
        for excl in DEFAULT_EXCLUDE:
            assert excl not in hay, f"Discipline {d.id} should have been excluded by pattern '{excl}'"

    # Verificăm inițiale unice
    initials_set = set()
    for d in disciplines:
        assert d.initials, f"Discipline {d.id} has empty initials"
        assert d.initials not in initials_set, f"Collision detected for initials {d.initials} ({d.id})"
        initials_set.add(d.initials)


def test_sample_parsing():
    sample_file = TEXT_DIR / "anul_1_master" / "semestrul_1" / "MIA.txt"
    if sample_file.exists():
        d = parse_file(sample_file, TEXT_DIR)
        assert d.title.upper() == "MODELE ALE INTELIGENŢEI ARTIFICIALE"
        assert d.program == "master"
        assert d.year == 1
        assert d.semester == 1
        assert len(d.items) > 10
        comp_list = parse_competente_list(d.competente)
        assert len(comp_list) >= 2
        for c in comp_list:
            assert "C1" not in c and "C3" not in c
            assert "PC din 6" not in c
        ob_list = parse_obiective_list(d.obiective)
        assert len(ob_list) >= 2
        hw_sw = extract_hw_sw_conditii(d.conditii)
        assert len(hw_sw) >= 1

        # Test deducere condiții software & hardware
        deduced = deduce_hw_sw_conditions(d)
        assert len(deduced) >= 2
        assert any("PC" in item or "Calculatoare" in item for item in deduced)

        # Test extragere cuvinte cheie
        keywords = extract_discipline_keywords(d)
        assert len(keywords) >= 10
