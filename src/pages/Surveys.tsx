import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  BarChart3,
  Check,
  CircleCheck,
  ClipboardList,
  Copy,
  Download,
  Eye,
  FileCheck2,
  Link2,
  ListChecks,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Smartphone,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { ApiError, api, demoStore } from '../lib/api';
import {
  getScaleAnchors,
  getScaleMax,
  isOptionQuestionType,
  isScaleQuestionType,
  isTextQuestionType,
  parseRankingAnswer,
  splitMultiAnswer,
  types,
  type Question,
  type QuestionType,
  type Survey,
  type SurveyAnalysis,
  type SurveyKey,
  type SurveySummary,
} from '../lib/research';
import { computeQuestionDistributions } from '../lib/surveyAnalytics';
import { webtoonSurvey, webtoonTopic } from '../lib/webtoonValidation';
import { getResearchTemplateById, readCustomTemplates, researchTemplates } from '../lib/researchTemplates';
import { questionGuideKey, type QuestionGuide } from '../lib/questionGuide';
import { Modal, saasUi, saveBlob } from './ResearchUI';

const surveyStore = 'research.survey-keys.v1';
const surveyPingKey = 'research.survey-last-submit.v1';
const surveyBuilderDraftKey = 'research.survey-builder-draft.v1';
const surveyClientTokenKey = 'research.survey-client-token.v1';
const surveySubmittedMapKey = 'research.submitted-surveys.v1';
const surveyChannelName = 'research-survey-events';
const auth = (s: SurveyKey) => ({ authorization: `Bearer ${s.key}` });
const base = '/api/research';
const message = (e: unknown) => (e instanceof Error ? e.message : '잠시 뒤 다시 시도해 주세요.');

const DEFAULT_SURVEY_INTRO =
  '안녕하세요. 본 설문은 서비스 개선 및 고객 경험 검증을 위한 짧은 설문(약 2~3분 소요)입니다. 모든 응답은 연구 목적 외에는 사용되지 않으며, 원하실 경우 언제든 참여를 중단하실 수 있습니다.';
const DEFAULT_SURVEY_OUTRO =
  '소중한 의견을 남겨 주셔서 감사합니다. 제출하신 응답은 제품·서비스 개선과 고객 경험 검증에 소중히 활용하겠습니다.';

const SATISFACTION_LABELS = ['매우 불만족', '불만족', '보통', '만족', '매우 만족'] as const;

function makeId(prefix = 'q'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function withStableIds(list: Question[]): Array<Question & { id: string }> {
  return list.map((q) => ({
    ...q,
    id: q.id?.trim() || makeId('q'),
    options: Array.isArray(q.options) ? [...q.options] : [],
  }));
}

function getOrCreateClientToken(): string {
  try {
    const existing = localStorage.getItem(surveyClientTokenKey);
    if (existing && existing.length >= 8) return existing;
    const next = makeId('client') + Math.random().toString(36).slice(2, 8);
    localStorage.setItem(surveyClientTokenKey, next);
    return next;
  } catch {
    return makeId('client');
  }
}

function hasSubmittedLocally(surveyId: string): boolean {
  try {
    const raw = localStorage.getItem(surveySubmittedMapKey);
    if (!raw) return false;
    const map = JSON.parse(raw) as Record<string, string>;
    return Boolean(map[surveyId]);
  } catch {
    return false;
  }
}

function markSubmittedLocally(surveyId: string) {
  try {
    const raw = localStorage.getItem(surveySubmittedMapKey);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[surveyId] = new Date().toISOString();
    localStorage.setItem(surveySubmittedMapKey, JSON.stringify(map));
  } catch {
    // Ignore quota errors
  }
}

function notifySurveySubmitted(surveyId: string) {
  try {
    localStorage.setItem(surveyPingKey, JSON.stringify({ surveyId, at: Date.now() }));
  } catch {
    // Ignore storage quota errors
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(surveyChannelName);
      ch.postMessage({ type: 'survey-response', surveyId });
      ch.close();
    }
  } catch {
    // Ignore BroadcastChannel errors
  }
}

