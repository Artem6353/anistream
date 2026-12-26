'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { Title } from '@/lib/types';
import type { EpisodeSource } from '@/lib/providers/types';
import { library, useLibrary } from '@/lib/library';
import { trackEvent } from '@/lib/achievements';
import { formatTime } from '@/lib/format';
import { availabilityHint } from '@/lib/source-hints';
import { nextPlayableSource, nextVoiceSource } from '@/lib/player-source-fallback';
import { canRestorePosition, capturePlaybackPosition, EMBED_LOAD_TIMEOUT_MS } from '@/lib/player-shell';
import { Switch } from '@/components/ui/Switch';
import { ReportForm } from './ReportForm';
import { SourcesPanel, type SourceGroup } from './SourcesPanel';
import { EpisodesPanel, EPISODES_CHUNK } from './EpisodesPanel';
import { usePlayerGestures } from './usePlayerGestures';
import {
  IconArrowDown,
  IconBack10,
  IconChevronLeft,
  IconExpand,
  IconFwd10,
  IconGauge,
  IconPause,
  IconPip,
  IconPlay,
  IconVolume,
  IconVolumeX,
} from '@/components/ui/icons';

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const PROVIDER_ORDER = ['manual', 'kodik', 'cvh', 'aniboom', 'demo'];
const PROVIDER_NAMES: Record<string, string> = {
  kodik: 'Kodik',
  cvh: 'CVH (AnimeGo)',
  aniboom: 'AniBoom',
  demo: 'AniNova Demo',
  manual: 'Ручной источник',
};

interface DataState {
  key?: string; // `${slug}:${episode}` — для вывода статуса без sync-setState в эффекте
  status: 'loading' | 'ready' | 'error';
  sources?: EpisodeSource[];
  availability?: Record<number, string>;
  skip?: { intro?: [number, number]; outro?: [number, number] };
  message?: string;
}

/* Аудит 30.09 (react-hooks/exhaustive-deps): стабильные пустые массивы —
   `?? []` в useMemo-deps создавал новую ссылку на каждый рендер. */
const EMPTY_SOURCES: EpisodeSource[] = [];
const EMPTY_FILES: NonNullable<EpisodeSource['files']> = [];

/**
 * Плеер v3 (ТЗ спринт 2):
 *  - горизонтальный скролл-бар серий под плеером + сетка серий в боковой панели;
 *  - выбор озвучки табами с группировкой по провайдерам и типу (многоголосый/субтитры);
 *  - выбор источника сохраняется в localStorage для каждого тайтла.
 */
