import numpy as np
import pytest

from reviewlens_analytics.analysis import AnalyticsInput
from reviewlens_analytics.opinion_space import project_space


def source(vectors):
    return AnalyticsInput.model_validate(
        {
            "schema_version": "1.0.0",
            "run_id": "synthetic-space",
            "embedding_batch_ids": [],
            "quadruple_ids": [str(i) for i in range(len(vectors))],
            "dimension": len(vectors[0]) if vectors else 0,
            "vectors": vectors,
        }
    )


@pytest.mark.parametrize("vectors", [[], [[1, 2, 3]], [[1, 2]] * 4])
def test_degenerate_space_preserves_points_at_origin(vectors):
    result = project_space(source(vectors))
    assert [p["quadruple_id"] for p in result["points"]] == [
        str(i) for i in range(len(vectors))
    ]
    assert all(p["x"] == p["y"] == p["z"] == 0 for p in result["points"])


def test_space_preserves_distance_and_rank_without_random_depth():
    data = source([[1, 0], [0, 1], [-1, 0], [1, 0]])
    first = project_space(data)
    assert first == project_space(data)
    points = first["points"]
    assert all(p["z"] == 0 for p in points)
    np.testing.assert_allclose(points[0]["x"], points[3]["x"], atol=1e-12)
    coordinates = np.array([[p["x"], p["y"], p["z"]] for p in points])
    np.testing.assert_allclose(
        np.linalg.norm(coordinates[0] - coordinates[1]), np.sqrt(2)
    )


def test_full_rank_space_has_three_axes():
    result = project_space(
        source([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
    )
    assert any(p["z"] != 0 for p in result["points"])
