import subprocess
from pathlib import Path

from fake_server import api_error
from fakes import answer, body, client_for, context_pack, hit
from llama_index.core.query_engine import RetrieverQueryEngine
from llama_index.core.schema import MetadataMode

from mirabase_llamaindex import MirabaseQueryEngine, MirabaseReader, MirabaseRetriever


def test_retriever_returns_scored_cited_nodes(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/search", {"json": {"data": [hit(1, "We ship on Friday.")]}})
    nodes = MirabaseRetriever(mb, similarity_top_k=3).retrieve("when do we ship?")
    assert nodes[0].score == 0.9
    assert nodes[0].node.get_content() == "We ship on Friday."
    assert nodes[0].node.metadata["path"] == "/notes/1.md"
    assert nodes[0].node.metadata["version_id"] == "ver_1"
    # The model sees the path and the citation id, not the internal ids.
    llm_view = nodes[0].node.get_content(metadata_mode=MetadataMode.LLM)
    assert "citation_id: c1" in llm_view and "ver_1" not in llm_view
    assert body(server.to("POST", "/v2/retrieval/search")[0]) == {"query": "when do we ship?", "limit": 3}


def test_retriever_context_mode(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/context", {"json": context_pack([hit(2, "Ada is vegetarian.")])})
    nodes = MirabaseRetriever(mb, mode="context", spaces="all").retrieve("Ada")
    assert nodes[0].node.metadata["source_type"] == "knowledge"
    assert body(server.to("POST", "/v2/retrieval/context")[0]) == {"task": "Ada"}


def test_query_engine_answers_with_citations_and_abstains(server):
    mb = client_for(server)
    server.queue(
        "POST", "/v2/retrieval/answer", {"json": answer("We ship on Friday [c1].", [hit(1, "We ship on Friday.")])}
    )
    server.queue("POST", "/v2/retrieval/answer", {"json": answer("", [])})
    engine = MirabaseQueryEngine(client=mb, filter={"metadata": {"kind": "plan"}})
    response = engine.query("When do we ship?")
    assert body(server.to("POST", "/v2/retrieval/answer")[0])["filter"] == {"metadata": {"kind": "plan"}}
    assert str(response) == "We ship on Friday [c1]."
    assert response.source_nodes[0].node.metadata["citation_id"] == "c1"
    assert response.metadata["status"] == "answered"
    abstained = engine.query("What is the capital of Mars?")
    assert abstained.metadata == {"status": "abstained", "pack_id": "trc_pack", "reason": "insufficient_evidence"}


def test_a_query_or_question_longer_than_the_service_takes_is_cut_to_its_end(server):
    """, the same mismatch: over the service's limit (1,000 characters for a query or a task, 4,000 for
    a question) the request was a 422."""
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/search", {"json": {"data": [hit(1, "We ship on Friday.")]}})
    server.route("POST", "/v2/retrieval/context", {"json": context_pack([hit(2, "Ada is vegetarian.")])})
    server.route("POST", "/v2/retrieval/answer", {"json": answer("Friday [c1].", [hit(1, "We ship on Friday.")])})
    long = "Here is the whole thread. " * 80 + "  When do we ship? "
    assert len(MirabaseRetriever(mb).retrieve(long)) == 1
    assert len(MirabaseRetriever(mb, mode="context").retrieve(long)) == 1
    assert str(MirabaseQueryEngine(client=mb).query("字" * 5000 + " When do we ship?")) == "Friday [c1]."
    query = body(server.to("POST", "/v2/retrieval/search")[0])["query"]
    task = body(server.to("POST", "/v2/retrieval/context")[0])["task"]
    question = body(server.to("POST", "/v2/retrieval/answer")[0])["question"]
    assert len(long) > 1000 >= len(query) and query.endswith("When do we ship?")
    assert 1000 >= len(task) and task.endswith("When do we ship?")
    assert len(question) == 4000 and question.endswith("When do we ship?")


def test_retriever_plugs_into_a_retriever_query_engine(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/search", {"json": {"data": [hit(1, "We ship on Friday.")]}})
    from llama_index.core.llms import MockLLM

    engine = RetrieverQueryEngine.from_args(MirabaseRetriever(mb), llm=MockLLM())
    response = engine.query("When do we ship?")
    assert response.source_nodes[0].node.metadata["path"] == "/notes/1.md"


def test_reader_loads_a_single_file(server):
    mb = client_for(server)
    server.route(
        "HEAD",
        "/v2/spaces/spc_default/files",
        {"headers": {"ETag": '"ver_a"', "Mirabase-Version-Id": "ver_a", "Mirabase-Entry-Id": "ent_a"}},
    )
    server.route(
        "GET",
        "/v2/spaces/spc_default/files",
        {"json": {"entry_id": "ent_a", "version_id": "ver_a", "view": "text", "text": "# Plan"}},
    )
    docs = MirabaseReader(mb).load_data(path="/notes/plan.md")
    assert [(d.metadata["path"], d.text, d.id_) for d in docs] == [("/notes/plan.md", "# Plan", "ver_a")]


def test_reader_skips_files_without_text_and_reports_them(server):
    """: one image or one file still being processed used to fail the whole load."""
    mb = client_for(server)
    server.route("HEAD", "/v2/spaces/spc_default/files", {"status": 404})
    paths = ["/notes/a.md", "/notes/logo.png", "/notes/scan.pdf"]
    server.route(
        "GET",
        "/v2/spaces/spc_default/tree",
        {"json": {"data": [{"path": p, "name": p[7:], "kind": "file", "updated_at": "t"} for p in paths]}},
    )

    def read(request):
        path = request.query["path"]
        if path == "/notes/logo.png":
            return api_error(422, "view_not_available", retryable=False)
        if path == "/notes/scan.pdf":
            return api_error(404, "content_not_ready", retryable=False)
        return {"json": {"entry_id": "e", "version_id": "v", "view": "text", "text": "ok"}}

    server.route("GET", "/v2/spaces/spc_default/files", read)
    reader = MirabaseReader(mb)
    docs = reader.load_data(path="/notes")
    assert [d.metadata["path"] for d in docs] == ["/notes/a.md"]
    assert reader.skipped == [
        {"path": "/notes/logo.png", "reason": "no_text_view"},
        {"path": "/notes/scan.pdf", "reason": "processing"},
    ]


def test_shared_module_is_in_sync():
    script = Path(__file__).resolve().parents[3] / "scripts" / "sync-shared.mjs"
    subprocess.run(["node", str(script), "--check"], check=True)
