#!/usr/bin/env python3
"""
PabloTok — Preprocesador de exports de datos de TikTok (`user_data_tiktok.json`).

Lee todos los archivos `<NombreAmigo>.json` en `raw_jsons/` (por defecto),
limpia, agrupa y enriquece vídeos, carpetas de favoritos, sonidos y ubicaciones,
y genera `docs/data/game_data.json` listo para GitHub Pages y el Worker.

Ejemplos de uso:
  python scripts/build_data.py
  python scripts/build_data.py --validate
  python scripts/build_data.py --min-year 2024 --validate --workers 8
  python scripts/build_data.py --months 18 --validate
  python scripts/build_data.py --all-years --input raw_jsons --output docs/data/game_data.json
  python scripts/build_data.py --generate-sample
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import html as html_lib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_INPUT_DIR = ROOT_DIR / "raw_jsons"
DEFAULT_OUTPUT_FILE = ROOT_DIR / "docs" / "data" / "game_data.json"
DEFAULT_CACHE_FILE = ROOT_DIR / "scripts" / ".oembed_cache.json"
DEFAULT_MIN_YEAR = 2024
VALIDATION_CACHE_VERSION = 3

UNAVAILABLE_TEXT_MARKERS = (
    "video currently unavailable",
    "currently unavailable",
    "sound isn't available",
    "sound is unavailable",
    "music not available",
    "music is unavailable",
    "couldn't find this sound",
    "couldn't find this video",
    "audio unavailable",
    "page not available",
    "item doesn't exist",
    '"statuscode":10204',
    '"statuscode":10216',
    '"statuscode":10221',
    '"statuscode":10222',
)

TITLE_TAG_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)

VIDEO_ID_PATTERNS = [
    re.compile(r"tiktokv\.com/share/(?:video|photo)/(\d+)", re.IGNORECASE),
    re.compile(r"tiktok\.com/@[^/]+/(?:video|photo)/(\d+)", re.IGNORECASE),
    re.compile(r"tiktok\.com/(?:v|embed/v2|player/v1)/(\d+)", re.IGNORECASE),
    re.compile(r"/(?:video|photo)/(\d+)", re.IGNORECASE),
]

SOUND_ID_PATTERNS = [
    re.compile(r"music/[^/?#]*-(\d+)", re.IGNORECASE),
    re.compile(r"share/music/(\d+)", re.IGNORECASE),
    re.compile(r"music/(\d+)", re.IGNORECASE),
]

DATE_FORMATS = (
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%dT%H:%M:%SZ",
    "%Y-%m-%dT%H:%M:%S",
    "%Y/%m/%d %H:%M:%S",
    "%Y-%m-%d",
)


def parse_timestamp(raw: Any) -> dict[str, Any]:
    """Parsea una fecha de TikTok y devuelve metadatos normalizados."""
    if not raw or not isinstance(raw, str):
        return {"date": None, "year": None, "month": None, "hour": None, "isMadrugada": False}

    cleaned = raw.strip()
    # Elimina sufijos de zona horaria estilo 'UTC' o '+00:00'
    cleaned_no_tz = re.sub(r"\s*UTC$", "", cleaned, flags=re.IGNORECASE)
    cleaned_no_tz = re.sub(r"[+-]\d{2}:?\d{2}$", "", cleaned_no_tz).strip()

    dt: datetime | None = None
    for fmt in DATE_FORMATS:
        try:
            dt = datetime.strptime(cleaned_no_tz, fmt)
            break
        except ValueError:
            continue

    if dt is None:
        return {"date": cleaned, "year": None, "month": None, "hour": None, "isMadrugada": False}

    formatted = dt.strftime("%Y-%m-%d %H:%M:%S")
    # Modo Madrugada: entre 01:00:00 y 06:00:00 (inclusive 06:00:00)
    is_madrugada = (1 <= dt.hour < 6) or (dt.hour == 6 and dt.minute == 0 and dt.second == 0)
    return {
        "date": formatted,
        "year": dt.year,
        "month": dt.month,
        "hour": dt.hour,
        "isMadrugada": is_madrugada,
    }


def extract_video_id(url: Any) -> str | None:
    if not url or not isinstance(url, str):
        return None
    for pattern in VIDEO_ID_PATTERNS:
        match = pattern.search(url.strip())
        if match:
            return match.group(1)
    return None


def extract_sound_info(url: Any) -> tuple[str | None, str | None]:
    """Devuelve (sound_id, readable_title_if_present) desde una URL de sonido."""
    if not url or not isinstance(url, str):
        return None, None
    cleaned = url.strip()
    sound_id = None
    for pattern in SOUND_ID_PATTERNS:
        match = pattern.search(cleaned)
        if match:
            sound_id = match.group(1)
            break

    readable_title = None
    slug_match = re.search(r"music/([^/?#]+)-\d+", cleaned, re.IGNORECASE)
    if slug_match:
        slug = urllib.parse.unquote(slug_match.group(1)).replace("-", " ").strip()
        if slug:
            readable_title = slug

    if not sound_id:
        digest = hashlib.sha1(cleaned.encode("utf-8")).hexdigest()[:12]
        sound_id = f"hash_{digest}"

    return sound_id, readable_title


def normalize_text_key(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip()).casefold()


def short_hash(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:10]


def get_nested(data: dict[str, Any], *paths: tuple[str, ...]) -> list[dict[str, Any]]:
    """Intenta leer una lista siguiendo varias rutas candidatas en orden de prioridad."""
    for path in paths:
        current: Any = data
        ok = True
        for key in path:
            if isinstance(current, dict) and key in current:
                current = current[key]
            else:
                ok = False
                break
        if ok and isinstance(current, list):
            return current
    return []


def first_field(item: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def merge_owner_time(entry: dict[str, Any], parsed_ts: dict[str, Any]) -> None:
    """Actualiza las fechas y flags temporales de un registro de dueño."""
    date_str = parsed_ts["date"]
    if date_str:
        dates = entry.setdefault("dates", [])
        if date_str not in dates:
            dates.append(date_str)
            dates.sort()
        if not entry.get("earliestDate") or date_str < entry["earliestDate"]:
            entry["earliestDate"] = date_str
            entry["year"] = parsed_ts["year"]
            entry["month"] = parsed_ts["month"]
    if parsed_ts["isMadrugada"]:
        entry["isMadrugada"] = True


def finalize_temporal_fields(owner_details: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Calcula fecha representativa, año, mes y flag de madrugada a nivel de ítem."""
    earliest_date = None
    year = None
    month = None
    is_madrugada = False

    for detail in owner_details.values():
        if detail.get("isMadrugada"):
            is_madrugada = True
        d = detail.get("earliestDate")
        if d and (earliest_date is None or d < earliest_date):
            earliest_date = d
            year = detail.get("year")
            month = detail.get("month")

    return {
        "date": earliest_date,
        "year": year,
        "month": month,
        "isMadrugada": is_madrugada,
    }


