import json

import pytest

from aiwarden.config import load_config, resolve_team
from aiwarden.pricing import cost_of, load_prices, price_for
from aiwarden.report import build_report
from aiwarden.usage import collect_usage

from conftest import _w
from test_usage_guard import _cc_line, _claude_transcript, _codex_session


def test_price_lookup_matches_family_and_strips_date_suffix():
    p = price_for("claude-sonnet-4-5-20250929")
    assert p and p["input"] == 3.0 and p["output"] == 15.0
    assert price_for("claude-opus-5-5")["input"] == 4.0
    assert price_for("totally-unknown-model") is None


def test_newer_version_does_not_take_an_older_models_price():
    for model in ("claude-opus-5-9", "claude-opus-5-9-20270101", "claude-fable-6", "gpt-5.9-terra"):
        assert price_for(model) is None, model
    assert price_for("claude-opus-4-20250514")["input"] == 15.0


def test_current_models_as_listed_on_2026_12_22():
    def each(model):
        p = price_for(model)
        return p["input"], p["output"], p["cache_read"], p["verified"]
    assert each("claude-opus-5-6") == (4.0, 20.0, 0.20, True)
    assert each("claude-fable-5-2") == (8.0, 40.0, 0.20, True)
    assert each("claude-sonnet-5-6") == each("claude-sonnet-5-5") == (2.0, 10.0, 0.10, True)


def test_one_hour_cache_writes_cost_twice_the_input_price():
    t = {"cache_write_tokens": 1_000_000, "cache_write_1h_tokens": 600_000}
    assert cost_of("claude-opus-5-6", t) == pytest.approx(0.4 * 5 + 0.6 * 8)


def test_haiku_long_prompts_and_fast_mode():
    t = {"input_tokens": 1_000, "output_tokens": 1_000, "cache_read_tokens": 99_000}
    assert cost_of("claude-haiku-5-5", t) == pytest.approx((1_000 * 0.1 + 1_000 * 0.5 + 99_000 * 0.01) / 1e6)
    assert cost_of("claude-haiku-5-5", {**t, "input_tokens": 1_001}) == pytest.approx((1_001 * 0.5 + 1_000 * 2.5 + 99_000 * 0.05) / 1e6)
    assert cost_of("claude-opus-5-6", {"input_tokens": 1_000_000, "fast": True}) == pytest.approx(8.0)


def test_claude_code_transcript_prices_the_cache_lifetime_it_records(fake_home):
    usage = {"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 1_000_000, "speed": "standard",
             "cache_creation": {"ephemeral_1h_input_tokens": 1_000_000, "ephemeral_5m_input_tokens": 0}}
    _w(fake_home.home / ".claude" / "projects" / "p" / "s.jsonl",
       _cc_line("m1", "2026-12-20T10:00:00.000Z", "claude-opus-5-6", usage, []) + "\n")
    u = collect_usage(fake_home)
    assert u["cost"]["total_usd"] == pytest.approx(8.0)
    assert u["by_app"]["claude-code"]["cache_write_tokens"] == 1_000_000


def test_each_step_of_a_message_is_priced_at_its_own_model(fake_home):
    """An advisor call is billed to the advisor model and is not in the message's totals."""
    def step(kind, inp, out, model=None):
        return {"type": kind, "model": model, "input_tokens": inp, "output_tokens": out}
    advised = {"input_tokens": 4, "output_tokens": 0, "iterations": [
        step("message", 2, 10), step("advisor_message", 1_000_000, 0, "claude-opus-5-6"), step("message", 2, 10)]}
    # A model that declined before writing anything is normally not billed.
    fell_back = {"input_tokens": 0, "output_tokens": 100_000, "iterations": [
        step("message", 1_000_000, 0, "claude-fable-5"), step("fallback_message", 0, 100_000, "claude-opus-4-8")]}
    _w(fake_home.home / ".claude" / "projects" / "p" / "s.jsonl", "\n".join([
        _cc_line("m1", "2026-12-20T10:00:00.000Z", "claude-haiku-5-5", advised, []),
        _cc_line("m2", "2026-12-20T10:00:01.000Z", "claude-opus-4-8", fell_back, [])]) + "\n")
    u = collect_usage(fake_home)
    assert u["by_model"]["claude-opus-5-6"]["cost_usd"] == pytest.approx(4.0)
    assert u["by_model"]["claude-haiku-5-5"]["input_tokens"] == 4
    assert u["by_model"]["claude-opus-4-8"]["cost_usd"] == pytest.approx(2.5)
    assert "claude-fable-5" not in u["by_model"]


def test_claude_cost_counts_cache_reads_and_writes():
    t = {"input_tokens": 1_000_000, "output_tokens": 1_000_000, "cache_read_tokens": 1_000_000, "cache_write_tokens": 1_000_000}
    # sonnet 4.5: 3 in, 15 out, 0.30 cache read, 3.75 cache write (1.25x)
    assert cost_of("claude-sonnet-4-5", t, provider_input_includes_cache=False) == pytest.approx(3 + 15 + 0.30 + 3.75)


