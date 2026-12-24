"""Run the user's selected script directions as one resumable production queue."""
import bisect
import copy
import json
import math
import os
import re
import shutil
import time
from difflib import SequenceMatcher
from pathlib import Path
from uuid import uuid4

from .errors import ContentEngineError
from . import failure_journal
from . import narrated_brief
from .prompt_ref import prompt_ref


LOCAL_RENDER_ERRORS = frozenset({
    'render_failed', 'render_timeout', 'renderer_failed', 'media_tools_unavailable',
    'media_encoder_unavailable', 'remotion_runtime_unavailable', 'remotion_render_failed',
    'remotion_render_timeout', 'audio_probe_failed',
})
MAPPING_ERRORS = frozenset({
    'narrated_mapping_invalid', 'narrated_copy_too_long', 'narrated_candidate_invalid',
    'narrated_duplicate', 'narrated_edit_mismatch', 'narrated_edit_rejected',
})
# Visual fact failures that cannot happen on the follow-script path. A confirmed
# script skipped for one of them may run again there in default mode.
VISUAL_REVIEW_ERRORS = frozenset({
    'narrated_facts_invalid', 'narrated_claim_review_invalid', 'narrated_frames_missing',
})
FOLLOW_SCRIPT_REASON = '按文案生成，未做画面事实核对'


def require(condition, code, message):
    if not condition:
        raise ContentEngineError(code, message)


def strict_visual_review(batch):
    """Older batches have no switch; only an explicit True keeps the visual fact audit."""
    return (batch.get('settings') or {}).get('strict_visual_review') is True


def follows_script(batch, candidate=None):
    """Default mode never enters the paid visual review: the confirmed copy, its text-only
    variations and any work left by an earlier build are all arranged by the script."""
    return not strict_visual_review(batch)


def stagger_offset(batch, index):
    """Where work ``index`` (1-based) starts inside each material's spare footage.

    Deterministic and different for every work of a batch, so confirmed copies of
    several directions and the variations do not all begin on the same shots.
    """
    total = len(batch.get('production_jobs') or []) or int(batch.get('target_count') or 0) or 1
    return max(0, int(index or 1) - 1) / (max(total, int(index or 1)) + 1)


def clear_selection(batch):
    batch.pop('script_selections', None)
    batch.pop('production_jobs', None)
    batch.pop('_active_production_job', None)


def retryable_planning_jobs(batch):
    if batch.get('_planning_inflight') or batch.get('status') == 'outcome_unknown':
        return []
    candidates = {c['candidate_id']: c for c in batch.get('candidates', [])}

    def retryable(job):
        candidate = candidates.get(job.get('candidate_id'), {})
        if candidate.get('_confirmed_script') and not strict_visual_review(batch):
            if candidate.get('status') == 'outcome_unknown' or 'unknown' in str(candidate.get('error_code', '')):
                return False
            if job.get('error_code') in VISUAL_REVIEW_ERRORS:
                return not candidate.get('_run_id')
        return (job.get('error_code') in MAPPING_ERRORS | {'cloud_response_invalid', 'narrated_brief_invalid', 'volcengine_request_rejected', 'narrated_no_usable_candidate', 'narrated_cta_timing_missing', 'narrated_variation_invalid', 'auto_mix_voice_verification_failed'}
                and (not candidate.get('_run_id')
                     or job.get('error_code') in {'narrated_copy_too_long', 'narrated_cta_timing_missing', 'auto_mix_voice_verification_failed'}))
    return [job for job in batch.get('production_jobs', [])
            if job.get('status') == 'skipped' and retryable(job)]


def retry_failed_planning(batch):
    for job in retryable_planning_jobs(batch):
        batch.setdefault('_production_retry_history', []).append(copy.deepcopy(job))
        job.update(status='queued', format_retries=0)
        candidate = next((c for c in batch['candidates'] if c['candidate_id'] == job.get('candidate_id')), None)
        if candidate:
            if job.get('error_code') == 'narrated_copy_too_long' and candidate.get('_run_id'):
                # A measured voice overflow needs a new reviewed shot plan.
                # Keep the old run and its completed TTS/ASR artifacts in place;
                # the new run can reuse those artifacts by cache key.
                candidate.pop('_run_id')
                candidate['_voice_capacity_retry'] = True
            candidate['status'] = 'planned' if candidate.get('_run_id') else 'needs_review'
        for item in (job, candidate):
            if item:
                item.pop('error', None)
                item.pop('error_code', None)


def _available_unique_duration_ms(batch):
    by_asset = {}
    for shot in batch.get('available_shots', []):
        if not isinstance(shot, dict) or shot.get('usable') is False:
            continue
        asset_id = str(shot.get('asset_id') or '')
        start = int(shot.get('source_start_ms') or 0)
        end = int(shot.get('source_end_ms') or 0)
        if asset_id and end > start:
            by_asset.setdefault(asset_id, []).append((start, end))
    total = 0
    for intervals in by_asset.values():
        merged = []
        for start, end in sorted(intervals):
            if merged and start <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], end))
            else:
                merged.append((start, end))
        total += sum(end - start for start, end in merged)
    return total


def _require_unique_footage_capacity(batch, requested_count):
    minimum_seconds = int(batch.get('settings', {}).get('minimum_duration_seconds') or 0)
    # The default mode replays footage when the copy outruns it; only strict review needs unique pictures.
    if minimum_seconds <= 0 or follows_script(batch):
        return
    available_ms = _available_unique_duration_ms(batch)
    maximum_count = available_ms // (minimum_seconds * 1000)
    require(requested_count <= maximum_count, 'narrated_insufficient_unique_footage',
            f'当前不重复可用画面约 {available_ms // 1000} 秒，按每条至少 {minimum_seconds} 秒最多可制作 {maximum_count} 条；请减少数量或补充素材。')


def _require_source_duration_upper_bound(domain, batch, requested_count):
    """Reject a video-only batch when even its raw duration cannot cover the target."""
    minimum_seconds = int(batch.get('settings', {}).get('minimum_duration_seconds') or 0)
    ids = set(asset for group in batch['groups'].values() for asset in group)
    if not minimum_seconds or not ids or follows_script(batch):
        return
    rows = [domain.d._asset_row(asset_id) for asset_id in ids]
    if any(row['media_kind'] != 'video' or not row['duration_ms'] for row in rows):
        return
    raw_ms = sum(int(row['duration_ms']) for row in rows)
    require(raw_ms >= requested_count * minimum_seconds * 1000,
            'narrated_insufficient_unique_footage',
            f'全部原视频合计仅约 {raw_ms // 1000} 秒，无法制作 {requested_count} 条每条至少 '
            f'{minimum_seconds} 秒且不重复画面的作品；请减少数量或补充素材。')


def _validate_music_capacity(domain, batch, settings, narrations):
    """Reject an unusable music policy before any paid voice request starts."""
    domain.d.normalize_music_settings(settings)
    mode = settings.get('music_mode')
    # Batches created before explicit music modes existed used an empty track
    # list to mean voice-only. Preserve that persisted meaning; new batches
    # always write ``music_mode: auto`` when automatic music is desired.
    if mode is None:
        if not settings.get('music_track_ids'):
            return
        mode = 'selected'
    if mode == 'none':
        return
    track_ids = list(settings.get('music_track_ids') or [])
    allowed = track_ids if mode == 'selected' else None
    estimated_ms = max(
        (domain._estimated_speech_duration_ms(batch, [text]) for text in narrations),
        default=1,
    )
    selected = domain.d._select_auto_mix_music(
        {},
        required_duration_ms=estimated_ms,
        allowed_track_ids=allowed,
    )
    if selected is not None:
        return
    if mode == 'selected':
        raise ContentEngineError(
            'narrated_music_pool_empty',
            '已选配乐当前不可用、授权证据缺失或时长不足，请更换曲目后再开始制作。',
        )
    raise ContentEngineError(
        'auto_mix_licensed_music_required',
        '自动配乐暂不可用，请检查曲库后重试，或在更多设置中明确选择不加配乐。',
    )


def _validate_render_capacity(domain):
    """Fail locally before TTS when the formal renderer cannot run.

    Test doubles and older renderers may not expose a capability contract, so
    the check is intentionally additive.  The production renderer does expose
    the Remotion capability; a missing worker/runtime is a deterministic local
    failure and must not consume a paid voice request first.
    """
    renderer = getattr(domain.d, 'renderer', None)
    capability = getattr(renderer, 'capability', None)
    if not isinstance(capability, dict):
        return
    if capability.get('available') is False:
        raise ContentEngineError(
            capability.get('code') or 'media_tools_unavailable',
            '本机视频渲染组件暂不可用，已停止制作，未生成配音；请检查 FFmpeg 与编码器后重试。',
        )
    remotion = capability.get('remotion')
    if isinstance(remotion, dict) and remotion.get('available') is not True:
        raise ContentEngineError(
            'remotion_runtime_unavailable',
            '本机正式渲染组件暂不可用，已停止制作，未生成配音；请检查 Remotion 运行时后重试。',
        )


