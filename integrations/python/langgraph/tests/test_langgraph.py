import asyncio
import json
import subprocess
from pathlib import Path
from typing import TypedDict

import pytest
from fakes import body, client_for
from files_fake import FakeFiles
from langgraph.graph import START, StateGraph
from langgraph.runtime import Runtime
from langgraph.store.base import GetOp, InvalidNamespaceError, ListNamespacesOp, MatchCondition, PutOp, SearchOp

from mirabase_langgraph import MirabaseStore, PathError, item_path

FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "testing" / "langgraph-paths.json").read_text())


@pytest.fixture
def files(server):
    return FakeFiles(server)


@pytest.fixture
def store(server, files):
    return MirabaseStore(client_for(server))


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["path"][:40])
def test_paths_match_the_shared_fixture(case):
    assert item_path(FIXTURE["root"], case["namespace"], case["key"]) == case["path"]


def test_put_get_round_trip_keeps_created_at_and_is_not_distilled(store, files):
    store.put(("users", "ada"), "diet", {"text": "Ada is vegetarian.", "n": 1})
    first = store.get(("users", "ada"), "diet")
    assert first is not None and first.value == {"text": "Ada is vegetarian.", "n": 1}
    store.put(("users", "ada"), "diet", {"text": "Ada is vegan.", "n": 2})
    second = store.get(("users", "ada"), "diet")
    assert second is not None and second.value["n"] == 2
    assert second.created_at == first.created_at and second.updated_at >= first.updated_at
    assert second.namespace == ("users", "ada") and second.key == "diet"
    write = files.writes[-1]
    assert write["path"] == "/langgraph/users/ada/diet.json" and write["memory_exclude"] == "true"
    assert store.get(("users", "ada"), "missing") is None


def test_keys_that_differ_only_in_case_do_not_collide(store, files):
    store.put(("Users",), "Diet", {"v": "upper"})
    store.put(("users",), "diet", {"v": "lower"})
    assert store.get(("Users",), "Diet").value == {"v": "upper"}
    assert store.get(("users",), "diet").value == {"v": "lower"}
    assert len(files.files) == 2


def test_a_long_key_is_stored_under_its_hash_and_still_read_back(store):
    key = "k" * 400
    store.put(("memories",), key, {"v": 1})
    assert store.get(("memories",), key).key == key
    assert store.get(("memories",), "k" * 399) is None


def test_delete_and_delete_of_a_missing_item(store):
    store.put(("a",), "k", {"v": 1})
    store.delete(("a",), "k")
    assert store.get(("a",), "k") is None
    store.delete(("a",), "k")  # nothing there: no error, as with LangGraph's own stores


def test_search_by_meaning_inside_the_namespace_with_a_filter(server, store):
    store.put(("users", "ada", "memories"), "1", {"text": "Ada is vegetarian", "kind": "diet"})
    store.put(("users", "ada", "memories"), "2", {"text": "Ada likes vegetarian curry", "kind": "food"})
    store.put(("users", "bob", "memories"), "1", {"text": "Bob is vegetarian too", "kind": "diet"})
    hits = store.search(("users", "ada"), query="is Ada vegetarian?", filter={"kind": "diet"}, limit=5)
    assert [(h.namespace, h.key) for h in hits] == [(("users", "ada", "memories"), "1")]
    assert hits[0].score is not None
    sent = body(server.to("POST", "/v2/retrieval/search")[0])
    assert sent["path"] == "/langgraph/users/ada" and sent["max_per_entry"] == 1 and sent["limit"] == 15


def test_search_without_a_query_lists_newest_first_with_offset_and_operators(store):
    for n in range(4):
        store.put(("docs",), f"d{n}", {"n": n})
    assert [h.key for h in store.search(("docs",))] == ["d3", "d2", "d1", "d0"]
    assert [h.key for h in store.search(("docs",), limit=2, offset=1)] == ["d2", "d1"]
    assert [h.key for h in store.search(("docs",), filter={"n": {"$gte": 2}})] == ["d3", "d2"]
    assert store.search(("nothing",)) == []


