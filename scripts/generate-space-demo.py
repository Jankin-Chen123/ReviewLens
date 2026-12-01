"""Build an offline, explicitly synthetic interaction example."""

import json
from pathlib import Path

import numpy as np

from reviewlens_analytics.analysis import AnalyticsInput
from reviewlens_analytics.opinion_space import project_space

groups = [
    (
        "拍照",
        ["白天拍照很清楚", "夜里拍照容易糊", "拍宠物时对焦很快", "拍视频希望更稳"],
    ),
    (
        "续航",
        [
            "通勤一天电量还够用",
            "开导航以后掉电很快",
            "待机一晚只掉一点电",
            "玩游戏要经常充电",
        ],
    ),
    (
        "屏幕",
        [
            "太阳下面也能看清屏幕",
            "晚上屏幕亮得刺眼",
            "看电影颜色很舒服",
            "希望能调低最低亮度",
        ],
    ),
    (
        "性能",
        [
            "切换应用非常流畅",
            "游戏玩久了开始卡顿",
            "开地图响应很快",
            "希望减少后台重载",
        ],
    ),
    (
        "温度",
        [
            "日常聊天机身很凉快",
            "拍视频十分钟就烫手",
            "充电时温度还能接受",
            "希望夏天散热好一些",
        ],
    ),
    (
        "手感",
        [
            "单手握着很舒服",
            "拿久了感觉有点重",
            "边框摸起来很圆润",
            "希望下一代再轻一点",
        ],
    ),
]
rng = np.random.default_rng(42)
points, vectors, details = [], [], {}
for group, (aspect, opinions) in enumerate(groups):
    for index in range(8):
        text = opinions[index % 4]
        identifier = f"demo-point-{group:02d}-{index:02d}"
        review_id = f"demo-review-{group:02d}-{index:02d}"
        target = "示例手机 A" if index < 4 else "示例手机 B"
        sentiment = ["positive", "negative", "positive", "neutral"][index % 4]
        vector = rng.normal(0, 0.06, 12)
        vector[group] += 1.0
        vector[8 + index % 4] += 0.12
        # These two points deliberately share coordinates to exercise picking.
        if group == 0 and index == 1:
            vector = np.array(vectors[0])
        vectors.append(vector.tolist())
        source = f"{target}用了两周，{text}。"
        if group in (0, 1) and index == 0:
            review_id = "demo-multiple-opinions"
            source = "示例手机 A 白天拍照很清楚，通勤一天电量还够用。"
        start = source.index(text)
        details[identifier] = {
            "text": source,
            "highlights": [{"start": start, "end": start + len(text)}],
            "context": [],
        }
        points.append(
            {
                "quadruple_id": identifier,
                "review_id": review_id,
                "user_id": f"demo-user-{index:02d}",
                "aspect": aspect,
                "target": target,
                "opinion": text,
                "sentiment": sentiment,
                "cluster_id": f"demo-cluster-{group}",
                "cluster_label": group,
                "is_noise": False,
            }
        )
source = AnalyticsInput.model_validate(
    {
        "schema_version": "1.0.0",
        "run_id": "example",
        "embedding_batch_ids": ["synthetic-vectors-v1"],
        "quadruple_ids": [p["quadruple_id"] for p in points],
        "dimension": 12,
        "vectors": vectors,
    }
)
projection = project_space(source)
for point, coordinate in zip(points, projection["points"], strict=True):
    point.update(coordinate)
destination = Path(__file__).resolve().parents[1] / "data/mock/opinion-space.json"
destination.write_text(
    json.dumps(
        {
            "is_mock": True,
            "vector_source": "synthetic-vectors-v1",
            "points": points,
            "vectors": vectors,
            "details": details,
        },
        ensure_ascii=False,
        indent=2,
    )
    + "\n",
    encoding="utf-8",
)
