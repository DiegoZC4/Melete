import unittest
from xml.etree import ElementTree as ET

from build_trainer import BuildError, phrase_cue_ranges, practice_lyric_corrections


class TestPhraseCues(unittest.TestCase):
    score = {'parts':[{'index':0,'name':'High'},{'index':1,'name':'Low'}],
             'measures':[[0,8,4,4],[8,8,4,4]], 'endTick':16,
             'lyrics':[[p,t,0,s] for p in (0,1) for t,s in [(1,'a'),(6,'when'),(8,'fades'),(13,'our')]]}
    cue = {'part':'Low','measure':1,'syllables':['when','fades']}

    def test_scoped_cross_bar_highlight_includes_melisma_not_next_word(self):
        self.assertEqual(phrase_cue_ranges([self.cue], self.score), [[1,6,13]])
        self.assertEqual(phrase_cue_ranges([], self.score), [])

    def test_changed_or_ambiguous_words_are_not_guessed(self):
        for update in ({'part':'Missing'}, {'measure':2}, {'syllables':['fades','when']}):
            with self.assertRaises(BuildError):
                phrase_cue_ranges([{**self.cue,**update}], self.score)
        repeated = {**self.score,'lyrics':self.score['lyrics'] + [[1,3,0,'a']]}
        with self.assertRaises(BuildError):
            phrase_cue_ranges([{**self.cue,'syllables':['a']}], repeated)


class TestPracticeLyricCorrections(unittest.TestCase):
    word = '<note><lyric><text>end</text></lyric></note>'
    source = '<score-partwise>' + ''.join(
        '<part id="P%s">' % p + ''.join('<measure number="%s">%s</measure>' % (m, '<note><lyric><text>end</text></lyric></note>') for m in (21, 22)) + '</part>'
        for p in (1, 2)) + '</score-partwise>'
    rule = [{"parts": ["P2"], "measure": 22, "from": "end", "to": "wend"}]

    def test_scoped_and_repeatable(self):
        self.assertEqual(practice_lyric_corrections(self.source, []), self.source)
        result = practice_lyric_corrections(self.source, self.rule)
        self.assertEqual([w.text for w in ET.fromstring(result).iter("text")], ["end","end","end","wend"])
        self.assertEqual(practice_lyric_corrections(result, self.rule), result)

    def test_refuses_ambiguous_or_changed_sources(self):
        for xml in (self.source.replace(self.word, self.word * 2), self.source.replace(">end<", ">new<")):
            with self.assertRaises(BuildError):
                practice_lyric_corrections(xml, self.rule)
