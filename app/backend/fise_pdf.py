"""
extractor.py - Extrage informatii esentiale din fisele de disciplina PDF.

Sintaxa fisierelor de iesire (lizibila si pentru om, si pentru AI):
    disciplina     = {"..."}
    an             = {"..."}
    semestru       = {"..."}
    preconditii    = {"..."}
    conditii       = {"..."}
    competente     = {"..."}
    curs_1         = {"..."}
    laborator_1    = {"..."}
    proiect_1      = {"..."}
    bibliografie_1 = {"..."}
"""

import os
import re
from pathlib import Path
from typing import Callable, Optional, List, Tuple
from pypdf import PdfReader

RADACINA_PROIECT = Path(__file__).resolve().parent.parent.parent
DOSAR_SURSA = RADACINA_PROIECT / "fise_discipline"
DOSAR_DESTINATIE = RADACINA_PROIECT / "text_fd"

SOURCE_DIR = str(DOSAR_SURSA)
DEST_DIR = str(DOSAR_DESTINATIE)

# ── Zgomot de taiat din teme: ore, metode de predare, materiale ──────────────
NOISE_PATTERN = (
    r'(?:'
    r'-?\s*\bTimp\s+alocat\s*:?\s*\d*\s*(?:or[aae]|h)?\b|'
    r'\(\s*\d+\s*(?:or[aae]|h)\s*\)\.?|'
    r'[-\u2013\u2014]\s*\d+\s*(?:or[aae]|h)\b|'
    r'\b\d+\s*(?:or[aae]|h)\b|'
    r'\bPrelegere\b|\bDezbatere\b|'
    r'\bExerci[t\u0163\u021b]iu(?:l)?\b|\bCoordonare\b|'
    r'\bAnaliz[a\u0103]\s*,|\bLucrul\s+(?:pe\s+PC|[i\u00ee]n\s+grup)\b|'
    r'\bProblematizare\b|\bStudiu(?:l)?\s+de\s+caz\b|'
    r'\bDemonstra[t\u0163\u021b]ie\s+practic[a\u0103]\b|'
    r'\bExpunere\b|\bMateriale\s+(?:didactice|de\s+instruire)\b|'
    r'\bSuport\s+(?:documentar|de\s+curs)\b|'
    r'\bCalculator\s*,\s*Videoproiector\b|'
    r'\bCalculatoare\s+PC\b|\bTabla\s*,\s*calculator\b|'
    r'\bSoft\s+Cadence\s+OrCAD\b|\bCataloage\s+Componente\b|\bCatalog\s+Componente\b'
    r')'
)

# ── Utilitare de text ─────────────────────────────────────────────────────────

def normalize(text: str) -> str:
    """Comprima spatiile si elimina ghilimelele duble (care ar strica sintaxa)."""
    return re.sub(r'\s+', ' ', text).strip().replace('"', "'")


def extract_block(raw: str, start_pat: str, end_pats: list) -> str:
    """Returneaza blocul de text cuprins intre tiparele de start si end."""
    m = re.search(start_pat, raw, re.IGNORECASE)
    if not m:
        return ""
    after = raw[m.end():]
    end_idx = len(after)
    for ep in end_pats:
        m_end = re.search(ep, after, re.IGNORECASE)
        if m_end and m_end.start() < end_idx:
            end_idx = m_end.start()
    return (m.group(0) + after[:end_idx]).strip()


def clean_block(text: str, strip_header: Optional[str] = None) -> str:
    """Imbina liniile unui bloc, elimina artefactele de paginare si prefixul de sectiune."""
    if not text:
        return ""
    lines = []
    for l in text.splitlines():
        l = re.sub(r'(?:F\d+-REG-[\d-]+\s*)?/\s*\d+\s+\d+\s*$', '', l).strip()
        if l and not re.match(r'^/?\s*\d+\s+\d+\s*$', l):
            lines.append(l)
    joined = ' '.join(lines)
    if strip_header:
        joined = re.sub(strip_header, '', joined, flags=re.IGNORECASE).strip()
    return normalize(joined)


# ── Parsare metadate ──────────────────────────────────────────────────────────

