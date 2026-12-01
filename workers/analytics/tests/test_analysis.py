"""Synthetic vectors check computation; these are not extraction accuracy scores."""

import hashlib
import json
import subprocess
import sys

import numpy as np
import pytest
from pydantic import ValidationError

from reviewlens_analytics.analysis import (
    AnalyticsError,
    AnalyticsInput,
    AnalyticsParameters,
    analyze,
    normalized_matrix,
)


def data(vectors):
    return AnalyticsInput.model_validate(
        {
            "schema_version": "1.0.0",
            "run_id": "synthetic-run",
            "embedding_batch_ids": ["synthetic-vectors"],
            "quadruple_ids": [f"手机📱-{index}" for index in range(len(vectors))],
            "dimension": len(vectors[0]) if vectors else 0,
            "vectors": vectors,
        }
    )


def separated_vectors():
    generator = np.random.default_rng(42)
    first = np.array([1.0, 0.0, 0.0, 0.0]) + generator.normal(0, 0.01, (12, 4))
    second = np.array([0.0, 1.0, 0.0, 0.0]) + generator.normal(0, 0.01, (12, 4))
    return np.concatenate([first, second]).tolist()


@pytest.mark.parametrize("vectors", [[], [[1.0, 2.0]], [[1.0, 2.0]] * 9])
def test_small_inputs_preserve_every_id_without_inventing_noise_or_scores(vectors):
    source = data(vectors)
    result = analyze(source, AnalyticsParameters())
    assert result["clustering_status"] == "skipped"
    assert result["metrics"]["silhouette"] is None
    assert result["metrics"]["noise_rate"] is None
    assert [point["quadruple_id"] for point in result["points"]] == source.quadruple_ids
    assert all(point["cluster_label"] is None for point in result["points"])
    assert all(not point["is_noise"] for point in result["points"])


def test_high_dimension_hdbscan_and_pca_are_repeatable_without_changing_input_order():
    source = data(separated_vectors())
    first = analyze(source, AnalyticsParameters())
    second = analyze(source, AnalyticsParameters())
    assert first == second
    assert first["metrics"]["cluster_count"] == 2
    assert first["metrics"]["silhouette"] > 0.9
    assert first["clustering_space"] == "normalized_high_dimension"
    assert first["input_dimension"] == 4
    assert first["projection"]["explained_variance_ratio"][0] > 0.9
    np.testing.assert_allclose(np.linalg.norm(normalized_matrix(source), axis=1), 1.0)


def test_all_noise_is_not_reported_as_a_cluster_or_zero_quality():
    result = analyze(
        data(separated_vectors()), AnalyticsParameters(min_cluster_size=30)
    )
    assert result["metrics"]["cluster_count"] == 0
    assert result["metrics"]["noise_rate"] == 1.0
    assert result["metrics"]["silhouette"] is None
    assert all(point["cluster_label"] == -1 for point in result["points"])
    assert "ALL_NOISE" in result["warnings"]


def test_explicit_kmeans_single_cluster_and_identical_vectors_keep_null_metrics():
    single = analyze(
        data(separated_vectors()), AnalyticsParameters(algorithm="kmeans", k=1)
    )
    assert single["metrics"]["cluster_count"] == 1
    assert single["metrics"]["silhouette"] is None
    identical = analyze(data([[1.0, 2.0]] * 12), AnalyticsParameters())
    assert len(identical["points"]) == 12
    assert identical["projection"]["explained_variance_ratio"] is None
    assert all(point["x"] == point["y"] == 0.0 for point in identical["points"])
    with pytest.raises(AnalyticsError, match="K_EXCEEDS_DISTINCT_VECTOR_COUNT"):
        analyze(data([[1.0, 2.0]] * 12), AnalyticsParameters(algorithm="kmeans"))


@pytest.mark.parametrize(
    "vectors", [[[0.0, 0.0]], [[float("nan"), 1.0]], [[1.0], [1.0, 2.0]]]
)
def test_invalid_vectors_are_rejected(vectors):
    with pytest.raises(ValidationError):
        data(vectors)


def test_extreme_finite_values_normalize_without_overflow():
    np.testing.assert_allclose(
        np.linalg.norm(normalized_matrix(data([[1e308, 1e308]])), axis=1), 1.0
    )


def test_file_protocol_validates_hash_and_writes_hashed_unicode_artifact(tmp_path):
    directory = tmp_path / "中文📱"
    directory.mkdir()
    source = directory / "input.json"
    source.write_text(data(separated_vectors()).model_dump_json(), encoding="utf8")
    request = {
        "schema_version": "1.0.0",
        "job_id": "offline-artifact-test",
        "operation": "analyze",
        "input": {
            "path": str(source),
            "sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
        },
        "output_dir": str(directory / "output"),
        "parameters": AnalyticsParameters().model_dump(),
    }
    process = subprocess.run(
        [sys.executable, "-m", "reviewlens_analytics"],
        input=json.dumps(request).encode(),
        capture_output=True,
        check=False,
    )
    assert process.returncode == 0
    result = json.loads(process.stdout)
    output = directory / "output/analytics-result.json"
    assert (
        result["artifact"]["sha256"] == hashlib.sha256(output.read_bytes()).hexdigest()
    )
    assert len(json.loads(output.read_bytes())["points"]) == 24
    request["input"]["sha256"] = "0" * 64
    failed = subprocess.run(
        [sys.executable, "-m", "reviewlens_analytics"],
        input=json.dumps(request).encode(),
        capture_output=True,
        check=False,
    )
    assert failed.returncode != 0
    assert json.loads(failed.stdout)["error"]["code"] == "INPUT_ARTIFACT_HASH_MISMATCH"
