"""Mirabase for LangChain: a retriever (cited passages), a chat message history backed by Mirabase conversations,
a document loader, and tools.

    from mirabase import Mirabase
    from mirabase_langchain import MirabaseRetriever

    retriever = MirabaseRetriever(client=Mirabase(), k=5)
    docs = retriever.invoke("when do we ship?")
    print(docs[0].metadata["path"], docs[0].metadata["version_id"])
"""

from ._chat_history import MirabaseChatMessageHistory
from ._loader import MirabaseLoader
from ._retriever import MirabaseRetriever, document_of
from ._tools import create_mirabase_tools

__version__ = "0.11.0"

__all__ = [
    "MirabaseChatMessageHistory",
    "MirabaseLoader",
    "MirabaseRetriever",
    "__version__",
    "create_mirabase_tools",
    "document_of",
]
