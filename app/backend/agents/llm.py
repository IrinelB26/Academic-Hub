"""
llm.py - Conexiune la modelele Gemini prin google-genai SDK (asyncio):
  - Suport pentru chei API individuale per agent
  - Nivel de utilizare / gândire (low, medium, high)
  - Rezolvare inteligentă a numelor de modele (inclusiv gemini-4-argon, gemini-3.8-flash)
  - Structured Outputs cu Pydantic (response_schema)
  - Google Search grounding
  - Rate limiting (RPM) per agent și exponential backoff
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Optional, Type, TypeVar
from pydantic import BaseModel

logger = logging.getLogger("arbore.llm")

T = TypeVar("T", bound=BaseModel)

LEVEL_BUDGETS = {
    "low": 1024,
    "medium": 4096,
    "high": 8192,
}


def _resolve_model_candidates(model: str) -> list[str]:
    """Returnează lista ordonată de ID-uri de model (cu fallback dacă endpoint-ul public nu expune încă alias-ul)."""
    m = (model or "gemini-4-argon").strip()
    m_low = m.lower()
    candidates = [m]

    if "argon" in m_low or "pro" in m_low or "4" in m_low:
        for fb in ("gemini-2.5-pro", "gemini-pro-latest", "gemini-2.5-flash"):
            if fb not in candidates:
                candidates.append(fb)
    else:
        for fb in ("gemini-2.5-flash", "gemini-flash-latest", "gemini-2.0-flash"):
            if fb not in candidates:
                candidates.append(fb)
    return candidates


class RateLimiter:
    """Limitează apelurile la un număr dat de cereri pe minut (RPM)."""
    def __init__(self, rpm: int = 10):
        self.rpm = max(1, rpm)
        self.interval = 60.0 / self.rpm
        self.last_call = 0.0
        self._lock = asyncio.Lock()

    def update_rpm(self, rpm: int):
        self.rpm = max(1, rpm)
        self.interval = 60.0 / self.rpm

    async def acquire(self):
        async with self._lock:
            now = time.time()
            elapsed = now - self.last_call
            if elapsed < self.interval:
                await asyncio.sleep(self.interval - elapsed)
            self.last_call = time.time()


class BaseLLM:
    async def generate_structured(
        self,
        prompt: str,
        system_instruction: str,
        response_model: Type[T],
        use_search: bool = False,
        temperature: float = 0.2,
    ) -> T:
        raise NotImplementedError


class VertexAILLM(BaseLLM):
    """Client asincron pentru modelele Gemini cu suport pentru nivel de utilizare (low/medium/high)."""
    def __init__(
        self,
        api_key: str,
        model: str = "gemini-4-argon",
        level: str = "medium",
        rpm: int = 10,
        vertexai: bool = False,
        project: Optional[str] = None,
        location: Optional[str] = None,
    ):
        self.api_key = (api_key or "").strip()
        self.model = (model or "gemini-4-argon").strip()
        self.level = (level or "medium").strip().lower()
        if self.level not in LEVEL_BUDGETS:
            self.level = "medium"
        self.rpm = rpm
        self.limiter = RateLimiter(rpm)
        self.vertexai = False
        self._client = None
        self._active_model: Optional[str] = None

        if self.api_key:
            self._init_client()

    def _init_client(self):
        from google import genai
        self._client = genai.Client(vertexai=False, api_key=self.api_key)

    async def generate_structured(
        self,
        prompt: str,
        system_instruction: str,
        response_model: Type[T],
        use_search: bool = False,
        temperature: float = 0.2,
    ) -> T:
        if not self.api_key:
            raise ValueError(
                "Cheia API nu este configurată! "
                "Accesați meniul 'Setări' și introduceți cheia API."
            )

        if not self._client:
            self._init_client()

        from google.genai import types

        tools = [{"google_search": {}}] if use_search else None
        thinking_budget = LEVEL_BUDGETS.get(self.level, 4096)
        use_thinking = True

        candidates = [self._active_model] if self._active_model else _resolve_model_candidates(self.model)
        cand_idx = 0

        max_retries = 5
        backoff = 2.0
        last_err = None

        for attempt in range(max_retries):
            cur_model = candidates[min(cand_idx, len(candidates) - 1)]
            cfg_kwargs: dict[str, Any] = {
                "system_instruction": system_instruction,
                "temperature": temperature,
                "response_mime_type": "application/json",
                "response_schema": response_model,
                "tools": tools,
            }
            if use_thinking and hasattr(types, "ThinkingConfig"):
                cfg_kwargs["thinking_config"] = types.ThinkingConfig(thinking_budget=thinking_budget)

            config = types.GenerateContentConfig(**cfg_kwargs)

            await self.limiter.acquire()
            try:
                response = await self._client.aio.models.generate_content(
                    model=cur_model,
                    contents=prompt,
                    config=config,
                )
                self._active_model = cur_model
                text = response.text or "{}"
                return response_model.model_validate_json(text)
            except Exception as e:
                err_msg = str(e).lower()
                last_err = e

                if ("404" in err_msg or "not_found" in err_msg or "not found" in err_msg) and cand_idx + 1 < len(candidates):
                    cand_idx += 1
                    continue

                if use_thinking and ("thinking" in err_msg or "invalid_argument" in err_msg):
                    use_thinking = False
                    continue

                if "429" in err_msg or "quota" in err_msg or "resource_exhausted" in err_msg or "503" in err_msg:
                    logger.warning("Limită de rată / eroare temporară (încercarea %d/%d): %s", attempt + 1, max_retries, e)
                    await asyncio.sleep(backoff)
                    backoff *= 2
                elif use_search and ("tool" in err_msg or "schema" in err_msg or "invalid_argument" in err_msg):
                    use_search = False
                    tools = None
                    await asyncio.sleep(0.3)
                else:
                    raise e

        raise RuntimeError(f"Generarea a eșuat după {max_retries} încercări: {last_err}")


GeminiLLM = VertexAILLM


class MockLLM(BaseLLM):
    """Folosit exclusiv în suita de teste automate offline."""
    def __init__(self, delay: float = 0.0):
        self.delay = delay

    async def generate_structured(
        self,
        prompt: str,
        system_instruction: str,
        response_model: Type[T],
        use_search: bool = False,
        temperature: float = 0.2,
    ) -> T:
        if self.delay > 0:
            await asyncio.sleep(self.delay)

        model_name = response_model.__name__
        if model_name == "ExtractionResult":
            lines = [l.strip() for l in prompt.splitlines() if "curs" in l.lower() or ":" in l]
            topics_data = []
            for i, l in enumerate(lines[:5]):
                clean = l.split("=", 1)[-1].strip(" {}\"'")
                if len(clean) > 4:
                    topics_data.append({
                        "title": clean[:50],
                        "summary": f"Concepte fundamentale pentru: {clean[:80]}",
                        "source_items": [f"curs_{i+1}"],
                    })
            if not topics_data:
                topics_data.append({
                    "title": "Concepte fundamentale de calcul",
                    "summary": "Introducere",
                    "source_items": ["curs_1"],
                })
            return response_model.model_validate({"topics": topics_data})
        elif model_name in ("DisciplineEdgesResult", "TopicEdgesResult"):
            return response_model.model_validate({"edges": []})
        elif model_name == "CritiqueResult":
            return response_model.model_validate({"verdicts": []})
        elif model_name == "ExtractorReconsiderResult":
            return response_model.model_validate({"refined_topics": [], "split_topics": [], "explanation": "Mock extractor reconsideration"})
        elif model_name == "SequencerReconsiderResult":
            return response_model.model_validate({"edges_to_add": [], "edges_to_remove": [], "explanation": "Mock sequencer reconsideration"})
        elif model_name == "CriticReconsiderResult":
            return response_model.model_validate({"edge_critiques": [], "topic_critiques": [], "summary": "Mock critic reconsideration"})
        return response_model.model_validate({})


async def test_api_key(
    api_key: str,
    model: str = "gemini-4-argon",
    level: str = "medium",
    vertexai: bool = False,
    project: str = "",
    location: str = "",
) -> tuple[bool, str]:
    """Validează o cheie API Gemini printr-un apel minimal."""
    key = (api_key or "").strip()
    if not key:
        return False, "Cheia API este goală."

    from google import genai
    candidates = _resolve_model_candidates(model)
    last_err = ""

    try:
        client = genai.Client(vertexai=False, api_key=key)
        for cand_model in candidates:
            try:
                resp = await client.aio.models.generate_content(
                    model=cand_model,
                    contents="Răspunde cu un singur cuvânt: OK",
                )
                if resp.text:
                    return True, "Conexiune reușită"
            except Exception as inner_e:
                last_err = str(inner_e)
                err_low = last_err.lower()
                if "404" in err_low or "not_found" in err_low or "not found" in err_low:
                    continue
                return False, f"Eroare validare: {last_err}"
    except Exception as e:
        return False, f"Eroare validare: {e}"

    return False, f"Eroare validare: {last_err or 'Nu s-a primit răspuns de la API.'}"
