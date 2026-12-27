"""Guard (GB-13): every GitHub Actions workflow uses Node 24.

Node 20 reached end-of-life, and the repository moved all workflows to Node 24
in one pass. This test fails closed if a workflow reintroduces `node-version: 20`
or any setup-node block without an explicit Node 24 pin.

Deliberately dependency-free (CI's Python job does not install PyYAML).
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"

NODE_VERSION_20_RE = re.compile(r"^\s*node-version\s*:\s*['\"]?20(?:\.|['\"]|\s|,|\}|$)")
NODE_VERSION_RE = re.compile(r"node-version\s*:\s*['\"]?([0-9][0-9A-Za-z.]*)")
SETUP_NODE_RE = re.compile(r"actions/setup-node@")


def _active_lines(text: str):
    for number, line in enumerate(text.splitlines(), start=1):
        if line.lstrip().startswith("#"):
            continue
        yield number, line


class WorkflowNodeVersionTests(unittest.TestCase):
    def workflow_files(self) -> list[Path]:
        files = sorted(WORKFLOWS.glob("*.yml")) + sorted(WORKFLOWS.glob("*.yaml"))
        self.assertGreater(len(files), 10)
        return files

    def test_no_workflow_pins_node_20(self):
        offenders: list[str] = []
        for path in self.workflow_files():
            for number, line in _active_lines(path.read_text(encoding="utf-8")):
                if NODE_VERSION_20_RE.search(line):
                    offenders.append(f"{path.name}:{number}: {line.strip()}")
        self.assertEqual(offenders, [], "\n".join(offenders))

    def test_every_node_version_pin_is_24(self):
        seen: set[str] = set()
        for path in self.workflow_files():
            text = path.read_text(encoding="utf-8")
            for match in NODE_VERSION_RE.finditer(text):
                seen.add(match.group(1).rstrip("'\""))
        self.assertEqual(seen, {"24"})

    def test_every_setup_node_block_pins_node_24(self):
        offenders: list[str] = []
        for path in self.workflow_files():
            lines = path.read_text(encoding="utf-8").splitlines()
            for index, line in enumerate(lines):
                if line.lstrip().startswith("#") or not SETUP_NODE_RE.search(line):
                    continue
                window = "\n".join(lines[index : index + 6])
                if not re.search(r"node-version\s*:\s*['\"]?24['\"]?", window):
                    offenders.append(f"{path.name}:{index + 1}: {line.strip()}")
        self.assertEqual(offenders, [], "\n".join(offenders))


if __name__ == "__main__":
    unittest.main()
