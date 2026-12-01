"""Independent ZIP/manifest/evidence check; synthetic E2E data only."""

import hashlib
import json
import sys
import zipfile
from pathlib import Path

with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.testzip() is None, "ZIP CRC mismatch"
    assert archive.read("manifest.json") == Path(sys.argv[2]).read_bytes()
    manifest = json.loads(archive.read("manifest.json"))
    assert manifest["is_mock"] and manifest["simulated"]
    assert manifest["extraction_variant"] == "validated"
    assert manifest["missing_stages"] == []
    declared = {row["filename"] for row in manifest["files"]}
    assert set(archive.namelist()) == declared | {"manifest.json"}
    for row in manifest["files"]:
        content = archive.read(row["filename"])
        assert len(content) == row["byte_size"], row["filename"]
        assert hashlib.sha256(content).hexdigest() == row["sha256"], row["filename"]
    reviews = [
        json.loads(line) for line in archive.read("reviews.jsonl").decode().splitlines()
    ]
    texts = {row["review_id"]: row["text"] for row in reviews}
    assert len(texts) == 3
    assert any("📱" in text for text in texts.values()), "Emoji source lost"
    evidence_count = 0

    def walk(value):
        global evidence_count
        if isinstance(value, list):
            for child in value:
                walk(child)
        elif isinstance(value, dict):
            if {"quote", "start", "end", "review_id"} <= value.keys():
                original = texts[value["review_id"]].encode("utf-16-le")
                quote = original[value["start"] * 2 : value["end"] * 2].decode(
                    "utf-16-le"
                )
                assert quote == value["quote"], "UTF-16 evidence mismatch"
                evidence_count += 1
            for child in value.values():
                walk(child)

    for filename in ["quadruples.jsonl", "profiles.json", "insights.json"]:
        content = archive.read(filename).decode()
        if filename.endswith("jsonl"):
            walk([json.loads(line) for line in content.splitlines()])
        else:
            walk(json.loads(content))
    assert evidence_count >= 12
    assert "annotations" in manifest["excluded"]
    print(
        json.dumps(
            {
                "files": len(archive.namelist()),
                "reviews": len(texts),
                "utf16_spans": evidence_count,
                "crc_sha256_verified": True,
            }
        )
    )
