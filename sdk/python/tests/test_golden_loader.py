"""The golden loader itself (``tests/golden.py``): it must read every
transcript of ``protocol/golden`` at collection time, keep a push line that sits
between a request and its response header, and keep every harness directive as
a step instead of failing on a name it does not know."""

import pytest

from .golden import (
    Case,
    Directive,
    Event,
    ReplayPort,
    Request,
    Vector,
    all_golden_files,
    is_known_directive,
    parse_file,
    parse_text,
)

FILES = all_golden_files()


def kinds(case: Case) -> list[str]:
    return [type(step).__name__ for step in case.steps]


def test_it_finds_every_transcript_of_the_directory():
    assert len(FILES) >= 25
    assert "stream" in FILES and "timestamp" in FILES


@pytest.mark.parametrize("name", FILES)
def test_a_transcript_is_read_without_failing_and_has_cases(name):
    assert parse_file(name)


def test_every_directive_of_every_transcript_is_one_the_harness_knows():
    unknown = {
        step.text.split(maxsplit=1)[0]
        for name in FILES
        for case in parse_file(name)
        for step in case.steps
        if isinstance(step, Directive)
        and not is_known_directive(step.text.split(maxsplit=1)[0])
    }
    assert unknown == set()


def test_stream_txt_keeps_its_push_lines_and_its_loss_and_read_steps():
    steps = [s for case in parse_file("stream") for s in case.steps]
    assert any(isinstance(s, Event) for s in steps)
    names = {s.text.split(maxsplit=1)[0] for s in steps if isinstance(s, Directive)}
    assert {"stream_loss", "host_read"} <= names


def test_a_subscribe_off_pairs_with_its_ok_and_the_end_block_stays_ahead_of_it():
    requests = [
        s
        for case in parse_file("stream")
        for s in case.steps
        if isinstance(s, Request) and s.text == "subscribe off"
    ]
    assert requests
    assert all(r.response == ["OK"] for r in requests)
    assert all(w.startswith("! TS ") for r in requests for w in r.pre_events)
    assert any(len(r.pre_events) == 1 for r in requests)


def test_xfer_events_is_read_as_codec_vectors():
    vectors = [
        s
        for case in parse_file("xfer-events")
        for s in case.steps
        if isinstance(s, Vector)
    ]
    assert len(vectors) >= 12
    assert all(v.wire.startswith("! TS ") and v.bytes_hex for v in vectors)


class TestGrammar:
    def test_a_request_pairs_with_the_ok_that_follows_push_lines(self):
        [case] = parse_text("x", "> subscribe off\n< ! TS AAAA\n< OK\n")
        assert kinds(case) == ["Request"]
        request = case.steps[0]
        assert isinstance(request, Request)
        assert (request.text, request.response, request.pre_events) == (
            "subscribe off",
            ["OK"],
            ["! TS AAAA"],
        )

    def test_a_continuation_line_is_not_a_push_line_nor_the_other_way_round(self):
        [case] = parse_text(
            "x",
            "> ts get 2\n< OK count=1 overflow=0\n<   in=0x1 t=5 k=0\n"
            "< ! PATTERN_DONE loops=1\n",
        )
        assert kinds(case) == ["Request", "Event"]
        request = case.steps[0]
        assert isinstance(request, Request)
        assert request.response == ["OK count=1 overflow=0", "  in=0x1 t=5 k=0"]

    def test_push_lines_with_no_response_header_after_them_stay_events(self):
        [case] = parse_text("x", "> ping 1\n< ! TS AAAA\n~ advance us=5\n")
        assert kinds(case) == ["Request", "Event", "Directive"]
        request = case.steps[0]
        assert isinstance(request, Request)
        assert (request.response, request.pre_events) == ([], [])

    def test_a_directive_keeps_its_text(self):
        [case] = parse_text(
            "x", "~ stream_loss torn=2 stall\n~ in=0x00000001\n~ advance\n"
        )
        assert [s.text for s in case.steps if isinstance(s, Directive)] == [
            "stream_loss torn=2 stall",
            "in=0x00000001",
            "advance",
        ]

    def test_a_blank_line_ends_the_case_and_a_title_line_names_the_next(self):
        cases = parse_text(
            "x", "# --- one ---\n> a\n< OK\n\n# --- two ---\n> b\n< OK\n"
        )
        assert [c.title for c in cases] == ["one", "two"]

    def test_an_unrecognised_line_is_an_error_naming_the_line(self):
        with pytest.raises(AssertionError, match=r"x\.txt:3: unrecognised golden line"):
            parse_text("x", "> a\n< OK\nwhat\n")

    def test_a_vector_line_without_bytes_is_an_error_naming_the_line(self):
        with pytest.raises(
            AssertionError, match=r"x\.txt:1: vector line without bytes"
        ):
            parse_text("x", "line: ! TS AAAA\n")


class TestAnUnknownDirectiveInAReplay:
    TEXT = "> ping 1\n< OK pong=1\n~ future_directive x=1\n> ping 2\n< OK pong=2\n"

    def test_it_is_read_without_failing(self):
        [case] = parse_text("x", self.TEXT)
        assert kinds(case) == ["Request", "Directive", "Request"]

    def test_it_fails_the_replay_of_that_case_naming_the_directive(self):
        [case] = parse_text("x", self.TEXT)
        port = ReplayPort(case, handshake=False)
        port.write(b"ping 1\r\n")
        assert any(
            "future_directive" in m and "not known to this harness" in m
            for m in port.mismatches
        )

    def test_a_known_directive_is_skipped(self):
        [case] = parse_text(
            "x", "> ping 1\n< OK pong=1\n~ advance us=5\n> ping 2\n< OK pong=2\n"
        )
        port = ReplayPort(case, handshake=False)
        port.write(b"ping 1\r\n")
        port.write(b"ping 2\r\n")
        assert port.mismatches == []
        assert port.exhausted
