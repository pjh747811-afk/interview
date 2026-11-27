import 'dotenv/config';
import express from 'express';
import {
  AiApiError,
  analyzeInterviewContent,
  analyzeInterviewSentimentTrend,
  analyzeSurveyData,
  generateInsightReport,
  generateQuestionGuide,
  generateResearchTemplate,
  generateSurveyFromItem,
  isGeminiApiKeyConfigured,
  summarizeResearchText,
  transcribeInterviewAudio,
} from './ai.ts';
import {
  isServerlessRuntime,
  openSseSession,
  parseLastEventId,
  runServerlessSseWindow,
  type SseSession,
} from './sse.ts';
import {
  ALL_QUESTION_TYPES,
  createSurvey,
  createSyncWorkspace,
  deleteSurvey,
  exportSurveyCsv,
  getManagedSurvey,
  getPublicSurvey,
  getResearchEventsSince,
  getServerlessSyncPresence,
  getSyncWorkspace,
  isOptionQuestionType,
  normalizeSyncId,
  restoreSurvey,
  setSurveyActive,
  submitSurveyResponse,
  updateSurvey,
  updateSyncWorkspace,
  type DeviceType,
  type QuestionType,
  type StoredWorkspace,
  type SurveyQuestion,
  type SurveyWriteInput,
  type SyncPayload,
} from './storage.ts';

interface SyncClient {
  session: SseSession;
  device: DeviceType;
}

const syncRooms = new Map<string, Set<SyncClient>>();

function getSyncPresence(workspaceId: string, activeDevice?: DeviceType, workspace?: StoredWorkspace) {
  if (isServerlessRuntime()) {
    return getServerlessSyncPresence(workspaceId, activeDevice, workspace);
  }
  const clients = syncRooms.get(workspaceId);
  let pcCount = 0;
  let mobileCount = 0;
  if (clients) {
    for (const c of clients) {
      if (c.device === 'mobile') mobileCount++;
      else pcCount++;
    }
  }
  return { pcCount, mobileCount, totalConnected: pcCount + mobileCount };
}

function broadcastSync(workspaceId: string, event: string, payload: unknown, id?: string | number) {
  const clients = syncRooms.get(workspaceId);
  if (!clients || clients.size === 0) return;
  for (const client of clients) {
    if (!client.session.sendEvent(event, payload, id)) {
      clients.delete(client);
    }
  }
}

const researchEventClients = new Set<SseSession>();

function broadcastResearchEvent(event: string, payload: unknown, id?: string | number) {
  if (researchEventClients.size === 0) return;
  for (const client of researchEventClients) {
    if (!client.sendEvent(event, payload, id)) {
      researchEventClients.delete(client);
    }
  }
}

export const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use('/api', (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    runtime: isServerlessRuntime() ? 'serverless' : 'server',
    aiConfigured: isGeminiApiKeyConfigured(),
    timestamp: new Date().toISOString(),
  });
});

function extractBearer(header: string | undefined): string {
  if (!header) return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

const DEFAULT_SURVEY_INTRO =
  '안녕하세요. 본 설문은 서비스 개선 및 고객 경험 검증을 위한 짧은 설문(약 2~3분 소요)입니다. 모든 응답은 연구 목적 외에는 사용되지 않으며, 원하실 경우 언제든 참여를 중단하실 수 있습니다.';

function validateSurveyQuestions(raw: unknown): { ok: true; questions: SurveyQuestion[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 30) {
    return { ok: false, error: '문항은 1개에서 30개 사이로 작성해 주세요.' };
  }
  const questions: SurveyQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i] as Record<string, unknown>;
    const label = String(q?.label ?? '').trim().slice(0, 220);
    if (!label) {
      return { ok: false, error: `${i + 1}번 질문 내용을 입력해 주세요.` };
    }
    const rawType = String(q?.type ?? '');
    const type: QuestionType = (ALL_QUESTION_TYPES as readonly string[]).includes(rawType)
      ? (rawType as QuestionType)
      : 'text';
    const rawOptions =
      isOptionQuestionType(type) && Array.isArray(q?.options)
        ? q.options.map((o) => String(o).trim()).filter(Boolean)
        : [];
    const options = Array.from(new Set(rawOptions)).slice(0, 10);
    if (isOptionQuestionType(type) && options.length < 2) {
      return { ok: false, error: `${i + 1}번 선택형 문항은 선택지를 2개 이상 입력해 주세요.` };
    }
    const qId = typeof q?.id === 'string' && q.id.trim() ? q.id.trim().slice(0, 40) : undefined;
    questions.push({
      ...(qId ? { id: qId } : {}),
      label,
      type,
      required: Boolean(q?.required),
      options,
    });
  }
  return { ok: true, questions };
}