def test_openai_and_google_prices_and_long_prompts():
    assert price_for("gpt-6.2-sol")["verified"] and price_for("gemini-3.1-pro-preview")["verified"]
    assert price_for("gpt-5.4-mini")["input"] == 0.75  # not gpt-5.4's
    def usd(model, prompt, cached=0):
        return cost_of(model, {"input_tokens": prompt, "cache_read_tokens": cached, "output_tokens": 100_000}, True)
    assert usd("gpt-6.2-sol", 272_000) == pytest.approx(0.544 + 1.0)
    assert usd("gpt-6.2-sol", 300_000, 100_000) == pytest.approx(2 * (0.2 * 2 + 0.1 * 0.10) + 1.5 * 1.0)
    assert usd("gemini-3.1-pro-preview", 200_001) == pytest.approx(2 * 0.200001 * 2 + 1.5 * 1.2)
    assert usd("gpt-5.4-mini", 1_000_000) == pytest.approx(0.75 + 0.45)  # one price at any length


def test_openai_input_includes_cached_tokens():
    t = {"input_tokens": 1_000_000, "output_tokens": 0, "cache_read_tokens": 400_000, "cache_write_tokens": 0}
    p = price_for("gpt-5-codex")
    expected = 0.6 * p["input"] + 0.4 * p["cache_read"]
    assert cost_of("gpt-5-codex", t, provider_input_includes_cache=True) == pytest.approx(expected)


def test_price_override_from_config(tmp_path):
    cfg = tmp_path / "config.toml"
    cfg.write_text('[prices."my-local-model"]\ninput = 1.0\noutput = 2.0\n\n[prices."claude-sonnet-4-5"]\ninput = 10.0\noutput = 20.0\n',
                   encoding="utf-8")
    prices = load_prices(load_config(cfg))
    assert price_for("my-local-model", prices)["output"] == 2.0
    assert price_for("claude-sonnet-4-5", prices)["input"] == 10.0
    # cache prices default from input when not overridden
    assert price_for("claude-sonnet-4-5", prices)["cache_read"] == pytest.approx(1.0)


def test_usage_carries_cost(fake_home):
    _claude_transcript(fake_home)
    _codex_session(fake_home)
    u = collect_usage(fake_home)
    assert u["by_model"]["claude-sonnet-4-5"]["cost_usd"] > 0
    assert u["by_app"]["codex"]["cost_usd"] > 0
    assert u["cost"]["total_usd"] == pytest.approx(sum(m.get("cost_usd", 0) for m in u["by_model"].values()), abs=1e-5)
    assert u["cost"]["prices_as_of"]
    day = u["by_day_app"]["2026-10-20"]["claude-code"]
    assert day["output_tokens"] == 50 and day["cost_usd"] > 0


def test_unpriced_model_is_reported_not_guessed(fake_home):
    line = json.dumps({"type": "assistant", "sessionId": "s9", "timestamp": "2026-10-22T10:00:00Z",
                       "message": {"id": "m9", "model": "mystery-model-9", "usage": {"input_tokens": 10, "output_tokens": 5}, "content": []}})
    _w(fake_home.home / ".claude" / "projects" / "p" / "s9.jsonl", line + "\n")
    u = collect_usage(fake_home)
    assert "cost_usd" not in u["by_model"]["mystery-model-9"]
    assert u["cost"]["unpriced_models"] == ["mystery-model-9"]


# ---------- teams ----------

def test_resolve_team_mapping_order(tmp_path):
    cfg = tmp_path / "c.toml"
    cfg.write_text('team = "fallback-team"\n\n[teams]\nplatform = ["alice", "host:build-01"]\ndata = ["device:abc123"]\n',
                   encoding="utf-8")
    c = load_config(cfg)
    assert resolve_team({"id": "x", "hostname": "lap", "user": "alice"}, c) == "platform"
    assert resolve_team({"id": "x", "hostname": "build-01", "user": "bob"}, c) == "platform"
    assert resolve_team({"id": "abc123", "hostname": "h", "user": "bob"}, c) == "data"
    assert resolve_team({"id": "x", "hostname": "h", "user": "bob"}, c) == "fallback-team"
    assert resolve_team({"id": "x", "hostname": "h", "user": "bob", "team": "from-report"}, {}) == "from-report"
    assert resolve_team({"id": "x", "hostname": "h", "user": "bob"}, {}) is None


def test_report_device_has_team_and_cost(fake_home):
    _claude_transcript(fake_home)
    _w(fake_home.state_dir / "config.toml", 'team = "platform"\n')
    r = build_report(fake_home, processes=[])
    assert r["device"]["team"] == "platform"
    assert isinstance(r["summary"]["cost_usd"], float) and r["summary"]["cost_usd"] > 0


def test_report_with_cost_still_passes_collector_validation(fake_home):
    from aiwarden.server import valid_report
    _claude_transcript(fake_home)
    _w(fake_home.state_dir / "config.toml", 'team = "platform"\n')
    assert valid_report(build_report(fake_home, processes=[]))


def test_broken_config_is_ignored(fake_home):
    _w(fake_home.state_dir / "config.toml", "this is = = not toml")
    r = build_report(fake_home, processes=[], include_usage=False)
    assert r["device"].get("team") is None