def parse_metadata(raw: str, pdf_path: str) -> Tuple[str, str, str]:
    """Extrage denumirea disciplinei, anul si semestrul din textul PDF si din calea folderului."""

    # Denumire din campul 2.1 al formularului
    m = re.search(r'2\.1\s*(?:Denumirea|Titlul)\s+disciplinei[:\s]+([^\n\r]+)', raw, re.IGNORECASE)
    if m:
        titlu = m.group(1).strip()
    else:
        m2 = re.search(r'FI[S\u015e\u0218P]A DISCIPLINEI\s*\n\s*([^\n\r]+)', raw, re.IGNORECASE)
        if m2 and not re.match(r'^\d{4}\s*-\s*\d{4}$', m2.group(1).strip()):
            titlu = m2.group(1).strip()
        else:
            base = os.path.splitext(os.path.basename(pdf_path))[0]
            titlu = base.split(' - ', 1)[1].strip() if ' - ' in base else base

    # An si semestru: deduse din structura de foldere
    parts = pdf_path.replace('\\', '/').split('/')
    an_raw  = next((p for p in parts if 'anul'      in p.lower()), 'nespecificat')
    sem_raw = next((p for p in parts if 'semestrul' in p.lower()), 'nespecificat')

    return normalize(titlu), normalize(an_raw.replace('_', ' ').capitalize()), normalize(sem_raw.replace('_', ' ').capitalize())


# ── Parsare teme numerotate (Curs / Laborator / Seminar / Proiect) ───────────

def _clean_topic_fragment(body: str) -> str:
    """Curata un fragment de tema/subpunct de ore, metode de predare si punctuatie reziduala."""
    m_noise = re.search(NOISE_PATTERN, body, re.IGNORECASE)
    topic = body[:m_noise.start()].strip() if m_noise else body.strip()
    topic = re.sub(r'[\s\-\u2013\u2014/,.;:]+$', '', topic)
    topic = re.sub(r'\s+\d{1,2}$', '', topic)
    topic = re.sub(r'[\s\-\u2013\u2014/,.;:]+$', '', topic)
    return normalize(topic)


