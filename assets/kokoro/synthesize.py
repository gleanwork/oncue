"""Synthesize narration segments with Kokoro ONNX and emit word-level timings.

Reads a JSON request from stdin:
  {
    "segments": [{"text": "...", "words": ["..."]}, ...],
    "breaks": [0.9, ...],
    "voice": "af_heart",
    "speed": 0.83,
    "lang": "en-us",
    "model_path": "/path/to/kokoro-v1.0.onnx",
    "voices_path": "/path/to/voices-v1.0.bin",
    "output_pcm": "/path/to/take.pcm"
  }

Writes mono signed 16-bit little-endian PCM to `output_pcm` and prints JSON to stdout:
  {
    "sample_rate": 24000,
    "duration": 12.345,
    "segments": [[[start, end], ...], ...],
    "breaks": [[start, end], ...]
  }
"""

from __future__ import annotations

import difflib
import json
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass

LEAD_IN_SECONDS = 0.25
TRAIL_OUT_SECONDS = 0.25


@dataclass(frozen=True)
class PhonemeTiming:
    phoneme: str
    start: float
    end: float


def group_phoneme_timings(
    timings: Sequence[PhonemeTiming],
) -> list[tuple[str, float, float]]:
    """Group consecutive non-space phoneme timings into spoken phoneme words."""
    groups: list[tuple[str, float, float]] = []
    chars: list[str] = []
    start: float | None = None
    end = 0.0
    for timing in timings:
        if timing.phoneme != " ":
            if start is None:
                start = float(timing.start)
            chars.append(timing.phoneme)
            end = float(timing.end)
        elif start is not None:
            groups.append(("".join(chars), start, end))
            chars = []
            start = None
    if start is not None:
        groups.append(("".join(chars), start, end))
    return groups


def align_words_to_timings(
    words: Sequence[str],
    timings: Sequence[PhonemeTiming],
    segment_duration: float,
    phonemize_word: Callable[[str], str],
) -> list[tuple[float, float]]:
    """Map exact script words onto Kokoro's phoneme timings.

    Strategy:
      1. Fast path: 1-to-1 match when space-delimited phoneme groups equal `len(words)`.
      2. Per-word group count path: handles numbers, hyphens, and URLs that expand
         to multiple phoneme groups (e.g. "400" -> 2 groups, "read-only" -> 2 groups)
         and standalone punctuation that produces 0 groups.
      3. SequenceMatcher fallback: aligns concatenated per-word phonemes against the
         emitted non-space phoneme stream monotonically when context shifts boundaries.
    """
    if not words:
        return []

    nonspace = [t for t in timings if t.phoneme != " "]
    if not nonspace:
        step = segment_duration / len(words) if segment_duration > 0 else 0.0
        return [(i * step, (i + 1) * step) for i in range(len(words))]

    groups = group_phoneme_timings(timings)
    if len(groups) == len(words):
        return _normalize_spans([(s, e) for _, s, e in groups], segment_duration)

    per_word_groups = [[g for g in phonemize_word(w).split() if g] for w in words]
    if sum(len(g) for g in per_word_groups) == len(groups):
        spans: list[tuple[float, float]] = []
        cursor = 0
        prev_end = groups[0][1] if groups else 0.0
        for wg in per_word_groups:
            if not wg:
                spans.append((prev_end, prev_end))
                continue
            start = groups[cursor][1]
            end = groups[cursor + len(wg) - 1][2]
            spans.append((start, end))
            prev_end = end
            cursor += len(wg)
        return _normalize_spans(spans, segment_duration)

    expected_parts: list[str] = []
    word_ranges: list[tuple[int, int]] = []
    pos = 0
    for wg in per_word_groups:
        piece = "".join(wg)
        expected_parts.append(piece)
        word_ranges.append((pos, pos + len(piece)))
        pos += len(piece)
    expected_str = "".join(expected_parts)
    actual_str = "".join(t.phoneme for t in nonspace)

    if not expected_str:
        step = segment_duration / len(words) if segment_duration > 0 else 0.0
        return [(i * step, (i + 1) * step) for i in range(len(words))]

    matcher = difflib.SequenceMatcher(None, expected_str, actual_str, autojunk=False)
    # Build a monotonic boundary map from expected_str index [0..len(expected_str)]
    # to actual_str index [0..len(actual_str)].
    boundary: list[int] = [0] * (len(expected_str) + 1)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "insert":
            boundary[i1] = j2
            continue
        span_i = i2 - i1
        span_j = j2 - j1
        if tag == "equal":
            for k in range(span_i + 1):
                boundary[i1 + k] = j1 + k
        else:
            for k in range(span_i + 1):
                boundary[i1 + k] = j1 + round(span_j * (k / span_i))

    n_actual = len(nonspace)
    spans = []
    prev_end = float(nonspace[0].start)
    for lo, hi in word_ranges:
        if lo == hi:
            spans.append((prev_end, prev_end))
            continue
        a = max(0, min(n_actual - 1, boundary[lo]))
        b = max(a + 1, min(n_actual, boundary[hi]))
        start = float(nonspace[a].start)
        end = float(nonspace[b - 1].end)
        spans.append((start, end))
        prev_end = end
    return _normalize_spans(spans, segment_duration)


