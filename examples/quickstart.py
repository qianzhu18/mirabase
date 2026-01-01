"""Python SDK quickstart.

    pip install ./sdk-python
    eval "$(scripts/dev/stack.sh env)" && python3 examples/quickstart.py
"""
import os

from mirabase import Mirabase

mb = Mirabase(base_url=os.environ["MIRABASE_API_URL"])
path = "/notes/launch-py.md"

v1 = mb.files.write(path, "The launch is on March 14.\nTina owns the checklist.\n", content_type="text/markdown")
file = mb.files.read(path)
v2 = mb.files.edit(path, {"old_text": "March 14", "new_text": "March 21"}, if_match=file.etag)
print("versions:", v1["version_id"], "->", v2["version_id"])

reverted = mb.files.revert(path, v1["version_id"])
print("reverted to a new version:", reverted["latest_version_id"])

hits = mb.search("who owns the checklist?")
print("top hit:", hits[0]["path"] if hits else None)