def parse_topics(section_text: str, prefix: str) -> List[Tuple[str, str]]:
    """
    Extrage temele principale dintr-o subsectiune (curs, laborator, seminar, proiect).
    Pastreaza subpunctele ierarhice (ex. 1.1., 1.2., 2.1.) atasate la cursul/tema parinte,
    fara a le transforma in cursuri separate.
    """
    if not section_text:
        return []

    # Filtram antetele de pagina, antetele de tabel si titlurile de subsectiune 8.x
    cleaned_lines = []
    for l in section_text.splitlines():
        l = re.sub(r'(?:F\d+-REG-[\d-]+\s*)?/\s*\d+\s+\d+\s*$', '', l).strip()
        if not l:
            continue
        if re.match(r'^(?:8|7)\.[1-4]\.?\s*(?:Curs\b|Aplica[t\u0163\u021b]ii\b|Seminar\b|Laborator\b|Proiect\b)', l, re.IGNORECASE):
            continue
        if re.search(r'Metode de predare|Resurse folosite', l, re.IGNORECASE):
            continue
        cleaned_lines.append(l)

    text = '\n'.join(cleaned_lines)
    if not text:
        return []

    results = []
    # Verificam daca sectiunea contine subpuncte ierarhice (ex. 1.1., 1.2., 2.1.)
    has_subpoints = bool(re.search(r'(?:^|\n)\s*(?:\d{1,2}\s+)?\d{1,2}\.\d+\.?\s+\S', text))

    if has_subpoints:
        # Eliminam numerele de rand/saptamana din prima coloana a tabelului
        hier_lines = []
        for l in text.splitlines():
            if re.match(r'^\s*\d{1,2}\s*$', l):
                continue
            l = re.sub(r'^\s*\d{1,2}\s+(?=\d{1,2}(?:\.\d+)*\.?\s+\S)', '', l)
            hier_lines.append(l)
        hier_text = '\n'.join(hier_lines)

        token_pat = re.compile(
            r'(?:^|\n)[ \t]*(?:'
            r'(?P<sub>\d{1,2}(?:\.\d+)+)\.?\s+|'
            r'(?P<main>\d{1,2})(?:\.(?!\d)[ \t]*|[ \t]+)(?=[A-Z\u0102\u00c2\u00ce\u0218\u021a\u015e\u0162])'
            r')'
        )
        matches = list(token_pat.finditer(hier_text))
        courses = []
        for i, m in enumerate(matches):
            end = matches[i + 1].start() if i + 1 < len(matches) else len(hier_text)
            frag = _clean_topic_fragment(hier_text[m.end():end])
            if not frag or len(frag) <= 2 or re.match(r'^(?:ore|h|lucrul)\b', frag, re.IGNORECASE):
                continue
            if m.group('main'):
                courses.append({'title': frag, 'subpoints': [], 'auto_main': False, 'main_no': m.group('main')})
            elif m.group('sub'):
                sub_no = m.group('sub')
                lead_no = sub_no.split('.')[0]
                if courses and (not courses[-1].get('auto_main') or courses[-1].get('main_no') == lead_no):
                    courses[-1]['subpoints'].append(f"{sub_no}. {frag}")
                else:
                    courses.append({'title': f"{sub_no}. {frag}", 'subpoints': [], 'auto_main': True, 'main_no': lead_no})

        for idx, c in enumerate(courses, start=1):
            if c['subpoints']:
                full_topic = f"{c['title']} \u2014 " + "; ".join(c['subpoints'])
            else:
                full_topic = c['title']
            results.append((f"{prefix}_{idx}", full_topic))
    else:
        flat_pat = re.compile(
            r'(?:^|\n)[ \t]*(\d{1,2})(?:\.(?!\d)\s*|\s+)'
            r'(?=[A-Z\u0102\u00c2\u00ce\u0218\u021a\u015e\u0162a-z\u0103\u00e2\u00ee\u0219\u021b\u015f\u0163\u201e\u201c"\'])'
        )
        matches = list(flat_pat.finditer(text))
        if matches:
            idx = 1
            for i, m in enumerate(matches):
                end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
                topic = _clean_topic_fragment(text[m.end():end])
                if topic and len(topic) > 3 and not re.match(r'^(?:ore|h|lucrul)\b', topic, re.IGNORECASE):
                    results.append((f"{prefix}_{idx}", topic))
                    idx += 1
        else:
            idx = 1
            for line in text.splitlines():
                topic = _clean_topic_fragment(line)
                if topic and len(topic) > 5:
                    results.append((f"{prefix}_{idx}", topic))
                    idx += 1

    return results


# ── Parsare bibliografie ──────────────────────────────────────────────────────

def parse_bibliography(sec8_text: str) -> List[Tuple[str, str]]:
    """Extrage intrarile bibliografice din sectiunea de continuturi (8.x), fara a rupe liniile si fara duplicate."""
    if not sec8_text:
        return []

    results = []
    seen = set()
    idx = 1

    for chunk in re.findall(
        r'Bibliografie\s*:?\s*(.*?)(?=(?:(?:^|\n)\s*(?:8|7)\.[1-4]\.?\s*(?:Curs\b|Aplica[t\u0163\u021b]ii\b|Seminar\b|Laborator\b|Proiect\b)|\n\s*9\.|\Z))',
        sec8_text, re.DOTALL | re.IGNORECASE
    ):
        clean_lines = []
        for l in chunk.splitlines():
            l = re.sub(r'(?:F\d+-REG-[\d-]+\s*)?/\s*\d+\s+\d+\s*$', '', l).strip()
            if l:
                clean_lines.append(l)
        cleaned_chunk = '\n'.join(clean_lines)
        if not cleaned_chunk:
            continue

        if re.search(r'(?:^|\n)\s*(?:\d{1,2}\.\s+|[\u2756\u2022\u25aa\u27a2\u25ba]\s*)', cleaned_chunk):
            raw_entries = re.split(r'(?:^|\n)\s*(?:\d{1,2}\.\s+|[\u2756\u2022\u25aa\u27a2\u25ba]\s*)', cleaned_chunk.strip())
        else:
            raw_entries = cleaned_chunk.splitlines()

        for raw_entry in raw_entries:
            entry = normalize(raw_entry).strip(' ;')
            if not entry or len(entry) <= 5:
                continue
            dedup_key = re.sub(r'[^a-z0-9]+', '', entry.lower())
            if dedup_key in seen:
                continue
            seen.add(dedup_key)
            results.append((f"bibliografie_{idx}", entry))
            idx += 1

    return results