def _normalize_spans(
    spans: Sequence[tuple[float, float]], segment_duration: float
) -> list[tuple[float, float]]:
    """Clamp word spans into [0, segment_duration] and keep them monotonic."""
    out: list[tuple[float, float]] = []
    cursor = 0.0
    limit = max(0.0, float(segment_duration))
    for raw_start, raw_end in spans:
        start = max(cursor, min(limit, float(raw_start)))
        end = max(start, min(limit, float(raw_end)))
        out.append((start, end))
        cursor = end
    return out


def synthesize(request: dict) -> dict:
    import numpy as np
    from kokoro_onnx import Kokoro

    model_path = request["model_path"]
    voices_path = request["voices_path"]
    voice = request["voice"]
    speed = float(request["speed"])
    lang = str(request.get("lang", "en-us"))
    segments = request["segments"]
    breaks = request["breaks"]
    output_pcm = request["output_pcm"]

    kokoro = Kokoro(model_path, voices_path)
    if not kokoro.has_timings:
        raise RuntimeError(
            f"Kokoro model {model_path} does not expose a duration output. "
            "Install the model-files-v1.1 weights with `oncue kokoro setup`."
        )
    if voice not in kokoro.voices:
        available = ", ".join(kokoro.get_voices()[:8])
        raise RuntimeError(
            f"Kokoro voice {voice!r} is not in {voices_path} (available include: {available})."
        )

    if len(breaks) != max(0, len(segments) - 1):
        raise ValueError(
            f"Expected {max(0, len(segments) - 1)} breaks for {len(segments)} segments, got {len(breaks)}."
        )

    def phonemize_word(word: str) -> str:
        return kokoro.tokenizer.known(kokoro.tokenizer.phonemize(word, lang))

    audio_parts: list[np.ndarray] = []
    segment_spans: list[list[list[float]]] = []
    break_spans: list[list[float]] = []
    sample_rate: int | None = None
    total_samples = 0

    for idx, seg in enumerate(segments):
        seg_text = seg["text"].strip()
        seg_words = seg["words"]
        if not seg_text or not seg_words:
            segment_spans.append([])
        else:
            samples, sr, raw_timings = kokoro.create_timed(
                seg_text,
                voice=voice,
                speed=speed,
                lang=lang,
                trim=True,
            )
            if sample_rate is None:
                sample_rate = int(sr)
                lead = np.zeros(int(round(LEAD_IN_SECONDS * sample_rate)), dtype=np.float32)
                audio_parts.append(lead)
                total_samples += len(lead)
            elif int(sr) != sample_rate:
                raise RuntimeError(f"Inconsistent sample rate: expected {sample_rate}, got {sr}")

            seg_offset = total_samples / sample_rate
            seg_duration = len(samples) / sample_rate
            phoneme_timings = [
                PhonemeTiming(t.phoneme, float(t.start), float(t.end))
                for t in raw_timings
            ]
            word_spans = align_words_to_timings(
                seg_words, phoneme_timings, seg_duration, phonemize_word
            )
            segment_spans.append(
                [
                    [round(seg_offset + s, 6), round(seg_offset + e, 6)]
                    for s, e in word_spans
                ]
            )
            audio_parts.append(np.asarray(samples, dtype=np.float32))
            total_samples += len(samples)

        if idx < len(breaks):
            if sample_rate is None:
                sample_rate = 24000
                lead = np.zeros(int(round(LEAD_IN_SECONDS * sample_rate)), dtype=np.float32)
                audio_parts.append(lead)
                total_samples += len(lead)
            break_sec = max(0.0, float(breaks[idx]))
            silence_samples = int(round(break_sec * sample_rate))
            b_start = total_samples / sample_rate
            if silence_samples > 0:
                audio_parts.append(np.zeros(silence_samples, dtype=np.float32))
                total_samples += silence_samples
            b_end = total_samples / sample_rate
            break_spans.append([round(b_start, 6), round(b_end, 6)])

    if sample_rate is None:
        sample_rate = 24000

    trail = np.zeros(int(round(TRAIL_OUT_SECONDS * sample_rate)), dtype=np.float32)
    audio_parts.append(trail)
    total_samples += len(trail)

    waveform = np.concatenate(audio_parts) if audio_parts else np.zeros(0, dtype=np.float32)
    pcm = np.round(np.clip(waveform, -1.0, 1.0) * 32767.0).astype("<i2")
    with open(output_pcm, "wb") as fp:
        fp.write(pcm.tobytes())

    return {
        "sample_rate": sample_rate,
        "duration": round(total_samples / sample_rate, 6),
        "segments": segment_spans,
        "breaks": break_spans,
    }


def main() -> None:
    request = json.load(sys.stdin)
    result = synthesize(request)
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
