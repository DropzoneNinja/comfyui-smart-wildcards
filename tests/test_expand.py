import json

import pytest

import nodes
from expand import expand_references


def _expand(text, files, source="main.txt"):
    warnings = []

    def pick(relpath, key):
        entries = files.get(relpath)
        return entries[0] if entries else None

    return expand_references(text, source, pick, warnings.append), warnings


FILES = {
    "scene/people.txt": ["a woman"],
    "scene/location.txt": ["a park"],
    "my file-1.txt": ["spaced"],
    "outer.txt": ["big __scene/people__"],
    "loop_a.txt": ["A __loop_b__"],
    "loop_b.txt": ["B __loop_a__"],
    "empty.txt": [],
}


@pytest.mark.parametrize(
    "text, expected",
    [
        ("plain  text", "plain  text"),
        ("__scene/people__ __scene/location__", "a woman a park"),
        ("__scene/people____scene/location__", "a womana park"),
        ("photo of __scene/people__, in  __scene/location__!", "photo of a woman, in  a park!"),
        ("__my file-1__", "spaced"),
        ("__outer__", "big a woman"),
        ("foo__bar __scene/people__", "foo__bar a woman"),
        ("snake_case and ____", "snake_case and ____"),
    ],
)
def test_expands_in_place(text, expected):
    assert _expand(text, FILES) == (expected, [])


@pytest.mark.parametrize(
    "text, expected",
    [
        ("__gone__", ""),
        ("a, __gone__, b", "a, b"),
        ("__gone__, b", "b"),
        ("a, __gone__", "a"),
        ("a __gone__ b", "a b"),
        ("a, __gone__ __empty__, b", "a, b"),
    ],
)
def test_unresolvable_reference_is_removed_with_warning(text, expected):
    result, warnings = _expand(text, FILES)
    assert result == expected
    assert any("__gone__" in w for w in warnings)


def test_loops_terminate():
    result, warnings = _expand("__loop_a__", FILES)
    assert result == "A B"
    assert len(warnings) == 1
    assert _expand("x __main__", {"main.txt": ["x __main__"]})[0] == "x"


def test_exponential_expansion_is_capped():
    files = {f"f{i}.txt": [f"__f{i + 1}__ __f{i + 1}__"] for i in range(40)}
    files["f40.txt"] = ["x"]
    _, warnings = _expand("__f0__", files)
    assert any("too many" in w for w in warnings)


def _run(root, monkeypatch, seed, random_enabled=False, **fstate):
    monkeypatch.setattr(nodes, "WILDCARD_ROOT", root)
    state = json.dumps(
        {
            "version": 1,
            "randomEnabled": random_enabled,
            "files": {"main.txt": {"enabled": True, "mode": "auto", "entry": None, **fstate}},
            "order": {},
            "collapsed": [],
            "missing": [],
        }
    )
    out = nodes.SmartWildcards().execute(seed=seed, wildcards_state=state)
    return out["result"][0], out["ui"]["text"][0]


@pytest.fixture
def root(tmp_path):
    base = tmp_path / "wildcards"
    (base / "scene").mkdir(parents=True)
    (base / "main.txt").write_text("__scene/n__|__scene/n__\nsecond __scene/n__\n", encoding="utf-8")
    (base / "scene" / "n.txt").write_text("\n".join(map(str, range(20))), encoding="utf-8")
    return base


def test_execute_picks_by_seed_with_random_off(root, monkeypatch):
    results = [_run(root, monkeypatch, s)[0] for s in range(20)]
    assert results == [_run(root, monkeypatch, s)[0] for s in range(20)]
    pairs = [r.split("|") for r in results]  # always the first line
    assert len(set(results)) > 5
    assert any(a != b for a, b in pairs)  # same file twice: independent picks


def test_execute_expands_manual_entry(root, monkeypatch):
    prompt, _ = _run(root, monkeypatch, 1, mode="entry", entry="second __scene/n__")
    assert prompt.startswith("second ") and "__" not in prompt


def test_execute_reference_cannot_escape_root(root, monkeypatch):
    (root.parent / "secret.txt").write_text("secret\n", encoding="utf-8")
    (root / "main.txt").write_text(f"ok, __../secret__, __{root.parent}/secret__\n", encoding="utf-8")
    prompt, status = _run(root, monkeypatch, 1)
    assert prompt == "ok"
    assert "../secret" in status
