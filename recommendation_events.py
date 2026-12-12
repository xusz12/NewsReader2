import re
import unicodedata
from collections import Counter, defaultdict
from urllib.parse import parse_qsl, urlencode, urlsplit


WINDOW = 72 * 3600
ACTIONS = (
    ("拒绝", "未获批|未通过|否决|驳回|不批准|未批准|未获许可|不予批准|未能获批"),
    ("批准", "获批|批准|获准|通过审批|取得许可|获许可"),
    ("恢复", "恢复|重启|复工|复产|重新启动|重新开工"),
    ("取消", "取消|撤销|撤回|终止|废止|中止"),
    ("暂停", "暂停|推迟|搁置|停工|延期|推延|延后"),
    ("启动", "启动|开工|动工|开建|奠基|破土|开建"),
    ("投产", "投产|量产|投运|交付|通车|竣工"),
    ("建厂", "建厂|建造|新建|兴建|设厂|建成|建设|扩建|落户|落地|选址"),
    ("计划", "拟建|拟在|拟投|计划|打算|考虑"),
    ("调查", "调查|披露|揭示|查明|原因|证实|深度|细节|分析|结论"),
    ("下调", "下调|调低|下跌|下滑|降低|减少|下修"),
    ("上调", "上调|调高|上涨|增加|提高|上修"),
)
DIRECTION = re.compile("|".join(f"(?P<a{i}>{pattern})" for i, (_, pattern) in enumerate(ACTIONS)))
QUANTITIES = re.compile(r"\d+(?:[.,]\d+)*(?:万亿|[万亿兆%千])?|第?[一二三四]季(?:度)?|[上下]半年|q[1-4]")
CHINESE_QUANTITY = re.compile(r"[零〇一二三四五六七八九两十百千]{1,12}(?=万|亿)")
DIGITS = {symbol: i for i, symbol in enumerate("零一二三四五六七八九")} | {"两": 2, "〇": 0}
SCALES = {"十": 10, "百": 100, "千": 1000}
STOP = {
    "公司",
    "建设",
    "市场",
    "宣布",
    "集团",
    "发布",
    "项目",
    "今日",
    "报告",
    "目标",
    "最新",
    "中国",
    "全球",
    "新闻",
    "企业",
}
NORMALIZE = (
    ("总投资", "投资"),
    ("斥资", "投资"),
    ("电池工厂", "电池厂"),
    ("工厂", "厂"),
    ("生产基地", "厂"),
    ("新工厂", "厂"),
    ("新厂", "厂"),
    ("宣布", ""),
    ("据悉", ""),
    ("快讯", ""),
    ("正式", ""),
    ("近日", ""),
    ("消息", ""),
)


def title_key(title):
    value = unicodedata.normalize("NFKC", title[:512]).casefold()
    return "".join(re.findall(r"[^\W_]+", value))


def canonical(url):
    if not url:
        return ""
    try:
        parts = urlsplit(url)
        params = [
            (k, v)
            for k, v in parse_qsl(parts.query, keep_blank_values=True)
            if not k.lower().startswith(("utm_", "spm", "ref_", "fbclid"))
        ]
        return parts.netloc.lower() + parts.path.rstrip("/") + urlencode(sorted(params))
    except ValueError:
        return url


def terms(title):
    text = unicodedata.normalize("NFKC", title).casefold()
    words = set(re.findall(r"[a-z][a-z0-9-]{2,}", text))
    for token in re.findall(r"[\u3400-\u9fff]+", text):
        for n in (2, 3, 4):
            words.update(token[i : i + n] for i in range(len(token) - n + 1))
    return words - STOP


def normalize_quantity(match):
    value = match.group()
    total = 0
    part = None
    for symbol in value:
        if symbol in DIGITS:
            part = (part or 0) * 10 + DIGITS[symbol]
        else:
            total += (1 if part is None else part) * SCALES[symbol]
            part = None
    return str(total + (part or 0))