def extract_section8_subsections(sec8: str) -> Tuple[str, str, str, str]:
    """
    Identifica dinamic subsectiunile 8.x din continuturi:
    curs, laborator, seminar si proiect.
    Evita confuzia cu subpunctele 8.1, 8.2, 8.3 ale cursului 8.
    """
    pattern = r'(?:^|\n)\s*((?:8|7)\.[1-4]\.?\s*(?:Curs|Aplica[t\u0163\u021b]ii|Seminar|Laborator|Proiect\b)[^\n\r]*)'
    matches = list(re.finditer(pattern, sec8, re.IGNORECASE))

    curs_chunk = ""
    lab_chunk = ""
    sem_chunk = ""
    proj_chunk = ""

    for i, m in enumerate(matches):
        header = re.sub(r'Metode de predare.*$', '', m.group(1), flags=re.IGNORECASE).strip()
        start = m.start()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(sec8)
        chunk = sec8[start:end]

        bib_m = re.search(r'(?:^|\n)\s*Bibliografie\b', chunk, re.IGNORECASE)
        if bib_m:
            chunk = chunk[:bib_m.start()]

        h_lower = header.lower()
        if re.search(r'\bproiect(?:e|ul)?\b', h_lower):
            proj_chunk += "\n" + chunk
        elif 'curs' in h_lower:
            curs_chunk += "\n" + chunk
        elif 'seminar' in h_lower and 'laborator' not in h_lower:
            sem_chunk += "\n" + chunk
        elif any(k in h_lower for k in ['laborator', 'seminar', 'aplica']):
            lab_chunk += "\n" + chunk

    if not curs_chunk:
        m = re.search(r'8\.1\.\s*Curs.*?(?=8\.2|Bibliografie|\Z)', sec8, re.DOTALL | re.IGNORECASE)
        if m:
            curs_chunk = m.group(0)

    return curs_chunk, lab_chunk, sem_chunk, proj_chunk


# ── Extragere principala ──────────────────────────────────────────────────────

def extract_relevant_content(pdf_path: str) -> str:
    """
    Citeste un PDF si returneaza textul structurat cu toate campurile relevante
    in formatul  cheie = {"valoare"}.
    """
    raw = '\n'.join(page.extract_text() or '' for page in PdfReader(pdf_path).pages)

    # Metadate de identificare
    titlu, an, semestru = parse_metadata(raw, pdf_path)

    # Sectiunile simple: preconditii (4), conditii (5), competente (6)
    sec4 = clean_block(
        extract_block(raw, r'4\.\s*Precondi[t\u0163\u021b]ii', [r'5\.\s*Condi[t\u0163\u021b]ii', r'6\.\s*Competen[t\u0163\u021b]e']),
        r'^4\.\s*Precondi[t\u0163\u021b]ii\s*(?:\(acolo unde este cazul\))?'
    )
    sec5 = clean_block(
        extract_block(raw, r'5\.\s*Condi[t\u0163\u021b]ii', [r'6\.\s*Competen[t\u0163\u021b]e', r'7\.\s*Obiectivele']),
        r'^5\.\s*Condi[t\u0163\u021b]ii\s*(?:\(acolo unde este cazul\))?'
    )
    sec6 = clean_block(
        extract_block(raw, r'6\.\s*Competen[t\u0163\u021b]e\s+specifice\s+acumulate', [r'7\.\s*Obiectivele', r'(?:8|7)\.\s*Con[t\u0163\u021b]inuturi']),
        r'^6\.\s*Competen[t\u0163\u021b]e\s+specifice\s+acumulate'
    )
    sec7 = clean_block(
        extract_block(raw, r'7\.\s*Obiectivele\s+disciplinei', [r'(?:8|7)\.\s*Con[t\u0163\u021b]inuturi', r'9\.\s*Coroborarea']),
        r'^7\.\s*Obiectivele\s+disciplinei'
    )

    # Sectiunea de continuturi (8 sau 7 in functie de varianta formularului)
    sec8 = extract_block(raw, r'(?:8|7)\.\s*Con[t\u0163\u021b]inuturi', [r'(?:9|8)\.\s*Coroborarea', r'10\.\s*Evaluare'])

    # Identificam si parsam fiecare tip de activitate didactica
    curs_raw, lab_raw, sem_raw, proj_raw = extract_section8_subsections(sec8)

    curs_items = parse_topics(curs_raw, 'curs')
    lab_items  = parse_topics(lab_raw,  'laborator')
    sem_items  = parse_topics(sem_raw,  'seminar')
    proj_items = parse_topics(proj_raw, 'proiect')
    bib_items  = parse_bibliography(sec8)

    # Construire output structurat
    out = [
        f'disciplina  = {{"{titlu}"}}',
        f'an          = {{"{an}"}}',
        f'semestru    = {{"{semestru}"}}',
        "",
        f'preconditii = {{"{sec4 or "Nu este cazul"}"}}',
        f'conditii    = {{"{sec5 or "Nu este cazul"}"}}',
        f'competente  = {{"{sec6 or "Nespecificat"}"}}',
        f'obiective   = {{"{sec7 or "Nespecificat"}"}}',
        "",
    ]

    for section in (curs_items, lab_items, sem_items, proj_items, bib_items):
        for key, val in section:
            out.append(f'{key} = {{"{val}"}}')
        if section:
            out.append("")

    return '\n'.join(out)


