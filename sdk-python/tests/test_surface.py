from __future__ import annotations

import ast
import re
import typing
import unittest
from pathlib import Path

import mirabase
from mirabase._generated import types
from mirabase._generated.operations import OPERATIONS, DeveloperOperations

PACKAGE = Path(mirabase.__file__).parent
HAND_WRITTEN = ["_files.py", "_changes.py", "_resources.py", "_knowledge.py", "_client.py", "_processing.py"]


def snake(operation_id: str) -> str:
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", operation_id).lower()


class Generated(unittest.TestCase):
    def test_every_typed_dict_resolves(self) -> None:
        checked = 0
        for name in dir(types):
            value = getattr(types, name)
            if typing.is_typeddict(value):
                typing.get_type_hints(value, vars(types))
                checked += 1
        self.assertGreater(checked, 80)

    def test_every_operation_has_a_method(self) -> None:
        for operation_id in OPERATIONS:
            self.assertTrue(callable(getattr(DeveloperOperations, snake(operation_id))), operation_id)

    def test_planned_operations_say_so(self) -> None:
        for operation_id, operation in OPERATIONS.items():
            doc = getattr(DeveloperOperations, snake(operation_id)).__doc__ or ""
            self.assertEqual("Not live yet" in doc, operation["stage"] == "planned", operation_id)


class FacadeDocs(unittest.TestCase):
    """Fails when the specification turns an operation live, as a reminder to delete that sentence from the method
    docs."""

    def calls(self) -> list[tuple[str, str, str]]:
        found = []
        for name in HAND_WRITTEN:
            tree = ast.parse((PACKAGE / name).read_text("utf-8"))
            for node in ast.walk(tree):
                if not isinstance(node, ast.FunctionDef):
                    continue
                for call in ast.walk(node):
                    if (
                        isinstance(call, ast.Attribute)
                        and isinstance(call.value, ast.Attribute)
                        and call.value.attr in ("_ops", "ops")
                    ):
                        found.append((f"{name}:{node.name}", call.attr, ast.get_docstring(node) or ""))
        return found

    def test_documentation_follows_the_stage(self) -> None:
        by_method = {snake(operation_id): operation for operation_id, operation in OPERATIONS.items()}
        calls = self.calls()
        self.assertGreater(len(calls), 50)
        for where, method, doc in calls:
            if where.endswith("_entry_id"):
                continue
            self.assertIn(method, by_method, where)
            if by_method[method]["stage"] == "planned":
                self.assertIn("Not live yet", doc, where)
            else:
                self.assertNotIn("Not live yet", doc, where)

    def test_everything_planned_is_reachable(self) -> None:
        reached = {method for _, method, _ in self.calls()}
        planned = {snake(i) for i, operation in OPERATIONS.items() if operation["stage"] == "planned"}
        self.assertEqual(planned - reached, set())


if __name__ == "__main__":
    unittest.main()


class AsyncWrapper(unittest.TestCase):
    def test_every_method_that_returns_a_paginator_is_lazy(self) -> None:
        """The async client awaits every call unless the method is marked lazy. A paginator that is not marked comes
        back as a coroutine, and ``async for`` over it fails."""
        missing: list[str] = []
        for file in HAND_WRITTEN:
            tree = ast.parse((PACKAGE / file).read_text())
            for owner in [node for node in ast.walk(tree) if isinstance(node, ast.ClassDef)]:
                for method in [node for node in owner.body if isinstance(node, ast.FunctionDef)]:
                    returns = ast.unparse(method.returns) if method.returns is not None else ""
                    if not returns.startswith(("Paginator", "ChangeStream")):
                        continue
                    decorators = {ast.unparse(decorator) for decorator in method.decorator_list}
                    if "lazy" not in decorators:
                        missing.append(f"{file}:{owner.name}.{method.name}")
        self.assertEqual(missing, [])

