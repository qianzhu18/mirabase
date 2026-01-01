#!/usr/bin/env python3
"""Regenerate synthetic fixtures with soffice on PATH; never reads user documents."""

import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import zipfile


HERE = Path(__file__).resolve().parent
SOFFICE = shutil.which("soffice")
if SOFFICE is None:
    raise SystemExit("Fixture generation requires soffice on PATH (LibreOffice Writer/Calc/Impress).")

NAMESPACES = (
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
    'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" '
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" '
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
    'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"'
)
SOURCES = [
    ("writer", "odt", "text", "docx", "Office Open XML Text",
     '<office:text><text:p>Mirabase legacy writer fixture</text:p>'
     '<text:p>Conversion preserves original bytes.</text:p></office:text>',
     [("doc", "MS Word 97"), ("rtf", "Rich Text Format"), ("odt", "writer8")]),
    ("calc", "ods", "spreadsheet", "xlsx", "Calc MS Excel 2007 XML",
     '<office:spreadsheet><table:table table:name="Sample"><table:table-row>'
     '<table:table-cell office:value-type="string"><text:p>Mirabase legacy calc fixture</text:p>'
     '</table:table-cell></table:table-row></table:table></office:spreadsheet>',
     [("xls", "MS Excel 97"), ("ods", "calc8")]),
    ("impress", "odp", "presentation", "pptx", "Impress MS PowerPoint 2007 XML",
     '<office:presentation><draw:page draw:name="Slide 1" draw:master-page-name="Default">'
     '<draw:frame svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="5cm">'
     '<draw:text-box><text:p>Mirabase legacy impress fixture</text:p></draw:text-box>'
     '</draw:frame></draw:page></office:presentation>',
     [("ppt", "MS PowerPoint 97"), ("odp", "impress8")]),
]


def compact_ppt_metadata(path):
    """Repack generated CFB v3 without its ~440 KiB preview-only property set.

    LibreOffice's PPT exporter ignores GenerateThumbnail for OLE properties.
    Preserve every content stream verbatim; replace optional SummaryInformation
    with a valid empty property set. This is fixture preparation, not production.
    """
    data = path.read_bytes()
    sector = 512
    end, free, fat_marker = 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFD
    if data[:8] != bytes.fromhex("d0cf11e0a1b11ae1") or struct.unpack_from("<H", data, 30)[0] != 9:
        raise ValueError("Fixture compaction requires CFB v3 / 512-byte sectors")
    fat_ids = struct.unpack_from("<109I", data, 76)
    fat = []
    for index in fat_ids:
        if index < fat_marker:
            fat.extend(struct.unpack("<128I", data[(index + 1) * sector:(index + 2) * sector]))

    def chain(index, table, source, size, base=0):
        result = bytearray()
        while index < fat_marker:
            result.extend(source[base + index * size:base + (index + 1) * size])
            index = table[index]
        return result

    directory = chain(struct.unpack_from("<I", data, 48)[0], fat, data, sector, sector)
    root_start, root_size = struct.unpack_from("<IQ", directory, 116)
    mini_stream = chain(root_start, fat, data, sector, sector)[:root_size]
    mini_fat_bytes = chain(struct.unpack_from("<I", data, 60)[0], fat, data, sector, sector)
    mini_fat = struct.unpack(f"<{len(mini_fat_bytes) // 4}I", mini_fat_bytes)
    streams = []
    for offset in range(128, len(directory), 128):
        if directory[offset + 66] != 2:
            continue
        start, size = struct.unpack_from("<IQ", directory, offset + 116)
        name_size = struct.unpack_from("<H", directory, offset + 64)[0]
        name = directory[offset:offset + name_size - 2].decode("utf-16le")
        value = chain(start, mini_fat, mini_stream, 64)[:size] if size < 4096 else chain(start, fat, data, sector, sector)[:size]
        if name == "\x05SummaryInformation":
            # Header + one empty section, FMTID_SummaryInformation in little endian.
            value = (struct.pack("<HHI", 0xFFFE, 0, 0) + bytes(16) + struct.pack("<I", 1)
                     + bytes.fromhex("e0859ff2f94f6810ab9108002b27b3d9")
                     + struct.pack("<III", 48, 8, 0))
        streams.append((offset, value))

    chunks, links = [], []

    def allocate(value):
        if not value:
            return end
        start = len(chunks)
        for index in range(0, len(value), sector):
            chunks.append(bytes(value[index:index + sector]).ljust(sector, b"\0"))
            links.append(len(chunks))
        links[-1] = end
        return start

    new_mini, new_mini_fat = bytearray(), []
    for offset, value in streams:
        if 0 < len(value) < 4096:
            start = len(new_mini_fat)
            for index in range(0, len(value), 64):
                new_mini.extend(bytes(value[index:index + 64]).ljust(64, b"\0"))
                new_mini_fat.append(len(new_mini_fat) + 1)
            new_mini_fat[-1] = end
        else:
            start = allocate(value)
        struct.pack_into("<IQ", directory, offset + 116, start, len(value))
    struct.pack_into("<IQ", directory, 116, allocate(new_mini), len(new_mini))
    mini_fat_count = (len(new_mini_fat) * 4 + 511) // 512
    new_mini_fat.extend([free] * (mini_fat_count * 128 - len(new_mini_fat)))
    mini_fat_start = allocate(struct.pack(f"<{len(new_mini_fat)}I", *new_mini_fat))
    directory_start = allocate(directory)
    fat_count = (len(chunks) + 126) // 127
    fat_start = len(chunks)
    links.extend([fat_marker] * fat_count)
    links.extend([free] * (fat_count * 128 - len(links)))
    header = bytearray(data[:512])
    struct.pack_into("<III", header, 40, 0, fat_count, directory_start)
    struct.pack_into("<IIII", header, 60, mini_fat_start, mini_fat_count, end, 0)
    struct.pack_into("<109I", header, 76, *range(fat_start, fat_start + fat_count), *([free] * (109 - fat_count)))
    path.write_bytes(header + b"".join(chunks) + struct.pack(f"<{len(links)}I", *links))


