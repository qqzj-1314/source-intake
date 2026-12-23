import copy
import json
from pathlib import Path

from common import IntakeTestCase, si
from requirement_context import read_context
from requirement_index import list_requirements


class LinkedRequirementsTests(IntakeTestCase):
    def bundle(self):
        members = []
        sources = [{"filename": "shared.js", "text": "function shared() {}\n"}]
        for i in range(4):
            number = str(91001 + i)
            members.append(self.requirement(system="BOS", id=number, title=f"页面调整第{i}项",
                                            description=f'<p>修改第{i}项</p><img src="https://example.invalid/{i}">'))
            image = self.write_source(f"{number}/test.png", bytes([i, 2, 3]))
            sources.append({"role": "attachment", "path": image, "requirement_id": number,
                            "filename": number + "-test.png"})
        sources.append({"role": "attachment", "path": self.write_source("common.txt", "共用材料")})
        return self.request(sources, work_package={"token": "merged"}, requirement={
            "system": "BOS", "title": "同一页面", "linked_requirements": members, "prompt": "一起调整\r\n",
        })

    def test_shared_code_and_individually_searchable_members(self):
        request = self.bundle()
        # Use a neutral directory name so lookup must read metadata.
        request["work_package"] = {"name": "combined"}
        result = self.apply(request, expected_plan=self.build_plan(request))
        self.assertTrue(result["ok"], result)
        package, = (self.root / "requirements").iterdir()
        batch, = (self.root / ".source-intake/batches").iterdir()
        expected_package = package.resolve(strict=True)
        doc = json.loads((package / "requirement.json").read_text(encoding="utf-8"))
        context = read_context(package)
        self.assertEqual(len(doc["sources"]), 1)
        self.assertEqual(len(list(self.root.rglob("shared.js"))), 1)
        self.assertEqual(context["requirement"]["linked_requirements"], request["requirement"]["linked_requirements"])
        self.assertEqual(context["prompt"], request["requirement"]["prompt"])
        manifest = json.loads((batch / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(doc["requirement"], manifest["requirement"])
        self.assertEqual([x.get("requirement_id") for x in manifest["items"]], [None, "91001", "91002", "91003", "91004", None])
        self.assertNotIn("https://example.invalid/", context["readme"])
        self.assertEqual(context["readme"].count("### 9100"), 4)
        self.assertEqual(len(context["attachments"]), 5)
        for i, entry in enumerate(request["requirement"]["linked_requirements"]):
            number = entry["id"]
            for query in (number, entry["title"]):
                hit, = list_requirements(self.root, query)["items"]
                self.assertEqual(Path(hit["directory"]), expected_package)
                self.assertEqual(len(hit["linked_requirements"]), 4)
            attachment, = [item for item in context["attachments"] if item.get("requirement_id") == number]
            self.assertEqual((package / attachment["relative_path"]).read_bytes(), bytes([i, 2, 3]))
            self.assertIn(attachment["name"], context["readme"].split("### " + number)[1].split("### ")[0])
        self.assertFalse(list_requirements(self.root, "91005")["matches"])

    def test_preview_detects_membership_or_ownership_change(self):
        request = self.bundle()
        plan = self.build_plan(request)
        altered = copy.deepcopy(request)
        altered["sources"][1]["requirement_id"] = "91002"
        with self.assertRaises(si.PlanMismatchError):
            self.apply(altered, expected_plan=plan)
        request["requirement"]["linked_requirements"][1]["description"] = "已调整"
        with self.assertRaises(si.PlanMismatchError):
            self.apply(request, expected_plan=plan)
        self.assertFalse(self.root.exists())

    def test_rejects_invalid_group_or_unrelated_attachment(self):
        request = self.bundle()
        for i, number in [(0, "91001"), (1, "99999")]:
            altered = copy.deepcopy(request)
            altered["sources"][i]["requirement_id"] = number
            with self.assertRaises(si.ValidationError):
                self.build_plan(altered)
        members = request["requirement"]["linked_requirements"]
        for group in ([], members * 2, members * 6, [{"id": "bad"}]):
            request["requirement"]["linked_requirements"] = group
            with self.assertRaises(si.ValidationError):
                self.build_plan(request)
        self.assertFalse(self.root.exists())

    def test_long_group_can_be_read_and_last_title_is_searchable(self):
        request = self.bundle()
        entries = request["requirement"]["linked_requirements"]
        entries.extend(self.requirement(system="BOS", id=str(n), title=f"关联标题{n}") for n in range(91005, 91021))
        for item in entries:
            item["description"] = "字" * 20000
        result = self.apply(request, expected_plan=self.build_plan(request))
        self.assertTrue(result["ok"], result)
        hit, = list_requirements(self.root, "关联标题91020")["items"]
        context = read_context(hit["directory"])
        self.assertEqual(len(context["requirement"]["linked_requirements"]), 20)
        self.assertIn("91020 · 关联标题91020", context["readme"])