def confirm_selections(domain, request):
    b = domain._load(request.get('batch_id'))
    domain._idle(b)
    require(b.get('settings', {}).get('workflow_version') == 2,
            'invalid_narrated_settings', '该批次使用旧版制作流程。')
    requested = request.get('selections')
    require(not narrated_brief.enabled(b) or isinstance(requested, list) and len(requested) == 1,
            'invalid_narrated_selection', '请选择一个方案，可展开批量设置调整制作数量。')
    require(isinstance(requested, list) and 1 <= len(requested) <= 3,
            'invalid_narrated_selection', '请选择一到三个文案方向。')
    options = {c['candidate_id']: c for c in b.get('script_options', [])}
    selections = []
    seen = set()
    # Validate the whole request before changing any draft or confirmation.
    for item in requested:
        require(isinstance(item, dict) and not set(item) - {'script_id', 'revision', 'count'},
                'invalid_narrated_selection', '文案选择格式无效。')
        script_id = item.get('script_id')
        require(isinstance(script_id, str) and script_id in options and script_id not in seen,
                'invalid_narrated_selection', '请选择有效且不重复的文案方向。')
        option = options[script_id]
        issue = narrated_brief.issue(option, b)
        require(not issue, 'narrated_brief_invalid', issue)
        require(type(item.get('revision')) is int and item['revision'] == option['revision'],
                'narrated_script_revision_changed', '文案版本已更新，请查看最新正文后确认。')
        require(type(item.get('count')) is int and 1 <= item['count'] <= 300,
                'invalid_narrated_count', '每个方向请填写1到300的整数。')
        selections.append({**item, 'narration': option['narration'], 'title': option['title'],
                           'direction': {key: option.get(key, '') for key in (
                               ('audience', 'pain_point', 'angle', 'framework', 'summary')
                               if narrated_brief.enabled(b) else ('audience', 'pain_point', 'angle'))}})
        seen.add(script_id)
    total = sum(item['count'] for item in selections)
    require(total <= 300, 'invalid_narrated_count', '本批合计最多生成300条。')
    settings = request.get('settings', b['settings'])
    require(isinstance(settings, dict) and settings.get('minimum_duration_seconds', 0) == b['settings'].get('minimum_duration_seconds', 0),
            'narrated_settings_changed', '最短时长已改变，请先重新准备文案。')
    # User-supplied copy intentionally reaches confirmation before paid material
    # analysis. Enforce the same capacity gate here when evidence already exists;
    # otherwise run_production applies it immediately after analysis and before
    # planning, voice generation or rendering.
    if b.get('available_shots'):
        _require_unique_footage_capacity({**b, 'settings': settings}, total)
    else:
        _require_source_duration_upper_bound(domain, {**b, 'settings': settings}, total)
    minimum_seconds = int(settings.get('minimum_duration_seconds') or 0)
    if minimum_seconds and strict_visual_review({**b, 'settings': settings}):
        probe = {**b, 'settings': settings}
        probe.pop('_speech_budget', None)
        for selected in selections:
            estimated_ms = domain._estimated_speech_duration_ms(probe, [selected['narration']])
            require(estimated_ms >= minimum_seconds * 1000 + 100,
                    'narrated_duration_too_short',
                    f'《{selected["title"]}》预计口播约 {estimated_ms / 1000:.1f} 秒，'
                    f'不足要求的 {minimum_seconds} 秒；请补充内容后重新确认。')
    _validate_music_capacity(
        domain,
        {**b, 'settings': settings},
        settings,
        [item['narration'] for item in selections],
    )
    # The voice this computer can use; a remembered one it cannot is replaced, never refused.
    persona = domain.d._usable_auto_mix_voice_persona(selected_id=settings.get('voice_persona_id'))
    if persona is not None and persona['provider'] != 'volcengine':
        persona = domain.d._approved_auto_mix_voice_persona(providers=('volcengine',)) or persona
    require(persona is not None, 'auto_mix_voice_persona_approval_required',
            '这台电脑上没有可用的配音声音，请更新到最新版本后再试；已有制作进度已保留。')
    require(persona['provider'] == 'volcengine', 'auto_mix_voice_persona_invalid',
            '当前声音不支持火山配音，请重新选择已批准的火山音色。')
    from .volcengine_tts import VolcengineTTSProvider
    require(VolcengineTTSProvider().configured, 'volcengine_tts_not_configured',
            '云端配音服务暂不可用；当前进度已保留，请稍后重试。')
    _validate_render_capacity(domain)
    previous = [{k: v for k, v in item.items() if k != 'confirmed_at'} for item in b.get('script_selections', [])]
    if previous == selections:
        require(settings == b['settings'], 'narrated_settings_changed', '本批已开始制作，请新建批次使用其他声音或配乐。')
        return domain.start(b['batch_id'], 'confirmed')  # start() switches an unusable voice itself.
    if settings.get('voice_persona_id') != persona['id']:
        settings = {**settings, 'voice_persona_id': persona['id']}
    require(not b.get('script_confirmation'), 'narrated_script_already_confirmed',
            '本批已开始制作；修改正文后重新确认，或新建批次选择其他方向。')
    if settings != b['settings']:
        domain.save({'batch_id': b['batch_id'], 'settings': settings})
        b = domain._load(b['batch_id'])
    now = domain.d._now()
    candidates, jobs = [], []
    for selected in selections:
        selected['confirmed_at'] = now
        for ordinal in range(1, selected['count'] + 1):
            job = {'script_id': selected['script_id'], 'ordinal': ordinal,
                   'production_index': len(jobs) + 1, 'candidate_id': None, 'status': 'queued'}
            if ordinal == 1:
                seed = copy.deepcopy(options[selected['script_id']])
                confirmation = {key: selected[key] for key in ('script_id', 'revision', 'narration', 'confirmed_at')}
                seed.update(_confirmed_script=confirmation, generated_video_id=None,
                            source_script_id=selected['script_id'], production_index=job['production_index'])
                seed.pop('_run_id', None)
                candidates.append(seed)
                job['candidate_id'] = seed['candidate_id']
            jobs.append(job)
    b.update(script_selections=selections, production_jobs=jobs, candidates=candidates,
             selected_script_id=selections[0]['script_id'], script_confirmation=copy.deepcopy(candidates[0]['_confirmed_script']),
             direction=copy.deepcopy(selections[0]['direction']), target_count=total,
             recommended_count=total, feasible_count=len(candidates), count_is_exact=True,
             approved=True, reasons=[])
    domain._store(b)
    return domain.start(b['batch_id'], 'confirmed')


def bind_planned_candidate(batch, candidate):
    job = batch.get('_active_production_job')
    if job is not None and not job.get('candidate_id'):
        candidate.update(source_script_id=job['script_id'], production_index=job['production_index'])
        job['candidate_id'] = candidate['candidate_id']


def resolve_planning_job(batch):
    """Called only after the existing provider-log confirmation has succeeded."""
    active = batch.get('_active_production_job') or {}
    job = next((item for item in batch.get('production_jobs', [])
                if item['production_index'] == active.get('production_index')), None)
    if job is None:
        return
    candidate = next((c for c in batch['candidates'] if c['candidate_id'] == job.get('candidate_id')), None)
    require(not (candidate or {}).get('_run_id'), 'narrated_planning_recovery_not_available',
            '该作品已进入配音制作，不能用重新规划代替核对原调用。')
    job['status'] = 'queued'
    for key in ('error', 'error_code'):
        job.pop(key, None)
        if candidate:
            candidate.pop(key, None)
    if candidate:
        candidate['status'] = 'needs_review'