function toSurveySnapshot(s: Survey): Survey {
  return {
    id: s.id,
    title: s.title,
    description: s.description ?? '',
    targetAudience: s.targetAudience ?? '',
    surveyPeriod: s.surveyPeriod ?? '',
    intro: s.intro,
    outro: s.outro ?? '',
    questions: s.questions.map((q) => ({
      id: q.id,
      label: q.label,
      type: q.type,
      required: q.required,
      options: [...q.options],
    })),
    active: s.active,
    isDraft: Boolean(s.isDraft),
    preventDuplicate: Boolean(s.preventDuplicate),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function useSurveys() {
  const [keys, setKeys] = useState(() => demoStore.get<SurveyKey[]>(surveyStore, []));
  const [summaries, setSummaries] = useState<Record<string, SurveySummary>>({});
  const [missingIds, setMissingIds] = useState<string[]>([]);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState({ seq: 0, silent: false });
  const [loading, setLoading] = useState(false);

  const keysRef = useRef(keys);
  keysRef.current = keys;

  useEffect(() => {
    const onSync = () => {
      setKeys(demoStore.get<SurveyKey[]>(surveyStore, []));
      setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === surveyStore) {
        setKeys(demoStore.get<SurveyKey[]>(surveyStore, []));
      }
      if (!ev.key || ev.key === surveyStore || ev.key === surveyPingKey) {
        setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
      }
    };
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      if (keysRef.current.length > 0) {
        setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
      }
    };

    let ch: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        ch = new BroadcastChannel(surveyChannelName);
        ch.onmessage = () => {
          setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
        };
      }
    } catch {
      // Ignore BroadcastChannel errors
    }

    window.addEventListener('research-sync-applied', onSync);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      ch?.close();
      window.removeEventListener('research-sync-applied', onSync);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  useEffect(() => {
    if (!keys.length || typeof EventSource === 'undefined') return;
    let plannedReconnect = false;
    let hadUnexpectedError = false;
    const es = new EventSource(`${base}/events`);
    const triggerRefresh = (ev: MessageEvent) => {
      try {
        const data = JSON.parse(ev.data) as { surveyId?: string };
        if (!data.surveyId || keysRef.current.some((k) => k.id === data.surveyId)) {
          setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
        }
      } catch {
        setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
      }
    };
    es.onopen = () => {
      plannedReconnect = false;
      if (hadUnexpectedError) {
        hadUnexpectedError = false;
        setRefresh((r) => ({ seq: r.seq + 1, silent: true }));
      }
    };
    es.addEventListener('reconnect', () => {
      plannedReconnect = true;
    });
    es.onerror = () => {
      if (plannedReconnect) {
        plannedReconnect = false;
        return;
      }
      hadUnexpectedError = true;
    };
    es.addEventListener('survey-response', triggerRefresh);
    es.addEventListener('survey-updated', triggerRefresh);
    return () => es.close();
  }, [keys.length]);

  useEffect(() => {
    if (!keys.length) {
      setSummaries({});
      setMissingIds([]);
      setError(false);
      setLoading(false);
      return;
    }
    const ctl = new AbortController();
    if (!refresh.silent) {
      setLoading(true);
    }

    void Promise.allSettled(
      keys.map(async (k) => {
        try {
          return await api<SurveySummary>(`${base}/manage/${k.id}`, {
            headers: auth(k),
            signal: ctl.signal,
          });
        } catch (err) {
          if (err instanceof ApiError && err.status === 404 && k.snapshot) {
            return await api<SurveySummary>(`${base}/manage/${k.id}/restore`, {
              method: 'POST',
              headers: auth(k),
              signal: ctl.signal,
              body: JSON.stringify({
                title: k.snapshot.title,
                description: k.snapshot.description,
                targetAudience: k.snapshot.targetAudience,
                surveyPeriod: k.snapshot.surveyPeriod,
                intro: k.snapshot.intro,
                outro: k.snapshot.outro,
                questions: k.snapshot.questions,
                active: k.snapshot.active,
                isDraft: k.snapshot.isDraft,
                preventDuplicate: k.snapshot.preventDuplicate,
                createdAt: k.snapshot.createdAt,
                updatedAt: k.snapshot.updatedAt,
              }),
            });
          }
          throw err;
        }
      }),
    ).then((results) => {
      if (ctl.signal.aborted) return;
      const nextMissing: string[] = [];
      let hasTransientError = false;
      const summaryEntries: Array<[string, SurveySummary]> = [];
      const snapshotUpdates = new Map<string, SurveySummary>();

      results.forEach((r, idx) => {
        const keyItem = keys[idx];
        if (r.status === 'fulfilled') {
          summaryEntries.push([r.value.id, r.value]);
          snapshotUpdates.set(r.value.id, r.value);
        } else if (r.reason instanceof ApiError && r.reason.status === 404) {
          nextMissing.push(keyItem.id);
        } else {
          hasTransientError = true;
        }
      });

      setSummaries(Object.fromEntries(summaryEntries));
      setMissingIds(nextMissing);
      setError(hasTransientError);
      setLoading(false);

      // Keep local snapshot synced with server metadata when missing or updated
      if (snapshotUpdates.size > 0) {
        let changed = false;
        const nextKeys = keys.map((k) => {
          const s = snapshotUpdates.get(k.id);
          if (!s) return k;
          const nextSnap = toSurveySnapshot(s);
          const sameTitle = k.title === s.title;
          const sameSnap =
            k.snapshot &&
            k.snapshot.title === nextSnap.title &&
            k.snapshot.active === nextSnap.active &&
            Boolean(k.snapshot.isDraft) === Boolean(nextSnap.isDraft) &&
            k.snapshot.updatedAt === nextSnap.updatedAt &&
            k.snapshot.questions.length === nextSnap.questions.length;
          if (sameTitle && sameSnap) return k;
          changed = true;
          return { ...k, title: s.title, snapshot: nextSnap };
        });
        if (changed) {
          demoStore.set(surveyStore, nextKeys);
          setKeys(nextKeys);
        }
      }
    });

    return () => ctl.abort();
  }, [keys, refresh]);

  return {
    keys,
    summaries,
    missingIds,
    error,
    loading,
    count: Object.values(summaries).reduce((n, s) => n + s.count, 0),
    reload: (silent = false) => setRefresh((r) => ({ seq: r.seq + 1, silent })),
    add: (key: SurveyKey) => {
      const next = [key, ...keysRef.current.filter((k) => k.id !== key.id)];
      demoStore.set(surveyStore, next);
      setKeys(next);
    },
    updateKey: (key: SurveyKey) => {
      const next = keysRef.current.map((k) => (k.id === key.id ? key : k));
      demoStore.set(surveyStore, next);
      setKeys(next);
    },
    removeKey: (id: string) => {
      const next = keysRef.current.filter((k) => k.id !== id);
      demoStore.set(surveyStore, next);
      setKeys(next);
      setSummaries((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    },
    pruneMissing: () => {
      if (!missingIds.length) return;
      const missingSet = new Set(missingIds);
      const next = keysRef.current.filter((k) => !missingSet.has(k.id));
      demoStore.set(surveyStore, next);
      setKeys(next);
      setMissingIds([]);
    },
  };
}

export function Surveys({ state }: { state: ReturnType<typeof useSurveys> }) {
  const [params, setParams] = useSearchParams();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [exporting, setExporting] = useState<SurveyKey | null>(null);
  const [closing, setClosing] = useState<SurveyKey | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SurveyKey | null>(null);
  const [viewing, setViewing] = useState<SurveyKey | null>(null);
  const [previewTarget, setPreviewTarget] = useState<SurveyKey | null>(null);
  const [previewViewport, setPreviewViewport] = useState<'pc' | 'mobile'>('pc');
  const [copying, setCopying] = useState('');
  const [analysis, setAnalysis] = useState<Record<string, SurveyAnalysis>>({});
  const [analyzingId, setAnalyzingId] = useState('');
  const [justPublished, setJustPublished] = useState<{ key: SurveyKey; isDraft?: boolean } | null>(null);

  const editId = params.get('edit') ?? '';
  const editKey = editId ? state.keys.find((k) => k.id === editId) : undefined;
  const editSurveyData: Survey | undefined = editKey
    ? state.summaries[editKey.id] ?? editKey.snapshot
    : undefined;

  const closeBuilder = () => setParams({ view: 'surveys' });
  const link = (s: SurveyKey) => `${window.location.origin}/survey/${s.id}`;

  async function copy(s: SurveyKey) {
    try {
      await navigator.clipboard.writeText(link(s));
      setNotice('배포용 응답 링크를 복사했어요. 타겟 유저에게 공유해 보세요.');
    } catch {
      setCopying(link(s));
    }
  }

  async function toggle(s: SurveyKey, active: boolean) {
    setBusy(s.id);
    setError('');
    try {
      const updated = await api<Survey>(`${base}/manage/${s.id}`, {
        method: 'PATCH',
        headers: auth(s),
        body: JSON.stringify({ active, isDraft: false }),
      });
      state.updateKey({ ...s, title: updated.title, snapshot: toSurveySnapshot(updated) });
      setClosing(null);
      state.reload();
      setNotice(active ? '설문을 공개하고 응답 접수를 시작했어요.' : '응답 접수를 종료했어요.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy('');
    }
  }

  async function duplicateSurvey(k: SurveyKey) {
    const source = state.summaries[k.id] ?? k.snapshot;
    if (!source) {
      setError('복제할 설문 데이터를 불러온 뒤 다시 시도해 주세요.');
      return;
    }
    setBusy(k.id);
    setError('');
    try {
      const created = await api<{ id: string; key: string; title: string; survey: Survey }>(`${base}/surveys`, {
        method: 'POST',
        body: JSON.stringify({
          title: `${source.title} (복사본)`.slice(0, 120),
          description: source.description ?? '',
          targetAudience: source.targetAudience ?? '',
          surveyPeriod: source.surveyPeriod ?? '',
          intro: source.intro,
          outro: source.outro ?? '',
          questions: source.questions.map((q) => ({
            id: makeId('q'),
            label: q.label,
            type: q.type,
            required: q.required,
            options: [...q.options],
          })),
          isDraft: true,
          active: false,
          preventDuplicate: Boolean(source.preventDuplicate),
        }),
      });
      const newKey: SurveyKey = {
        id: created.id,
        key: created.key,
        title: created.title,
        snapshot: toSurveySnapshot(created.survey),
      };
      state.add(newKey);
      state.reload(true);
      setNotice(`"${created.title}" 초안으로 복제했어요. 편집 버튼으로 수정 후 배포할 수 있어요.`);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy('');
    }
  }

  async function deleteSurveyItem(k: SurveyKey) {
    setBusy(k.id);
    setError('');
    try {
      try {
        await api(`${base}/manage/${k.id}`, {
          method: 'DELETE',
          headers: auth(k),
        });
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) {
          throw err;
        }
      }
      state.removeKey(k.id);
      if (justPublished?.key.id === k.id) setJustPublished(null);
      if (viewing?.id === k.id) setViewing(null);
      if (previewTarget?.id === k.id) setPreviewTarget(null);
      setDeleteTarget(null);
      setNotice(`"${k.title}" 설문을 삭제했어요.`);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy('');
    }
  }

  async function exportCsv(s: SurveyKey, page?: number) {
    setBusy(s.id);
    setError('');
    try {
      const query = page ? `page=${page}` : 'all=1';
      const r = await fetch(`${base}/manage/${s.id}/answers.csv?${query}`, { headers: auth(s) });
      if (!r.ok) throw new Error('응답을 내보낼 수 없어요. 다시 시도해 주세요.');
      saveBlob(await r.blob(), `설문응답원문-${s.id}${page ? `-${page}` : ''}.csv`);
      setExporting(null);
      setNotice('수집된 설문 응답 원문을 CSV로 내보냈어요.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy('');
    }
  }

  async function analyzeResults(s: SurveyKey) {
    setAnalyzingId(s.id);
    setError('');
    try {
      const result = await api<SurveyAnalysis>(`${base}/manage/${s.id}/analyze`, {
        method: 'POST',
        headers: auth(s),
      });
      setAnalysis((prev) => ({ ...prev, [s.id]: result }));
    } catch (e) {
      setError(message(e));
    } finally {
      setAnalyzingId('');
    }
  }

  if (params.has('new') || (editId && editKey && editSurveyData)) {
    return (
      <SurveyBuilder
        key={editKey ? `edit:${editKey.id}` : `new:${params.get('template') ?? ''}`}
        initialTemplate={params.get('template')}
        editKey={editKey}
        initialSurvey={editSurveyData}
        state={state}
        cancel={closeBuilder}
        saved={(savedKey, meta) => {
          if (editKey) {
            state.updateKey(savedKey);
          } else {
            state.add(savedKey);
          }
          state.reload(true);
          setJustPublished({ key: savedKey, isDraft: meta.isDraft });
          if (meta.exitToList) {
            closeBuilder();
            setNotice(
              meta.isDraft
                ? `"${savedKey.title}" 설문을 임시 저장했어요.`
                : `"${savedKey.title}" 설문이 배포되어 응답을 받을 수 있어요.`,
            );
          }
        }}
      />
    );
  }

  if (editId && !editKey) {
    return (
      <div className="grid gap-4">
        <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-3 text-[15px] text-[#9f1d45]" role="alert">
          편집할 설문을 찾을 수 없어요.
        </p>
        <button type="button" onClick={closeBuilder} className={`${saasUi.btnSecondary} w-fit`}>
          설문 목록으로 돌아가기
        </button>
      </div>
    );
  }

  const activeSummary = viewing ? state.summaries[viewing.id] : undefined;
  const activePreviewSurvey = previewTarget
    ? state.summaries[previewTarget.id] ?? previewTarget.snapshot
    : undefined;

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className={saasUi.pageTitle}>설문조사 · 제작 및 배포 관리</h1>
          <p className={saasUi.pageSubtitle}>
            기본정보 입력부터 8가지 문항 편집, 미리보기, 임시저장·배포, 응답 결과 확인까지 한 흐름으로 관리해요.
          </p>
        </div>
        <Link to="/?view=surveys&new=1" className={saasUi.btnPrimary}>
          <Plus size={18} aria-hidden="true" /> 설문 만들기
        </Link>
      </div>

      {justPublished && (
        <section
          className={`grid gap-3.5 rounded-2xl border p-5 ${
            justPublished.isDraft ? 'border-[#dcd8e8] bg-[#f8f7fc]' : 'border-[#b7e2d1] bg-[#edf9f4]'
          }`}
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p
                className={`flex items-center gap-1.5 text-[14px] font-bold ${
                  justPublished.isDraft ? 'text-[#4125cc]' : 'text-[#14674d]'
                }`}
              >
                <CircleCheck size={17} aria-hidden="true" />
                {justPublished.isDraft ? '설문 임시 저장 완료 (비공개)' : '설문 배포 및 응답 받기 시작됨'}
              </p>
              <h2 className="mt-1 text-[18px] font-bold text-[#17162b]">{justPublished.key.title}</h2>
              {!justPublished.isDraft && (
                <p className="mt-1 break-all font-mono text-[14px] text-[#3b5249]">{link(justPublished.key)}</p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setJustPublished(null)}
              className="text-[14px] font-semibold text-[#565570] hover:underline"
            >
              닫기
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link to={`/?view=surveys&edit=${justPublished.key.id}`} className={saasUi.btnCompactSecondary}>
              <Pencil size={15} aria-hidden="true" /> 설문 편집
            </Link>
            {!justPublished.isDraft && (
              <>
                <button
                  type="button"
                  onClick={() => void copy(justPublished.key)}
                  className="inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#14674d] px-4 text-[14px] font-semibold text-white transition-colors hover:bg-[#0f523d]"
                >
                  <Link2 size={15} aria-hidden="true" /> 응답 링크 복사
                </button>
                <a
                  href={`/survey/${justPublished.key.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[#b7e2d1] bg-white px-3.5 text-[14px] font-semibold text-[#14674d] transition-colors hover:bg-[#f6fcf9]"
                >
                  응답 화면 바로 열기 <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              </>
            )}
            <Link to={`/?view=analytics&surveyId=${justPublished.key.id}`} className={saasUi.btnCompactSecondary}>
              <BarChart3 size={15} aria-hidden="true" /> D3 분석 대시보드
            </Link>
          </div>
        </section>
      )}

      {notice && !justPublished && (
        <p className="rounded-xl border border-[#dfd7fb] bg-[#efeaff] px-4 py-2.5 text-[15px] font-medium text-[#4125cc]" role="status">
          {notice}
        </p>
      )}
      {error && !closing && !exporting && !deleteTarget && (
        <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
          {error}
        </p>
      )}
      {state.error && (
        <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
          일부 설문 상태를 읽을 수 없어요. 응답 새로고침을 눌러 주세요.
        </p>
      )}
      {state.missingIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-2.5 text-[15px] text-[#9f1d45]">
          <span>이전에 기록된 설문 {state.missingIds.length}건을 서버에서 찾을 수 없어요.</span>
          <button
            type="button"
            onClick={state.pruneMissing}
            className="shrink-0 font-bold underline hover:no-underline"
          >
            목록에서 정리하기
          </button>
        </div>
      )}

      <p className="rounded-2xl border border-[#dfd7fb] bg-[#f8f6ff] px-4.5 py-3.5 text-[15px] text-[#4125cc]">
        설문 초안을 저장하고 언제든 수정·미리보기·복제·배포할 수 있어요. 수집된 응답은 실시간 요약과 D3 분석 대시보드, CSV/PDF로 바로 확인됩니다.
      </p>

      <section className={`overflow-hidden ${saasUi.card}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
          <div>
            <h2 className={saasUi.sectionTitle}>내 설문 {state.keys.length}개</h2>
            <p className="mt-0.5 text-[14px] text-[#565570]">
              생성한 설문의 문항과 기본정보를 편집하거나 미리보기·복제·배포 상태를 관리할 수 있어요.
            </p>
          </div>
          {state.keys.length > 0 && (
            <button
              type="button"
              disabled={state.loading}
              onClick={() => state.reload()}
              className={saasUi.btnCompactSecondary}
            >
              <RefreshCw size={15} aria-hidden="true" /> 응답 새로고침
            </button>
          )}
        </div>

        {!state.keys.length && (
          <div className="grid justify-items-center gap-2.5 border-t border-[#e6e3f0] px-5 py-12 text-center">
            <span className="grid size-12 place-items-center rounded-xl bg-[#efeaff] text-[#4c2ee6]">
              <ClipboardList size={24} aria-hidden="true" />
            </span>
            <h3 className="mt-1 text-[18px] font-bold text-[#17162b]">아직 만든 설문이 없어요</h3>
            <p className="max-w-md text-[15px] text-[#565570]">
              설문 만들기 버튼을 눌러 직접 문항을 구성하거나 AI 초안으로 빠르게 설문을 시작해 보세요.
            </p>
            <Link to="/?view=surveys&new=1" className={`mt-2 ${saasUi.btnPrimary}`}>
              <Plus size={16} aria-hidden="true" /> 첫 설문 만들기
            </Link>
          </div>
        )}

        <div className="divide-y divide-[#e6e3f0] border-t border-[#e6e3f0]">
          {state.keys.map((k) => {
            const s = state.summaries[k.id];
            const metaSource = s ?? k.snapshot;
            const statusLabel = s
              ? s.isDraft
                ? '임시저장 (미배포)'
                : s.active
                ? '응답 접수 중'
                : '접수 종료'
              : metaSource?.isDraft
              ? '임시저장'
              : '불러오는 중';
            const statusColor = s
              ? s.isDraft
                ? 'text-[#8b4d17]'
                : s.active
                ? 'text-[#14674d]'
                : 'text-[#565570]'
              : 'text-[#565570]';

            return (
              <article key={k.id} className="grid gap-3 px-5 py-4.5 sm:px-6 lg:flex lg:items-center lg:justify-between">
                <div className="min-w-0">
                  <h3 className="truncate text-[18px] font-bold text-[#17162b]">{s?.title ?? k.title}</h3>
                  {metaSource ? (
                    <div className="mt-1 grid gap-1">
                      <p className="tnum flex flex-wrap items-center gap-2 text-[14px] text-[#565570]">
                        <span className={`font-semibold ${statusColor}`}>{statusLabel}</span>
                        <span aria-hidden="true">·</span>
                        <span>{metaSource.questions.length}문항</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#17162b]">응답 {s?.count ?? 0}건</span>
                        {metaSource.targetAudience && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>대상: {metaSource.targetAudience}</span>
                          </>
                        )}
                        {metaSource.surveyPeriod && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>기간: {metaSource.surveyPeriod}</span>
                          </>
                        )}
                      </p>
                      {metaSource.description && (
                        <p className="line-clamp-1 text-[13px] text-[#565570]">{metaSource.description}</p>
                      )}
                    </div>
                  ) : (
                    <p className="mt-1 text-[14px] text-[#565570]">
                      {state.loading ? '불러오는 중…' : '설문 상태를 불러올 수 없어요.'}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Link to={`/?view=surveys&edit=${k.id}`} className={saasUi.btnCompactSecondary}>
                    <Pencil size={15} aria-hidden="true" /> 편집
                  </Link>
                  <button
                    type="button"
                    disabled={!metaSource}
                    onClick={() => setPreviewTarget(k)}
                    className={saasUi.btnCompactSecondary}
                  >
                    <Eye size={15} aria-hidden="true" /> 미리보기
                  </button>
                  <button
                    type="button"
                    disabled={busy === k.id || !metaSource}
                    onClick={() => void duplicateSurvey(k)}
                    className={saasUi.btnCompactSecondary}
                  >
                    <Copy size={15} aria-hidden="true" /> 복제
                  </button>
                  <Link to={`/?view=analytics&surveyId=${k.id}`} className={saasUi.btnCompactSoft}>
                    <BarChart3 size={15} aria-hidden="true" /> D3 분석 ({s?.count ?? 0})
                  </Link>
                  <button
                    type="button"
                    disabled={!s}
                    onClick={() => setViewing(k)}
                    className={saasUi.btnCompactSecondary}
                  >
                    요약 보기
                  </button>
                  {(!s?.isDraft && metaSource && !metaSource.isDraft) && (
                    <>
                      <a
                        href={`/survey/${k.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className={saasUi.btnCompactSecondary}
                      >
                        응답 화면 <ArrowUpRight size={15} aria-hidden="true" />
                      </a>
                      <button
                        type="button"
                        onClick={() => void copy(k)}
                        className={saasUi.btnCompactSoft}
                      >
                        <Link2 size={15} aria-hidden="true" /> 링크 복사
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={!s || s.count === 0 || busy === k.id}
                    onClick={() => void exportCsv(k)}
                    className={saasUi.btnCompactSecondary}
                  >
                    <Download size={15} aria-hidden="true" /> CSV
                  </button>
                  {s && (
                    <button
                      type="button"
                      disabled={busy === k.id}
                      onClick={() => (s.active && !s.isDraft ? setClosing(k) : void toggle(k, true))}
                      className={s.isDraft ? saasUi.btnCompactPrimary : saasUi.btnCompactSecondary}
                    >
                      {s.isDraft ? '배포 시작' : s.active ? '접수 종료' : '접수 재개'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy === k.id}
                    onClick={() => setDeleteTarget(k)}
                    aria-label={`${k.title} 삭제`}
                    className="inline-flex min-h-9.5 items-center justify-center rounded-xl border border-[#f2ccd7] bg-white px-3 text-[14px] font-semibold text-[#9f1d45] transition-colors hover:bg-[#fff5f7] disabled:opacity-45"
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {previewTarget && activePreviewSurvey && (
        <Modal
          title={`설문 미리보기 · ${activePreviewSurvey.title}`}
          close={() => setPreviewTarget(null)}
          wide
        >
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e6e3f0] bg-[#f8f7fc] px-4 py-2.5">
              <p className="text-[14px] text-[#565570]">
                응답자에게 보이는 실제 화면과 동일한 문항 구조로 테스트합니다. 미리보기 제출은 저장되지 않아요.
              </p>
              <div className="flex items-center gap-1 rounded-xl border border-[#dcd8e8] bg-white p-1">
                <button
                  type="button"
                  onClick={() => setPreviewViewport('pc')}
                  className={`inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 text-[13px] font-semibold ${
                    previewViewport === 'pc' ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
                  }`}
                >
                  <Monitor size={14} aria-hidden="true" /> PC
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewViewport('mobile')}
                  className={`inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 text-[13px] font-semibold ${
                    previewViewport === 'mobile' ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
                  }`}
                >
                  <Smartphone size={14} aria-hidden="true" /> 모바일
                </button>
              </div>
            </div>

            <div
              className={
                previewViewport === 'mobile'
                  ? 'mx-auto w-full max-w-[390px] rounded-[28px] border-4 border-[#17162b]/15 bg-[#f6f6fb] p-3 shadow-inner'
                  : ''
              }
            >
              <SurveyRunner survey={activePreviewSurvey} mode="preview" />
            </div>
          </div>
        </Modal>
      )}

      {viewing && activeSummary && (
        <Modal title={`설문 결과 · ${activeSummary.title}`} close={() => setViewing(null)} wide>
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#dfd7fb] bg-[#f8f6ff] px-4 py-3.5">
              <div className="tnum text-[15px] text-[#17162b]">
                총 수집 응답 <b className="font-bold text-[#4c2ee6]">{activeSummary.count}건</b> ·{' '}
                {activeSummary.isDraft ? '임시저장' : activeSummary.active ? '현재 접수 중' : '접수 종료됨'}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  to={`/?view=analytics&surveyId=${viewing.id}`}
                  onClick={() => setViewing(null)}
                  className={saasUi.btnCompactSoft}
                >
                  <BarChart3 size={15} aria-hidden="true" /> D3 시각화 대시보드
                </Link>
                <button
                  type="button"
                  disabled={activeSummary.count === 0 || analyzingId === viewing.id}
                  onClick={() => void analyzeResults(viewing)}
                  className={saasUi.btnCompactPrimary}
                >
                  <Sparkles size={15} aria-hidden="true" />
                  {analyzingId === viewing.id ? '응답 데이터 분석 중…' : 'AI 응답 분석 요약'}
                </button>
                <button
                  type="button"
                  disabled={activeSummary.count === 0 || busy === viewing.id}
                  onClick={() => void exportCsv(viewing)}
                  className={saasUi.btnCompactSecondary}
                >
                  <Download size={15} aria-hidden="true" /> 응답 원문 CSV
                </button>
              </div>
            </div>

            {analysis[viewing.id] && (
              <section className="grid gap-3.5 rounded-xl border border-[#dfd7fb] bg-[#f8f6ff] p-4.5 text-[15px]">
                <h3 className="flex items-center gap-1.5 text-[16px] font-bold text-[#4125cc]">
                  <Sparkles size={16} aria-hidden="true" /> AI 수집 데이터 요약 리포트
                </h3>
                <p className="leading-relaxed text-[#17162b]">{analysis[viewing.id].overview}</p>
                <div className="grid gap-3.5 sm:grid-cols-2">
                  <div>
                    <b className="text-[14px] text-[#4125cc]">핵심 발견 사항</b>
                    <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[#17162b]">
                      {analysis[viewing.id].keyFindings.map((f, idx) => (
                        <li key={idx}>{f}</li>
                      ))}
                    </ul>
                  </div>
                  <div>
                    <b className="text-[14px] text-[#4125cc]">타겟 유저 신호</b>
                    <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[#17162b]">
                      {analysis[viewing.id].segmentSignals.map((f, idx) => (
                        <li key={idx}>{f}</li>
                      ))}
                    </ul>
                  </div>
                </div>
                <div>
                  <b className="text-[14px] text-[#4125cc]">다음 실행 제안</b>
                  <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[#17162b]">
                    {analysis[viewing.id].recommendations.map((f, idx) => (
                      <li key={idx}>{f}</li>
                    ))}
                  </ul>
                </div>
              </section>
            )}

            <SurveyResultSummaryCards summary={activeSummary} onCopyLink={() => void copy(viewing)} />
          </div>
        </Modal>
      )}

      {closing && (
        <Modal
          title="응답 접수를 종료할까요?"
          close={() => {
            if (!busy) setClosing(null);
          }}
        >
          <p className="text-[15px] text-[#565570]">이 링크로 새 응답을 받지 않아요. 기존 응답은 CSV와 분석 화면에서 확인할 수 있어요.</p>
          {error && (
            <p className="mt-2 rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-3.5 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              disabled={!!busy}
              onClick={() => setClosing(null)}
              className={saasUi.btnSecondary}
            >
              취소
            </button>
            <button
              type="button"
              disabled={!!busy}
              onClick={() => void toggle(closing, false)}
              className={saasUi.btnPrimary}
            >
              {busy ? '저장 중…' : '접수 종료'}
            </button>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          title="설문을 삭제할까요?"
          close={() => {
            if (!busy) setDeleteTarget(null);
          }}
        >
          <p className="text-[15px] text-[#565570]">
            <b className="font-bold text-[#17162b]">&quot;{deleteTarget.title}&quot;</b> 설문과 수집된 응답이 영구적으로 삭제됩니다.
          </p>
          {error && (
            <p className="mt-2 rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-3.5 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              disabled={!!busy}
              onClick={() => setDeleteTarget(null)}
              className={saasUi.btnSecondary}
            >
              취소
            </button>
            <button
              type="button"
              disabled={!!busy}
              onClick={() => void deleteSurveyItem(deleteTarget)}
              className={saasUi.btnDanger}
            >
              {busy ? '삭제 중…' : '설문 삭제'}
            </button>
          </div>
        </Modal>
      )}

      {copying && (
        <Modal title="응답 링크 복사" close={() => setCopying('')}>
          <label className={saasUi.labelText}>
            이 주소를 복사해 타겟 유저에게 전달해 주세요.
            <input
              name="survey-link"
              readOnly
              value={copying}
              onFocus={(e) => e.currentTarget.select()}
              className={`${saasUi.input} font-mono text-[14px]`}
            />
          </label>
        </Modal>
      )}

      {exporting && state.summaries[exporting.id] && (
        <Modal
          title="응답 CSV 내보내기"
          close={() => {
            if (!busy) setExporting(null);
          }}
        >
          <form
            className="grid gap-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              void exportCsv(exporting, Number(new FormData(e.currentTarget).get('page')));
            }}
          >
            <label className={saasUi.labelText}>
              500건 단위 파일 번호
              <input
                name="page"
                type="number"
                min="1"
                max={Math.ceil(state.summaries[exporting.id].count / 500)}
                required
                defaultValue="1"
                className={saasUi.input}
              />
            </label>
            {error && (
              <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-3.5 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
                {error}
              </p>
            )}
            <button type="submit" disabled={!!busy} className={`${saasUi.btnPrimary} w-fit`}>
              파일 내려받기
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Shared Per-Question Real Results Summary Cards                      */
/* ------------------------------------------------------------------ */
function SurveyResultSummaryCards({
  summary,
  onCopyLink,
}: {
  summary: SurveySummary;
  onCopyLink?: () => void;
}) {
  const distributions = useMemo(
    () => computeQuestionDistributions(summary.questions, summary.responses),
    [summary],
  );

  if (summary.count === 0) {
    return (
      <div className="grid justify-items-center gap-2 rounded-xl border border-dashed border-[#dcd8e8] py-8 text-center">
        <p className="text-[16px] font-semibold text-[#17162b]">아직 수집된 응답이 없어요</p>
        <p className="text-[14px] text-[#565570]">
          {summary.isDraft
            ? '먼저 4단계에서 설문을 배포(공개)한 뒤 응답 링크를 공유해 보세요.'
            : '응답 링크를 복사해 타겟 유저에게 전달하거나, 응답 화면에서 직접 테스트해 보세요.'}
        </p>
        {!summary.isDraft && (
          <div className="mt-2 flex flex-wrap gap-2">
            {onCopyLink && (
              <button type="button" onClick={onCopyLink} className={saasUi.btnCompactPrimary}>
                <Link2 size={15} aria-hidden="true" /> 응답 링크 복사
              </button>
            )}
            <a href={`/survey/${summary.id}`} target="_blank" rel="noreferrer" className={saasUi.btnCompactSecondary}>
              응답 화면 열기 <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      {distributions.map((dist) => {
        if (isScaleQuestionType(dist.type)) {
          const scaleMax = dist.scaleMax ?? getScaleMax(dist.type);
          return (
            <div key={dist.questionIndex} className="grid gap-2.5 rounded-xl border border-[#e6e3f0] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <b className="text-[16px] text-[#17162b]">
                  {dist.questionIndex + 1}. {dist.label}
                </b>
                <span className="tnum font-mono text-[14px] font-semibold text-[#4125cc]">
                  {types[dist.type]} · 평균 {(dist.averageScore ?? 0).toFixed(2)} / {scaleMax}.0 ({dist.answeredCount}명)
                </span>
              </div>
              <div className="grid gap-2">
                {dist.buckets.map((b) => (
                  <div key={b.label} className="grid grid-cols-[3.5rem_1fr_5rem] items-center gap-2 text-[14px]">
                    <span className="tnum text-[#565570]">{b.label}</span>
                    <progress className="meter-progress" value={b.pct} max={100} />
                    <span className="tnum text-right text-[#17162b]">
                      {b.count}명 ({b.pct}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        }

        if (isOptionQuestionType(dist.type)) {
          return (
            <div key={dist.questionIndex} className="grid gap-2.5 rounded-xl border border-[#e6e3f0] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <b className="text-[16px] text-[#17162b]">
                  {dist.questionIndex + 1}. {dist.label}
                </b>
                <span className="tnum text-[14px] text-[#565570]">
                  {types[dist.type]} · {dist.answeredCount}건 응답
                </span>
              </div>
              <div className="grid gap-2">
                {dist.buckets.map((b) => (
                  <div key={b.label} className="grid gap-1 text-[14px]">
                    <div className="flex justify-between gap-2">
                      <span className="font-medium text-[#17162b]">{b.label}</span>
                      <span className="tnum text-[#565570]">
                        {b.count}명 ({b.pct}%)
                      </span>
                    </div>
                    <progress className="meter-progress meter-alt" value={b.pct} max={100} />
                  </div>
                ))}
              </div>
            </div>
          );
        }

        const samples = dist.textSamples ?? [];
        return (
          <div key={dist.questionIndex} className="grid gap-2.5 rounded-xl border border-[#e6e3f0] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <b className="text-[16px] text-[#17162b]">
                {dist.questionIndex + 1}. {dist.label}
              </b>
              <span className="tnum text-[14px] text-[#565570]">
                {types[dist.type]} · {dist.answeredCount}건 응답
              </span>
            </div>
            {samples.length ? (
              <ul className="grid max-h-48 gap-1.5 overflow-y-auto">
                {samples.map((ans, aIdx) => (
                  <li key={aIdx} className="rounded-lg bg-[#f8f7fc] px-3.5 py-2.5 text-[15px] text-[#17162b]">
                    {ans}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[14px] text-[#565570]">작성된 응답이 없어요.</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 5-Step Survey Builder                                              */
/* ------------------------------------------------------------------ */
const blank: Question[] = [{ id: 'q_init_1', label: '', type: 'choice', required: true, options: ['매우 그렇다', '보통이다', '그렇지 않다'] }];

const templates = [
  {
    id: 'screening',
    name: '인터뷰 사전 스크리닝',
    items: [
      {
        label: '최근 한 달 내 이 문제를 겪은 적이 있나요?',
        type: 'choice',
        required: true,
        options: ['있어요', '없어요'],
      },
      { label: '현재 이 문제를 어떻게 해결하시나요?', type: 'text', required: true, options: [] },
    ],
  },
  {
    id: 'academic',
    name: '연구용 만족도',
    items: [
      { label: '이 서비스는 사용하기 쉬웠다.', type: 'scale', required: true, options: [] },
      { label: '전반적인 서비스 만족도를 평가해 주세요.', type: 'satisfaction', required: true, options: [] },
      { label: '이용 경험에 대해 덧붙이고 싶은 의견이 있나요?', type: 'text', required: false, options: [] },
    ],
  },
  { id: 'webtoon', name: `${webtoonTopic}`, items: webtoonSurvey },
  ...researchTemplates.map((t) => ({
    id: `preset:${t.id}`,
    name: `${t.title} (${t.category})`,
    items: t.survey,
  })),
] satisfies { id: string; name: string; items: Question[] }[];

interface BuilderDraftStorage {
  step: 1 | 2 | 3 | 4 | 5;
  title: string;
  description: string;
  targetAudience: string;
  surveyPeriod: string;
  intro: string;
  outro: string;
  preventDuplicate: boolean;
  questions: Array<Question & { id: string }>;
  aiPurpose: string;
  aiAudience: string;
  aiCoreContent: string;
  aiQuestionCount: number;
}

const BUILDER_STEPS: Array<{ step: 1 | 2 | 3 | 4 | 5; label: string; short: string }> = [
  { step: 1, label: '1. 기본정보', short: '기본정보' },
  { step: 2, label: '2. 질문 작성', short: '질문 작성' },
  { step: 3, label: '3. 미리보기', short: '미리보기' },
  { step: 4, label: '4. 저장·배포', short: '저장·배포' },
  { step: 5, label: '5. 응답 결과', short: '응답 결과' },
];

function SurveyBuilder({
  initialTemplate,
  editKey,
  initialSurvey,
  state,
  cancel,
  saved,
}: {
  initialTemplate: string | null;
  editKey?: SurveyKey;
  initialSurvey?: Survey;
  state: ReturnType<typeof useSurveys>;
  cancel: () => void;
  saved: (s: SurveyKey, meta: { isDraft: boolean; exitToList: boolean }) => void;
}) {
  const generated = demoStore.get<QuestionGuide | null>(questionGuideKey, null);
  const presetTemplate =
    initialTemplate && initialTemplate.startsWith('preset:')
      ? getResearchTemplateById(initialTemplate.slice('preset:'.length))
      : undefined;
  const customTemplates = readCustomTemplates();
  const available = [
    ...(generated ? [{ id: 'generated', name: '리서치 가이드에서 생성한 문항', items: generated.survey }] : []),
    ...customTemplates.map((t) => ({
      id: `preset:${t.id}`,
      name: `AI 맞춤 · ${t.title}`,
      items: t.survey,
    })),
    ...templates,
  ];

  const isEditing = Boolean(editKey && initialSurvey);
  const storedDraft = useMemo(() => {
    if (isEditing || initialTemplate) return null;
    try {
      const raw = localStorage.getItem(surveyBuilderDraftKey);
      if (!raw) return null;
      return JSON.parse(raw) as Partial<BuilderDraftStorage>;
    } catch {
      return null;
    }
  }, [isEditing, initialTemplate]);

  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(() => (storedDraft?.step as 1 | 2 | 3 | 4 | 5) || 1);
  const [savedSurveyKey, setSavedSurveyKey] = useState<SurveyKey | null>(() => editKey ?? null);

  const [title, setTitle] = useState(() => {
    if (initialSurvey) return initialSurvey.title;
    if (storedDraft?.title) return storedDraft.title;
    if (presetTemplate) return presetTemplate.surveyTitle;
    if (initialTemplate === 'generated' && generated) return `${generated.item.slice(0, 36)} · 고객검증 설문`;
    if (initialTemplate === 'webtoon') return '일상을 웹툰으로 · 고객검증 설문';
    return '';
  });
  const [description, setDescription] = useState(() =>
    initialSurvey?.description ?? storedDraft?.description ?? (presetTemplate?.situation || ''),
  );
  const [targetAudience, setTargetAudience] = useState(() =>
    initialSurvey?.targetAudience ?? storedDraft?.targetAudience ?? (presetTemplate?.customerArchetype || ''),
  );
  const [surveyPeriod, setSurveyPeriod] = useState(() =>
    initialSurvey?.surveyPeriod ?? storedDraft?.surveyPeriod ?? '',
  );
  const [intro, setIntro] = useState(() =>
    initialSurvey?.intro ?? storedDraft?.intro ?? (presetTemplate ? presetTemplate.surveyIntro : DEFAULT_SURVEY_INTRO),
  );
  const [outro, setOutro] = useState(() =>
    initialSurvey?.outro ?? storedDraft?.outro ?? DEFAULT_SURVEY_OUTRO,
  );
  const [preventDuplicate, setPreventDuplicate] = useState(() =>
    Boolean(initialSurvey?.preventDuplicate ?? storedDraft?.preventDuplicate ?? false),
  );
  const [publishActive, setPublishActive] = useState(() =>
    initialSurvey ? !initialSurvey.isDraft && initialSurvey.active : true,
  );

  const [questions, setQuestions] = useState<Array<Question & { id: string }>>(() => {
    if (initialSurvey?.questions?.length) return withStableIds(initialSurvey.questions);
    if (storedDraft?.questions?.length) return withStableIds(storedDraft.questions);
    const seed = presetTemplate?.survey ?? available.find((t) => t.id === initialTemplate)?.items ?? blank;
    return withStableIds(seed);
  });

  // AI Draft Generator inputs
  const [aiPurpose, setAiPurpose] = useState(
    () => storedDraft?.aiPurpose ?? generated?.item ?? '',
  );
  const [aiAudience, setAiAudience] = useState(() => storedDraft?.aiAudience ?? targetAudience ?? '');
  const [aiCoreContent, setAiCoreContent] = useState(
    () => storedDraft?.aiCoreContent ?? '핵심 불편사항, 현재 대안 만족도, 지불 의향 검증',
  );
  const [aiQuestionCount, setAiQuestionCount] = useState(() => storedDraft?.aiQuestionCount ?? 6);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNotice, setAiNotice] = useState(() =>
    presetTemplate
      ? `"${presetTemplate.title}" 템플릿을 불러왔어요. 기본정보와 문항을 자유롭게 수정해 보세요.`
      : '',
  );
  const [aiError, setAiError] = useState('');

  const [previewViewport, setPreviewViewport] = useState<'pc' | 'mobile'>('pc');
  const [error, setError] = useState('');
  const [saveNotice, setSaveNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  // Persist unsaved new-survey draft automatically so refreshing or changing steps keeps inputs
  useEffect(() => {
    if (isEditing || savedSurveyKey) return;
    try {
      const payload: BuilderDraftStorage = {
        step,
        title,
        description,
        targetAudience,
        surveyPeriod,
        intro,
        outro,
        preventDuplicate,
        questions,
        aiPurpose,
        aiAudience,
        aiCoreContent,
        aiQuestionCount,
      };
      localStorage.setItem(surveyBuilderDraftKey, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }, [
    isEditing,
    savedSurveyKey,
    step,
    title,
    description,
    targetAudience,
    surveyPeriod,
    intro,
    outro,
    preventDuplicate,
    questions,
    aiPurpose,
    aiAudience,
    aiCoreContent,
    aiQuestionCount,
  ]);

  function clearLocalDraft() {
    try {
      localStorage.removeItem(surveyBuilderDraftKey);
    } catch {
      // Ignore
    }
  }

  function updateQuestion(id: string, patch: Partial<Question>) {
    setQuestions((old) =>
      old.map((q) => {
        if (q.id !== id) return q;
        const next: Question & { id: string } = { ...q, ...patch };
        if (patch.type && isOptionQuestionType(patch.type)) {
          const validOptions = (next.options ?? []).map((o) => o.trim()).filter(Boolean);
          if (validOptions.length < 2) {
            next.options =
              patch.type === 'ranking'
                ? ['빠른 처리 속도', '합리적인 가격', '쉬운 사용성']
                : ['매우 그렇다', '보통이다', '그렇지 않다'];
          }
        }
        return next;
      }),
    );
  }

  function updateOption(questionId: string, optIdx: number, value: string) {
    setQuestions((old) =>
      old.map((q) => {
        if (q.id !== questionId) return q;
        const nextOpts = [...q.options];
        nextOpts[optIdx] = value;
        return { ...q, options: nextOpts };
      }),
    );
  }

  function addOption(questionId: string) {
    setQuestions((old) =>
      old.map((q) => {
        if (q.id !== questionId || q.options.length >= 10) return q;
        return { ...q, options: [...q.options, `선택지 ${q.options.length + 1}`] };
      }),
    );
  }

  function removeOption(questionId: string, optIdx: number) {
    setQuestions((old) =>
      old.map((q) => {
        if (q.id !== questionId || q.options.length <= 2) return q;
        return { ...q, options: q.options.filter((_, idx) => idx !== optIdx) };
      }),
    );
  }

  function addQuestion(defaultType: QuestionType = 'choice') {
    if (questions.length >= 30) return;
    const defaultOptions = isOptionQuestionType(defaultType)
      ? defaultType === 'ranking'
        ? ['항목 1', '항목 2', '항목 3']
        : ['선택지 1', '선택지 2']
      : [];
    setQuestions((old) => [
      ...old,
      { id: makeId('q'), label: '', type: defaultType, required: true, options: defaultOptions },
    ]);
  }

  function cloneQuestion(idx: number) {
    if (questions.length >= 30) return;
    const target = questions[idx];
    if (!target) return;
    const copy: Question & { id: string } = {
      ...target,
      id: makeId('q'),
      label: target.label ? `${target.label} (복사)` : '',
      options: [...target.options],
    };
    setQuestions((old) => {
      const next = [...old];
      next.splice(idx + 1, 0, copy);
      return next;
    });
  }

  function moveQuestion(idx: number, direction: -1 | 1) {
    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= questions.length) return;
    setQuestions((old) => {
      const next = [...old];
      const [item] = next.splice(idx, 1);
      next.splice(targetIdx, 0, item);
      return next;
    });
  }

  function deleteQuestion(id: string) {
    if (questions.length <= 1) return;
    setQuestions((old) => old.filter((q) => q.id !== id));
  }

  function applyPresetTemplate(templateId: string) {
    const preset = getResearchTemplateById(templateId);
    if (preset) {
      setTitle(preset.surveyTitle);
      setDescription(preset.situation);
      setTargetAudience(preset.customerArchetype || '');
      setIntro(preset.surveyIntro);
      setQuestions(withStableIds(preset.survey));
      setError('');
      setAiError('');
      setAiNotice(`"${preset.title}" 템플릿 문항 ${preset.survey.length}개를 채웠어요.`);
      return;
    }
    const local = available.find((t) => t.id === templateId);
    if (local) {
      setTitle((prev) => prev.trim() || `${local.name} · 설문`);
      setIntro((prev) => prev.trim() || DEFAULT_SURVEY_INTRO);
      setQuestions(withStableIds(local.items));
      setError('');
      setAiError('');
      setAiNotice(`"${local.name}" 문항 ${local.items.length}개를 채웠어요.`);
    }
  }

  function sanitizeQuestionsForSubmit(rawList: Array<Question & { id: string }>): {
    ok: true;
    questions: Array<Question & { id: string }>;
  } | {
    ok: false;
    error: string;
  } {
    const nonEmpty = rawList.filter((q) => q.label.trim().length > 0);
    if (nonEmpty.length === 0) {
      return { ok: false, error: '최소 1개 이상의 설문 질문을 입력해 주세요.' };
    }
    const cleaned: Array<Question & { id: string }> = [];
    for (let idx = 0; idx < nonEmpty.length; idx++) {
      const q = nonEmpty[idx];
      const label = q.label.trim().slice(0, 220);
      if (isOptionQuestionType(q.type)) {
        const uniqueOpts = Array.from(new Set(q.options.map((o) => o.trim()).filter(Boolean))).slice(0, 10);
        if (uniqueOpts.length < 2) {
          return { ok: false, error: `${idx + 1}번 "${types[q.type]}" 문항은 선택 항목을 2개 이상 입력해 주세요.` };
        }
        cleaned.push({ id: q.id, label, type: q.type, required: q.required, options: uniqueOpts });
      } else {
        cleaned.push({ id: q.id, label, type: q.type, required: q.required, options: [] });
      }
    }
    return { ok: true, questions: cleaned };
  }

  async function generateSurveyDraft() {
    if (aiPurpose.trim().length < 3) {
      setAiError('AI 초안을 만들 조사 목적(또는 검증할 아이템)을 3자 이상 입력해 주세요.');
      return;
    }
    setAiBusy(true);
    setAiError('');
    setError('');
    setAiNotice('');
    try {
      const draft = await api<{
        title: string;
        description?: string;
        intro: string;
        outro?: string;
        questions: Question[];
      }>(`${base}/generate-survey`, {
        method: 'POST',
        body: JSON.stringify({
          item: aiPurpose.trim(),
          purpose: aiPurpose.trim(),
          audience: aiAudience.trim() || targetAudience.trim(),
          coreContent: aiCoreContent.trim(),
          questionCount: aiQuestionCount,
        }),
      });
      setTitle(draft.title || `${aiPurpose.trim().slice(0, 36)} · 고객 검증 설문`);
      if (draft.description) setDescription(draft.description);
      if (!targetAudience.trim() && aiAudience.trim()) setTargetAudience(aiAudience.trim());
      setIntro(draft.intro || DEFAULT_SURVEY_INTRO);
      if (draft.outro) setOutro(draft.outro);
      setQuestions(withStableIds(draft.questions));
      setAiNotice(`AI가 ${draft.questions.length}개 문항 초안을 생성했어요. 2단계에서 자유롭게 수정·삭제할 수 있습니다.`);
    } catch (err) {
      setAiError(
        `${message(err)} AI 생성 없이도 "2단계: 질문 작성"에서 직접 설문을 작성하실 수 있습니다.`,
      );
    } finally {
      setAiBusy(false);
    }
  }

  async function saveSurvey(options: { isDraft: boolean; exitToList?: boolean }) {
    setError('');
    setSaveNotice('');
    const finalTitle = title.trim();
    if (!finalTitle) {
      setError('설문 제목을 입력해 주세요. (1단계 기본정보)');
      setStep(1);
      return;
    }

    const validated = sanitizeQuestionsForSubmit(questions);
    if (!validated.ok) {
      setError(validated.error);
      setStep(2);
      return;
    }

    const payload = {
      title: finalTitle,
      description: description.trim(),
      targetAudience: targetAudience.trim(),
      surveyPeriod: surveyPeriod.trim(),
      intro: intro.trim() || DEFAULT_SURVEY_INTRO,
      outro: outro.trim() || DEFAULT_SURVEY_OUTRO,
      questions: validated.questions,
      isDraft: options.isDraft,
      active: options.isDraft ? false : publishActive,
      preventDuplicate,
    };

    setBusy(true);
    try {
      const targetKey = savedSurveyKey ?? editKey;
      if (targetKey) {
        const updated = await api<Survey>(`${base}/manage/${targetKey.id}`, {
          method: 'PUT',
          headers: auth(targetKey),
          body: JSON.stringify(payload),
        });
        const nextKey: SurveyKey = {
          id: targetKey.id,
          key: targetKey.key,
          title: updated.title,
          snapshot: toSurveySnapshot(updated),
        };
        setSavedSurveyKey(nextKey);
        if (!editKey) state.add(nextKey);
        else state.updateKey(nextKey);
        clearLocalDraft();
        setSaveNotice(
          options.isDraft
            ? '설문 초안을 저장했어요. 5단계나 설문 목록에서 언제든 이어서 수정할 수 있어요.'
            : '설문을 저장하고 배포 상태를 반영했어요!',
        );
        saved(nextKey, { isDraft: options.isDraft, exitToList: Boolean(options.exitToList) });
        if (!options.exitToList && !options.isDraft) {
          setStep(5);
        }
      } else {
        const created = await api<{ id: string; key: string; title: string; survey: Survey }>(`${base}/surveys`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const newKey: SurveyKey = {
          id: created.id,
          key: created.key,
          title: created.title,
          snapshot: toSurveySnapshot(created.survey),
        };
        setSavedSurveyKey(newKey);
        state.add(newKey);
        clearLocalDraft();
        setSaveNotice(
          options.isDraft
            ? '새 설문을 임시 저장했어요.'
            : '새 설문을 저장하고 배포 링크를 발급했어요!',
        );
        saved(newKey, { isDraft: options.isDraft, exitToList: Boolean(options.exitToList) });
        if (!options.exitToList && !options.isDraft) {
          setStep(5);
        }
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const previewSurvey: Survey = useMemo(() => {
    const validQuestions = questions
      .filter((q) => q.label.trim().length > 0)
      .map((q) => ({
        ...q,
        label: q.label.trim(),
        options: isOptionQuestionType(q.type)
          ? q.options.map((o) => o.trim()).filter(Boolean)
          : [],
      }));
    return {
      id: savedSurveyKey?.id ?? 'preview',
      title: title.trim() || '(제목 미입력 설문 미리보기)',
      description: description.trim(),
      targetAudience: targetAudience.trim(),
      surveyPeriod: surveyPeriod.trim(),
      intro: intro.trim() || DEFAULT_SURVEY_INTRO,
      outro: outro.trim() || DEFAULT_SURVEY_OUTRO,
      questions: validQuestions.length ? validQuestions : [{ id: 'preview_empty', label: '질문을 2단계에서 입력하면 여기에 표시됩니다.', type: 'short_text', required: false, options: [] }],
      active: true,
      isDraft: false,
      preventDuplicate,
    };
  }, [savedSurveyKey?.id, title, description, targetAudience, surveyPeriod, intro, outro, questions, preventDuplicate]);

  const inputClass = saasUi.input;
  const currentSummary = savedSurveyKey ? state.summaries[savedSurveyKey.id] : undefined;
  const hasBlankPlaceholderOnly = questions.length === 1 && !questions[0].label.trim();

  return (
    <div className="grid max-w-4xl gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className={saasUi.pageTitle}>
            {editKey ? '설문 편집 및 관리' : '설문 만들기 · 5단계 위자드'}
          </h1>
          <p className={saasUi.pageSubtitle}>
            기본정보 입력 → 8가지 유형 문항 작성 → 실시간 미리보기 → 저장·배포 → 응답 결과 확인까지 단계별로 진행하세요.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setConfirmCancel(true)}
          className={saasUi.btnCompactSecondary}
        >
          <ArrowLeft size={15} aria-hidden="true" /> 설문 목록으로
        </button>
      </div>

      {/* 5-Step Progress Navigation */}
      <nav aria-label="설문 작성 단계" className={`${saasUi.card} p-2.5`}>
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {BUILDER_STEPS.map((item) => {
            const active = step === item.step;
            return (
              <li key={item.step}>
                <button
                  type="button"
                  onClick={() => {
                    setError('');
                    setStep(item.step);
                  }}
                  className={`flex min-h-11 w-full items-center justify-center rounded-xl border px-3 text-[14px] font-bold transition-colors ${
                    active
                      ? 'border-[#4c2ee6] bg-[#4c2ee6] text-white shadow-sm'
                      : 'border-[#e6e3f0] bg-[#f8f7fc] text-[#44435c] hover:border-[#cfc1f3] hover:text-[#17162b]'
                  }`}
                >
                  <span className="hidden sm:inline">{item.label}</span>
                  <span className="sm:hidden">{item.step}. {item.short}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {error && (
        <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
          {error}
        </p>
      )}
      {saveNotice && (
        <p className="rounded-xl border border-[#b7e2d1] bg-[#edf9f4] px-4 py-2.5 text-[15px] font-medium text-[#14674d]" role="status">
          {saveNotice}
        </p>
      )}

      {/* STEP 1: 기본정보 + AI 설문 초안 생성 */}
      {step === 1 && (
        <div className="grid gap-5">
          <section className={`grid gap-4 ${saasUi.cardSoft} p-5 sm:p-6`}>
            <div className="flex items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#efeaff] text-[#4c2ee6]">
                <Sparkles size={20} aria-hidden="true" />
              </span>
              <div>
                <h2 className={saasUi.sectionTitle}>AI 설문 초안 생성 (선택)</h2>
                <p className="mt-0.5 text-[14px] text-[#565570]">
                  조사 목적·대상·핵심 내용을 적고 초안을 생성하면 기본정보와 문항이 자동으로 채워집니다. AI를 쓰지 않고 아래에서 수동 작성도 가능합니다.
                </p>
              </div>
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className={`${saasUi.labelText} sm:col-span-2`}>
                조사 목적 / 검증할 아이템
                <input
                  value={aiPurpose}
                  onChange={(e) => setAiPurpose(e.target.value)}
                  disabled={aiBusy || busy}
                  placeholder="예: 프리랜서 디자이너를 위한 견적·정산 자동화 서비스 수요 및 불편사항 조사"
                  className={inputClass}
                />
              </label>
              <label className={saasUi.labelText}>
                조사 대상
                <input
                  value={aiAudience}
                  onChange={(e) => setAiAudience(e.target.value)}
                  disabled={aiBusy || busy}
                  placeholder="예: 1~3년 차 프리랜서, 20~30대 직장인"
                  className={inputClass}
                />
              </label>
              <label className={saasUi.labelText}>
                원하는 질문 수
                <select
                  value={aiQuestionCount}
                  onChange={(e) => setAiQuestionCount(Number(e.target.value))}
                  disabled={aiBusy || busy}
                  className={inputClass}
                >
                  {[4, 5, 6, 7, 8, 10, 12].map((cnt) => (
                    <option key={cnt} value={cnt}>
                      {cnt}문항
                    </option>
                  ))}
                </select>
              </label>
              <label className={`${saasUi.labelText} sm:col-span-2`}>
                핵심 조사 내용
                <input
                  value={aiCoreContent}
                  onChange={(e) => setAiCoreContent(e.target.value)}
                  disabled={aiBusy || busy}
                  placeholder="예: 현재 정산 과정의 불편함, 사용 중인 도구 만족도, 월 구독료 지불 의향"
                  className={inputClass}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={aiBusy || busy}
                onClick={() => void generateSurveyDraft()}
                className={saasUi.btnPrimary}
              >
                <Sparkles size={16} aria-hidden="true" />
                {aiBusy ? 'AI 설문 초안 생성 중…' : 'AI 설문 초안 생성'}
              </button>
              <button
                type="button"
                disabled={aiBusy || busy}
                onClick={() => {
                  setAiPurpose('초기 SaaS 온보딩 경험 및 핵심 기능 만족도 조사');
                  setAiAudience('최근 3개월 내 신규 가입 고객');
                  setAiCoreContent('가입 직후 첫 가치 체감 속도, 가장 유용한 기능 순위, 불편 요소');
                  setAiQuestionCount(6);
                }}
                className="text-[14px] font-bold text-[#4c2ee6] hover:underline"
              >
                예시 입력 채우기
              </button>
            </div>

            {aiNotice && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#dfd7fb] bg-[#efeaff] px-4 py-2.5 text-[14px] font-medium text-[#4125cc]" role="status">
                <span>{aiNotice}</span>
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="font-bold underline hover:no-underline"
                >
                  2단계 질문 편집으로 이동 →
                </button>
              </div>
            )}
            {aiError && (
              <div role="alert" className="grid gap-2 rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-3 text-[14px] text-[#9f1d45]">
                <p>{aiError}</p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={aiBusy || busy}
                    onClick={() => void generateSurveyDraft()}
                    className="inline-flex min-h-9 items-center rounded-lg border border-[#e6a4b7] bg-white px-3 text-[13px] font-bold text-[#9f1d45]"
                  >
                    다시 시도
                  </button>
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="inline-flex min-h-9 items-center rounded-lg bg-[#4c2ee6] px-3 text-[13px] font-bold text-white"
                  >
                    수동으로 질문 작성하기 →
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className={`flex flex-wrap items-center gap-2 ${saasUi.card} px-5 py-3.5`}>
            <span className="text-[14px] font-bold text-[#565570]">상황별 원클릭 템플릿</span>
            {[
              ['problem-discovery', '고객 문제 검증'],
              ['value-proposition', '가치 제안 테스트'],
              ['usability-mvp', '사용성 · MVP'],
              ['target-screening', '사전 스크리닝'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                disabled={aiBusy || busy}
                onClick={() => applyPresetTemplate(id)}
                className="inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-xl border border-[#dcd8e8] bg-[#f8f7fc] px-3.5 text-[14px] font-semibold text-[#17162b] transition-colors hover:border-[#cfc1f3] hover:bg-[#efeaff] hover:text-[#4125cc]"
              >
                {label}
              </button>
            ))}
          </section>

          <section className={`grid gap-4 ${saasUi.card} p-5 sm:p-6`}>
            <h2 className={saasUi.sectionTitle}>설문 기본정보</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className={`${saasUi.labelText} sm:col-span-2`}>
                설문 제목 *
                <input
                  name="title"
                  maxLength={120}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="예: 업무 자동화 서비스 고객 경험 및 수요 설문"
                  className={inputClass}
                />
              </label>

              <label className={`${saasUi.labelText} sm:col-span-2`}>
                설문 목적 및 설명
                <textarea
                  name="description"
                  maxLength={600}
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="이 설문으로 확인하려는 핵심 목표나 배경을 적어 주세요."
                  className={`${inputClass} resize-y`}
                />
              </label>

              <label className={saasUi.labelText}>
                조사 대상
                <input
                  name="targetAudience"
                  maxLength={200}
                  value={targetAudience}
                  onChange={(e) => setTargetAudience(e.target.value)}
                  placeholder="예: 프리랜서, 20~30대 직장인"
                  className={inputClass}
                />
              </label>

              <label className={saasUi.labelText}>
                조사 기간
                <input
                  name="surveyPeriod"
                  maxLength={120}
                  value={surveyPeriod}
                  onChange={(e) => setSurveyPeriod(e.target.value)}
                  placeholder="예: 2026.11.27 ~ 2026.12.11"
                  className={inputClass}
                />
              </label>

              <label className={`${saasUi.labelText} sm:col-span-2`}>
                설문 시작 안내문 (참여 안내)
                <textarea
                  name="intro"
                  maxLength={3000}
                  rows={3}
                  value={intro}
                  onChange={(e) => setIntro(e.target.value)}
                  placeholder="설문 소요 시간, 목적, 개인정보 안내 문구…"
                  className={`${inputClass} resize-y`}
                />
              </label>

              <label className={`${saasUi.labelText} sm:col-span-2`}>
                설문 종료 안내문 (완료 화면 인사말)
                <textarea
                  name="outro"
                  maxLength={1500}
                  rows={2}
                  value={outro}
                  onChange={(e) => setOutro(e.target.value)}
                  placeholder="설문 제출 완료 시 응답자에게 보여줄 감사 안내문…"
                  className={`${inputClass} resize-y`}
                />
              </label>
            </div>

            <label className="flex w-fit items-center gap-2.5 rounded-xl border border-[#e6e3f0] bg-[#f8f7fc] px-3.5 py-2.5 text-[14px] font-semibold text-[#17162b]">
              <input
                type="checkbox"
                checked={preventDuplicate}
                onChange={(e) => setPreventDuplicate(e.target.checked)}
                className="size-4 accent-[#4c2ee6]"
              />
              중복 응답 제한 (동일 브라우저/기기에서 1회만 제출 허용)
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e6e3f0] pt-4">
              <button
                type="button"
                disabled={busy || aiBusy}
                onClick={() => void saveSurvey({ isDraft: true })}
                className={saasUi.btnSecondary}
              >
                <Save size={16} aria-hidden="true" /> 임시 저장
              </button>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setStep(2);
                }}
                className={saasUi.btnPrimary}
              >
                2단계: 질문 작성으로 이동 <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
          </section>
        </div>
      )}

      {/* STEP 2: 8가지 유형 질문 추가 / 수정 / 복제 / 순서 변경 / 삭제 */}
      {step === 2 && (
        <section className={`grid gap-4 ${saasUi.card} p-5 sm:p-6`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e6e3f0] pb-4">
            <div>
              <h2 className={saasUi.sectionTitle}>질문 작성 · 문항 {questions.length}개</h2>
              <p className="mt-0.5 text-[14px] text-[#565570]">
                8가지 문항 유형을 자유롭게 조합하고 선택지 추가·삭제, 필수 응답, 복제, 순서 변경을 할 수 있어요.
              </p>
            </div>
            <label className="flex items-center gap-2 text-[14px] font-semibold text-[#565570]">
              템플릿 추가
              <select
                aria-label="질문 템플릿 추가"
                value=""
                onChange={(e) => {
                  const found = available.find((t) => t.id === e.target.value)?.items;
                  if (found) {
                    const cloned = withStableIds(found);
                    setQuestions((old) =>
                      hasBlankPlaceholderOnly
                        ? cloned
                        : old.length + cloned.length <= 30
                        ? [...old, ...cloned]
                        : old,
                    );
                  }
                }}
                className={saasUi.select}
              >
                <option value="">예시 문항 선택</option>
                {available.map((t) => (
                  <option
                    key={t.id}
                    value={t.id}
                    disabled={!hasBlankPlaceholderOnly && questions.length + t.items.length > 30}
                  >
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid gap-4">
            {questions.map((q, i) => {
              const showOptions = isOptionQuestionType(q.type);
              const showScale = isScaleQuestionType(q.type);
              const anchors = showScale ? getScaleAnchors(q.type) : null;
              return (
                <fieldset key={q.id} className="grid gap-3.5 rounded-2xl border border-[#e4e1ef] bg-[#fcfbfe] p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-[14px] font-extrabold text-[#4125cc]">
                      <span>문항 {i + 1}</span>
                      <span className="rounded-md bg-[#efeaff] px-2 py-0.5 text-[12px] font-bold">
                        {types[q.type]}
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        aria-label={`문항 ${i + 1} 위로 이동`}
                        disabled={i === 0}
                        onClick={() => moveQuestion(i, -1)}
                        className="grid size-9 place-items-center rounded-xl border border-[#e6e3f0] bg-white text-[#565570] transition-colors hover:border-[#cfc1f3] hover:text-[#17162b] disabled:opacity-35"
                        title="위로 이동"
                      >
                        <ArrowUp size={16} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`문항 ${i + 1} 아래로 이동`}
                        disabled={i === questions.length - 1}
                        onClick={() => moveQuestion(i, 1)}
                        className="grid size-9 place-items-center rounded-xl border border-[#e6e3f0] bg-white text-[#565570] transition-colors hover:border-[#cfc1f3] hover:text-[#17162b] disabled:opacity-35"
                        title="아래로 이동"
                      >
                        <ArrowDown size={16} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`문항 ${i + 1} 복제`}
                        disabled={questions.length >= 30}
                        onClick={() => cloneQuestion(i)}
                        className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-[#e6e3f0] bg-white px-2.5 text-[13px] font-semibold text-[#44435c] transition-colors hover:border-[#cfc1f3] hover:text-[#4125cc] disabled:opacity-35"
                        title="질문 복제"
                      >
                        <Copy size={14} aria-hidden="true" /> 복제
                      </button>
                      <button
                        type="button"
                        aria-label={`문항 ${i + 1} 삭제`}
                        disabled={questions.length === 1}
                        onClick={() => deleteQuestion(q.id)}
                        className="grid size-9 place-items-center rounded-xl border border-[#f2ccd7] bg-white text-[#9f1d45] transition-colors hover:bg-[#fff5f7] disabled:opacity-35"
                        title="질문 삭제"
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px]">
                    <label className={saasUi.labelText}>
                      질문 내용 *
                      <input
                        name={`label-${q.id}`}
                        maxLength={220}
                        value={q.label}
                        onChange={(e) => updateQuestion(q.id, { label: e.target.value })}
                        placeholder="질문 내용을 입력해 주세요"
                        className={`${inputClass} bg-white`}
                      />
                    </label>
                    <label className={saasUi.labelText}>
                      문항 유형
                      <select
                        name={`type-${q.id}`}
                        value={q.type}
                        onChange={(e) => updateQuestion(q.id, { type: e.target.value as QuestionType })}
                        className={`${inputClass} bg-white`}
                      >
                        {Object.entries(types).map(([key, label]) => (
                          <option value={key} key={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {showOptions && (
                    <div className="grid gap-2 rounded-xl border border-[#e6e3f0] bg-white p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-bold text-[#17162b]">
                          {q.type === 'ranking'
                            ? '순위 선택 항목 * (응답자가 우선순위를 매길 항목, 2~10개)'
                            : '선택 항목 * (2~10개)'}
                        </span>
                        <button
                          type="button"
                          disabled={q.options.length >= 10}
                          onClick={() => addOption(q.id)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-[#efeaff] px-2.5 text-[13px] font-bold text-[#4125cc] hover:bg-[#e3d9ff] disabled:opacity-45"
                        >
                          <Plus size={14} aria-hidden="true" /> 선택지 추가
                        </button>
                      </div>
                      <div className="grid gap-2">
                        {q.options.map((opt, optIdx) => (
                          <div key={optIdx} className="flex items-center gap-2">
                            <span className="tnum w-6 shrink-0 text-center font-mono text-[13px] font-bold text-[#565570]">
                              {optIdx + 1}
                            </span>
                            <input
                              type="text"
                              maxLength={120}
                              aria-label={`문항 ${i + 1} 선택지 ${optIdx + 1}`}
                              value={opt}
                              onChange={(e) => updateOption(q.id, optIdx, e.target.value)}
                              placeholder={`선택지 ${optIdx + 1}`}
                              className={`${inputClass} min-h-10 py-1.5`}
                            />
                            <button
                              type="button"
                              disabled={q.options.length <= 2}
                              aria-label={`선택지 ${optIdx + 1} 삭제`}
                              onClick={() => removeOption(q.id, optIdx)}
                              className="grid size-9 shrink-0 place-items-center rounded-xl text-[#565570] hover:bg-[#fff5f7] hover:text-[#9f1d45] disabled:opacity-30"
                            >
                              <Trash2 size={15} aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {showScale && anchors && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e6e3f0] bg-white px-4 py-2.5 text-[14px] text-[#565570]">
                      <span>{anchors.minLabel}</span>
                      <span className="font-mono font-bold text-[#4125cc]">
                        1 ~ {getScaleMax(q.type)}점 척도
                      </span>
                      <span>{anchors.maxLabel}</span>
                    </div>
                  )}

                  {isTextQuestionType(q.type) && (
                    <p className="text-[13px] text-[#565570]">
                      {q.type === 'short_text'
                        ? '응답자에게 한 줄 단답형 입력창(최대 300자)이 표시됩니다.'
                        : '응답자에게 여러 줄 장문형 입력창(최대 1,500자)이 표시됩니다.'}
                    </p>
                  )}

                  <label className="flex w-fit items-center gap-2 text-[14px] font-semibold text-[#17162b]">
                    <input
                      type="checkbox"
                      name={`required-${q.id}`}
                      checked={q.required}
                      onChange={(e) => updateQuestion(q.id, { required: e.target.checked })}
                      className="size-4 accent-[#4c2ee6]"
                    />
                    필수 응답 문항
                  </label>
                </fieldset>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-[#e6e3f0] pt-4">
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('choice')}
              className={saasUi.btnSecondary}
            >
              <Plus size={16} aria-hidden="true" /> 질문 추가
            </button>
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('multiple_choice')}
              className={saasUi.btnCompactSecondary}
            >
              + 복수 선택
            </button>
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('scale')}
              className={saasUi.btnCompactSecondary}
            >
              + 5점 척도
            </button>
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('satisfaction')}
              className={saasUi.btnCompactSecondary}
            >
              + 만족도
            </button>
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('ranking')}
              className={saasUi.btnCompactSecondary}
            >
              + 순위 선택
            </button>
            <button
              type="button"
              disabled={questions.length >= 30}
              onClick={() => addQuestion('short_text')}
              className={saasUi.btnCompactSecondary}
            >
              + 단답형
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e6e3f0] pt-4">
            <button type="button" onClick={() => setStep(1)} className={saasUi.btnSecondary}>
              <ArrowLeft size={16} aria-hidden="true" /> 1단계: 기본정보
            </button>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveSurvey({ isDraft: true })}
                className={saasUi.btnSecondary}
              >
                <Save size={16} aria-hidden="true" /> 임시 저장
              </button>
              <button
                type="button"
                onClick={() => {
                  const check = sanitizeQuestionsForSubmit(questions);
                  if (!check.ok) {
                    setError(check.error);
                    return;
                  }
                  setError('');
                  setStep(3);
                }}
                className={saasUi.btnPrimary}
              >
                3단계: 설문 미리보기 <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* STEP 3: 인터랙티브 설문 미리보기 (실제 응답 화면과 동일 컴포넌트 사용) */}
      {step === 3 && (
        <div className="grid gap-4">
          <section className={`flex flex-wrap items-center justify-between gap-3 ${saasUi.card} px-5 py-4`}>
            <div>
              <h2 className={saasUi.sectionTitle}>실제 응답자 화면 미리보기</h2>
              <p className="mt-0.5 text-[14px] text-[#565570]">
                모든 문항 유형, 필수 검증, 이전/다음 문항 이동, 종료 안내를 직접 테스트해 보세요. (미리보기 응답은 저장되지 않습니다)
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-xl border border-[#dcd8e8] bg-[#f8f7fc] p-1">
              <button
                type="button"
                onClick={() => setPreviewViewport('pc')}
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-bold ${
                  previewViewport === 'pc' ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
                }`}
              >
                <Monitor size={15} aria-hidden="true" /> PC 화면
              </button>
              <button
                type="button"
                onClick={() => setPreviewViewport('mobile')}
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-bold ${
                  previewViewport === 'mobile' ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
                }`}
              >
                <Smartphone size={15} aria-hidden="true" /> 모바일 화면
              </button>
            </div>
          </section>

          <div
            className={
              previewViewport === 'mobile'
                ? 'mx-auto w-full max-w-[390px] rounded-[28px] border-4 border-[#17162b]/15 bg-[#f6f6fb] p-3 shadow-sm'
                : ''
            }
          >
            <SurveyRunner survey={previewSurvey} mode="preview" />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button type="button" onClick={() => setStep(2)} className={saasUi.btnSecondary}>
              <ArrowLeft size={16} aria-hidden="true" /> 2단계: 질문 수정
            </button>
            <button type="button" onClick={() => setStep(4)} className={saasUi.btnPrimary}>
              4단계: 저장 및 배포 <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: 저장 및 배포 */}
      {step === 4 && (
        <section className={`grid gap-5 ${saasUi.card} p-5 sm:p-6`}>
          <div>
            <h2 className={saasUi.sectionTitle}>설문 저장 및 배포 설정</h2>
            <p className="mt-0.5 text-[14px] text-[#565570]">
              설문 구성을 확인한 뒤 초안으로 저장하거나 즉시 공개 배포 링크를 발급할 수 있어요.
            </p>
          </div>

          <div className={`grid gap-2.5 ${saasUi.inset} p-4.5 text-[14px]`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <b className="text-[17px] text-[#17162b]">{title.trim() || '(제목 미입력)'}</b>
              <span className="tnum font-mono font-bold text-[#4125cc]">
                총 {questions.filter((q) => q.label.trim()).length}문항
              </span>
            </div>
            {description.trim() && <p className="text-[#44435c]">{description}</p>}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[#565570]">
              <span>조사 대상: {targetAudience.trim() || '미지정'}</span>
              <span>조사 기간: {surveyPeriod.trim() || '상시'}</span>
              <span>중복 응답 제한: {preventDuplicate ? '적용함' : '허용함'}</span>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition-colors ${
                publishActive ? 'border-[#4c2ee6] bg-[#f8f6ff]' : 'border-[#e6e3f0] bg-white'
              }`}
            >
              <input
                type="radio"
                name="publishState"
                checked={publishActive}
                onChange={() => setPublishActive(true)}
                className="mt-1 size-4 accent-[#4c2ee6]"
              />
              <div>
                <b className="block text-[15px] text-[#17162b]">공개 (즉시 응답 수집)</b>
                <span className="text-[13px] text-[#565570]">
                  고유 링크를 통해 외부 응답자가 바로 설문에 참여할 수 있습니다.
                </span>
              </div>
            </label>
            <label
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition-colors ${
                !publishActive ? 'border-[#4c2ee6] bg-[#f8f6ff]' : 'border-[#e6e3f0] bg-white'
              }`}
            >
              <input
                type="radio"
                name="publishState"
                checked={!publishActive}
                onChange={() => setPublishActive(false)}
                className="mt-1 size-4 accent-[#4c2ee6]"
              />
              <div>
                <b className="block text-[15px] text-[#17162b]">비공개 (접수 마감 상태로 저장)</b>
                <span className="text-[13px] text-[#565570]">
                  설문을 저장해 두고 필요할 때 언제든 다시 공개로 전환할 수 있습니다.
                </span>
              </div>
            </label>
          </div>

          {savedSurveyKey && !currentSummary?.isDraft && (
            <div className="grid gap-2.5 rounded-xl border border-[#b7e2d1] bg-[#edf9f4] p-4">
              <p className="text-[14px] font-bold text-[#14674d]">발급된 응답 링크</p>
              <p className="break-all font-mono text-[14px] text-[#17162b]">
                {`${window.location.origin}/survey/${savedSurveyKey.id}`}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(`${window.location.origin}/survey/${savedSurveyKey.id}`);
                    setSaveNotice('배포 링크를 복사했어요.');
                  }}
                  className={saasUi.btnCompactPrimary}
                >
                  <Link2 size={15} aria-hidden="true" /> 링크 복사
                </button>
                <a
                  href={`/survey/${savedSurveyKey.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className={saasUi.btnCompactSecondary}
                >
                  응답 화면 열기 <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e6e3f0] pt-4">
            <button type="button" onClick={() => setStep(3)} className={saasUi.btnSecondary}>
              <ArrowLeft size={16} aria-hidden="true" /> 3단계: 미리보기
            </button>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveSurvey({ isDraft: true, exitToList: false })}
                className={saasUi.btnSecondary}
              >
                <Save size={16} aria-hidden="true" /> 임시 저장 (초안)
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveSurvey({ isDraft: false, exitToList: false })}
                className={saasUi.btnPrimary}
              >
                <FileCheck2 size={16} aria-hidden="true" />
                {busy
                  ? '저장 중…'
                  : savedSurveyKey
                  ? '변경사항 저장 및 반영'
                  : '저장하고 설문 배포하기'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* STEP 5: 응답 결과 확인 */}
      {step === 5 && (
        <section className={`grid gap-5 ${saasUi.card} p-5 sm:p-6`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className={saasUi.sectionTitle}>응답 결과 확인</h2>
              <p className="mt-0.5 text-[14px] text-[#565570]">
                실제 응답 화면에서 수집된 설문 데이터만 집계하여 표시합니다.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {savedSurveyKey && (
                <>
                  <button
                    type="button"
                    disabled={state.loading}
                    onClick={() => state.reload()}
                    className={saasUi.btnCompactSecondary}
                  >
                    <RefreshCw size={15} aria-hidden="true" /> 새로고침
                  </button>
                  <a
                    href={`/survey/${savedSurveyKey.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className={saasUi.btnCompactSoft}
                  >
                    응답 화면 열기 <ArrowUpRight size={15} aria-hidden="true" />
                  </a>
                  <Link
                    to={`/?view=analytics&surveyId=${savedSurveyKey.id}`}
                    className={saasUi.btnCompactPrimary}
                  >
                    <BarChart3 size={15} aria-hidden="true" /> D3 분석 대시보드
                  </Link>
                </>
              )}
            </div>
          </div>

          {!savedSurveyKey || !currentSummary ? (
            <div className="grid justify-items-center gap-3 rounded-xl border border-dashed border-[#dcd8e8] py-10 text-center">
              <p className="text-[16px] font-semibold text-[#17162b]">
                먼저 4단계에서 설문을 저장·배포해 주세요
              </p>
              <p className="text-[14px] text-[#565570]">
                설문이 저장되면 발급된 응답 링크로 실제 응답을 받고 이 화면에서 바로 결과를 확인할 수 있어요.
              </p>
              <button type="button" onClick={() => setStep(4)} className={saasUi.btnPrimary}>
                4단계 저장·배포로 이동
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#dfd7fb] bg-[#f8f6ff] px-4 py-3 text-[15px]">
                <span>
                  총 수집 응답 <b className="tnum font-bold text-[#4c2ee6]">{currentSummary.count}건</b> ·{' '}
                  {currentSummary.isDraft ? '임시저장' : currentSummary.active ? '응답 접수 중' : '접수 종료'}
                </span>
                <span className="font-mono text-[13px] text-[#44435c]">
                  {`${window.location.origin}/survey/${savedSurveyKey.id}`}
                </span>
              </div>
              <SurveyResultSummaryCards
                summary={currentSummary}
                onCopyLink={() => {
                  void navigator.clipboard.writeText(`${window.location.origin}/survey/${savedSurveyKey.id}`);
                  setSaveNotice('응답 링크를 복사했어요.');
                }}
              />
            </>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e6e3f0] pt-4">
            <button type="button" onClick={() => setStep(4)} className={saasUi.btnSecondary}>
              <ArrowLeft size={16} aria-hidden="true" /> 4단계: 저장·배포
            </button>
            <button type="button" onClick={cancel} className={saasUi.btnPrimary}>
              설문 관리 목록으로 완료
            </button>
          </div>
        </section>
      )}

      {confirmCancel && (
        <Modal title="설문 작성을 나가실까요?" close={() => setConfirmCancel(false)}>
          <p className="text-[15px] text-[#565570]">
            임시 저장하지 않은 변경사항은 브라우저 초안에서 지워집니다. 계속하시겠어요?
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmCancel(false)}
              className={saasUi.btnSecondary}
            >
              계속 작성
            </button>
            <button
              type="button"
              onClick={() => {
                clearLocalDraft();
                cancel();
              }}
              className={saasUi.btnDanger}
            >
              나가기
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Public Respondent Page + Shared Interactive SurveyRunner           */
/* ------------------------------------------------------------------ */
export function SurveyResponse() {
  const { id } = useParams();
  return <ResponseForm key={id} id={id ?? ''} />;
}

function ResponseForm({ id }: { id: string }) {
  const [survey, setSurvey] = useState<Survey>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [alreadySubmitted, setAlreadySubmitted] = useState(() => hasSubmittedLocally(id));

  useEffect(() => {
    const ctl = new AbortController();
    void api<Survey>(`${base}/surveys/${id}`, { signal: ctl.signal })
      .then((s) => {
        setSurvey(s);
        if (s.preventDuplicate && hasSubmittedLocally(id)) {
          setAlreadySubmitted(true);
        }
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setError(message(e));
      });
    return () => ctl.abort();
  }, [id]);

  async function handleLiveSubmit(payload: { consent: boolean; answers: string[] }) {
    if (!survey) return;
    setBusy(true);
    setError('');
    try {
      const clientToken = getOrCreateClientToken();
      await api(`${base}/surveys/${id}/responses`, {
        method: 'POST',
        body: JSON.stringify({ ...payload, clientToken }),
      });
      markSubmittedLocally(id);
      notifySurveySubmitted(id);
      setDone(true);
      if (survey.preventDuplicate) {
        setAlreadySubmitted(true);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        markSubmittedLocally(id);
        setAlreadySubmitted(true);
      }
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-dvh bg-[#f6f6fb] px-4 py-8 text-[#17162b]">
      <header className="mx-auto mb-5 flex max-w-2xl items-center gap-3">
        <span className="grid size-10 place-items-center rounded-xl bg-[#4c2ee6] text-white shadow-[0_1px_2px_rgba(76,46,230,0.2)]">
          <AudioLines size={20} aria-hidden="true" />
        </span>
        <b className="font-display text-[20px] font-extrabold tracking-tight text-[#17162b]">리서치랩</b>
      </header>

      <main className={`mx-auto max-w-2xl ${saasUi.card} p-6 sm:p-8`}>
        {!survey ? (
          <div className="grid gap-2">
            <h1 className={saasUi.pageTitle}>연구 설문</h1>
            <p className="text-[15px] text-[#565570]" role={error ? 'alert' : 'status'}>
              {error || '설문을 불러오는 중…'}
            </p>
          </div>
        ) : done ? (
          <div className="grid gap-4 py-4">
            <span className="grid size-12 place-items-center rounded-xl bg-[#e6f7ef] text-[#14674d]">
              <CircleCheck size={26} aria-hidden="true" />
            </span>
            <div>
              <h1 className={saasUi.pageTitle}>응답을 제출했어요</h1>
              <p className="mt-2 whitespace-pre-wrap text-[15px] leading-relaxed text-[#565570]">
                {survey.outro?.trim() || DEFAULT_SURVEY_OUTRO}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              {!survey.preventDuplicate && (
                <button
                  type="button"
                  onClick={() => {
                    setDone(false);
                    setError('');
                  }}
                  className={saasUi.btnSecondary}
                >
                  추가 응답 작성하기
                </button>
              )}
              <Link to={`/?view=analytics&surveyId=${id}`} className={saasUi.btnPrimary}>
                <BarChart3 size={16} aria-hidden="true" /> 수집된 응답 · 분석 대시보드 보기
              </Link>
            </div>
          </div>
        ) : !survey.active || survey.isDraft ? (
          <div className="grid gap-3">
            <h1 className={saasUi.pageTitle}>{survey.title}</h1>
            <p className="rounded-xl border border-[#e6e3f0] bg-[#f8f7fc] p-4.5 text-[15px] text-[#565570]">
              {survey.isDraft ? '아직 공개되지 않은 설문입니다.' : '이 설문은 응답 접수를 종료했어요.'}
            </p>
          </div>
        ) : survey.preventDuplicate && alreadySubmitted ? (
          <div className="grid gap-3 py-2">
            <h1 className={saasUi.pageTitle}>{survey.title}</h1>
            <p className="rounded-xl border border-[#d6c9fa] bg-[#f4f0ff] p-4.5 text-[15px] font-medium text-[#4125cc]">
              이미 이 설문에 응답을 제출하셨습니다. 참여해 주셔서 감사합니다.
            </p>
          </div>
        ) : (
          <SurveyRunner
            survey={survey}
            mode="live"
            busy={busy}
            externalError={error}
            onSubmit={handleLiveSubmit}
          />
        )}
      </main>
    </div>
  );
}

function SurveyRunner({
  survey,
  mode,
  busy = false,
  externalError = '',
  onSubmit,
}: {
  survey: Survey;
  mode: 'live' | 'preview';
  busy?: boolean;
  externalError?: string;
  onSubmit?: (payload: { consent: boolean; answers: string[] }) => Promise<void> | void;
}) {
  const [consent, setConsent] = useState(false);
  const [answers, setAnswers] = useState<string[]>(() => survey.questions.map(() => ''));
  const [stepMode, setStepMode] = useState(false);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [localError, setLocalError] = useState('');
  const [previewDone, setPreviewDone] = useState(false);

  // Sync answers length when survey questions change (e.g. live editing in Step 3 preview)
  useEffect(() => {
    setAnswers((prev) => survey.questions.map((_, idx) => prev[idx] ?? ''));
    setCurrentIdx((idx) => Math.min(idx, Math.max(0, survey.questions.length - 1)));
    setPreviewDone(false);
    setLocalError('');
  }, [survey.id, survey.questions]);

  function setAnswer(qIdx: number, value: string) {
    setAnswers((prev) => prev.map((v, idx) => (idx === qIdx ? value : v)));
  }

  function toggleMultiChoice(qIdx: number, opt: string) {
    const current = splitMultiAnswer(answers[qIdx] ?? '');
    const exists = current.includes(opt);
    const next = exists ? current.filter((item) => item !== opt) : [...current, opt];
    setAnswer(qIdx, next.join(' | '));
  }

  function toggleRankingOption(qIdx: number, opt: string) {
    const current = parseRankingAnswer(answers[qIdx] ?? '');
    const exists = current.includes(opt);
    const next = exists ? current.filter((item) => item !== opt) : [...current, opt];
    setAnswer(
      qIdx,
      next.map((item, rankIdx) => `${rankIdx + 1}위: ${item}`).join(' | '),
    );
  }

  function moveRankingOption(qIdx: number, rankIdx: number, dir: -1 | 1) {
    const current = parseRankingAnswer(answers[qIdx] ?? '');
    const target = rankIdx + dir;
    if (target < 0 || target >= current.length) return;
    const next = [...current];
    const [item] = next.splice(rankIdx, 1);
    next.splice(target, 0, item);
    setAnswer(
      qIdx,
      next.map((entry, idx) => `${idx + 1}위: ${entry}`).join(' | '),
    );
  }

  function validateQuestion(q: Question, rawAnswer: string, qIdx: number): string | null {
    const trimmed = rawAnswer.trim();
    if (q.required && !trimmed) {
      return `${qIdx + 1}번 필수 문항에 응답해 주세요.`;
    }
    if (q.type === 'ranking' && q.required && q.options.length > 0) {
      const picked = parseRankingAnswer(trimmed);
      if (picked.length === 0) {
        return `${qIdx + 1}번 순위 선택 문항의 우선순위를 선택해 주세요.`;
      }
    }
    return null;
  }

  async function handleFormSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLocalError('');

    if (!consent) {
      setLocalError('참여 안내를 확인하고 자발적 참여 동의에 체크해 주세요.');
      return;
    }

    for (let i = 0; i < survey.questions.length; i++) {
      const errMsg = validateQuestion(survey.questions[i], answers[i] ?? '', i);
      if (errMsg) {
        setLocalError(errMsg);
        if (stepMode) setCurrentIdx(i);
        return;
      }
    }

    const cleanedAnswers = answers.map((a) => a.trim());
    if (mode === 'preview') {
      setPreviewDone(true);
      return;
    }

    if (onSubmit) {
      await onSubmit({ consent, answers: cleanedAnswers });
    }
  }

  if (mode === 'preview' && previewDone) {
    return (
      <div className={`grid gap-4 ${saasUi.card} p-5 sm:p-6`}>
        <span className="grid size-12 place-items-center rounded-xl bg-[#e6f7ef] text-[#14674d]">
          <CircleCheck size={25} aria-hidden="true" />
        </span>
        <div>
          <h3 className="text-[19px] font-bold text-[#17162b]">미리보기 응답 테스트 완료</h3>
          <p className="mt-1.5 whitespace-pre-wrap text-[15px] leading-relaxed text-[#565570]">
            {survey.outro?.trim() || DEFAULT_SURVEY_OUTRO}
          </p>
        </div>
        <div className="grid gap-2 rounded-xl border border-[#e6e3f0] bg-[#f8f7fc] p-4 text-[14px]">
          <b className="text-[#4125cc]">테스트로 입력한 응답 확인 (DB 미저장)</b>
          {survey.questions.map((q, idx) => (
            <div key={q.id ?? idx} className="flex flex-wrap justify-between gap-2 border-b border-[#e6e3f0] py-1.5 last:border-b-0">
              <span className="font-semibold text-[#17162b]">Q{idx + 1}. {q.label}</span>
              <span className="text-[#4125cc]">{answers[idx] || '(미입력)'}</span>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => {
            setPreviewDone(false);
            setCurrentIdx(0);
            setLocalError('');
          }}
          className={`${saasUi.btnSecondary} w-fit`}
        >
          <RotateCcw size={15} aria-hidden="true" /> 처음부터 다시 테스트
        </button>
      </div>
    );
  }

  const visibleIndices = stepMode ? [currentIdx] : survey.questions.map((_, idx) => idx);
  const combinedError = localError || externalError;
  const inputClass = saasUi.input;

  return (
    <div className={`grid gap-5 ${mode === 'preview' ? `${saasUi.card} p-5 sm:p-6` : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="inline-flex items-center gap-1.5 text-[14px] font-bold text-[#4c2ee6]">
            <ListChecks size={16} aria-hidden="true" />
            {mode === 'preview' ? '미리보기 · 고객 검증 설문' : '고객 검증 · 연구 설문'}
          </p>
          <h1 className="mt-1.5 font-display text-[22px] font-extrabold tracking-tight text-[#17162b] sm:text-[25px]">
            {survey.title}
          </h1>
          {survey.description && (
            <p className="mt-1.5 text-[15px] leading-relaxed text-[#565570]">{survey.description}</p>
          )}
          {(survey.targetAudience || survey.surveyPeriod) && (
            <p className="mt-2 flex flex-wrap gap-3 text-[13px] font-semibold text-[#44435c]">
              {survey.targetAudience && <span>조사 대상: {survey.targetAudience}</span>}
              {survey.surveyPeriod && <span>조사 기간: {survey.surveyPeriod}</span>}
            </p>
          )}
        </div>

        {survey.questions.length > 1 && (
          <div className="flex items-center gap-1 rounded-xl border border-[#dcd8e8] bg-[#f8f7fc] p-1">
            <button
              type="button"
              onClick={() => setStepMode(false)}
              className={`min-h-8 rounded-lg px-2.5 text-[13px] font-semibold ${
                !stepMode ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
              }`}
            >
              전체 보기
            </button>
            <button
              type="button"
              onClick={() => setStepMode(true)}
              className={`min-h-8 rounded-lg px-2.5 text-[13px] font-semibold ${
                stepMode ? 'bg-[#4c2ee6] text-white' : 'text-[#565570]'
              }`}
            >
              한 문항씩
            </button>
          </div>
        )}
      </div>

      <form className="grid gap-4" autoComplete="off" noValidate onSubmit={handleFormSubmit}>
        <section className="grid gap-2.5 rounded-xl border border-[#dfd7fb] bg-[#f8f6ff] p-4.5">
          <h2 className="text-[16px] font-bold text-[#17162b]">참여 안내</h2>
          <p className="whitespace-pre-wrap text-[15px] leading-relaxed text-[#17162b]">{survey.intro}</p>
          <p className="text-[13px] text-[#565570]">이름이나 연락처 등 개인을 알아볼 수 있는 민감정보는 답변에 적지 마세요.</p>
          <label className="mt-1 flex items-center gap-2 text-[15px] font-semibold text-[#17162b]">
            <input
              type="checkbox"
              name="consent"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="size-4 accent-[#4c2ee6]"
            />
            안내를 읽었으며 자발적으로 참여하는 데 동의합니다. *
          </label>
        </section>

        {stepMode && (
          <div className="grid gap-1.5">
            <div className="tnum flex justify-between text-[13px] font-bold text-[#4125cc]">
              <span>문항 진행률</span>
              <span>{currentIdx + 1} / {survey.questions.length}</span>
            </div>
            <progress
              className="meter-progress"
              value={currentIdx + 1}
              max={Math.max(1, survey.questions.length)}
            />
          </div>
        )}

        {visibleIndices.map((i) => {
          const q = survey.questions[i];
          const val = answers[i] ?? '';
          const anchors = getScaleAnchors(q.type);
          const scaleMax = getScaleMax(q.type);
          const selectedMulti = q.type === 'multiple_choice' ? splitMultiAnswer(val) : [];
          const rankedList = q.type === 'ranking' ? parseRankingAnswer(val) : [];

          return (
            <fieldset key={q.id ?? i} className="grid gap-3 rounded-xl border border-[#e6e3f0] bg-white p-4.5">
              <legend className="px-1 text-[16px] font-bold text-[#17162b]">
                <span className="text-[#4c2ee6]">{i + 1}.</span> {q.label}{' '}
                {q.required && <span className="text-[#b01e4a]">*</span>}
                <span className="ml-2 text-[12px] font-semibold text-[#565570]">({types[q.type]})</span>
              </legend>

              {q.type === 'choice' && (
                <div className="grid gap-2">
                  {q.options.map((opt) => {
                    const checked = val === opt;
                    return (
                      <label
                        key={opt}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[15px] transition-colors ${
                          checked
                            ? 'border-[#4c2ee6] bg-[#f4f0ff] font-semibold text-[#4125cc]'
                            : 'border-[#dcd8e8] bg-white text-[#17162b] hover:border-[#cfc1f3]'
                        }`}
                      >
                        <input
                          type="radio"
                          name={`q-${i}-${mode}`}
                          value={opt}
                          checked={checked}
                          onChange={() => setAnswer(i, opt)}
                          className="size-4 accent-[#4c2ee6]"
                        />
                        <span>{opt}</span>
                      </label>
                    );
                  })}
                </div>
              )}

              {q.type === 'multiple_choice' && (
                <div className="grid gap-2">
                  {q.options.map((opt) => {
                    const checked = selectedMulti.includes(opt);
                    return (
                      <label
                        key={opt}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[15px] transition-colors ${
                          checked
                            ? 'border-[#4c2ee6] bg-[#f4f0ff] font-semibold text-[#4125cc]'
                            : 'border-[#dcd8e8] bg-white text-[#17162b] hover:border-[#cfc1f3]'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMultiChoice(i, opt)}
                          className="size-4 accent-[#4c2ee6]"
                        />
                        <span>{opt}</span>
                      </label>
                    );
                  })}
                </div>
              )}

              {q.type === 'short_text' && (
                <input
                  type="text"
                  maxLength={300}
                  aria-label={`${i + 1}번 단답형 응답`}
                  value={val}
                  onChange={(e) => setAnswer(i, e.target.value)}
                  placeholder="간단한 답변을 입력해 주세요 (최대 300자)"
                  className={inputClass}
                />
              )}

              {q.type === 'text' && (
                <textarea
                  aria-label={`${i + 1}번 장문형 응답`}
                  rows={4}
                  maxLength={1500}
                  value={val}
                  onChange={(e) => setAnswer(i, e.target.value)}
                  placeholder="자유롭게 의견을 적어 주세요 (최대 1,500자)"
                  className={`${inputClass} resize-y`}
                />
              )}

              {(q.type === 'scale' || q.type === 'likert_7') && (
                <div className="grid gap-2.5">
                  <div className="flex justify-between text-[13px] font-medium text-[#565570]">
                    <span>{anchors.minLabel}</span>
                    <span>{anchors.maxLabel}</span>
                  </div>
                  <div
                    className={`grid gap-2 ${scaleMax === 7 ? 'grid-cols-7' : 'grid-cols-5'}`}
                    role="radiogroup"
                    aria-label={`${i + 1}번 ${scaleMax}점 척도`}
                  >
                    {Array.from({ length: scaleMax }, (_, idx) => idx + 1).map((score) => {
                      const active = val === String(score);
                      return (
                        <button
                          key={score}
                          type="button"
                          onClick={() => setAnswer(i, String(score))}
                          className={`tnum min-h-11 rounded-xl border text-[15px] font-bold transition-colors ${
                            active
                              ? 'border-[#4c2ee6] bg-[#4c2ee6] text-white'
                              : 'border-[#dcd8e8] bg-[#f8f7fc] text-[#17162b] hover:border-[#cfc1f3]'
                          }`}
                        >
                          {score}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {q.type === 'satisfaction' && (
                <div className="grid gap-2 sm:grid-cols-5" role="radiogroup" aria-label={`${i + 1}번 만족도 평가`}>
                  {[1, 2, 3, 4, 5].map((score, sIdx) => {
                    const active = val === String(score);
                    return (
                      <button
                        key={score}
                        type="button"
                        onClick={() => setAnswer(i, String(score))}
                        className={`flex min-h-12 flex-col items-center justify-center rounded-xl border px-2 py-2 text-center transition-colors ${
                          active
                            ? 'border-[#4c2ee6] bg-[#4c2ee6] text-white'
                            : 'border-[#dcd8e8] bg-[#f8f7fc] text-[#17162b] hover:border-[#cfc1f3]'
                        }`}
                      >
                        <span className="tnum text-[15px] font-extrabold">{score}점</span>
                        <span className={`text-[12px] ${active ? 'text-[#efeaff]' : 'text-[#565570]'}`}>
                          {SATISFACTION_LABELS[sIdx]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {q.type === 'ranking' && (
                <div className="grid gap-3">
                  <p className="text-[13px] text-[#565570]">
                    항목을 1순위부터 순서대로 클릭해 선택하세요. 선택 후 화살표로 순서를 바꿀 수 있어요.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {q.options.map((opt) => {
                      const rankIdx = rankedList.indexOf(opt);
                      const picked = rankIdx >= 0;
                      return (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => toggleRankingOption(i, opt)}
                          className={`inline-flex min-h-10 items-center gap-2 rounded-xl border px-3.5 text-[14px] font-semibold transition-colors ${
                            picked
                              ? 'border-[#4c2ee6] bg-[#efeaff] text-[#4125cc]'
                              : 'border-[#dcd8e8] bg-[#f8f7fc] text-[#17162b] hover:border-[#cfc1f3]'
                          }`}
                        >
                          {picked && (
                            <span className="tnum grid size-5 place-items-center rounded-full bg-[#4c2ee6] text-[12px] font-bold text-white">
                              {rankIdx + 1}
                            </span>
                          )}
                          <span>{opt}</span>
                        </button>
                      );
                    })}
                  </div>
                  {rankedList.length > 0 && (
                    <ol className="grid gap-1.5 rounded-xl border border-[#e6e3f0] bg-[#f8f7fc] p-3">
                      {rankedList.map((opt, rIdx) => (
                        <li key={opt} className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-[14px]">
                          <span className="font-semibold text-[#17162b]">
                            <b className="tnum mr-1.5 text-[#4c2ee6]">{rIdx + 1}위</b>
                            {opt}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={rIdx === 0}
                              onClick={() => moveRankingOption(i, rIdx, -1)}
                              aria-label={`${opt} 순위 올리기`}
                              className="grid size-7 place-items-center rounded-lg border border-[#e6e3f0] text-[#565570] disabled:opacity-30"
                            >
                              <ArrowUp size={14} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={rIdx === rankedList.length - 1}
                              onClick={() => moveRankingOption(i, rIdx, 1)}
                              aria-label={`${opt} 순위 내리기`}
                              className="grid size-7 place-items-center rounded-lg border border-[#e6e3f0] text-[#565570] disabled:opacity-30"
                            >
                              <ArrowDown size={14} aria-hidden="true" />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </fieldset>
          );
        })}

        {combinedError && (
          <p className="rounded-xl border border-[#f2ccd7] bg-[#fff5f7] px-4 py-2.5 text-[15px] text-[#9f1d45]" role="alert">
            {combinedError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          {stepMode && currentIdx > 0 ? (
            <button
              type="button"
              onClick={() => {
                setLocalError('');
                setCurrentIdx((idx) => Math.max(0, idx - 1));
              }}
              className={saasUi.btnSecondary}
            >
              <ArrowLeft size={15} aria-hidden="true" /> 이전 문항
            </button>
          ) : (
            <span />
          )}

          {stepMode && currentIdx < survey.questions.length - 1 ? (
            <button
              type="button"
              onClick={() => {
                const errMsg = validateQuestion(
                  survey.questions[currentIdx],
                  answers[currentIdx] ?? '',
                  currentIdx,
                );
                if (errMsg) {
                  setLocalError(errMsg);
                  return;
                }
                setLocalError('');
                setCurrentIdx((idx) => Math.min(survey.questions.length - 1, idx + 1));
              }}
              className={saasUi.btnPrimary}
            >
              다음 문항 <ArrowRight size={15} aria-hidden="true" />
            </button>
          ) : (
            <button type="submit" disabled={busy} className={`${saasUi.btnPrimary} px-6`}>
              <Check size={16} aria-hidden="true" />
              {busy ? '제출 중…' : mode === 'preview' ? '응답 테스트 제출' : '응답 제출'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
