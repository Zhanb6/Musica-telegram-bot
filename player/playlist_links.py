"""Bounded public playlist metadata, without account credentials or audio downloads."""

import asyncio
import base64
import ipaddress
import json
import re
import time
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit

import aiohttp

from .store import PlayerError
from .transfer import MAX_TRACKS, playlist, record


MAX_PAGE_BYTES = 4 * 1024 * 1024
MAX_TOTAL_BYTES = 12 * 1024 * 1024
SPOTIFY_HOSTS = {"open.spotify.com", "spotify.link"}
YANDEX_HOSTS = {f"music.yandex.{suffix}" for suffix in ("ru", "com", "kz", "by", "uz")}
APPLE_HOSTS = {"music.apple.com"}
SPOTIFY_QUERY_URL = "https://api-partner.spotify.com/pathfinder/v2/query"
SPOTIFY_PLAYLIST_QUERY = "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf"


def unavailable(message="Плейлист недоступен. Проверь, что он открыт для всех, и попробуй ещё раз."):
    raise PlayerError(422, "playlist_unavailable", message)


def normalize_link(value, *, internal=False):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 2048:
        raise PlayerError(400, "invalid_playlist_link", "Вставь ссылку на плейлист Spotify, Яндекс Музыки или Apple Music.")
    value = value.strip()
    if any(ord(char) < 33 for char in value) or "\\" in value:
        raise PlayerError(400, "invalid_playlist_link", "Не удалось прочитать ссылку на плейлист.")
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
        if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port or parsed.fragment:
            raise ValueError
        if not host or parsed.netloc.casefold() != host or "%" in parsed.netloc:
            raise ValueError
        path = unquote(parsed.path)
        if "%" in path or "\\" in path or any(ord(char) < 32 for char in path) or any(part in {".", ".."} for part in path.split("/")):
            raise ValueError
        if host == "spotify.link" and re.fullmatch(r"/[A-Za-z0-9_-]{3,128}/?", path):
            return {"service": "spotify", "id": None, "url": f"https://{host}{path.rstrip('/')}"}
        match = re.fullmatch(r"/(?:intl-[a-z]{2}/|embed/)?playlist/([A-Za-z0-9]{22})/?", path)
        if host == "open.spotify.com" and match:
            identity = match[1]
            embed = internal and path.startswith("/embed/")
            return {"service": "spotify", "id": identity, "url": f"https://{host}/{'embed/' if embed else ''}playlist/{identity}"}
        if host in YANDEX_HOSTS:
            match = re.fullmatch(r"/playlists/([A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12})/?", path)
            if match:
                return {"service": "yandex", "id": match[1].lower(), "url": f"https://{host}/playlists/{match[1].lower()}"}
            match = re.fullmatch(r"/users/([A-Za-z0-9_.-]{1,100})/playlists/(\d{1,12})/?", path)
            if match:
                return {"service": "yandex", "id": f"{match[1]}:{match[2]}", "owner": match[1], "kind": match[2],
                        "url": f"https://{host}/users/{match[1]}/playlists/{match[2]}"}
        if internal and host == "api.music.yandex.net":
            match = re.fullmatch(r"/users/([A-Za-z0-9_.-]{1,100})/playlists/(\d{1,12})", path)
            if match:
                return {"service": "yandex", "id": f"{match[1]}:{match[2]}", "url": f"https://{host}{path}"}
        match = re.fullmatch(r"/([a-z]{2})/playlist/(?:[^/]{1,500}/)?(pl\.[A-Za-z0-9-]{5,100})/?", path)
        if host in APPLE_HOSTS and match:
            return {"service": "apple", "id": match[2], "storefront": match[1], "url": f"https://{host}{parsed.path.rstrip('/')}"}
    except (ValueError, UnicodeError):
        pass
    raise PlayerError(400, "invalid_playlist_link", "Нужна HTTPS-ссылка именно на плейлист Spotify, Яндекс Музыки или Apple Music.")