def confirmed_narration_units(domain, batch, narration):
    """Keep the approved words local and give the editor measured sentence budgets."""
    durations = sorted(int(shot.get('target_duration_ms') or 0)
                       for shot in batch.get('available_shots', [])
                       if int(shot.get('target_duration_ms') or 0) > 0)
    max_chars = 80
    if durations:
        typical_shot_ms = durations[len(durations) // 2]
        max_chars = min(80, max(20, domain._max_narration_chars(
            batch, max(9000, typical_shot_ms * 3))))
    pieces = re.findall(r'.*?[。！？；!?;](?:[”’\"])?|.+$', narration, re.S)
    units = []
    for sentence in pieces:
        while len(sentence) > max_chars:
            boundary = max(sentence.rfind(mark, 0, max_chars) for mark in '，、：, ')
            end = boundary + 1 if boundary > 0 else max_chars
            units.append(sentence[:end])
            sentence = sentence[end:]
        if sentence:
            units.append(sentence)
    return [{'unit_id': f'U{number + 1}', 'text': text,
             'required_ms': domain._phrase_budget_ms(batch, text)}
            for number, text in enumerate(units)]


MAX_REPLAY_ROUNDS = 12


def replay_footage(batch, pool, needed_ms):
    """Copy longer than all the footage (user decision 2026-11-02: it still makes a video).

    Each further pass over the same pictures is a marked replay shot of its own: a new
    segment id, ``replay_round``, and the same source range. The no-repeat checks still hold
    inside each pass; a pass starts elsewhere in the footage so it does not open the same way.
    """
    total = sum(int(shot['target_duration_ms']) for shot in pool)
    if not pool or total <= 0:
        return pool
    # Packing paragraphs into whole shots leaves gaps, so one pass more than the bare ratio.
    rounds = min(MAX_REPLAY_ROUNDS, max(1, math.ceil(needed_ms / total)))
    known = {shot['segment_id'] for shot in batch.get('available_shots', [])}
    extended = list(pool)
    for number in range(1, rounds + 1):
        turn = (len(pool) * number) // (rounds + 1)
        for shot in pool[turn:] + pool[:turn]:
            replay = {**copy.deepcopy(shot), 'segment_id': f"{shot['segment_id']}~r{number}",
                      'replay_of': shot['segment_id'], 'replay_round': number}
            replay['evidence_ref'] = replay['segment_id']
            if replay['segment_id'] not in known:
                batch.setdefault('available_shots', []).append(replay)
                known.add(replay['segment_id'])
            extended.append(replay)
    batch['_footage_replayed'] = True
    return extended


def follow_script_footage(batch):
    """Material order first, then source time; each visual window appears once."""
    from .narrated_batch import visual_key
    shots = [shot for shot in batch.get('available_shots', [])
             if isinstance(shot, dict) and shot.get('usable') is not False
             and int(shot.get('target_duration_ms') or 0) > 0]
    groups = batch.get('groups') or {}
    order = list(dict.fromkeys([asset for group in ('opening', 'middle', 'ending') for asset in groups.get(group, [])]
                               + [shot['asset_id'] for shot in shots]))
    rank = {asset: number for number, asset in enumerate(order)}
    pool, seen, kept = [], set(), {}
    for shot in sorted(shots, key=lambda shot: (rank[shot['asset_id']], shot['source_start_ms'], shot['segment_id'])):
        ranges = kept.setdefault(shot['asset_id'], [])
        # The normalizer refuses a repeated visual window or an overlapping source range.
        if visual_key(shot) in seen or any(shot['source_start_ms'] < end and start < shot['source_end_ms']
                                           for start, end in ranges):
            continue
        seen.add(visual_key(shot))
        ranges.append((shot['source_start_ms'], shot['source_end_ms']))
        pool.append(shot)
    return pool


def follow_script_phrases(domain, batch, narration, *, avoid=(), history=(), headroom=1.0, offset=0.0, phrase_texts=None,
                          opening_avoid=(), used_elsewhere=()):
    """Give each confirmed sentence enough following footage, spread across the materials.

    No model or frame is consulted: shots keep material and source-time order, each
    is used once, and a paragraph may continue into the next material. The paragraphs
    are shared out between the materials (every material gets one as long as there are
    enough paragraphs) and each material's unused footage is spread between its own
    paragraphs, so a short file is never skipped and a long library is not cut down to
    the start of its first file. ``offset`` moves every start by that fraction of the
    spare footage, so the works of one batch differ; ``avoid`` (this batch's other works)
    tries further offsets for a variation; ``history`` (published works) still refuses one.
    Analysis windows are not an editorial shot limit: a long confirmed script
    can use as many unique windows as its source materials actually provide.
    """
    from .narrated_batch import near_duplicate
    texts = []
    units = ([{'text': text} for text in phrase_texts] if phrase_texts is not None
             else confirmed_narration_units(domain, batch, narration))
    for unit in units:
        if texts and (not unit['text'].strip() or not texts[-1].strip()):
            texts[-1] += unit['text']
        else:
            texts.append(unit['text'])
    required = [math.ceil(domain._phrase_budget_ms(batch, text) * headroom) for text in texts]
    pool = follow_script_footage(batch)
    prefix = [0]
    for shot in pool:
        prefix.append(prefix[-1] + int(shot['target_duration_ms']))

    def pack(start, first, count=None):
        """The shortest consecutive groups for ``count`` (default: all remaining) paragraphs
        from ``first`` starting at pool index ``start``; None when they do not fit."""
        groups, cursor = [], start
        for need in required[first:None if count is None else first + count]:
            end = cursor
            while end < len(pool) and prefix[end] - prefix[cursor] < need:
                end += 1
            if prefix[end] - prefix[cursor] < need:
                return None
            groups.append((cursor, end))
            cursor = end
        return groups

    tight = pack(0, 0)
    if tight is None:
        pool = replay_footage(batch, pool, sum(required))
        prefix = [0]
        for shot in pool:
            prefix.append(prefix[-1] + int(shot['target_duration_ms']))
        tight = pack(0, 0)
    require(tight is not None, 'narrated_insufficient_unique_footage',
            f'素材总时长不够配完这段口播：约需 {math.ceil(sum(required) / 1000)} 秒不重复画面，'
            f'现有约 {prefix[-1] // 1000} 秒；请补充素材或缩短文案。')
    # Materials as index ranges of the pool, in order.
    bounds = [0] + [index for index in range(1, len(pool)) if pool[index]['asset_id'] != pool[index - 1]['asset_id']] + [len(pool)]
    materials = list(zip(bounds, bounds[1:]))
    counts = material_paragraph_counts([prefix[end] - prefix[start] for start, end in materials], len(required))

    def targets(fraction):
        """A desired start time per paragraph: material by material, its own spare footage
        shared between its paragraphs. ``fraction`` of the material's spare shots are
        skipped first (at least one whole shot, so a small fraction still moves the start)."""
        wanted, number = [], 0
        for (start, end), count in zip(materials, counts):
            if not count:
                continue
            local = pack(start, number, count)
            spare_shots = end - local[-1][1] if local and local[-1][1] <= end else 0
            spare = prefix[end] - prefix[end - spare_shots]
            shift = min(spare_shots, math.ceil(round(fraction * (spare_shots + 1), 6))) if fraction > 0 else 0
            lead = min(spare, prefix[start + shift] - prefix[start])
            for position in range(count):
                share = position / (count - 1) if count > 1 else 0
                wanted.append((prefix[local[position][0]] if local else prefix[start]) + lead + (spare - lead) * share)
            number += count
        return wanted

    def spread(fraction):
        """Start each paragraph at the latest shot not after its target from which every later paragraph still fits."""
        groups, cursor = [], 0
        for number, target in enumerate(targets(fraction)):
            low = cursor
            high = max(cursor, min(len(pool) - 1, bisect.bisect_right(prefix, target, cursor, len(pool)) - 1))
            while low < high:
                middle = (low + high + 1) // 2
                if pack(middle, number) is None:
                    high = middle - 1
                else:
                    low = middle
            groups.append(pack(low, number)[0])
            cursor = groups[-1][1]
        return groups

    fractions = [offset % 1]
    if avoid:
        fractions += [(offset + step) % 1 for step in (.5, .25, .75, .125, .375, .625, .875)]
    options = []
    for groups in [spread(round(fraction, 6)) for fraction in dict.fromkeys(round(f, 6) for f in fractions)] + [tight]:
        shots = [pool[index] for start, end in groups for index in range(start, end)]
        if groups not in [option[0] for option in options]:
            options.append((groups, shots))
    # Prefer a compact layout when one exists; short analysis windows must not
    # make an otherwise feasible script fail solely because all layouts exceed 40.
    compact = [option for option in options if len(option[1]) <= 40]
    options = compact or options
    fresh = [option for option in options if not any(near_duplicate(option[1], old) for old in history)]
    if not fresh:  # Too little footage for a new look: a similar video beats none (user 2026-12-22: 先出片).
        batch['_footage_repeats_history'] = True
        fresh = options
    distinct = [option for option in fresh if not any(near_duplicate(option[1], old) for old in avoid)]
    groups = (distinct or fresh)[0][0]
    phrases = [{'text': text.strip(), 'shot_ids': [pool[index]['segment_id'] for index in range(start, end)]}
               for text, (start, end) in zip(texts, groups)]
    matched = match_footage_to_words(phrases, pool, required, opening_avoid, used_elsewhere)
    if matched != phrases:
        by_id = {shot['segment_id']: shot for shot in pool}
        shots = [by_id[ref] for phrase in matched for ref in phrase['shot_ids']]
        if (len(shots) <= max(40, sum(len(phrase['shot_ids']) for phrase in phrases))
                and not any(near_duplicate(shots, old) for old in [*history, *avoid])):
            opened = matched[0]['shot_ids'] != phrases[0]['shot_ids'] and _said_alike(matched[0], pool) >= SAID_ALIKE
            return matched if opened else lead_with_hook(matched, pool, opening_avoid)
    return lead_with_hook(phrases, pool, opening_avoid)


HOOK_PUNCTUATION = re.compile(r'[\W_]+')  # punctuation and spaces; Chinese characters count as word characters


def _bigrams(text):
    text = HOOK_PUNCTUATION.sub('', str(text or ''))
    return {text[index:index + 2] for index in range(len(text) - 1)}


SAID_ALIKE = 4  # about five characters said alike; a shared topic word alone is not a match


def _shot_words(shot):
    return _bigrams(' '.join([str(shot.get('verifiable_text') or ''), str(shot.get('description') or ''),
                              ' '.join(str(tag) for tag in shot.get('tags') or [])]))


def _telling_words(text, words_by_id):
    """The sentence's words that point at a moment: said somewhere, but not by most of the footage."""
    common = max(2, len(words_by_id) // 5)
    return {word for word in _bigrams(text)
            if 0 < sum(word in words for words in words_by_id.values()) <= common}


def _said_alike(phrase, pool):
    words = {shot['segment_id']: _shot_words(shot) for shot in pool}
    said = set().union(*(words[ref] for ref in phrase['shot_ids']))
    return len(_telling_words(phrase['text'], words) & said)


def match_footage_to_words(phrases, pool, required, opening_avoid=(), used_elsewhere=()):
    """Show each sentence over the footage where that very thing is said or shown.

    The layout by material order ignores what a sentence talks about, so "lift the suction
    valve" ran over people carrying a bucket while the demonstration lay unused. A sentence
    takes the unbroken run of shots whose own speech and tags share most of its telling words;
    the clearest match chooses first. Sentences without a match keep their planned footage and
    are topped up from what is free. Every window is still used once and every sentence is still
    covered: when a match would leave too little footage the weakest one is given up, and with
    none left the plan is returned unchanged. ``used_elsewhere`` (shots of the batch's other
    works) only yields to a comparable run that is still fresh.
    """
    words = {shot['segment_id']: _shot_words(shot) for shot in pool}
    length = [int(shot['target_duration_ms']) for shot in pool]
    index_of = {shot['segment_id']: index for index, shot in enumerate(pool)}
    planned = [[index_of[ref] for ref in phrase['shot_ids']] for phrase in phrases]
    opened = [(shot.get('asset_id'), shot.get('source_start_ms'), shot.get('source_end_ms'))
              for shot in opening_avoid if isinstance(shot, dict)]
    elsewhere = set(used_elsewhere)

    def opens_like_another(shot):
        return any(shot['asset_id'] == asset and shot['source_start_ms'] < end and start < shot['source_end_ms']
                   for asset, start, end in opened)

    runs = []
    for number, phrase in enumerate(phrases):
        telling = _telling_words(phrase['text'], words)
        if len(telling) < SAID_ALIKE:
            continue
        for start, first in enumerate(pool):
            if first.get('media_kind') != 'video' or first.get('replay_of') or (number == 0 and opens_like_another(first)):
                continue
            if not telling & words[first['segment_id']]:
                continue
            run, covered = [], 0
            for index in range(start, len(pool)):
                shot = pool[index]
                if shot['asset_id'] != first['asset_id'] or shot.get('replay_of') or covered >= required[number]:
                    break
                run.append(index)
                covered += length[index]
            score = len(telling & set().union(*(words[pool[index]['segment_id']] for index in run)))
            if score < SAID_ALIKE:
                continue
            fresh = sum(pool[index]['segment_id'] not in elsewhere for index in run) / len(run)
            shown = sum(pool[index].get('shot_type') in ('operation', 'equipment') for index in run) / len(run)
            quality = sum(float(pool[index].get('quality_score') or 0) for index in run) / len(run)
            runs.append((score * (.7 + .3 * fresh) * (1 + .2 * shown), quality, -start, number, run))
    chosen, taken = {}, set()
    for *_, number, run in sorted(runs, key=lambda item: item[:3], reverse=True):
        if number not in chosen and not taken & set(run):
            chosen[number] = run
            taken.update(run)

    def fill(matches):
        used = {index for run in matches.values() for index in run}
        placed = [list(matches[number]) if number in matches else [index for index in planned[number] if index not in used]
                  for number in range(len(phrases))]
        used.update(index for group in placed for index in group)
        for number, group in enumerate(placed):
            missing = required[number] - sum(length[index] for index in group)
            near = (group or planned[number])[-1]
            for index in sorted((index for index in range(len(pool)) if index not in used),
                                key=lambda index: (bool(pool[index].get('replay_of')), index < near, abs(index - near))):
                if missing <= 0:
                    break
                group.append(index)
                used.add(index)
                missing -= length[index]
            if missing > 0:
                return None
        return placed

    order = list(chosen)
    while order:
        placed = fill({number: chosen[number] for number in order})
        if placed is not None:
            return [dict(phrase, shot_ids=[pool[index]['segment_id'] for index in group])
                    for phrase, group in zip(phrases, placed)]
        order.pop()
    return phrases


def lead_with_hook(phrases, pool, opening_avoid=()):
    """Open on the shot that best shows the first sentence (user 2026-11-24: 前三秒要抓人).

    A batch's works opened on the same first window of the first material, often an idle
    walk-in, while a shot where someone says the very pain point sat later. The first
    sentence is matched against what each unused shot says and shows (its own speech,
    tags, description); the best match that no other work of the batch opens on goes
    first. Only shots not already placed and not overlapping a placed source range are
    used, so later paragraphs keep their footage and no window repeats. No match: as before.
    """
    if not phrases or not phrases[0]['shot_ids']:
        return phrases
    if sum(len(phrase['shot_ids']) for phrase in phrases) >= 40:
        return phrases  # the layout was chosen under the 40-shot limit; one more would break it
    wanted = _bigrams((phrases[0]['text'] or '')[:40])
    if len(wanted) < 2:
        return phrases
    placed = {shot_id for phrase in phrases for shot_id in phrase['shot_ids']}
    by_id = {shot['segment_id']: shot for shot in pool}
    ranges = [(by_id[shot_id]['asset_id'], by_id[shot_id]['source_start_ms'], by_id[shot_id]['source_end_ms'])
              for shot_id in placed if shot_id in by_id]
    taken = [(shot.get('asset_id'), shot.get('source_start_ms'), shot.get('source_end_ms')) for shot in opening_avoid if isinstance(shot, dict)]

    def overlaps(shot, windows):
        return any(shot['asset_id'] == asset and shot['source_start_ms'] < end and start < shot['source_end_ms']
                   for asset, start, end in windows)

    def seen(shot):
        return _bigrams(' '.join([str(shot.get('verifiable_text') or ''), str(shot.get('description') or ''),
                                  ' '.join(str(tag) for tag in shot.get('tags') or [])]))

    # Words most of the footage shares (the product, the venue) say nothing about which
    # shot fits; only the rarer ones ("水痕", "订单") point at the moment the sentence names.
    seen_by_id = {shot['segment_id']: seen(shot) for shot in pool}
    frequency = {}
    for words in seen_by_id.values():
        for word in words & wanted:
            frequency[word] = frequency.get(word, 0) + 1
    common = max(2, len(pool) // 5)
    wanted = {word for word in wanted if frequency.get(word, 0) <= common}
    scored = []
    for shot in pool:
        if shot['segment_id'] in placed or shot.get('media_kind') != 'video' or shot.get('replay_of'):
            continue
        if overlaps(shot, ranges) or overlaps(shot, taken):
            continue
        score = len(wanted & seen_by_id[shot['segment_id']])
        if score >= 4:  # about five characters said alike; a shared topic word alone is not a hook
            scored.append((score, float(shot.get('quality_score') or 0), shot['segment_id']))
    if not scored:
        return phrases
    best = max(scored)[2]
    first = dict(phrases[0], shot_ids=[best] + phrases[0]['shot_ids'])
    return [first] + phrases[1:]


def material_paragraph_counts(footage, paragraphs):
    """How many paragraphs each material (by footage, in order) should start.

    With at least as many paragraphs as materials every material starts one, the rest
    go to the materials in proportion to their footage; with fewer paragraphs the
    materials are picked evenly from first to last.
    """
    if not footage:
        return []
    if paragraphs < len(footage):
        counts = [0] * len(footage)
        for number in range(paragraphs):
            counts[round(number * (len(footage) - 1) / (paragraphs - 1)) if paragraphs > 1 else 0] += 1
        return counts
    extra = paragraphs - len(footage)
    total = sum(footage) or 1
    quotas = [length * extra / total for length in footage]
    counts = [1 + int(quota) for quota in quotas]
    for number in sorted(range(len(footage)), key=lambda number: (-(quotas[number] - int(quotas[number])), number))[:extra - sum(int(q) for q in quotas)]:
        counts[number] += 1
    return counts


def follow_script_candidate(domain, batch, narration, title, direction, *, avoid=(), history=(), headroom=1.0, offset=0.0, phrase_texts=None,
                            opening_avoid=(), used_elsewhere=()):
    """A renderable candidate in the same state as one that passed review, marked follow_script."""
    phrases = follow_script_phrases(domain, batch, narration, avoid=avoid, history=history, headroom=headroom, offset=offset, phrase_texts=phrase_texts,
                                    opening_avoid=opening_avoid, used_elsewhere=used_elsewhere)
    prepared = domain._normalize_candidate({'title': title, 'phrases': phrases,
                                            'shot_ids': [ref for phrase in phrases for ref in phrase['shot_ids']],
                                            '_follow_script': True, **direction}, batch, [])
    prepared.update(status='planned', review_version=2, review_mode='follow_script',
                    review_reason=FOLLOW_SCRIPT_REASON)
    return prepared


def arrange_follow_script(domain, batch, candidate):
    """Default mode: no model, frame or review call; the words stay exactly as confirmed."""
    domain._activity(batch, '正在按文案顺序安排镜头', phase='script', phase_label='按文案安排镜头',
                     overall_percent=45, phase_percent=0)
    confirmed = bool(candidate.get('_confirmed_script'))
    others = [c['shots'] for c in batch.get('candidates', [])
              if c is not candidate and c.get('candidate_id') != candidate.get('candidate_id') and c.get('shots')]
    index = candidate.get('production_index') or next(
        (number + 1 for number, c in enumerate(batch.get('candidates', []))
         if c is candidate or c.get('candidate_id') == candidate.get('candidate_id')), 1)
    # A shot-capacity retry changes the pictures, not the words or TTS cache keys.
    # Retain valid old phrase boundaries only when they still cover the exact copy.
    previous_texts = [p.get('text', '') for p in candidate.get('phrases', [])]
    reuse_phrases = (candidate.get('_voice_capacity_retry') and previous_texts
                     and all(isinstance(text, str) and 0 < len(text.strip()) <= 80 for text in previous_texts)
                     and re.sub(r'\s+', '', ''.join(previous_texts)) == re.sub(r'\s+', '', candidate['narration']))
    updated = follow_script_candidate(
        domain, batch, candidate['narration'], candidate['title'],
        {key: candidate.get(key, '') for key in ('audience', 'pain_point', 'angle', 'framework', 'summary')},
        # A confirmed script is never refused as a repeat of earlier works; its start is
        # still staggered by its position so several directions do not share one sequence.
        avoid=[] if confirmed else others, history=[] if confirmed else domain._history(batch['batch_id']),
        # A measured voice overflow needs more footage for the same words.
        headroom=1.2 if candidate.get('_voice_capacity_retry') else 1.0,
        offset=stagger_offset(batch, index), phrase_texts=previous_texts if reuse_phrases else None,
        # Every work of the batch opens on its own shot, confirmed copies included.
        opening_avoid=[shots[0] for shots in others if shots],
        used_elsewhere={shot.get('segment_id') for shots in others for shot in shots})
    updated.update({key: copy.deepcopy(candidate[key]) for key in
                    ('candidate_id', 'revision', 'narration', '_confirmed_script', 'source_script_id',
                     'production_index', '_brief_review_hash', '_user_supplied') if key in candidate})
    candidate.clear()
    candidate.update(updated)
    replayed = any(shot.get('replay_round') for shot in candidate.get('shots', []))
    domain._activity(batch, '素材比文案短，部分画面会重复出现' if replayed else '已按文案顺序安排镜头',
                     phase='script', phase_label='按文案安排镜头', overall_percent=60, phase_percent=100)
    domain._store(batch)


# Variations of one confirmed copy each open from their own entry point, so a batch does not repeat one
# structure in other words (platform duplicate checks, user 2026-11-24). Facts never change.
ENTRY_POINTS = (
    '先抛痛点：第一句说出目标客户最头疼的那个问题，再讲怎么解决',
    '先给结论：第一句直接给出答案或结果，再讲为什么、怎么做到',
    '先讲现场：第一句描述素材里正在发生的场景或操作，再引出要点',
    '先提问题：第一句用目标客户会问的一个问题开头，再逐条回答',
    '先讲数字：第一句用原文已有的具体数字开头；原文没有数字就改为先给结论',
)
VARIATION_SIMILARITY_LIMIT = .8
REWRITE_ERRORS = {'narrated_variation_invalid', 'narrated_planning_budget_exhausted', 'narrated_copy_too_long',
                  'narrated_candidate_invalid', 'narrated_insufficient_unique_footage', 'narrated_plan_empty',
                  # Refused or never delivered, so nothing is left open.
                  'provider_unreachable', 'provider_gateway_unavailable', 'volcengine_request_rejected'}


def rewrite_or_reuse(domain, batch, selected):
    """A rewrite the AI could not deliver costs the customer nothing: the confirmed copy is voiced
    again over other footage, so five asked for are five made (field: 混剪5条只出4条)."""
    try:
        return rewrite_variation(domain, batch, selected)
    except ContentEngineError as error:
        if ('unknown' in error.code or batch.get('_planning_inflight') or domain.d._should_stop(batch['task_id'])
                or not (error.code.startswith('cloud_') or error.code in REWRITE_ERRORS)):
            raise
        failure_journal.record(error, where='narrated_variation_reused', task_id=batch['task_id'],
                               context={'batch_id': str(batch.get('batch_id') or '')})
    avoid = [c['shots'] for c in batch['candidates'] if c.get('shots')]
    index = (batch.get('_active_production_job') or {}).get('production_index') or len(batch['candidates']) + 1
    candidate = follow_script_candidate(
        domain, batch, selected['narration'], selected['title'],
        {key: (selected.get('direction') or {}).get(key, '')
         for key in ('audience', 'pain_point', 'angle', 'framework', 'summary')},
        avoid=avoid, history=domain._history(batch['batch_id']), offset=stagger_offset(batch, index),
        opening_avoid=[shots[0] for shots in avoid if shots],
        used_elsewhere={shot.get('segment_id') for shots in avoid for shot in shots})
    candidate['narration'] = selected['narration']
    batch['candidates'].append(candidate)
    bind_planned_candidate(batch, candidate)
    domain._store(batch)


def rewrite_variation(domain, batch, selected):
    """Default mode: one text-only rewrite of the confirmed copy; only its format is checked."""
    source = selected['narration']
    length = domain._spoken_char_count(source)
    floor = domain._minimum_spoken_chars(batch)  # The customer's minimum duration.
    if floor > length:
        floor = 0  # The confirmed copy is shorter than that already; its rewrites need not outgrow it.
    minimum = max(math.ceil(length * .85), floor)
    maximum = max(minimum, math.floor(length * 1.15))
    # The model aims at 85-115%. A somewhat shorter rewrite still fits the footage and
    # the customer's minimum duration, so it is accepted down to 75% instead of skipping
    # the video (2026-11-13: 137 chars against 138 skipped a whole video after three
    # tries). Longer stays strict: a long voice can outrun the footage.
    # The retry hint below still names the 85-115% target, which is what the model aims for.
    accepted_minimum = max(math.ceil(length * .75), floor)
    earlier = [c for c in batch['candidates']
               if c.get('source_script_id') == selected['script_id'] and c.get('narration') != source]
    previous = [source] + [c['narration'] for c in earlier]
    entry_point = ENTRY_POINTS[len(earlier) % len(ENTRY_POINTS)]
    avoid = [c['shots'] for c in batch['candidates'] if c.get('shots')]
    used_elsewhere = {shot.get('segment_id') for shots in avoid for shot in shots}
    history = domain._history(batch['batch_id'])
    direction = {key: (selected.get('direction') or {}).get(key, '')
                 for key in ('audience', 'pain_point', 'angle', 'framework', 'summary')}
    index = (batch.get('_active_production_job') or {}).get('production_index') or len(batch['candidates']) + 1
    offset = stagger_offset(batch, index)

    def compact(text):
        return re.sub(r'\s+', '', str(text or ''))

    def opening(text):
        return (narrated_brief.sentences(text) or [text])[0].strip()[:60]

    def issue(result):
        if not isinstance(result, dict):
            return '只返回JSON对象{title,narration}。'
        title, narration = result.get('title'), result.get('narration')
        if not isinstance(title, str) or not 0 < len(title.strip()) <= 100:
            return 'title须为1至100字的标题。'
        if not isinstance(narration, str) or not narration.strip() or len(narration) > 2400:
            return 'narration须为1至2400字的完整口播。'
        count = domain._spoken_char_count(narration)
        if not accepted_minimum <= count <= maximum:
            return f'narration实际{count}字（不计空白），须在{minimum}至{maximum}字之间。'
        # The tight bar applies to the source and the latest few; against older ones only near copies are refused,
        # so a long batch of a short, fact-dense copy can still find a new way to say it.
        def limit(index):
            return VARIATION_SIMILARITY_LIMIT if index == 0 or index >= len(previous) - 4 else .9
        if any(SequenceMatcher(None, compact(narration), compact(text), autojunk=False).ratio() > limit(index)
               for index, text in enumerate(previous)):
            return f'与原文或已有改写过于相似；请按entry_point（{entry_point[:4]}）重排开头和段落顺序，并换一种说法。'
        try:
            follow_script_candidate(domain, batch, narration.strip(), title.strip(), direction,
                                    avoid=avoid, history=history, offset=offset, opening_avoid=[shots[0] for shots in avoid if shots],
                                    used_elsewhere=used_elsewhere)
        except (ContentEngineError, KeyError, TypeError, ValueError) as invalid:
            return str(getattr(invalid, 'message', invalid))
        return None

    domain._activity(batch, '正在按确认文案改写一条新口播', phase='script', phase_label='按文案改写')
    # Earlier variations are compared locally in full; the model only needs to see how
    # the last few open, not every complete text of a long batch.
    result = domain._cloud({'source_title': selected['title'], 'source_narration': source,
                            'direction': selected.get('direction') or {},
                            'existing_variations': [{'title': str(c.get('title') or '')[:100], 'opening': opening(c['narration'])}
                                                    for c in earlier[-5:]],
                            'entry_point': entry_point,
                            'min_chars': minimum, 'max_chars': maximum, 'target_chars': length},
        prompt_ref("video.production.rewrite"),
        validation_error=issue, generation_rules=False, purpose='文案改写',
        parse_code='narrated_variation_invalid', parse_message='AI 改写未通过格式检查，已跳过本条')
    problem = issue(result)
    require(problem is None, 'narrated_variation_invalid', f'AI 改写未通过格式检查，已跳过本条：{problem}')
    candidate = follow_script_candidate(domain, batch, result['narration'].strip(), result['title'].strip(),
                                        direction, avoid=avoid, history=history, offset=offset, opening_avoid=[shots[0] for shots in avoid if shots],
                                        used_elsewhere=used_elsewhere)
    candidate['narration'] = result['narration'].strip()
    batch['candidates'].append(candidate)
    bind_planned_candidate(batch, candidate)
    domain._store(batch)


def cohere_mapping_sources(domain, batch, phrases):
    """Keep an unverified edit segment inside one source before filling capacity."""
    index = {shot['segment_id']: shot for shot in batch['available_shots']}
    phrases = copy.deepcopy(phrases)
    changes = []
    for phrase in phrases:
        refs = phrase['shot_ids']
        if len({index[ref]['asset_id'] for ref in refs}) <= 1:
            continue
        activities = [(domain._source_evidence_for(batch, index[ref]).get('source_provenance') or {}).get('activity_label')
                      for ref in refs]
        if all(activities) and len(set(activities)) == 1:
            continue
        groups = {}
        for position, ref in enumerate(refs):
            group = groups.setdefault(index[ref]['asset_id'], {'refs': [], 'first': position, 'capacity': 0})
            group['refs'].append(ref)
            group['capacity'] += index[ref]['target_duration_ms']
        required = domain._phrase_budget_ms(batch, phrase['text'])
        selected = min(groups.values(), key=lambda group: (
            0 if group['capacity'] >= required else 1, -group['capacity'], group['first']))
        removed = [ref for ref in refs if ref not in selected['refs']]
        phrase['shot_ids'] = selected['refs']
        changes.append({'kept_asset_id': index[selected['refs'][0]]['asset_id'],
                        'removed_shot_ids': removed, 'reason': 'unverified_cross_source_activity'})
    return phrases, changes


def complete_mapping_capacity(domain, batch, phrases, *, changed_phrase=None, allow_donors=True):
    """Reserve unused nearby source footage; normal fact/visual review still follows."""
    index = {shot['segment_id']: shot for shot in batch['available_shots']}
    phrases = copy.deepcopy(phrases)
    used = {ref for phrase in phrases for ref in phrase['shot_ids']}
    # The material context is an explicit user confirmation that the selected
    # files belong to one shoot. Use it as a safe fallback when an old cached
    # analysis has no private provenance record yet; the evidence layer still
    # validates any persisted provenance before exposing it to the model.
    confirmed_activity = str(batch.get('material_context') or '').strip() or None
    activities = {ref: ((domain._source_evidence_for(batch, shot).get('source_provenance') or {}).get('activity_label')
                        or confirmed_activity)
                  for ref, shot in index.items()}
    changes = []
    for number, phrase in enumerate(phrases):
        if changed_phrase is not None and number != changed_phrase:
            continue
        refs = phrase['shot_ids']
        required = domain._phrase_budget_ms(batch, phrase['text'])
        capacity = sum(index[ref]['target_duration_ms'] for ref in set(refs))
        while capacity < required:
            anchors = [index[ref] for ref in refs]
            def distance(shot):
                return min((min(abs(shot['source_start_ms'] - anchor['source_end_ms']),
                               abs(anchor['source_start_ms'] - shot['source_end_ms']))
                           for anchor in anchors if anchor['asset_id'] == shot['asset_id']), default=float('inf'))
            activity = activities[refs[0]]
            def related(shot):
                return any(anchor['asset_id'] == shot['asset_id'] for anchor in anchors) or (
                    bool(activity) and all(activities[ref] == activity for ref in refs)
                    and activities[shot['segment_id']] == activity)
            eligible = [shot for ref, shot in index.items() if ref not in used
                        and related(shot)
                        and not any(index[other]['asset_id'] == shot['asset_id']
                            and index[other]['source_start_ms'] < shot['source_end_ms']
                            and shot['source_start_ms'] < index[other]['source_end_ms'] for other in used)]
            if not eligible and allow_donors:
                donors = [(other, index[ref]) for other in phrases if other is not phrase
                          for ref in other['shot_ids']
                          if related(index[ref])
                          and sum(index[key]['target_duration_ms'] for key in other['shot_ids'] if key != ref)
                              >= domain._phrase_budget_ms(batch, other['text'])]
                if donors:
                    donor, returned = min(donors, key=lambda pair: (distance(pair[1]), pair[1]['source_start_ms']))
                    donor['shot_ids'].remove(returned['segment_id'])
                    used.remove(returned['segment_id'])
                    eligible = [returned]
            require(eligible and len(used) < 40, 'narrated_copy_too_long',
                    f"本段需要{required}毫秒，已选镜头只有{capacity}毫秒，且相关素材没有足够未使用片段；请重新选择相关镜头。")
            extra = min(eligible, key=lambda shot: (distance(shot), shot['source_start_ms'], shot['segment_id']))
            same_source = [ref for ref in refs if index[ref]['asset_id'] == extra['asset_id']]
            following = next((ref for ref in same_source if index[ref]['source_start_ms'] > extra['source_start_ms']), None)
            position = refs.index(following) if following else (refs.index(same_source[-1]) + 1 if same_source else len(refs))
            refs.insert(position, extra['segment_id'])
            used.add(extra['segment_id'])
            capacity += extra['target_duration_ms']
            changes.append({'added_shot_id': extra['segment_id'], 'required_ms': required, 'reserved_ms': capacity})
    return phrases, changes


def remap_units_with_source_capacity(domain, batch, units, assignments, shot_index):
    """Last-resort mapping: move whole short units, never splice unverified sources."""
    shots = list(shot_index.values())
    by_asset = {}
    for shot in shots:
        by_asset.setdefault(shot['asset_id'], []).append(shot)
    for rows in by_asset.values():
        rows.sort(key=lambda shot: (shot['source_start_ms'], shot['segment_id']))
    preferred = {unit['unit_id']: set() for unit in units}
    preferred_refs = {unit['unit_id']: set() for unit in units}
    for assignment in assignments:
        assets = {shot_index[ref]['asset_id'] for ref in assignment.get('shot_ids', []) if ref in shot_index}
        for unit_id in assignment['unit_ids']:
            preferred[unit_id].update(assets)
            preferred_refs[unit_id].update(ref for ref in assignment.get('shot_ids', []) if ref in shot_index)

    # A search over source choices is cheap here (at most 40 shots), and avoids
    # stranding a later phrase in the small source chosen by the model.
    attempts = 0
    def arrange(number, used, result):
        nonlocal attempts
        attempts += 1
        if attempts > 5000:
            return None
        if number == len(units):
            return result
        unit = units[number]
        required = domain._phrase_budget_ms(batch, unit['text'])
        choices = []
        for asset_id, rows in by_asset.items():
            free = [shot for shot in rows if shot['segment_id'] not in used]
            if sum(shot['target_duration_ms'] for shot in free) < required:
                continue
            choices.append((asset_id, free))
        choices.sort(key=lambda item: (
            item[0] not in preferred[unit['unit_id']],
            -sum(shot['target_duration_ms'] for shot in item[1]), item[0]))
        for asset_id, free in choices:
            anchors = [shot for shot in free if shot['segment_id'] in preferred_refs[unit['unit_id']]]
            if anchors:
                free.sort(key=lambda shot: (
                    shot['segment_id'] not in preferred_refs[unit['unit_id']],
                    min(abs(shot['source_start_ms'] - anchor['source_start_ms']) for anchor in anchors),
                    shot['source_start_ms']))
            chosen, capacity = [], 0
            for shot in free:
                chosen.append(shot)
                capacity += shot['target_duration_ms']
                if capacity >= required:
                    break
            refs = [shot['segment_id'] for shot in sorted(chosen, key=lambda shot: shot['source_start_ms'])]
            found = arrange(number + 1, used.union(refs), result + [{'text': unit['text'], 'shot_ids': refs}])
            if found is not None:
                return found
        return None

    phrases = arrange(0, set(), [])
    require(phrases is not None, 'narrated_copy_too_long',
            '现有镜头无法在不重复、不混接未确认场次的条件下覆盖全部口播；请增加相关素材。')
    return phrases


def normalize_preserved_mapping(domain, batch, baseline, narration, title):
    """Keep one local edit within the existing exact paragraph and scene bounds."""
    if (not isinstance(baseline, dict) or baseline.get('_draft_only') or baseline.get('_run_id')
            or baseline.get('status') == 'outcome_unknown' or 'unknown' in str(baseline.get('error_code', ''))):
        return None
    phrases = baseline.get('phrases') or []
    old_text = ''.join(phrase.get('text', '') for phrase in phrases)
    if (not phrases or old_text != baseline.get('narration') or not narration
            or any(not phrase.get('shot_ids') or not 0 < len(phrase.get('text', '')) <= 80 for phrase in phrases)
            or [ref for phrase in phrases for ref in phrase['shot_ids']]
                != [shot.get('segment_id') for shot in baseline.get('shots', [])]):
        return None
    operations = [op for op in SequenceMatcher(None, old_text, narration, autojunk=False).get_opcodes()
                  if op[0] != 'equal']
    changed_phrase = None
    if operations:
        cursor, owners = 0, []
        for number, phrase in enumerate(phrases):
            end = cursor + len(phrase['text'])
            # A paragraph-start insertion belongs to the following paragraph;
            # an insertion at the end of the whole copy belongs to the last one.
            if all((cursor <= a < end or a == end == len(old_text)) if a == z
                   else cursor <= a and z <= end for _, a, z, _, _ in operations):
                owners.append((number, cursor, end))
            cursor = end
        if len(owners) != 1:
            return None
        changed_phrase, start, end = owners[0]
        suffix = old_text[end:]
        if not narration.startswith(old_text[:start]) or suffix and not narration.endswith(suffix):
            return None
        replacement = narration[start:len(narration) - len(suffix) if suffix else None]
        if not 0 < len(replacement) <= 80:
            return None
        phrases = copy.deepcopy(phrases)
        phrases[changed_phrase] = {'text': replacement, 'shot_ids': phrases[changed_phrase]['shot_ids']}
    if ''.join(phrase['text'] for phrase in phrases) != narration:
        return None
    adjustments = []
    if changed_phrase is not None:
        phrases, adjustments = complete_mapping_capacity(domain, batch, phrases,
            changed_phrase=changed_phrase, allow_donors=False)
    ids = [ref for phrase in phrases for ref in phrase['shot_ids']]
    prepared = domain._normalize_candidate({'title': title, 'shot_ids': ids, 'phrases': phrases,
        **{key: baseline.get(key, '') for key in ('audience', 'pain_point', 'angle', 'framework', 'summary')}},
        batch, domain._history(batch['batch_id']))
    before = {shot['segment_id']: shot for shot in baseline['shots']}
    after = {shot['segment_id']: shot for shot in prepared['shots']}
    source_keys = ('asset_id', 'source_start_ms', 'source_end_ms', 'target_duration_ms')
    unchanged = [ref for number, phrase in enumerate(phrases) if number != changed_phrase
                 for ref in phrase['shot_ids']]
    if (''.join(phrase['text'] for phrase in prepared['phrases']) != narration
            or any(any(before[ref].get(key) != after[ref].get(key) for key in source_keys) for ref in unchanged)):
        return None
    return {'candidate': prepared, 'changed_phrase': changed_phrase, 'capacity_adjustments': adjustments}


def install_preserved_mapping(candidate, prepared):
    """Copy the normalized mapping only; it still needs the ordinary review."""
    for key in ('shots', 'phrases', '_tracks', '_timeline', 'duration_ms', 'estimated_duration_ms'):
        if key in prepared['candidate']:
            candidate[key] = copy.deepcopy(prepared['candidate'][key])
    for key in ('_draft_only', '_edit_review_audit', 'review_version', 'quality_score', 'review_reason'):
        candidate.pop(key, None)


def review_confirmed_candidate(domain, batch, candidate):
    """Repair scene selection only; the user's confirmed words remain immutable."""
    if candidate.get('_user_supplied') and not follows_script(batch, candidate):
        minimum_seconds = int((batch.get('settings') or {}).get('minimum_duration_seconds') or 0)
        if minimum_seconds:
            estimated_ms = domain._estimated_speech_duration_ms(batch, [candidate.get('narration', '')])
            require(estimated_ms >= minimum_seconds * 1000 + 100,
                    'narrated_duration_too_short',
                    f'确认稿预计口播约 {estimated_ms / 1000:.1f} 秒，不足要求的 {minimum_seconds} 秒；'
                    '请补充有用内容，或把最低时长调到与原文匹配后重新准备。')
    if follows_script(batch, candidate):
        arrange_follow_script(domain, batch, candidate)
        return
    reviewed_mapping = None

    def fail(error):
        if (reviewed_mapping and error.code in MAPPING_ERRORS | {'cloud_response_invalid'}
                and not candidate.get('_run_id')):
            saved, review_error = reviewed_mapping
            candidate.clear()
            candidate.update(saved)
            domain._store(batch)
            if error.code == 'cloud_response_invalid':
                raise error
            raise review_error
        raise error

    for attempt in range(3):
        previous_audit = candidate.get('_edit_review_audit')
        try:
            if candidate.get('_voice_capacity_retry'):
                phrases = [{'text': phrase['text'], 'shot_ids': list(phrase['shot_ids'])}
                           for phrase in candidate['phrases']]
                require(''.join(phrase['text'] for phrase in phrases) == candidate['narration'],
                        'narrated_confirmed_script_changed', '确认稿与原镜头安排不一致，请重新确认文案。')
                phrases, changes = complete_mapping_capacity(domain, batch, phrases)
                prepared = domain._normalize_candidate({
                    'title': candidate['title'],
                    'shot_ids': [ref for phrase in phrases for ref in phrase['shot_ids']],
                    'phrases': phrases,
                    **{key: candidate.get(key, '') for key in
                       ('audience', 'pain_point', 'angle', 'framework', 'summary')},
                }, batch, domain._history(batch['batch_id']))
                install_preserved_mapping(candidate, {'candidate': prepared})
                candidate.pop('_voice_capacity_retry')
                if changes:
                    batch.setdefault('_capacity_adjustments', []).append({
                        'candidate_id': candidate['candidate_id'], 'changes': changes})
                domain._store(batch)
            if candidate.get('_draft_only'):
                raise ContentEngineError('narrated_mapping_invalid', '已确认完整文案，现在为正文选择并安排真实镜头。')
            grounded = domain._ground_shots(batch['task_id'], batch, candidate['shots'],
                                             batch['_snapshots'], batch['_versions'])
            if grounded is None:
                return
            require(len(grounded) == len(candidate['shots']), 'narrated_mapping_invalid',
                    '所选镜头缺少可读画面，请调整镜头。')
            index = {shot['segment_id']: shot for shot in grounded}
            batch['available_shots'] = [index.get(shot['segment_id'], shot) for shot in batch['available_shots']]
            # Grounding groups requests by asset. That response order is not the edit order.
            candidate['shots'] = [index[shot['segment_id']] for shot in candidate['shots']]
            domain._store(batch)
            domain._review_edit(candidate, batch)
            return
        except ContentEngineError as error:
            if candidate.get('_run_id'):
                raise
            if error.code == 'cloud_response_invalid':
                fail(error)
            if error.code not in MAPPING_ERRORS:
                raise
            audit = candidate.get('_edit_review_audit') or {}
            claims = (audit.get('claim_review_response') or {}).get('reviews') or []
            rejections = audit.get('rejections') or []
            if (reviewed_mapping is None and error.code == 'narrated_edit_rejected'
                    and audit is not previous_audit and len(claims) == 1 and claims[0].get('accepted') is True
                    and rejections and all(item.get('stage') == 'visual_review'
                        and item.get('candidate_id') == claims[0].get('candidate_id') for item in rejections)):
                # Keep the first mapping whose facts passed, together with its
                # own rejection. Later repairs may lose that source evidence.
                reviewed_mapping = (copy.deepcopy(candidate), error)
            if (rejections and all(item.get('stage') == 'visual_review'
                    and item.get('findings_version') and not item.get('hard_findings') for item in rejections)):
                # There is no concrete footage conflict for automatic remapping to fix.
                fail(error)
            if attempt == 2:
                fail(error)
            if domain.d._should_stop(batch['task_id']):
                return
            from .narrated_sources import related_shots, source_index
            available = related_shots(domain, batch, candidate)
            compact, _ = source_index(domain, batch, available)
            evidence = {source['source_id']: source for source in compact}
            shots = [{'shot_id': f'S{number + 1}', **{key: shot[key] for key in ('asset_id', 'source_start_ms', 'source_end_ms', 'target_duration_ms')},
                      'max_narration_chars': domain._max_narration_chars(batch, shot['target_duration_ms']),
                      'source_evidence': evidence.get(f'S{number + 1}', {})}
                     for number, shot in enumerate(available)]
            shot_index = {short['shot_id']: full for short, full in zip(shots, available)}
            units = confirmed_narration_units(domain, batch, candidate['narration'])
            unit_index = {unit['unit_id']: unit for unit in units}
            def mapped(result):
                assignments = result.get('assignments') if isinstance(result, dict) else None
                require(isinstance(assignments, list) and assignments and all(
                    isinstance(item, dict) and isinstance(item.get('unit_ids'), list) and item['unit_ids'] for item in assignments),
                        'narrated_mapping_invalid', 'assignments须用unit_ids将连续U编号分组，每组至少一个编号。')
                require([uid for item in assignments for uid in item['unit_ids']] == list(unit_index),
                        'narrated_mapping_invalid', '所有unit_ids按顺序拼接必须恰好等于全部U编号，不得遗漏、重复、调换。')
                phrases = []
                for assignment in assignments:
                    text = ''.join(unit_index[uid]['text'] for uid in assignment['unit_ids'])
                    unit_label = ','.join(assignment['unit_ids'])
                    refs = assignment.get('shot_ids')
                    require(isinstance(refs, list) and refs and all(isinstance(ref, str) and ref in shot_index for ref in refs),
                            'narrated_mapping_invalid', f"{unit_label}的shot_ids必须使用所给S编号。")
                    phrases.append({'text': text, 'shot_ids': [shot_index[ref]['segment_id'] for ref in refs]})
                phrases, source_changes = cohere_mapping_sources(domain, batch, phrases)
                try:
                    phrases, changes = complete_mapping_capacity(domain, batch, phrases)
                except ContentEngineError as capacity_error:
                    if capacity_error.code != 'narrated_copy_too_long':
                        raise
                    phrases = remap_units_with_source_capacity(domain, batch, units, assignments, shot_index)
                    changes = [{'reason': 'source_capacity_remap'}]
                prepared = domain._repack_duration_candidate({'title': candidate['title'], 'phrases': phrases}, batch,
                                                             batch['available_shots'], allow_same_activity_cuts=True)
                return {**prepared, '_capacity_adjustments': source_changes + changes}
            def validate(result):
                try:
                    domain._normalize_candidate(mapped(result), batch, domain._history(batch['batch_id']))
                except (ContentEngineError, KeyError, TypeError, ValueError) as invalid:
                    return str(invalid)
                return None
            domain._activity(batch, f'正在调整镜头安排，第 {attempt + 1} 次')
            try:
                result = domain._cloud({'confirmed_narration': candidate['narration'], 'narration_units': units,
                    'issue': error.message, 'review_feedback': domain._compact_review_feedback(audit.get('rejections', [])),
                    'shots': shots, 'speech_budget': batch.get('_speech_budget'),
                    'avoid_sequences': [[s['segment_id'] for s in previous] for previous in domain._history(batch['batch_id'])]},
                    prompt_ref("video.production.editor"), validation_error=validate,
                    generation_rules=False)
                prepared = mapped(result)
                updated = domain._normalize_candidate({**prepared,
                    **{key: candidate.get(key, '') for key in ('audience', 'pain_point', 'angle', 'framework', 'summary')}}, batch, domain._history(batch['batch_id']))
            except ContentEngineError as repair_error:
                fail(repair_error)
            updated.update({key: copy.deepcopy(candidate[key]) for key in
                            ('candidate_id', 'revision', 'narration', '_confirmed_script', 'source_script_id', 'production_index', '_brief_review_hash', '_user_supplied') if key in candidate})
            updated['status'] = 'needs_review'
            if prepared['_capacity_adjustments']:
                batch.setdefault('_capacity_adjustments', []).append({'candidate_id': candidate['candidate_id'],
                    'changes': prepared['_capacity_adjustments']})
            batch.setdefault('_automatic_shot_repairs', []).append({'candidate_id': candidate['candidate_id'],
                'attempt': attempt + 1, 'reason': error.code, 'narration_unchanged': True})
            candidate.clear()
            candidate.update(updated)
            domain._store(batch)


def _unknown(domain, batch, candidate, error=None):
    if batch.get('_planning_inflight') or 'unknown' in str(getattr(error, 'code', '')):
        return True
    if not candidate:
        return False
    if candidate.get('status') == 'outcome_unknown' or 'unknown' in str(candidate.get('error_code', '')):
        return True
    return bool(candidate.get('_run_id') and domain.d._auto_mix_run_row(run_id=candidate['_run_id'])['status'] == 'outcome_unknown')


def run_production(domain, task_id, batch):
    if (batch.get('_planning_budget') or {}).get('task_id') != task_id:
        asset_count = len({asset for group in batch['groups'].values() for asset in group})
        batch['_planning_budget'] = {'task_id': task_id, 'status': 'running',
            'scope': 'production', 'repair_attempts': 0, 'max_repair_attempts': 2 * len(batch['production_jobs']),
            'started_at_epoch': time.time(), 'cloud_calls': 0,
            'max_cloud_calls': asset_count * 2 + 24 * len(batch['production_jobs']),
            'max_elapsed_seconds': 900 * len(batch['production_jobs'])}
        domain._store(batch)
    if not domain._refresh_provider_analysis(task_id, batch):
        return {'batch_id': batch['batch_id'], 'generated_count': 0}
    domain.validate_pinned_plan({'narrated_batch_id': batch['batch_id'],
                                'narrated_snapshots': batch['_snapshots'], 'narrated_versions': batch['_versions']})
    _require_unique_footage_capacity(batch, len(batch['production_jobs']))
    domain._initialize_speech_budget(batch)
    selections = {item['script_id']: item for item in batch['script_selections']}
    jobs = batch['production_jobs']
    batch['reasons'] = []
    for job in jobs:
        if domain.d._should_stop(task_id):
            break
        candidate = next((c for c in batch['candidates'] if c['candidate_id'] == job.get('candidate_id')), None)
        if job['status'] == 'outcome_unknown' or _unknown(domain, batch, candidate):
            batch['status'] = 'outcome_unknown'
            batch['reasons'] = [job.get('error') or '上次调用结果待核对，不会自动重复请求。']
            domain._store(batch)
            raise ContentEngineError(job.get('error_code') or 'narrated_production_outcome_unknown', batch['reasons'][0])
        if job['status'] in {'completed', 'skipped'}:
            continue
        selected = selections[job['script_id']]
        if job['ordinal'] == 1:
            require(candidate and candidate['candidate_id'] == selected['script_id']
                    and (candidate.get('_confirmed_script') or {}).get('narration') == selected['narration'],
                    'narrated_confirmed_script_changed', '确认稿与本条作品不一致，请重新确认文案。')
        batch['direction'] = copy.deepcopy(selected['direction'])
        batch['_active_production_job'] = job
        job['status'] = 'processing'
        domain._store(batch)
        while True:
            try:
                if candidate is None:
                    if strict_visual_review(batch):
                        domain._plan(task_id, batch, len(batch['candidates']) + 1)
                    else:
                        rewrite_or_reuse(domain, batch, selected)
                    candidate = next((c for c in batch['candidates'] if c['candidate_id'] == job.get('candidate_id')), None)
                    require(candidate is not None, 'narrated_no_usable_candidate', '当前素材没有得到符合这个方向的新作品，已跳过本条。')
                if domain.d._should_stop(task_id):
                    break
                if candidate.get('status') == 'needs_review':
                    review_confirmed_candidate(domain, batch, candidate)
                if domain.d._should_stop(task_id):
                    break
                domain._verify_confirmed_script(batch, candidate)
                batch['status'] = 'rendering'
                domain._render_candidate(task_id, batch, candidate, job['production_index'] - 1, len(jobs))
                if candidate.get('status') != 'completed':
                    raise ContentEngineError(candidate.get('error_code') or 'narrated_render_incomplete',
                                             candidate.get('error') or '本条尚未完成。',
                                             details=candidate.get('_error_details') or None)
                job['status'] = 'completed'
                job.pop('error', None)
                job.pop('error_code', None)
                domain._export_completed_candidates(batch, [candidate])
                break
            except ContentEngineError as error:
                candidate = next((c for c in batch['candidates'] if c['candidate_id'] == job.get('candidate_id')), candidate)
                # The batch absorbs most job failures (queued again, skipped), so
                # this is the only place they are seen with their traceback.
                failure_journal.record(error, where='narrated_production', task_id=task_id, context={
                    'batch_id': str(batch.get('batch_id') or ''), 'production_index': job.get('production_index'),
                    'candidate_id': str(job.get('candidate_id') or ''), 'render_retries': job.get('render_retries', 0)})
                if _unknown(domain, batch, candidate, error):
                    job.update(status='outcome_unknown', error_code=error.code, error=error.message)
                    if candidate:
                        candidate.update(status='outcome_unknown', error_code=error.code, error=error.message)
                    batch.update(status='outcome_unknown', reasons=[error.message])
                    domain._store(batch)
                    raise
                if (error.code in LOCAL_RENDER_ERRORS and (candidate or {}).get('_run_id')
                        and job.get('render_retries', 0) < 1):
                    job['render_retries'] = job.get('render_retries', 0) + 1
                    candidate['status'] = 'planned'
                    domain.db.execute("UPDATE content_tasks SET status='analyzing',error_code=NULL,error_message=NULL "
                                      "WHERE id=? AND status IN ('failed','paused') AND error_code=?", (task_id, error.code))
                    domain._store(batch)
                    continue
                # Configuration/provider failures affect the whole batch, unlike bad source/copy for one item.
                if (error.code == 'narrated_planning_budget_exhausted' or
                        error.code.startswith(('cloud_', 'auto_mix_voice_', 'auto_mix_music_')) and error.code not in (
                            {'cloud_response_invalid'} if strict_visual_review(batch) else
                            {'cloud_response_invalid', 'auto_mix_voice_verification_failed'})):
                    job.update(status='queued', error_code=error.code, error=error.message)
                    batch.update(status='needs_attention', reasons=[error.message])
                    domain._store(batch)
                    return {'batch_id': batch['batch_id']}
                if (follows_script(batch) and error.code == 'narrated_copy_too_long' and (candidate or {}).get('_run_id')
                        and job.get('voice_refits', 0) < 1):
                    # The voice came out longer than estimated: lay out more footage under the same
                    # paid voice once, instead of asking the customer to shorten the copy.
                    job['voice_refits'] = job.get('voice_refits', 0) + 1
                    candidate.pop('_run_id')
                    candidate.update(status='needs_review', _voice_capacity_retry=True)
                    domain.db.execute("UPDATE content_tasks SET status='analyzing',error_code=NULL,error_message=NULL "
                                      "WHERE id=? AND status IN ('failed','paused') AND error_code=?", (task_id, error.code))
                    domain._store(batch)
                    continue
                if strict_visual_review(batch) and error.code in {'narrated_copy_too_long', 'narrated_duration_too_short', 'narrated_cta_timing_missing',
                                  'narrated_no_usable_candidate', 'narrated_insufficient_unique_footage'}:
                    job.update(status='queued', error_code=error.code, error=error.message)
                    batch.update(status='needs_attention', reasons=[f"第{job['production_index']}条：{error.message}"])
                    domain._activity(batch, f"第{job['production_index']}条需要调整，已停止后续制作",
                                     phase='production', phase_label='需要处理')
                    return {'batch_id': batch['batch_id']}
                job.update(status='skipped', error_code=error.code, error=error.message)
                domain.db.execute("UPDATE content_tasks SET status='analyzing',error_code=NULL,error_message=NULL "
                                  "WHERE id=? AND status IN ('failed','paused') AND error_code=?", (task_id, error.code))
                if candidate and candidate.get('status') != 'completed':
                    candidate.update(status='failed', error_code=error.code, error=error.message)
                batch['reasons'].append(f"第{job['production_index']}条：{error.message}")
                domain._store(batch)
                break
        batch.pop('_active_production_job', None)
        domain._store(batch)
    completed = sum(job['status'] == 'completed' for job in jobs)
    unfinished = any(job['status'] not in {'completed', 'skipped'} for job in jobs)
    if not unfinished:
        batch['status'] = 'completed' if completed == len(jobs) else 'completed_with_errors'
        domain._export_completed_candidates(batch)
    domain._activity(batch, f'已完成 {completed} / {len(jobs)} 条作品', completed, len(jobs),
                     phase='complete' if completed == len(jobs) else 'production',
                     phase_label='制作完成' if completed == len(jobs) else '视频制作',
                     overall_percent=100 if completed == len(jobs) else None,
                     phase_percent=100 if completed == len(jobs) else None)
    domain._store(batch)
    return {'batch_id': batch['batch_id'], 'generated_count': completed}


def output_folder(domain, batch):
    root = (domain.d.data_dir / 'batch-exports').resolve()
    folder = (root / batch['batch_id']).resolve()
    require(root in folder.parents, 'narrated_export_invalid', '成片目录无效。')
    return folder


def export_completed(domain, batch, candidates=None):
    """Local, resumable copies only. Export failure never triggers cloud generation."""
    folder = output_folder(domain, batch)
    records = batch.setdefault('_exported_candidates', {})
    batch.pop('export_error', None)
    try:
        for candidate in batch['candidates'] if candidates is None else candidates:
            if candidate.get('status') != 'completed' or not candidate.get('generated_video_id'):
                continue
            video = domain.d._generated_row(candidate['generated_video_id'])
            require(video['status'] == 'completed' and video['output_path'], 'narrated_export_unavailable', '成片文件尚未就绪。')
            source = Path(video['output_path']).resolve(strict=True)
            require((domain.d.data_dir / 'generated').resolve() in source.parents,
                    'narrated_export_invalid', '成片文件不在受管理的目录中。')
            saved = records.get(candidate['candidate_id'])
            if saved and (folder / saved['file']).is_file():
                stat = (folder / saved['file']).stat()
                if stat.st_size == saved['size_bytes'] and stat.st_mtime_ns == saved.get('modified_ns'):
                    continue
            title = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '', candidate['title']).strip(' .')[:50]
            name = f"{candidate.get('production_index', 1):02d}-{title}-{candidate['candidate_id'][-8:]}.mp4"
            folder.mkdir(parents=True, exist_ok=True)
            target = folder / name
            digest = domain.d._sha256_file(source)
            if target.exists():
                require(domain.d._sha256_file(target) == digest, 'narrated_export_conflict', '同名导出文件已改变，已保留该文件，请另选位置导出。')
            else:
                temporary = folder / f'.{uuid4().hex}.part'
                try:
                    # A second name for the finished video, not a second copy (2026-11-30: exports doubled the space).
                    try:
                        os.link(source, temporary)
                    except OSError:
                        shutil.copyfile(source, temporary)
                    require(domain.d._sha256_file(temporary) == digest, 'narrated_export_failed', '导出校验失败，可重新导出，无需重新制作。')
                    os.replace(temporary, target)
                finally:
                    if temporary.exists():
                        temporary.unlink()
            records[candidate['candidate_id']] = {'file': name, 'size_bytes': target.stat().st_size, 'modified_ns': target.stat().st_mtime_ns,
                'sha256': digest, 'generated_video_id': candidate['generated_video_id'],
                'title': candidate['title'], 'narration': candidate['narration'], 'source_script_id': candidate.get('source_script_id')}
        if records:
            manifest = folder / '作品清单.json'
            temporary = folder / f'.{uuid4().hex}.json'
            temporary.write_text(json.dumps({'batch_id': batch['batch_id'], 'works': list(records.values())}, ensure_ascii=False, indent=2), encoding='utf-8')
            os.replace(temporary, manifest)
    except (ContentEngineError, OSError) as error:
        batch['export_error'] = str(error)
    batch.update(export_ready=bool(records), exported_count=len(records))
    domain._store(batch)
