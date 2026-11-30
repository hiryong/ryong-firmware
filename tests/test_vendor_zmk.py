import subprocess, sys, tempfile, unittest
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[1]


class VendorZmkTest(unittest.TestCase):
    def check(self, args):
        with tempfile.TemporaryDirectory() as temp:
            dest = Path(temp) / "w"
            subprocess.run([sys.executable, str(ROOT / args[0]), str(dest), *args[1:]], check=True, capture_output=True)
            text = (dest / "config/west.yml").read_text()
            self.assertNotIn("github.com/cormoran", text)  # nothing fetched from the fork
            self.assertNotIn("remote: cormoran", text)
            projects = {p["name"]: p for p in yaml.safe_load(text)["manifest"]["projects"]}
            self.assertEqual(projects["zmk"]["url"], "https://github.com/zmkfirmware/zmk")
            self.assertEqual(projects["zmk"]["revision"], "ed56d81db79cf3a6e5dc02697277c0fad880ad34")
            self.assertEqual(projects["zmk-studio-messages"]["url"], "https://github.com/zmkfirmware/zmk-studio-messages")
            self.assertNotIn("remote", projects["zmk"])
            for name in ("zmk-feature-runtime-combo", "zmk-feature-runtime-macro", "zmk-feature-custom-settings"):
                self.assertTrue(projects[name]["url"].startswith("file://"), name)

    def test_geist_uses_official_zmk(self):
        self.check(["scripts/prepare_zmk.py"])

    def test_bt60_uses_official_zmk(self):
        self.check(["scripts/prepare_bt60.py", "--host-layout"])

    def test_two_patches_on_one_repo_both_stay_applied(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import hashlib, vendor_zmk
        with tempfile.TemporaryDirectory() as temp:
            t = Path(temp)
            repo = t / "ws/zephyr"
            repo.mkdir(parents=True)
            git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True, text=True).stdout.strip()
            git("init", "-q")
            (repo / "a.txt").write_text("one\n")
            (repo / "b.txt").write_text("two\n")
            git("add", ".")
            git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base")
            head = git("rev-parse", "HEAD")
            patches = []
            for name, f, new in (("p1.patch", "a.txt", "ONE\n"), ("p2.patch", "b.txt", "TWO\n")):
                old = (repo / f).read_text()
                (repo / f).write_text(new)
                (t / name).write_text(git("diff") + "\n")
                (repo / f).write_text(old)
                patches.append({"file": name, "repo_path": "zephyr", "applies_to": head,
                                "sha256": hashlib.sha256((t / name).read_bytes()).hexdigest()})
            saved = (vendor_zmk.BASE, vendor_zmk.VENDOR)
            try:
                vendor_zmk.BASE = dict(saved[0], patches=patches)
                vendor_zmk.VENDOR = t
                vendor_zmk.apply(t / "ws")
            finally:
                vendor_zmk.BASE, vendor_zmk.VENDOR = saved
            self.assertEqual((repo / "a.txt").read_text(), "ONE\n")
            self.assertEqual((repo / "b.txt").read_text(), "TWO\n")

    def test_patch_hashes_are_pinned(self):
        subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0,'scripts'); import vendor_zmk; vendor_zmk.check_patches()"], cwd=ROOT, check=True)


if __name__ == "__main__":
    unittest.main()
