"""Shared presentation for edited footage and imported talking-head videos."""
from __future__ import annotations

import json
from pathlib import Path
import re

from .errors import ContentEngineError
from .narration_alignment import align_narration, spoken_key
from .prompt_ref import prompt_ref

TEMPLATES = {"topic_fixed", "key_points"}
CAPTION_STYLES = {"bold_yellow", "word_highlight", "keyword_pop", "moving_pill", "phrase_slide", "clean_business", "layered_v1", "impact_v1", "minimal_v1", "layered_v2", "impact_v2", "minimal_v2", "layered_v3", "impact_v3", "minimal_v3", "layered_v4", "impact_v4", "minimal_v4", "rise_v5", "kinetic_v5", "glow_v5", "redbar_v5", "tagline_v5", "songti_v5"}
# v5 packaging templates (2026-11-24): lead mixes pick one, digital humans plan one. The last three are
# copied one to one from the user's own best videos (2026-11-26); mixes default to tagline_v5.
MIX_CAPTION_STYLES = ("tagline_v5", "redbar_v5", "songti_v5", "rise_v5", "kinetic_v5", "glow_v5")
DEFAULT_MIX_CAPTION_STYLE = "tagline_v5"
# Batches saved before 1.3.79 without a template keep the look their first videos got.
LEGACY_MIX_CAPTION_STYLE = "rise_v5"
# A batch may ask for "random": its videos take the copied looks in turn from a start picked by the
# batch, so neighbours differ (user 2026-11-24; copied looks only since 2026-11-26).
MIX_RANDOM_STYLES = ("tagline_v5", "redbar_v5", "songti_v5")
RANDOM_MIX_CAPTION_STYLE = "random"
MAX_DISPLAY_TITLE = 30


# Each video of a batch gets its own framing and mild grade (against platform duplicate checks, user
# 2026-11-24). The first keeps the source picture; later ones take these in turn.
MIX_LOOKS = (
    {"zoom": 1.0, "originX": 0.5, "originY": 0.5, "grade": "none"},
    {"zoom": 1.08, "originX": 0.5, "originY": 0.38, "grade": "warm"},
    {"zoom": 1.06, "originX": 0.5, "originY": 0.6, "grade": "cool"},
    {"zoom": 1.1, "originX": 0.42, "originY": 0.46, "grade": "crisp"},
    {"zoom": 1.05, "originX": 0.58, "originY": 0.5, "grade": "soft"},
)


def mix_look(order):
    return dict(MIX_LOOKS[int(order) % len(MIX_LOOKS)])


def mix_caption_style(choice, batch_id, order):
    if choice != RANDOM_MIX_CAPTION_STYLE:
        return choice or LEGACY_MIX_CAPTION_STYLE
    import hashlib
    start = int(hashlib.sha256(str(batch_id).encode("utf-8")).hexdigest()[:8], 16)
    return MIX_RANDOM_STYLES[(start + int(order)) % len(MIX_RANDOM_STYLES)]
NUMBER_WITH_UNIT = re.compile(r"[0-9０-９.零〇一二两三四五六七八九十百千万亿半几]+(?:万平|平方|平米|小时|分钟|公分|厘米|毫米|公斤|升|个|台|次|天|年|元|块|倍|人|米|点)(?:以内|以上|左右)?")

FUNCTION_CHARS = set("把的了在是这那就也都和与对给让被从到很还又")
GENERIC_WORDS = {"现场", "视频", "今天", "我们", "大家", "这个", "一个", "怎么", "什么"}


