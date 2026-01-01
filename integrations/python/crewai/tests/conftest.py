import os
import sys
from pathlib import Path

import pytest

# CrewAI sends anonymous telemetry by default; these tests make no call beyond 127.0.0.1.
os.environ["CREWAI_DISABLE_TELEMETRY"] = "true"
os.environ["OTEL_SDK_DISABLED"] = "true"
os.environ["CREWAI_TRACING_ENABLED"] = "false"

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "_testing"))

from fakes import FakeServer  # noqa: E402


@pytest.fixture
def server():
    fake = FakeServer()
    yield fake
    fake.stop()
