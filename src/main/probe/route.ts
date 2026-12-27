import type { ConnectTiming, ProbeStatus } from '../../shared/types.ts'

export interface ProbeOutcome {
  status: ProbeStatus
  ms: number | null
  detail?: string
  /** Код ответа тестовой точки для распознавания общего сбоя. */
  code?: number
  /** Отменено пользователем или паузой: в серию не попадает. */
  cancelled?: boolean
}

/** Постоянное соединение с тестовой точкой через один конкретный сервер. */
export interface ProbeRoute {
  /** Открывает соединение и делает прогревочный запрос вне статистики. */
  connect(signal: AbortSignal): Promise<ConnectTiming>
  probe(signal: AbortSignal): Promise<ProbeOutcome>
  /** Готово ли соединение к следующей пробе без переподключения. */
  readonly ready: boolean
  close(): void
}