class PublicResolver(aiohttp.resolver.DefaultResolver):
    async def resolve(self, host, port=0, family=0):
        answers = await super().resolve(host, port, family)
        if not answers:
            raise OSError("No public address")
        for answer in answers:
            address = ipaddress.ip_address(answer["host"])
            if not address.is_global or address.is_multicast or address.is_reserved:
                raise OSError("Non-public address")
        return answers


class Scripts(HTMLParser):
    def __init__(self, text):
        super().__init__(convert_charrefs=False)
        self.scripts, self.current, self.parts = [], None, []
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.current, self.parts = dict(attrs), []

    def handle_data(self, data):
        if self.current is not None:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.current is not None:
            self.scripts.append((self.current, "".join(self.parts)))
            self.current, self.parts = None, []

    def by_id(self, identity):
        return next((text for attrs, text in self.scripts if attrs.get("id") == identity), None)


def count(value):
    return value if type(value) is int and 0 <= value <= 1_000_000 else None


def result(link, name, records, total, *, force_partial=False):
    if not isinstance(records, list):
        unavailable()
    received = len(records)
    total = count(total)
    if total is not None and received > total:
        unavailable("Количество песен изменилось или сервис прислал несогласованный список. Открой плейлист ещё раз.")
    truncated = received > MAX_TRACKS
    records = records[:MAX_TRACKS]
    # Playlist titles may exceed this app's naming limit; only the new local name is shortened.
    name = " ".join(str(name or "Перенесённая музыка").split())[:100]
    bounded = []
    for item in records:
        try:
            record(item)
            bounded.append(item)
        except PlayerError:
            # One unusable source row must not hide the rest of a public list.
            bounded.append({})
    parsed = playlist(name, bounded)
    if not parsed["tracks"]:
        unavailable("В открытом списке не найдено песен с названием и исполнителем. Возможно, плейлист пуст или закрыт.")
    loaded = len(records)
    complete = not force_partial and not truncated and total is not None and total == received and parsed["omitted"] == 0
    missing = max(0, total - loaded) + parsed["omitted"] if total is not None else None
    parsed["source"] = {"service": link["service"], "url": link["url"], "total_tracks": total,
                        "loaded_tracks": loaded, "missing_tracks": missing, "complete": complete,
                        "requires_acknowledgement": not complete}
    return {"playlists": [parsed], "limits": {"tracks": MAX_TRACKS}}


def spotify_records(items):
    records = []
    for entry in items if isinstance(items, list) else []:
        wrapper = entry.get("itemV2") if isinstance(entry, dict) else None
        track = wrapper.get("data") if isinstance(wrapper, dict) else None
        track = track if isinstance(track, dict) else {}
        artist_data = track.get("artists")
        artists = artist_data.get("items", []) if isinstance(artist_data, dict) else []
        names = [artist.get("profile", {}).get("name") for artist in artists if isinstance(artist, dict) and isinstance(artist.get("profile"), dict)]
        records.append({"title": track.get("name"), "artist": ", ".join(name for name in names if isinstance(name, str))})
    return records


def spotify_page(text, identity):
    scripts = Scripts(text)
    raw = scripts.by_id("initialState")
    if not raw:
        return None
    value = json.loads(base64.b64decode(raw, validate=True))
    entity = value.get("entities", {}).get("items", {}).get(f"spotify:playlist:{identity}")
    if not isinstance(entity, dict):
        return None
    content = entity.get("content", {})
    items = content.get("items", [])
    return {"name": entity.get("name"), "records": spotify_records(items), "total": count(content.get("totalCount"))}


def spotify_embed(text, identity):
    raw = Scripts(text).by_id("__NEXT_DATA__")
    if not raw:
        unavailable()
    page = json.loads(raw).get("props", {}).get("pageProps", {})
    entity = page.get("state", {}).get("data", {}).get("entity", {})
    if entity.get("id") != identity or entity.get("type") != "playlist":
        unavailable()
    records = [{"title": item.get("title"), "artist": item.get("subtitle")}
               for item in entity.get("trackList", []) if isinstance(item, dict)]
    session = page.get("state", {}).get("settings", {}).get("session", {})
    return {"name": entity.get("name") or entity.get("title"), "records": records, "session": session}


