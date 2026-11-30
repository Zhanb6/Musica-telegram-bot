import json
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import bot
from player.store import Store
from telegram import Bot, Update
from telegram.error import BadRequest
from telegram.request import BaseRequest


class ListeningStatsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.db = Path(self.temporary.name) / "history.sqlite3"
        self.store = Store(self.db)
        self.context = SimpleNamespace(application=SimpleNamespace(bot_data={"history_db_path": self.db}))
        self.today = datetime.now(timezone.utc).date()

    def credit(self, user=42, identity="abcdefghijk", artist="Artist", title="Song", seconds=65, ago=0):
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO player_daily VALUES (?,?,?,?,?,?,?)",
                       (user, identity, artist, title, (self.today - timedelta(days=ago)).isoformat(), seconds, 1))

    def command(self, user=42, chat=42, kind="private"):
        return SimpleNamespace(effective_user=SimpleNamespace(id=user),
                               effective_chat=SimpleNamespace(id=chat, type=kind),
                               effective_message=SimpleNamespace(reply_text=AsyncMock(), delete=AsyncMock()))

    def callback(self, data="lstat:42:7d", user=42, chat=42, kind="private"):
        query = SimpleNamespace(data=data, from_user=SimpleNamespace(id=user),
                                message=SimpleNamespace(chat_id=chat, chat=SimpleNamespace(id=chat, type=kind), delete=AsyncMock()),
                                answer=AsyncMock(), edit_message_text=AsyncMock())
        return SimpleNamespace(callback_query=query)

    async def test_private_command_reads_existing_database_and_only_owner(self):
        self.credit()
        self.credit(user=99, artist="Private other owner", seconds=1000)
        before = self.store.stats(42, "all")
        update = self.command()
        await bot.stats_command(update, self.context)
        text = update.effective_message.reply_text.call_args.args[0]
        self.assertIn("Время в плеере: 1 мин 05 с", text)
        self.assertIn("Song — Artist", text)
        self.assertNotIn("Private other owner", text)
        self.assertIn("до 30 с", text)
        self.assertIn("только по запросу", text)
        self.assertEqual(self.store.stats(42, "all"), before)
        update.effective_message.delete.assert_awaited_once()

    async def test_period_buttons_change_report_using_persisted_utc_days(self):
        self.credit(seconds=60)
        self.credit(identity="lmnopqrstuv", title="Older", seconds=120, ago=10)
        self.credit(identity="zyxwvutsrqp", title="Oldest", seconds=180, ago=50)
        for period, total, absent in (("7d", "1 мин 00 с", "Older"), ("30d", "3 мин 00 с", "Oldest"), ("all", "6 мин 00 с", None)):
            with self.subTest(period=period):
                update = self.callback(data=f"lstat:42:{period}")
                await bot.listening_stats_action(update, self.context)
                text = update.callback_query.edit_message_text.call_args.args[0]
                self.assertIn(f"Время в плеере: {total}", text)
                if absent:
                    self.assertNotIn(absent, text)
                markup = update.callback_query.edit_message_text.call_args.kwargs["reply_markup"]
                callbacks = [button.callback_data for row in markup.inline_keyboard for button in row]
                for value in ("7d", "30d", "all"):
                    self.assertIn(f"lstat:42:{value}", callbacks)
                self.assertIn("stats:42:0", callbacks)

    async def test_group_command_preserves_library_counts_without_listening_read(self):
        self.credit(artist="Hidden listening")
        bot.record_sent_track(-7, "https://www.youtube.com/watch?v=abcdefghijk", "Group artist", "Group song", self.db)
        update = self.command(chat=-7, kind="supergroup")
        with patch.object(bot, "listening_stats_view", side_effect=AssertionError("private listening read")):
            await bot.stats_command(update, self.context)
        text = update.effective_message.reply_text.call_args.args[0]
        self.assertIn("Песен: 1", text)
        self.assertNotIn("Hidden listening", text)
        markup = update.effective_message.reply_text.call_args.kwargs["reply_markup"]
        self.assertFalse(any(button.callback_data.startswith("lstat:") for row in markup.inline_keyboard for button in row))

    async def test_group_foreign_owner_wrong_private_chat_and_inline_callback_rejected(self):
        for user, chat, kind in ((42, -7, "group"), (99, 42, "private"), (42, 99, "private")):
            update = self.callback(user=user, chat=chat, kind=kind)
            with patch.object(bot, "listening_stats_view", side_effect=AssertionError("private read")):
                await bot.listening_stats_action(update, self.context)
            update.callback_query.edit_message_text.assert_not_awaited()
            self.assertTrue(update.callback_query.answer.call_args.kwargs["show_alert"])
        update = self.callback()
        update.callback_query.message = None
        await bot.listening_stats_action(update, self.context)
        update.callback_query.edit_message_text.assert_not_awaited()

    async def test_malformed_callback_and_legacy_foreign_callback_rejected(self):
        for data in ("lstat:42:bad", "lstat:42:all:extra", "lstat:no:7d", "", None):
            update = self.callback(data=data)
            await bot.listening_stats_action(update, self.context)
            update.callback_query.edit_message_text.assert_not_awaited()
            self.assertTrue(update.callback_query.answer.call_args.kwargs["show_alert"])
        for data, user in (("stats:42:0", 99), ("stats:42:bad", 42)):
            update = self.callback(data=data, user=user)
            await bot.stats_action(update, self.context)
            update.callback_query.edit_message_text.assert_not_awaited()

    async def test_empty_report_and_long_unicode_names_fit_telegram(self):
        empty, _ = bot.listening_stats_view(42, "7d", self.db)
        self.assertIn("Пока нет прослушиваний", empty)
        self.assertIn("Время в плеере: 0 с", empty)
        for number in range(10):
            self.credit(identity=f"{number:011d}", artist="🎵" * 500 + str(number), title="<script>\n\x00" + "🎧" * 500 + str(number), seconds=100 + number)
        text, markup = bot.listening_stats_view(42, "all", self.db)
        self.assertLessEqual(len(text.encode("utf-16-le")) // 2, 4096)
        self.assertNotIn("\x00", text)
        self.assertIn("…", text)
        self.assertTrue(all(len(button.callback_data.encode()) <= 64 for row in markup.inline_keyboard for button in row))

    async def test_library_switch_preserves_legacy_pagination_and_returns_to_listening(self):
        for number in range(21):
            bot.record_sent_track(42, f"https://www.youtube.com/watch?v={number:011d}", f"Artist {number}", "Song", self.db)
        update = self.callback(data="stats:42:0")
        await bot.stats_action(update, self.context)
        text = update.callback_query.edit_message_text.call_args.args[0]
        self.assertIn("Песен: 21", text)
        markup = update.callback_query.edit_message_text.call_args.kwargs["reply_markup"]
        callbacks = [button.callback_data for row in markup.inline_keyboard for button in row]
        self.assertIn("stats:42:1", callbacks)
        self.assertIn("lstat:42:7d", callbacks)
        update = self.callback(data="stats:42:1")
        await bot.stats_action(update, self.context)
        self.assertIn("Страница 2/2", update.callback_query.edit_message_text.call_args.args[0])

    async def test_close_and_unchanged_refresh_do_not_start_background_work(self):
        update = self.callback(data="stats:42:close")
        await bot.stats_action(update, self.context)
        update.callback_query.message.delete.assert_awaited_once()
        update.callback_query.edit_message_text.assert_not_awaited()
        update = self.callback()
        update.callback_query.edit_message_text.side_effect = BadRequest("Message is not modified")
        with self.assertLogs(bot.LOG, level="WARNING"):
            await bot.listening_stats_action(update, self.context)
        update.callback_query.edit_message_text.assert_awaited_once()

    async def test_private_chat_must_match_command_owner(self):
        update = self.command(user=99)
        with patch.object(bot, "listening_stats_view", side_effect=AssertionError("private read")):
            await bot.stats_command(update, self.context)
        self.assertIn("своём личном", update.effective_message.reply_text.call_args.args[0])

    async def test_real_telegram_update_serializes_command_and_period_buttons(self):
        class RecordingRequest(BaseRequest):
            def __init__(self):
                self.calls = []

            @property
            def read_timeout(self):
                return None

            async def initialize(self):
                pass

            async def shutdown(self):
                pass

            async def do_request(self, url, method, request_data=None, **kwargs):
                endpoint = url.rsplit("/", 1)[-1]
                data = request_data.parameters if request_data else {}
                self.calls.append((endpoint, data))
                if endpoint == "getMe":
                    result = {"id": 999, "is_bot": True, "first_name": "Bot", "username": "music_test_bot"}
                elif endpoint == "sendMessage":
                    result = {"message_id": 101, "date": 1, "chat": {"id": 42, "type": "private"}, "text": data["text"]}
                elif endpoint == "deleteMessage":
                    result = True
                else:
                    raise AssertionError(endpoint)
                return 200, json.dumps({"ok": True, "result": result}).encode()

        self.credit()
        request = RecordingRequest()
        sdk_bot = Bot("123456:TEST", request=request, get_updates_request=request)
        async with sdk_bot:
            update = Update.de_json({"update_id": 1, "message": {"message_id": 100, "date": 1,
                                    "chat": {"id": 42, "type": "private"},
                                    "from": {"id": 42, "is_bot": False, "first_name": "Music"},
                                    "text": "/stats", "entities": [{"type": "bot_command", "offset": 0, "length": 6}]}}, sdk_bot)
            await bot.stats_command(update, self.context)
        sent = next(data for endpoint, data in request.calls if endpoint == "sendMessage")
        self.assertEqual(sent["chat_id"], 42)
        self.assertIn("1 мин 05 с", sent["text"])
        self.assertIn("lstat:42:30d", json.dumps(sent["reply_markup"]))
        self.assertEqual([endpoint for endpoint, _ in request.calls], ["getMe", "sendMessage", "deleteMessage"])
