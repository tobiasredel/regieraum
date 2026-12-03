"""Transkript der Folge folgt dem Schnitt, auch wenn nur neu gemischt wird (write_vtt)."""
from pipeline.transcribe import write_vtt
from pipeline.util import write_json


def test_vtt_follows_cut(tmp_path):
    work, out = tmp_path / "work", tmp_path / "out"
    work.mkdir(); out.mkdir()
    write_json(work / "report.json", {"session_duration_ms": 60000})
    write_json(out / "transcript.json", {"segments": [
        {"start_ms": 1000, "end_ms": 3000, "speaker": "A", "text": "bleibt"},
        {"start_ms": 21000, "end_ms": 25000, "speaker": "B", "text": "fliegt raus"},
        {"start_ms": 41000, "end_ms": 43000, "speaker": "A", "text": "auch drin"},
    ]})
    m = {"work_dir": str(work), "out_dir": str(out), "edl": {"trim_start_ms": 0, "trim_end_ms": None,
                                                             "cuts": [{"from_ms": 20000, "to_ms": 40000}]}}
    assert write_vtt(m)
    vtt = (out / "transcript.vtt").read_text()
    assert "bleibt" in vtt and "auch drin" in vtt and "fliegt raus" not in vtt
    assert "00:00:21.000 --> 00:00:23.000" in vtt


def test_no_transcript(tmp_path):
    (tmp_path / "out").mkdir()
    assert write_vtt({"work_dir": str(tmp_path), "out_dir": str(tmp_path / "out")}) is False
