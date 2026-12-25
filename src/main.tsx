import { SceneReportButton } from "./scene-report-button.tsx";
import { Access } from "./account.tsx";
import React, { useState, useEffect, useRef, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  Plus,
  Trash2,
  Copy,
  PencilLine,
  ChevronDown,
  Folder,
  Save,
  Check,
  RotateCw,
  Clock3,
  Sparkles,
  FileText,
  Image,
  Layers,
  Clapperboard,
  X,
  FlaskConical,
} from "lucide-react";
import type { Board, Card } from "./model.ts";
import { z } from "zod";
import {
  request,
  ApiError,
  remember,
  recall,
  storageUnavailable,
  checkOperation,
  submitOperation,
  fingerprint,
  type Pending,
  type Generated,
} from "./draft-operation.ts";
import {
  storyboard,
  storyboardResponse,
  scene,
  type sceneOrigin,
} from "../release/storyboard.mts";
import sample from "../examples/storyboard.json" with { type: "json" };
import "./style.css";
import contract from "../release/contract.json" with { type: "json" };
const { limits } = contract;

type Project = { id: string; title: string };
type Origin = z.infer<typeof sceneOrigin>;
const sources = {
  manual: "Вручную",
  ai: "Создано ИИ",
  demo: "Демо",
  unknown: "Источник неизвестен",
};
const message = (err: unknown) =>
  err instanceof Error ? err.message : "Ошибка запроса";

type Confirmation = {
  title: string;
  description: string;
  action: string;
  proceed: () => void;
};
function ConfirmationDialog({
  prompt,
  dismiss,
}: {
  prompt: Confirmation;
  dismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="question" onCancel={dismiss}>
      <h2 id="question">{prompt.title}</h2>
      <p>{prompt.description}</p>
      <div className="row">
        <button type="button" onClick={dismiss}>
          Отмена
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            dismiss();
            prompt.proceed();
          }}
        >
          {prompt.action}
        </button>
      </div>
    </dialog>
  );
}

function App({ account }: { account: (dirty: boolean) => React.ReactNode }) {
  const [prompt, ask] = useState<Confirmation>();
  const [reload, setReload] = useState(0);
  const [live, setLive] = useState(false);
  const [reportsEnabled, setReportsEnabled] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  useEffect(() => {
    Promise.all([
      request<Project[]>("/projects"),
      request<{ live: boolean; reportsEnabled: boolean }>("/mode"),
    ])
      .then(([data, mode]) => {
        const pending = recall();
        if (pending && !data.some((p) => p.id === pending.project))
          remember(null);
        setLive(mode.live);
        setReportsEnabled(mode.reportsEnabled === true);
        setProjects(data);
        setId(
          data.find((p) => p.id === location.hash.slice(1))?.id ??
            data[0]?.id ??
            "",
        );
      })
      .catch((err) => setError(message(err)));
  }, []);
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function select(next: string) {
    if (dirty) remember(null);
    history.replaceState(null, "", "#" + next);
    setId(next);
    setDirty(false);
    setError("");
  }
  function leave(proceed: () => void) {
    if (!dirty) return proceed();
    ask({
      title: "Отбросить изменения?",
      description: "Несохранённые изменения в этом проекте будут потеряны.",
      action: "Продолжить",
      proceed,
    });
  }
  return (
    <>
      {prompt && (
        <ConfirmationDialog prompt={prompt} dismiss={() => ask(undefined)} />
      )}
      <header>
        <nav>
          <div className="brand">
            <span className="mark">
              <i />
              <i />
              <i />
            </span>
            Кадр
          </div>
          <div className="picker">
            <Folder size={17} />
            <select
              aria-label="Проект"
              value={id}
              onChange={(e) => {
                const next = e.target.value;
                leave(() => select(next));
              }}
            >
              {projects.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
            <ChevronDown size={15} />
          </div>
          <button
            type="button"
            className="new"
            onClick={() => {
              leave(() => dialog.current?.showModal());
            }}
          >
            <Plus />
            Новый проект
          </button>
          {account(dirty)}
        </nav>
      </header>
      <dialog
        ref={dialog}
        aria-labelledby="new-project"
        onCancel={(e) => {
          if (creating) e.preventDefault();
        }}
        onClose={() => {
          setTitle("");
          setCreateError("");
        }}
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (creating || !title.trim()) return;
            setCreating(true);
            setCreateError("");
            try {
              const project = await request<Project>(
                "/projects",
                "POST",
                { title },
                AbortSignal.timeout(30000),
              );
              setProjects((list) => [...list, project]);
              select(project.id);
              dialog.current?.close();
            } catch (err) {
              setCreateError(
                err instanceof DOMException && err.name === "TimeoutError"
                  ? "Сервер не ответил. Проверьте список проектов перед повторной отправкой."
                  : message(err),
              );
            } finally {
              setCreating(false);
            }
          }}
        >
          <div className="row">
            <h2 id="new-project">Новый проект</h2>
            <button
              type="button"
              aria-label="Закрыть"
              disabled={creating}
              onClick={() => dialog.current?.close()}
            >
              <X />
            </button>
          </div>
          <input
            autoFocus
            aria-label="Название проекта"
            placeholder="Название проекта"
            maxLength={100}
            value={title}
            disabled={creating}
            onChange={(e) => setTitle(e.target.value)}
          />
          {createError && <p role="alert">{createError}</p>}
          <button
            type="submit"
            className="primary"
            disabled={creating || !title.trim()}
          >
            {creating ? "Создаём проект…" : "Создать проект"}
          </button>
        </form>
      </dialog>
      <main>
        {error && <p role="alert">{error}</p>}
        {id && (
          <Workspace
            live={live}
            reportsEnabled={reportsEnabled}
            key={id + ":" + reload}
            ask={ask}
            refresh={() =>
              leave(() => {
                if (dirty) remember(null);
                setDirty(false);
                setReload((v) => v + 1);
              })
            }
            project={id}
            dirty={dirty}
            mark={setDirty}
          />
        )}
      </main>
    </>
  );
}

