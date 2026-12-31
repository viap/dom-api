# Контракт API напоминаний о терапевтических заявках

Реализация плана редакции 3 и OpenSpec `therapy-request-reminders`. Новых настроек нет. Действующие настройки передачи с сайта не изменены.

## HTTP

Пути ниже используют доверенный `clientName` из авторизации BOT и существующие проверки ролей/владения. Ответы — объекты или массивы без обёртки `data`.

| Маршрут | Вход | Ответ / доступ |
|---|---|---|
| `GET /therapy-requests/queues/attention` | `search?`, `limit=20` (1–100), `offset=0` | Массив после фильтрации прав, `X-Total-Count`. Admin; Editor — только обычные заявки. |
| `GET /therapy-requests/reminders/:therapyRequestId` | `route=p\|m`, `assignmentRevision` | Точная действующая карточка. `p`: собственное назначение психолога; `m`: первоначальный автор с доступом к общей очереди и сроком от 168 часов. |
| `POST /therapy-requests/:therapyRequestId/waiting-for-client` | исходный выбор назначения | `true`, идемпотентная отметка только своего назначения. |
| `POST /therapy-requests/linked/:id` | `owner`, `revision`, `action=waiting`, исходный выбор | Та же отметка под резервом источника. Другие действия: `accept`, `decline`, `redirect`; цель перенаправления — `target`. |
| `POST /therapy-requests/:therapyRequestId/restore` | для связанного системного архива: `expectedVersion`, UUID `operationId`, явный `targetOwner` (ID либо `null`) | Admin; точная квитанция восстановления. Разрешение `linkedRestore` выдаётся карточкой. |

Исходный выбор передаётся без обновления после повторного чтения:

```ts
{
  expectedAssignmentRevision: number | null,
  expectedCourseVersion: string, // версия карточки, 64 hex
  expectedOwner: string | null,
  context: 'personal' | 'general'
}
```

Он обязателен для новых BOT-решений принять, вернуть, перенаправить и отметить ожидание. В `personal` сервер проверяет собственный профиль даже при совмещении с Admin/Editor. `general` разрешает сотруднику перенаправление. Для связанной заявки дополнительно сохраняется исходная пара `owner/revision`. Явный `null` соответствует только отсутствующему полю в BSON.

Остальные клиенты могут работать без новых полей. Отсутствующая заявка даёт HTTP 404. Если во время сохранения, возврата или удаления изменилось назначение либо состояние карточки, сервер отклоняет устаревшую запись с HTTP 409. Перед повторным решением перечитайте карточку. У уже принятой обычной заявки администратор может исправить имя, описание и контакты, сохранив психолога и связь с клиентом.

С 7-го дня до истечения 30 суток система повторно проверяет доступность известного автора, если его запись временно не читается или нет активной сессии. При подтверждённом отсутствии права этап пропускается. Другого адресата система не выбирает.

Обычный `accept` принимает выбор назначения даже без `mode`. При выборе существующей ручной карточки `expectedVersion` относится к выбору курса и остаётся отдельным от `expectedCourseVersion`; у связанного `accept` выбор курса находится в `choice`.

Для `ACCEPTANCE_PENDING` нет обычного `expectedVersion`. Карточка возвращает отдельное `acceptanceContinuation`:

```ts
{ operationId: string, assignmentRevision: number | null,
  owner: string, inputVersion: string }
```

Его передают как `continuation` вместо первичного выбора. Оно продолжает только действующую захваченную операцию. Новый захват по нему запрещён. Точный повтор первичного принятия проверяет сохранённый выбор и неизменный результат. Результат принятия остаётся `true`; клиент затем читает и проверяет фактическую пару заявки/карточки клиента.

Проекции BOT содержат `assignmentRevision`, `assignedAt`, `waitingForClientAt`, отдельно `canMarkWaiting`. Закрытый `allowedActions` не расширяется отметкой ожидания. Связанная карточка показывает у психолога только `_id` и `user.name`. Автор, состояния этапов и история отправок закрыты.

Коды отказа: `ASSIGNMENT_SELECTION_REQUIRED`, `ASSIGNMENT_STALE`, `ACCEPTANCE_CONTINUATION_STALE`, `ASSIGNMENT_INVALID`, `REQUEST_LINK_INVALID`. Для специального восстановления — `RESTORE_SELECTION_REQUIRED` или `VERSION_STALE`. Квитанция восстановления включает `therapyRequestId`, `psychologistId`, `clientEntryId:null`, `status`, `transitionedAt`, `operationId`, `inputVersion`, `assignmentRevision`, `handoffRevision`, итоговый `expectedVersion`.

## WS

В `inited.capabilities` добавлен `therapy-reminders-v1`. Новый канал согласуется отдельно от первичных уведомлений. Все события — запрос/ответ от активного BOT-соединения; сервер ничего не отправляет через push.

