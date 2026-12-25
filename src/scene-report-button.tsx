import React, { useId, useRef, useState } from "react";
import { Flag } from "lucide-react";
import { ApiError, request } from "./draft-operation.ts";
import {
  receipt,
  reportReason,
  type Receipt,
  type SceneReport,
} from "./report-contract.ts";

const labels: Record<SceneReport["reason"], string> = {
  inaccurate: "Фактическая ошибка",
  unsafe: "Опасное содержание",
  irrelevant: "Не соответствует сценарию",
  other: "Другая причина",
};

// This component is keyed to the applied operation, not the editable card.
export function SceneReportButton({
  base,
  sceneId,
  operationId,
  disabled,
}: {
  base: string;
  sceneId: string;
  operationId: string;
  disabled: boolean;
}) {
  const title = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState<SceneReport["reason"]>("inaccurate");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ticket, setTicket] = useState<Receipt>();
  const [unavailable, setUnavailable] = useState(false);
  async function send() {
    if (busy || unavailable) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<unknown>(
        base + "/reports",
        "POST",
        { operationId, sceneId, reason },
        AbortSignal.timeout(15000),
      );
      setTicket(receipt.parse(result));
    } catch (e) {
      const code = e instanceof ApiError ? e.code : null;
      if (code === "NOT_FOUND" || code === "INVALID_REPORT_TARGET") {
        setUnavailable(true);
        setError("Для этой генерации жалобы больше недоступны.");
      } else if (code === "RATE_LIMIT")
        setError("Слишком много обращений. Повторите через минуту.");
      else
        setError(
          "Нет подтверждения. Повторите запрос, чтобы проверить обращение.",
        );
    } finally {
      setBusy(false);
    }
  }
  const done = ticket?.status === "accepted";
  return (
    <>
      {!unavailable && (
        <button
          type="button"
          className="report-link"
          disabled={disabled}
          onClick={() => ref.current?.showModal()}
        >
          <Flag aria-hidden="true" />
          {done
            ? "Обращение №" + ticket.reportId
            : "Пожаловаться на результат генерации"}
        </button>
      )}
      <dialog ref={ref} className="scene-report" aria-labelledby={title}>
        <h2 id={title}>Жалоба на генерацию</h2>
        {!ticket && !unavailable && (
          <>
            <p>
              Передадим причину и идентификаторы сцены и генерации. Текст
              проекта останется в редакторе.
            </p>
            <label>
              Причина
              <select
                value={reason}
                disabled={busy}
                onChange={(e) => {
                  setReason(reportReason.parse(e.target.value));
                  setError("");
                }}
              >
                {reportReason.options.map((value) => (
                  <option key={value} value={value}>
                    {labels[value]}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {ticket && (
          <p role="status">
            {done
              ? "Принято"
              : ticket.status === "pending"
                ? "Ожидаем подтверждения"
                : "Доставка не подтверждена"}
            . Обращение №{ticket.reportId}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="row">
          <button type="button" onClick={() => ref.current?.close()}>
            Закрыть
          </button>
          {!done && !unavailable && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={send}
            >
              {busy
                ? "Проверяем…"
                : ticket
                  ? "Проверить статус"
                  : error
                    ? "Повторить запрос"
                    : "Отправить жалобу"}
            </button>
          )}
        </div>
      </dialog>
    </>
  );
}
