#!/usr/bin/env python3
"""dep.py's overrides when the plan (untrusted) lists other names of a need (#45)."""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))  # px.py
sys.path.insert(0, str(HERE.parent / "build"))
import dep  # noqa: E402


def need(name, sub=""):
    return {"name": name, "subDir": sub, "configFile": "lakefile.toml", "manifestFile": "lake-manifest.json"}


class Aliases(unittest.TestCase):
    def names(self, needs, aliases):
        return [(p["name"], str(d)) for p, d in dep.overrides_of(needs, aliases)]

    def test_other_names_lead_to_the_same_archive(self):
        got = self.names([need("Dep")], {"0": ["Alias"]})
        self.assertEqual(got, [("Dep", "/in/need-0.archive"), ("Alias", "/in/need-0.archive")])

    def test_a_hostile_plan_cannot_point_a_name_at_another_archive(self):
        # "Low" is need 1's own name: as an alias of need 0 it would send Low's users to need 0.
        got = self.names([need("High"), need("Low")], {"0": ["Low", "High", "Low"], "1": ["Low"]})
        self.assertEqual(got, [("High", "/in/need-0.archive"), ("Low", "/in/need-1.archive")])

    def test_malformed_aliases_are_ignored(self):
        for aliases in (None, [], "x", {"0": "Alias"}, {"0": [1, "../x", "a b"]}):
            self.assertEqual(self.names([need("Dep")], aliases), [("Dep", "/in/need-0.archive")])


if __name__ == "__main__":
    unittest.main()
