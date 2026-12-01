"""File artifacts use verified hashes and fixed output names."""

import hashlib
import json
import os
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from reviewlens_analytics.analysis import (
    AnalyticsError,
    AnalyticsInput,
    AnalyticsParameters,
    analyze,
)
from reviewlens_analytics.opinion_space import project_space


class ArtifactInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: str
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class AnalyzeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["1.0.0"]
    job_id: str = Field(min_length=1)
    operation: Literal["analyze", "project_space"]
    input: ArtifactInput
    output_dir: str
    parameters: AnalyticsParameters = AnalyticsParameters()


def analyze_file(request: AnalyzeRequest) -> dict:
    source = Path(request.input.path)
    output = Path(request.output_dir)
    if not source.is_absolute() or not output.is_absolute():
        raise AnalyticsError("ABSOLUTE_ARTIFACT_PATH_REQUIRED")
    if source.stat().st_size > 256 * 1024 * 1024:
        raise AnalyticsError("INPUT_ARTIFACT_TOO_LARGE")
    content = source.read_bytes()
    if hashlib.sha256(content).hexdigest() != request.input.sha256:
        raise AnalyticsError("INPUT_ARTIFACT_HASH_MISMATCH")
    data = AnalyticsInput.model_validate_json(content)
    result = (
        project_space(data)
        if request.operation == "project_space"
        else analyze(data, request.parameters)
    )
    output.mkdir(parents=True, exist_ok=True)
    filename = (
        "space-result.json"
        if request.operation == "project_space"
        else "analytics-result.json"
    )
    destination = output / filename
    temporary = output / (filename + ".tmp")
    encoded = (json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n").encode()
    temporary.write_bytes(encoded)
    os.replace(temporary, destination)
    return {
        "schema_version": "1.0.0",
        "job_id": request.job_id,
        "status": "succeeded",
        "artifact": {
            "path": str(destination),
            "sha256": hashlib.sha256(encoded).hexdigest(),
        },
        "summary": result.get("metrics", {}),
        "warnings": result.get("warnings", []),
    }
