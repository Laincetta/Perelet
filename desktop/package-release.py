"""Create portable downloads from a clean Windows build and the offline page."""
import hashlib
import json
import re
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
version = json.loads((root / "desktop/package.json").read_text("utf-8"))["version"]
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise ValueError("Invalid version")
dist = root / "dist"
windows = dist / f"Perelet-{version}-win-x64"
required = ["Perelet.exe", "Perelet.html", "resources/app/main.cjs", "resources/tools/contactdesk-android.apk"]
if not all((windows / f).is_file() for f in required):
    raise ValueError("Run desktop/build.ps1 first")
if (windows / "Perelet.html").read_bytes() != (root / "Perelet.html").read_bytes():
    raise ValueError("Rebuild the desktop application with the current offline page")


def pack(name, base, files):
    output = dist / name
    with zipfile.ZipFile(output, "w") as archive:
        for file in sorted(files, key=lambda p: p.as_posix()):
            relative = file.relative_to(base).as_posix()
            if not file.resolve().is_relative_to(base.resolve()) or file.is_symlink():
                raise ValueError("Invalid archive entry")
            if file.suffix.lower() in {".vcf", ".vcard", ".session", ".log", ".pfx", ".jks", ".db", ".csv", ".pem", ".key"}:
                raise ValueError("Unexpected local data")
            if file.suffix.lower() == ".json" and file.name not in {"package.json", "vk_swiftshader_icd.json"}:
                raise ValueError("Unexpected JSON")
            entry = zipfile.ZipInfo(relative)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            payload = file.read_bytes()
            if "telegram-runtime" not in file.parts and file.name != "LICENSES.chromium.html" and file.suffix in {
                ".py", ".md", ".cjs", ".mjs", ".html", ".css", ".swift", ".pbxproj", ".txt", ".json"
            }:
                payload = payload.replace(b"\r\n", b"\n")
            archive.writestr(entry, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
    with zipfile.ZipFile(output) as archive:
        if archive.testzip() is not None:
            raise ValueError("Corrupt archive")
    with output.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() + "  " + name


manifest = [
    pack(windows.name + ".zip", dist, (p for p in windows.rglob("*") if p.is_file())),
    pack(f"Perelet-{version}-web.zip", root, [root / f for f in ("Perelet.html", "Инструкция.md", "telegram_export.py")]),
]
(dist / "SHA256SUMS.txt").write_text("\n".join(manifest) + "\n", encoding="ascii", newline="\n")
print(*manifest, sep="\n")