def ingest_friend_json(
    friend_name: str,
    raw_data: dict[str, Any],
    videos: dict[str, dict[str, Any]],
    collections: dict[str, dict[str, Any]],
    sounds: dict[str, dict[str, Any]],
    locations: dict[str, dict[str, Any]],
) -> dict[str, int]:
    """Extrae las 5 secciones exactas de TikTok para un amigo y las fusiona."""
    counts = {"favorites": 0, "likes": 0, "collections": 0, "sounds": 0, "locations": 0}

    # 1. Vídeos Guardados: Likes and Favorites -> Favorite Videos -> FavoriteVideoList (Date, Link)
    fav_videos = get_nested(
        raw_data,
        ("Likes and Favorites", "Favorite Videos", "FavoriteVideoList"),
        ("Activity", "Favorite Videos", "FavoriteVideoList"),
    )
    for row in fav_videos:
        if not isinstance(row, dict):
            continue
        link = first_field(row, "Link", "link")
        video_id = extract_video_id(link)
        if not video_id:
            continue
        parsed_ts = parse_timestamp(first_field(row, "Date", "date"))
        record = videos.setdefault(
            video_id,
            {
                "id": f"video_{video_id}",
                "videoId": video_id,
                "type": "video",
                "url": f"https://www.tiktokv.com/share/video/{video_id}/",
                "embedUrl": f"https://www.tiktok.com/embed/v2/{video_id}",
                "ownerDetails": {},
            },
        )
        od = record["ownerDetails"].setdefault(
            friend_name,
            {"liked": False, "saved": False, "isSuperFavorite": False, "isMadrugada": False, "dates": []},
        )
        od["saved"] = True
        merge_owner_time(od, parsed_ts)
        counts["favorites"] += 1

    # 2. Vídeos con Me gusta: Likes and Favorites -> Like List -> ItemFavoriteList (date, link)
    liked_videos = get_nested(
        raw_data,
        ("Likes and Favorites", "Like List", "ItemFavoriteList"),
        ("Activity", "Like List", "ItemFavoriteList"),
    )
    for row in liked_videos:
        if not isinstance(row, dict):
            continue
        link = first_field(row, "link", "Link")
        video_id = extract_video_id(link)
        if not video_id:
            continue
        parsed_ts = parse_timestamp(first_field(row, "date", "Date"))
        record = videos.setdefault(
            video_id,
            {
                "id": f"video_{video_id}",
                "videoId": video_id,
                "type": "video",
                "url": f"https://www.tiktokv.com/share/video/{video_id}/",
                "embedUrl": f"https://www.tiktok.com/embed/v2/{video_id}",
                "ownerDetails": {},
            },
        )
        od = record["ownerDetails"].setdefault(
            friend_name,
            {"liked": False, "saved": False, "isSuperFavorite": False, "isMadrugada": False, "dates": []},
        )
        od["liked"] = True
        merge_owner_time(od, parsed_ts)
        counts["likes"] += 1

    # 3. Carpetas de Favoritos: Likes and Favorites -> Favorite Collection -> FavoriteCollectionList
    fav_collections = get_nested(
        raw_data,
        ("Likes and Favorites", "Favorite Collection", "FavoriteCollectionList"),
        ("Activity", "Favorite Collection", "FavoriteCollectionList"),
    )
    for row in fav_collections:
        if not isinstance(row, dict):
            continue
        name = first_field(row, "FavoriteCollection", "favoriteCollection", "Name", "name")
        if not name:
            continue
        key = normalize_text_key(name)
        parsed_ts = parse_timestamp(first_field(row, "Date", "date"))
        record = collections.setdefault(
            key,
            {
                "id": f"collection_{short_hash(key)}",
                "type": "collection",
                "name": name,
                "ownerDetails": {},
            },
        )
        od = record["ownerDetails"].setdefault(
            friend_name,
            {"saved": True, "isMadrugada": False, "dates": []},
        )
        merge_owner_time(od, parsed_ts)
        counts["collections"] += 1

    # 4. Sonidos Guardados: Likes and Favorites -> Favorite Sounds -> FavoriteSoundList
    fav_sounds = get_nested(
        raw_data,
        ("Likes and Favorites", "Favorite Sounds", "FavoriteSoundList"),
        ("Activity", "Favorite Sounds", "FavoriteSoundList"),
    )
    for row in fav_sounds:
        if not isinstance(row, dict):
            continue
        link = first_field(row, "Link", "link")
        sound_id, readable_title = extract_sound_info(link)
        if not sound_id or not link:
            continue
        parsed_ts = parse_timestamp(first_field(row, "Date", "date"))
        record = sounds.setdefault(
            sound_id,
            {
                "id": f"sound_{sound_id}",
                "soundId": sound_id,
                "type": "sound",
                "url": link,
                "title": readable_title or f"Sonido de TikTok #{sound_id[-6:]}",
                "ownerDetails": {},
            },
        )
        if readable_title and record["title"].startswith("Sonido de TikTok #"):
            record["title"] = readable_title
        od = record["ownerDetails"].setdefault(
            friend_name,
            {"saved": True, "isMadrugada": False, "dates": []},
        )
        merge_owner_time(od, parsed_ts)
        counts["sounds"] += 1

    # 5. Ubicaciones Guardadas: Likes and Favorites -> Favorite Location -> FavoriteLocationList
    fav_locations = get_nested(
        raw_data,
        ("Likes and Favorites", "Favorite Location", "FavoriteLocationList"),
        ("Activity", "Favorite Location", "FavoriteLocationList"),
    )
    for row in fav_locations:
        if not isinstance(row, dict):
            continue
        loc_name = first_field(row, "FavoriteLocation", "favoriteLocation", "Location", "location")
        if not loc_name:
            continue
        key = normalize_text_key(loc_name)
        parsed_ts = parse_timestamp(first_field(row, "Date", "date"))
        record = locations.setdefault(
            key,
            {
                "id": f"location_{short_hash(key)}",
                "type": "location",
                "name": loc_name,
                "ownerDetails": {},
            },
        )
        od = record["ownerDetails"].setdefault(
            friend_name,
            {"saved": True, "isMadrugada": False, "dates": []},
        )
        merge_owner_time(od, parsed_ts)
        counts["locations"] += 1

    return counts


def _parse_iso_datetime(date_str: Any) -> datetime | None:
    if not date_str or not isinstance(date_str, str):
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(date_str.strip()[:19], fmt)
        except ValueError:
            continue
    return None


def get_item_latest_datetime(item: dict[str, Any]) -> datetime | None:
    """Devuelve la fecha más reciente de un ítem entre todos sus dueños."""
    latest: datetime | None = None
    for od in item.get("ownerDetails", {}).values():
        dates = od.get("dates") or ([od["earliestDate"]] if od.get("earliestDate") else [])
        for raw_d in dates:
            dt = _parse_iso_datetime(raw_d)
            if dt and (latest is None or dt > latest):
                latest = dt
    if latest is None:
        latest = _parse_iso_datetime(item.get("date"))
    return latest


def filter_items_by_recency(
    items: list[dict[str, Any]],
    min_year: int = DEFAULT_MIN_YEAR,
    months: int = 0,
    now_utc: datetime | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """
    Filtra ítems antiguos según `--min-year` y/o `--months`.
    Los ítems sin fecha (p. ej. algunas ubicaciones) se conservan.
    """
    if min_year <= 0 and months <= 0:
        return items, 0

    reference_now = (now_utc or datetime.now(timezone.utc)).replace(tzinfo=None)
    cutoff_dt = reference_now - timedelta(days=int(round(months * 30.4375))) if months > 0 else None

    kept: list[dict[str, Any]] = []
    filtered_out = 0
    for item in items:
        latest_dt = get_item_latest_datetime(item)
        if latest_dt is None:
            kept.append(item)
            continue
        if min_year > 0 and latest_dt.year < min_year:
            filtered_out += 1
            continue
        if cutoff_dt is not None and latest_dt < cutoff_dt:
            filtered_out += 1
            continue
        kept.append(item)

    return kept, filtered_out


def _fetch_oembed_json(target_url: str, timeout: float = 8.0) -> tuple[int, dict[str, Any] | None, str | None]:
    """Consulta el endpoint oEmbed de TikTok para una URL dada."""
    oembed_url = "https://www.tiktok.com/oembed?url=" + urllib.parse.quote(target_url, safe="")
    req = urllib.request.Request(
        oembed_url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            ),
            "Accept": "application/json",
        },
    )

    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if status != 200:
                    return status, None, f"http_{status}"
                raw_body = resp.read().decode("utf-8", errors="replace")
                payload = json.loads(raw_body)
                if isinstance(payload, dict):
                    return 200, payload, None
                return 200, None, "non_dict_json"
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503, 504) and attempt == 0:
                time.sleep(1.2)
                continue
            return err.code, None, f"http_{err.code}"
        except Exception as exc:  # noqa: BLE001
            if attempt == 0:
                time.sleep(0.5)
                continue
            return 0, None, str(exc)
    return 0, None, "unknown_error"


def _resolve_canonical_video_url(video_id: str, timeout: float = 6.0) -> tuple[str | None, str]:
    """
    Sigue la redirección de tiktokv.com/share/video/<ID>/ para verificar disponibilidad real.
    Devuelve (canonical_url | None, status_kind: 'ok' | 'deleted' | 'uncertain').
    """
    share_url = f"https://www.tiktokv.com/share/video/{video_id}/"
    req = urllib.request.Request(
        share_url,
        method="HEAD",
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            ),
        },
    )
    for method in ("HEAD", "GET"):
        req.method = method
        try:
            with urllib.request.urlopen(req, timeout=min(timeout, 6.0)) as resp:
                status = getattr(resp, "status", 200)
                if status in (404, 410):
                    return None, "deleted"
                if status >= 400:
                    return None, "uncertain"
                final_url = resp.geturl() or ""
                parsed = urllib.parse.urlparse(final_url)
                path_lower = parsed.path.lower()
                if any(bad in path_lower for bad in ("/404", "/not-found", "/unavailable")):
                    return None, "deleted"
                if re.search(r"/@[^/]+/(?:video|photo)/\d+", final_url, re.IGNORECASE):
                    return final_url.split("?")[0], "ok"
                return None, "uncertain"
        except urllib.error.HTTPError as err:
            if err.code == 405 and method == "HEAD":
                continue
            if err.code in (404, 410):
                return None, "deleted"
            return None, "uncertain"
        except Exception:  # noqa: BLE001
            return None, "uncertain"
    return None, "uncertain"