function Workspace({
  ask,
  refresh,
  project,
  dirty,
  mark,
  live,
  reportsEnabled,
}: {
  ask: (prompt: Confirmation) => void;
  refresh: () => void;
  live: boolean;
  reportsEnabled: boolean;
  project: string;
  dirty: boolean;
  mark: (v: boolean) => void;
}) {
  const base = "/projects/" + project + "/storyboard";
  type Document = z.infer<typeof storyboardResponse>;
  type Draft = string | Document;
  const [draft, setDraft] = useState<Draft>("");
  const latest = useRef<Draft>("");
  const board = typeof draft === "string" ? null : draft;
  const script = typeof draft === "string" ? draft : draft.script;
  const [busy, setBusy] = useState("load");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [warning, setWarning] = useState(storageUnavailable);
  const [recovered, setRecovered] = useState(false);
  const [preview, setPreview] = useState("");
  const [copied, setCopied] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const active = useRef<AbortController | null>(null);
  const descriptions = useRef(new Map<string, HTMLTextAreaElement>());
  const focus = useRef("");
  const [loadFailed, setLoadFailed] = useState(false);

  function update(value: Draft, changed = true) {
    latest.current = value;
    setDraft(value);
    mark(changed);
    setCopied(false);
  }
  function start(name: string) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(name);
    setError("");
    setPreview("");
    setCopied(false);
    return controller.signal;
  }
  function stop() {
    active.current?.abort();
    setBusy("");
    setError("");
    setPreview("");
    setPending(null);
    remember(null);
  }
  function showError(e: unknown) {
    setError(
      e instanceof ApiError
        ? e.message
        : "Нет связи с сервером. Проверьте подключение.",
    );
    if (e instanceof ApiError && e.code === "RATE_LIMIT" && e.retryAfter) {
      const value = e.retryAfter;
      const until = /^\d+$/.test(value)
        ? Date.now() + Number(value) * 1000
        : Date.parse(value);
      if (until > Date.now()) {
        setSeconds(Math.ceil((until - Date.now()) / 1000));
        setRetryAt(until);
      }
    }
  }
  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setSeconds(left);
      if (!left) setRetryAt(0);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  useLayoutEffect(() => {
    if (!focus.current) return;
    const field = descriptions.current.get(focus.current);
    if (field && !field.disabled) {
      field.focus();
      focus.current = "";
    }
  }, [draft, busy]);

  function generatedBoard(value: unknown, origin: Origin): Document {
    const result = storyboard.parse(value);
    return {
      ...result,
      provenance: Object.fromEntries(result.scenes.map((s) => [s.id, origin])),
    };
  }

  async function apply(
    op: Pending,
    answer: Generated | null,
    signal: AbortSignal,
    restoring: boolean,
  ) {
    signal.throwIfAborted();
    if (!answer) {
      setError("Генерация ещё выполняется. Проверьте результат позже.");
      setPending(op);
      return;
    }
    const origin = {
      source: answer.source,
      operationId: z.uuidv4().parse(answer.operationId),
      editedManually: false,
    };
    const current = latest.current;
    if (!op.target) {
      const next = generatedBoard(answer.result, origin);
      if (
        typeof current === "string" &&
        (!current || current.trim() === next.script) &&
        next.revision === 0
      ) {
        update(next);
        setRecovered(restoring);
        setPending(null);
        return;
      }
    } else {
      const target = op.target;
      const old =
        typeof current === "string"
          ? undefined
          : current.scenes.find((s) => s.id === target.id);
      const card = scene.extend({ id: z.uuidv4() }).parse(answer.result);
      if (
        old &&
        card.id === target.id &&
        typeof current !== "string" &&
        current.revision === target.revision &&
        (await fingerprint(old)) === target.fingerprint
      ) {
        signal.throwIfAborted();
        const actual = latest.current;
        if (
          typeof actual !== "string" &&
          actual.scenes.find((s) => s.id === target.id) === old
        ) {
          update({
            ...actual,
            scenes: actual.scenes.map((s) => (s.id === target.id ? card : s)),
            provenance: { ...actual.provenance, [card.id]: origin },
          });
          setPending(null);
          return;
        }
      }
    }
    signal.throwIfAborted();
    setError(
      "Исходная сцена или версия проекта изменилась. Результат можно скопировать.",
    );
    setPreview(JSON.stringify(answer.result, null, 2));
    setPending(null);
    remember(null);
  }

  async function perform(
    op: Pending,
    signal: AbortSignal,
    restoring: boolean,
    work: () => Promise<Generated | null>,
  ) {
    try {
      await apply(op, await work(), signal, restoring);
    } catch (e) {
      if (signal.aborted) return;
      if (op.target) focus.current = op.target.id;
      if (e instanceof ApiError && e.code !== "SERVER_ERROR") {
        remember(null);
        setPending(null);
        showError(e.code === "NOT_FOUND" ? new ApiError("OUTCOME_UNKNOWN") : e);
      } else {
        setPending(op);
        setError(
          "Не удалось проверить операцию. Новая генерация может повторно израсходовать токены.",
        );
      }
    } finally {
      if (!signal.aborted) setBusy("");
    }
  }

  useEffect(() => {
    const signal = start("load");
    const stored = recall();
    setWarning(storageUnavailable());
    const op = stored?.project === project ? stored : null;
    async function load() {
      // Ask about the exact key first. Never substitute an unrelated cached generation.
      const recovery = op
        ? checkOperation(base, op, signal, live).then(
            (value) => ({ value }),
            (reason) => ({ reason }),
          )
        : null;
      try {
        const value = await request<unknown>(
          op && !op.target ? base : base + "?recover=1&metadata=1",
          "GET",
          undefined,
          signal,
        );
        signal.throwIfAborted();
        const data = value === null ? "" : storyboardResponse.parse(value);
        const restored = typeof data !== "string" && data.revision === 0;
        update(data, restored);
        setRecovered(restored);
        if (op && recovery) {
          setBusy(op.target?.id ?? "generate");
          await perform(op, signal, true, async () => {
            const result = await recovery;
            if ("reason" in result) throw result.reason;
            return result.value;
          });
        } else setBusy("");
      } catch (e) {
        if (signal.aborted) return;
        setLoadFailed(true);
        setBusy("");
        showError(e);
      }
    }
    void load();
    return () => active.current?.abort();
  }, [base, live]);

  async function generate(card?: Card) {
    if (busy || seconds) return;
    const signal = start(card?.id ?? "generate");
    let target: Pending["target"];
    try {
      target =
        card && board
          ? {
              id: card.id,
              revision: board.revision,
              fingerprint: await fingerprint(card),
            }
          : null;
    } catch {
      if (!signal.aborted) {
        setBusy("");
        setError(
          "Не удалось проверить исходную сцену. Генерация не отправлена.",
        );
      }
      return;
    }
    if (signal.aborted) return;
    const op: Pending = {
      key: crypto.randomUUID(),
      type: target ? "regenerate" : "generate",
      project,
      target,
      time: Date.now(),
    };
    if (!remember(op)) setWarning(true);
    setPending(null);
    const input = board
      ? { script, revision: board.revision, scenes: board.scenes }
      : { script };
    await perform(op, signal, false, () =>
      submitOperation(base, op, input, signal, live),
    );
  }

  function check() {
    if (!pending) return;
    const signal = start(pending.target?.id ?? "generate");
    void perform(pending, signal, true, () =>
      checkOperation(base, pending, signal, live),
    );
  }
  async function save() {
    if (!board || busy) return;
    const signal = start("save");
    const { provenance, ...document } = board;
    const operations = board.scenes.flatMap(({ id }) => {
      const operationId = provenance[id].operationId;
      return operationId ? [{ sceneId: id, operationId }] : [];
    });
    try {
      const result = await request<unknown>(
        base,
        "PUT",
        { ...document, operations },
        signal,
      );
      signal.throwIfAborted();
      update(storyboardResponse.parse(result), false);
      setRecovered(false);
      setPending(null);
      remember(null);
    } catch (e) {
      if (!signal.aborted) showError(e);
    } finally {
      if (!signal.aborted) setBusy("");
    }
  }
  function edit(id: string, change: Partial<Card>) {
    if (!board) return;
    if (pending?.target?.id === id) stop();
    const prior = board.provenance[id];
    update({
      ...board,
      scenes: board.scenes.map((s) => (s.id === id ? { ...s, ...change } : s)),
      provenance: {
        ...board.provenance,
        [id]: { ...prior, editedManually: prior.source !== "manual" },
      },
    });
  }
  function add() {
    if (board && (busy || board.scenes.length >= limits.scenes[1])) return;
    stop();
    const card = {
      id: crypto.randomUUID(),
      description: "",
      durationSec: 5,
      imagePrompt: "",
    };
    focus.current = card.id;
    update({
      script: script.trim(),
      revision: board?.revision ?? 0,
      scenes: [...(board?.scenes ?? []), card],
      provenance: {
        ...board?.provenance,
        [card.id]: {
          source: "manual",
          operationId: null,
          editedManually: false,
        },
      },
    });
  }
  function remove(card: Card, index: number) {
    if (!board || busy || board.scenes.length < 2) return;
    const proceed = () => {
      stop();
      const scenes = board.scenes.filter((s) => s.id !== card.id);
      const provenance = { ...board.provenance };
      delete provenance[card.id];
      focus.current = scenes[Math.min(index, scenes.length - 1)].id;
      update({ ...board, scenes, provenance });
    };
    if (
      card.description.trim() ||
      card.imagePrompt.trim() ||
      card.durationSec !== 5
    )
      ask({
        title: "Удалить сцену?",
        description: "Остальные сцены сохранят порядок.",
        action: "Удалить",
        proceed,
      });
    else proceed();
  }
  async function copy() {
    const text = preview || JSON.stringify(board ?? script, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setPreview(text);
    }
  }
  const valid =
    board &&
    storyboard.safeParse({
      script,
      revision: board.revision,
      scenes: board.scenes,
    }).success;
  const duration = board?.scenes.reduce(
    (sum, s) => sum + (s.durationSec || 0),
    0,
  );
  const length = Array.from(script.trim()).length;
  const validScript = length >= limits.script[0] && length <= limits.script[1];
  if (busy === "load") return <p>Загрузка проекта…</p>;
  if (loadFailed)
    return (
      <div role="alert">
        {error}
        <button type="button" onClick={refresh}>
          Обновить
        </button>
      </div>
    );
  return (
    <>
      <div className="heading">
        <h1>Раскадровка</h1>
        {board && (
          <span role="status">
            {!valid ? (
              "Проверьте поля"
            ) : dirty ? (
              "Не сохранено"
            ) : (
              <>
                <Check />
                Сохранено
              </>
            )}
          </span>
        )}
        <button
          type="button"
          className="primary"
          disabled={!valid || !dirty || !!busy}
          onClick={save}
        >
          <Save />
          {busy === "save" ? "Сохранение…" : "Сохранить"}
        </button>
      </div>
      {warning && (
        <p className="feedback" role="status">
          Хранилище вкладки недоступно. Проверка операции возможна только до
          перезагрузки.
        </p>
      )}
      {error && (
        <div className="feedback" role="alert">
          <p>{error}</p>
          {preview && (
            <textarea
              aria-label="Текст для копирования"
              readOnly
              value={preview}
              onFocus={(e) => e.target.select()}
            />
          )}
          <div className="actions">
            {pending && (
              <button type="button" disabled={!!busy} onClick={check}>
                Проверить результат
              </button>
            )}
            {(dirty || preview) && (
              <button type="button" onClick={copy}>
                <Copy />
                {copied
                  ? "Скопировано"
                  : preview
                    ? "Скопировать результат"
                    : "Скопировать правки"}
              </button>
            )}
            <button type="button" onClick={refresh}>
              Обновить
            </button>
          </div>
        </div>
      )}
      {seconds > 0 && (
        <p className="feedback" role="status">
          Повторить можно через {seconds} с
        </p>
      )}
      {(board || !validScript) && ((busy && busy !== "save") || pending) && (
        <button type="button" className="manual" onClick={stop}>
          Продолжить вручную
        </button>
      )}
      <div className="layout">
        <aside>
          <div className="paper">
            <h2>
              <FileText />
              Сценарий
            </h2>
            {board ? (
              <>
                <p className="script">{board.script}</p>
                {board.revision === 0 && (
                  <>
                    {recovered && (
                      <p role="status">
                        Восстановлена исходная генерация без последующих правок.
                      </p>
                    )}
                    <p className="draft-note">
                      Сохраните раскадровку, чтобы не потерять правки.
                    </p>
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() =>
                        ask({
                          title: "Вернуться к сценарию?",
                          description:
                            "Несохранённые правки сцен будут потеряны. Новая генерация может израсходовать токены.",
                          action: "Вернуться",
                          proceed: () => {
                            stop();
                            update(board.script);
                            setRecovered(false);
                            setError("");
                          },
                        })
                      }
                    >
                      Изменить сценарий
                    </button>
                  </>
                )}
              </>
            ) : (
              <>
                <textarea
                  className="input"
                  aria-label="Сценарий"
                  placeholder="Вставьте текст рекламного ролика…"
                  value={script}
                  disabled={!!busy}
                  onChange={(e) => {
                    if (pending) stop();
                    update(e.target.value, !!e.target.value);
                  }}
                />
                <div className="row">
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => {
                      stop();
                      update(sample.script);
                    }}
                  >
                    Вставить пример
                  </button>
                  {length} / {limits.script[1]}
                </div>
                <button
                  type="button"
                  className="primary"
                  disabled={!!busy || !!seconds || !validScript}
                  onClick={() => generate()}
                >
                  <Sparkles />
                  {busy ? "Разбиваем на сцены…" : "Создать раскадровку"}
                </button>
                <button
                  className="manual"
                  type="button"
                  disabled={!validScript}
                  onClick={add}
                >
                  <PencilLine />
                  Заполнить вручную
                </button>
              </>
            )}
          </div>
          <div className="note">
            <FlaskConical />
            {live ? (
              <div>
                <b>Генерация с помощью ИИ</b>
                <br />
                Используйте только синтетические сценарии.
              </div>
            ) : (
              <div>
                <b>Демо-режим</b>
                <br />
                Сцены создаются локально, без запросов к OpenAI.
              </div>
            )}
          </div>
        </aside>
        <section>
          <div className="summary">
            <h2>
              <Layers />
              Сцены <small>{board?.scenes.length ?? 0}</small>
            </h2>
            <span>
              <Clock3 />
              {duration ?? 0} сек
            </span>
          </div>
          {!board && (
            <div className="empty">
              <Clapperboard size={40} />
              <h2>Здесь появятся сцены</h2>
              <p>Добавьте сценарий, чтобы начать.</p>
            </div>
          )}
          {board?.scenes.map((card, i) => {
            const locked = busy === card.id || busy === "save";
            const origin = board.provenance[card.id];
            return (
              <article key={card.id} aria-label={"Сцена " + (i + 1)}>
                <div className="bar">
                  <strong>Сцена {String(i + 1).padStart(2, "0")}</strong>
                  <label className="time">
                    <Clock3 />
                    <input
                      aria-label={"Длительность " + (i + 1)}
                      type="number"
                      min={1}
                      max={limits.durationSec[1]}
                      required
                      value={card.durationSec || ""}
                      disabled={locked}
                      onChange={(e) =>
                        edit(card.id, { durationSec: Number(e.target.value) })
                      }
                    />
                    сек
                  </label>
                  <button
                    type="button"
                    className="regen"
                    disabled={!!busy || !!seconds || !valid}
                    onClick={() => {
                      ask({
                        title: "Заменить сцену?",
                        description:
                          "Описание, длительность и промпт этой сцены будут заменены. Остальные правки сохранятся.",
                        action: "Заменить",
                        proceed: () => generate(card),
                      });
                    }}
                  >
                    <RotateCw />
                    {busy === card.id ? "Замена…" : "Перегенерировать"}
                  </button>
                  <button
                    type="button"
                    className="delete-scene"
                    title={
                      board.scenes.length === 1
                        ? "Нужна хотя бы одна сцена"
                        : "Удалить сцену"
                    }
                    aria-label={"Удалить сцену " + (i + 1)}
                    disabled={!!busy || board.scenes.length === 1}
                    onClick={() => remove(card, i)}
                  >
                    <Trash2 />
                  </button>
                </div>
                <div className="origins">
                  <span className={"badge " + origin.source}>
                    {sources[origin.source]}
                  </span>
                  {origin.editedManually && origin.source !== "manual" && (
                    <span>Изменено вручную</span>
                  )}
                  {reportsEnabled &&
                    origin.source === "ai" &&
                    origin.operationId && (
                      <SceneReportButton
                        key={origin.operationId}
                        base={base}
                        sceneId={card.id}
                        operationId={origin.operationId}
                        disabled={locked}
                      />
                    )}
                </div>
                <label>
                  Описание
                  <textarea
                    required
                    rows={2}
                    ref={(el) => {
                      if (el) descriptions.current.set(card.id, el);
                      else descriptions.current.delete(card.id);
                    }}
                    aria-invalid={
                      !scene.shape.description.safeParse(card.description)
                        .success
                    }
                    value={card.description}
                    disabled={locked}
                    onChange={(e) =>
                      edit(card.id, { description: e.target.value })
                    }
                  />
                </label>
                <label>
                  <Image />
                  Промпт для изображения
                  <textarea
                    required
                    rows={2}
                    aria-invalid={
                      !scene.shape.imagePrompt.safeParse(card.imagePrompt)
                        .success
                    }
                    value={card.imagePrompt}
                    disabled={locked}
                    onChange={(e) =>
                      edit(card.id, { imagePrompt: e.target.value })
                    }
                  />
                </label>
              </article>
            );
          })}
          {board && (
            <>
              <button
                type="button"
                className="add-scene"
                disabled={!!busy || board.scenes.length >= limits.scenes[1]}
                onClick={add}
              >
                <Plus />
                Добавить сцену
              </button>
              {board.scenes.length >= limits.scenes[1] && (
                <p className="draft-note" role="status">
                  Лимит — {limits.scenes[1]} сцен.
                </p>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <Access>{(account) => <App account={account} />}</Access>,
);
