import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[2]
NOTICES = "THIRD-PARTY-NOTICES.txt"


def build(name: str, destination: Path) -> Path:
    if not re.fullmatch(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*", name):
        raise ValueError("Provide a plugin directory name in PLUGIN")
    example = name == "issue-panel"
    directory = ROOT / ("examples/plugins/issue-panel" if example else f"plugins/{name}/taskcup")
    if not (directory / "manifest.json").is_file():
        raise ValueError(f"{name} has no Taskcup manifest")
    remote_origin = os.environ.get("PLUGIN_REMOTE_ORIGIN")
    manifest = None
    if remote_origin:
        origin = urlsplit(remote_origin)
        if origin.scheme not in ("https", "http") or not origin.hostname or origin.username or origin.password or (
            origin.path not in ("", "/") or origin.query or origin.fragment
        ):
            raise ValueError("PLUGIN_REMOTE_ORIGIN must be an HTTP(S) origin")
        settings = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        if settings["kind"] != "remote":
            raise ValueError("PLUGIN_REMOTE_ORIGIN applies to remote plugins")
        settings["baseUrl"] = remote_origin
        manifest = (json.dumps(settings, ensure_ascii=False, indent=2) + "\n").encode()
    destination.mkdir(parents=True, exist_ok=True)
    output = destination / ("panel.zip" if example else f"{name}.zip")
    mit = (ROOT / "examples/LICENSE").read_bytes()
    files = {"LICENSE.txt": mit if example else (ROOT / "LICENSE").read_bytes()}
    if not example:
        files["LICENSE-MIT.txt"] = mit
    notices = "Third-party notices\n\nNo third-party packages are bundled in this archive.\n"
    if not example:
        notices += "\nLICENSE-MIT.txt applies to the Taskcup SDK and examples. This plugin uses LICENSE.txt.\n"
    files[NOTICES] = notices.encode()
    entries = [directory / filename for filename in ("index.html", "panel.css", "panel.js")] if example else directory.rglob("*")
    for entry in entries:
        if entry.is_symlink():
            raise ValueError(f"Symlinks are not supported: {entry.name}")
        if not entry.is_file():
            continue
        path = entry.relative_to(directory).as_posix()
        if path in files:
            raise ValueError(f"Archive entry conflicts with a generated notice: {path}")
        files[path] = manifest if manifest is not None and path == "manifest.json" else entry
    with tempfile.NamedTemporaryFile(dir=destination, delete=False) as temporary:
        try:
            with ZipFile(temporary, "w") as archive:
                for path, content in sorted(files.items()):
                    record = ZipInfo(path)
                    record.create_system = 3
                    record.external_attr = 0o100644 << 16
                    archive.writestr(record, content.read_bytes() if isinstance(content, Path) else content,
                                     compress_type=ZIP_DEFLATED)
            temporary.flush()
            os.chmod(temporary.name, 0o644)
            os.replace(temporary.name, output)
        finally:
            Path(temporary.name).unlink(missing_ok=True)
    return output


if __name__ == "__main__":
    try:
        archive = build(os.environ.get("PLUGIN", ""), Path(os.environ["PLUGIN_OUTPUT"]))
        print(f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive}")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
