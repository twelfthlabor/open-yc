"""Estimated $ cost of agent token usage.

UPDATE ME: list prices change. Prices are USD per million tokens and were last reviewed on
PRICES_AS_OF. Override or add models in ~/.aiwarden/config.toml:

    [prices."claude-sonnet-4-5"]
    input = 3.0
    output = 15.0
    cache_read = 0.30     # optional; defaults to 0.1 x input
    cache_write = 3.75    # optional; defaults to 1.25 x input (1-hour writes cost 1.6 x this)

Sources:
- Anthropic entries marked verified=True: https://platform.claude.com/docs/en/about-claude/pricing,
  read on PRICES_AS_OF. Cache writes cost 1.25x input for the 5-minute TTL and 2x input for the
  1-hour TTL, cache reads 0.1x input unless listed. Fast mode doubles every price.
- OpenAI and Google entries marked verified=True: the pages named in the table, read on PRICES_AS_OF.
- Entries marked verified=False are models those pages no longer list, priced from memory.
  `aiwarden usage` says so.

The numbers are list prices. They ignore batch/priority discounts, US-only inference (1.1x) and
subscription plans (a Claude Max or ChatGPT plan is not billed per token), so treat the result
as "what this usage would cost on the API".
"""
from __future__ import annotations

import re

PRICES_AS_OF = "2026-12-22"

# model id prefix -> (input, output, cache_read, cache_write, verified)
_TABLE: dict[str, tuple[float, float, float | None, float | None, bool]] = {
    # Anthropic (read from the pricing page)
    "claude-fable-5-2": (8.0, 40.0, 0.20, None, True),
    "claude-mythos-5-2": (8.0, 40.0, 0.20, None, True),
    "claude-fable-5-1": (10.0, 50.0, 0.25, None, True),
    "claude-mythos-5-1": (10.0, 50.0, 0.25, None, True),
    "claude-fable-5": (10.0, 50.0, None, None, True),
    "claude-mythos-5": (10.0, 50.0, None, None, True),
    "claude-opus-5-6": (4.0, 20.0, 0.20, None, True),
    "claude-opus-5-5": (4.0, 20.0, 0.20, None, True),
    "claude-opus-5": (5.0, 25.0, None, None, True),
    "claude-opus-4-8": (5.0, 25.0, None, None, True),
    "claude-opus-4-7": (5.0, 25.0, None, None, True),
    "claude-opus-4-6": (5.0, 25.0, None, None, True),
    "claude-opus-4-5": (5.0, 25.0, None, None, True),
    "claude-opus-4-1": (15.0, 75.0, None, None, True),
    "claude-opus-4": (15.0, 75.0, None, None, True),
    "claude-sonnet-5-6": (2.0, 10.0, 0.10, None, True),
    "claude-sonnet-5-5": (2.0, 10.0, 0.10, None, True),
    "claude-sonnet-5": (2.0, 10.0, None, None, True),
    "claude-sonnet-4-6": (3.0, 15.0, None, None, True),
    "claude-sonnet-4-5": (3.0, 15.0, None, None, True),
    "claude-sonnet-4": (3.0, 15.0, None, None, True),
    "claude-haiku-5-5": (0.10, 0.50, None, None, True),  # see LONG_PROMPT
    "claude-haiku-4-5": (1.0, 5.0, None, None, True),
    "claude-3-5-haiku": (0.80, 4.0, None, None, False),
    # OpenAI (read from https://developers.openai.com/api/docs/pricing)
    "gpt-6.3-astra": (8.0, 40.0, 0.4, None, True),
    "gpt-6.2-astra": (8.0, 40.0, 0.4, None, True),
    "gpt-6.2-sol": (2.0, 10.0, 0.1, None, True),
    "gpt-6.1-sol": (2.0, 10.0, 0.1, None, True),
    "gpt-6.1-terra": (1.0, 5.0, 0.05, None, True),
    "gpt-6-astra": (10.0, 50.0, 1.0, None, True),
    "gpt-6-sol": (2.0, 10.0, 0.2, None, True),
    "gpt-6-luna": (0.1, 0.5, 0.01, None, True),
    "gpt-5.6-sol": (5.0, 30.0, 0.5, None, True),
    "gpt-5.6-terra": (2.0, 12.0, 0.2, None, True),
    "gpt-5.6-luna": (0.2, 1.2, 0.02, None, True),
    "gpt-5.5-pro": (30.0, 180.0, 30.0, None, True),
    "gpt-5.5": (5.0, 30.0, 0.5, None, True),
    "gpt-5.4-pro": (30.0, 180.0, 30.0, None, True),
    "gpt-5.4-mini": (0.75, 4.5, 0.075, None, True),
    "gpt-5.4-nano": (0.2, 1.25, 0.02, None, True),
    "gpt-5.4": (2.5, 15.0, 0.25, None, True),
    "gpt-5.2-pro": (21.0, 168.0, 21.0, None, True),
    "gpt-5.2": (1.75, 14.0, 0.175, None, True),
    "gpt-5.1": (1.25, 10.0, 0.125, None, True),
    "gpt-4.1-mini": (0.4, 1.6, 0.1, None, True),
    "gpt-4.1": (2.0, 8.0, 0.5, None, True),
    "gpt-4o-mini": (0.15, 0.6, 0.075, None, True),
    "gpt-4o": (2.5, 10.0, 1.25, None, True),
    # no longer on that page (unverified)
    "gpt-5-codex": (1.25, 10.0, 0.125, 0.0, False),
    "gpt-5-mini": (0.25, 2.0, 0.025, 0.0, False),
    "gpt-5-nano": (0.05, 0.40, 0.005, 0.0, False),
    "gpt-5": (1.25, 10.0, 0.125, 0.0, False),
    "o3": (2.0, 8.0, 0.50, 0.0, False),
    # Google (read from https://ai.google.dev/gemini-api/docs/pricing). 3.8 and 3.6 Flash cost half of this
    # until 31 December 2026.
    "gemini-4-carbon": (4.0, 20.0, 0.2, 0.0, True),
    "gemini-4-neon": (3.0, 15.0, 0.15, 0.0, True),
    "gemini-4-hydrogen": (1.5, 7.5, 0.075, 0.0, True),
    "gemini-helium": (1.5, 7.5, 0.075, 0.0, True),
    "gemini-3.8-flash": (1.5, 7.5, 0.15, 0.0, True),
    "gemini-3.6-flash": (1.5, 7.5, 0.15, 0.0, True),
    "gemini-3.5-flash-lite": (0.3, 2.5, 0.03, 0.0, True),
    "gemini-3.1-pro": (2.0, 12.0, 0.2, 0.0, True),
    "gemini-3.1-flash-lite": (0.25, 1.5, 0.025, 0.0, True),
    "gemini-3-flash": (0.5, 3.0, 0.05, 0.0, True),
    "gemini-2.5-flash-lite": (0.1, 0.4, 0.01, 0.0, True),
    # no longer on that page (unverified)
    "gemini-2.5-pro": (1.25, 10.0, 0.31, 0.0, False),
    "gemini-2.5-flash": (0.30, 2.50, 0.075, 0.0, False),
}

