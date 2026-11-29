"""Same-origin Mini App API. Run behind an HTTPS reverse proxy."""

import asyncio
import hmac
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path

import aiohttp
from aiohttp import web
from dotenv import load_dotenv

from .auth import public_origin, verify_init_data
from .media import MediaCache, TelegramMedia
from .store import PlayerError, Store


COOKIE = "musica_session"
STATE = web.AppKey("player_state", dict)
SESSION = getattr(web, "RequestKey", web.AppKey)("player_session", dict)
SECURITY = {
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data: https://i.ytimg.com; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
    "Cache-Control": "no-store",
}


class MediaResponse(web.FileResponse):
    """Hold the cache lease until aiohttp has opened and sent this file."""
    def __init__(self, path, lease):
        super().__init__(path, headers={**SECURITY, "Content-Type": "audio/mpeg"})
        self.lease = lease

    async def prepare(self, request):
        try:
            return await super().prepare(request)
        finally:
            await self.lease.__aexit__(None, None, None)


@dataclass
class Config:
    token: str
    url: str
    db_path: Path
    cache_path: Path
    cache_bytes: int = 256_000_000

    def __post_init__(self):
        self.url = public_origin(self.url)
        if not self.token:
            raise ValueError("TELEGRAM_BOT_TOKEN is required")


async def body(request):
    if request.content_type != "application/json":
        raise PlayerError(400, "invalid_json", "Нужен JSON-запрос.")
    try:
        value = await request.json()
    except (ValueError, UnicodeError):
        raise PlayerError(400, "invalid_json", "Некорректный JSON.") from None
    if not isinstance(value, dict):
        raise PlayerError(400, "invalid_json", "Нужен JSON-объект.")
    return value


@web.middleware
async def protect(request, handler):
    state = request.app[STATE]
    try:
        if request.path.startswith("/api/"):
            if request.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
                raise PlayerError(403, "invalid_origin", "Откройте плеер через его страницу в Telegram.")
            if request.method not in {"GET", "HEAD"} and request.headers.get("Origin") != state["config"].url:
                raise PlayerError(403, "invalid_origin", "Запрос должен приходить со страницы плеера.")
            if request.path != "/api/auth":
                session = await asyncio.to_thread(state["store"].session, request.cookies.get(COOKIE, ""))
                request[SESSION] = session
                csrf = request.headers.get("X-CSRF-Token", "")
                if request.method not in {"GET", "HEAD"} and (not csrf.isascii() or not hmac.compare_digest(csrf, session["csrf"])):
                    raise PlayerError(403, "invalid_csrf", "Обновите авторизацию плеера.")
        response = await handler(request)
    except PlayerError as exc:
        response = web.json_response({"error": {"code": exc.code, "message": exc.message}}, status=exc.status)
    except web.HTTPException as exc:
        response = web.json_response({"error": {"code": "http_error", "message": "Запрос не поддерживается."}}, status=exc.status)
    except Exception:
        # Never log HTTP client exceptions containing Telegram's token-bearing URL.
        logging.getLogger(__name__).error("Player request failed (%s)", request.path.split("/")[1:3])
        response = web.json_response({"error": {"code": "server_error", "message": "Плеер временно недоступен."}}, status=500)
    if not response.prepared:
        response.headers.update(SECURITY)
    return response


async def auth(request):
    state = request.app[STATE]
    data = await body(request)
    try:
        user = verify_init_data(data.get("initData"), state["config"].token, now=state["store"].clock())
    except ValueError as exc:
        raise PlayerError(401, "unauthorized", str(exc)) from None
    token, csrf = await asyncio.to_thread(state["store"].login, user, request.cookies.get(COOKIE, ""))
    response = web.json_response({"csrf": csrf, "user": user})
    response.set_cookie(COOKIE, token, max_age=12 * 3600, secure=True, httponly=True, samesite="None", path="/")
    return response


async def library(request):
    state, session = request.app[STATE], request[SESSION]
    tracks = await asyncio.to_thread(state["store"].tracks, session["user_id"])
    topics = await asyncio.to_thread(state["store"].artist_topics, session["user_id"], {track["artist"] for track in tracks})
    cache = state["cache"]
    for track in tracks:
        file_id = track.pop("audio_file_id")
        track["supported"] = file_id not in cache.unsupported
        track["duration_seconds"] = await asyncio.to_thread(cache.duration, file_id)
        if not track["supported"]:
            track["reason"] = "MP3 больше доступного Telegram Bot API лимита 20 МБ."
    return web.json_response({"tracks": tracks, "artist_topics": topics, "user": json.loads(session["user_json"])})


async def visibility(request):
    data = await body(request)
    result = await asyncio.to_thread(request.app[STATE]["store"].visibility, request[SESSION]["user_id"],
                                     data.get("track_id"), data.get("hidden"))
    return web.json_response(result)


async def media(request):
    state = request.app[STATE]
    track = await asyncio.to_thread(state["store"].track, request[SESSION]["user_id"], request.match_info["track_id"])
    lease = state["cache"].lease(track["audio_file_id"])
    path = await lease.__aenter__()
    return MediaResponse(path, lease)