def validate_video_oembed(video_id: str, timeout: float = 8.0) -> dict[str, Any]:
    """
    Validación no destructiva vía TikTok oEmbed:
    - Solo marca `state: "deleted"` ante pruebas claras de eliminación definitiva (HTTP 404/410
      o mensaje explícito de vídeo no disponible).
    - Ante bloqueos anti-bot (403, 429, timeouts) o respuestas incompletas de oEmbed (sin title),
      marca `state: "uncertain"` y `embedLikelyOk: False` en lugar de borrar el vídeo,
      ya que suele reproducirse correctamente en el navegador (<iframe> o tiktokv.com/share/video/).
    """
    primary_url = f"https://www.tiktok.com/@tiktok/video/{video_id}"
    status, payload, err = _fetch_oembed_json(primary_url, timeout=timeout)

    if status in (404, 410):
        return {
            "state": "deleted",
            "valid": False,
            "embedLikelyOk": False,
            "v": VALIDATION_CACHE_VERSION,
            "status": status,
            "reason": err or f"http_{status}",
        }

    if status != 200 or not payload:
        # 403 / 429 / 400 genérico / error de red -> probable bloqueo de bots, NO eliminar
        return {
            "state": "uncertain",
            "valid": True,
            "embedLikelyOk": False,
            "v": VALIDATION_CACHE_VERSION,
            "status": status,
            "reason": err or f"http_{status}",
        }

    html_val = (payload.get("html") or "").strip() if isinstance(payload.get("html"), str) else ""
    title_val = (payload.get("title") or "").strip() if isinstance(payload.get("title"), str) else ""
    author_val = (payload.get("author_name") or "").strip() if isinstance(payload.get("author_name"), str) else ""
    payload_text = json.dumps(payload, ensure_ascii=False).lower()

    if any(marker in payload_text for marker in UNAVAILABLE_TEXT_MARKERS):
        return {
            "state": "deleted",
            "valid": False,
            "embedLikelyOk": False,
            "v": VALIDATION_CACHE_VERSION,
            "reason": "unavailable_marker",
        }

    if not html_val or (not title_val and not author_val):
        # Intentar resolver URL canónica; si falla por bloqueo, conservar como dudoso (`embedLikelyOk: False`)
        canonical_url, canon_state = _resolve_canonical_video_url(video_id, timeout=timeout)
        if canon_state == "deleted":
            return {
                "state": "deleted",
                "valid": False,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "reason": "canonical_deleted",
            }
        if not canonical_url:
            return {
                "state": "uncertain",
                "valid": True,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "reason": "incomplete_oembed_stub",
            }

        c_status, c_payload, c_err = _fetch_oembed_json(canonical_url, timeout=timeout)
        if c_status in (404, 410):
            return {
                "state": "deleted",
                "valid": False,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "status": c_status,
                "reason": c_err or f"canonical_http_{c_status}",
            }
        if c_status != 200 or not c_payload:
            return {
                "state": "uncertain",
                "valid": True,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "status": c_status,
                "reason": c_err or "canonical_uncertain",
            }

        c_text = json.dumps(c_payload, ensure_ascii=False).lower()
        if any(marker in c_text for marker in UNAVAILABLE_TEXT_MARKERS):
            return {
                "state": "deleted",
                "valid": False,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "reason": "unavailable_marker",
            }

        html_val = (c_payload.get("html") or "").strip() if isinstance(c_payload.get("html"), str) else ""
        title_val = (c_payload.get("title") or "").strip() if isinstance(c_payload.get("title"), str) else ""
        author_val = (
            (c_payload.get("author_name") or "").strip() if isinstance(c_payload.get("author_name"), str) else ""
        )
        if not html_val or (not title_val and not author_val):
            return {
                "state": "uncertain",
                "valid": True,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "reason": "canonical_incomplete_oembed",
            }

    return {
        "state": "ok",
        "valid": True,
        "embedLikelyOk": True,
        "v": VALIDATION_CACHE_VERSION,
        "title": title_val[:140],
        "authorName": author_val[:80],
    }


def validate_sound_url(sound_url: str, timeout: float = 6.0) -> dict[str, Any]:
    """
    Comprueba si la URL de un sonido guardado sigue disponible sin borrar masivamente por anti-bot:
    - Solo marca `state: "deleted"` en 404/410 claros, redirecciones explícitas a /404|/unavailable
      o cuerpo con mensajes de sonido no disponible.
    - Ante 403/429/login-wall/timeout, marca `state: "uncertain"` y `embedLikelyOk: False`.
    """
    if not sound_url or not isinstance(sound_url, str):
        return {"state": "deleted", "valid": False, "embedLikelyOk": False, "v": VALIDATION_CACHE_VERSION, "reason": "empty_url"}

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        "Range": "bytes=0-24575",
    }

    for attempt in range(2):
        try:
            req = urllib.request.Request(sound_url.strip(), headers=headers, method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if status in (404, 410):
                    return {
                        "state": "deleted",
                        "valid": False,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "status": status,
                        "reason": f"http_{status}",
                    }
                if status not in (200, 206):
                    return {
                        "state": "uncertain",
                        "valid": True,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "status": status,
                        "reason": f"http_{status}",
                    }

                final_url = (resp.geturl() or sound_url).strip()
                parsed = urllib.parse.urlparse(final_url)
                path_lower = parsed.path.rstrip("/").lower()

                if any(bad in path_lower for bad in ("/404", "/not-found", "/unavailable")):
                    return {
                        "state": "deleted",
                        "valid": False,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "reason": "redirected_unavailable",
                    }
                if path_lower in ("", "/", "/en", "/es", "/foryou", "/explore", "/login"):
                    return {
                        "state": "uncertain",
                        "valid": True,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "reason": "redirected_gate",
                    }
                if "tiktok" in parsed.netloc.lower() and "/music" not in path_lower and "/sound" not in path_lower:
                    return {
                        "state": "uncertain",
                        "valid": True,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "reason": "not_a_sound_page",
                    }

                snippet = resp.read(24576).decode("utf-8", errors="ignore")
                snippet_lower = snippet.lower()
                if any(marker in snippet_lower for marker in UNAVAILABLE_TEXT_MARKERS):
                    return {
                        "state": "deleted",
                        "valid": False,
                        "embedLikelyOk": False,
                        "v": VALIDATION_CACHE_VERSION,
                        "reason": "sound_unavailable_body",
                    }

                extracted_title = ""
                title_match = TITLE_TAG_RE.search(snippet)
                if title_match:
                    raw_title = html_lib.unescape(title_match.group(1)).strip()
                    cleaned_title = re.sub(r"\s*\|\s*TikTok.*$", "", raw_title, flags=re.IGNORECASE).strip()
                    if cleaned_title and cleaned_title.lower() not in ("tiktok", "tiktok - make your day", "make your day"):
                        extracted_title = cleaned_title[:120]

                return {
                    "state": "ok",
                    "valid": True,
                    "embedLikelyOk": True,
                    "v": VALIDATION_CACHE_VERSION,
                    "title": extracted_title,
                }
        except urllib.error.HTTPError as err:
            if err.code == 416:
                headers.pop("Range", None)
                continue
            if err.code in (404, 410):
                return {
                    "state": "deleted",
                    "valid": False,
                    "embedLikelyOk": False,
                    "v": VALIDATION_CACHE_VERSION,
                    "status": err.code,
                    "reason": f"http_{err.code}",
                }
            if err.code in (429, 500, 502, 503, 504) and attempt == 0:
                time.sleep(1.0)
                continue
            # 403 / 429 / 5xx -> bloqueo anti-bot o error temporal, marcar dudoso sin borrar
            return {
                "state": "uncertain",
                "valid": True,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "status": err.code,
                "reason": f"http_{err.code}",
            }
        except Exception as exc:  # noqa: BLE001
            if attempt == 0:
                time.sleep(0.4)
                continue
            return {
                "state": "uncertain",
                "valid": True,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "reason": str(exc),
            }

    return {
        "state": "uncertain",
        "valid": True,
        "embedLikelyOk": False,
        "v": VALIDATION_CACHE_VERSION,
        "reason": "sound_check_failed",
    }


def load_oembed_cache(cache_path: Path) -> dict[str, dict[str, Any]]:
    if cache_path.exists():
        try:
            data = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:  # noqa: BLE001
            pass
    return {}


def save_oembed_cache(cache_path: Path, cache: dict[str, dict[str, Any]]) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding="utf-8")


