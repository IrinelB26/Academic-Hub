"""
curricula.py - Modul academic pentru încărcarea, parsarea și normalizarea fișelor de disciplină.
Procesează fișierele din `text_fd/` (formatate cheie = {"valoare"}) și construiește
structurile de date curriculare (`Disciplina`, `Element`) necesare procesării multi-agent.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Iterable

ROOT_DIR = Path(__file__).resolve().parents[2]
TEXT_DIR = ROOT_DIR / "text_fd"

DEFAULT_EXCLUDE = [
    "practica",
    "disertatie",
    "formular",
    "activitate de proiectare",
    "elaborare proiect",
    "sport",
]

_LINE = re.compile(r'^\s*([a-zA-Z]+(?:_\d+)?)\s*=\s*\{"(.*)"\}\s*$')
_ITEM_KEY = re.compile(r'^(curs|laborator|seminar|proiect)_\d+$')
_BIB_KEY = re.compile(r'^bibliografie_\d+$')

# Cuvinte tipice listelor de metode/materiale (nu sunt tematici)
_NOISE_WORDS = [
    "prelegerea", "explicatia", "explicaţia", "descrierea si exemplificarea",
    "demonstratia", "problematizarea", "conversatia", "videoproiector",
    "suport documentar", "lucrul in grup", "lucrul în grup", "teme individuale",
    "studiul de caz", "dezbaterea", "exercitiul", "calculator,",
]
_STOP_INITIALS = {"si", "și", "şi", "?i", "de", "in", "în", "pe", "a", "al", "ale",
                  "cu", "pentru", "la", "din", "the", "of", "and", "-"}


@dataclass
class Item:
    key: str          # ex. curs_3 (unic in cadrul disciplinei dupa renumerotare)
    kind: str         # curs | laborator | proiect
    text: str


@dataclass
class Discipline:
    id: str                    # cale relativa fara extensie, ex. anul_1_master/semestrul_1/MIA
    title: str
    initials: str
    program: str               # licenta | master
    year: int
    semester: int
    sem_index: int             # ordinea globala: licenta 1..8, master 9..12
    preconditii: str
    competente: str
    conditii: str = ""
    obiective: str = ""
    items: list[Item] = field(default_factory=list)
    bibliography: list[str] = field(default_factory=list)
    file: str = ""

    def to_dict(self) -> dict:
        d = asdict(self)
        return d

    @property
    def label(self) -> str:
        prog_map = {"master": "Master ", "liceu": "Liceu ", "generala": "Generală "}
        prog = prog_map.get(self.program, "")
        return f"{prog}An {self.year} · Sem {self.semester}"


# ── Utilitare ─────────────────────────────────────────────────────────────────

def _fix_text(s: str) -> str:
    """Repara cateva artefacte frecvente de codare din PDF-uri."""
    s = s.replace("\u0007", " ").replace("\ufffd", "î")
    s = re.sub(r"(?<!\w)\?i(?!\w)", "și", s)           # ?i  -> și
    s = re.sub(r"(?<![\w])\?(?=t)", "Ș", s)            # ?tiinta -> Știința
    s = re.sub(r"(?<=\w)\?(?=t)", "ș", s)              # cuno?tinte -> cunoștințe
    s = re.sub(r"(?<=\w)\?(?=\w)", "ț", s)             # Aplica?ii -> Aplicații
    # Reparare cuvinte rupte frecvent la extragerea din tabele PDF
    s = re.sub(r"\bcalculat\s+oare\b", "calculatoare", s, flags=re.IGNORECASE)
    s = re.sub(r"\bsoftw\s+are\b", "software", s, flags=re.IGNORECASE)
    s = re.sub(r"\bv\s+ideoproiector\b", "videoproiector", s, flags=re.IGNORECASE)
    s = re.sub(r"\bmod\s+elelor\b", "modelelor", s, flags=re.IGNORECASE)
    s = re.sub(r"\bcomponente\s+lor\b", "componentelor", s, flags=re.IGNORECASE)
    s = re.sub(r"\bpr\s+oiectarea\b", "proiectarea", s, flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", s)
    return s.strip()


def parse_competente_list(raw: str) -> list[str]:
    """
    Parsează secțiunea de competențe într-o listă de enunțuri curate,
    fără antete ('Competențe profesionale / transversale'), fără identificatori
    de competență (ex: C1, C2.1, CT1) și fără numărul de puncte din paranteze (ex: '(4 PC din 6)').
    """
    if not raw:
        return []
    t = _fix_text(raw)
    if t.lower() in ("nespecificat", "nu este cazul", "-"):
        return []

    # Eliminăm antetele de secțiune
    t = re.sub(r"\bCompeten[tțţ]e\s+profesionale\s*:?", " | ", t, flags=re.IGNORECASE)
    t = re.sub(r"\bCompeten[tțţ]e\s+transversale(?:\s+transversale)?\s*[-:]?", " | ", t, flags=re.IGNORECASE)
    t = re.sub(r"(?:F\d+-REG-[\d-]+\s*)?/\s*\d+\s+\d+\b", " ", t)

    # Despărțim după identificatorii de competență (ex: • C1., C2.1, CT1, CP2) sau separatorul |
    parts = re.split(r"(?:[•\u2022]\s*)?\b(?:C|CT|CP)\d+(?:\.\d+)?\.?\s*|\|", t)

    cleaned_list: list[str] = []
    for p in parts:
        item = p.strip()
        if not item:
            continue
        # Eliminăm punctele de credit din paranteze: ex. "- (4 PC din 6)", "(4 p.c.)", "(3 PC):"
        item = re.sub(
            r"[\s\-–—]*\(\s*\d+(?:[.,]\d+)?\s*(?:PC|p\.?\s*c\.?|puncte(?:\s+de)?\s+credit)[^)]*\)\s*[:;,.]*",
            "",
            item,
            flags=re.IGNORECASE,
        )
        # Eliminăm punctele reziduale de la final (ex: "1P", "2P")
        item = re.sub(r"[\s;:]+\d+\s*P\b\s*[:;.]*$", "", item, flags=re.IGNORECASE)
        item = item.strip(" \t\r\n•\u2022-;:,.")
        if len(item) >= 8 and item.lower() not in ("transversale", "profesionale", "nespecificat"):
            cleaned_list.append(item)

    return cleaned_list


def parse_obiective_list(raw: str) -> list[str]:
    """
    Extrage obiectivele specifice (7.2) și obiectivul general (7.1) ale disciplinei
    într-o listă curată de enunțuri, fără numerele de subsecțiune (7.1, 7.2).
    """
    if not raw:
        return []
    t = _fix_text(raw)
    if t.lower() in ("nespecificat", "nu este cazul", "-"):
        return []

    t = re.sub(r"(?:F\d+-REG-[\d-]+\s*)?/\s*\d+\s+\d+\b", " ", t)

    # Luăm cu prioritate secțiunea 7.2 (Obiectivele specifice) dacă există
    m72 = re.search(r"7\.2\.?\s*(?:Obiective(?:le)?\s*(?:specifice|cognitive)?)?(.*)$", t, flags=re.IGNORECASE)
    target = m72.group(1).strip() if m72 else t

    # Eliminăm etichetele intermediare ('Obiectivele specifice', 'Obiective cognitive:', 'Procedurale:', 'Atitudinale:')
    target = re.sub(
        r"\b(?:7\.[12]\.?\s*)?(?:Obiectivul\s+general\s+al\s+disciplinei|Obiective(?:le)?\s+specifice|Obiective\s+(?:cognitive|procedurale|atitudinale)|(?:Cognitive|Procedurale|Atitudinale)\s*:)\s*",
        " | ",
        target,
        flags=re.IGNORECASE,
    )

    # Despărțim după marcatori bullet (•), liniuțe de dialog/listă (" - să ") sau ";"
    raw_parts = re.split(r"[•\u2022]|(?:\s+-\s+(?=[sS][ăa]\b|[A-ZĂÂÎȘȚ]))|;|\|", target)
    out: list[str] = []
    for p in raw_parts:
        item = p.strip(" \t\r\n•\u2022-;:,.")
        if len(item) >= 10:
            item = item[:1].upper() + item[1:]
            out.append(item)

    if not out:
        # Fallback pe întregul text curățat de antetul 7.1
        cleaned = re.sub(r"^7\.1\.?\s*Obiectivul\s+general\s+al\s+disciplinei\s*", "", t, flags=re.IGNORECASE).strip(" -;:,.")
        if len(cleaned) >= 10:
            out.append(cleaned)

    return out


def build_discipline_summary(disc: Discipline) -> str:
    """
    Construiește o descriere concisă și coerentă a disciplinei pornind de la
    obiectivul general (7.1) și principalele teme/activități din fișă.
    """
    parts: list[str] = []
    if disc.obiective:
        t = _fix_text(disc.obiective)
        if t.lower() not in ("nespecificat", "nu este cazul", "-"):
            m71 = re.search(
                r"7\.1\.?\s*(?:Obiectivul\s+general\s+al\s+disciplinei)?\s*(.*?)(?=\s*7\.2\.?|$)",
                t,
                flags=re.IGNORECASE,
            )
            gen = (m71.group(1) if m71 else t).strip(" \t\r\n-;:,.")
            gen = re.sub(r"^Obiectivul\s+general\s+al\s+disciplinei\s*:?\s*", "", gen, flags=re.IGNORECASE).strip()
            if len(gen) >= 12:
                if gen[-1] not in ".!?":
                    gen += "."
                parts.append(gen[0].upper() + gen[1:])

    # Extragem primele 5 teme distincte din cursuri (sau alte activități dacă nu există cursuri)
    topic_titles: list[str] = []
    seen: set[str] = set()
    preferred = [it for it in disc.items if it.kind == "curs"] or list(disc.items)
    for it in preferred:
        main = it.text.split(" \u2014 ")[0].strip(" .;,-")
        main = re.sub(r"\s*[–\-]\s*\d+\s*(?:ore|h).*$", "", main, flags=re.IGNORECASE).strip(" .;,-")
        if len(main) >= 4 and main.lower() not in seen:
            seen.add(main.lower())
            topic_titles.append(main)
        if len(topic_titles) >= 5:
            break

    if topic_titles:
        parts.append("Principalele teme abordate includ: " + "; ".join(topic_titles) + ".")

    if not parts and disc.competente:
        comp = parse_competente_list(disc.competente)
        if comp:
            parts.append(" ".join(comp[:2]))

    return " ".join(parts).strip()


def extract_hw_sw_conditii(raw: str) -> list[str]:
    """
    Extrage doar programele software și aparatura hardware din secțiunea 5 (Condiții),
    ignorând sălile, capacitatea de locuri, tablele, videoproiectoarele și ecranele de proiecție.
    """
    if not raw:
        return []
    t = _fix_text(raw)
    if t.lower() in ("nespecificat", "nu este cazul", "-"):
        return []

    found: list[str] = []
    low = t.lower()

    # Programe software menționate explicit
    m_sw = re.search(
        r"(software\s+[^.,;–\-\n]+?)(?=\s+capacitate\b|\s*[.,;–\-]|$)",
        t,
        flags=re.IGNORECASE,
    )
    if m_sw:
        sw_phrase = m_sw.group(1).strip()
        sw_phrase = re.sub(r"\s+provenind\s+de\s+la\s+", " ", sw_phrase, flags=re.IGNORECASE)
        found.append(sw_phrase[:1].upper() + sw_phrase[1:])

    # Echipamente / aparatură / machete de laborator
    if re.search(r"\bechipamente\s+[șsş]i\s+aparatur[ăa]\s+de\s+laborator\b", low):
        found.append("Echipamente și aparatură de laborator")
    elif re.search(r"\baparatur[ăa]\s+de\s+laborator\b", low):
        found.append("Aparatură de laborator")

    if re.search(r"\bmachete\s+de\s+laborator\b", low):
        found.append("Machete de laborator")

    # Calculatoare / PC
    if re.search(r"\b(?:calculatoare|pc|posturi\s+de\s+lucru\s+dotate\s+cu\s+pc)\b", low):
        found.append("Calculatoare PC")

    return found


SW_DEDUCE_PATTERNS = [
    (r"\b(?:Cadence)\b", "Software CAD Cadence"),
    (r"\b(?:Mentor\s+Graphics)\b", "Software CAD Mentor Graphics"),
    (r"\b(?:OrCAD\s+Capture)\b", "OrCAD Capture (Editor Schematic)"),
    (r"\b(?:OrCAD(?:\s+Layout|\s+PCB\s+Editor)?)\b", "OrCAD Layout / PCB Editor"),
    (r"\b(?:Altium(?:\s+Designer)?)\b", "Altium Designer"),
    (r"\b(?:KiCad)\b", "KiCad EDA"),
    (r"\b(?:SPICE|LTspice|PSpice)\b", "Simulator circuite SPICE / PSpice"),
    (r"\b(?:MATLAB)\b", "Mediu de calcul numeric MATLAB"),
    (r"\b(?:Simulink)\b", "Mediu de simulare Simulink"),
    (r"\b(?:Control\s+System\s+Toolbox)\b", "MATLAB Control System Toolbox"),
    (r"\b(?:Fuzzy\s+Logic\s+Toolbox)\b", "MATLAB Fuzzy Logic Toolbox"),
    (r"\b(?:Neural\s+Network\s+Toolbox|Deep\s+Learning\s+Toolbox)\b", "MATLAB Deep Learning Toolbox"),
    (r"\b(?:Python)\b", "Limbajul de programare Python"),
    (r"\b(?:PyTorch|TensorFlow|Keras)\b", "Framework-uri Deep Learning (PyTorch / TensorFlow)"),
    (r"\b(?:limbajul\s+C\+\+|C\+\+)\b", "Limbajul de programare C++"),
    (r"\b(?:limbajul\s+C\b|limbajului\s+C\b)\b", "Limbajul de programare C"),
    (r"\b(?:Java)\b", "Limbajul de programare Java"),
    (r"\b(?:VHDL|Verilog)\b", "Limbaj de descriere hardware (VHDL / Verilog)"),
    (r"\b(?:Quartus|Vivado|Xilinx|Altera)\b", "Mediu de dezvoltare FPGA (Quartus / Vivado)"),
    (r"\b(?:Code::Blocks|Visual\s+Studio|VS\s+Code|GCC|MinGW)\b", "Mediu de dezvoltare IDE / Compilator C/C++"),
    (r"\b(?:LabVIEW)\b", "Mediu de instrumentație virtuală LabVIEW"),
]

HW_DEDUCE_PATTERNS = [
    (r"\b(?:calculatoare|posturi\s+de\s+lucru\s+dotate\s+cu\s+pc|calculatoare\s+pc)\b", "Calculatoare PC"),
    (r"\b(?:echipamente\s+[șsş]i\s+aparatur[ăa]\s+de\s+laborator|aparatur[ăa]\s+de\s+laborator)\b", "Echipamente și aparatură de laborator"),
    (r"\b(?:machete\s+de\s+laborator|machete\s+experimentale)\b", "Machete experimentale de laborator"),
    (r"\b(?:osciloscop(?:e|eul)?)\b", "Osciloscoape de laborator"),
    (r"\b(?:multimetr(?:u|e)?)\b", "Multimetre digitale"),
    (r"\b(?:generator\s+de\s+semnal)\b", "Generatoare de semnal"),
    (r"\b(?:surse?\s+de\s+alimentare)\b", "Surse de alimentare de laborator"),
    (r"\b(?:kituri?\s+fpga|pl[ăa]ci?\s+de\s+dezvoltare)\b", "Plăci de dezvoltare / Kituri FPGA"),
    (r"\b(?:microcontroll?er(?:e)?|arduino|stm32|pic|esp32)\b", "Microcontrollere și plăci embedded"),
]


def deduce_hw_sw_conditions(disc: Discipline, extra_topics: list[dict] = None) -> list[str]:
    """
    Deduce automat programele software, limbajele de programare și aparatura hardware
    din totalitatea informațiilor materiei (condiții, competențe, obiective, cursuri,
    laboratoare, proiecte, bibliografie și tematicile asociate).
    """
    found = []
    seen = set()

    def add(item: str):
        if item and item.lower() not in seen:
            seen.add(item.lower())
            found.append(item)

    # 1. Preluăm ce a fost extras explicit din condiții
    for explicit_tool in extract_hw_sw_conditii(disc.conditii):
        add(explicit_tool)

    # 2. Colectăm tot textul din fișă și tematici
    corpus_parts = [disc.conditii, disc.competente, disc.obiective]
    for it in disc.items:
        corpus_parts.append(it.text)
    for b in disc.bibliography:
        corpus_parts.append(b)
    if extra_topics:
        for t in extra_topics:
            corpus_parts.append(t.get("title", ""))
            corpus_parts.append(t.get("summary", ""))

    full_text = " ".join(corpus_parts)

    # 3. Detectăm programe software și limbaje de programare
    for pattern, label in SW_DEDUCE_PATTERNS:
        if re.search(pattern, full_text, flags=re.IGNORECASE):
            add(label)

    # 4. Detectăm aparatură hardware și echipamente
    for pattern, label in HW_DEDUCE_PATTERNS:
        if re.search(pattern, full_text, flags=re.IGNORECASE):
            add(label)

    # Fallbackuri garantate pentru discipline tehnice universitare
    if not any("calculatoare" in s.lower() for s in found):
        add("Calculatoare PC")
    if not any("aparatur" in s.lower() or "laborator" in s.lower() for s in found) and any(it.kind == "laborator" for it in disc.items):
        add("Aparatură și echipamente de laborator")

    return found


STOP_KEYWORDS = {
    "si", "și", "de", "la", "in", "în", "cu", "pe", "pentru", "ale", "unui", "unei", "unor", "din", "sub",
    "fara", "fără", "prin", "catre", "către", "dintre", "dupa", "după", "este", "sunt", "care", "cum", "sau",
    "ori", "dar", "iar", "modul", "modului", "modulul", "etapa", "etape", "etapele", "cerinte", "cerințe",
    "prezentarea", "studiul", "analiza", "proiectarea", "introducere", "finalizarea", "folosirea", "utilizarea",
    "the", "and", "of", "in", "for", "with", "on", "at", "by", "from", "to", "a", "an", "as", "is", "are",
    "if", "then", "not", "or", "and", "a, b, c, d", "a, b, c", "studentul", "dobândește", "învață", "înțelege"
}

START_PREPOSITIONS = (
    "de ", "în ", "in ", "la ", "cu ", "prin ", "pe ", "pentru ", "ale ", "unui ", "unei ",
    "și ", "si ", "sau ", "din ", "către ", "catre ", "după ", "dupa ", "fără ", "fara ", "sub ", "lor "
)

CANONICAL_DOMAIN_TERMS = [
    r"\b(?:Criteriul\s+Nyquist|Hodograful\s+Nyquist|Diagramele\s+Bode|Criteriul\s+Routh-Hurwitz|Locul\s+Geometric\s+al\s+Rădăcinilor|LGR)\b",
    r"\b(?:Transformata\s+Laplace|Transformata\s+Z|Transformata\s+Fourier)\b",
    r"\b(?:Funcția\s+de\s+transfer\s+continuă|Funcția\s+de\s+transfer\s+discretă|Funcția\s+de\s+transfer\s+armonică|Funcția\s+de\s+transfer)\b",
    r"\b(?:Spațiul\s+stărilor|Modelul\s+de\s+stare|Ecuațiile\s+de\s+stare|Vectorul\s+de\s+stare)\b",
    r"\b(?:Forma\s+canonică\s+Jordan|Forme\s+canonice|Transformări\s+de\s+similaritate)\b",
    r"\b(?:Observatorul\s+Luenberger|Estimatoare\s+de\s+stare|Alocarea\s+polilor|Formula\s+lui\s+Ackermann)\b",
    r"\b(?:Descompunerea\s+structurală\s+Kalman|Criteriul\s+Kalman|Matricea\s+de\s+controlabilitate|Matricea\s+de\s+observabilitate)\b",
    r"\b(?:Regulatoare\s+PID|Algoritmul\s+PID|Acordarea\s+regulatoarelor|Compensatoare\s+lead-lag)\b",
    r"\b(?:Răspunsul\s+la\s+treaptă|Răspunsul\s+la\s+impuls|Regim\s+tranzitoriu|Erori\s+staționare)\b",
    r"\b(?:Stabilitate\s+BIBO|Stabilitate\s+Liapunov|Marginea\s+de\s+fază|Marginea\s+de\s+modul)\b",
    r"\b(?:Sisteme\s+SISO|Sisteme\s+MIMO|Sisteme\s+LTI|Sisteme\s+dinamice\s+liniare)\b",
    r"\b(?:Liniarizarea\s+sistemelor\s+neliniare|Punct\s+de\s+funcționare|Matrice\s+Jacobiene|Matricea\s+Jacobiană)\b",
    r"\b(?:OrCAD\s+Capture|OrCAD\s+Layout|PCB\s+Editor|Altium\s+Designer|KiCad|SPICE|PSpice|MATLAB|Simulink)\b",
    r"\b(?:Layer\s+Stackup|Amprente\s+de\s+cablaj|Footprints?|Biblioteci\s+de\s+componente|Netlist|BOM|DRC|ERC)\b",
    r"\b(?:Fișiere\s+Gerber|Gerber\s+RS-274X|Excellon|Pick-and-Place|Tehnologii\s+SMD|Tehnologii\s+THT)\b",
    r"\b(?:Mulțimi\s+fuzzy|Funcții\s+de\s+apartenență|Inferență\s+fuzzy|Defuzzyficare|Mamdani|Sugeno|ANFIS)\b",
    r"\b(?:Rețele\s+neuronale|Backpropagation|Deep\s+Learning|CNN|Arhitecturi\s+cognitive)\b",
]


def _clean_keyword_candidate(w: str) -> str:
    w = w.strip(" \t\r\n.,;:-–—'\"()[]{}")
    if "(" in w and ")" not in w:
        w = w.split("(")[0].strip()
    if ")" in w and "(" not in w:
        w = w.split(")")[0].strip()
    w = w.strip(" \t\r\n.,;:-–—'\"()[]{}")
    if w and w[0].islower():
        w = w[0].upper() + w[1:]
    return w


def is_valid_keyword(k: str) -> bool:
    """
    Validează dacă un candidat este un cuvânt cheie / termen academic autentic
    și filtrează riguros expresiile de umplutură, clauzele verbale, gerunziile
    și fragmentele incomplete.
    """
    if not k:
        return False
    k_clean = _clean_keyword_candidate(k)
    if len(k_clean) < 3 or len(k_clean) > 65:
        return False
    low = k_clean.lower()
    if low in STOP_KEYWORDS:
        return False
    if k_clean.isdigit():
        return False
    # Fără prepoziții dangling la început
    if any(low.startswith(p) for p in START_PREPOSITIONS):
        return False
    # Fără pronume posesive/demonstrative la final (ex. "clasificarea lor")
    if re.search(r"\b(?:lor|acestora|acestuia|acesteia)\b", low):
        return False
    # Fără gerunzii (ex. identificând, folosind, calculând, determinând)
    if re.search(r"\b\w+(?:ând|ind)\b", low):
        return False
    # Fără construcții verbale explicative / propoziții întregi
    if any(f" {v} " in f" {low} " for v in ["este", "sunt", "reprezintă", "se aplică", "poate", "pot", "trebuie", "având", "avand", "care"]):
        return False
    # Fără fragmente de propoziție de umplutură
    if any(low.startswith(bad) for bad in ["numărul de", "pe calea", "în jurul", "in jurul", "pe baza", "în funcție", "in functie", "de tip"]):
        return False
    # Excludem substantive unice prea izolate/generice care sunt de umplutură
    if low in ("controlabilitate", "observabilitate", "stabilitate", "echilibru", "clasificare", "interconectare", "ecuații", "functii", "matematică", "modele", "metode"):
        return False
    return True


def extract_discipline_keywords(disc: Discipline, topics: list[dict] = None) -> list[str]:
    """
    Extrage totalitatea cuvintelor cheie, termenilor academici, metodelor consacrate,
    formulelor și conceptelor în engleză/română din descrierea materiei (cursuri,
    laboratoare, seminarii, bibliografie) și tematicile generate, ordonate strict
    în succesiunea lor logică de învățare (de la noțiuni fundamentale spre concepte avansate).
    """
    keywords = []
    seen = set()

    def add_item(k: str):
        k = _clean_keyword_candidate(k)
        if not is_valid_keyword(k):
            return
        if k.lower() in seen:
            return
        seen.add(k.lower())
        keywords.append(k)

    # 1. Grupăm tematicile atomice pe stadii de învățare (după curs_1..curs_N / laborator_1..laborator_N)
    topic_by_stage: dict[int, list[dict]] = {}
    general_topics: list[dict] = []

    if topics:
        for t in topics:
            earliest_stage = 999
            for src in t.get("sources", []):
                for it in src.get("items", []):
                    m = re.match(r"^(?:curs|laborator|seminar|proiect)_(\d+)$", it)
                    if m:
                        st = int(m.group(1))
                        if st < earliest_stage:
                            earliest_stage = st
            if earliest_stage < 999:
                topic_by_stage.setdefault(earliest_stage, []).append(t)
            else:
                general_topics.append(t)

    # 2. Mapăm itemii didactici pe etape pedagogice
    items_by_stage: dict[int, list] = {}
    for it in disc.items:
        m = re.match(r"^(?:curs|laborator|seminar|proiect)_(\d+)$", it.key)
        st = int(m.group(1)) if m else 999
        items_by_stage.setdefault(st, []).append(it)

    all_stages = sorted(set(list(topic_by_stage.keys()) + list(items_by_stage.keys())))

    # 3. Parcurgem secvențial fiecare etapă pedagogică (Curs 1 .. Curs N) pentru garantarea ordinii de învățare
    for st in all_stages:
        stage_items = items_by_stage.get(st, [])
        stage_topics = topic_by_stage.get(st, [])

        # a) Titlul principal și conceptele din programa oficială a etapei (Curs st)
        for it in stage_items:
            for part in re.split(r"(?:;\s*)?\d+\.\d+\.\s*", it.text):
                sub = part.split("—")[0].strip()
                if 4 <= len(sub) <= 50 and not sub.lower().startswith("curs") and not sub.lower().startswith("laborator"):
                    add_item(sub)

        # b) Tematicile atomice specifice acestei etape de învățare
        for t in stage_topics:
            title = t.get("title", "").strip()
            if title:
                add_item(title)

        # c) Acronime și termeni de domeniu validați
        for t in stage_topics:
            summary = t.get("summary", "")
            for m in re.finditer(r"\b[A-ZĂÂÎȘȚ]{2,6}\b", summary):
                add_item(m.group(0))
            for pat in CANONICAL_DOMAIN_TERMS:
                for m in re.finditer(pat, summary, re.IGNORECASE):
                    add_item(m.group(0))

        for it in stage_items:
            for m in re.finditer(r"\b[A-ZĂÂÎȘȚ]{2,6}\b", it.text):
                add_item(m.group(0))
            for pat in CANONICAL_DOMAIN_TERMS:
                for m in re.finditer(pat, it.text, re.IGNORECASE):
                    add_item(m.group(0))

    # 4. Tematici transversale / generale
    for t in general_topics:
        title = t.get("title", "").strip()
        if title:
            add_item(title)

    # 5. Termeni software și referințe din bibliografie
    for b in disc.bibliography:
        for m in re.finditer(r"\b(?:OrCAD(?:\s+Capture|\s+Layout|\s+PCB\s+Editor)?|Cadence|Mentor Graphics|Altium|KiCad|SPICE|MATLAB|Simulink|PCB Design|Complete PCB Design)\b", b, re.IGNORECASE):
            add_item(m.group(0))

    return keywords


def is_redundant_with_title(cand: str, title: str) -> bool:
    """
    Verifică dacă un cuvânt cheie candidat este redundant sau identic cu titlul tematicii,
    astfel încât titlul să nu apară duplicat ca etichetă (chip).
    Acronimele scurte (2-6 litere, ex. LGR, PID, SISO) nu sunt considerate redundante.
    """
    if not cand or not title:
        return False
    if cand.isupper() and 2 <= len(cand) <= 6:
        return False
    t_clean = re.sub(r"\([^)]*\)", "", title).strip()
    c_low = re.sub(r"[^\w\s]", "", cand.lower()).strip()
    t_low = re.sub(r"[^\w\s]", "", t_clean.lower()).strip()
    if not c_low or not t_low:
        return False
    if c_low == t_low:
        return True
    pats = r"^(?:metoda|metodologia|studiul|analiza|proiectarea|introducere\s+în|introducere\s+in|modelarea|implementarea|dezvoltarea|generarea|asocierea|sinteza|indicatori\s+de|strategii\s+de)\s+"
    t_core = re.sub(pats, "", t_low).strip()
    c_core = re.sub(pats, "", c_low).strip()
    if t_core and c_core:
        if t_core == c_core or t_core == c_low or t_low == c_core:
            return True
        t_words = t_core.split()
        c_words = c_core.split()
        if len(t_words) >= 2 and len(c_words) >= 2:
            matches = sum(1 for w in c_words if any(w[:4] == tw[:4] for tw in t_words))
            if matches / len(c_words) >= 0.75 and matches / len(t_words) >= 0.75:
                return True
        if len(c_core) >= 8 and (c_core in t_core or t_core in c_core) and len(c_core) >= 0.7 * len(t_core):
            return True
    return False


SUMMARY_CONCEPT_PATTERNS = [
    r"\b(?:traiectori(?:a|ilor)\s+polilor|poli(?:i|lor)?\s+în\s+buclă\s+închisă|bucl[ăa]\s+închis[ăa]|bucl[ăa]\s+deschis[ăa])\b",
    r"\b(?:analiza\s+stabilit[ăa][țt]ii|sisteme(?:lor)?\s+de\s+reglare|factor\s+de\s+amplificare|amplificarea)\b",
    r"\b(?:(?:rangul\s+)?matrice(?:a|i)\s+de\s+(?:controlabilitate|observabilitate))\b",
    r"\b(?:criteriul(?:\s+algebric)?(?:\s+al\s+lui)?\s+Kalman|reconstruc[țt]ia\s+st[ăa]rii)\b",
    r"\b(?:baza\s+de\s+reguli\s+IF-THEN|t-norm[ăa]|compunerea\s+max-min|centrul\s+(?:de\s+greutate|ariei)|Centroid)\b",
    r"\b(?:alocarea\s+polilor|polinomialul\s+caracteristic|formula\s+lui\s+Ackermann|observator\s+Luenberger)\b",
    r"\b(?:timp\s+de\s+r[ăa]spuns|suprareglaj|timp\s+de\s+cre[șs]tere|eroare\s+sta[țt]ionar[ăa])\b",
    r"\b(?:ecua[țt]ii\s+cu\s+diferen[țt]e|perioad[ăa]\s+de\s+e[șs]antionare|bloc\s+ZOH|planul\s+complex\s+z)\b",
    r"\b(?:layer\s+stackup|planuri\s+de\s+mas[ăa]|trasee\s+de\s+semnal|l[ăa][țt]imea\s+traseelor|izola[țt]ie\s+electric[ăa])\b",
    r"\b(?:amprente\s+de\s+cablaj|pad-uri|via-uri|g[ăa]uri\s+metalizate|fi[șs]iere\s+Gerber|fi[șs]ier\s+Drill)\b",
]


def extract_topic_keywords(topic: dict, disc: Discipline = None) -> list[str]:
    """
    Extrage 3-8 cuvinte cheie specifice strict tematicii curente:
    - doar cele care se regăsesc în titlul și descrierea tematicii sau au legătură
      cu termenii generali din tematică (acronime, concepte canonice, metode).
    - filtrate riguros pentru a NU duplica titlul tematicii ca etichetă.
    - filtrate împotriva frazelor de umplutură și clauzelor verbale.
    """
    title = topic.get("title", "")
    summary = topic.get("summary", "")
    full_text = f"{title}. {summary}"

    keywords = []
    seen = set()

    def add(item: str):
        item = _clean_keyword_candidate(item)
        if not is_valid_keyword(item):
            return
        if is_redundant_with_title(item, title):
            return
        if item.lower() in seen:
            return
        seen.add(item.lower())
        keywords.append(item)

    # 1. Termeni canonici din domeniu ce apar explicit în titlu sau descriere
    for pat in CANONICAL_DOMAIN_TERMS:
        for m in re.finditer(pat, full_text, flags=re.IGNORECASE):
            add(m.group(0))

    # 2. Concepte didactice specifice din corpul descrierii
    for pat in SUMMARY_CONCEPT_PATTERNS:
        for m in re.finditer(pat, summary, flags=re.IGNORECASE):
            add(m.group(0))

    # 3. Sub-concepte din titlul tematicii (doar dacă titlul conține submotive compuse)
    clean_title = re.sub(r"\([^)]*\)", "", title).strip()
    parts = re.split(r"(?:\s+[șs]i\s+|\s*,\s*|\s*—\s*|\s*:\s*)", clean_title)
    if len(parts) > 1:
        for p in parts:
            clean_p = _clean_keyword_candidate(p)
            clean_p = re.sub(r"^(?:Introducere\s+în|Studiul|Analiza|Modelarea|Proiectarea)\s+", "", clean_p, flags=re.IGNORECASE).strip()
            if len(clean_p) >= 4 and not clean_p.lower().startswith("prin ") and not clean_p.lower().startswith("pe "):
                add(clean_p)

    # 4. Acronime tehnice cu litere mari găsite în tematică (LGR, PID, SISO, MIMO, LTI, CAD, SMD, BOM etc.)
    for m in re.finditer(r"\b[A-ZĂÂÎȘȚ]{2,6}\b", full_text):
        acronym = m.group(0)
        if acronym not in ("UNUI", "UNEI", "UNOR", "CARE", "ESTE", "SUNT", "DUPA", "FARA", "PRIN"):
            add(acronym)

    # 5. Acronime sau termeni specifici din parantezele din titlu (ex. (LGR), (Footprints))
    for m in re.finditer(r"\(([^)]+)\)", title):
        cand = m.group(1).strip()
        if 2 <= len(cand) <= 35 and not cand.isdigit():
            add(cand)

    # 6. Termeni specifici din descriere aflați în paranteze (ex. \"(matricele A, B, C, D)\", \"(BIBO)\")
    for m in re.finditer(r"\(([A-ZĂÂÎȘȚ0-9,\s\-+/]{2,25})\)", summary):
        cand = m.group(1).strip()
        if not cand.isdigit():
            add(cand)

    return keywords[:8]

def is_noise_item(text: str) -> bool:
    low = text.lower()
    hits = sum(1 for w in _NOISE_WORDS if w in low)
    return hits >= 3 or len(low) < 4


def clean_item_text(text: str) -> str:
    t = _fix_text(text)
    t = re.sub(r"^F\d-REG-[\d-]+\s*/\s*\d+\s*", "", t)   # antet de pagina
    t = re.sub(r"^\d{1,2}(?:\.(?!\d))?\s+(?=[A-ZĂÂÎȘȚŞŢa-z])", "", t)  # numar rezidual (ex. '1. ' sau '3 ')
    t = re.sub(r"\s+\d{1,2}$", "", t)                     # numar final rezidual
    return t.strip(" .;,-")


def _smart_title(raw: str) -> str:
    t = _fix_text(raw)
    letters = [c for c in t if c.isalpha()]
    if letters and sum(c.isupper() for c in letters) / len(letters) > 0.8:
        t = t.lower()
        t = t[:1].upper() + t[1:]
    return t


def _initials_from(stem: str, title: str) -> str:
    m = re.match(r"^\s*([A-ZĂÂÎȘȚ]{2,7})\s*-", stem)
    if m:
        return m.group(1)
    base = re.sub(r"\s+\d+$", "", stem.strip())
    base = re.sub(r"\s+\d+$", "", base)
    if re.fullmatch(r"[A-ZĂÂÎȘȚ]{2,7}", base):
        return base
    words = [w for w in re.split(r"[\s\-/()]+", title) if w and w.lower() not in _STOP_INITIALS]
    if len(words) == 1:
        return words[0][:3].upper()
    return "".join(w[0] for w in words[:5]).upper()


def _parse_path(rel: Path) -> tuple[str, int, int]:
    parts = [p.lower() for p in rel.parts]
    year_part = next((p for p in parts if p.startswith(("anul", "clasa", "liceu", "generala"))), "anul_1")
    sem_part = next((p for p in parts if p.startswith("semestrul")), "semestrul_1")
    if "master" in year_part:
        program = "master"
    elif "liceu" in year_part:
        program = "liceu"
    elif "generala" in year_part:
        program = "generala"
    else:
        program = "licenta"
    year = int(re.search(r"\d+", year_part).group()) if re.search(r"\d+", year_part) else 1
    sem = int(re.search(r"\d+", sem_part).group()) if re.search(r"\d+", sem_part) else 1
    return program, year, sem


def sem_index(program: str, year: int, semester: int) -> int:
    bases = {"generala": 0, "liceu": 40, "licenta": 100, "master": 130}
    base = bases.get(str(program or "licenta").lower(), 160)
    return base + (year - 1) * 4 + semester


# ── Parsare ───────────────────────────────────────────────────────────────────

def parse_file(path: Path, root: Path = TEXT_DIR) -> Discipline:
    text = path.read_text(encoding="utf-8", errors="replace")
    fields: dict[str, str] = {}
    items: list[Item] = []
    bib: list[str] = []
    counters = {"curs": 0, "laborator": 0, "seminar": 0, "proiect": 0}

    for line in text.splitlines():
        m = _LINE.match(line)
        if not m:
            continue
        key, val = m.group(1), m.group(2)
        if _ITEM_KEY.match(key):
            kind = key.split("_")[0]
            if is_noise_item(val):
                continue
            cleaned = clean_item_text(val)
            if len(cleaned) < 4:
                continue
            counters[kind] += 1
            items.append(Item(key=f"{kind}_{counters[kind]}", kind=kind, text=cleaned))
        elif _BIB_KEY.match(key):
            bib.append(_fix_text(val))
        else:
            fields.setdefault(key, val)

    rel = path.relative_to(root)
    program, year, sem = _parse_path(rel)
    title = _smart_title(fields.get("disciplina", path.stem)) or path.stem
    return Discipline(
        id=rel.with_suffix("").as_posix(),
        title=title,
        initials=_initials_from(path.stem, title),
        program=program,
        year=year,
        semester=sem,
        sem_index=sem_index(program, year, sem),
        preconditii=_fix_text(fields.get("preconditii", "")),
        competente=_fix_text(fields.get("competente", "")),
        conditii=_fix_text(fields.get("conditii", "")),
        obiective=_fix_text(fields.get("obiective", "")),
        items=items,
        bibliography=bib,
        file=str(path),
    )


def _content_fingerprint(d: Discipline) -> str:
    payload = d.title.lower() + "|" + "|".join(i.text.lower() for i in d.items)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()


def is_excluded(path: Path, title: str, patterns: Iterable[str]) -> bool:
    hay = (path.stem + " " + title).lower()
    hay = hay.replace("ă", "a").replace("ț", "t").replace("ș", "s").replace("î", "i").replace("â", "a")
    return any(p.lower() in hay for p in patterns)


def load_corpus(root: Path | str | None = None, exclude: Iterable[str] | None = None) -> list[Discipline]:
    """Incarca toate disciplinele relevante, ordonate cronologic, fara duplicate."""
    if root is None:
        try:
            from .setari import get_text_dir
            root = get_text_dir()
        except Exception:
            root = TEXT_DIR
    root = Path(root)
    patterns = list(DEFAULT_EXCLUDE if exclude is None else exclude)
    if not root.exists():
        return []

    seen: set[str] = set()
    result: list[Discipline] = []
    for path in sorted(root.rglob("*.txt")):
        d = parse_file(path, root)
        if is_excluded(path, d.title, patterns):
            continue
        if not d.items:
            continue
        fp = _content_fingerprint(d)
        if fp in seen:
            continue
        seen.add(fp)
        result.append(d)

    result.sort(key=lambda d: (d.sem_index, d.title))

    # Initiale unice: la coliziuni se adauga anul (ex. IA·1, IA·2, SI·M2),
    # iar daca tot coincid (acelasi an) se adauga o litera (MS·1a, MS·1b).
    by_init: dict[str, list[Discipline]] = {}
    for d in result:
        by_init.setdefault(d.initials, []).append(d)
    for init, group in by_init.items():
        if len(group) < 2:
            continue
        for d in group:
            prog_prefix = {"master": "M", "liceu": "L", "generala": "G"}.get(d.program, "")
        d.initials = f"{init}·{prog_prefix}{d.year}"
        sub: dict[str, list[Discipline]] = {}
        for d in group:
            sub.setdefault(d.initials, []).append(d)
        for same in sub.values():
            if len(same) > 1:
                for k, d in enumerate(same):
                    d.initials = f"{d.initials}{chr(ord('a') + k)}"
    return result


def discipline_colors(disciplines: list[Discipline]) -> dict[str, str]:
    """Culori distincte (unghiul de aur pe roata HSL), stabile pentru ordinea data."""
    colors = {}
    golden = 137.508
    for i, d in enumerate(disciplines):
        hue = (i * golden + 18) % 360
        light = 62 if i % 2 == 0 else 54
        sat = 78 if i % 3 else 68
        colors[d.id] = f"hsl({hue:.0f} {sat}% {light}%)"
    return colors

# ── Denumiri academice în limba română (1-2 cuvinte) ──────────────────────────
Disciplina = Discipline
Element = Item
incarca_curricula = load_corpus
culori_discipline = discipline_colors
extrage_cuvinte_disciplina = extract_discipline_keywords
extrage_cuvinte_tematica = extract_topic_keywords
deduce_conditii = deduce_hw_sw_conditions