function parseSurveyWriteInput(
  body: Record<string, unknown> | undefined,
): { ok: true; input: SurveyWriteInput } | { ok: false; error: string } {
  const title = String(body?.title ?? '').trim().slice(0, 100);
  if (!title) {
    return { ok: false, error: '설문 제목을 입력해 주세요.' };
  }
  const validated = validateSurveyQuestions(body?.questions);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const rawIntro = String(body?.intro ?? '').trim().slice(0, 3000);
  return {
    ok: true,
    input: {
      title,
      description: String(body?.description ?? '').trim().slice(0, 1000),
      targetAudience: String(body?.targetAudience ?? '').trim().slice(0, 200),
      surveyPeriod: String(body?.surveyPeriod ?? '').trim().slice(0, 120),
      intro: rawIntro || DEFAULT_SURVEY_INTRO,
      outro: String(body?.outro ?? '').trim().slice(0, 1500),
      questions: validated.questions,
      isDraft: Boolean(body?.isDraft),
      active: body?.active === undefined ? !Boolean(body?.isDraft) : Boolean(body?.active),
      preventDuplicate: body?.preventDuplicate === undefined ? true : Boolean(body?.preventDuplicate),
    },
  };
}

// Create & save/publish survey
app.post('/api/research/surveys', async (req, res) => {
  try {
    const parsed = parseSurveyWriteInput(req.body as Record<string, unknown> | undefined);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const created = await createSurvey(parsed.input);
    res.status(201).json(created);
  } catch (error) {
    const message = error instanceof Error ? error.message : '설문을 저장하지 못했어요.';
    res.status(500).json({ error: message });
  }
});

