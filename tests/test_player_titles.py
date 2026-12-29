import unittest

from player.titles import clean_tracks, display_name

KNOWN = {"macan", "toxi"}
CHANGED = [
    ("GOLDEN SOUND", "MACAN, Полка — Запах духов", "MACAN, Полка", "Запах духов"),
    ("TOXIS", "Toxi$ – VANDAL", "Toxi$", "VANDAL"),
    ("Песни с текстами", "Ғаділбек Жаңай — Жылама жаным/текст/мәтін", "Ғаділбек Жаңай", "Жылама жаным"),
]
CLEANED = [
    ("AKHA", "Akha – Insomnia | Премьера трека 2022", "Insomnia"),
    ("AKMAL'", "Akmal' — Из-за тебя | ПРЕМЬЕРА MOOD VIDEO", "Из-за тебя"),
    ("Jah Khalib", "Jah Khalib – Если Чё Я Баха (Музыка Jah Khalib)", "Если Чё Я Баха (Музыка Jah Khalib)"),
    ("Jah Khalib", "Jah Khalib – Каблук (Музыка Teejay)", "Каблук (Музыка Teejay)"),
    ("Jah Khalib", "Jah Khalib – ПОРваНо Платье (Музыка Teejay)", "ПОРваНо Платье (Музыка Teejay)"),
    ("Jah Khalib", "Jah Khalib – Сжигая дотла", "Сжигая дотла"),
    ("Jah Khalib", "Jah Khalib – Созвездие Ангела Cтудийная версия (музыка Jah Khalib)",
     "Созвездие Ангела Cтудийная версия (музыка Jah Khalib)"),
    ("Jah Khalib", "Jah Khalib – Твои сонные глаза", "Твои сонные глаза"),
    ("21 Savage", "a lot (Official Video) ft. J. Cole", "a lot ft. J. Cole"),
    ("6ELLUCCI", "KOBELEK | ПРЕМЬЕРА (ТЕКСТ)", "KOBELEK"),
    ("A$AP Rocky", "Praise The Lord (Da Shine) (Official Video) ft. Skepta", "Praise The Lord (Da Shine) ft. Skepta"),
    ("ALEM", "ELESTET | Official Music Video", "ELESTET"),
    ("ALEM", "Kuiim (Күйім) | Official Lyric Video", "Kuiim (Күйім)"),
    ("Chase Atlantic", "FRIENDS (Official Lyric Video)", "FRIENDS"),
    ("Djo", "End of Beginning (Official Visualiser)", "End of Beginning"),
    ("Jace June", "Come Home (Official Lyric Video)", "Come Home"),
    ("Jah Khalib", '911 |  ПРЕМЬЕРА EP "911"', "911"),
    ("Jah Khalib", "Мамасита ( Премьера 2017)", "Мамасита"),
    ("KAROL G", "BbY WOW (Lyrics) Feat. Judeline & Rusowsky", "BbY WOW Feat. Judeline & Rusowsky"),
    ("Sadraddin", "Qansha kun? (Official M/V)", "Qansha kun?"),
    ("Sadraddin, Bakr", "Sagynysh | Official MV", "Sagynysh"),
    ("Vance Joy", "'Riptide' Official Video", "Riptide"),
    ("madk1d", "Толпы (Официальная премьера трека)", "Толпы"),
    ("Каспийский Груз", "Любовь HD1080 (официальное аудио)", "Любовь"),
    ("Мирас Жугунусов", "Шыда (клип премьерасы)", "Шыда"),
    ("Полка", "Звезды (Official lyrics video)", "Звезды"),
    ("Полка, YASMI", "Омут (Official lyrics video)", "Омут"),
    ("Скриптонит", "не расслабляйся [аудио 2024]", "не расслабляйся"),
]
KEPT = [
    ("Bonapart, MEREY", "Қозы Көрпеш - Баян Сұлу"),
    ("Ирина Кайратовна, HIRO", "Алматы - Коста-Рика"),
    ("МОТ", "Август - это ты"),
    ("Naruto Shippuuden", "Original Sound Track - Sasori's Theme"),
    ("Taylor Swift", "All Too Well (Live) (2012)"),
    ("V $ X V PRiNCE", "Moldirep (Мөлдіреп snippet.)"),
    ("India.Arie", "Video"),
    ("Lana Del Rey", "Video Games"),
    ("David Bowie", '"Heroes"'),
    ("Artist", "(Official Video)"),
]


class TitleTests(unittest.TestCase):
    def test_album_position_leaves_the_performer_only_for_a_known_artist(self):
        def names(*performers):
            tracks = [{"performer": name, "artist": name, "title": f"Song {index}"} for index, name in enumerate(performers)]
            clean_tracks(tracks)
            return [(track["performer"], track["artist"]) for track in tracks]
        self.assertEqual(names("9. Jah Khalib", "Jah Khalib"), [("Jah Khalib", "Jah Khalib")] * 2)
        self.assertEqual(names("9. Jah Khalib", "21 Savage"), [("9. Jah Khalib", "9. Jah Khalib"), ("21 Savage", "21 Savage")])

    def test_reviewed_names(self):
        cases = CHANGED + [(artist, title, artist, new) for artist, title, new in CLEANED]
        for artist, title, performer, new in cases + [(*pair, *pair) for pair in KEPT]:
            with self.subTest(title=title):
                self.assertEqual(display_name(artist, title, KNOWN), (performer, new))

    def test_corrected_performer_joins_their_artist(self):
        tracks = [
            {"artist": "MACAN", "performer": "MACAN", "title": "Бонсай"},
            {"artist": "GOLDEN SOUND", "performer": "GOLDEN SOUND", "title": "MACAN, Полка — Запах духов"},
            {"artist": "Полка", "performer": "MACAN, Полка", "title": "Pose (Official Video)"},
        ]
        clean_tracks(tracks)
        self.assertEqual([(track["artist"], track["title"]) for track in tracks],
                         [("MACAN", "Бонсай"), ("MACAN", "Запах духов"), ("Полка", "Pose")])


if __name__ == "__main__":
    unittest.main()
