"""Display coordinates from the saved high-dimensional input."""

import numpy as np
from sklearn.decomposition import PCA

from reviewlens_analytics.analysis import (
    AnalyticsError,
    AnalyticsInput,
    normalized_matrix,
)


def project_space(data: AnalyticsInput) -> dict:
    matrix = normalized_matrix(data)
    count, dimension = matrix.shape
    coordinates = np.zeros((count, 3), dtype=np.float64)
    if count > 1 and not np.all(matrix == matrix[0]):
        components = min(3, count, dimension)
        coordinates[:, :components] = PCA(
            n_components=components, svd_solver="full", random_state=42
        ).fit_transform(matrix)
        # Rank-deficient inputs remain a line or plane, without display jitter.
        coordinates[np.abs(coordinates) < 1e-12] = 0.0
    if not np.isfinite(coordinates).all():
        raise AnalyticsError("NONFINITE_PROJECTION")
    return {
        "version": "pca-3d-v1",
        "points": [
            {
                "quadruple_id": item,
                "x": float(row[0]),
                "y": float(row[1]),
                "z": float(row[2]),
            }
            for item, row in zip(data.quadruple_ids, coordinates, strict=True)
        ],
    }