# Some models cost more for a request with a long prompt, cached part included:
# model id prefix -> (more than this many prompt tokens, input and cache price x, output price x)
_LONG_PROMPT: dict[str, tuple[int, float, float]] = {
    "claude-haiku-5-5": (100_000, 5, 5),
    "gemini-3.1-pro": (200_000, 2, 1.5),
    **{m: (272_000, 2, 1.5) for m in (
        "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol",
        "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna",
        "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5-pro",
        "gpt-5.5", "gpt-5.4-pro", "gpt-5.4")},
}

# A short number after a table entry is a newer version, so another model: claude-opus-5-7 must not
# take claude-opus-5's price.
_NEWER = re.compile(r"[-.]\d{1,2}(?!\d)")
_DATE_SUFFIX = re.compile(r"(-\d{8}|@\d{8}|-latest)$")
_PROVIDER_PREFIX = re.compile(r"^(anthropic\.|us\.anthropic\.|models/|openai/|google/)")


def _entry(inp: float, out: float, cr: float | None, cw: float | None, verified: bool) -> dict:
    return {"input": inp, "output": out, "cache_read": inp * 0.1 if cr is None else cr,
            "cache_write": inp * 1.25 if cw is None else cw, "verified": verified}


def default_prices() -> dict[str, dict]:
    return {k: {**_entry(*v), "long": _LONG_PROMPT.get(k)} for k, v in _TABLE.items()}


def load_prices(config: dict | None = None) -> dict[str, dict]:
    """Built-in table plus [prices."<model>"] overrides from config.toml."""
    prices = default_prices()
    for model, p in ((config or {}).get("prices") or {}).items():
        if not isinstance(p, dict):
            continue
        try:
            inp, out = float(p["input"]), float(p["output"])
            cr = float(p["cache_read"]) if "cache_read" in p else None
            cw = float(p["cache_write"]) if "cache_write" in p else None
        except (KeyError, TypeError, ValueError):
            continue
        prices[str(model)] = {**_entry(inp, out, cr, cw, True), "override": True}
    return prices


def _norm(model: str) -> str:
    m = _PROVIDER_PREFIX.sub("", model.strip().lower())
    m = re.sub(r"-v\d+(:\d+)?$", "", m)  # bedrock "...-v1:0"
    return _DATE_SUFFIX.sub("", m)


def price_for(model: str | None, prices: dict[str, dict] | None = None) -> dict | None:
    """Exact id first, then the longest table prefix (claude-sonnet-4-5-20250929 -> claude-sonnet-4-5)."""
    if not model:
        return None
    prices = prices if prices is not None else default_prices()
    if model in prices:
        return prices[model]
    m = _norm(model)
    if m in prices:
        return prices[m]
    best = max((k for k in prices if m.startswith(k) and (len(m) == len(k) or m[len(k)] in "-.:@" and not _NEWER.match(m, len(k)))),
               key=len, default=None)
    return prices[best] if best else None


def input_includes_cache(app: str) -> bool:
    """OpenAI (Codex) and Gemini count cached prompt tokens inside input_tokens; Anthropic does not."""
    return app in {"codex", "gemini-cli"}


def cost_of(model: str | None, tokens: dict, provider_input_includes_cache: bool = False,
            prices: dict[str, dict] | None = None) -> float | None:
    """USD for one request, or None if the model has no price. Prices can depend on a request's size,
    so do not pass a sum of several. cache_write_1h_tokens is the part of cache_write_tokens kept for an hour."""
    p = price_for(model, prices)
    if p is None:
        return None
    inp = int(tokens.get("input_tokens") or 0)
    cr = int(tokens.get("cache_read_tokens") or 0)
    cw = int(tokens.get("cache_write_tokens") or 0)
    if provider_input_includes_cache:
        inp = max(0, inp - cr)
    out = int(tokens.get("output_tokens") or 0)
    cw1h = min(cw, int(tokens.get("cache_write_1h_tokens") or 0))
    over, in_times, out_times = p.get("long") or (0, 1, 1)
    if inp + cr + cw <= over:
        in_times = out_times = 1
    return (2 if tokens.get("fast") else 1) * (
        in_times * (inp * p["input"] + cr * p["cache_read"] + (cw - cw1h + 1.6 * cw1h) * p["cache_write"])
        + out_times * out * p["output"]) / 1_000_000
