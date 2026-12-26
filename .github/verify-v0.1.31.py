from pathlib import Path
import hashlib
import json
import re
import shutil
import struct
import sys
import zipfile

root = Path(sys.argv[1]).resolve()
upload = root / "upload"
upload.mkdir(exist_ok=True)

expected = {
    "windows": {"windows-x64.exe", "windows-x64.zip"},
    "macos": {"macos-arm64.dmg", "macos-arm64.zip", "macos-x64.dmg", "macos-x64.zip"},
}
checked = []
for platform, expected_suffixes in expected.items():
    if len(sys.argv) > 2 and platform not in sys.argv[2:]: continue
    folder = root / f"doubao-desktop-studio-{platform}"
    manifests = list(folder.rglob("SHA256SUMS.txt"))
    if len(manifests) != 1:
        raise ValueError(f"{platform}: expected one checksum manifest")
    directory = manifests[0].parent
    found = set()
    for line in manifests[0].read_text(encoding="utf-8-sig").splitlines():
        digest, name = line.split("  ", 1)
        match = re.fullmatch(r"Doubao[ .]Desktop[ .]Studio-0\.1\.31-(.+)", name)
        if not match or match[1] not in expected_suffixes or match[1] in found:
            raise ValueError(f"Unexpected artifact: {name}")
        src = directory / name
        with src.open("rb") as artifact:
            actual = hashlib.file_digest(artifact, "sha256").hexdigest()
        if actual.upper() != digest.upper():
            raise ValueError(f"Build checksum mismatch: {name}")
        if src.suffix == ".zip":
            with zipfile.ZipFile(src) as bundle:
                app_archives = [item for item in bundle.namelist() if ("/" + item.lower()).endswith("/resources/app.asar")]
                if len(app_archives) != 1:
                    raise ValueError(f"Expected one Electron archive: {name}")
                with bundle.open(app_archives[0]) as app:
                    signature, header_size, _, json_size = struct.unpack("<IIII", app.read(16))
                    if signature != 4 or json_size > 10_000_000:
                        raise ValueError(f"Invalid Electron archive header: {name}")
                    header = json.loads(app.read(json_size))["files"]
                    app.seek(8 + header_size + int(header["package.json"]["offset"]))
                    package = json.loads(app.read(header["package.json"]["size"]))
                main_files = header["dist-electron"]["files"]["electron"]["files"]
                if "bridge.js" in main_files or "creation-tabs.js" not in main_files or package["version"] != "0.1.31":
                    raise ValueError(f"Unexpected Electron build contents: {name}")
        dest = upload / name.replace(" ", ".")
        shutil.copyfile(src, dest)
        checked.append((dest.name, actual))
        found.add(match[1])
        print(f"Verified {dest.name}")
    if found != expected_suffixes:
        raise ValueError(f"Missing artifacts for {platform}: {expected_suffixes - found}")

(upload / "SHA256SUMS.txt").write_text(
    "".join(f"{digest.upper()}  {name}\n" for name, digest in sorted(checked)), encoding="utf-8"
)