export function PlayerShell({
  title,
  episode,
  totalEpisodes,
  totalUnknown,
}: {
  title: Title;
  episode: number;
  /* Аудит (P2-19): число вышедших серий и признак «итог неизвестен» приходят
     ПРОПСАМИ с сервера. Считались здесь — но клиент не видит overrides из БД
     (lib/episode-overrides.ts живёт в процессе сервера), поэтому у онгоингов
     SSR и гидратация расходились («из 1189+» против «из 1134+») — warning
     hydration-mismatch и мигание счётчика. */
  totalEpisodes: number;
  totalUnknown: boolean;
}) {
  const router = useRouter();
  const { settings } = useLibrary();
  const videoRef = useRef<HTMLVideoElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const epBarRef = useRef<HTMLDivElement>(null);

  const [data, setData] = useState<DataState>({ status: 'loading' });
  /* P3, GB-07: номер повтора загрузки источников — меняется кнопкой «Повторить» на
     экране ошибки и перезапускает эффект загрузки (сам эффект остаётся идемпотентным). */
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sideTab, setSideTab] = useState<'episodes' | 'sources'>('sources');
  const [quality, setQuality] = useState('');
  const [playing, setPlaying] = useState(false);
  const [playbackFailure, setPlaybackFailure] = useState<{ key: string; message: string } | null>(null);
  const [failedSourcesState, setFailedSourcesState] = useState<{ key: string; ids: string[] }>({ key: '', ids: [] });
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(settings.playbackRate ?? 1);
  const skipGuard = useRef({ intro: false, outro: false });
  const [uiVisible, setUiVisible] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  /* Аудит 30.09 (react-hooks/set-state-in-effect): nextIn/resume больше не эффекты-
     «тикалки», а ВЫВОДИМЫЕ значения + ключеванный dismiss (см. ниже). */
  const [nextDismissKey, setNextDismissKey] = useState<string | null>(null);
  const [reportOpen, setReportOpen] = useState(false); // текст/«отправлено» — внутри ReportForm
  /* Баннер «Продолжить с MM:SS» (итерация 3.6, задача 2): только file-источники,
   * без автоперемотки — пользователь сам решает, продолжить или начать сначала. */
  const [resume, setResume] = useState<{ key: string; pos: number } | null>(null);
  const [resumeHiddenKey, setResumeHiddenKey] = useState<string | null>(null);
  /* ТЗ 4.1, блок 3: dropdown скорости у панели контролов + tooltip таймлайна. */
  const [rateOpen, setRateOpen] = useState(false);
  const [seekHover, setSeekHover] = useState<{ pct: number; t: number } | null>(null);
  const dragging = useRef(false);
  /* Аудит 30.09 (react-hooks/refs): класс is-drag рендерится от state-зеркала,
     ref остаётся для логики перемещения (без рендера на каждый move). */
  const [isDrag, setIsDrag] = useState(false);

  const dataKey = `${title.slug}:${episode}`;
  const playbackError = playbackFailure?.key === dataKey ? playbackFailure.message : null;
  /* Аудит 30.09 (react-hooks/set-state-in-effect): при смене серии статус
     выводится из несоответствия ключа (loading), а не ставится синхронно в эффекте. */
  const dataStatus: DataState['status'] = data.key === dataKey ? data.status : 'loading';
  const sources = data.key === dataKey ? (data.sources ?? EMPTY_SOURCES) : EMPTY_SOURCES;
  const availability = data.key === dataKey ? data.availability : undefined;
  const selected: EpisodeSource | undefined = useMemo(
    () =>
      sources.find((s) => s.id === selectedId) ??
      // Сначала предпочтительный провайдер, но только с прямой ссылкой конкретной серии.
      (settings.defaultProvider && settings.defaultProvider !== 'demo'
        ? sources.find((s) =>
            s.providerId === settings.defaultProvider && !s.guessed && !s.synthesized,
          )
        : undefined) ??
      // A freshly resolved native stream is preferred over an iframe when no
      // explicit provider preference was saved.
      sources.find((s) => s.providerId !== 'demo' && s.kind === 'file' && !s.guessed && !s.synthesized) ??
      // Не выбираем шаблон/подбор, пока существует хотя бы один подтверждённый URL.
      sources.find((s) => s.providerId !== 'demo' && !s.guessed && !s.synthesized) ??
      // Если прямых ссылок нет, оставляем доступный шаблон или подобранный URL последним fallback.
      (settings.defaultProvider && settings.defaultProvider !== 'demo'
        ? sources.find((s) => s.providerId === settings.defaultProvider)
        : undefined) ??
      sources.find((s) => s.providerId !== 'demo') ??
      sources[0],
    [sources, selectedId, settings.defaultProvider],
  );
  const isEmbed = selected?.kind === 'embed';
  const files = selected?.files ?? EMPTY_FILES;
  const file = useMemo(() => files.find((f) => f.quality === quality) ?? files[0], [files, quality]);
  /* P3, GB-07: ключ текущего embed и признак, что его iframe уже загрузился.
     Нужны watchdog-таймеру: cross-origin iframe не отдаёт ошибки содержимого,
     поэтому зависшую загрузку ловим по отсутствию onLoad за EMBED_LOAD_TIMEOUT_MS. */
  const embedKey = isEmbed && selected?.embedUrl ? `${dataKey}:${selected.id}` : null;
  const embedLoadedRef = useRef<string | null>(null);
  /* ТЗ 1.2: автопереход — по числу ВЫШЕДШИХ серий, а не по заглушке в `episodes`.
     Значение приходит с сервера (БД-осведомлённое), см. props выше. */
  const nextEpisode = episode < totalEpisodes ? episode + 1 : null;

  /* источники + доступность серий */
  useEffect(() => {
    let cancelled = false;
    const providerController = new AbortController();
    const availabilityController = new AbortController();
    const providerTimeout = setTimeout(() => providerController.abort(), 12_000);
    const availabilityTimeout = setTimeout(() => availabilityController.abort(), 8_000);
    let availabilityValue: Record<number, string> | undefined;

    void (async () => {
      try {
        const response = await fetch(`/api/providers/${title.slug}/${episode}`, {
          signal: providerController.signal,
        });
        if (!response.ok) throw new Error(`API источников вернул HTTP ${response.status}`);

        const prov = (await response.json()) as {
          sources?: EpisodeSource[];
          skip?: DataState['skip'];
        };
        if (!Array.isArray(prov?.sources)) {
          throw new Error('Некорректный ответ API источников');
        }
        if (cancelled) return;

        /* Ошибка availability не должна блокировать найденные источники. */
        setData({
          key: dataKey,
          status: 'ready',
          sources: prov.sources,
          availability: availabilityValue,
          skip: prov.skip,
        });

        let saved: string | null = null;
        try {
          saved = localStorage.getItem(`anistream:lastsrc:${title.slug}`);
        } catch {
          /* localStorage может быть недоступен в приватном/ограниченном режиме. */
        }
        if (saved && prov.sources.some((source) => source.id === saved)) setSelectedId(saved);
        else setSelectedId(null);
      } catch (error) {
        if (cancelled) return;
        const message = providerController.signal.aborted
          ? 'Источники не ответили за 12 секунд'
          : error instanceof Error
            ? error.message
            : String(error);
        setData({ key: dataKey, status: 'error', message });
      } finally {
        clearTimeout(providerTimeout);
      }
    })();

    void (async () => {
      try {
        const response = await fetch(`/api/availability/${title.slug}`, {
          signal: availabilityController.signal,
        });
        if (!response.ok) return;
        const availability = (await response.json()) as { episodes?: Record<number, string> };
        availabilityValue = availability?.episodes;
        if (cancelled) return;
        setData((current) =>
          current.key === dataKey ? { ...current, availability: availabilityValue } : current,
        );
      } catch {
        /* Подсказки доступности необязательны: не блокируют загрузку плеера. */
      } finally {
        clearTimeout(availabilityTimeout);
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(providerTimeout);
      clearTimeout(availabilityTimeout);
      providerController.abort();
      availabilityController.abort();
    };
  }, [episode, title.slug, dataKey, reloadNonce]);

  /* P3, GB-07: повторная загрузка списка источников после ошибки сети/API. */
  const retrySources = useCallback(() => {
    setPlaybackFailure(null);
    setData({ status: 'loading' });
    setReloadNonce((n) => n + 1);
  }, []);

  const keepTime = useRef(0);
  const switchingSrc = useRef(false);
  const failedSourcesRef = useRef<{ key: string; ids: Set<string> }>({ key: '', ids: new Set() });
  const chooseSource = (id: string) => {
    trackEvent('voice');
    keepTime.current = capturePlaybackPosition(videoRef.current);
    switchingSrc.current = true; // на loadedmetadata не показывать баннер — позицию вернёт restore
    setSelectedId(id);
    setPlaybackFailure(null);
    setQuality('');
    try {
      localStorage.setItem(`anistream:lastsrc:${title.slug}`, id);
    } catch {}
  };

  /* P3, GB-06: переключение качества — это смена file-URL, а не новой серии.
     Запоминаем позицию и помечаем switchingSrc, как в chooseSource/failPlayback:
     иначе эффект видео перезапускал ролик с 00:00 и показывал баннер «Продолжить».
     Клик по уже активному качеству ничего не перезагружает. */
  const activeQuality = quality || files[0]?.quality || '';
  const chooseQuality = (nextQuality: string) => {
    if (!nextQuality || nextQuality === activeQuality) return;
    keepTime.current = capturePlaybackPosition(videoRef.current);
    switchingSrc.current = true;
    setPlaybackFailure(null);
    setQuality(nextQuality);
  };

  const failPlayback = useCallback((message: string) => {
    if (failedSourcesRef.current.key !== dataKey) {
      failedSourcesRef.current = { key: dataKey, ids: new Set() };
    }
    if (selected?.id) failedSourcesRef.current.ids.add(selected.id);

    setFailedSourcesState({ key: dataKey, ids: [...failedSourcesRef.current.ids] });
    const next = nextPlayableSource(sources, selected?.id, new Set(failedSourcesRef.current.ids));
    setPlaybackFailure({
      key: dataKey,
      message: next
        ? `${message} Переключаемся на «${next.label}».`
        : message,
    });

    if (!next) return;
    keepTime.current = capturePlaybackPosition(videoRef.current);
    switchingSrc.current = true;
    setSelectedId(next.id);
    setQuality('');
    try {
      localStorage.setItem(`anistream:lastsrc:${title.slug}`, next.id);
    } catch {
      /* localStorage may be disabled in private/restricted browsing modes. */
    }
  }, [dataKey, selected, sources, title.slug]);

  /* видео-двивок */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !file || isEmbed) return;
    let cancelled = false;
    if (file.type === 'hls' && !video.canPlayType('application/x-mpegURL')) {
      void import('hls.js')
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (!Hls.isSupported()) {
            failPlayback('Этот браузер не поддерживает HLS.');
            return;
          }
          const hls = new Hls({ capLevelToPlayerSize: true });
          hlsRef.current = hls;
          hls.loadSource(file.url);
          hls.attachMedia(video);
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (data.fatal && !cancelled) {
              failPlayback('Не удалось загрузить видеопоток HLS.');
              hls.destroy();
              if (hlsRef.current === hls) hlsRef.current = null;
            }
          });
        })
        .catch(() => {
          if (!cancelled) failPlayback('Не удалось запустить HLS-плеер.');
        });
    } else {
      video.src = file.url;
    }
    const restore = () => {
      if (canRestorePosition(keepTime.current, video.duration || 0)) video.currentTime = keepTime.current;
      switchingSrc.current = false;
    };
    video.addEventListener('loadedmetadata', restore, { once: true });
    return () => {
      video.removeEventListener('loadedmetadata', restore);
      cancelled = true;
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };
  }, [file, isEmbed, failPlayback]);

  /* P3, GB-07: watchdog встроенного плеера. Если iframe не прислал onLoad за
     EMBED_LOAD_TIMEOUT_MS, считаем источник нерабочим: failPlayback покажет ошибку
     и автоматически переключит на следующий доступный источник (если он есть). */
  useEffect(() => {
    if (!embedKey) return;
    const token = embedKey;
    const timer = setTimeout(() => {
      if (embedLoadedRef.current === token) return;
      failPlayback('Встроенный плеер не загрузился за 15 секунд.');
    }, EMBED_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [embedKey, failPlayback]);

  /* Аудит 30.09 (P2-23): таймер скрытия проверяет playing через ref — раньше
     контролы гасли через 3 с и НА ПАУЗЕ (poke не знал состояния). */
  const playingRef = useRef(false);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);
  const poke = useCallback(() => {
    setUiVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    /* ТЗ 4.1 (3.4): контролы скрываются через 3 секунды бездействия при воспроизведении. */
    hideTimer.current = setTimeout(() => {
      if (playingRef.current) setUiVisible(false);
    }, 3000);
  }, []);
  useEffect(() => {
    /* Аудит 30.09: poke() вызывает setUiVisible(true) — в эффекте уводим на таймер,
       чтобы не было синхронного setState (из обработчиков событий poke зовётся напрямую). */
    const t = setTimeout(poke, 0);
    return () => clearTimeout(t);
  }, [poke, playing]);

  /* ачивки (ТЗ 18.1): событие просмотра серии — один раз за заход на серию */
  useEffect(() => {
    trackEvent('watch', { genres: title.genres, movie: title.type === 'movie', slug: title.slug });
  }, [title.slug, episode, title.genres, title.type]);

  /* автоскролл бара серий к активной */
  useEffect(() => {
    const bar = epBarRef.current;
    const active = bar?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [episode]);

  /* прогресс в историю */
  useEffect(() => {
    if (!duration || isEmbed) return;
    const id = setInterval(() => {
      const v = videoRef.current;
      if (!v) return;
      library.saveProgress({ slug: title.slug, episode, position: v.currentTime, duration, updatedAt: Date.now() });
    }, 5000);
    return () => clearInterval(id);
  }, [duration, episode, title.slug, isEmbed]);

  /* Фолбэк истории для iframe-источников (Kodik / CVH / AniBoom).
   * Из кросс-доменного embed нельзя читать currentTime, поэтому при заходе
   * на серию с таким источником пишем запись один раз с position: 0 — серия
   * попадает в /profile/history и «Продолжить просмотр».
   * Защита от затирания реального прогресса: если для (slug, episode) уже
   * есть запись с position > 0 и updatedAt моложе 24 часов — НЕ трогаем
   * (пример: смотрели Demo 5 минут, затем переключились на CVH).
   * Нативному video не мешает: его интервал выше перезапишет запись
   * реальной позицией, если пользователь вернётся на file-источник. */
  const embedLoggedRef = useRef<string | null>(null);
  useEffect(() => {
    if (selected?.kind !== 'embed') return;
    const key = `${title.slug}:${episode}`;
    if (embedLoggedRef.current === key) return; // один раз за заход на серию
    embedLoggedRef.current = key;
    const FRESH_MS = 24 * 60 * 60 * 1000;
    const prev = library.state.history.find((h) => h.slug === title.slug && h.episode === episode);
    if (prev && prev.position > 0 && Date.now() - (prev.updatedAt ?? 0) < FRESH_MS) return;
    library.saveProgress({ slug: title.slug, episode, position: 0, duration: 0, updatedAt: Date.now() });
  }, [selected?.kind, selected?.id, title.slug, episode]);

  /* Жизненный цикл баннера «Продолжить» (итерация 3.6, задача 2):
   * сброс при смене серии/тайтла; автоскрытие, если пользователь сам
   * смотрит дальше 10-й секунды. */
  useEffect(() => {
    switchingSrc.current = false;
    skipGuard.current = { intro: false, outro: false };
  }, [episode, title.slug]);
  /* ТЗ 4.1 (3.6): автоскрытие баннера «Продолжить» через 10 секунд (таймер —
     асинхронный setState, не «в теле эффекта»). */
  useEffect(() => {
    if (!resume || resume.key !== dataKey) return;
    const t = setTimeout(() => setResumeHiddenKey(dataKey), 10000);
    return () => clearTimeout(t);
  }, [resume, dataKey]);

  /* ТЗ 4.1 (3.5): мобильные жесты — вынесены в usePlayerGestures (аудит 30.09). */
  usePlayerGestures(videoRef, isEmbed);

  /* оверлей следующей серии — Аудит 30.09: значение ВЫВОДИТСЯ при рендере
     (time и так обновляется каждый кадр), эффект-«тикалка» больше не нужен;
     «Отмена» запоминает ключ серии, чтобы не показывать оверлей снова. */
  const leftSec = duration - time;
  const nextInAuto =
    !isEmbed && duration > 0 && nextEpisode !== null && playing && leftSec <= 20 && leftSec > 0 && !settings.marathon
      ? Math.ceil(leftSec) // ТЗ 22: марафон — без отсчёта
      : null;
  const nextIn = nextInAuto !== null && nextDismissKey !== dataKey ? nextInAuto : null;
  /* Баннер «Продолжить»: показываем, пока ключ совпадает, не скрыт пользователем/
     таймаутом и пользователь не ушёл дальше 10-й секунды. */
  const resumeAt = resume && resume.key === dataKey && resumeHiddenKey !== dataKey && time <= 10 ? resume.pos : null;

  const goNext = useCallback(() => {
    if (nextEpisode) router.push(`/anime/${title.slug}/${nextEpisode}`);
  }, [nextEpisode, router, title.slug]);

  const toggleFullscreen = () => {
    const el = shellRef.current;
    const video = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    if (el?.requestFullscreen) void el.requestFullscreen();
    else if (video?.webkitEnterFullscreen) video.webkitEnterFullscreen();
  };

  /* горячие клавиши */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const v = videoRef.current;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          if (v) {
            e.preventDefault();
            if (v.paused) void v.play().catch(() => {});
            else v.pause();
          }
          break;
        case 'arrowright':
          if (v) v.currentTime += 10;
          break;
        case 'arrowleft':
          if (v) v.currentTime -= 10;
          break;
        case 'm':
          if (v) v.muted = !v.muted;
          break;
        case 'f':
          toggleFullscreen();
          break;
        case 'n':
          goNext();
          break;
      }
      poke();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goNext, poke]);

  const progressPct = duration ? (time / duration) * 100 : 0;
  const bufferedPct = duration ? (buffered / duration) * 100 : 0;

  /* ТЗ 4.1 (3.2): клик и drag по таймлайну + tooltip с временем под курсором. */
  const seekRatio = (clientX: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };
  const seekTo = (clientX: number, el: HTMLElement) => {
    const v = videoRef.current;
    if (!v || !duration) return;
    v.currentTime = seekRatio(clientX, el) * duration;
  };

  const failedSourceIds = new Set(
    failedSourcesState.key === dataKey ? failedSourcesState.ids : [],
  );
  const nextFallbackSource = nextPlayableSource(sources, selected?.id, failedSourceIds);
  /* "Следующая озвучка" — это осознанный выбор пользователя: сначала другие
     озвучки того же провайдера, и только потом другой провайдер. */
  const nextVoice = nextVoiceSource(sources, selected?.id, failedSourceIds);

  const grouped: SourceGroup[] = PROVIDER_ORDER.map((pid) => ({
    pid,
    name: PROVIDER_NAMES[pid] ?? pid,
    voices: sources.filter((s) => s.providerId === pid && s.voice !== 'subtitles'),
    subs: sources.filter((s) => s.providerId === pid && s.voice === 'subtitles'),
  })).filter((g) => g.voices.length || g.subs.length);

  /* Чанк серий общий с боковой панелью (EpisodesPanel получает его пропсами). */
  /* Аудит (P2-17): чанк серий раньше жил в обычном state и НЕ сбрасывался при
     смене серии: после /anime/x/500 → /anime/x/1 бар показывал диапазон 481–500,
     а автоскролл к активной серии не находил её в DOM. Теперь выбор чанка
     ключуется серией (тот же приём, что для data/status выше) — без setState в
     эффекте: при смене эпизода автоматически возвращается чанк с текущей серией. */
  const [chunkPick, setChunkPick] = useState<{ key: string; chunk: number } | null>(null);
  const defaultChunk = Math.max(0, Math.floor((episode - 1) / EPISODES_CHUNK));
  const chunk = chunkPick && chunkPick.key === dataKey ? chunkPick.chunk : defaultChunk;
  const setChunk = (i: number) => setChunkPick({ key: dataKey, chunk: i });
  const chunks = Math.max(1, Math.ceil(totalEpisodes / EPISODES_CHUNK));
  const episodes = Array.from({ length: totalEpisodes }, (_, i) => i + 1).slice(chunk * EPISODES_CHUNK, (chunk + 1) * EPISODES_CHUNK);

  return (
    <div className="player-layout">
      <div className="player-main">
        <div className="player-bar container">
          <Link className="icon-btn" href={`/anime/${title.slug}`} aria-label="К описанию">
            <IconChevronLeft size={17} />
          </Link>
          <div className="player-bar__title">
            <strong>{title.ru}</strong>
            <span>серия {episode}{totalEpisodes ? ` из ${totalEpisodes}${totalUnknown ? '+' : ''}` : ''}</span>
          </div>
          <div className="player-bar__meta">
            {dataStatus === 'ready' && sources.length ? (
              <span className="player-flag player-flag--ok">{selected?.providerName ?? ''}</span>
            ) : null}
            {dataStatus === 'loading' ? <span className="player-flag">загрузка источников…</span> : null}
          </div>
        </div>

        <div className={`player ${uiVisible || !playing ? 'is-ui' : ''} ${isEmbed ? 'is-iframe' : ''}`} ref={shellRef} onMouseMove={poke} onTouchStart={poke}>
          {isEmbed && selected?.embedUrl ? (
            <>
              <iframe
                className="player__iframe"
                src={selected.embedUrl}
                title={`Плеер: ${title.ru}, серия ${episode} (${selected.label})`}
                allowFullScreen
                allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                onLoad={() => {
                  embedLoadedRef.current = embedKey;
                  setPlaybackFailure(null);
                }}
                /* P3, GB-07: React не вешает error-слушатель на iframe (для него регистрируется только load),
                   поэтому обычный onError на iframe не вызывается. Capture-фаза ловится на document. */
                onErrorCapture={() => failPlayback('Не удалось загрузить встроенный плеер.')}
              />
              {playbackError ? (
                <div className="player__status player__status--error" role="alert">
                  <span>{playbackError}</span>
                  {nextFallbackSource ? (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => failPlayback('Встроенный плеер не работает.')}
                    >
                      Попробовать следующий источник
                    </button>
                  ) : null}
                  <button type="button" className="btn btn--ghost btn--sm" onClick={retrySources}>
                    Обновить источники
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <video
                ref={videoRef}
                className="player__video"
                poster={title.banner ?? title.poster}
                playsInline
                onClick={() => (playing ? videoRef.current?.pause() : void videoRef.current?.play().catch(() => {}))}
                onPlay={() => {
                  setPlaying(true);
                  setPlaybackFailure(null);
                }}
                onPause={() => setPlaying(false)}
                onError={() => failPlayback('Браузер не смог воспроизвести этот файл.')}
                onTimeUpdate={(e) => {
                  const v = e.currentTarget;
                  setTime(v.currentTime);
                  // ТЗ 22: автопропуск OP/ED (опция skipIntro, дефолт off) по таймингам провайдера/AniSkip
                  const win = data.key === dataKey ? data.skip : undefined;
                  if (settings.skipIntro && win && !isEmbed) {
                    if (win.intro && v.currentTime >= win.intro[0] && v.currentTime < win.intro[1] - 0.5 && !skipGuard.current.intro) {
                      skipGuard.current.intro = true;
                      v.currentTime = win.intro[1];
                    }
                    if (win.outro && v.currentTime >= win.outro[0] && v.currentTime < win.outro[1] - 0.5 && !skipGuard.current.outro) {
                      skipGuard.current.outro = true;
                      v.currentTime = Math.min(v.duration || win.outro[1], win.outro[1]);
                    }
                    if (win.intro && v.currentTime < win.intro[0]) skipGuard.current.intro = false;
                  }
                }}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  setPlaybackFailure(null);
                  setDuration(v.duration);
                  v.playbackRate = rate;
                  /* Баннер «Продолжить» (итерация 3.6, задача 2): только нативные источники
                   * (loadedmetadata у iframe не бывает), position ≥ 5 c и не «почти досмотрел»
                   * (position ≤ duration − 30). При смене озвучки баннер не показываем —
                   * там позицию возвращает restore по keepTime. */
                  if (switchingSrc.current) return;
                  const prev = library.state.history.find((hh) => hh.slug === title.slug && hh.episode === episode);
                  if (prev && prev.position >= 5 && Number.isFinite(v.duration) && prev.position <= v.duration - 30 && v.currentTime < 5) {
                    setResume({ key: dataKey, pos: prev.position });
                  }
                }}
                onProgress={(e) => {
                  const v = e.currentTarget;
                  if (v.buffered.length) setBuffered(v.buffered.end(v.buffered.length - 1));
                }}
                onVolumeChange={(e) => {
                  setVolume(e.currentTarget.volume);
                  setMuted(e.currentTarget.muted);
                }}
                onEnded={() => {
                  if (settings.autoplayNext && nextEpisode) goNext();
                }}
              >
                {(selected as (EpisodeSource & { subtitles?: { lang: string; url: string }[] }) | undefined)?.subtitles?.map((st) => (
                  <track key={st.lang} kind="subtitles" srcLang={st.lang} src={st.url} label={st.lang} default={st.lang === 'ru'} />
                ))}
              </video>
              {resumeAt !== null ? (
                <div className="player__resume" role="status" aria-label="Продолжить просмотр">
                  <span className="player__resume-text">
                    <IconPlay size={14} /> Продолжить с {formatTime(resumeAt)}
                  </span>
                  <span className="player__resume-actions">
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => {
                        const v = videoRef.current;
                        if (v) v.currentTime = resumeAt;
                        setResumeHiddenKey(dataKey);
                      }}
                    >
                      Продолжить
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        const v = videoRef.current;
                        if (v) v.currentTime = 0;
                        setResumeHiddenKey(dataKey);
                      }}
                    >
                      Начать сначала
                    </button>
                  </span>
                </div>
              ) : null}
              {dataStatus === 'loading' ? <div className="player__status">Собираем источники…</div> : null}
              {dataStatus === 'error' ? (
                <div className="player__status player__status--error" role="alert">
                  <span>Источники недоступны: {data.message}</span>
                  <button type="button" className="btn btn--primary btn--sm" onClick={retrySources}>
                    Повторить
                  </button>
                </div>
              ) : null}
              {playbackError ? (
                <div className="player__status player__status--error" role="alert">
                  <span>{playbackError}</span>
                  {nextFallbackSource ? (
                    <button type="button" className="btn btn--primary btn--sm" onClick={() => failPlayback('Текущий источник не воспроизводится.')}>
                      Попробовать следующий источник
                    </button>
                  ) : null}
                </div>
              ) : null}
              {nextIn !== null && nextEpisode ? (
                <div className="player__next" role="dialog" aria-label="Следующая серия">
                  <p className="player__next-title">Следующая серия через {nextIn} с</p>
                  <div className="player__next-actions">
                    <button className="btn btn--primary btn--md" onClick={goNext}>
                      <IconPlay size={15} /> Серия {nextEpisode}
                    </button>
                    <button className="btn btn--ghost btn--md" onClick={() => setNextDismissKey(dataKey)}>
                      Отмена
                    </button>
                  </div>
                </div>
              ) : null}
              {!isEmbed ? <div className="player__ui">
                <div className="player__top">
                  <div>
                    <p className="player__title">{selected ? `${selected.label} · ${selected.providerName}` : ''}</p>
                    <p className="player__subtitle">
                      {file ? `${file.quality.toLowerCase() === 'auto' ? 'Авто' : `${file.quality}p`} · ${file.type.toUpperCase()}` : ''}
                      {selected?.guessed ? ' · URL подобран' : ''}
                    </p>
                  </div>
                </div>
                <div className="player__bottom">
                  <div
                    className={`player__seek ${isDrag ? 'is-drag' : ''}`}
                    role="slider"
                    aria-label="Позиция воспроизведения"
                    aria-valuemin={0}
                    aria-valuemax={Math.round(duration)}
                    aria-valuenow={Math.round(time)}
                    onPointerDown={(e) => {
                      const el = e.currentTarget as HTMLElement;
                      dragging.current = true;
                      setIsDrag(true);
                      el.setPointerCapture(e.pointerId);
                      seekTo(e.clientX, el);
                    }}
                    onPointerMove={(e) => {
                      const el = e.currentTarget as HTMLElement;
                      const ratio = seekRatio(e.clientX, el);
                      setSeekHover({ pct: ratio * 100, t: ratio * duration });
                      if (dragging.current) seekTo(e.clientX, el);
                    }}
                    onPointerUp={() => {
                      dragging.current = false;
                      setIsDrag(false);
                    }}
                    onPointerLeave={() => {
                      dragging.current = false;
                      setIsDrag(false);
                      setSeekHover(null);
                    }}
                  >
                    <span className="player__buffered" style={{ width: `${bufferedPct}%` }} />
                    <span className="player__progress" style={{ width: `${progressPct}%` }} />
                    <span className="player__handle" style={{ left: `${progressPct}%` }} aria-hidden />
                    {seekHover ? (
                      <span className="player__seektip" style={{ left: `${seekHover.pct}%` }} aria-hidden>
                        {formatTime(seekHover.t)}
                      </span>
                    ) : null}
                  </div>
                  <div className="player__controls">
                    <div className="player__cluster">
                      <button className="icon-btn" onClick={() => (playing ? videoRef.current?.pause() : void videoRef.current?.play())} aria-label={playing ? 'Пауза' : 'Смотреть'}>
                        {playing ? <IconPause size={24} /> : <IconPlay size={24} />}
                      </button>
                      <button className="icon-btn" onClick={() => (videoRef.current!.currentTime -= 10)} aria-label="Назад на 10 секунд">
                        <IconBack10 size={22} />
                      </button>
                      <button className="icon-btn" onClick={() => (videoRef.current!.currentTime += 10)} aria-label="Вперёд на 10 секунд">
                        <IconFwd10 size={22} />
                      </button>
                      <span className="player__volwrap">
                        <button className="icon-btn" onClick={() => (videoRef.current!.muted = !muted)} aria-label={muted ? 'Включить звук' : 'Выключить звук'}>
                          {muted || volume === 0 ? <IconVolumeX size={22} /> : <IconVolume size={22} />}
                        </button>
                        <input
                          className="player__volume"
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={muted ? 0 : volume}
                          onChange={(e) => {
                            const v = videoRef.current;
                            if (!v) return;
                            v.volume = Number(e.target.value);
                            v.muted = v.volume === 0;
                          }}
                          aria-label="Громкость"
                        />
                      </span>
                      <span className="player__time">
                        {formatTime(time)} / {formatTime(duration)}
                      </span>
                    </div>
                    <div className="player__cluster">
                      <button
                        className={`icon-btn player__ratebtn ${rateOpen ? 'is-active' : ''}`}
                        onClick={() => {
                          setRateOpen((v) => !v);
                          setMenuOpen(false);
                          setReportOpen(false);
                        }}
                        aria-label="Скорость воспроизведения"
                        aria-expanded={rateOpen}
                      >
                        {rate}×
                      </button>
                      <button className="icon-btn player__flagbtn" onClick={() => setReportOpen(true)} aria-label="Пожаловаться на источник">
                        ⚑
                      </button>
                      <button
                        className={`icon-btn ${menuOpen ? 'is-active' : ''}`}
                        onClick={() => {
                          setMenuOpen((v) => !v);
                          setRateOpen(false);
                        }}
                        aria-label="Настройки плеера"
                        aria-expanded={menuOpen}
                      >
                        <IconGauge size={22} />
                      </button>
                      <button
                        className="icon-btn"
                        onClick={() => {
                          const v = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
                          if (v?.requestPictureInPicture) void v.requestPictureInPicture();
                        }}
                        aria-label="Картинка в картинке"
                      >
                        <IconPip size={22} />
                      </button>
                      <button className="icon-btn" onClick={toggleFullscreen} aria-label="Полный экран">
                        <IconExpand size={22} />
                      </button>
                    </div>
                  </div>
                </div>
              </div> : (
                <button
                  type="button"
                  className="player__embed-report btn btn--ghost btn--sm"
                  onClick={() => setReportOpen(true)}
                >
                  Пожаловаться на источник
                </button>
              )}
              {!isEmbed && menuOpen ? (
                <div className="player__menu" role="menu" aria-label="Настройки плеера">
                  {files.length > 1 ? (
                    <>
                      <p className="player__menu-title">Качество</p>
                      <div className="player__rates">
                        {files.map((f) => (
                          <button key={f.quality} className={`chip ${(!quality && f === files[0]) || quality === f.quality ? 'is-active' : ''}`} onClick={() => chooseQuality(f.quality)}>
                            {f.quality.toLowerCase() === 'auto' ? 'Авто' : `${f.quality}p`}{f.type === 'hls' ? ' · HLS' : ''}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : null}
                  <Switch label="Автопереход к следующей серии" checked={settings.autoplayNext} onChange={(v) => library.setSettings({ autoplayNext: v })} />
                  <Switch label="Марафон: без обратного отсчёта" checked={Boolean(settings.marathon)} onChange={(v) => library.setSettings({ marathon: v })} />
                  <Switch label="Автопропуск опенинга/эндинга" checked={Boolean(settings.skipIntro)} onChange={(v) => library.setSettings({ skipIntro: v })} />
                  <p className="player__hint">Скорость воспроизведения запоминается автоматически.</p>
                </div>
              ) : null}

              {/* ТЗ 4.1 (3.3): скорость — отдельный dropdown 0.5…2 */}
              {!isEmbed && rateOpen ? (
                <div className="player__menu" role="menu" aria-label="Скорость воспроизведения">
                  <p className="player__menu-title">Скорость</p>
                  <div className="player__rates">
                    {RATES.map((r) => (
                      <button
                        key={r}
                        className={`chip ${rate === r ? 'is-active' : ''}`}
                        onClick={() => {
                          setRate(r);
                          if (videoRef.current) videoRef.current.playbackRate = r;
                          library.setSettings({ playbackRate: r }); // ТЗ 22: скорость запоминается
                          if (r === 2) trackEvent('speed2');
                          setRateOpen(false);
                        }}
                      >
                        {r}×
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
          {/* Форма жалобы общая для native и iframe. Раньше она рендерилась только
              в native-ветке, поэтому кнопка «Пожаловаться» у Kodik/CVH не открывала
              ничего. Оверлей появляется только по клику и не мешает fullscreen. */}
          {reportOpen ? (
            <ReportForm
              slug={title.slug}
              episode={episode}
              sourceLabel={selected?.label ?? 'источник'}
              onClose={() => setReportOpen(false)}
            />
          ) : null}
        </div>

        {/* Действия для iframe вынесены из плеера: раньше они висели поверх
            провайдерских контролов, не скрывались и перекрывали fullscreen. */}
        {isEmbed && selected?.embedUrl ? (
          <div className="player__embed-footer">
            <p className="player__embed-hint">Управление внутри плеера провайдера</p>
            <div className="player__embed-actions">
              {nextFallbackSource ? (
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  onClick={() => failPlayback('Встроенный плеер не работает.')}
                >
                  Источник не работает
                </button>
              ) : null}
              {nextVoice ? (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => chooseSource(nextVoice.id)}
                >
                  Следующая озвучка
                </button>
              ) : null}
              <button
                type="button"
                className="player__embed-report btn btn--ghost btn--sm"
                onClick={() => setReportOpen(true)}
              >
                Пожаловаться
              </button>
            </div>
          </div>
        ) : null}

        {/* горизонтальный скролл-бар серий под плеером (ТЗ 2.1) */}
        <div className="epbar-wrap">
          {episode > 1 ? (
            <Link className="icon-btn epbar__nav" href={`/anime/${title.slug}/${episode - 1}`} aria-label="Предыдущая серия">
              ←
            </Link>
          ) : null}
          <div className="epbar" ref={epBarRef} role="listbox" aria-label="Серии">
          {episodes.map((ep) => {
            const kind = availability?.[ep];
            return (
              <Link
                key={ep}
                role="option"
                aria-selected={ep === episode}
                data-active={ep === episode}
                className={`epbar__item ${ep === episode ? 'is-active' : ''}`}
                href={`/anime/${title.slug}/${ep}`}
                title={availabilityHint(kind).label}
              >
                {ep}
                <span className={`epbar__dot epbar__dot--${availabilityHint(kind).tone}`} />
              </Link>
            );
          })}
          </div>
          {nextEpisode ? (
            <Link className="icon-btn epbar__nav" href={`/anime/${title.slug}/${nextEpisode}`} aria-label="Следующая серия">
              →
            </Link>
          ) : null}
        </div>
      </div>

      {/* боковая панель: серии + озвучки (ТЗ 2.1/2.2) */}
      <aside className="player-side" aria-label="Серии и источники">
        <div className="profile-tabs" role="tablist">
          {/* S3.1/W3C: панели ниже получают role=tabpanel, соответствующий активному табу */}
          <button type="button" id="pside-tab-sources" role="tab" aria-selected={sideTab === 'sources'} aria-controls="pside-panel" className={sideTab === 'sources' ? 'is-active' : ''} onClick={() => setSideTab('sources')}>
            Озвучки · {sources.length}
          </button>
          <button type="button" id="pside-tab-episodes" role="tab" aria-selected={sideTab === 'episodes'} aria-controls="pside-panel" className={sideTab === 'episodes' ? 'is-active' : ''} onClick={() => setSideTab('episodes')}>
            {`Серии · ${totalEpisodes}${totalUnknown ? '+' : ''}`}
          </button>
        </div>

        {sideTab === 'sources' ? (
          <SourcesPanel
            status={dataStatus}
            grouped={grouped}
            selectedId={selected?.id}
            sourcesCount={sources.length}
            onChoose={chooseSource}
          />
        ) : (
          <EpisodesPanel
            slug={title.slug}
            totalEpisodes={totalEpisodes}
            episodes={episodes}
            currentEpisode={episode}
            availability={availability}
            chunk={chunk}
            chunks={chunks}
            onChunkChange={setChunk}
          />
        )}
        <div className="player-side__foot">
          <Link className="btn btn--outline btn--sm" href={`/anime/${title.slug}`}>
            <IconArrowDown size={14} /> К описанию
          </Link>
        </div>
      </aside>
    </div>
  );
}