# ── Procesare in lot ──────────────────────────────────────────────────────────

def process_all_syllabi(
    source_dir: Optional[str] = None,
    output_dir: Optional[str] = None,
    progress_callback: Optional[Callable[[int, int], None]] = None,
) -> int:
    """
    Parcurge recursiv source_dir, extrage fiecare PDF si salveaza rezultatul
    ca fisier .txt in output_dir, pastrand structura de subfoldere.
    """
    if source_dir is None or output_dir is None:
        try:
            from .setari import get_fise_dir, get_text_dir, ensure_data_structure
            ensure_data_structure()
            if source_dir is None:
                source_dir = str(get_fise_dir())
            if output_dir is None:
                output_dir = str(get_text_dir())
        except Exception:
            if source_dir is None:
                source_dir = SOURCE_DIR
            if output_dir is None:
                output_dir = DEST_DIR
    if not os.path.exists(source_dir):
        raise FileNotFoundError(f"Folderul sursa '{source_dir}' nu exista!")

    os.makedirs(output_dir, exist_ok=True)

    pdf_files = sorted(
        os.path.join(root, f)
        for root, _, files in os.walk(source_dir)
        for f in files if f.lower().endswith(".pdf")
    )

    expected_txts = set()
    for idx, pdf_path in enumerate(pdf_files, start=1):
        rel      = os.path.relpath(pdf_path, source_dir)
        dest_txt = os.path.join(output_dir, os.path.splitext(rel)[0] + ".txt")
        expected_txts.add(os.path.normcase(os.path.abspath(dest_txt)))
        os.makedirs(os.path.dirname(dest_txt), exist_ok=True)

        with open(dest_txt, "w", encoding="utf-8") as fout:
            fout.write(extract_relevant_content(pdf_path))

        if progress_callback:
            progress_callback(idx, len(pdf_files))

    # Curatam fisierele .txt orfane ramase dupa mutarea sau stergerea unor PDF-uri
    if pdf_files:
        for root, _, files in os.walk(output_dir, topdown=False):
            for f in files:
                if f.lower().endswith(".txt"):
                    full_txt = os.path.normcase(os.path.abspath(os.path.join(root, f)))
                    if full_txt not in expected_txts:
                        try:
                            os.remove(os.path.join(root, f))
                        except OSError:
                            pass
            if os.path.abspath(root) != os.path.abspath(output_dir):
                try:
                    if not os.listdir(root):
                        os.rmdir(root)
                except OSError:
                    pass

    return len(pdf_files)

# Alias concis în limba română pentru procesarea fișelor curriculare
proceseaza_fise = process_all_syllabi