def yandex_identity(text, identity):
    decoder = json.JSONDecoder()
    chunks = []
    for _, script in Scripts(text).scripts:
        for match in re.finditer(r"self\.__next_f\.push\(", script):
            try:
                value, _ = decoder.raw_decode(script, match.end())
            except ValueError:
                continue
            if not isinstance(value, list) or len(value) < 2 or not isinstance(value[1], str):
                continue
            chunks.append(value[1])
    for line in "".join(chunks).splitlines():
        prefix = re.match(r"^[0-9a-fA-F]+:", line)
        if not prefix:
            continue
        try:
            value = json.loads(line[prefix.end():])
        except ValueError:
            continue
        stack, visited = [value], 0
        while stack and visited < 100000:
            node = stack.pop(); visited += 1
            if isinstance(node, list):
                stack.extend(node)
            elif isinstance(node, dict):
                item = node.get("preloadedPlaylistByUuid")
                if isinstance(item, dict) and str(item.get("playlistUuid", "")).lower() == identity:
                    if item.get("visibility") != "public" or item.get("available") is False:
                        unavailable()
                    uid, kind = item.get("uid"), item.get("kind")
                    if re.fullmatch(r"\d{1,20}", str(uid)) and re.fullmatch(r"\d{1,12}", str(kind)):
                        return str(uid), str(kind)
                stack.extend(node.values())
    unavailable()


def yandex_playlist(value, link):
    item = value.get("result") if isinstance(value, dict) else None
    if not isinstance(item, dict) or item.get("visibility") != "public" or item.get("available") is False:
        unavailable()
    if "owner" not in link and str(item.get("playlistUuid", "")).lower() != link["id"]:
        unavailable()
    if "kind" in link and str(item.get("kind")) != link["kind"]:
        unavailable()
    if link.get("resolved_uid") and str(item.get("uid")) != link["resolved_uid"]:
        unavailable()
    if link.get("resolved_kind") and str(item.get("kind")) != link["resolved_kind"]:
        unavailable()
    if "owner" in link:
        owner = item.get("owner") or {}
        if str(item.get("uid")) != link["owner"] and str(owner.get("login", "")).casefold() != link["owner"].casefold():
            unavailable()
    tracks = item.get("tracks")
    if not isinstance(tracks, list):
        unavailable()
    records = []
    for entry in tracks:
        track = entry.get("track") if isinstance(entry, dict) else None
        if isinstance(track, dict):
            title, version = track.get("title"), track.get("version")
            if isinstance(title, str) and isinstance(version, str) and version.strip():
                track = {**track, "title": f"{title} ({version.strip()})"}
            records.append(track)
        else:
            records.append({})
    return result(link, item.get("title"), records, count(item.get("trackCount")))


def apple_playlist(text, link):
    raw = Scripts(text).by_id("serialized-server-data")
    if not raw:
        unavailable()
    roots = json.loads(raw).get("data", [])
    for root in roots if isinstance(roots, list) else []:
        data = root.get("data", {}) if isinstance(root, dict) else {}
        sections = data.get("sections", [])
        header = next((item for section in sections if isinstance(section, dict) and section.get("itemKind") == "containerDetailHeaderLockup"
                       for item in section.get("items", []) if isinstance(item, dict)
                       and item.get("contentDescriptor", {}).get("identifiers", {}).get("storeAdamID") == link["id"]), None)
        if not header:
            continue
        records = []
        for section in sections:
            if not isinstance(section, dict) or section.get("itemKind") != "trackLockup":
                continue
            for track in section.get("items", []):
                if not isinstance(track, dict) or not str(track.get("id", "")).startswith(f"track-lockup - {link['id']} - "):
                    continue
                records.append({"title": track.get("title"), "artist": track.get("artistName")})
        return result(link, header.get("title"), records, count(header.get("trackCount")))
    unavailable()