def _normalize_cached_result(entry: Any) -> dict[str, Any] | None:
    """
    Reinterpreta entradas de caché v2/v3 sin descartar vídeos por 403/stubs anti-bot.
    Devuelve None si la entrada requiere una nueva comprobación de red.
    """
    if not isinstance(entry, dict):
        return None
    if entry.get("v") == VALIDATION_CACHE_VERSION and entry.get("state") in ("ok", "uncertain", "deleted"):
        return entry

    # Migración segura desde caché v2 para evitar repetir miles de peticiones bloqueadas por 403/stub
    if entry.get("v") == 2:
        reason = str(entry.get("reason") or "")
        status = entry.get("status")
        if entry.get("valid"):
            return {
                "state": "ok",
                "valid": True,
                "embedLikelyOk": True,
                "v": VALIDATION_CACHE_VERSION,
                "title": entry.get("title", ""),
                "authorName": entry.get("authorName", ""),
            }
        if status in (404, 410) or reason in ("unavailable_marker", "sound_unavailable_body", "redirected_unavailable"):
            return {
                "state": "deleted",
                "valid": False,
                "embedLikelyOk": False,
                "v": VALIDATION_CACHE_VERSION,
                "status": status,
                "reason": reason,
            }
        # http_403, missing_title_and_unresolvable, timeouts, etc. -> dudoso (NO eliminado)
        return {
            "state": "uncertain",
            "valid": True,
            "embedLikelyOk": False,
            "v": VALIDATION_CACHE_VERSION,
            "status": status,
            "reason": reason or "migrated_uncertain",
        }

    return None


def apply_oembed_validation(
    video_items: list[dict[str, Any]],
    workers: int,
    cache_path: Path,
    timeout: float = 8.0,
    refresh_cache: bool = False,
) -> tuple[list[dict[str, Any]], int, int]:
    """
    Evalúa los vídeos con TikTok oEmbed sin borrarlos en bloque ante bloqueos anti-bot:
    - `state == "ok"`        -> `embedLikelyOk = True`
    - `state == "uncertain"` -> se conserva con `embedLikelyOk = False`
    - `state == "deleted"`   -> se descarta (salvo circuito de seguridad si quedasen poquísimos vídeos)
    Devuelve (kept_videos, removed_deleted_count, uncertain_count).
    """
    cache = load_oembed_cache(cache_path)
    resolved: dict[str, dict[str, Any]] = {}
    to_check: list[str] = []
    cache_dirty = False

    for item in video_items:
        vid = item["videoId"]
        norm = None if refresh_cache else _normalize_cached_result(cache.get(vid))
        if norm is not None:
            resolved[vid] = norm
            if cache.get(vid) != norm:
                cache[vid] = norm
                cache_dirty = True
        else:
            to_check.append(vid)

    if to_check:
        cached_count = len(video_items) - len(to_check)
        print(f"[oEmbed] Validando {len(to_check)} vídeos nuevos (en caché v{VALIDATION_CACHE_VERSION}: {cached_count})...")
        done = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as executor:
            future_map = {executor.submit(validate_video_oembed, vid, timeout): vid for vid in to_check}
            for future in concurrent.futures.as_completed(future_map):
                vid = future_map[future]
                res = future.result()
                cache[vid] = res
                resolved[vid] = res
                done += 1
                if done % 25 == 0 or done == len(to_check):
                    print(f"[oEmbed] Progreso vídeos: {done}/{len(to_check)}")
        cache_dirty = True
    else:
        print(f"[oEmbed] Todos los {len(video_items)} vídeos ya estaban evaluados en caché v{VALIDATION_CACHE_VERSION}.")

    if cache_dirty:
        save_oembed_cache(cache_path, cache)

    kept: list[dict[str, Any]] = []
    deleted_candidates: list[dict[str, Any]] = []
    uncertain_count = 0
    ok_count = 0

    for item in video_items:
        result = resolved.get(item["videoId"], {"state": "uncertain", "embedLikelyOk": False})
        state = result.get("state", "uncertain")
        if state == "deleted":
            deleted_candidates.append(item)
            continue

        if state == "ok":
            item["embedLikelyOk"] = True
            ok_count += 1
            if result.get("title"):
                item["title"] = result["title"]
            if result.get("authorName"):
                item["authorName"] = result["authorName"]
        else:
            item["embedLikelyOk"] = False
            uncertain_count += 1
        kept.append(item)

    removed = len(deleted_candidates)

    # Red de seguridad: si el descarte masivo dejase casi sin vídeos (posible bloqueo global), rescatar como dudosos
    min_floor = min(len(video_items), 15)
    if len(kept) < min_floor and deleted_candidates:
        rescue_n = min_floor - len(kept)
        print(
            f"[oEmbed] Aviso: demasiados vídeos descartados ({removed}/{len(video_items)}). "
            f"Rescatando {rescue_n} más recientes como dudosos (embedLikelyOk=false)."
        )
        for item in deleted_candidates[:rescue_n]:
            item["embedLikelyOk"] = False
            kept.append(item)
            uncertain_count += 1
        removed = max(0, removed - rescue_n)

    print(
        f"[oEmbed] Vídeos conservados: {len(kept)} "
        f"(confirmados OK: {ok_count}, dudosos/anti-bot conservados: {uncertain_count}) | "
        f"Eliminados definitivos: {removed}"
    )
    return kept, removed, uncertain_count


def apply_sound_validation(
    sound_items: list[dict[str, Any]],
    workers: int,
    cache_path: Path,
    timeout: float = 6.0,
    refresh_cache: bool = False,
) -> tuple[list[dict[str, Any]], int, int]:
    """Evalúa URLs de sonidos sin descartarlos masivamente si TikTok devuelve 403/anti-bot."""
    cache = load_oembed_cache(cache_path)
    resolved: dict[str, dict[str, Any]] = {}
    to_check: list[dict[str, Any]] = []
    cache_dirty = False

    for item in sound_items:
        cache_key = f"sound:{item['soundId']}"
        norm = None if refresh_cache else _normalize_cached_result(cache.get(cache_key))
        if norm is not None:
            resolved[item["soundId"]] = norm
            if cache.get(cache_key) != norm:
                cache[cache_key] = norm
                cache_dirty = True
        else:
            to_check.append(item)

    if to_check:
        cached_count = len(sound_items) - len(to_check)
        print(f"[Sonidos] Validando {len(to_check)} sonidos (en caché v{VALIDATION_CACHE_VERSION}: {cached_count})...")
        done = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as executor:
            future_map = {
                executor.submit(validate_sound_url, item["url"], timeout): item["soundId"] for item in to_check
            }
            for future in concurrent.futures.as_completed(future_map):
                sid = future_map[future]
                res = future.result()
                cache[f"sound:{sid}"] = res
                resolved[sid] = res
                done += 1
                if done % 25 == 0 or done == len(to_check):
                    print(f"[Sonidos] Progreso sonidos: {done}/{len(to_check)}")
        cache_dirty = True
    else:
        print(f"[Sonidos] Todos los {len(sound_items)} sonidos ya estaban evaluados en caché v{VALIDATION_CACHE_VERSION}.")

    if cache_dirty:
        save_oembed_cache(cache_path, cache)

    kept: list[dict[str, Any]] = []
    removed = 0
    uncertain_count = 0
    ok_count = 0

    for item in sound_items:
        result = resolved.get(item["soundId"], {"state": "uncertain", "embedLikelyOk": False})
        state = result.get("state", "uncertain")
        if state == "deleted":
            removed += 1
            continue
        if state == "ok":
            item["embedLikelyOk"] = True
            ok_count += 1
            if result.get("title") and item.get("title", "").startswith("Sonido de TikTok #"):
                item["title"] = result["title"]
        else:
            item["embedLikelyOk"] = False
            uncertain_count += 1
        kept.append(item)

    print(
        f"[Sonidos] Sonidos conservados: {len(kept)} "
        f"(confirmados OK: {ok_count}, dudosos conservados: {uncertain_count}) | "
        f"Eliminados definitivos: {removed}"
    )
    return kept, removed, uncertain_count