def features(row):
    raw = unicodedata.normalize("NFKC", row["title"][:512]).casefold()
    raw = CHINESE_QUANTITY.sub(normalize_quantity, raw)
    key = title_key(raw)
    for before, after in NORMALIZE:
        key = key.replace(before, after)
    actions = frozenset(ACTIONS[int(m.lastgroup[1:])][0] for m in DIRECTION.finditer(key))
    grams = {key[i : i + 3] for i in range(max(1, len(key) - 2))}
    facts = sorted(QUANTITIES.findall(raw))
    negated = bool(
        re.search(r"尚未|未能|不会|不再|没有|并非|否认|辟谣|澄清|不实|未获|未批|未启|未开|未通|未交", raw)
    )
    return dict(
        key=key,
        url=canonical(row.get("url")),
        grams=grams,
        terms=terms(key),
        actions=actions,
        facts=facts,
        negated=negated,
        at=row.get('published'),
    )


def compare(a, b):
    if a["at"] is not None and b["at"] is not None and abs(a["at"] - b["at"]) > WINDOW:
        return 0
    if a["negated"] != b["negated"] or (a["facts"] and b["facts"] and a["facts"] != b["facts"]):
        return 0
    x, y = a["key"], b["key"]
    if x and x == y and a["facts"] == b["facts"]:
        return 2
    if a["actions"] != b["actions"] and (
        a["actions"] and b["actions"] or "调查" in (a["actions"] | b["actions"])
    ):
        return 0
    same_url = a["url"] and a["url"] == b["url"]
    overlap = len(a["grams"] & b["grams"]) / max(1, len(a["grams"] | b["grams"]))
    shared = a["terms"] & b["terms"]
    similar = overlap >= 0.45 or (min(len(x), len(y)) >= 8 and (x in y or y in x))
    common = bool(a["actions"] & b["actions"]) and len(shared) >= 6 and max(map(len, shared), default=0) >= 3
    if (
        a["facts"] == b["facts"]
        and a["actions"] == b["actions"]
        and (
            similar
            or (common and len(shared) >= 0.34 * min(len(a["terms"]), len(b["terms"])))
            or (same_url and overlap >= 0.28)
        )
    ):
        return 2
    return int(
        bool(
            same_url
            or similar
            or overlap >= 0.25
            or common
            or len(shared) >= 4
            and a["actions"] == b["actions"]
            and len(shared) >= 0.22 * min(len(a["terms"]), len(b["terms"]))
        )
    )


class EventIndex:
    def __init__(self, rows):
        self.features = {id(row): features(row) for row in rows}
        self.frequency = Counter(
            term for data in self.features.values() for term in data["terms"] | data["grams"]
        )
        self.slots = defaultdict(list)
        self.groups = []
        self.related = defaultdict(set)

    def link(self, index, neighbors):
        for neighbor in neighbors:
            self.related[index].add(neighbor)
            self.related[neighbor].add(index)

    def add(self, row):
        data = self.features[id(row)]
        at = data['at'] if data['at'] is not None else row.get('read') or 0
        day = int(at // WINDOW)
        tokens = sorted(data["grams"] | data["terms"], key=lambda t: (self.frequency[t], -len(t), t))
        tokens = [t for t in tokens if self.frequency[t] > 1][:18]
        tokens.append("=" + data['key'])
        if data["url"]:
            tokens.append("@" + data["url"])
        matches, uncertain = set(), set()
        for index in {
            i for key in tokens for d in (day - 1, day, day + 1) for i in self.slots.get((d, key), ())
        }:
            anchor = self.features[id(self.groups[index][0])]
            relation = compare(data, anchor)
            if relation == 2:
                matches.add(index)
            elif relation:
                uncertain.add(index)
        if len(matches) == 1:
            index = next(iter(matches))
            self.groups[index].append(row)
            self.link(index, uncertain)
            return False
        index = len(self.groups)
        self.groups.append([row])
        self.link(index, matches | uncertain)
        for key in tokens:
            if len(self.slots[day, key]) < 128:
                self.slots[day, key].append(index)
        return True