// AI Research Guide: generate interview & survey questions + validation analysis
app.post('/api/research/question-guide', async (req, res) => {
  try {
    const item = String(req.body?.item ?? '').trim().slice(0, 300);
    const audience = String(req.body?.audience ?? '').trim().slice(0, 200);
    const customerArchetype = String(req.body?.customerArchetype ?? '').trim().slice(0, 100);
    const hypothesis = String(req.body?.hypothesis ?? '').trim().slice(0, 350);
    const valueProposition = String(req.body?.valueProposition ?? '').trim().slice(0, 300);
    const draftQuestions = String(req.body?.draftQuestions ?? '').trim().slice(0, 2000);

    if (item.length < 3) {
      res.status(400).json({ error: '검증할 아이템을 3자 이상 입력해 주세요.' });
      return;
    }
    const guide = await generateQuestionGuide({
      item,
      audience,
      customerArchetype,
      hypothesis,
      valueProposition,
      draftQuestions,
    });
    res.json(guide);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '질문 생성 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Research Guide: analyze & organize interview questions and notes
app.post('/api/research/analyze-interview', async (req, res) => {
  try {
    const item = String(req.body?.item ?? '').trim().slice(0, 300);
    const questions = String(req.body?.questions ?? '').trim().slice(0, 4000);
    const notes = String(req.body?.notes ?? '').trim().slice(0, 6000);

    if (item.length < 2) {
      res.status(400).json({ error: '검증할 아이템을 입력해 주세요.' });
      return;
    }
    if (questions.length < 3 && notes.length < 5) {
      res.status(400).json({ error: '분석할 인터뷰 질문이나 인터뷰 메모를 입력해 주세요.' });
      return;
    }
    const result = await analyzeInterviewContent({
      item,
      questions: questions || '(질문 미입력 — 메모 기반 분석)',
      notes,
    });
    res.json(result);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '인터뷰 분석 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Survey Generator: generate editable survey title, description, intro, outro, and questions
app.post('/api/research/generate-survey', async (req, res) => {
  try {
    const item = String(req.body?.item ?? '').trim().slice(0, 300);
    const purpose = String(req.body?.purpose ?? '').trim().slice(0, 350);
    const audience = String(req.body?.audience ?? '').trim().slice(0, 200);
    const coreContent = String(req.body?.coreContent ?? '').trim().slice(0, 600);
    const goal = String(req.body?.goal ?? '').trim().slice(0, 200);
    const questionCount = Math.max(4, Math.min(12, Math.round(Number(req.body?.questionCount) || 6)));

    if (item.length < 3 && purpose.length < 3) {
      res.status(400).json({ error: '아이템 또는 조사 목적을 3자 이상 입력해 주세요.' });
      return;
    }
    const surveyDraft = await generateSurveyFromItem({
      item: item || purpose,
      purpose,
      audience,
      coreContent,
      goal,
      questionCount,
    });
    res.json(surveyDraft);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '설문 문항 생성 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Research Template Generator: recommend interview guide + survey questions from research purpose
app.post('/api/research/generate-template', async (req, res) => {
  try {
    const purpose = String(req.body?.purpose ?? '').trim().slice(0, 500);
    const audience = String(req.body?.audience ?? '').trim().slice(0, 200);
    const context = String(req.body?.context ?? '').trim().slice(0, 500);
    const customerArchetype = String(req.body?.customerArchetype ?? '').trim().slice(0, 100);
    const hypothesis = String(req.body?.hypothesis ?? '').trim().slice(0, 350);
    const rawStage = req.body?.validationStage;
    const validationStage =
      rawStage === '고객검증' || rawStage === '문제검증' || rawStage === '솔루션검증'
        ? rawStage
        : undefined;
    const rawFocus = req.body?.focus;
    const focus = rawFocus === 'interview' || rawFocus === 'survey' ? rawFocus : 'both';
    const count = Math.max(4, Math.min(10, Math.round(Number(req.body?.count) || 6)));

    if (purpose.length < 3) {
      res.status(400).json({ error: '리서치 목적을 3자 이상 입력해 주세요.' });
      return;
    }

    const template = await generateResearchTemplate({
      purpose,
      audience: audience || undefined,
      context: context || undefined,
      customerArchetype: customerArchetype || undefined,
      validationStage,
      hypothesis: hypothesis || undefined,
      focus,
      count,
    });
    res.json(template);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '질문 템플릿 생성 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Speech-to-Text: transcribe recorded interview audio
app.post('/api/research/transcribe-audio', async (req, res) => {
  try {
    const audioBase64 = String(req.body?.audioBase64 ?? '').trim();
    const mimeType = String(req.body?.mimeType ?? 'audio/webm').trim().slice(0, 120);
    const question = String(req.body?.question ?? '').trim().slice(0, 240);
    const personName = String(req.body?.personName ?? '').trim().slice(0, 80);

    if (!audioBase64 || audioBase64.length < 32) {
      res.status(400).json({ error: '변환할 음성 데이터가 비어 있어요.' });
      return;
    }
    if (audioBase64.length > 24 * 1024 * 1024) {
      res.status(413).json({ error: '음성 파일 크기가 너무 커서 한 번에 변환할 수 없어요.' });
      return;
    }

    const result = await transcribeInterviewAudio({ audioBase64, mimeType, question, personName });
    res.json(result);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '음성 텍스트 변환 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Sentiment Trend: analyze positive/negative emotion trajectory across collected interview texts
app.post('/api/research/analyze-sentiment-trend', async (req, res) => {
  try {
    const scopeTitle = String(req.body?.scopeTitle ?? '전체 인터뷰 기록').trim().slice(0, 100);
    const mode = req.body?.mode === 'single' ? 'single' : 'all';
    const rawEntries = Array.isArray(req.body?.entries) ? req.body.entries : [];
    const entries = rawEntries
      .map((entry: Record<string, unknown>, idx: number) => ({
        id: String(entry?.id ?? idx).slice(0, 80),
        speaker: String(entry?.speaker ?? `대상자 ${idx + 1}`).trim().slice(0, 60),
        timestamp: entry?.timestamp ? String(entry.timestamp).trim().slice(0, 40) : undefined,
        text: String(entry?.text ?? '').trim().slice(0, 4000),
      }))
      .filter((e: { text: string }) => e.text.length >= 2);

    if (entries.length === 0) {
      res.status(400).json({ error: '감정 추이를 분석할 인터뷰 텍스트가 아직 없어요.' });
      return;
    }

    const analysis = await analyzeInterviewSentimentTrend({ scopeTitle, mode, entries });
    res.json(analysis);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '감정 추이 분석 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Text Summarizer: summarize collected interview texts or pasted content
app.post('/api/research/summarize-text', async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').trim().slice(0, 15000);
    const title = String(req.body?.title ?? '').trim().slice(0, 120);
    const rawStyle = req.body?.style;
    const style = rawStyle === 'bullet' || rawStyle === 'action' ? rawStyle : 'concise';

    if (text.length < 15) {
      res.status(400).json({ error: '요약할 텍스트를 15자 이상 입력해 주세요.' });
      return;
    }

    const summary = await summarizeResearchText({ text, title, style });
    res.json(summary);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '텍스트 요약 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// AI Insight Report: synthesize collected interviews and survey responses into actionable insights
app.post('/api/research/generate-insight-report', async (req, res) => {
  try {
    const topic = String(req.body?.topic ?? '').trim().slice(0, 200);
    const rawInterviews = Array.isArray(req.body?.interviews) ? req.body.interviews : [];
    const rawSurveys = Array.isArray(req.body?.surveys) ? req.body.surveys : [];

    const interviews = rawInterviews
      .map((item: Record<string, unknown>, idx: number) => ({
        speaker: String(item?.speaker ?? `대상자 ${idx + 1}`).trim().slice(0, 60),
        group: item?.group ? String(item.group).trim().slice(0, 40) : undefined,
        status: item?.status ? String(item.status).trim().slice(0, 40) : undefined,
        alternative: item?.alternative ? String(item.alternative).trim().slice(0, 120) : undefined,
        text: String(item?.text ?? '').trim().slice(0, 2500),
      }))
      .filter((i: { text: string }) => i.text.length >= 2)
      .slice(0, 80);

    const surveys = rawSurveys
      .map((item: Record<string, unknown>, idx: number) => ({
        title: String(item?.title ?? `설문 ${idx + 1}`).trim().slice(0, 120),
        responseCount: Math.max(0, Math.round(Number(item?.responseCount) || 0)),
        questionsSummary: String(item?.questionsSummary ?? '').trim().slice(0, 3500),
        sampleResponses: Array.isArray(item?.sampleResponses)
          ? item.sampleResponses
              .map((r: unknown) => String(r ?? '').trim().slice(0, 500))
              .filter(Boolean)
              .slice(0, 40)
          : [],
      }))
      .filter((s: { responseCount: number }) => s.responseCount > 0)
      .slice(0, 20);

    if (interviews.length === 0 && surveys.length === 0) {
      res.status(400).json({
        error: 'AI 인사이트 리포트를 생성하려면 수집된 인터뷰 기록이나 설문 응답이 최소 1건 이상 필요해요.',
      });
      return;
    }

    const report = await generateInsightReport({ topic: topic || undefined, interviews, surveys });
    res.json(report);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : 'AI 인사이트 리포트 생성 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// Get public survey for target user response
app.get('/api/research/surveys/:id', async (req, res) => {
  const survey = await getPublicSurvey(req.params.id);
  if (!survey) {
    res.status(404).json({ error: '존재하지 않거나 삭제된 설문이에요.' });
    return;
  }
  res.json(survey);
});

// Real-time SSE stream for survey response collection
app.get('/api/research/events', async (req, res) => {
  const serverless = isServerlessRuntime();
  const session = openSseSession(req, res, { retryMs: serverless ? 1500 : 3000 });
  const sinceSeq = parseLastEventId(req);

  let initial = { latestSeq: sinceSeq, events: [] as Awaited<ReturnType<typeof getResearchEventsSince>>['events'] };
  try {
    initial = await getResearchEventsSince(sinceSeq);
  } catch {
    // Proceed with empty snapshot; stream loop will retry on next poll
  }

  let lastSentSeq = Math.max(sinceSeq, initial.latestSeq);
  session.sendEvent('ready', { ok: true, seq: initial.latestSeq, serverless }, initial.latestSeq);

  if (sinceSeq > 0) {
    for (const ev of initial.events) {
      session.sendEvent(
        ev.type,
        {
          surveyId: ev.surveyId,
          responseId: ev.responseId,
          active: ev.active,
          createdAt: ev.createdAt,
        },
        ev.seq,
      );
      lastSentSeq = Math.max(lastSentSeq, ev.seq);
    }
  }

  if (serverless) {
    runServerlessSseWindow(session, {
      onPoll: async () => {
        const snapshot = await getResearchEventsSince(lastSentSeq);
        for (const ev of snapshot.events) {
          session.sendEvent(
            ev.type,
            {
              surveyId: ev.surveyId,
              responseId: ev.responseId,
              active: ev.active,
              createdAt: ev.createdAt,
            },
            ev.seq,
          );
          lastSentSeq = Math.max(lastSentSeq, ev.seq);
        }
      },
    });
    return;
  }

  researchEventClients.add(session);
  const heartbeat = setInterval(() => {
    if (!session.sendPing()) {
      session.close();
    }
  }, 20000);

  session.onClose(() => {
    clearInterval(heartbeat);
    researchEventClients.delete(session);
  });
});

// Submit target user response
app.post('/api/research/surveys/:id/responses', async (req, res) => {
  const consent = req.body?.consent === true;
  const answers = Array.isArray(req.body?.answers) ? req.body.answers.map((a: unknown) => String(a ?? '')) : [];
  const clientToken = String(req.body?.clientToken ?? req.header('x-client-token') ?? '').trim().slice(0, 128);
  const result = await submitSurveyResponse(req.params.id, { consent, answers, clientToken });
  if ('error' in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  broadcastResearchEvent(
    'survey-response',
    {
      surveyId: req.params.id,
      responseId: result.data.id,
      createdAt: result.data.createdAt,
    },
    result.event?.seq,
  );
  res.status(201).json(result.data);
});

// Manage survey: summary + collected responses
app.get('/api/research/manage/:id', async (req, res) => {
  const key = extractBearer(req.headers.authorization);
  if (!key) {
    res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
    return;
  }
  const result = await getManagedSurvey(req.params.id, key);
  if (result.status === 404) {
    res.status(404).json({ error: '설문을 찾을 수 없어요.' });
    return;
  }
  if (result.status === 403) {
    res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
    return;
  }
  res.json(result.data);
});

// Manage survey: update title, metadata, questions, draft/publish state
app.put('/api/research/manage/:id', async (req, res) => {
  try {
    const key = extractBearer(req.headers.authorization);
    if (!key) {
      res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
      return;
    }
    const parsed = parseSurveyWriteInput(req.body as Record<string, unknown> | undefined);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const result = await updateSurvey(req.params.id, key, parsed.input);
    if (result.status === 404) {
      res.status(404).json({ error: '설문을 찾을 수 없어요.' });
      return;
    }
    if (result.status === 403) {
      res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
      return;
    }
    broadcastResearchEvent('survey-updated', { surveyId: req.params.id, active: result.data.active }, result.event?.seq);
    res.json(result.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : '설문을 수정하지 못했어요.';
    res.status(500).json({ error: message });
  }
});

// Manage survey: restore snapshot on ephemeral serverless cold start if missing
app.post('/api/research/manage/:id/restore', async (req, res) => {
  try {
    const key = extractBearer(req.headers.authorization);
    if (!key) {
      res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
      return;
    }
    const parsed = parseSurveyWriteInput(req.body as Record<string, unknown> | undefined);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const result = await restoreSurvey(req.params.id, key, parsed.input);
    res.status(result.status).json(result.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : '설문 복원에 실패했어요.';
    res.status(500).json({ error: message });
  }
});

// Manage survey: delete survey and responses
app.delete('/api/research/manage/:id', async (req, res) => {
  const key = extractBearer(req.headers.authorization);
  if (!key) {
    res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
    return;
  }
  const result = await deleteSurvey(req.params.id, key);
  if (result.status === 404) {
    res.status(404).json({ error: '설문을 찾을 수 없어요.' });
    return;
  }
  if (result.status === 403) {
    res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
    return;
  }
  broadcastResearchEvent('survey-updated', { surveyId: req.params.id, active: false }, result.event?.seq);
  res.json({ ok: true, id: req.params.id });
});

// Manage survey: toggle active state
app.patch('/api/research/manage/:id', async (req, res) => {
  const key = extractBearer(req.headers.authorization);
  if (!key) {
    res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
    return;
  }
  const active = Boolean(req.body?.active);
  const result = await setSurveyActive(req.params.id, key, active);
  if (result.status === 404) {
    res.status(404).json({ error: '설문을 찾을 수 없어요.' });
    return;
  }
  if (result.status === 403) {
    res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
    return;
  }
  broadcastResearchEvent('survey-updated', { surveyId: req.params.id, active }, result.event?.seq);
  res.json(result.data);
});

// Manage survey: AI analysis of collected survey responses
app.post('/api/research/manage/:id/analyze', async (req, res) => {
  try {
    const key = extractBearer(req.headers.authorization);
    if (!key) {
      res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
      return;
    }
    const result = await getManagedSurvey(req.params.id, key);
    if (result.status === 404) {
      res.status(404).json({ error: '설문을 찾을 수 없어요.' });
      return;
    }
    if (result.status === 403) {
      res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
      return;
    }
    if (result.data.responses.length === 0) {
      res.status(400).json({ error: '분석할 설문 응답이 아직 없어요.' });
      return;
    }
    const analysis = await analyzeSurveyData({
      title: result.data.title,
      questions: result.data.questions,
      responses: result.data.responses,
    });
    res.json(analysis);
  } catch (error) {
    const status = error instanceof AiApiError ? error.status : 500;
    const message = error instanceof Error ? error.message : '응답 분석 중 오류가 발생했어요.';
    res.status(status).json({ error: message });
  }
});

// Manage survey: CSV download
app.get('/api/research/manage/:id/answers.csv', async (req, res) => {
  const key = extractBearer(req.headers.authorization);
  if (!key) {
    res.status(401).json({ error: '설문 관리 권한이 필요해요.' });
    return;
  }
  const exportAll = req.query.all === '1' || req.query.page === 'all';
  const page = exportAll ? 'all' : Math.max(1, Number(req.query.page ?? 1) || 1);
  const result = await exportSurveyCsv(req.params.id, key, page);
  if (result.status === 404) {
    res.status(404).json({ error: '설문을 찾을 수 없어요.' });
    return;
  }
  if (result.status === 403) {
    res.status(403).json({ error: '설문 관리 키가 일치하지 않아요.' });
    return;
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="survey-${req.params.id}-${exportAll ? 'all' : `page-${page}`}.csv"`,
  );
  res.send(result.csv);
});

// Cross-device PC <-> Mobile Sync API
app.post('/api/sync/create', async (req, res) => {
  try {
    const device: DeviceType = req.body?.device === 'mobile' ? 'mobile' : 'pc';
    const initialData = (req.body?.data && typeof req.body.data === 'object' ? req.body.data : {}) as SyncPayload;
    const workspace = await createSyncWorkspace({ initialData, device });
    res.status(201).json({
      workspace,
      presence: getSyncPresence(workspace.id, device, workspace),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '연동 워크스페이스를 만들지 못했어요.';
    res.status(500).json({ error: message });
  }
});

app.get('/api/sync/:id', async (req, res) => {
  const id = normalizeSyncId(req.params.id);
  const workspace = await getSyncWorkspace(id);
  if (!workspace) {
    res.status(404).json({ error: '일치하는 연동 코드를 찾지 못했어요. 코드를 다시 확인해 주세요.' });
    return;
  }
  const device: DeviceType | undefined =
    req.query.device === 'mobile' ? 'mobile' : req.query.device === 'pc' ? 'pc' : undefined;
  res.json({
    workspace,
    presence: getSyncPresence(workspace.id, device, workspace),
  });
});

app.put('/api/sync/:id', async (req, res) => {
  try {
    const id = normalizeSyncId(req.params.id);
    const device: DeviceType = req.body?.device === 'mobile' ? 'mobile' : 'pc';
    const clientId = String(req.body?.clientId ?? '').slice(0, 64);
    const data = (req.body?.data && typeof req.body.data === 'object' ? req.body.data : {}) as SyncPayload;

    const workspace = await updateSyncWorkspace(id, { data, device, clientId });
    if (!workspace) {
      res.status(404).json({ error: '연결된 워크스페이스를 찾지 못했어요.' });
      return;
    }

    const presence = getSyncPresence(workspace.id, device, workspace);
    broadcastSync(
      workspace.id,
      'sync',
      { workspace, presence, sourceClientId: clientId },
      workspace.version,
    );
    res.json({ workspace, presence });
  } catch (error) {
    const message = error instanceof Error ? error.message : '동기화 저장에 실패했어요.';
    res.status(500).json({ error: message });
  }
});

app.get('/api/sync/:id/events', async (req, res) => {
  const id = normalizeSyncId(req.params.id);
  const workspace = await getSyncWorkspace(id);
  if (!workspace) {
    res.status(404).json({ error: '연동 코드를 찾을 수 없어요.' });
    return;
  }

  const device: DeviceType = req.query.device === 'mobile' ? 'mobile' : 'pc';
  const serverless = isServerlessRuntime();
  const session = openSseSession(req, res, { retryMs: serverless ? 1500 : 3000 });
  const initialPresence = getSyncPresence(id, device, workspace);

  session.sendEvent('init', { workspace, presence: initialPresence }, workspace.version);

  if (serverless) {
    let lastSentVersion = workspace.version;
    let lastPresenceSig = `${initialPresence.pcCount}:${initialPresence.mobileCount}`;

    runServerlessSseWindow(session, {
      onPoll: async () => {
        const latest = await getSyncWorkspace(id);
        if (!latest) {
          session.close();
          return;
        }
        const nextPresence = getSyncPresence(id, device, latest);
        const nextPresenceSig = `${nextPresence.pcCount}:${nextPresence.mobileCount}`;
        if (latest.version > lastSentVersion) {
          lastSentVersion = latest.version;
          lastPresenceSig = nextPresenceSig;
          session.sendEvent(
            'sync',
            { workspace: latest, presence: nextPresence },
            latest.version,
          );
        } else if (nextPresenceSig !== lastPresenceSig) {
          lastPresenceSig = nextPresenceSig;
          session.sendEvent('presence', { presence: nextPresence });
        }
      },
    });
    return;
  }

  let room = syncRooms.get(id);
  if (!room) {
    room = new Set();
    syncRooms.set(id, room);
  }
  const client: SyncClient = { session, device };
  room.add(client);

  broadcastSync(id, 'presence', { presence: getSyncPresence(id) });

  const heartbeat = setInterval(() => {
    if (!session.sendPing()) {
      session.close();
    }
  }, 20000);

  session.onClose(() => {
    clearInterval(heartbeat);
    room?.delete(client);
    if (room && room.size === 0) {
      syncRooms.delete(id);
    } else {
      broadcastSync(id, 'presence', { presence: getSyncPresence(id) });
    }
  });
});

// Ensure unmatched /api/* requests always return structured JSON 404
app.use('/api', (req, res) => {
  res.status(404).json({
    error: `요청한 API 경로(${req.method} ${req.originalUrl})를 찾을 수 없어요.`,
  });
});

// Ensure Express errors on /api/* always serialize as JSON instead of HTML error pages
app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message =
      status === 400 && err instanceof SyntaxError
        ? '요청 JSON 형식이 올바르지 않아요.'
        : err instanceof Error && err.message
        ? err.message
        : '서버 요청 처리 중 오류가 발생했어요.';
    if (req.originalUrl.startsWith('/api')) {
      res.status(status).json({ error: message });
      return;
    }
    res.status(status).send(message);
  },
);
