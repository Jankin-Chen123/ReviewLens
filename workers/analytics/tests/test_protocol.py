import json
import subprocess
import sys

from reviewlens_analytics.__main__ import utf16_length


def test_utf16_emoji():
    assert utf16_length("手机📱") == 4


def test_invalid_operation_exits_nonzero_without_echoing_input():
    result = subprocess.run(
        [sys.executable, "-m", "reviewlens_analytics"],
        input=json.dumps({"operation": "secret"}),
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert json.loads(result.stdout)["error"]["code"] == "INVALID_WORKER_INPUT"
    assert "secret" not in result.stdout