def cap_videos_per_owner(
    video_items: list[dict[str, Any]],
    max_per_owner: int,
    backup_per_owner: int = 40,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Si se especifica --max-videos-per-owner, mantiene siempre los vídeos compartidos
    y superfavoritos, limita el resto por dueño priorizando los más recientes,
    y guarda un remanente reciente en `overflow` para nutrir `backupItems`.
    """
    if max_per_owner <= 0:
        return video_items, []

    priority = [v for v in video_items if len(v["owners"]) > 1 or v["isSuperFavorite"]]
    regular = [v for v in video_items if len(v["owners"]) == 1 and not v["isSuperFavorite"]]
    regular.sort(key=lambda x: x.get("date") or "", reverse=True)

    counts: dict[str, int] = {}
    backup_counts: dict[str, int] = {}
    kept = list(priority)
    overflow: list[dict[str, Any]] = []

    for item in priority:
        for owner in item["owners"]:
            counts[owner] = counts.get(owner, 0) + 1

    for item in regular:
        owner = item["owners"][0]
        if counts.get(owner, 0) < max_per_owner:
            kept.append(item)
            counts[owner] = counts.get(owner, 0) + 1
        elif backup_counts.get(owner, 0) < backup_per_owner:
            overflow.append(item)
            backup_counts[owner] = backup_counts.get(owner, 0) + 1

    return kept, overflow


def partition_backup_pool(
    primary_items: list[dict[str, Any]],
    overflow_items: list[dict[str, Any]],
    players_count: int = 1,
    reserve_ratio: float = 0.15,
    max_backup_per_bucket: int = 40,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Construye un pool principal amplio en vídeos (`items`) y un pool de reserva (`backupItems`) disjunto:
    - Prioriza vídeos con `embedLikelyOk=True` en `items`.
    - Los vídeos dudosos (`embedLikelyOk=False`) pasan a `backupItems` SI ya hay suficientes vídeos
      confirmados; si hay pocos confirmados (ej. bloqueo anti-bot), se promueven automáticamente a `items`
      para garantizar siempre un pool amplio de vídeos antes que carpetas o sonidos.
    """
    primary_ids = {item["id"] for item in primary_items}
    backup_items: list[dict[str, Any]] = []
    backup_ids: set[str] = set()

    for item in overflow_items:
        if item["id"] not in primary_ids and item["id"] not in backup_ids:
            backup_items.append(item)
            backup_ids.add(item["id"])

    videos_in = [i for i in primary_items if i["type"] == "video"]
    sounds_in = [i for i in primary_items if i["type"] == "sound"]
    others_in = [i for i in primary_items if i["type"] not in ("video", "sound")]

    def split_media_pool(
        media_list: list[dict[str, Any]],
        min_confirmed_for_demote: int,
    ) -> list[dict[str, Any]]:
        if not media_list:
            return []
        confirmed = [i for i in media_list if i.get("embedLikelyOk", True)]
        uncertain = [i for i in media_list if not i.get("embedLikelyOk", True)]

        # Ordenar priorizando compartidos, superfavoritos y fecha más reciente
        sort_key = lambda x: (1 if len(x.get("owners", [])) > 1 else 0, 1 if x.get("isSuperFavorite") else 0, x.get("date") or "")
        confirmed.sort(key=sort_key, reverse=True)
        uncertain.sort(key=sort_key, reverse=True)

        kept_primary: list[dict[str, Any]] = list(confirmed)

        if uncertain:
            if len(confirmed) >= min_confirmed_for_demote:
                # Ya hay un pool amplio de confirmados -> reservar dudosos en backupItems
                for item in uncertain:
                    if item["id"] not in backup_ids:
                        backup_items.append(item)
                        backup_ids.add(item["id"])
            else:
                # Pocos/0 confirmados (p. ej. anti-bot) -> mantener la mayoría (~85%) en `items`
                # y reservar un ~15% en `backupItems` para reemplazos al vuelo
                reserve_n = 0
                if len(uncertain) >= 6:
                    reserve_n = min(max_backup_per_bucket * max(1, players_count), max(1, int(round(len(uncertain) * reserve_ratio))))
                    # Garantizar que al menos el 80% permanezca en el pool principal
                    reserve_n = min(reserve_n, max(0, len(uncertain) - max(4, int(len(uncertain) * 0.8))))
                if reserve_n > 0:
                    promote = uncertain[:-reserve_n]
                    demote = uncertain[-reserve_n:]
                else:
                    promote = uncertain
                    demote = []
                kept_primary.extend(promote)
                for item in demote:
                    if item["id"] not in backup_ids:
                        backup_items.append(item)
                        backup_ids.add(item["id"])

        return kept_primary

    min_confirmed_videos = max(40, players_count * 20)
    min_confirmed_sounds = max(12, players_count * 6)

    kept_videos = split_media_pool(videos_in, min_confirmed_videos)
    kept_sounds = split_media_pool(sounds_in, min_confirmed_sounds)
    working_primary = kept_videos + kept_sounds + others_in

    # Si algún tipo vídeo/sonido todavía no tiene reserva en backupItems (p. ej. sin --validate),
    # apartar un ~15% de ítems individuales recientes respetando siempre >= 80% en `items`.
    backup_bucket_counts: dict[tuple[str, str], int] = {}
    for item in backup_items:
        for owner in item.get("owners", []):
            key = (item["type"], owner)
            backup_bucket_counts[key] = backup_bucket_counts.get(key, 0) + 1

    by_bucket: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for item in working_primary:
        if item["type"] not in ("video", "sound"):
            continue
        if len(item.get("owners", [])) == 1 and not item.get("isSuperFavorite"):
            key = (item["type"], item["owners"][0])
            by_bucket.setdefault(key, []).append(item)

    moved_to_backup: set[str] = set()
    for (item_type, owner), bucket in by_bucket.items():
        if len(bucket) < 4:
            continue
        existing = backup_bucket_counts.get((item_type, owner), 0)
        desired = min(max_backup_per_bucket, max(1, int(round(len(bucket) * reserve_ratio))))
        needed = max(0, desired - existing)
        if needed <= 0:
            continue
        bucket_sorted = sorted(bucket, key=lambda x: x.get("date") or "", reverse=True)
        max_movable = max(0, len(bucket_sorted) - max(3, int(len(bucket_sorted) * 0.8)))
        take = min(needed, max_movable)
        for item in bucket_sorted[:take]:
            if item["id"] not in backup_ids:
                moved_to_backup.add(item["id"])
                backup_items.append(item)
                backup_ids.add(item["id"])

    final_primary = [item for item in working_primary if item["id"] not in moved_to_backup]
    backup_items.sort(
        key=lambda x: (1 if x["type"] == "video" else 0, 1 if x.get("embedLikelyOk", True) else 0, x.get("date") or "", x["id"]),
        reverse=True,
    )
    return final_primary, backup_items


def build_dataset_from_dir(
    input_dir: Path,
    validate: bool = False,
    workers: int = 8,
    cache_path: Path = DEFAULT_CACHE_FILE,
    max_videos_per_owner: int = 0,
    min_year: int = DEFAULT_MIN_YEAR,
    months: int = 0,
    refresh_cache: bool = False,
) -> dict[str, Any]:
    """Procesa todos los archivos JSON en `input_dir` y devuelve el dataset listo."""
    json_files = sorted(p for p in input_dir.glob("*.json") if p.is_file())
    if not json_files:
        raise FileNotFoundError(
            f"No se encontraron archivos .json en '{input_dir}'. "
            "Coloca los archivos NombreAmigo.json allí o usa --generate-sample."
        )

    videos: dict[str, dict[str, Any]] = {}
    collections: dict[str, dict[str, Any]] = {}
    sounds: dict[str, dict[str, Any]] = {}
    locations: dict[str, dict[str, Any]] = {}
    players: list[str] = []

    for json_file in json_files:
        friend_name = json_file.stem.strip()
        if not friend_name:
            continue
        print(f"[Lectura] Procesando {json_file.name} -> jugador '{friend_name}'...")
        raw_data = json.loads(json_file.read_text(encoding="utf-8"))
        if not isinstance(raw_data, dict):
            print(f"  [Aviso] {json_file.name} no tiene un objeto JSON en raíz, omitido.")
            continue
        players.append(friend_name)
        stats = ingest_friend_json(friend_name, raw_data, videos, collections, sounds, locations)
        print(
            f"  Guardados: {stats['favorites']} | Me gusta: {stats['likes']} | "
            f"Carpetas: {stats['collections']} | Sonidos: {stats['sounds']} | Ubicaciones: {stats['locations']}"
        )

    players = sorted(set(players), key=str.casefold)

    # Finalizar registros de vídeos
    video_items: list[dict[str, Any]] = []
    for record in videos.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        super_fav_owners: list[str] = []
        sources_set: set[str] = set()

        for owner in owners:
            od = owner_details[owner]
            if od["liked"]:
                sources_set.add("like")
            if od["saved"]:
                sources_set.add("favorite")
            if od["liked"] and od["saved"]:
                od["isSuperFavorite"] = True
                super_fav_owners.append(owner)
            else:
                od["isSuperFavorite"] = False

        temporal = finalize_temporal_fields(owner_details)
        has_like = "like" in sources_set
        has_favorite = "favorite" in sources_set
        if has_like and has_favorite:
            content_bucket = "both"
        elif has_favorite:
            content_bucket = "saved"
        else:
            content_bucket = "liked"

        video_items.append(
            {
                "id": record["id"],
                "videoId": record["videoId"],
                "type": "video",
                "url": record["url"],
                "embedUrl": record["embedUrl"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": sorted(sources_set),
                "hasLike": has_like,
                "hasFavorite": has_favorite,
                "contentBucket": content_bucket,
                "isSuperFavorite": len(super_fav_owners) > 0,
                "superFavoriteOwners": super_fav_owners,
                **temporal,
            }
        )

    # Finalizar carpetas, sonidos y ubicaciones
    collection_items: list[dict[str, Any]] = []
    for record in collections.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        collection_items.append(
            {
                "id": record["id"],
                "type": "collection",
                "name": record["name"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["collection"],
                "contentBucket": "special",
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    sound_items: list[dict[str, Any]] = []
    for record in sounds.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        sound_items.append(
            {
                "id": record["id"],
                "soundId": record["soundId"],
                "type": "sound",
                "url": record["url"],
                "title": record["title"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["sound"],
                "contentBucket": "special",
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    location_items: list[dict[str, Any]] = []
    for record in locations.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        location_items.append(
            {
                "id": record["id"],
                "type": "location",
                "name": record["name"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["location"],
                "contentBucket": "special",
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    # Filtro de antigüedad (se aplica ANTES de validar por red para ahorrar peticiones y descartar ítems viejos)
    filtered_old_total = 0
    if min_year > 0 or months > 0:
        video_items, old_v = filter_items_by_recency(video_items, min_year=min_year, months=months)
        collection_items, old_c = filter_items_by_recency(collection_items, min_year=min_year, months=months)
        sound_items, old_s = filter_items_by_recency(sound_items, min_year=min_year, months=months)
        location_items, old_l = filter_items_by_recency(location_items, min_year=min_year, months=months)
        filtered_old_total = old_v + old_c + old_s + old_l
        criteria_parts = []
        if min_year > 0:
            criteria_parts.append(f"año >= {min_year}")
        if months > 0:
            criteria_parts.append(f"últimos {months} meses")
        print(
            f"[Antigüedad] Filtro ({', '.join(criteria_parts)}): "
            f"descartados {filtered_old_total} ítems antiguos "
            f"(vídeos: {old_v}, sonidos: {old_s}, carpetas: {old_c}, ubicaciones: {old_l})."
        )
        if not video_items and old_v > 0:
            print("  [Aviso] Todos los vídeos fueron filtrados por antigüedad. Prueba --min-year 0 o --all-years.")

    # Ordenar vídeos priorizando los más recientes antes del recorte opcional
    video_items.sort(key=lambda x: (x.get("date") or "", x["id"]), reverse=True)

    overflow_videos: list[dict[str, Any]] = []
    if max_videos_per_owner > 0:
        before = len(video_items)
        video_items, overflow_videos = cap_videos_per_owner(video_items, max_videos_per_owner)
        print(
            f"[Límite] Vídeos ajustados de {before} a {len(video_items)} "
            f"(max {max_videos_per_owner}/jugador; {len(overflow_videos)} guardados en reserva)."
        )

    removed_invalid_videos = 0
    removed_invalid_sounds = 0
    uncertain_videos = 0
    uncertain_sounds = 0
    if validate:
        if video_items or overflow_videos:
            combined_videos = video_items + overflow_videos
            validated_videos, removed_invalid_videos, uncertain_videos = apply_oembed_validation(
                combined_videos,
                workers=workers,
                cache_path=cache_path,
                refresh_cache=refresh_cache,
            )
            primary_vid_ids = {v["id"] for v in video_items}
            video_items = [v for v in validated_videos if v["id"] in primary_vid_ids]
            overflow_videos = [v for v in validated_videos if v["id"] not in primary_vid_ids]

        if sound_items:
            sound_items, removed_invalid_sounds, uncertain_sounds = apply_sound_validation(
                sound_items,
                workers=workers,
                cache_path=cache_path,
                refresh_cache=refresh_cache,
            )
    else:
        for item in video_items + overflow_videos + sound_items:
            item["embedLikelyOk"] = True

    combined_primary = video_items + collection_items + sound_items + location_items
    all_items, backup_items = partition_backup_pool(
        combined_primary,
        overflow_videos,
        players_count=max(1, len(players)),
    )

    # Ordenar colocando vídeos primero (y los más recientes / embedLikelyOk arriba)
    type_priority = {"video": 0, "sound": 1, "collection": 2, "location": 3}
    all_items.sort(
        key=lambda x: (
            -type_priority.get(x["type"], 9),
            1 if x.get("embedLikelyOk", True) else 0,
            x.get("date") or "",
            x["id"],
        ),
        reverse=True,
    )

    combined_for_meta = all_items + backup_items
    years_set: set[int] = set()
    for item in combined_for_meta:
        if item.get("year"):
            years_set.add(int(item["year"]))
        for od in item.get("ownerDetails", {}).values():
            if od.get("year"):
                years_set.add(int(od["year"]))

    final_videos = [i for i in all_items if i["type"] == "video"]
    backup_videos = [i for i in backup_items if i["type"] == "video"]
    backup_sounds = [i for i in backup_items if i["type"] == "sound"]
    final_liked_videos = sum(1 for v in final_videos if v.get("hasLike") or "like" in v.get("sources", []))
    final_saved_videos = sum(1 for v in final_videos if v.get("hasFavorite") or "favorite" in v.get("sources", []))
    final_special_items = sum(1 for i in all_items if i["type"] in ("collection", "sound", "location"))

    dataset = {
        "version": 3,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "filtersApplied": {
            "minYear": min_year if min_year > 0 else None,
            "months": months if months > 0 else None,
            "validated": validate,
        },
        "players": players,
        "years": sorted(years_set, reverse=True),
        "stats": {
            "totalItems": len(all_items),
            "backupItems": len(backup_items),
            "videos": len(final_videos),
            "likedVideos": final_liked_videos,
            "savedVideos": final_saved_videos,
            "specialItems": final_special_items,
            "videosLikelyOk": sum(1 for v in final_videos if v.get("embedLikelyOk", True)),
            "videosUncertain": sum(1 for v in final_videos if not v.get("embedLikelyOk", True)),
            "backupVideos": len(backup_videos),
            "backupSounds": len(backup_sounds),
            "sharedVideos": sum(1 for v in final_videos if len(v["owners"]) > 1),
            "superFavorites": sum(1 for v in final_videos if v["isSuperFavorite"]),
            "collections": sum(1 for i in all_items if i["type"] == "collection"),
            "sounds": sum(1 for i in all_items if i["type"] == "sound"),
            "locations": sum(1 for i in all_items if i["type"] == "location"),
            "madrugadaItems": sum(1 for i in all_items if i.get("isMadrugada")),
            "filteredOldItems": filtered_old_total,
            "removedInvalidVideos": removed_invalid_videos,
            "removedInvalidSounds": removed_invalid_sounds,
            "uncertainVideosTotal": uncertain_videos,
            "uncertainSoundsTotal": uncertain_sounds,
        },
        "items": all_items,
        "backupItems": backup_items,
    }
    return dataset


def create_sample_raw_exports() -> dict[str, dict[str, Any]]:
    """
    Genera estructuras exactas de `user_data_tiktok.json` para 6 amigos ficticios
    con solapamientos, superfavoritos, modo madrugada, carpetas, sonidos y ubicaciones.
    """
    # Incluye el ID oficial de ejemplo de la documentación de TikTok Embeds (6718335390845095173)
    # y una colección realista de IDs numéricos simulados para probar el pipeline completo.
    friends = ["Pablo", "Sergio", "Adriana", "Lucía", "Carlos", "Marta"]
    raw: dict[str, dict[str, Any]] = {
        name: {
            "Likes and Favorites": {
                "Favorite Videos": {"FavoriteVideoList": []},
                "Like List": {"ItemFavoriteList": []},
                "Favorite Collection": {"FavoriteCollectionList": []},
                "Favorite Sounds": {"FavoriteSoundList": []},
                "Favorite Location": {"FavoriteLocationList": []},
            }
        }
        for name in friends
    }

    def add_fav(friend: str, vid: str, dt: str) -> None:
        raw[friend]["Likes and Favorites"]["Favorite Videos"]["FavoriteVideoList"].append(
            {"Date": dt, "Link": f"https://www.tiktokv.com/share/video/{vid}/"}
        )

    def add_like(friend: str, vid: str, dt: str) -> None:
        raw[friend]["Likes and Favorites"]["Like List"]["ItemFavoriteList"].append(
            {"date": dt, "link": f"https://www.tiktokv.com/share/video/{vid}/"}
        )

    def add_collection(friend: str, name: str, dt: str) -> None:
        raw[friend]["Likes and Favorites"]["Favorite Collection"]["FavoriteCollectionList"].append(
            {"Date": dt, "FavoriteCollection": name}
        )

    def add_sound(friend: str, slug: str, sid: str, dt: str) -> None:
        raw[friend]["Likes and Favorites"]["Favorite Sounds"]["FavoriteSoundList"].append(
            {"Date": dt, "Link": f"https://www.tiktok.com/music/{slug}-{sid}"}
        )

    def add_location(friend: str, place: str, dt: str) -> None:
        raw[friend]["Likes and Favorites"]["Favorite Location"]["FavoriteLocationList"].append(
            {"Date": dt, "FavoriteLocation": place}
        )

    # --- Vídeos compartidos y superfavoritos (para validar agrupación + x2 + madrugada) ---
    # 1) Vídeo oficial de ejemplo de TikTok docs — compartido por Pablo (Superfavorito!) y Adriana
    add_like("Pablo", "6718335390845095173", "2025-02-14 02:41:12")
    add_fav("Pablo", "6718335390845095173", "2025-02-14 02:41:45")
    add_like("Adriana", "6718335390845095173", "2025-02-15 18:10:05")

    # 2) Vídeo compartido por 3 amigos (Sergio, Carlos, Marta) — Sergio Superfavorito
    add_like("Sergio", "7345120987654321001", "2025-05-03 03:18:22")
    add_fav("Sergio", "7345120987654321001", "2025-05-03 03:19:00")
    add_like("Carlos", "7345120987654321001", "2025-05-04 14:22:11")
    add_fav("Marta", "7345120987654321001", "2025-05-05 21:05:30")

    # 3) Compartido por 4 amigos (el clásico viral del grupo)
    add_like("Pablo", "7389012345678901002", "2025-07-19 23:40:10")
    add_like("Sergio", "7389012345678901002", "2025-07-20 01:15:44")
    add_fav("Lucía", "7389012345678901002", "2025-07-20 01:28:09")
    add_like("Adriana", "7389012345678901002", "2025-07-20 11:02:51")

    # 4) Compartido por Lucía y Marta (ambas Superfavorito!)
    add_like("Lucía", "7412345678901234003", "2025-09-11 20:15:00")
    add_fav("Lucía", "7412345678901234003", "2025-09-11 20:15:20")
    add_like("Marta", "7412345678901234003", "2025-09-12 04:05:19")
    add_fav("Marta", "7412345678901234003", "2025-09-12 04:05:40")

    # 5) Compartido por Pablo y Carlos
    add_fav("Pablo", "7429876543210987004", "2024-11-28 02:55:10")
    add_like("Carlos", "7429876543210987004", "2024-11-29 19:33:12")

    # 6) Compartido por Adriana y Sergio
    add_like("Adriana", "7450112233445566005", "2026-01-09 16:45:00")
    add_fav("Sergio", "7450112233445566005", "2026-01-10 02:11:04")

    # 7) Compartido por Marta, Carlos y Pablo
    add_like("Marta", "7461223344556677006", "2026-02-18 22:14:33")
    add_like("Carlos", "7461223344556677006", "2026-02-19 03:49:21")
    add_fav("Pablo", "7461223344556677006", "2026-02-19 13:10:02")

    # 8) Compartido por Lucía y Adriana
    add_fav("Lucía", "7311223344556677007", "2024-06-14 17:30:11")
    add_like("Adriana", "7311223344556677007", "2024-06-15 05:12:48")

    # --- Superfavoritos individuales (x2) ---
    solo_superfavs = [
        ("Pablo", "7472000000000000101", "2025-10-02 03:33:10"),
        ("Adriana", "7472000000000000102", "2025-11-14 21:44:12"),
        ("Carlos", "7472000000000000103", "2024-08-22 04:20:55"),
        ("Marta", "7472000000000000104", "2026-03-04 12:15:30"),
        ("Lucía", "7472000000000000105", "2025-04-17 01:47:09"),
        ("Sergio", "7472000000000000106", "2024-12-31 02:05:00"),
    ]
    for friend, vid, dt in solo_superfavs:
        add_like(friend, vid, dt)
        add_fav(friend, vid, dt)

    # --- Vídeos individuales variados (Me gusta o Guardados, distintos años y horas) ---
    solo_videos = [
        ("Pablo", "like", "7390000000000000201", "2024-03-11 19:22:01"),
        ("Pablo", "fav", "7480000000000000202", "2026-01-25 01:58:14"),
        ("Pablo", "like", "7320000000000000203", "2023-11-05 15:40:00"),
        ("Sergio", "fav", "7390000000000000204", "2024-09-19 22:18:45"),
        ("Sergio", "like", "7480000000000000205", "2025-12-03 04:41:27"),
        ("Sergio", "like", "7320000000000000206", "2023-08-14 13:05:19"),
        ("Adriana", "fav", "7390000000000000207", "2025-01-21 18:55:10"),
        ("Adriana", "like", "7480000000000000208", "2026-04-02 02:19:33"),
        ("Adriana", "fav", "7320000000000000209", "2023-10-29 20:11:44"),
        ("Lucía", "like", "7390000000000000210", "2024-07-08 16:04:51"),
        ("Lucía", "fav", "7480000000000000211", "2026-02-11 03:08:12"),
        ("Lucía", "like", "7320000000000000212", "2023-12-18 23:49:00"),
        ("Carlos", "fav", "7390000000000000213", "2025-03-27 11:32:08"),
        ("Carlos", "like", "7480000000000000214", "2026-03-19 05:25:40"),
        ("Carlos", "like", "7320000000000000215", "2023-09-02 14:17:26"),
        ("Marta", "fav", "7390000000000000216", "2024-10-15 21:00:12"),
        ("Marta", "like", "7480000000000000217", "2025-08-06 01:32:54"),
        ("Marta", "fav", "7320000000000000218", "2024-02-14 17:45:30"),
    ]
    for friend, kind, vid, dt in solo_videos:
        if kind == "like":
            add_like(friend, vid, dt)
        else:
            add_fav(friend, vid, dt)

    # --- Carpetas de Favoritos ---
    sample_collections = [
        ("Pablo", "Compartido silencioso 🤐", "2025-06-12 02:14:00"),
        ("Sergio", "Memes para las 3AM 💀", "2025-03-04 03:11:20"),
        ("Adriana", "Outfits que jamás me pondré ✨", "2025-09-21 19:40:10"),
        ("Lucía", "Recetas que nunca haré 🍝", "2024-11-10 21:15:00"),
        ("Marta", "Recetas que nunca haré 🍝", "2025-01-18 18:22:00"),  # ¡Carpeta compartida!
        ("Carlos", "Gym motivación falsa 💪", "2026-01-04 07:45:00"),
        ("Marta", "Perritos gordos 🐶", "2025-07-02 23:05:12"),
        ("Pablo", "Planes imposibles con el grupo ✈️", "2025-08-19 01:40:33"),
        ("Lucía", "Indirectas muy directas 👀", "2026-02-27 02:51:09"),
    ]
    for friend, name, dt in sample_collections:
        add_collection(friend, name, dt)

    # --- Sonidos Guardados ---
    sample_sounds = [
        ("Pablo", "sonido-original-ibiza-sunset-remix", "7290011223344556601", "2025-07-15 20:10:00"),
        ("Adriana", "sonido-original-ibiza-sunset-remix", "7290011223344556601", "2025-07-16 01:30:00"),
        ("Sergio", "pedro-pedro-racoon-techno-edit", "7355667788990011202", "2024-05-19 02:22:18"),
        ("Lucía", "dramatic-violin-plot-twist", "7388112233445566703", "2025-10-08 16:40:00"),
        ("Carlos", "phonk-gym-pr-2025-slowed", "7411998877665544804", "2025-11-29 19:05:44"),
        ("Marta", "acoustic-rain-cozy-coffee-loop", "7444556677889900905", "2026-01-30 03:45:12"),
    ]
    for friend, slug, sid, dt in sample_sounds:
        add_sound(friend, slug, sid, dt)

    # --- Ubicaciones Guardadas ---
    sample_locations = [
        ("Pablo", "Cala Comte, Ibiza", "2025-06-28 18:05:00"),
        ("Sergio", "Cala Comte, Ibiza", "2025-06-29 01:20:00"),
        ("Adriana", "Bunkers del Carmel, Barcelona", "2025-04-12 20:40:00"),
        ("Lucía", "Churrería San Ginés, Madrid", "2024-12-07 05:15:00"),
        ("Carlos", "Mirador de San Nicolás, Granada", "2025-09-05 21:30:00"),
        ("Marta", "Playa de las Catedrales, Lugo", "2026-02-10 14:50:00"),
    ]
    for friend, place, dt in sample_locations:
        add_location(friend, place, dt)

    return raw


def build_sample_dataset(
    output_file: Path,
    write_raw_dir: Path | None = None,
    min_year: int = DEFAULT_MIN_YEAR,
    months: int = 0,
) -> dict[str, Any]:
    """Genera el dataset de ejemplo pasando por el pipeline exacto de ingestión."""
    import tempfile

    raw_exports = create_sample_raw_exports()
    if write_raw_dir is not None:
        write_raw_dir.mkdir(parents=True, exist_ok=True)
        for friend, payload in raw_exports.items():
            (write_raw_dir / f"{friend}.json").write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        dataset = build_dataset_from_dir(write_raw_dir, validate=False, min_year=min_year, months=months)
    else:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            for friend, payload in raw_exports.items():
                (tmp_path / f"{friend}.json").write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            dataset = build_dataset_from_dir(tmp_path, validate=False, min_year=min_year, months=months)

    dataset["isSampleData"] = True
    output_file.parent.mkdir(parents=True, exist_ok=True)
    output_file.write_text(json.dumps(dataset, ensure_ascii=False, indent=2), encoding="utf-8")
    return dataset


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Preprocesa los JSON de TikTok de amigos en docs/data/game_data.json para PabloTok."
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=DEFAULT_INPUT_DIR,
        help=f"Carpeta con archivos NombreAmigo.json (por defecto: {DEFAULT_INPUT_DIR})",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_FILE,
        help=f"Archivo de salida JSON (por defecto: {DEFAULT_OUTPUT_FILE})",
    )
    parser.add_argument(
        "--min-year",
        type=int,
        default=None,
        help=(
            f"Año mínimo para filtrar ítems antiguos (por defecto: {DEFAULT_MIN_YEAR}; "
            "usa 0 o --all-years para no filtrar por año)."
        ),
    )
    parser.add_argument(
        "--months",
        type=int,
        default=0,
        help="Alternativa/complemento: conservar solo ítems de los últimos N meses (ej. --months 18).",
    )
    parser.add_argument(
        "--all-years",
        action="store_true",
        help="Desactiva el filtro de antigüedad por defecto e incluye ítems de todos los años.",
    )
    parser.add_argument(
        "--validate",
        action="store_true",
        help="Valida vídeos (oEmbed) y sonidos sin borrar en bloque ante bloqueos anti-bot (marca embedLikelyOk).",
    )
    parser.add_argument(
        "--refresh-cache",
        action="store_true",
        help="Ignora la caché local de validación y vuelve a comprobar todos los vídeos y sonidos.",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=8,
        help="Número de hilos paralelos para --validate (por defecto: 8).",
    )
    parser.add_argument(
        "--cache",
        type=Path,
        default=DEFAULT_CACHE_FILE,
        help=f"Ruta del archivo caché de validación (por defecto: {DEFAULT_CACHE_FILE}).",
    )
    parser.add_argument(
        "--max-videos-per-owner",
        type=int,
        default=0,
        help="Límite opcional de vídeos por amigo (0 = sin límite; prioriza recientes, compartidos y superfavoritos).",
    )
    parser.add_argument(
        "--generate-sample",
        action="store_true",
        help="Genera un docs/data/game_data.json de ejemplo con datos simulados sin necesitar raw_jsons/.",
    )

    args = parser.parse_args()

    # Resolver política de antigüedad por defecto
    if args.all_years:
        effective_min_year = 0
        effective_months = 0
    else:
        effective_months = max(0, int(args.months or 0))
        if args.min_year is not None:
            effective_min_year = max(0, int(args.min_year))
        elif effective_months > 0:
            # Si el usuario pidió explícitamente --months N sin --min-year, manda la ventana de meses
            effective_min_year = 0
        else:
            effective_min_year = DEFAULT_MIN_YEAR

    try:
        if args.generate_sample:
            print("[Sample] Generando dataset de demostración para PabloTok...")
            dataset = build_sample_dataset(
                args.output,
                min_year=effective_min_year,
                months=effective_months,
            )
        else:
            dataset = build_dataset_from_dir(
                input_dir=args.input,
                validate=args.validate,
                workers=args.workers,
                cache_path=args.cache,
                max_videos_per_owner=args.max_videos_per_owner,
                min_year=effective_min_year,
                months=effective_months,
                refresh_cache=args.refresh_cache,
            )
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(dataset, ensure_ascii=False, indent=2), encoding="utf-8")

        stats = dataset["stats"]
        print("\n=== Resumen de game_data.json ===")
        print(f"Archivo generado : {args.output}")
        print(f"Jugadores ({len(dataset['players'])}): {', '.join(dataset['players'])}")
        print(f"Años disponibles : {', '.join(str(y) for y in dataset['years']) or 'N/A'}")
        print(f"Total ítems      : {stats['totalItems']} en items (+ {stats['backupItems']} en backupItems)")
        print(
            f"  - Vídeos       : {stats['videos']} en items "
            f"(Me gusta: {stats['likedVideos']}, Guardados: {stats['savedVideos']}, "
            f"OK: {stats['videosLikelyOk']}, dudosos: {stats['videosUncertain']}) | "
            f"{stats['backupVideos']} en backupItems "
            f"(compartidos: {stats['sharedVideos']}, superfavoritos x2: {stats['superFavorites']})"
        )
        print(
            f"  - Especiales   : {stats['specialItems']} en items "
            f"(Carpetas: {stats['collections']}, Sonidos: {stats['sounds']} + {stats['backupSounds']} reserva, Ubicaciones: {stats['locations']})"
        )
        print(f"  - Madrugada    : {stats['madrugadaItems']}")
        if stats.get("filteredOldItems"):
            print(f"  - Descartados por antigüedad : {stats['filteredOldItems']}")
        if args.validate:
            print(f"  - Vídeos eliminados (404/no disp.)  : {stats['removedInvalidVideos']}")
            print(f"  - Sonidos eliminados (404/no disp.) : {stats['removedInvalidSounds']}")
        return 0
    except FileNotFoundError as exc:
        print(f"[Error] {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(f"[Error inesperado] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