async def start(request):
    state, data = request.app[STATE], await body(request)
    if not isinstance(data.get("track_id"), str):
        raise PlayerError(400, "invalid_track", "Выберите песню.")
    track = await asyncio.to_thread(state["store"].track, request[SESSION]["user_id"], data["track_id"])
    await state["cache"].get(track["audio_file_id"])
    duration = await asyncio.to_thread(state["cache"].duration, track["audio_file_id"])
    return web.json_response(await asyncio.to_thread(state["store"].start, request[SESSION]["user_id"], track, duration))


async def event(request):
    data = await body(request)
    result = await asyncio.to_thread(request.app[STATE]["store"].event, request[SESSION]["user_id"], data)
    return web.json_response(result)


async def stats(request):
    result = await asyncio.to_thread(request.app[STATE]["store"].stats, request[SESSION]["user_id"], request.query.get("period", "7d"))
    return web.json_response(result)


async def favorites(request):
    store, user = request.app[STATE]["store"], request[SESSION]["user_id"]
    if request.method == "POST":
        data = await body(request)
        ids = await asyncio.to_thread(store.favorite, user, data.get("track_id"), data.get("favorite"))
    else:
        ids = await asyncio.to_thread(store.favorites, user)
    return web.json_response({"track_ids": ids})


async def playlists(request):
    store, user = request.app[STATE]["store"], request[SESSION]["user_id"]
    if request.method == "POST":
        data = await body(request)
        playlist = await asyncio.to_thread(store.create_playlist, user, data.get("name"))
        return web.json_response({"playlist": playlist}, status=201)
    return web.json_response({"playlists": await asyncio.to_thread(store.playlists, user)})


async def playlist_update(request):
    data = await body(request)
    state, user, playlist_id = request.app[STATE], request[SESSION]["user_id"], request.match_info["playlist_id"]
    if request.match_info.get("action") == "delete":
        await asyncio.to_thread(state["store"].delete_playlist, user, playlist_id)
        return web.json_response({"ok": True})
    playlist = await asyncio.to_thread(state["store"].update_playlist, user, playlist_id, data)
    return web.json_response({"playlist": playlist})


async def catalog_search(request):
    results = await request.app[STATE]["catalog"].search(request[SESSION]["user_id"], request.query.get("q", ""))
    return web.json_response({"results": results})


async def catalog_add(request):
    data = await body(request)
    job = await request.app[STATE]["catalog"].add(request[SESSION]["user_id"], data.get("url"))
    return web.json_response({"job": job}, status=202)


async def catalog_status(request):
    job = await request.app[STATE]["catalog"].status(request[SESSION]["user_id"], request.match_info["job_id"])
    return web.json_response({"job": job})


async def index(request):
    path = Path(__file__).parent / "static" / "index.html"
    return web.FileResponse(path, headers=SECURITY)


async def health(request):
    return web.json_response({"status": "ok"})


def create_app(config: Config, *, store=None, downloader=None, catalog=None):
    app = web.Application(middlewares=[protect], client_max_size=32768)
    app[STATE] = {"config": config, "store": store or Store(config.db_path)}

    async def lifespan(application):
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=90)) as client:
            application[STATE]["cache"] = MediaCache(config.cache_path, downloader or TelegramMedia(config.token, client), config.cache_bytes)
            service = catalog
            if service is None:
                from .catalog import CatalogService
                service = CatalogService(config.db_path, config.token, store=application[STATE]["store"])
            application[STATE]["catalog"] = service
            try:
                yield
            finally:
                await service.close()

    app.cleanup_ctx.append(lifespan)
    app.router.add_post("/api/auth", auth)
    app.router.add_get("/api/library", library)
    app.router.add_post("/api/library/visibility", visibility)
    app.router.add_get("/api/media/{track_id}", media)
    app.router.add_post("/api/playback/start", start)
    app.router.add_post("/api/playback/event", event)
    app.router.add_get("/api/stats", stats)
    app.router.add_get("/api/favorites", favorites)
    app.router.add_post("/api/favorites", favorites)
    app.router.add_get("/api/playlists", playlists)
    app.router.add_post("/api/playlists", playlists)
    app.router.add_post("/api/playlists/{playlist_id}", playlist_update)
    app.router.add_post("/api/playlists/{playlist_id}/{action:delete}", playlist_update)
    app.router.add_get("/api/search", catalog_search)
    app.router.add_post("/api/library/add", catalog_add)
    app.router.add_get("/api/jobs/{job_id}", catalog_status)
    app.router.add_get("/health", health)
    app.router.add_get("/", index)
    static = Path(__file__).parent / "static"
    if static.is_dir():
        app.router.add_static("/static/", static, show_index=False)
    return app


def main():
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
    config = Config(
        token=os.getenv("TELEGRAM_BOT_TOKEN", ""), url=os.getenv("TELEGA_PLAYER_URL", ""),
        db_path=Path(os.getenv("TELEGA_DB_PATH", "/data/downloads.sqlite3")),
        cache_path=Path(os.getenv("TELEGA_PLAYER_CACHE", "/data/player-cache")),
        cache_bytes=int(os.getenv("TELEGA_PLAYER_CACHE_BYTES", "256000000")),
    )
    web.run_app(create_app(config), host="0.0.0.0", port=int(os.getenv("PORT", "8080")), access_log=None)


if __name__ == "__main__":
    main()
