# -*- coding: utf-8 -*-
"""龙虎榜席位识别：机构 / 北向 / 游资。

说明（重要）：
  游资的"昵称"是按营业部名称做关键词匹配得到的，属于市场流传口径，
  各家软件标注并不完全一致，且游资会更换主力席位。这里只作为"线索"，
  不构成定性结论。可在 data/hotmoney.json 中覆盖或补充自己的映射。
"""
from __future__ import annotations

import json
import os

INSTITUTION = "机构专用"
NORTH_PREFIX = ("深股通", "沪股通", "港股通", "陆股通")

# 关键词 -> (昵称, 类别)  类别: hotmoney=游资  quant=量化/高频  retail=散户聚集
DEFAULT_SEATS: dict[str, tuple[str, str]] = {
    # —— 一线游资（常见席位）——
    "上海江苏路": ("章盟主", "hotmoney"),
    "绍兴": ("赵老哥", "hotmoney"),
    "上海溧阳路": ("溧阳路", "hotmoney"),
    "深圳振华路": ("深圳帮", "hotmoney"),
    "佛山季华六路": ("佛山无影脚", "hotmoney"),
    "南京太平南路": ("南京敢死队", "hotmoney"),
    "无锡清扬路": ("无锡清扬路", "hotmoney"),
    "宁波桑田路": ("宁波桑田路", "hotmoney"),
    "成都游资": ("成都系", "hotmoney"),
    "杭州上塘路": ("杭州帮", "hotmoney"),
    "杭州延安路": ("杭州帮", "hotmoney"),
    "厦门厦禾路": ("厦门帮", "hotmoney"),
    "北京中关村大街": ("北京帮", "hotmoney"),
    "上海建国西路": ("上海帮", "hotmoney"),
    "深圳蛇口工业七路": ("蛇口帮", "hotmoney"),
    "上海奉贤区金碧路": ("金碧路", "hotmoney"),
    "广州临江大道": ("临江大道", "hotmoney"),
    "上海分公司": ("华鑫上海分公司", "hotmoney"),
    "东方证券上海": ("东方证券系", "hotmoney"),
    "苏州干将西路": ("苏州帮", "hotmoney"),
    "温州": ("温州帮", "hotmoney"),
    "拉萨东环路": ("拉萨天团", "retail"),
    "拉萨团结路": ("拉萨天团", "retail"),
    "拉萨北京东路": ("拉萨天团", "retail"),
}

KIND_LABEL = {
    "institution": "机构",
    "north": "北向",
    "hotmoney": "游资",
    "quant": "量化",
    "retail": "散户团",
    "seat": "营业部",
}


class SeatBook:
    def __init__(self, path: str | None = None):
        self.seats = dict(DEFAULT_SEATS)
        self.path = path
        self._load_override()

    def _load_override(self):
        if not self.path or not os.path.exists(self.path):
            return
        try:
            with open(self.path, "r", encoding="utf-8-sig") as f:
                data = json.load(f)
        except Exception:
            return
        for k, v in (data or {}).items():
            if isinstance(v, str):
                self.seats[k] = (v, "hotmoney")
            elif isinstance(v, (list, tuple)) and len(v) >= 2:
                self.seats[k] = (str(v[0]), str(v[1]))

    def classify(self, name: str) -> dict:
        name = (name or "").strip()
        if not name:
            return {"kind": "seat", "label": "—", "kind_label": "营业部"}
        if INSTITUTION in name:
            return {"kind": "institution", "label": "机构专用", "kind_label": "机构"}
        if any(name.startswith(p) or p in name for p in NORTH_PREFIX):
            return {"kind": "north", "label": "北向资金", "kind_label": "北向"}
        for kw, (nick, kind) in self.seats.items():
            if kw and kw in name:
                return {"kind": kind, "label": nick, "kind_label": KIND_LABEL.get(kind, "营业部")}
        # 退化为营业部简称
        short = name
        for suf in ("证券营业部", "证券股份有限公司", "有限公司", "证券"):
            short = short.replace(suf, "")
        return {"kind": "seat", "label": short[:12] or name[:12], "kind_label": "营业部"}
