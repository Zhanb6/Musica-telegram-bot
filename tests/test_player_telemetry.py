import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import test_player as fixtures
from player.store import PlayerError, Store


class SampledTelemetryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'history.sqlite3'
        self.clock = fixtures.Clock()
        self.store = Store(self.path, self.clock)
        self.track = {'id': 'video000071', 'artist': 'Artist', 'title': 'Song'}
        started = self.store.start(42, self.track, 500)
        self.assertTrue(started['sampled_progress'])
        self.assertEqual(started['progress_interval_seconds'], 30)
        self.playback = started['playback_id']
        self.send(1, 'playing', 0)

    def payload(self, seq, event, position, **sample):
        return dict(playback_id=self.playback, seq=seq, event=event, position=position, **sample)

    def send(self, seq, event, position, **sample):
        return self.store.event(42, self.payload(seq, event, position, **sample))

    def test_thirty_second_progress_and_fractional_pause_flush(self):
        self.clock.advance(30)
        self.assertEqual(self.send(2, 'progress', 30, listened_seconds=30, sampled_seconds=30)['credited_seconds'], 30)
        self.clock.advance(2.75)
        self.assertEqual(self.send(3, 'progress', 32.75, listened_seconds=2.75, sampled_seconds=32.75)['credited_seconds'], 2.75)
        self.send(4, 'pause', 32.75)
        self.clock.advance(300)
        self.assertEqual(self.send(5, 'progress', 300, listened_seconds=30, sampled_seconds=62.75)['credited_seconds'], 0)
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 32.75)

    def test_half_double_rates_and_duration_clamp_count_wall_time(self):
        self.clock.advance(30)
        self.assertEqual(self.send(2, 'progress', 15, listened_seconds=30, sampled_seconds=30)['credited_seconds'], 30)
        self.clock.advance(30)
        self.assertEqual(self.send(3, 'progress', 75, listened_seconds=30, sampled_seconds=60)['credited_seconds'], 30)
        self.playback = self.store.start(42, self.track, 12)['playback_id']
        self.send(1, 'playing', 10)
        self.clock.advance(5)
        self.assertEqual(self.send(2, 'progress', 15, listened_seconds=5, sampled_seconds=5)['credited_seconds'], 2)
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 62)

    def test_queued_offline_intervals_share_clock_budget_and_original_local_days(self):
        self.clock.now = datetime(2026, 11, 29, 18, 59, 40, tzinfo=timezone.utc).timestamp()
        self.send(2, 'playing', 0)
        self.clock.advance(90)  # Both samples reach the server after midnight.
        first = self.send(3, 'progress', 30, listened_seconds=30, sampled_seconds=30)
        second = self.send(4, 'progress', 60, listened_seconds=30, sampled_seconds=60)
        self.assertEqual((first['credited_seconds'], second['credited_seconds']), (30, 30))
        with closing(self.store.connect()) as db:
            days = [tuple(row) for row in db.execute('SELECT day,seconds FROM player_daily ORDER BY day')]
        self.assertEqual(days, [('2026-11-29', 20), ('2026-11-30', 40)])
        self.assertEqual(self.store.listening_history(42)['items'][0]['seconds'], 60)

    def test_retry_payload_identity_includes_samples_and_never_double_counts(self):
        self.clock.advance(30)
        payload = self.payload(2, 'progress', 30, listened_seconds=30, sampled_seconds=30)
        first = self.store.event(42, payload)
        self.assertEqual(self.store.event(42, payload), first)
        for changed in ({'listened_seconds': 29}, {'sampled_seconds': 31}):
            with self.subTest(changed=changed), self.assertRaises(PlayerError) as error:
                self.store.event(42, {**payload, **changed})
            self.assertEqual(error.exception.code, 'sequence_conflict')
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 30)

    def test_invalid_samples_missing_null_nonfinite_and_terminal_samples_rejected(self):
        invalid = [dict(listened_seconds=None, sampled_seconds=30), dict(listened_seconds=30),
                   dict(sampled_seconds=30), dict(listened_seconds=True, sampled_seconds=30),
                   dict(listened_seconds=float('nan'), sampled_seconds=30),
                   dict(listened_seconds=30, sampled_seconds=float('inf')),
                   dict(listened_seconds=61, sampled_seconds=61), dict(listened_seconds=1, sampled_seconds=0)]
        for samples in invalid:
            with self.subTest(samples=samples), self.assertRaises(PlayerError) as error:
                self.send(2, 'progress', 30, **samples)
            self.assertEqual(error.exception.code, 'invalid_event')
        with self.assertRaises(PlayerError):
            self.send(2, 'pause', 30, listened_seconds=30, sampled_seconds=30)
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 0)

    def test_clock_budget_position_jumps_and_samples_after_seek_are_not_fabricated(self):
        self.clock.advance(1)
        self.assertEqual(self.send(2, 'progress', 30, listened_seconds=30, sampled_seconds=30)['credited_seconds'], 1)
        self.assertEqual(self.send(3, 'progress', 60, listened_seconds=30, sampled_seconds=60)['credited_seconds'], 0)
        self.clock.advance(30)
        self.assertEqual(self.send(4, 'progress', 400, listened_seconds=30, sampled_seconds=90)['credited_seconds'], 0)
        self.send(5, 'seek', 100)
        self.assertEqual(self.send(6, 'progress', 110, listened_seconds=10, sampled_seconds=10)['credited_seconds'], 0)
        self.send(7, 'playing', 100)
        self.clock.advance(2.5)
        self.assertEqual(self.send(8, 'progress', 102.5, listened_seconds=2.5, sampled_seconds=2.5)['credited_seconds'], 2.5)
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 3.5)

    def test_legacy_twenty_second_gap_rule_remains_unchanged(self):
        self.clock.advance(5)
        self.assertEqual(self.send(2, 'progress', 5)['credited_seconds'], 5)
        self.clock.advance(30)
        self.assertEqual(self.send(3, 'progress', 35)['credited_seconds'], 0)

    def test_old_schema_concurrent_additive_migration_preserves_active_session_and_total(self):
        old = self.path.with_name('old.sqlite3')
        with closing(sqlite3.connect(old)) as db, db:
            db.execute('''CREATE TABLE player_playbacks (id TEXT PRIMARY KEY,user_id INTEGER NOT NULL,
                track_id TEXT NOT NULL,artist TEXT NOT NULL,title TEXT NOT NULL,duration REAL,
                position REAL NOT NULL DEFAULT 0,last_at REAL NOT NULL,playing INTEGER NOT NULL DEFAULT 0,
                seq INTEGER NOT NULL DEFAULT 0,total REAL NOT NULL DEFAULT 0)''')
            db.execute('CREATE TABLE player_active(user_id INTEGER PRIMARY KEY,playback_id TEXT NOT NULL)')
            db.execute('INSERT INTO player_playbacks VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                       ('old-session', 42, self.track['id'], 'Artist', 'Song', 500, 5, self.clock() - 5, 1, 1, 7))
            db.execute("INSERT INTO player_active VALUES(42,'old-session')")
        with ThreadPoolExecutor(max_workers=2) as workers:
            stores = list(workers.map(lambda _: Store(old, self.clock), range(2)))
        migrated = stores[0]
        with closing(migrated.connect()) as db:
            row = db.execute('SELECT * FROM player_playbacks').fetchone()
            self.assertEqual((row['total'], row['seq'], row['segment_started'], row['sampled_seconds']), (7, 1, None, 0))
        result = migrated.event(42, dict(playback_id='old-session', seq=2, event='progress', position=10))
        self.assertEqual((result['credited_seconds'], result['total_seconds']), (5, 12))
        self.assertEqual(Store(old, self.clock).stats(42, 'all')['total_seconds'], 5)


if __name__ == '__main__':
    unittest.main()
