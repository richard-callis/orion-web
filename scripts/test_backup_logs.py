"""Factory logs in deploy/backup.sh and restore.sh, with stub docker and mc."""
import ast
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent / "deploy"
BUCKET = "orion-factory-logs"

# Buckets are directories under $S3; "<alias>/<path>" is $S3/<path>.
MC = r'''#!/usr/bin/env python3
import fnmatch, os, shutil, sys
from pathlib import Path
s3, env = Path(os.environ["S3"]), os.environ.get
cmd, *args = sys.argv[1:]
exclude = args.pop(args.index("--exclude") + 1) if "--exclude" in args else ""
overwrite = "--overwrite" in args
args = [a for a in args if not a.startswith("--")]
path = lambda a: s3 / a.split("/", 1)[1] if a.startswith(("orion-", "restore-target/")) else Path(a)
files = lambda root: [str(f.relative_to(root)) for f in root.rglob("*") if f.is_file()]
if cmd == "config":
    sys.exit(1)  # the pinned mc has no such command
elif cmd == "ls":
    sys.exit(not path(args[0]).exists())
elif cmd == "stat":
    name = path(args[0]).name
    if env("STAT_ERROR"):  # what real mc prints with the server down
        print('{"error":{"message":"Unable to list folder."}}')
    elif path(args[0]).exists():
        sys.exit(print('{"status":"success","name":"%s"}' % name))
    print('{"error":{"cause":{"message":"Object does not exist"}}}')
    sys.exit(1)
elif cmd == "cat":
    if env("UNREADABLE"): sys.exit(1)
    sys.stdout.write(path(args[0]).read_text())
elif cmd == "mb":
    path(args[0]).mkdir(exist_ok=True)
elif cmd == "cp":
    shutil.copyfile(path(args[0]), path(args[1]))
elif cmd == "diff":
    src, dst = map(path, args)
    for rel in sorted(set(files(src)) - set(files(dst))):
        print(f"< {args[0].rstrip('/')}/{rel}")
elif cmd == "mirror":
    src, dst = map(path, args)
    if not args[1].startswith("orion-") and not dst.exists(): sys.exit(1)
    for rel in files(src):
        if fnmatch.fnmatch(rel, exclude) or rel == env("SKIP"):
            continue  # SKIP: left out although mc exits 0
        if (dst / rel).exists() and not overwrite:
            print(f"mc: <ERROR> Overwrite not allowed for `{rel}`.", file=sys.stderr)
            continue
        (dst / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / rel, dst / rel)
    sys.exit(bool(env("MIRROR_FAILS")))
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

    def test_follows_the_bucket_name_and_warns_about_another_store(self):
        self.put(self.s3 / "other-bucket", "a.gz")
        out = self.run_script("backup.sh", FACTORY_LOGS_S3_BUCKET="other-bucket")
        self.assertEqual(self.files(self.logs), ["a.gz"])
        self.assertNotIn("WARNING", out)
        url = "https://user:pw@s3.example.com"
        for out in (self.run_script("backup.sh", FACTORY_LOGS_S3_ENDPOINT=url),
                    self.restore(FACTORY_LOGS_S3_ENDPOINT=url)):
            self.assertIn("another store", out)
            self.assertNotIn("user:pw", out)

    def test_sync_keeps_deleted_objects_and_stays_out_of_the_mirror(self):
        self.put(self.bucket, "t/a.gz")
        self.put(self.s3, "orion-audit-logs/x.json")
        self.run_script("backup.sh")
        (self.bucket / "t/a.gz").unlink()
        out = self.run_script("backup.sh")  # no deletion list
        self.assertNotIn("WARNING", out)
        self.assertEqual(self.files(self.logs), ["t/a.gz"])
        mirrors = list(self.backups.glob("minio_*"))
        self.assertTrue(mirrors)
        for mirror in mirrors:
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

    def test_failed_or_partial_sync_is_reported_and_still_deletes(self):
        self.put(self.bucket, "a.gz")
        self.run_script("backup.sh")
        self.put(self.bucket, "deletions.jsonl", '{"key":"a.gz","reason":"purge"}')
        (self.bucket / "a.gz").unlink()
        self.put(self.bucket, "b.gz")
        for env in ({"MIRROR_FAILS": "1"}, {"SKIP": "b.gz"}):
            with self.subTest(env=env):
                self.put(self.logs, "a.gz")
                (self.logs / "b.gz").unlink(missing_ok=True)
                out = self.run_script("backup.sh", **env)
                self.assertIn("sync failed or incomplete", out)
                self.assertNotIn("\u2713 Factory", out)
                self.assertNotIn("a.gz", self.files(self.logs))

    def test_stat_error_deletes_and_uploads_nothing(self):
        self.put(self.bucket, "a.gz")
        self.run_script("backup.sh")
        self.put(self.bucket, "deletions.jsonl", '{"key":"a.gz","reason":"purge"}')
        out = self.run_script("backup.sh", STAT_ERROR="1")
        self.assertIn("could not be read \u2014 nothing deleted", out)
        self.assertEqual(self.files(self.logs), ["a.gz"])
        (self.bucket / "a.gz").unlink()
        self.assertIn("NOT restored", self.restore(STAT_ERROR="1"))
        self.assertEqual(self.files(self.bucket), ["deletions.jsonl"])

    def test_rejected_list_and_failed_delete_are_told_apart(self):
        for key in ("ro/x", "z.gz"):
            self.put(self.bucket, key)
        self.run_script("backup.sh")
        self.put(self.bucket, "deletions.jsonl", '{"key":"z.gz","reason":"purge"}\nsecret')
        out = self.run_script("backup.sh")
        self.assertIn("deletions.jsonl.new:2: JSONDecodeError", out)
        self.assertNotIn("secret", out)
        (self.logs / "ro").chmod(0o500)
        self.addCleanup((self.logs / "ro").chmod, 0o700)
        for key in ("ro/x", "z.gz"):
            (self.bucket / key).unlink()
        self.put(self.bucket, "deletions.jsonl",
                 '{"key":"ro/x","reason":"purge"}\n{"key":"z.gz","reason":"purge"}')
        out = self.run_script("backup.sh")
        self.assertIn("deletions incomplete", out)
        self.assertNotIn("nothing deleted", out)
        self.assertEqual(self.files(self.logs), ["deletions.jsonl", "ro/x"])

    def test_list_is_not_kept_when_the_check_cannot_run(self):
        good = '{"key":"a.gz","reason":"purge"}\n'
        self.put(self.bucket, "deletions.jsonl", good)
        self.run_script("backup.sh")
        self.put(self.bucket, "deletions.jsonl", good + "bad")
        # Fails only the list check ("python3 -I"), not the stub mc.
        stub = self.tmp / "bin" / "python3"
        stub.write_text(f'#!/bin/sh\n[ "$1" = -I ] && exit 1\nexec "{sys.executable}" "$@"\n')
        stub.chmod(0o755)
        self.assertIn("deletions incomplete", self.run_script("backup.sh"))
        self.assertEqual((self.logs / "deletions.jsonl").read_text(), good)

    def test_failed_upload_still_leaves_the_list_in_a_lost_bucket(self):
        self.put(self.logs, "a.gz")
        self.put(self.logs, "deletions.jsonl", '{"key":"b.gz","reason":"purge"}')
        self.assertIn("NOT restored", self.restore(MIRROR_FAILS="1"))
        self.assertIn("deletions.jsonl", self.files(self.bucket))

    def test_missing_bucket_with_an_earlier_copy_warns_and_keeps_it(self):
        self.put(self.logs, "a.gz")
        self.assertIn("cannot list bucket", self.run_script("backup.sh"))
        self.assertEqual(self.files(self.logs), ["a.gz"])

    def test_restore_does_not_rewrite_objects_or_hide_missing_ones(self):
        self.put(self.logs, "a.gz", "local")
        self.put(self.logs, "b.gz")
        self.put(self.bucket, "a.gz", "stored")
        out = self.restore(SKIP="b.gz")
        self.assertIn("factory logs incomplete", out)
        self.assertNotIn("Factory logs restored", out)
        out = self.restore()
        self.assertIn("Factory logs restored", out)
        self.assertNotIn("Overwrite not allowed", out)
        self.assertIn("Stop orion and orion-worker first", out)
        self.assertEqual((self.bucket / "a.gz").read_text(), "stored")
        self.assertEqual(self.files(self.bucket), ["a.gz", "b.gz"])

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

    def test_restore_uploads_the_minio_mirror(self):
        self.put(self.backups, "minio_t/orion-audit-logs/x.json")
        self.assertIn("MinIO restore complete", self.restore())
        self.assertEqual(self.files(self.s3), ["orion-audit-logs/x.json"])

    def test_restore_into_a_lost_bucket_without_a_list(self):
        self.put(self.logs, "t/a.gz")
        self.restore()
        self.assertEqual(self.files(self.bucket), ["t/a.gz"])


# Records argv, stdin and any policy file; ATTACH is the error a policy attach reports.
INIT_MC = r"""#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
stdin = sys.stdin.read() if args[:2] == ["alias", "set"] or args[:3] == ["admin", "user", "add"] else ""
policy = open(args[-1]).read() if args[:3] == ["admin", "policy", "create"] else ""
with open(os.environ["CALLS"], "a") as f:
    f.write(repr((args, stdin, policy)) + "\n")
if args[:3] == ["admin", "policy", "attach"] and os.environ.get("ATTACH"):
    sys.exit(os.environ["ATTACH"])
"""

KEYS = {"MINIO_ROOT_USER": "root", "MINIO_ROOT_PASSWORD": "root-secret",
        "FACTORY_LOGS_S3_ACCESS_KEY_ID": "put-id", "FACTORY_LOGS_S3_SECRET_ACCESS_KEY": "put-secret",
        "FACTORY_LOGS_S3_READ_ACCESS_KEY_ID": "get-id", "FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY": "get-secret"}


class Installer(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        (self.tmp / "mc").write_text(INIT_MC)
        (self.tmp / "mc").chmod(0o755)

    def init(self, **env):
        calls = self.tmp / "calls"
        calls.write_text("")
        env = {"PATH": f"{self.tmp}:{os.environ['PATH']}", "TMPDIR": str(self.tmp), "CALLS": str(calls), **env}
        r = subprocess.run(["sh", str(DEPLOY / "minio-init.sh")], env=env, capture_output=True, text=True)
        return r, [ast.literal_eval(line) for line in calls.read_text().splitlines()]

    def test_init_creates_limited_accounts_and_can_run_again(self):
        for attach in ("", "mc: <ERROR> The specified policy change is already in effect."):
            r, calls = self.init(**KEYS, ATTACH=attach)
            self.assertEqual(r.returncode, 0, r.stderr)
            argv = " ".join(" ".join(args) for args, _, _ in calls)
            for secret in ("root-secret", "put-secret", "get-secret"):
                self.assertNotIn(secret, argv + r.stdout + r.stderr)
            for bucket in ("orion-audit-logs", "orion-factory-logs"):
                self.assertIn(f"mb myminio/{bucket} ", argv)
                self.assertIn(f"version enable myminio/{bucket}", argv)
            for verb, names in (("attach", ("put", "get")), ("detach", ("get", "put"))):
                self.assertEqual([args for args, _, _ in calls if args[:3] == ["admin", "policy", verb]],
                                 [["admin", "policy", verb, "myminio", f"orion-factory-logs-{name}", "--user", user]
                                  for name, user in zip(names, ("put-id", "get-id"))])
            self.assertFalse({"rm", "rb", "remove", "suspend"} & set(argv.split()))
            self.assertEqual([i for args, i, _ in calls if args[:3] == ["admin", "user", "add"]],
                             ["put-id\nput-secret\n", "get-id\nget-secret\n"])
            put, get = [p for _, _, p in calls if p]
            self.assertIn('"s3:PutObject","s3:GetObject"', put)
            self.assertNotIn("Put", get)
            for policy in (put, get):
                self.assertNotIn("Delete", policy)
                self.assertNotIn("*\"", policy.replace('/*"', ""))
                self.assertIn("arn:aws:s3:::orion-factory-logs/*", policy)
                self.assertIn('"s3:ListBucket"', policy)
        self.assertNotEqual(self.init(**KEYS, ATTACH="mc: <ERROR> Access Denied.")[0].returncode, 0)

    def test_init_without_keys_or_with_unsafe_ones_adds_no_account(self):
        for env, code, said in (({}, 0, "not configured"),
                                ({**KEYS, "FACTORY_LOGS_S3_ENDPOINT": "https://s3.example.com"}, 0, "another store"),
                                ({**KEYS, "FACTORY_LOGS_S3_READ_ACCESS_KEY_ID": "put-id"}, 1, "must differ"),
                                ({**KEYS, "FACTORY_LOGS_S3_BUCKET": "orion-audit-logs"}, 1, "must not be"),
                                ({**KEYS, "FACTORY_LOGS_S3_BUCKET": "a-b", "AUDIT_EXPORT_S3_BUCKET": "a-b"}, 1, "must not be")):
            r, calls = self.init(**env)
            self.assertEqual(r.returncode, code, r.stderr)
            self.assertIn(said, r.stdout + r.stderr)
            self.assertFalse([args for args, _, _ in calls if args[0] == "admin"])

    def test_bootstrap_generates_each_missing_key_once(self):
        text = (DEPLOY / "bootstrap.sh").read_text()
        block = text[text.index("# ── Factory log accounts"):text.index("# ── Auto-generate Redis")]
        env_file = self.tmp / ".env"
        env_file.write_text("FACTORY_LOGS_S3_ACCESS_KEY_ID=\nFACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY=kept-secret\n")

        def run(**env):
            return subprocess.run(["bash", "-euo", "pipefail", "-c", block], check=True, capture_output=True, text=True,
                                  env={"PATH": os.environ["PATH"], "DEPLOY_DIR": str(self.tmp), **env}).stdout

        before = env_file.read_text()
        run(FACTORY_LOGS_S3_ENDPOINT="https://s3.example.com")
        self.assertEqual(env_file.read_text(), before)
        out = run()
        values = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
        self.assertEqual(len(values), 4)
        self.assertEqual(values["FACTORY_LOGS_S3_ACCESS_KEY_ID"], "orion-logs-put")
        self.assertEqual(values["FACTORY_LOGS_S3_READ_ACCESS_KEY_ID"], "orion-logs-get")
        self.assertEqual(values["FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY"], "kept-secret")
        self.assertRegex(values["FACTORY_LOGS_S3_SECRET_ACCESS_KEY"], "^[0-9a-f]{40}$")
        self.assertNotIn(values["FACTORY_LOGS_S3_SECRET_ACCESS_KEY"], out)
        after = env_file.read_text()
        run()
        self.assertEqual(env_file.read_text(), after)
        # Empty, blank and comment-only values are generated, quoted is set; neither file ends in a newline.
        env_file.write_text('FACTORY_LOGS_S3_ACCESS_KEY_ID=""\nFACTORY_LOGS_S3_SECRET_ACCESS_KEY= \n'
                            "FACTORY_LOGS_S3_READ_ACCESS_KEY_ID=# comment\nFACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY=''")
        self.assertEqual(run().count("Generated"), 4)
        env_file.write_text('FACTORY_LOGS_S3_ACCESS_KEY_ID="abc"\nLAST=abc')
        run()
        self.assertEqual(env_file.read_text().splitlines()[:2], ['FACTORY_LOGS_S3_ACCESS_KEY_ID="abc"', "LAST=abc"])
        self.assertEqual(len(env_file.read_text().splitlines()), 5)

if __name__ == "__main__":
    unittest.main()
