import { Access } from "./account.tsx";
import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  Plus,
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
import { storyboard } from "../release/storyboard.mts";
import sample from "../examples/storyboard.json" with { type: "json" };
import "./style.css";
import contract from "../release/contract.json" with { type: "json" };
const { limits } = contract;

type Project = { id: string; title: string };
async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(method === "POST" ? { "Idempotency-Key": crypto.randomUUID() } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    if (response.status === 401)
      window.dispatchEvent(new Event("session-expired"));
    const code = (await response.json().catch(() => null))?.error;
    if (["TIMEOUT", "PROVIDER_ERROR", "OUTCOME_UNKNOWN"].includes(code))
      throw new Error(
        "Результат запроса неизвестен. Повторная генерация может снова израсходовать токены.",
      );
    if (code === "IN_PROGRESS") throw new Error("Генерация ещё выполняется.");
    if (code === "RATE_LIMIT")
      throw new Error("Достигнут лимит запросов. Попробуйте позже.");
    throw new Error(
      response.status === 409
        ? "Проект изменён в другой вкладке. Скопируйте правки перед обновлением."
        : response.status === 422
          ? "Проверьте заполнение полей."
          : "Не удалось выполнить запрос. Повторите попытку.",
    );
  }
  return response.json();
}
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
        <button onClick={dismiss}>Отмена</button>
        <button
          className="primary"
          onClick={() => {
            ref.current?.close();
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

function App({ account }: { account: React.ReactNode }) {
  const [prompt, ask] = useState<Confirmation>();
  const [reload, setReload] = useState(0);
  const [live, setLive] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  useEffect(() => {
    Promise.all([
      request<Project[]>("/projects"),
      request<{ live: boolean }>("/mode"),
    ])
      .then(([data, mode]) => {
        setLive(mode.live);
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
            className="new"
            onClick={() => {
              leave(() => dialog.current?.showModal());
            }}
          >
            <Plus />
            Новый проект
          </button>
          {account}
        </nav>
      </header>
      <dialog ref={dialog}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const project = await request<Project>("/projects", "POST", {
                title,
              });
              setProjects((list) => [...list, project]);
              select(project.id);
              setTitle("");
              dialog.current?.close();
            } catch (err) {
              setError(message(err));
              dialog.current?.close();
            }
          }}
        >
          <div className="row">
            <h2>Новый проект</h2>
            <button
              type="button"
              aria-label="Закрыть"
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
            onChange={(e) => setTitle(e.target.value)}
          />
          <button className="primary" disabled={!title.trim()}>
            Создать проект
          </button>
        </form>
      </dialog>
      <main>
        {error && <p role="alert">{error}</p>}
        {id && (
          <Workspace
            live={live}
            key={id + ":" + reload}
            ask={ask}
            refresh={() =>
              leave(() => {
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
}: {
  ask: (prompt: Confirmation) => void;
  refresh: () => void;
  live: boolean;
  project: string;
  dirty: boolean;
  mark: (v: boolean) => void;
}) {
  const base = "/projects/" + project + "/storyboard";
  const [board, setBoard] = useState<Board | null>(null);
  const [script, setScript] = useState("");
  const [busy, setBusy] = useState("load");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);

  async function run(
    name: string,
    work: (signal: AbortSignal) => Promise<() => void>,
  ) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(name);
    setError("");
    try {
      const apply = await work(controller.signal);
      if (!controller.signal.aborted) apply();
    } catch (err) {
      if (!controller.signal.aborted) setError(message(err));
    } finally {
      if (!controller.signal.aborted) setBusy("");
    }
  }
  useEffect(() => {
    run("load", async (signal) => {
      const result = await request<Board | null>(
        base,
        "GET",
        undefined,
        signal,
      );
      return () => {
        setBoard(result);
        setScript(result?.script ?? "");
      };
    });
    return () => active.current?.abort();
  }, [base]);
  function generate() {
    run("generate", async (signal) => {
      const result = await request<Board>(
        base + "/generate",
        "POST",
        { script },
        signal,
      );
      return () => {
        setBoard(result);
        setScript(result.script);
        mark(true);
      };
    });
  }
  function save() {
    run("save", async (signal) => {
      const result = await request<Board>(base, "PUT", board, signal);
      return () => {
        setBoard(result);
        mark(false);
      };
    });
  }
  function edit(id: string, change: Partial<Card>) {
    setBoard(
      (prev) =>
        prev && {
          ...prev,
          scenes: prev.scenes.map((s) =>
            s.id === id ? { ...s, ...change } : s,
          ),
        },
    );
    mark(true);
  }
  function replace(card: Card) {
    run(card.id, async (signal) => {
      const next = await request<Card>(
        base + "/scenes/" + card.id + "/regenerate",
        "POST",
        board,
        signal,
      );
      if (next.id !== card.id) throw new Error("Неверный идентификатор сцены");
      return () => edit(card.id, next);
    });
  }
  const valid = board && storyboard.safeParse(board).success;
  const duration = board?.scenes.reduce(
    (total, s) => total + (s.durationSec || 0),
    0,
  );
  const length = Array.from(script.trim()).length;
  if (busy === "load") return <p>Загрузка проекта…</p>;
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
          className="primary"
          disabled={!valid || !dirty || !!busy}
          onClick={save}
        >
          <Save />
          {busy === "save" ? "Сохранение…" : "Сохранить"}
        </button>
      </div>
      {error && (
        <p role="alert">
          {error} <button onClick={refresh}>Обновить</button>
        </p>
      )}
      <div className="layout">
        <aside>
          <div className="paper">
            <h2>
              <FileText />
              Сценарий
            </h2>
            {board ? (
              <p className="script">{script}</p>
            ) : (
              <>
                <textarea
                  className="input"
                  aria-label="Сценарий"
                  placeholder="Вставьте текст рекламного ролика…"
                  value={script}
                  disabled={!!busy}
                  onChange={(e) => {
                    setScript(e.target.value);
                    mark(!!e.target.value);
                  }}
                />
                <div className="row">
                  <button
                    disabled={!!busy}
                    onClick={() => {
                      setScript(sample.script);
                      mark(true);
                    }}
                  >
                    Вставить пример
                  </button>
                  {length} / {limits.script[1]}
                </div>
                <button
                  className="primary"
                  disabled={!!busy || !length || length > limits.script[1]}
                  onClick={generate}
                >
                  <Sparkles />
                  {busy ? "Разбиваем на сцены…" : "Создать раскадровку"}
                </button>
              </>
            )}
          </div>
          <div className="note">
            <FlaskConical />
            {live ? (
              <div>
                <b>Тест OpenAI</b>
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
            return (
              <article key={card.id}>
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
                    className="regen"
                    disabled={!!busy || !valid}
                    onClick={() => {
                      ask({
                        title: "Заменить сцену?",
                        description:
                          "Описание, длительность и промпт этой сцены будут заменены. Остальные правки сохранятся.",
                        action: "Заменить",
                        proceed: () => replace(card),
                      });
                    }}
                  >
                    <RotateCw />
                    {busy === card.id ? "Замена…" : "Перегенерировать"}
                  </button>
                </div>
                <label>
                  Описание
                  <textarea
                    required
                    rows={2}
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
        </section>
      </div>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <Access>{(account) => <App account={account} />}</Access>,
);