class PlaylistLinks:
    def __init__(self):
        self.active = set()
        self.tasks = set()
        self.closed = False

    async def preview(self, user_id, value):
        link = normalize_link(value)
        if self.closed:
            raise PlayerError(503, "playlist_busy", "Сервис обновляется. Попробуй ещё раз.")
        if user_id in self.active or len(self.active) >= 2:
            raise PlayerError(429, "playlist_busy", "Плейлист уже загружается. Подожди немного и повтори.")
        self.active.add(user_id)
        task = asyncio.current_task()
        self.tasks.add(task)
        try:
            async with asyncio.timeout(45):
                connector = aiohttp.TCPConnector(resolver=PublicResolver(), limit=2, ttl_dns_cache=60)
                async with aiohttp.ClientSession(connector=connector, trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
                                               auto_decompress=False, timeout=aiohttp.ClientTimeout(total=15),
                                               headers={"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}) as client:
                    return await self._preview(link, client)
        except PlayerError:
            raise
        except asyncio.CancelledError:
            raise
        except (TimeoutError, aiohttp.ClientError, OSError):
            raise PlayerError(502, "playlist_source_unavailable", "Сервис музыки пока не отвечает. Попробуй эту ссылку позже.") from None
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
            unavailable("Не удалось прочитать открытый плейлист. Возможно, сервис изменил страницу или ограничил доступ.")
        finally:
            self.active.discard(user_id)
            self.tasks.discard(task)

    async def _preview(self, link, client):
        budget = {"bytes": 0, "requests": 0}
        if link["service"] == "spotify":
            page = None
            try:
                text, final = await self._fetch(client, link["url"], link["service"], budget)
                link = normalize_link(final)
                if not link["id"]:
                    unavailable()
                page = spotify_page(text, link["id"])
            except PlayerError as error:
                if not link["id"] or error.status == 429:
                    raise
            except (ValueError, TypeError, KeyError, AttributeError):
                page = None
            if page and page["total"] == len(page["records"]):
                return result(link, page["name"], page["records"], page["total"])
            text, _ = await self._fetch(client, f"https://open.spotify.com/embed/playlist/{link['id']}", "spotify", budget)
            embed = spotify_embed(text, link["id"])
            pages = await self._spotify_pages(client, link, embed["session"], budget)
            if pages:
                return result(link, pages["name"] or embed["name"], pages["records"], pages["total"], force_partial=pages["partial"])
            return result(link, embed["name"], embed["records"], page["total"] if page else None)
        if link["service"] == "yandex":
            if "owner" in link:
                uid, kind = link["owner"], link["kind"]
            else:
                text, _ = await self._fetch(client, link["url"], "yandex", budget)
                uid, kind = yandex_identity(text, link["id"])
            text, _ = await self._fetch(client, f"https://api.music.yandex.net/users/{uid}/playlists/{kind}", "yandex", budget)
            link = {**link, "resolved_uid": uid if uid.isdigit() else None, "resolved_kind": kind}
            return yandex_playlist(json.loads(text), link)
        text, _ = await self._fetch(client, link["url"], "apple", budget)
        return apple_playlist(text, link)

    async def _spotify_pages(self, client, link, session, budget):
        # The public embed issues this short-lived logged-out session itself.
        # Never persist it, return it to the browser, or forward it on redirects.
        if not isinstance(session, dict) or session.get("isAnonymous") is not True:
            return None
        token, expiry = session.get("accessToken"), session.get("accessTokenExpirationTimestampMs")
        if (not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._~+/-]{20,4096}={0,2}", token)
                or type(expiry) not in (int, float) or not time.time() * 1000 < expiry <= (time.time() + 86400) * 1000):
            return None
        records, revision, total, name, fingerprints = [], None, None, None, set()
        for offset in range(0, MAX_TRACKS, 100):
            try:
                value = await self._spotify_request(client, link["id"], offset, token, budget)
                item = value.get("data", {}).get("playlistV2")
                if value.get("errors") or not isinstance(item, dict) or item.get("__typename") != "Playlist" or item.get("uri") != f"spotify:playlist:{link['id']}":
                    raise ValueError
                content = item.get("content")
                if not isinstance(content, dict) or not isinstance(content.get("items"), list):
                    raise ValueError
                paging = content.get("pagingInfo") or {}
                source_total = count(content.get("totalCount"))
                source_revision = item.get("revisionId")
                if source_total is None or paging.get("offset") != offset or count(paging.get("limit")) not in range(1, 101) or len(content["items"]) > paging["limit"]:
                    raise ValueError
                if offset == 0:
                    revision, total, name = source_revision, source_total, item.get("name")
                elif source_total != total or not revision or source_revision != revision:
                    raise ValueError
                page = spotify_records(content["items"])
                fingerprint = json.dumps(content["items"], sort_keys=True)
                if not page or fingerprint in fingerprints:
                    raise ValueError
                fingerprints.add(fingerprint)
                if len(records) + len(page) > total:
                    raise ValueError
                records.extend(page)
                if len(records) == total:
                    return {"name": name, "records": records, "total": total, "partial": False}
                if len(page) != 100 or not revision:
                    break
            except (PlayerError, ValueError, TypeError, KeyError, AttributeError, aiohttp.ClientError, OSError, TimeoutError):
                # The website API is not a stable account API. Retain only the
                # consistent prefix and require explicit partial-list consent.
                break
        return {"name": name, "records": records, "total": total, "partial": True} if records else None

    async def _spotify_request(self, client, identity, offset, token, budget):
        budget["requests"] += 1
        if budget["requests"] > 12:
            unavailable()
        payload = {"variables": {"uri": f"spotify:playlist:{identity}", "offset": offset, "limit": 100,
                                 "enableWatchFeedEntrypoint": False, "includeEpisodeContentRatingsV2": True},
                   "operationName": "fetchPlaylist", "extensions": {"persistedQuery": {"version": 1, "sha256Hash": SPOTIFY_PLAYLIST_QUERY}}}
        async with client.post(SPOTIFY_QUERY_URL, json=payload, allow_redirects=False,
                               headers={"Authorization": "Bearer " + token, "Origin": "https://open.spotify.com", "Referer": "https://open.spotify.com/"}) as response:
            if response.status != 200:
                unavailable()
            return json.loads(await self._read(response, budget))

    async def _read(self, response, budget):
        if response.headers.get("Content-Encoding", "identity").lower() not in {"", "identity"}:
            unavailable("Сервис вернул неподдерживаемый ответ. Попробуй ссылку позже.")
        chunks = bytearray()
        async for chunk in response.content.iter_chunked(8192):
            chunks.extend(chunk)
            budget["bytes"] += len(chunk)
            if len(chunks) > MAX_PAGE_BYTES or budget["bytes"] > MAX_TOTAL_BYTES:
                unavailable("Плейлист слишком большой для одного переноса. Попробуй отдельную подборку до 500 песен.")
        return chunks.decode("utf-8")

    async def _fetch(self, client, url, service, budget):
        for _ in range(4):
            target = normalize_link(url, internal=True)
            if target["service"] != service:
                unavailable()
            url = target["url"]
            budget["requests"] += 1
            if budget["requests"] > 12:
                unavailable("Сервис прислал слишком много переходов. Вставь прямую ссылку на плейлист.")
            async with client.get(url, allow_redirects=False) as response:
                if response.status in {301, 302, 303, 307, 308}:
                    location = response.headers.get("Location")
                    if not location:
                        unavailable()
                    url = urljoin(url, location)
                    continue
                if response.status == 429:
                    raise PlayerError(429, "playlist_rate_limited", "Сервис музыки просит подождать. Повтори перенос позже.")
                if response.status != 200:
                    unavailable()
                return await self._read(response, budget), url
        unavailable("Не удалось открыть прямую ссылку. Скопируй адрес самого плейлиста.")

    async def close(self):
        self.closed = True
        for task in list(self.tasks):
            task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)
