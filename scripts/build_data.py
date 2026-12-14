#!/usr/bin/env python3
"""
PabloTok — Preprocesador de exports de datos de TikTok (`user_data_tiktok.json`).

Lee todos los archivos `<NombreAmigo>.json` en `raw_jsons/` (por defecto),
limpia, agrupa y enriquece vídeos, carpetas de favoritos, sonidos y ubicaciones,
y genera `docs/data/game_data.json` listo para GitHub Pages y el Worker.

Ejemplos de uso:
  python scripts/build_data.py
  python scripts/build_data.py --validate
  python scripts/build_data.py --input raw_jsons --output docs/data/game_data.json --validate --workers 8
  python scripts/build_data.py --generate-sample
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_INPUT_DIR = ROOT_DIR / "raw_jsons"
DEFAULT_OUTPUT_FILE = ROOT_DIR / "docs" / "data" / "game_data.json"
DEFAULT_CACHE_FILE = ROOT_DIR / "scripts" / ".oembed_cache.json"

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


def validate_video_oembed(video_id: str, timeout: float = 8.0) -> dict[str, Any]:
    """Comprueba mediante TikTok oEmbed si el vídeo sigue siendo público."""
    oembed_url = (
        "https://www.tiktok.com/oembed?url="
        + urllib.parse.quote(f"https://www.tiktok.com/@tiktok/video/{video_id}", safe="")
    )
    req = urllib.request.Request(
        oembed_url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; PabloTokDataBuilder/1.0)",
            "Accept": "application/json",
        },
    )

    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status != 200:
                    return {"valid": False, "status": resp.status}
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
                if isinstance(payload, dict) and payload.get("html"):
                    return {
                        "valid": True,
                        "title": (payload.get("title") or "").strip()[:140],
                        "authorName": (payload.get("author_name") or "").strip()[:80],
                    }
                return {"valid": False, "status": 200}
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503, 504) and attempt == 0:
                time.sleep(1.2)
                continue
            return {"valid": False, "status": err.code}
        except Exception as exc:  # noqa: BLE001
            if attempt == 0:
                time.sleep(0.5)
                continue
            return {"valid": False, "error": str(exc)}
    return {"valid": False}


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


def apply_oembed_validation(
    video_items: list[dict[str, Any]],
    workers: int,
    cache_path: Path,
    timeout: float = 8.0,
) -> tuple[list[dict[str, Any]], int]:
    """Filtra los vídeos eliminados/privados usando la API pública oEmbed de TikTok."""
    cache = load_oembed_cache(cache_path)
    to_check = [item["videoId"] for item in video_items if item["videoId"] not in cache]

    if to_check:
        print(f"[oEmbed] Validando {len(to_check)} vídeos nuevos (en caché: {len(video_items) - len(to_check)})...")
        done = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as executor:
            future_map = {executor.submit(validate_video_oembed, vid, timeout): vid for vid in to_check}
            for future in concurrent.futures.as_completed(future_map):
                vid = future_map[future]
                cache[vid] = future.result()
                done += 1
                if done % 25 == 0 or done == len(to_check):
                    print(f"[oEmbed] Progreso: {done}/{len(to_check)}")
        save_oembed_cache(cache_path, cache)
    else:
        print(f"[oEmbed] Todos los {len(video_items)} vídeos ya estaban en caché.")

    kept: list[dict[str, Any]] = []
    removed = 0
    for item in video_items:
        result = cache.get(item["videoId"], {})
        if result.get("valid"):
            if result.get("title"):
                item["title"] = result["title"]
            if result.get("authorName"):
                item["authorName"] = result["authorName"]
            kept.append(item)
        else:
            removed += 1

    print(f"[oEmbed] Vídeos válidos: {len(kept)} | Descartados: {removed}")
    return kept, removed


def cap_videos_per_owner(video_items: list[dict[str, Any]], max_per_owner: int) -> list[dict[str, Any]]:
    """
    Si se especifica --max-videos-per-owner, mantiene siempre los vídeos compartidos
    y superfavoritos, y limita el resto por dueño priorizando los más recientes.
    """
    if max_per_owner <= 0:
        return video_items

    priority = [v for v in video_items if len(v["owners"]) > 1 or v["isSuperFavorite"]]
    regular = [v for v in video_items if len(v["owners"]) == 1 and not v["isSuperFavorite"]]
    regular.sort(key=lambda x: x.get("date") or "", reverse=True)

    counts: dict[str, int] = {}
    kept = list(priority)
    for item in priority:
        for owner in item["owners"]:
            counts[owner] = counts.get(owner, 0) + 1

    for item in regular:
        owner = item["owners"][0]
        if counts.get(owner, 0) < max_per_owner:
            kept.append(item)
            counts[owner] = counts.get(owner, 0) + 1

    return kept


def build_dataset_from_dir(
    input_dir: Path,
    validate: bool = False,
    workers: int = 8,
    cache_path: Path = DEFAULT_CACHE_FILE,
    max_videos_per_owner: int = 0,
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
                "isSuperFavorite": len(super_fav_owners) > 0,
                "superFavoriteOwners": super_fav_owners,
                **temporal,
            }
        )

    if max_videos_per_owner > 0:
        before = len(video_items)
        video_items = cap_videos_per_owner(video_items, max_videos_per_owner)
        print(f"[Límite] Vídeos ajustados de {before} a {len(video_items)} (max {max_videos_per_owner}/jugador).")

    removed_invalid = 0
    if validate and video_items:
        video_items, removed_invalid = apply_oembed_validation(video_items, workers=workers, cache_path=cache_path)

    # Finalizar carpetas, sonidos y ubicaciones
    other_items: list[dict[str, Any]] = []

    for record in collections.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        other_items.append(
            {
                "id": record["id"],
                "type": "collection",
                "name": record["name"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["collection"],
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    for record in sounds.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        other_items.append(
            {
                "id": record["id"],
                "soundId": record["soundId"],
                "type": "sound",
                "url": record["url"],
                "title": record["title"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["sound"],
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    for record in locations.values():
        owner_details = record["ownerDetails"]
        owners = sorted(owner_details.keys(), key=str.casefold)
        temporal = finalize_temporal_fields(owner_details)
        other_items.append(
            {
                "id": record["id"],
                "type": "location",
                "name": record["name"],
                "owners": owners,
                "ownerDetails": owner_details,
                "sources": ["location"],
                "isSuperFavorite": False,
                "superFavoriteOwners": [],
                **temporal,
            }
        )

    all_items = video_items + other_items
    all_items.sort(key=lambda x: (x["type"], x.get("date") or "", x["id"]))

    years_set: set[int] = set()
    for item in all_items:
        if item.get("year"):
            years_set.add(int(item["year"]))
        for od in item.get("ownerDetails", {}).values():
            if od.get("year"):
                years_set.add(int(od["year"]))

    dataset = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "players": players,
        "years": sorted(years_set, reverse=True),
        "stats": {
            "totalItems": len(all_items),
            "videos": len(video_items),
            "sharedVideos": sum(1 for v in video_items if len(v["owners"]) > 1),
            "superFavorites": sum(1 for v in video_items if v["isSuperFavorite"]),
            "collections": sum(1 for i in other_items if i["type"] == "collection"),
            "sounds": sum(1 for i in other_items if i["type"] == "sound"),
            "locations": sum(1 for i in other_items if i["type"] == "location"),
            "madrugadaItems": sum(1 for i in all_items if i.get("isMadrugada")),
            "removedInvalidVideos": removed_invalid,
        },
        "items": all_items,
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


def build_sample_dataset(output_file: Path, write_raw_dir: Path | None = None) -> dict[str, Any]:
    """Genera el dataset de ejemplo pasando por el pipeline exacto de ingestión."""
    import tempfile

    raw_exports = create_sample_raw_exports()
    if write_raw_dir is not None:
        write_raw_dir.mkdir(parents=True, exist_ok=True)
        for friend, payload in raw_exports.items():
            (write_raw_dir / f"{friend}.json").write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        dataset = build_dataset_from_dir(write_raw_dir, validate=False)
    else:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            for friend, payload in raw_exports.items():
                (tmp_path / f"{friend}.json").write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            dataset = build_dataset_from_dir(tmp_path, validate=False)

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
        "--validate",
        action="store_true",
        help="Comprueba vía TikTok oEmbed que cada vídeo siga siendo público antes de incluirlo.",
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
        help=f"Ruta del archivo caché de oEmbed (por defecto: {DEFAULT_CACHE_FILE}).",
    )
    parser.add_argument(
        "--max-videos-per-owner",
        type=int,
        default=0,
        help="Límite opcional de vídeos por amigo (0 = sin límite; prioriza compartidos y superfavoritos).",
    )
    parser.add_argument(
        "--generate-sample",
        action="store_true",
        help="Genera un docs/data/game_data.json de ejemplo con datos simulados sin necesitar raw_jsons/.",
    )

    args = parser.parse_args()

    try:
        if args.generate_sample:
            print("[Sample] Generando dataset de demostración para PabloTok...")
            dataset = build_sample_dataset(args.output)
        else:
            dataset = build_dataset_from_dir(
                input_dir=args.input,
                validate=args.validate,
                workers=args.workers,
                cache_path=args.cache,
                max_videos_per_owner=args.max_videos_per_owner,
            )
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(dataset, ensure_ascii=False, indent=2), encoding="utf-8")

        stats = dataset["stats"]
        print("\n=== Resumen de game_data.json ===")
        print(f"Archivo generado : {args.output}")
        print(f"Jugadores ({len(dataset['players'])}): {', '.join(dataset['players'])}")
        print(f"Años disponibles : {', '.join(str(y) for y in dataset['years']) or 'N/A'}")
        print(f"Total ítems      : {stats['totalItems']}")
        print(f"  - Vídeos       : {stats['videos']} (compartidos: {stats['sharedVideos']}, superfavoritos x2: {stats['superFavorites']})")
        print(f"  - Carpetas     : {stats['collections']}")
        print(f"  - Sonidos      : {stats['sounds']}")
        print(f"  - Ubicaciones  : {stats['locations']}")
        print(f"  - Madrugada    : {stats['madrugadaItems']}")
        return 0
    except FileNotFoundError as exc:
        print(f"[Error] {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(f"[Error inesperado] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
