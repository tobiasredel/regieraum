"""Stimmen unter Jingles: stumm bis auf die letzten Sekunden (audio.speech_in_jingle_tail_s)."""
import numpy as np

from pipeline import SR
from pipeline.stage2 import VOICE_FADE_IN, _voice_gain, _voice_windows


def _snd(n0_s, dur_s):
    return {"n0": int(n0_s * SR), "data": np.zeros((int(dur_s * SR), 2), np.float32)}


def test_window_ends_tail_before_jingle_end():
    w = _voice_windows([_snd(10, 8)], 2.5)
    assert w == [(10 * SR, int(15.5 * SR))]


def test_off_and_short_jingle():
    assert _voice_windows([_snd(10, 8)], None) == []
    assert _voice_windows([_snd(10, 8)], -1) == []
    assert _voice_windows([_snd(10, 2)], 2.5) == []  # kürzer als das Ende: Stimmen bleiben hörbar


def test_gain_shape():
    w = _voice_windows([_snd(10, 8)], 2.5)
    s, e = 9 * SR, 19 * SR
    g = _voice_gain(w, s, e)
    at = lambda sec: float(g[int(sec * SR) - s])  # noqa: E731
    assert at(9.5) == 1.0
    assert at(12) == 0.0 and at(15.4) == 0.0
    assert 0.0 < at(15.5 + VOICE_FADE_IN / SR / 2) < 1.0
    assert at(16.5) == 1.0
    assert _voice_gain(w, 0, SR) is None  # Block ohne Jingle bleibt unberührt


def test_gain_continuous_across_blocks():
    w = _voice_windows([_snd(10, 8)], 2.5)
    whole = _voice_gain(w, 0, 20 * SR)
    parts = np.concatenate([_voice_gain(w, a, a + SR) if _voice_gain(w, a, a + SR) is not None else np.ones(SR, np.float32)
                            for a in range(0, 20 * SR, SR)])
    assert np.allclose(whole, parts)
