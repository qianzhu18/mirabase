"""Mirabase for LlamaIndex: a retriever (cited passages as nodes), a query engine that answers with citations, a
reader that loads Mirabase files as documents, and a long-term memory block for ``Memory``.

    from mirabase import Mirabase
    from mirabase_llamaindex import MirabaseQueryEngine

    response = MirabaseQueryEngine(client=Mirabase()).query("When do we ship?")
    print(response, [node.metadata["path"] for node in response.source_nodes])
"""

from ._memory import MirabaseMemoryBlock, context_block
from ._query_engine import MirabaseQueryEngine
from ._reader import MirabaseReader
from ._retriever import MirabaseRetriever, node_of

__version__ = "0.11.0"

__all__ = [
    "MirabaseMemoryBlock",
    "MirabaseQueryEngine",
    "MirabaseReader",
    "MirabaseRetriever",
    "__version__",
    "context_block",
    "node_of",
]
