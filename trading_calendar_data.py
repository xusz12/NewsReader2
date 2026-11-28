from datetime import date
import json
import re


def validate_year(year, value):
    if not re.fullmatch(r"20\d{2}", str(year)) or not isinstance(value, dict):
        raise ValueError("calendar_invalid_year")
    ranges = value.get("closed_ranges")
    if not isinstance(ranges, list):
        raise ValueError("calendar_invalid_ranges")
    for pair in ranges:
        if not isinstance(pair, list) or len(pair) != 2:
            raise ValueError("calendar_invalid_range")
        start, end = map(date.fromisoformat, pair)
        if start > end or end.year != int(year) or start.year not in (int(year)-1, int(year)):
            raise ValueError("calendar_invalid_range")
    return value


def read_cache(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("version") != 1 or not isinstance(data.get("years"), dict):
            return {}
        years = {}
        for year, value in data["years"].items():
            try:
                if not 6 <= len(value.get("closed_ranges", [])) <= 7:
                    continue
                years[year] = validate_year(year, value)
            except (ValueError, TypeError, AttributeError):
                continue
        return {**data, "years": years}
    except (OSError, ValueError, TypeError, AttributeError):
        return {}


def read_years(bundled_path, cache_file, override=None):
    if override:
        data = json.loads(override.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("calendar_invalid_file")
        return {year: validate_year(year, value) for year, value in data.items()}
    try:
        bundled = json.loads(bundled_path.read_text(encoding="utf-8"))
        bundled = {year: validate_year(year, value) for year, value in bundled.items()}
    except (OSError, ValueError, TypeError, AttributeError):
        bundled = {}
    return {**bundled, **read_cache(cache_file).get("years", {})}


def trading_day(day: date, calendar: dict) -> bool | None:
    if day.weekday() >= 5:
        return False
    year = calendar.get(str(day.year))
    if not year:
        return None
    return not any(start <= day.isoformat() <= end
                   for entry in calendar.values() for start, end in entry["closed_ranges"])
