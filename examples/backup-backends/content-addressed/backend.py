"""Small protocol fixture: immutable file blobs shared by independent snapshots."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import time
import uuid

repository = Path(os.environ.get("RUNTIPI_REPOSITORY", "/repository"))
snapshots = repository / "snapshots"
blobs = repository / "blobs"


def listing():
    return sorted(
        [json.loads(file.read_text())["backup"] for file in snapshots.glob("*.json")],
        key=lambda entry: (entry["date"], entry["id"]),
        reverse=True,
    )


def snapshot_path(identifier):
    if not identifier or any(char not in "0123456789abcdef" for char in identifier):
        raise ValueError("Invalid snapshot identifier")
    return snapshots / f"{identifier}.json"


def create():
    if os.environ.get("FAIL_CREATE") == "true":
        raise RuntimeError("Injected backend failure")
    snapshots.mkdir(parents=True, exist_ok=True)
    blobs.mkdir(exist_ok=True)
    source = Path(os.environ.get("RUNTIPI_SNAPSHOT", "/snapshot"))
    entries = []
    for parent, directories, files in os.walk(source, followlinks=False):
        for name in sorted(directories + files):
            file = Path(parent) / name
            info = file.lstat()
            entry = {"path": str(file.relative_to(source)), "mode": stat.S_IMODE(info.st_mode),
                     "uid": info.st_uid, "gid": info.st_gid, "mtime": info.st_mtime_ns}
            if file.is_symlink():
                entry.update(type="link", target=os.readlink(file))
            elif file.is_dir():
                entry.update(type="directory")
            elif file.is_file():
                digest = hashlib.sha256(file.read_bytes()).hexdigest()
                destination = blobs / digest
                if not destination.exists():
                    temporary = blobs / f".{uuid.uuid4().hex}"
                    shutil.copyfile(file, temporary)
                    os.replace(temporary, destination)
                entry.update(type="file", blob=digest)
            else:
                raise ValueError("Unsupported file type")
            entries.append(entry)
    backup = {"id": uuid.uuid4().hex, "date": time.time_ns() // 1_000_000, "size": None}
    destination = snapshot_path(backup["id"])
    temporary = snapshots / f".{backup['id']}"
    temporary.write_text(json.dumps({"backup": backup, "entries": entries}))
    os.replace(temporary, destination)
    print(json.dumps(backup))


def restore():
    snapshot = json.loads(snapshot_path(os.environ["RUNTIPI_BACKUP_ID"]).read_text())
    destination = Path(os.environ.get("RUNTIPI_RESTORE", "/restore"))
    for entry in snapshot["entries"]:
        relative = Path(entry["path"])
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("Invalid path")
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if entry["type"] == "directory":
            target.mkdir(exist_ok=True)
        elif entry["type"] == "link":
            target.symlink_to(entry["target"])
        else:
            # Copy each file independently; restored files must not be hard-linked.
            shutil.copyfile(blobs / entry["blob"], target)
    for entry in reversed(snapshot["entries"]):
        target = destination / entry["path"]
        os.chown(target, entry["uid"], entry["gid"], follow_symlinks=False)
        if entry["type"] != "link":
            target.chmod(entry["mode"])
            os.utime(target, ns=(entry["mtime"], entry["mtime"]))


operation = sys.argv[1]
if operation == "create":
    create()
elif operation == "list":
    print(json.dumps(listing()))
elif operation == "restore":
    restore()
elif operation == "delete":
    snapshot_path(os.environ["RUNTIPI_BACKUP_ID"]).unlink(missing_ok=True)
elif operation == "prune":
    count = int(os.environ["RUNTIPI_MAX_BACKUPS"])
    if count > 0:
        for entry in listing()[count:]:
            snapshot_path(entry["id"]).unlink()
        referenced = {entry["blob"] for file in snapshots.glob("*.json")
                      for entry in json.loads(file.read_text())["entries"] if entry["type"] == "file"}
        for blob in blobs.iterdir():
            if blob.name not in referenced:
                blob.unlink()
else:
    raise ValueError("Unknown operation")