| Событие | Вход | Ответ |
|---|---|---|
| `therapy-reminders/due` | `{capability:'therapy-reminders-v1', sessions:[{userId,telegramId}]}` | `{capability,candidates:[{requestId,assignmentRevision,stage,userId,telegramId}]}` |
| `therapy-reminders/claim` | `{capability,requestId,assignmentRevision,stage,session:{userId,telegramId},claimId?}` | `{capability,requestId,assignmentRevision,stage,userId,telegramId,claimId,expiresAt}` либо `false` |
| `therapy-reminders/result` | `{capability,requestId,assignmentRevision,stage,claimId,result}` | boolean подтверждения сохранения/применения отчёта |

Этапы: `psychologist3` — `[72,168)` часов; `psychologist7` и `creator7` — `[168,720)`. Они независимы. Допуск действует максимум 60 секунд и не дольше окна. Повторный `claim` с ID — проверка того же допуска, адреса и соединения без продления. После смены сокета потерянный допуск не восстанавливается.

`result`: `{outcome:'sent',messageId}`, `{outcome:'retryable'|'not_called',retryAfter?}` либо `{outcome:'failed'|'unknown'}`. `retryAfter` — секунды (1–86400), по умолчанию 60. Только доказанный временный отказ/отсутствие вызова разрешает новую попытку. Истечение выданного допуска — `unknown`, без автоматического повтора. Отчёт использует полный первоначальный ключ. Поздний отчёт не изменяет новое назначение и не отменяет сверку.

Связанные допуски хранятся отдельным `channel` в `applicationassignmentdeliveries`, включая обе ревизии и доказательство выдачи. Старые выдачи сохраняются после переназначения и блокируют корзину до разрешения исхода. При удалении заявки источник сохраняет минимальное доказательство для исторических отчётов. `deliveryOperation.uncertain` автоматически не снимается: применяется существующий офлайн протокол остановки писателя и drain из `applications-inbox-lifecycle.md`.

## Архив и импорт

Автоархив запускается при старте API и раз в минуту, от 720 часов; завершение приложения дожидается прохода. Системный исполнитель `system:therapy-request-archive` допустим только для `archive` и причин `assignment_timeout` / `initial_cleanup`. Строковые, обратные, оборванные и дублирующиеся связи блокируют запись и отправку.

Связанный `awaiting A,r` становится `revoked,r+1` без подбора. `revoked` и `needs_psychologist` сохраняют ревизию и существующий `followup`. Восстановление Admin возвращает сохранённую цель либо `null`, без первичного сигнала. Явная новая передача с сайта восстанавливает тот же ID и создаёт штатный сигнал один раз.

Для CLI экспортируйте `MONGO_URL`, `MONGO_DBNAME`, `MONGO_INITDB_ROOT_USERNAME` и `MONGO_INITDB_ROOT_PASSWORD` (учётные данные — если сервер требует аутентификацию). Имя базы обязательно; `admin`, `local` и `config` запрещены. Локальный `MONGO_TEST_URL` использует отдельную базу из URL и не наследует рабочие учётные данные.

CLI не загружает `AppModule`, фоновые процессы, `config/.env`, миграции или автоматические индексы:

```sh
rtk proxy node -r ts-node/register -r tsconfig-paths/register src/therapy-requests/therapy-reminder-import-cli.ts
```

Без аргументов — только расчёт по уже зафиксированной границе, включая ноль записей прогресса. Отдельная фиксация: `--fix-boundary --cutover-at=<UTC ISO>`. Явное применение: `--apply --backup-verified`; требуется подготовленная схема курсов. Граница месяца Тбилиси фиксируется один раз. Сначала обрабатывается старая группа, затем инициализируется текущая; прерывание и повтор используют ту же границу. CLI не рассылает сообщения. Эти команды не являются разрешением выполнять импорт на рабочей БД.

## Локальная проверка

Новые наборы: `therapy-request-assignment.spec.ts`, `therapy-reminder-import.spec.ts`, `therapy-reminder-report.spec.ts`, `test/therapy-request-reminders*.e2e-spec.ts`. Mongo-наборы требуют отдельного локального `MONGO_TEST_URL`; фикстуры используют синтетические данные и очищают выделенную ими тестовую БД. Без переменной они пропущены. Дополнительно нужны archive HTTP/Mongo, handoff и lifecycle/recovery регрессии. Результат компиляции не заменяет выполнения этих сценариев на MongoDB.

Перед запуском задайте `MONGO_TEST_URL` с адресом локальной MongoDB и отдельной базой с суффиксом `_test`. Передавайте точные пути, чтобы имя worktree не влияло на выбор тестов.

```sh
rtk npm run test:e2e -- --runInBand --runTestsByPath test/therapy-request-reminders.mongo.e2e-spec.ts test/therapy-request-reminders.http.e2e-spec.ts test/therapy-request-reminders-recovery.mongo.e2e-spec.ts
```