def seed_odf(path, kind, body):
    mime = "application/vnd.oasis.opendocument." + kind
    content = ('<?xml version="1.0" encoding="UTF-8"?>'
               f'<office:document-content {NAMESPACES} office:version="1.2">'
               f'<office:body>{body}</office:body></office:document-content>')
    styles = ('<?xml version="1.0" encoding="UTF-8"?>'
              f'<office:document-styles {NAMESPACES} office:version="1.2">'
              '<office:automatic-styles><style:page-layout style:name="PM">'
              '<style:page-layout-properties fo:page-width="28cm" fo:page-height="21cm"/>'
              '</style:page-layout></office:automatic-styles><office:master-styles>'
              '<style:master-page style:name="Default" style:page-layout-name="PM"/>'
              '</office:master-styles></office:document-styles>')
    manifest = ('<?xml version="1.0" encoding="UTF-8"?>'
                '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" '
                f'manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="{mime}"/>'
                '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
                '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'
                '</manifest:manifest>')
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("mimetype", mime, compress_type=zipfile.ZIP_STORED)
        archive.writestr("content.xml", content)
        archive.writestr("styles.xml", styles)
        archive.writestr("META-INF/manifest.xml", manifest)


with tempfile.TemporaryDirectory(prefix="mirabase-office-fixtures-") as temporary:
    work = Path(temporary)
    seeds = work / "seeds"
    modern = work / "modern"
    outputs = work / "outputs"
    for folder in [seeds, modern, outputs]:
        folder.mkdir()

    def convert(source, extension, filter_name, destination):
        profile = work / ("profile-" + source.stem + "-" + extension)
        user = profile / "user"
        user.mkdir(parents=True)
        # PowerPoint's OLE thumbnail otherwise adds ~440 KiB to a one-line fixture.
        (user / "registrymodifications.xcu").write_text(
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
            '<item oor:path="/org.openoffice.Office.Common/Save/Document">'
            '<prop oor:name="GenerateThumbnail" oor:op="fuse"><value>false</value></prop>'
            '</item></oor:items>', encoding="utf-8")
        # Synthetic content only. Fresh profiles also avoid attaching to a user's GUI session.
        completed = subprocess.run(
            [SOFFICE, "-env:UserInstallation=" + profile.as_uri(), "--headless",
             "--nologo", "--nodefault", "--norestore", "--convert-to",
             extension + ":" + filter_name, "--outdir", str(destination), str(source)],
            timeout=90, capture_output=True, text=True,
            env={**os.environ, "SAL_USE_VCLPLUGIN": "svp"},
        )
        target = destination / (source.stem + "." + extension)
        if completed.returncode != 0 or not target.is_file():
            raise RuntimeError("Conversion produced no output: " + completed.stdout + completed.stderr)
        return target

    for name, seed_ext, kind, modern_ext, modern_filter, body, targets in SOURCES:
        seed = seeds / (name + "." + seed_ext)
        seed_odf(seed, kind, body)
        source = convert(seed, modern_ext, modern_filter, modern)
        for extension, filter_name in targets:
            fixture = convert(source, extension, filter_name, outputs)
            if extension == "ppt":
                compact_ppt_metadata(fixture)
            shutil.copyfile(fixture, HERE / fixture.name)
            print(f"{fixture.name}: {fixture.stat().st_size} bytes")
