"""Deterministic high-dimensional clustering and display-only PCA."""

from typing import Literal

import numpy as np
import sklearn
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator
from sklearn.cluster import HDBSCAN, KMeans
from sklearn.decomposition import PCA
from sklearn.metrics import silhouette_score


class AnalyticsParameters(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    algorithm: Literal["hdbscan", "kmeans"] = "hdbscan"
    min_cluster_size: int = Field(default=5, ge=2)
    min_samples: int = Field(default=3, ge=1)
    k: int = Field(default=2, ge=1)
    seed: Literal[42] = 42
    minimum_samples: Literal[10] = 10
    silhouette_max_samples: Literal[2000] = 2000


class AnalyticsInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["1.0.0"]
    run_id: str = Field(min_length=1)
    embedding_batch_ids: list[str]
    quadruple_ids: list[str]
    dimension: int = Field(ge=0)
    vectors: list[list[FiniteFloat]]

    @model_validator(mode="after")
    def validate_vectors(self):
        if len(self.quadruple_ids) != len(self.vectors):
            raise ValueError("VECTOR_COUNT_MISMATCH")
        if len(set(self.quadruple_ids)) != len(self.quadruple_ids):
            raise ValueError("DUPLICATE_QUADRUPLE_ID")
        if any(not item for item in self.quadruple_ids):
            raise ValueError("EMPTY_QUADRUPLE_ID")
        for vector in self.vectors:
            if len(vector) != self.dimension or not any(vector):
                raise ValueError("INVALID_VECTOR")
        return self


class AnalyticsError(Exception):
    """Only enumerated errors cross the process boundary."""


def normalized_matrix(data: AnalyticsInput) -> np.ndarray:
    if not data.vectors:
        return np.empty((0, data.dimension), dtype=np.float64)
    matrix = np.asarray(data.vectors, dtype=np.float64)
    # Scale before norm to prevent overflow for otherwise finite input vectors.
    scaled = matrix / np.max(np.abs(matrix), axis=1, keepdims=True)
    return scaled / np.linalg.norm(scaled, axis=1, keepdims=True)


def project(matrix: np.ndarray) -> tuple[np.ndarray, list[float] | None, str | None]:
    count, dimension = matrix.shape
    coordinates = np.zeros((count, 2), dtype=np.float64)
    if count < 2:
        return coordinates, None, "TOO_FEW_SAMPLES"
    if np.all(matrix == matrix[0]):
        return coordinates, None, "IDENTICAL_NORMALIZED_VECTORS"
    components = min(2, count, dimension)
    pca = PCA(n_components=components, svd_solver="full", random_state=42)
    coordinates[:, :components] = pca.fit_transform(matrix)
    variance = pca.explained_variance_ratio_.tolist()
    variance += [0.0] * (2 - components)
    if not np.isfinite(coordinates).all() or not np.isfinite(variance).all():
        raise AnalyticsError("NONFINITE_PROJECTION")
    return coordinates, variance, None


def analyze(data: AnalyticsInput, parameters: AnalyticsParameters) -> dict:
    matrix = normalized_matrix(data)
    count = len(matrix)
    warnings = []
    labels = None
    skipped_reason = None
    if count < parameters.minimum_samples:
        skipped_reason = "FEWER_THAN_10_OPINIONS"
        warnings.append(skipped_reason)
    elif parameters.algorithm == "hdbscan":
        if parameters.min_samples > count:
            raise AnalyticsError("MIN_SAMPLES_EXCEEDS_SAMPLE_COUNT")
        labels = HDBSCAN(
            min_cluster_size=parameters.min_cluster_size,
            min_samples=parameters.min_samples,
            metric="euclidean",
            n_jobs=1,
            copy=True,
        ).fit_predict(matrix)
    else:
        if parameters.k > count:
            raise AnalyticsError("K_EXCEEDS_SAMPLE_COUNT")
        if len(np.unique(matrix, axis=0)) < parameters.k:
            raise AnalyticsError("K_EXCEEDS_DISTINCT_VECTOR_COUNT")
        labels = KMeans(
            n_clusters=parameters.k, random_state=parameters.seed, n_init=10
        ).fit_predict(matrix)
    coordinates, variance, projection_reason = project(matrix)
    if projection_reason:
        warnings.append(projection_reason)
    silhouette = None
    silhouette_sample_count = 0
    silhouette_reason = skipped_reason
    cluster_count = 0
    clustered_count = 0
    noise_count = 0
    if labels is not None:
        members = labels >= 0
        cluster_count = len(set(labels[members].tolist()))
        clustered_count = int(np.sum(members))
        noise_count = int(np.sum(~members))
        if cluster_count < 2:
            silhouette_reason = "FEWER_THAN_TWO_NON_NOISE_CLUSTERS"
        elif cluster_count >= clustered_count:
            silhouette_reason = "NO_WITHIN_CLUSTER_PAIRS"
        else:
            eligible = np.flatnonzero(members)
            if len(eligible) > parameters.silhouette_max_samples:
                selected = np.random.default_rng(parameters.seed).choice(
                    eligible, parameters.silhouette_max_samples, replace=False
                )
                eligible = np.sort(selected)
            silhouette_sample_count = len(eligible)
            sample_labels = labels[eligible]
            if 2 <= len(set(sample_labels.tolist())) < len(eligible):
                silhouette = float(silhouette_score(matrix[eligible], sample_labels))
            else:
                silhouette_reason = "SILHOUETTE_SAMPLE_LACKS_VALID_CLUSTERS"
        if not clustered_count:
            warnings.append("ALL_NOISE")
        elif cluster_count == 1:
            warnings.append("SINGLE_CLUSTER")
    points = [
        {
            "quadruple_id": item,
            "cluster_label": int(labels[index]) if labels is not None else None,
            "is_noise": bool(labels[index] < 0) if labels is not None else False,
            "x": float(coordinates[index, 0]),
            "y": float(coordinates[index, 1]),
        }
        for index, item in enumerate(data.quadruple_ids)
    ]
    return {
        "schema_version": "1.0.0",
        "analysis_version": "analytics-v1",
        "run_id": data.run_id,
        "embedding_batch_ids": data.embedding_batch_ids,
        "parameters": parameters.model_dump(),
        "implementation": {
            "numpy": np.__version__,
            "scikit_learn": sklearn.__version__,
        },
        "input_dimension": data.dimension,
        "normalization": "l2-float64",
        "clustering_space": "normalized_high_dimension",
        "clustering_status": "skipped" if labels is None else "completed",
        "clustering_reason": skipped_reason,
        "projection": {
            "method": "pca",
            "version": "pca-v1",
            "explained_variance_ratio": variance,
            "reason": projection_reason,
        },
        "metrics": {
            "sample_count": count,
            "cluster_count": cluster_count,
            "clustered_count": clustered_count,
            "noise_count": noise_count,
            "skipped_count": count if labels is None else 0,
            "cluster_coverage": clustered_count / count if labels is not None else None,
            "noise_rate": noise_count / count if labels is not None else None,
            "silhouette": silhouette,
            "silhouette_reason": silhouette_reason,
            "silhouette_sample_count": silhouette_sample_count,
            "silhouette_scope": "non_noise_members",
        },
        "points": points,
        "warnings": warnings,
    }