def mix_emphasis(title, narration, limit=8):
    """Keywords for a lead mix without a model call: the stretches the title and the voice-over
    share (the title names the hook, so the shared words are what the video is about) and
    numbers with units. Each is said in the narration, 2-8 characters, longest first."""
    clean = lambda text: re.sub(r"[\W_]+", "", str(text or ""))
    title, spoken = clean(title), str(narration or "")
    found = []
    for match in NUMBER_WITH_UNIT.finditer(spoken):
        # "一个", "一点", "几次" are filler; a number phrase counts from three characters ("一万平", "8小时").
        if 3 <= len(match.group(0)) <= 8:
            found.append(match.group(0))
    at = 0
    while at < len(title) - 1:
        best = ""
        for end in range(min(len(title), at + 8), at + 1, -1):
            if title[at:end] in spoken:
                best = title[at:end]
                break
        # Two-character pieces only when they are words of their own, not "把水" or "现场".
        if best and (len(best) >= 3 or not (set(best) & FUNCTION_CHARS or best in GENERIC_WORDS)):
            found.append(best)
        if best:
            at += len(best)
        else:
            at += 1
    unique = []
    for phrase in sorted(dict.fromkeys(found), key=len, reverse=True):
        if not any(phrase in kept for kept in unique):
            unique.append(phrase)
    return unique[:limit]


def display_topic(title):
    """Prefer an intact short phrase over a cut-off narration opener."""
    text = re.sub(r"\s+", " ", str(title or "")).strip()
    if len(text) <= 24:
        return text
    quoted = re.findall(r'[「“\"]([^」”\"]+)[」”\"]', text)
    phrases = [*quoted, *re.split(r"[，。！？；—,!?;]", text)]
    return next((phrase.strip() for phrase in phrases if 4 <= len(phrase.strip()) <= 24), text)


def presentation(captions, title, template_id="topic_fixed"):
    if template_id not in TEMPLATES:
        raise ContentEngineError("invalid_video_template", "请选择有效的视频模板。")
    # Extract from the verified spoken track, retaining observed sentence edges.
    sentences = [unit for caption in captions for unit in
                 (caption.get("alignment", {}).get("sentences") or [caption])]
    points = []
    for sentence in sentences:
        text = re.split(r"[，。！？；,!?;]", str(sentence.get("text") or ""))[0].strip()
        if not text or text in {item["text"] for item in points}:
            continue
        points.append({"text": display_topic(text), "startMs": int(sentence["start_ms"]),
                       "endMs": int(sentence["end_ms"])})
    if len(points) > 6:
        points = [points[round(index * (len(points) - 1) / 5)] for index in range(6)]
    for index in range(len(points) - 1):
        points[index]["endMs"] = points[index + 1]["startMs"]
    topic = display_topic(title) or (points[0]["text"] if points else "")
    return {"templateId": template_id, "topic": topic, "points": points}