def test_list_namespaces_with_prefix_suffix_and_depth(store):
    store.put(("users", "ada", "memories"), "1", {"v": 1})
    store.put(("users", "bob", "memories"), "1", {"v": 1})
    store.put(("users", "bob", "prefs"), "1", {"v": 1})
    store.put(("teams", "core"), "1", {"v": 1})
    assert store.list_namespaces(prefix=("users",)) == [
        ("users", "ada", "memories"),
        ("users", "bob", "memories"),
        ("users", "bob", "prefs"),
    ]
    assert store.list_namespaces(suffix=("memories",)) == [("users", "ada", "memories"), ("users", "bob", "memories")]
    assert store.list_namespaces(prefix=("users", "*", "prefs")) == [("users", "bob", "prefs")]
    assert store.list_namespaces(max_depth=1) == [("teams",), ("users",)]
    assert store.list_namespaces(limit=1, offset=1) == [("users", "ada", "memories")]


def test_batch_runs_every_kind_of_operation_in_order(store):
    results = store.batch(
        [
            PutOp(("a",), "k", {"v": 1}),
            GetOp(("a",), "k"),
            SearchOp(("a",)),
            ListNamespacesOp(match_conditions=(MatchCondition("prefix", ("a",)),)),
            PutOp(("a",), "k", None),
            GetOp(("a",), "k"),
        ]
    )
    assert results[0] is None and results[1].value == {"v": 1}
    assert [h.key for h in results[2]] == ["k"] and results[3] == [("a",)] and results[5] is None


def test_namespace_rules_are_langgraphs(store):
    with pytest.raises(InvalidNamespaceError):
        store.put(("a.b",), "k", {"v": 1})
    with pytest.raises(InvalidNamespaceError):
        store.batch([GetOp(("a.b",), "k")])
    with pytest.raises(PathError):
        store.put(("x" * 300,), "k", {"v": 1})
    with pytest.raises(NotImplementedError):
        store.put(("a",), "k", {"v": 1}, ttl=5)


def test_async_methods(store):
    async def run():
        await store.aput(("a",), "k", {"v": 1})
        item = await store.aget(("a",), "k")
        found = await store.asearch(("a",), query="v")
        return item, found

    item, found = asyncio.run(run())
    assert item.value == {"v": 1} and isinstance(found, list)


def test_a_compiled_graph_reads_and_writes_through_the_store(store):
    class State(TypedDict):
        user: str
        reply: str

    def remember_and_recall(state: State, runtime: Runtime[None]) -> dict[str, str]:
        assert runtime.store is not None
        namespace = ("users", state["user"], "memories")
        runtime.store.put(namespace, "diet", {"text": "vegetarian"})
        memories = runtime.store.search(namespace, query="vegetarian diet")
        return {"reply": ", ".join(m.value["text"] for m in memories)}

    graph = StateGraph(State).add_node("remember", remember_and_recall).add_edge(START, "remember").compile(store=store)
    assert graph.invoke({"user": "ada", "reply": ""})["reply"] == "vegetarian"


def test_repr_does_not_show_the_client(store):
    assert repr(store) == "MirabaseStore(root='/langgraph', space=None)"


def test_example_compiles():
    example = Path(__file__).resolve().parents[1] / "examples" / "memory_graph.py"
    subprocess.run(["python", "-m", "py_compile", str(example)], check=True)


def test_shared_module_is_in_sync():
    script = Path(__file__).resolve().parents[3] / "scripts" / "sync-shared.mjs"
    subprocess.run(["node", str(script), "--check"], check=True)


def test_a_query_longer_than_the_service_takes_is_cut_to_its_end(server, store):
    store.put(("docs",), "d", {"text": "ship"})
    store.search(("docs",), query="Here is the whole thread. " * 80 + " When do we ship?")
    query = body(server.to("POST", "/v2/retrieval/search")[0])["query"]
    assert len(query) <= 1000 and query.endswith("When do we ship?")


def test_index_false_keeps_an_item_out_of_query_searches_only(store, files):
    store.put(("notes",), "secret", {"text": "vegetarian recipe"}, index=False)
    store.put(("notes",), "open", {"text": "vegetarian recipe"})
    assert [h.key for h in store.search(("notes",), query="vegetarian recipe")] == ["open"]
    assert store.get(("notes",), "secret").value == {"text": "vegetarian recipe"}
    assert sorted(h.key for h in store.search(("notes",))) == ["open", "secret"]
    # Put again without index=False: searchable again.
    store.put(("notes",), "secret", {"text": "vegetarian recipe"})
    assert sorted(h.key for h in store.search(("notes",), query="vegetarian recipe")) == ["open", "secret"]
