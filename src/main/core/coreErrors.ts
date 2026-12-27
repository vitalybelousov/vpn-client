// Перевод строк журнала ядра в понятные причины.
// Исходный текст содержит адреса серверов, поэтому наружу не выходит.

export type CoreErrorCode =
  | 'dns'
  | 'refused'
  | 'unreachable'
  | 'timeout'
  | 'auth'
  | 'certificate'
  | 'tls'
  | 'closed'
  | 'unknown'

export interface CoreError {
  code: CoreErrorCode
  message: string
}

const RULES: [RegExp, CoreErrorCode, string][] = [
  [/received real certificate|REALITY: processed invalid|REALITY.*(authentication|verification) failed/i, 'auth', 'Сервер не принял ключ Reality'],
  [/auth(entication)? (failed|error)|invalid user|invalid password|not found in .*users/i, 'auth', 'Сервер не принял ключ или пароль'],
  [/x509|certificate|pinned|peer cert/i, 'certificate', 'Сертификат сервера не прошёл проверку'],
  [/no such host|lookup .* (on|:)|server misbehaving|empty IP|failed to (lookup|resolve)/i, 'dns', 'Адрес сервера не найден в DNS'],
  [/connection refused|actively refused/i, 'refused', 'Сервер отклонил подключение'],
  [/network is unreachable|no route to host|host is down|unreachable (host|network)/i, 'unreachable', 'Нет маршрута до сервера'],
  [/i\/o timeout|deadline exceeded|timed? ?out|no recent network activity/i, 'timeout', 'Сервер не ответил вовремя'],
  [/tls: |handshake/i, 'tls', 'Ошибка TLS при подключении к серверу'],
  [/EOF|reset by peer|forcibly closed|broken pipe|closed pipe|use of closed/i, 'closed', 'Сервер разорвал соединение'],
]

export function classifyCoreError(text: string): CoreError {
  for (const [re, code, message] of RULES) if (re.test(text)) return { code, message }
  return { code: 'unknown', message: 'Не удалось установить соединение через сервер' }
}