def prepare_cover(domain, row, recipe, should_stop=None):
    """Observe the delivered MP4, then freeze its chosen frame and cover plan."""
    packaging = recipe.setdefault("packaging", {})
    cover = packaging.setdefault("cover", {})
    old_plan = cover.get("plan") or {}
    if old_plan.get("reference_path"):
        return domain._validate_generated_path(old_plan["reference_path"])
    source = domain._validate_generated_path(row["output_path"])
    work = source.parent / "cover-evidence"
    work.mkdir(exist_ok=True)
    analyzer = domain.analyzer
    cloud = getattr(analyzer, "cloud_client", None)
    if cloud is None or not cloud.configured:
        raise ContentEngineError("cover_analysis_unavailable", "封面分析尚未配置，视频已保留。")
    stop = should_stop or (lambda: False)
    audio = work / "final-audio.wav"
    analyzer._command([analyzer.ffmpeg_path, "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "16000", str(audio)])
    try:
        recognized = cloud.transcribe(audio, stop)
    finally:
        audio.unlink(missing_ok=True)
    transcript = "".join(str(item.get("transcript") or item.get("text") or "") for item in recognized)
    if not spoken_key(transcript):
        raise ContentEngineError("cover_transcript_empty", "未识别到成片口播，暂不能提炼封面标题。视频已保留。")
    if stop():
        raise ContentEngineError("cover_poll_interrupted", "封面准备已暂停。")
    frames = analyzer._extract_frames(source, work, int(row["duration_ms"]), analyze_visual=False)
    observed = cloud.understand_frames(frames)
    if not observed:
        raise ContentEngineError("cover_analysis_invalid", "未得到成片画面分析，视频已保留。")
    plan = cloud._structured_completion(
        messages=[{"role": "user", "content": prompt_ref("video.presentation.cover")
            + json.dumps({"transcript": transcript[:8000], "frames": observed}, ensure_ascii=False)}],
        model=cloud.selection_model, empty_code="cover_analysis_invalid", empty_message="未得到可用的封面方案。",
        operation_label="成片封面提炼", validate=lambda item: isinstance(item.get("headline_lines"), list))
    index = plan.get("frame_index")
    if type(index) is not int or not 0 <= index < len(frames):
        raise ContentEngineError("cover_analysis_invalid", "封面未选中有效成片帧。")
    lines = validate_headlines(plan.get("headline_lines"))
    evidence = str(plan.get("evidence") or "").strip()
    if not spoken_key(evidence) or spoken_key(evidence) not in spoken_key(transcript):
        raise ContentEngineError("cover_analysis_invalid", "封面标题缺少成片口播依据，视频已保留。")
    reference = work / "selected-frame.jpg"
    analyzer._command([analyzer.ffmpeg_path, "-y", "-ss", f"{frames[index]['timestamp_ms']/1000:.3f}",
                       "-i", str(source), "-frames:v", "1", "-q:v", "2", str(reference)])
    cover["plan"] = {"version": 1, "style": "product_demo" if plan.get("style") == "product_demo" else "talking_head",
                     "headline_lines": lines, "evidence": evidence, "reference_path": str(reference),
                     "frame_timestamp_ms": frames[index]["timestamp_ms"], "source": "finished_video"}
    return reference


def validate_headlines(lines):
    if (not isinstance(lines, list) or not 1 <= len(lines) <= 2
            or any(not isinstance(line, str) or not line.strip() or len(line.strip()) > 12
                   or any(ord(char) < 32 for char in line) for line in lines)):
        raise ContentEngineError("invalid_cover_title", "封面标题为1至2行，每行最多12个字。")
    return [line.strip() for line in lines]


def run_imported_video(domain, task_id, payload):
    source = Path(payload["managed_path"]).resolve(strict=True)
    source.relative_to((domain.data_dir / "video-imports").resolve())
    analyzer = domain.analyzer
    renderer = getattr(domain.renderer, "ffmpeg_renderer", domain.renderer)
    probe = renderer._probe_rendered_media(source)
    duration = int(probe["duration_ms"])
    if not 1000 <= duration <= 180000:
        raise ContentEngineError("invalid_video_duration", "视频时长须为1至180秒。")
    prepared = payload.get("prepared_transcript")
    if prepared is not None:
        from .volcengine_media import VolcengineMediaClient
        if (prepared.get("time_unit") != "ms"
                or prepared.get("source_sha256") != domain._sha256_file(source)):
            raise ContentEngineError("invalid_video_transcript", "已准备字幕与视频不匹配，未重新调用识别。")
        segments = VolcengineMediaClient.asr_sentences({"result": {"utterances": prepared["utterances"]}})
    else:
        cloud = getattr(analyzer, "cloud_client", None)
        if cloud is None or not cloud.configured:
            raise ContentEngineError("voice_verification_unavailable", "请先配置语音识别，以核对数字人口播。")
        audio = source.with_suffix(".wav")
        analyzer._command([analyzer.ffmpeg_path, "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "16000", str(audio)])
        try:
            segments = cloud.transcribe(audio, lambda: domain._should_stop(task_id))
        finally:
            audio.unlink(missing_ok=True)
    script = payload["confirmed_script"]
    # Allow 100ms tolerance for AAC muxing duration rounding (typically 1-50ms) so
    # valid prepared transcripts do not fail packaging after paid video generation.
    alignment = align_narration(script, segments, duration + 100)
    if not alignment.get("matched") or alignment.get("source") not in {"asr_words", "asr_sentences"}:
        raise ContentEngineError("digital_human_script_mismatch", "视频实际口播与确认文案不一致，原视频已保留，请检查后重新生成。")
    for key in ("words", "sentences"):
        for unit in alignment.get(key) or []:
            if int(unit["end_ms"]) > duration > int(unit["start_ms"]):
                unit["end_ms"] = duration
    captions = [{"text": script, "start_ms": 0, "end_ms": duration, "alignment": alignment,
                 "caption_source": "source_transcript", "timing": "asr_aligned"}]
    recipe = {"kind": "course", "imported_base_video": str(source.relative_to(domain.data_dir)),
              "voice_segment": {"start_ms": 0, "end_ms": duration}, "captions": captions,
              "caption_presentation": "reference_narration", "subtitle_style": {"preset": "social_pop"},
              "presentation": presentation(captions, payload["title"], payload["template_id"]),
              "packaging": {"preset_id": "knowledge_focus", "title": payload["title"], "events": [],
                  "cover": {"mode": "local_frame", "status": "pending", "auto_generate": payload.get("cover_mode") in {"apimart", "ai_design"},
                            # ai_design: a 3:4 cover drawn from a frame of the clean source video, title included.
                            **({"auto_design": {"subject": "product" if payload["source_id"].startswith("product_video_") else "person"}}
                               if payload.get("cover_mode") == "ai_design" else {})},
                  "visualRenderer": {"requestedEngine": "remotion", "visualStyleId": "social_pop", "allowFallback": False}}}
    if payload.get("caption_style_id"):
        recipe["caption_style_id"] = payload["caption_style_id"]
    recipe["emphasis_phrases"] = payload.get("emphasis_phrases", [])
    if payload.get("narration_plan"):
        recipe["narration_plan"] = payload["narration_plan"]
    if payload.get("audio_profile") == "narration_v2":
        recipe["imported_audio_profile"] = "narration_v2"
    recipe["confirmed_script"] = script
    # No fixed topic bar over imported videos (digital human and product): the title
    # belongs on the cover, and the bar read as an old course template.
    recipe["presentation"]["showTitle"] = False
    if payload.get("music_track_id"):
        music = domain._select_auto_mix_music({}, required_duration_ms=duration, allowed_track_ids=[payload["music_track_id"]])
        if music is None:
            raise ContentEngineError("digital_human_music_unavailable", "所选配乐当前不可用，请选择有效的授权音乐。")
        recipe["imported_music_path"] = music["managed_relative_path"]
        recipe["music_track_id"] = music["track_id"]
    video_id = domain._insert_generated(payload["project_id"], task_id, "course", recipe, {}, payload["title"], duration, recommended=True)
    domain._set_task(task_id, "rendering", progress=.35)
    domain._render_generated(video_id, task_id=task_id)
    return {"generated_video_id": video_id, "project_id": payload["project_id"], "status": "completed"}


def validate_narration_plan(plan, style):
    import math
    def finite(v):
        return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    if not isinstance(plan, dict) or plan.get("version") != 4 or plan.get("templateId") != style or style not in {"layered_v4", "impact_v4", "minimal_v4", "rise_v5", "kinetic_v5", "glow_v5", "redbar_v5", "tagline_v5", "songti_v5"} or len(json.dumps(plan)) > 100000:
        raise ContentEngineError("invalid_narration_plan", "包装方案无法核对，请重新本地包装。")
    events = plan.get("soundEvents", [])
    if not isinstance(events, list) or len(events) > 60:
        raise ContentEngineError("invalid_narration_plan", "音效方案无效。")
    last = -4000
    for event in events:
        if not isinstance(event, dict) or event.get("sound") not in {"click", "pop"} or not finite(event.get("startMs")) or event["startMs"] < 0 or event["startMs"] - last < 4000 or not finite(event.get("gain")) or not 0 <= event["gain"] <= .06:
            raise ContentEngineError("invalid_narration_plan", "音效时间或音量无效。")
        last = event["startMs"]
    return plan
