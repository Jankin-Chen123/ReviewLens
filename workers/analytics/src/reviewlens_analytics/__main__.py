"""One JSON request on stdin, one JSON response on stdout."""

import json
import sys
from typing import Literal

from pydantic import BaseModel, ConfigDict, ValidationError

from reviewlens_analytics.analysis import AnalyticsError
from reviewlens_analytics.file_job import AnalyzeRequest, analyze_file


class PingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["1.0.0"]
    job_id: str
    operation: Literal["ping"]
    text: str


def utf16_length(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def main() -> int:
    try:
        content = sys.stdin.buffer.read(1024 * 1024 + 1)
        if len(content) > 1024 * 1024:
            raise AnalyticsError("WORKER_REQUEST_TOO_LARGE")
        payload = json.loads(content)
        if payload.get("operation") in ("analyze", "project_space"):
            response = analyze_file(AnalyzeRequest.model_validate(payload))
        else:
            request = PingRequest.model_validate(payload)
            response = {
                "schema_version": "1.0.0",
                "job_id": request.job_id,
                "status": "succeeded",
                "result": {
                    "text": request.text,
                    "utf16_length": utf16_length(request.text),
                },
                "warnings": [],
            }
        code = 0
    except (ValidationError, json.JSONDecodeError, AttributeError):
        response = {
            "status": "failed",
            "error": {"code": "INVALID_WORKER_INPUT", "message": "Invalid request"},
        }
        code = 1
    except AnalyticsError as error:
        response = {"status": "failed", "error": {"code": str(error)}}
        code = 1
    except (OSError, ValueError, ArithmeticError):
        response = {"status": "failed", "error": {"code": "ANALYTICS_FAILED"}}
        code = 1
    sys.stdout.buffer.write((json.dumps(response, ensure_ascii=False) + "\n").encode())
    return code


if __name__ == "__main__":
    raise SystemExit(main())
