"""Factory logs in deploy/backup.sh and restore.sh, with stub docker and mc."""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent / "deploy"
BUCKET = "orion-factory-logs"

# Buckets are directories under $S3; "<alias>/<path>" is $S3/<path>.
MC = r'''#!/usr/bin/env python3
import fnmatch, os, shutil, sys
from pathlib import Path
s3 = Path(os.environ["S3"])
cmd, *args = sys.argv[1:]
exclude = args.pop(args.index("--exclude") + 1) if "--exclude" in args else ""
args = [a for a in args if not a.startswith("--")]
path = lambda a: s3 / a.split("/", 1)[1] if a.startswith("orion-") else Path(a)
if cmd in ("ls", "stat"):
    sys.exit(not path(args[0]).exists())
elif cmd == "cat":
    if os.environ.get("UNREADABLE"): sys.exit(1)
    sys.stdout.write(path(args[0]).read_text())
elif cmd == "mb":
    path(args[0]).mkdir(exist_ok=True)
elif cmd == "mirror":
    src, dst = map(path, args)
    for f in src.rglob("*"):
        rel = str(f.relative_to(src))
        if f.is_file() and not fnmatch.fnmatch(rel, exclude):
            (dst / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, dst / rel)
'''


class BackupLogs(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.s3, self.backups = self.tmp / "s3", self.tmp / "backups"
        self.logs, self.bucket = self.backups / "factory-logs", self.s3 / BUCKET
        for d in ("deploy", "bin", "s3/orion-audit-logs"):
            (self.tmp / d).mkdir(parents=True)
        for f in ("backup.sh", "restore.sh", "factory-logs-lib.sh"):
            shutil.copy(DEPLOY / f, self.tmp / "deploy" / f)
        for name, body in (("mc", MC), ("docker", "#!/bin/sh\ncat >/dev/null\n")):
            (self.tmp / "bin" / name).write_text(body)
            (self.tmp / "bin" / name).chmod(0o755)

    def run_script(self, name, *args, **env):
        env = {"PATH": f"{self.tmp}/bin:{os.environ['PATH']}", "S3": str(self.s3),
               "BACKUP_DIR": f"{self.backups}/", **env}
        r = subprocess.run(["bash", str(self.tmp / "deploy" / name), *args], env=env,
                           input="yes\n", capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def restore(self, **env):
        (self.backups / "postgres_t.sql.gz").write_bytes(b"\x1f\x8b\x08\0\0\0\0\0\0\x03\x03\0\0\0\0\0\0\0\0\0")
        return self.run_script("restore.sh", "t", **env)

    def put(self, root, key, text="x"):
        (root / key).parent.mkdir(parents=True, exist_ok=True)
        (root / key).write_text(text)

    def files(self, root):
        return sorted(str(f.relative_to(root)) for f in root.rglob("*") if f.is_file())

    def test_without_the_bucket_nothing_changes(self):
        out = self.run_script("backup.sh") + self.restore()
        self.assertNotIn("factory", out.lower())
        self.assertFalse(self.logs.exists())

    def test_sync_keeps_deleted_objects_and_stays_out_of_the_mirror(self):
        self.put(self.bucket, "t/a.gz")
        self.put(self.s3, "orion-audit-logs/x.json")
        self.run_script("backup.sh")
        (self.bucket / "t/a.gz").unlink()
        out = self.run_script("backup.sh")  # no deletion list
        self.assertNotIn("WARNING", out)
        self.assertEqual(self.files(self.logs), ["t/a.gz"])
        for mirror in self.backups.glob("minio_*"):
            self.assertEqual(self.files(mirror), ["orion-audit-logs/x.json"])

    def test_only_listed_objects_are_removed(self):
        for key in ("a.gz", "b c/d.gz", "keep.gz"):
            self.put(self.bucket, key)
        self.run_script("backup.sh")
        self.put(self.bucket, "deletions.jsonl",
                 '{"key":"a.gz","reason":"purge"}\n{"reason":"purge","source_id":"1"}\n\n'
                 '{"key":"b c/d.gz","reason":"re-scrub","replacement":{"key":"keep.gz"}}')
        self.run_script("backup.sh")
        self.assertEqual(self.files(self.logs), ["deletions.jsonl", "keep.gz"])

    def test_bad_or_unreadable_list_deletes_nothing(self):
        self.put(self.bucket, "a.gz")
        self.put(self.backups, "outside")
        self.run_script("backup.sh")
        good = '{"key":"a.gz","reason":"purge"}\n'
        for bad in ('{"key":"a', "[]", '{"key":"b"}', '{"key":"b","reason":"?"}', '{"key":1,"reason":"purge"}',
                    '{"key":"../outside","reason":"purge"}', '{"key":"/etc/x","reason":"purge"}', None):
            with self.subTest(bad=bad):
                self.put(self.bucket, "deletions.jsonl", good + (bad or ""))
                out = self.run_script("backup.sh", UNREADABLE="" if bad else "1")
                self.assertIn("nothing deleted", out)
                self.assertEqual(self.files(self.logs), ["a.gz"])
                self.assertIn("NOT restored", self.restore(UNREADABLE="" if bad else "1"))
                self.assertTrue((self.backups / "outside").exists())

    def test_retention_never_prunes_the_log_directory(self):
        for f in (self.logs / "postgres_a.sql.gz", self.logs / "k/vault_a.snap",
                  self.backups / "postgres_old.sql.gz", self.backups / "vault_old.snap"):
            self.put(f.parent, f.name)
            os.utime(f, (0, 0))
        self.run_script("backup.sh")
        self.assertEqual(self.files(self.logs), ["k/vault_a.snap", "postgres_a.sql.gz"])
        self.assertFalse(list(self.backups.glob("*_old.*")))

    def test_restore_skips_keys_listed_in_either_list(self):
        for key in ("a.gz", "b.gz", "c.gz"):
            self.put(self.logs, key)
        self.put(self.logs, "deletions.jsonl", '{"key":"a.gz","reason":"purge"}')
        self.put(self.bucket, "deletions.jsonl", '{"key":"b.gz","reason":"retention"}')  # newer
        self.restore()
        self.assertEqual(self.files(self.bucket), ["c.gz", "deletions.jsonl"])
        self.assertEqual(len((self.bucket / "deletions.jsonl").read_text().splitlines()), 2)

    def test_restore_into_a_lost_bucket_without_a_list(self):
        self.put(self.logs, "t/a.gz")
        self.restore()
        self.assertEqual(self.files(self.bucket), ["t/a.gz"])


if __name__ == "__main__":
    unittest.main()
